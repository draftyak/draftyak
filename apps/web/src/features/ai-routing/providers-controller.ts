import { ApiClientError } from "@draftyak/client";
import type { Account } from "@draftyak/protocol/entities/account";
import { createSnapshotStore, deepFreeze } from "../../platform/snapshot-store.ts";
import { aiModes } from "../ai-mode-store.ts";
import type {
	AiRoutingIntents,
	ProviderAnswer,
	RemovedProvider,
	RoutingAbilities,
	RoutingAccount,
	RoutingAnswer,
	RoutingProvider,
} from "./AiRoutingScreen.tsx";
import { billingMode, type ProviderChoice, providerChoices } from "./add-provider.ts";
import {
	type AccountRouting,
	type InstanceAnswer,
	type ProviderInstance,
	type ProviderPort,
	type ProviderReview,
	type RemovalAnswer,
	readChoice,
	readInstanceAnswer,
	readInstances,
	readRemovalAnswer,
	readRouting,
} from "./provider-port.ts";

export interface ReadyProviders {
	readonly status: "ready";
	readonly providers: readonly RoutingProvider[];
	readonly removed: readonly RemovedProvider[];
	readonly accounts: readonly RoutingAccount[];
	/** Set while the last try to read this again failed. */
	readonly stale: boolean;
}

export type ProvidersSnapshot =
	/** unavailable: this version of the hub has no list of providers. */
	{ readonly status: "idle" | "loading" | "error" | "unavailable" | "closed" } | ReadyProviders;

export interface ProvidersController {
	readonly getSnapshot: () => ProvidersSnapshot;
	readonly subscribe: (listener: () => void) => () => void;
	/** What this version can do in this window. Everything else answers "unavailable". */
	readonly can: RoutingAbilities;
	readonly intents: AiRoutingIntents;
	/** Reads whenever a view starts to show the providers, and never before. */
	readonly open: () => void;
	readonly retry: () => void;
	/** Once they were shown, reads them after this call, even if a read is on its way. */
	readonly refetch: (signal: AbortSignal) => Promise<void>;
	readonly close: () => Promise<void>;
}

/** What the hub answered. What the page makes of an instance also depends on the plugins it knows. */
interface Found {
	readonly instances: readonly ProviderInstance[];
	readonly accounts: readonly RoutingAccount[];
}

const MAX_ACCOUNT_PAGES = 100;
/** The hub looks up addresses for each account, so only a few are asked for at once. */
const ACCOUNTS_AT_ONCE = 4;
const at = <Status extends string>(status: Status): { readonly status: Status } =>
	Object.freeze({ status });
const unavailable = (): Error => new Error("Providers unavailable");

/** The choice that such an instance came from. An added plugin's is there as long as the plugin. */
export const choiceFor = (
	{ pluginId, profile }: Pick<ProviderInstance, "pluginId" | "profile">,
	...modes: Parameters<typeof providerChoices>
): ProviderChoice | undefined =>
	providerChoices(...modes).find(
		({ plugin, profiles }) => plugin === pluginId && profiles.includes(profile),
	);

function toProvider(instance: ProviderInstance): RoutingProvider {
	const { id, name, endpoint, model, training, state, destination } = instance;
	const known = choiceFor(instance);
	return {
		id,
		name,
		hosted: known?.hosted ?? true,
		mode: known === undefined ? "other" : billingMode(known, endpoint),
		endpoint,
		model,
		training,
		state,
		revision: instance.configurationRevision,
		destination,
	};
}

/** What the owner agreed to: a different answer of the hub needs a new look at it. */
const facts = ({ instances, accounts }: Found, ids: readonly string[]): string =>
	JSON.stringify([
		...instances.filter(({ id }) => ids.includes(id)),
		...accounts.map(({ account }) => account).filter(({ id }) => ids.includes(id)),
	]);

type Routing = NonNullable<RoutingAccount["routing"]>;

const withRouting = (
	{ instances, accounts }: Found,
	change: (routing: Routing, accountId: string) => Routing,
): Found => ({
	instances,
	accounts: accounts.map(({ account, routing }) => ({
		account,
		routing: routing && change(routing, account.id),
	})),
});

/** What an account allows once the owner's permission for one provider is gone. */
function without(
	routing: Routing,
	providerId: string,
	refusal: "not-chosen" | "not-allowed",
): Routing {
	return {
		...routing,
		...(routing.providerId === providerId ? { providerId: null, refusal, automatic: false } : {}),
		permissions: routing.permissions.filter((known) => known.providerId !== providerId),
	};
}

const codeOf = (error: unknown): string | null =>
	error instanceof ApiClientError ? error.code : null;

/** A refusal that the hub explains. Any other failure leaves open what the hub did. */
function refusalOf(error: unknown): "refused" | "changed" {
	const code = codeOf(error);
	if (code === "FORBIDDEN") return "refused";
	if (code === "NOT_FOUND" || code === "INVALID_REQUEST") return "changed";
	throw unavailable();
}

/**
 * The owner's providers and what each account allows. An action never trusts what the page showed:
 * the hub decides, and the approval window shows the hub's facts.
 */
export function createProvidersController(port: ProviderPort): ProvidersController {
	const store = createSnapshotStore<ProvidersSnapshot>(at("idle"));
	const stop = new AbortController();
	const { signal } = stop;
	const working = new Set<Promise<unknown>>();
	/** Providers that left the list. A late answer about one of them doesn't bring it back. */
	const left = new Set<string>();
	let found: Found | undefined;
	let removed: readonly RemovedProvider[] = [];
	let reading = false;
	/** Everyone who asked for an answer that is newer than their question. */
	let next: PromiseWithResolvers<boolean> | undefined;
	/** Grows when an action of the owner ends, so that an older answer can't undo what it showed. */
	let epoch = 0;
	let closing: Promise<void> | undefined;
	const takesKeys = port.openReview !== undefined && port.takesKeys === true;
	const routingOf = (accountId: string): Routing | null | undefined =>
		found?.accounts.find(({ account }) => account.id === accountId)?.routing;
	const allowedSince = (accountId: string, providerId: string): number | undefined =>
		routingOf(accountId)?.permissions.find((known) => known.providerId === providerId)?.since;

	function publish(stale: boolean): void {
		if (found === undefined) {
			store.publish(at("error"));
			return;
		}
		const { instances, accounts } = found;
		const providers = deepFreeze(instances.map(toProvider));
		store.publish(Object.freeze({ status: "ready", providers, removed, accounts, stale }));
	}

	function publishAgain(): void {
		const snapshot = store.getSnapshot();
		if (snapshot.status === "ready") publish(snapshot.stale);
	}

	// A plugin that comes later says what its instances are.
	const unfollow = aiModes.subscribe(publishAgain);

	/** Replaces every older note, except one that names something the owner has to check. */
	function note(gone: readonly RemovedProvider[]): void {
		for (const { id } of gone) left.add(id);
		const open = removed.filter(
			({ id, notices }) => notices.length > 0 && gone.every((known) => known.id !== id),
		);
		removed = deepFreeze([...open, ...gone]);
	}

	async function readAccounts(): Promise<readonly Account[]> {
		const accounts: Account[] = [];
		let after: string | null = null;
		for (let page = 0; page < MAX_ACCOUNT_PAGES; page++) {
			const { accounts: records, nextId } = await port.pageAccounts(after, { signal });
			accounts.push(...records.map(({ account }) => account));
			if (nextId === null) return accounts;
			if (after !== null && nextId <= after) break;
			after = nextId;
		}
		throw unavailable();
	}

	/** An account without an entry isn't known to the hub anymore. */
	async function readPermissions(
		accounts: readonly Account[],
	): Promise<ReadonlyMap<string, AccountRouting>> {
		const known = new Map<string, AccountRouting>();
		const waiting = accounts.map(({ id }) => id);
		const work = async (): Promise<void> => {
			for (let id = waiting.shift(); id !== undefined; id = waiting.shift()) {
				try {
					const answer = await port.getAccountRouting?.(id, { signal });
					if (answer !== undefined) known.set(id, readRouting(answer, id));
				} catch (error) {
					if (codeOf(error) === "NOT_FOUND") continue;
					waiting.length = 0;
					throw error;
				}
			}
		};
		const ended = await Promise.allSettled(Array.from({ length: ACCOUNTS_AT_ONCE }, work));
		if (ended.some(({ status }) => status === "rejected")) throw unavailable();
		return known;
	}

	async function read(): Promise<Found> {
		if (port.listAiInstances === undefined) throw unavailable();
		const [listed, directory] = await Promise.allSettled([
			port.listAiInstances({ signal }).then(readInstances),
			readAccounts(),
		]);
		if (listed.status === "rejected" || directory.status === "rejected") throw unavailable();
		const permissions = await readPermissions(directory.value);
		return deepFreeze({
			instances: listed.value,
			accounts: directory.value.map((account) => ({
				account,
				routing: permissions.get(account.id) ?? null,
			})),
		});
	}

	/** Resolves with the success of a read that starts after this call. One read runs at a time. */
	function fresh(): Promise<boolean> {
		if (closing !== undefined) return Promise.resolve(false);
		next ??= Promise.withResolvers<boolean>();
		const { promise } = next;
		if (!reading) void track(readOn());
		return promise;
	}

	async function readOn(): Promise<void> {
		reading = true;
		while (next !== undefined && closing === undefined) {
			const round: PromiseWithResolvers<boolean> = next;
			next = undefined;
			const began = epoch;
			let answer: Found | undefined;
			try {
				answer = await read();
			} catch {
				// The screen says only that it failed.
			}
			const newer = next as PromiseWithResolvers<boolean> | undefined;
			if (began !== epoch && newer !== undefined) {
				round.resolve(newer.promise);
				continue;
			}
			if (answer !== undefined) {
				const { instances } = answer;
				const gone = (found?.instances ?? []).filter(
					({ id }) => !instances.some((known) => known.id === id),
				);
				if (gone.length > 0) note(gone.map(({ id, name }) => ({ id, name, notices: [] })));
				found = answer;
			}
			publish(answer === undefined);
			round.resolve(answer !== undefined);
		}
		reading = false;
		next?.resolve(false);
		next = undefined;
	}

	function track<Value>(work: Promise<Value>): Promise<Value> {
		const settled: Promise<unknown> = work
			.catch(() => {})
			.finally(() => {
				working.delete(settled);
			});
		working.add(settled);
		return work;
	}

	/** Shows what an action changed until the next answer of the hub does. */
	function show(change: (known: Found) => Found, gone: readonly RemovedProvider[] = []): void {
		epoch++;
		note(gone);
		if (found !== undefined && closing === undefined) {
			found = deepFreeze(change(found));
			publish(false);
		}
		void fresh();
	}

	/** Runs one action of the owner. A failure that explains nothing lets the page look again. */
	function act<Answer>(work: () => Promise<Answer>): Promise<Answer> {
		if (closing !== undefined) return Promise.reject(unavailable());
		return track(
			work().catch((error: unknown) => {
				void fresh();
				throw error;
			}),
		);
	}

	async function openWindow(asked: ProviderReview): Promise<RoutingAnswer> {
		const answer = await port.openReview?.(asked, signal);
		if (answer === "opened") return "done";
		if (answer === "FORBIDDEN") return "refused";
		if (answer !== "STALE") throw unavailable();
		void fresh();
		return "changed";
	}

	/** Opens the approval window only if the hub still holds what the page shows. */
	async function review(asked: ProviderReview): Promise<RoutingAnswer> {
		if (port.openReview === undefined) return "unavailable";
		const shown = found && facts(found, asked.ids);
		if (!(await fresh()) || found === undefined) throw unavailable();
		return facts(found, asked.ids) === shown ? openWindow(asked) : "changed";
	}

	async function withdrawPermission(accountId: string, providerId: string): Promise<RoutingAnswer> {
		if (port.withdrawProvider === undefined) return "unavailable";
		const asked = allowedSince(accountId, providerId);
		try {
			await port.withdrawProvider(accountId, providerId, { signal });
		} catch (error) {
			const refusal = refusalOf(error);
			void fresh();
			return refusal;
		}
		// The owner can have allowed it again before this answer came.
		if (allowedSince(accountId, providerId) !== asked) void fresh();
		else
			show((known) =>
				withRouting(known, (routing, id) =>
					id === accountId ? without(routing, providerId, "not-allowed") : routing,
				),
			);
		return "done";
	}

	/** The hub's answer to a new or changed instance, shown at once unless the page has a newer one. */
	async function saved(
		call: Promise<InstanceAnswer>,
	): Promise<ProviderInstance | Exclude<ProviderAnswer, "done">> {
		let answer: InstanceAnswer;
		try {
			answer = readInstanceAnswer(await call);
		} catch (error) {
			if (codeOf(error) === "INVALID_REQUEST") return "invalid";
			const refusal = refusalOf(error);
			void fresh();
			return refusal;
		}
		if (answer.outcome === "stale") {
			void fresh();
			return "changed";
		}
		if (answer.outcome !== "saved") return answer.outcome;
		const { instance } = answer;
		const before = found?.instances.find(({ id }) => id === instance.id);
		if (before === undefined && left.has(instance.id)) {
			void fresh();
			return "changed";
		}
		show((known) => {
			if (before === undefined) return { ...known, instances: [...known.instances, instance] };
			// The page can have read a later change before this answer came.
			if (before.configurationRevision >= instance.configurationRevision) return known;
			const instances = known.instances.map((one) => (one === before ? instance : one));
			if (before.endpoint === instance.endpoint && before.training === instance.training)
				return { ...known, instances };
			// The hub has ended every account's permission and choice together with this change.
			const ended = (routing: Routing): Routing => without(routing, instance.id, "not-chosen");
			return { ...withRouting(known, ended), instances };
		});
		return instance;
	}

	async function chooseProvider(accountId: string, instanceId: string): Promise<RoutingAnswer> {
		if (port.chooseAccountProvider === undefined) return "unavailable";
		const routing = routingOf(accountId);
		if (!routing) return "changed";
		const { revision } = routing;
		const seen = (): string =>
			JSON.stringify([routingOf(accountId), found?.instances.find(({ id }) => id === instanceId)]);
		const asked = seen();
		let held: AccountRouting;
		try {
			const answer = await port.chooseAccountProvider(accountId, instanceId, revision, { signal });
			held = readChoice(answer, accountId).routing;
		} catch (error) {
			const refusal = refusalOf(error);
			void fresh();
			return refusal;
		}
		// What the page has learned about either of them since then can be newer than this answer.
		if (seen() === asked)
			show((known) => withRouting(known, (routing, id) => (id === accountId ? held : routing)));
		else if (!(await fresh())) throw unavailable();
		return routingOf(accountId)?.providerId === instanceId ? "done" : "changed";
	}

	async function removeProvider(providerId: string): Promise<RoutingAnswer> {
		if (port.removeAiInstance === undefined) return "unavailable";
		// The provider can leave the list before the hub has answered.
		const gone = found?.instances.find(({ id }) => id === providerId);
		let answer: RemovalAnswer;
		try {
			answer = readRemovalAnswer(await port.removeAiInstance(providerId, { signal }));
		} catch (error) {
			const refusal = refusalOf(error);
			void fresh();
			return refusal;
		}
		if (answer.outcome === "stale") {
			void fresh();
			return "changed";
		}
		const { notices } = answer;
		show(
			(known) => ({
				...withRouting(known, (routing) => without(routing, providerId, "not-chosen")),
				instances: known.instances.filter(({ id }) => id !== providerId),
			}),
			gone && [{ id: providerId, name: gone.name, notices }],
		);
		return "done";
	}

	const intents: AiRoutingIntents = {
		requestPermission: (accountId, providerId) =>
			act(() => review({ kind: "policy.routing-loosen", ids: [accountId, providerId] })),
		withdrawPermission: (accountId, providerId) =>
			act(() => withdrawPermission(accountId, providerId)),
		chooseProvider: (accountId, providerId) => act(() => chooseProvider(accountId, providerId)),
		enterKey: (providerId) =>
			act(async () =>
				takesKeys ? review({ kind: "tool.secret-set", ids: [providerId] }) : "unavailable",
			),
		addProvider: (provider) =>
			act(async () => {
				const choice = choiceFor(provider);
				if (choice === undefined || port.createAiInstance === undefined) return "unavailable";
				const keyed = billingMode(choice, provider.server?.endpoint ?? "") === "api-key";
				if (keyed && !takesKeys) return "unavailable";
				const answer = await saved(port.createAiInstance(provider, { signal }));
				if (typeof answer === "string") return answer;
				if (!keyed) return "added";
				try {
					const opened = await openWindow({ kind: "tool.secret-set", ids: [answer.id] });
					return opened === "done" ? "done" : "key-missing";
				} catch {
					return "key-missing";
				}
			}),
		changeProvider: (providerId, change) =>
			act(async () => {
				if (port.changeAiInstance === undefined) return "unavailable";
				const answer = await saved(port.changeAiInstance(providerId, change, { signal }));
				return typeof answer === "string" ? answer : "done";
			}),
		removeProvider: (providerId) => act(() => removeProvider(providerId)),
		hideRemoved(): void {
			removed = [];
			publishAgain();
		},
	};

	function retry(): void {
		const { status } = store.getSnapshot();
		if (reading || (status !== "error" && status !== "ready")) return;
		if (status === "error") store.publish(at("loading"));
		void fresh();
	}

	return Object.freeze({
		getSnapshot: store.getSnapshot,
		subscribe: store.subscribe,
		can: Object.freeze({
			approvalWindow: port.openReview !== undefined,
			enterKey: takesKeys,
			permissions: port.getAccountRouting !== undefined,
			withdraw: port.withdrawProvider !== undefined,
			choose: port.chooseAccountProvider !== undefined,
			add: port.createAiInstance !== undefined,
			change: port.changeAiInstance !== undefined,
			remove: port.removeAiInstance !== undefined,
		}),
		intents: Object.freeze(intents),
		open(): void {
			if (store.getSnapshot().status !== "idle") retry();
			else if (port.listAiInstances === undefined) store.publish(at("unavailable"));
			else {
				store.publish(at("loading"));
				void fresh();
			}
		},
		retry,
		async refetch(caller: AbortSignal): Promise<void> {
			caller.throwIfAborted();
			const { status } = store.getSnapshot();
			if (status === "idle" || status === "unavailable" || status === "closed") return;
			const gone = Promise.withResolvers<never>();
			const leave = (): void => gone.reject(caller.reason);
			caller.addEventListener("abort", leave, { once: true });
			try {
				if (!(await Promise.race([fresh(), gone.promise]))) throw unavailable();
			} finally {
				caller.removeEventListener("abort", leave);
			}
		},
		close(): Promise<void> {
			if (closing !== undefined) return closing;
			const ended = Promise.withResolvers<void>();
			closing = ended.promise;
			unfollow();
			stop.abort();
			next?.resolve(false);
			next = undefined;
			store.end(at("closed"));
			void Promise.allSettled([...working]).then(() => ended.resolve());
			return closing;
		},
	});
}
