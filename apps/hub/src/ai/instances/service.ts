import type { Ulid } from "@draftyak/protocol/scalars";
import type { CredentialKindRegistry } from "../../credentials/registry.ts";
import { type CredentialActor, CredentialVault } from "../../credentials/vault.ts";
import { isThenable } from "../../extensions/values.ts";
import { MAX_WAIT_MS, type TimerClock, withDeadline } from "../../kernel/clock.ts";
import type { MasterKey } from "../../kernel/master-key.ts";
import type { HubSession } from "../../lifecycle/session.ts";
import {
	type AiProfileDestination,
	type AiProfileRegistry,
	aiProfileDestination,
	createBuiltinAiProfileRegistry,
} from "../../plugins/broker/ai/index.ts";
import { BUNDLED_PLUGINS, type BundledPlugin } from "../../plugins/installer/policy.ts";
import { HubStore, type SqlTransaction } from "../../store/store.ts";
import { refuse } from "./configuration.ts";
import { type AiInstanceKeys, createAiInstanceKeys } from "./keys.ts";
import {
	createInstanceLifecycleRegistry,
	type InstanceDestinationData,
	InstanceLifecycleError,
	type InstanceLifecycleRegistry,
} from "./lifecycle.ts";
import { type AiInstance, type AiInstances, createAiInstances } from "./store.ts";

/** The owner's provider instances for as long as one original session is open. */
export interface NativeAiInstances {
	/** Reads and changes in the caller's own transaction. Only `remove` below deletes. */
	readonly records: Omit<AiInstances, "remove">;
	/** For the approval of a key: what it would be for, and the one place that stores it. */
	readonly keys: AiInstanceKeys;
	/**
	 * Where a plugin's instances with this profile send their drafts. Undefined unless the hub has
	 * the plugin and it serves the profile.
	 */
	offers(pluginId: string, profile: string): AiProfileDestination | undefined;
	/**
	 * Where a credential kind registers what it finishes before a removal, and the hosts it calls,
	 * for this session. What it registers with lifecycle.ts itself is asked in every session.
	 */
	readonly lifecycle: Pick<
		InstanceLifecycleRegistry<Ulid>,
		"registerBeforeRemove" | "registerInstanceHosts"
	>;
	/**
	 * Adds what else goes with an instance, such as what its owner allowed it. `work` runs at once in
	 * the transaction that deletes the instance, before it goes. If it throws, everything stays.
	 */
	registerRemoval(work: InstanceWork): void;
	/**
	 * Adds what ends when an instance gets another address or another answer about training, such as
	 * what its owner allowed it as it was. `work` runs at once in the transaction of that change. If it
	 * throws, the instance stays as it was.
	 */
	registerChange(work: InstanceWork): void;
	/**
	 * The hosts an instance's data can reach, as the Security Center lists them: the server its
	 * drafts go to, and those its credential kinds call for it.
	 */
	destinations(instance: AiInstance): Promise<InstanceDestinationData>;
	/**
	 * Takes an instance out of use, waits until every credential kind has finished with it, and only
	 * then deletes it with its credentials. The answer is the kinds' notice codes, such as a session
	 * that its vendor may not have ended, for the owner to see. `authorize` throws if the caller may
	 * not remove the instance, and is asked again after the wait.
	 *
	 * When a kind refuses, or needs longer than 15 seconds, nothing is deleted. The instance stays in
	 * state removing and can't draft, and its removal can be asked for again, also after a restart. A
	 * kind can then be called again while its last call still runs.
	 *
	 * Until the instance is deleted or the session closes, no notice is lost: the answer has each one
	 * once, also from a kind that answered too late or beside a refusal. The next session has only
	 * what the kinds say again.
	 */
	remove(
		ownerUserId: string,
		id: string,
		authorize: (tx: SqlTransaction) => void,
		actor?: CredentialActor,
	): Promise<readonly string[]>;
}

export type InstanceWork = (
	tx: SqlTransaction,
	instance: AiInstance,
	actor: CredentialActor | undefined,
) => void;

/** Internal session lifetime seam; it is not a second public construction entry. */
export interface NativeAiInstancesHandle {
	get(): NativeAiInstances;
	/** Refuses every later use and ends each wait, whether or not a kind still answers. */
	beginClose(): void;
	close(): Promise<void>;
}

/** What a session's optional module decides about every instance. */
export interface NativeAiInstancesModule {
	readonly profiles: AiProfileRegistry;
	readonly credentialKinds: CredentialKindRegistry;
	/** Holds the callbacks that the module registered. */
	readonly lifecycle: InstanceLifecycleRegistry<Ulid>;
}
export interface NativeAiInstancesParts {
	/** Returns the original session while it is open and refuses afterwards. */
	readonly admitted: () => Pick<HubSession, "store" | "audit">;
	readonly masterKey: MasterKey;
	readonly clock: TimerClock;
	/** Undefined without one. Required, so that a session can't leave its module out unnoticed. */
	readonly module: NativeAiInstancesModule | undefined;
	/** The hub's own plugins and those of its module. Without them the hub's own count. */
	readonly plugins?: readonly BundledPlugin[];
}

/** The most notices that are kept for one instance. The first ones stay. */
const MAX_NOTICES = 32;
const writeStore = HubStore.prototype.write;

export function createNativeAiInstancesHandle(
	parts: NativeAiInstancesParts,
): NativeAiInstancesHandle {
	const { masterKey, clock, module, plugins = BUNDLED_PLUGINS } = parts;
	const pending = new Set<Promise<unknown>>();
	const removals: InstanceWork[] = [];
	const changes: InstanceWork[] = [];
	const rounds = new Map<string, Promise<unknown>>();
	/** What the kinds have answered about each instance that is being removed. */
	const notices = new Map<string, Set<string>>();
	const stopping = new AbortController();
	let vault: CredentialVault | undefined;
	let facade: NativeAiInstances | undefined;
	let closing: Promise<void> | undefined;

	function active(): Pick<HubSession, "store" | "audit"> {
		if (!stopping.signal.aborted)
			try {
				return parts.admitted();
			} catch {
				/* The one refusal below carries no cause. */
			}
		return refuse("AI_INSTANCE_UNAVAILABLE");
	}
	const whileOpen =
		<Input extends unknown[], Output>(work: (...input: Input) => Output) =>
		(...input: Input): Output => {
			active();
			return work(...input);
		};
	function track<T>(work: () => Promise<T>): Promise<T> {
		const running = (async (): Promise<T> => {
			active();
			return work();
		})();
		const settled = running.then(
			() => void pending.delete(settled),
			() => void pending.delete(settled),
		);
		pending.add(settled);
		return running;
	}
	/** The kinds' answer. One that fails, takes too long or outlives the session is a refusal. */
	async function answered<T>(ask: (signal: AbortSignal) => Promise<T>): Promise<T> {
		let failure: unknown;
		const answer = await withDeadline(
			clock,
			MAX_WAIT_MS,
			(signal) =>
				ask(signal).catch((error: unknown) => {
					failure = error;
					throw error;
				}),
			stopping.signal,
		);
		if (answer.ok) return answer.value;
		if (failure instanceof InstanceLifecycleError) throw failure;
		return refuse("AI_INSTANCE_UNAVAILABLE");
	}

	const get = (): NativeAiInstances => {
		const { store, audit } = active();
		if (facade) return facade;
		vault ??= new CredentialVault(store, audit, masterKey, clock, module?.credentialKinds);
		const lifecycle = module?.lifecycle ?? createInstanceLifecycleRegistry<Ulid>();
		const profiles = module?.profiles ?? createBuiltinAiProfileRegistry();
		const offers = (pluginId: string, profile: string): AiProfileDestination | undefined =>
			plugins.some(
				({ id, kind, profiles: served }) =>
					id === pluginId && kind === "ai-provider" && served.includes(profile),
			)
				? aiProfileDestination(profiles, profile)
				: undefined;
		const instances = createAiInstances({
			store,
			audit,
			masterKey,
			vault,
			profiles,
			clock,
			...(module && { credentialKinds: module.credentialKinds }),
		});

		const keys = createAiInstanceKeys({
			instances,
			vault,
			credentialKinds: module?.credentialKinds,
			serves: (pluginId, profile) => offers(pluginId, profile) !== undefined,
		});

		function noticesOf(id: string): Set<string> {
			const known = notices.get(id) ?? new Set();
			notices.set(id, known);
			return known;
		}
		/** Removals of one instance that wait at the same time share one round of calls. */
		function finished(id: string, known: Set<string>): Promise<unknown> {
			const running = rounds.get(id);
			if (running) return running;
			const onNotice = (notice: string): void => {
				if (known.size < MAX_NOTICES) known.add(notice);
			};
			const round = answered((signal) => lifecycle.beforeRemove(id, { signal, onNotice })).finally(
				() => rounds.delete(id),
			);
			rounds.set(id, round);
			return round;
		}
		/** Work that isn't done when it returns has failed. */
		function run(works: readonly InstanceWork[], ...input: Parameters<InstanceWork>): void {
			for (const work of works) if (isThenable(work(...input))) refuse("AI_INSTANCE_UNAVAILABLE");
		}
		const configure: AiInstances["configure"] = (tx, ownerUserId, id, seen, wanted, actor) => {
			const held = instances.get(tx, ownerUserId, id);
			const saved = instances.configure(tx, ownerUserId, id, seen, wanted, actor);
			if (held?.endpoint !== saved.endpoint || held.training !== saved.training)
				run(changes, tx, saved, actor);
			return saved;
		};
		function step(
			authorize: (tx: SqlTransaction) => void,
			work: (tx: SqlTransaction) => void,
		): void {
			writeStore.call(active().store, (tx: SqlTransaction) => {
				// A check that is still running has allowed nothing yet.
				if (isThenable(authorize(tx))) refuse("AI_INSTANCE_UNAVAILABLE");
				// It can have ended the session.
				active();
				work(tx);
			});
		}
		facade = Object.freeze<NativeAiInstances>({
			records: Object.freeze({
				list: whileOpen(instances.list),
				get: whileOpen(instances.get),
				find: whileOpen(instances.find),
				forDrafting: whileOpen(instances.forDrafting),
				create: whileOpen(instances.create),
				configure: whileOpen(configure),
				setState: whileOpen(instances.setState),
			}),
			keys: Object.freeze({ find: whileOpen(keys.find), set: whileOpen(keys.set) }),
			offers: whileOpen(offers),
			lifecycle: Object.freeze({
				registerBeforeRemove: whileOpen(lifecycle.registerBeforeRemove),
				registerInstanceHosts: whileOpen(lifecycle.registerInstanceHosts),
			}),
			registerRemoval: whileOpen((work: InstanceWork) => void removals.push(work)),
			registerChange: whileOpen((work: InstanceWork) => void changes.push(work)),
			destinations: ({ id, endpoint }) =>
				track(() => answered(() => lifecycle.destinationData(id, [new URL(endpoint).hostname]))),
			remove: (ownerUserId, id, authorize, actor) =>
				track(async () => {
					step(authorize, (tx) => {
						instances.setState(tx, ownerUserId, id, "removing", actor);
					});
					const known = noticesOf(id);
					await finished(id, known);
					step(authorize, (tx) => {
						const instance = instances.get(tx, ownerUserId, id);
						// Of two removals that waited together the first leaves nothing for the second.
						if (!instance) return;
						run(removals, tx, instance, actor);
						instances.remove(tx, ownerUserId, id, actor);
					});
					notices.delete(id);
					return Object.freeze([...known]);
				}),
		});
		return facade;
	};
	const beginClose = (): void => {
		stopping.abort();
		notices.clear();
	};
	const close = (): Promise<void> => {
		beginClose();
		closing ??= Promise.allSettled([...pending]).then(() => vault?.destroy());
		return closing;
	};
	return Object.freeze({ get, beginClose, close });
}
