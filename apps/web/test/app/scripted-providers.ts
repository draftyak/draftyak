import type {
	AccountRouting,
	ProviderCalls,
	ProviderInstance,
	ProviderReview,
	ProviderServer,
} from "../../src/features/ai-routing/provider-port.ts";

export const id = (value: number): string => String(value).padStart(26, "0");

/** A hub's providers for the accounts 1 and 2, and the approval window of the desktop app. */
export interface ScriptedProviders {
	readonly calls: ProviderCalls;
	/** What the approval window was asked to show. */
	readonly reviews: readonly ProviderReview[];
	/** The owner enters the PIN in the window that was opened last. */
	confirm(): void;
	/** Another device changes the model of a provider. */
	changeModel(name: string, model: string): void;
	/** Another device removes a provider. */
	remove(name: string): void;
}

const HOSTED = {
	endpoint: "https://models.example.invalid/v1/messages",
	destination: "cloud",
} as const;

function placed({ endpoint }: ProviderServer): Pick<ProviderInstance, "endpoint" | "destination"> {
	const { hostname } = new URL(endpoint);
	const destination = hostname.startsWith("127.")
		? "local"
		: hostname.startsWith("192.168.")
			? "local-network"
			: null;
	return { endpoint, destination };
}

export function scriptedProviders(): ScriptedProviders {
	const reviews: ProviderReview[] = [];
	const instances = new Map<string, ProviderInstance>();
	const accounts = new Map<string, AccountRouting>(
		[1, 2].map((value) => [
			id(value),
			{
				accountId: id(value),
				revision: 0,
				providerId: null,
				refusal: "not-chosen",
				automatic: false,
				permissions: [],
			},
		]),
	);
	let made = 900;

	function permit(
		accountId: string,
		change: (entry: AccountRouting) => Partial<AccountRouting>,
	): AccountRouting {
		const entry = accounts.get(accountId);
		if (entry === undefined) throw new Error("DYTEST unknown account");
		const next = { ...entry, ...change(entry) };
		accounts.set(accountId, next);
		return next;
	}
	/** What is left of an account's entry once its permission for this provider is gone. */
	const without = (
		{ providerId, permissions }: AccountRouting,
		instanceId: string,
		refusal: "not-chosen" | "not-allowed",
	): Partial<AccountRouting> => ({
		...(providerId === instanceId && { providerId: null, refusal }),
		permissions: permissions.filter((known) => known.providerId !== instanceId),
	});
	/** Another address or answer about training, or a removal, ends what every account chose. */
	function forget(instanceId: string): void {
		for (const accountId of accounts.keys())
			permit(accountId, (entry) => without(entry, instanceId, "not-chosen"));
	}
	function change(before: ProviderInstance, asked: Partial<ProviderInstance>): ProviderInstance {
		const configurationRevision = before.configurationRevision + 1;
		const next = { ...before, ...asked, configurationRevision };
		instances.set(next.id, next);
		if (next.endpoint !== before.endpoint || next.training !== before.training) forget(next.id);
		return next;
	}

	function named(name: string): ProviderInstance {
		const instance = [...instances.values()].find((known) => known.name === name);
		if (instance === undefined) throw new Error("DYTEST unknown provider");
		return instance;
	}
	function remove(instanceId: string): void {
		instances.delete(instanceId);
		forget(instanceId);
	}

	return {
		reviews,
		confirm() {
			const review = reviews.at(-1);
			if (review?.kind !== "policy.routing-loosen") return;
			const [accountId, providerId] = review.ids;
			permit(accountId, ({ permissions }) => ({
				permissions: [
					...permissions.filter((known) => known.providerId !== providerId),
					{ providerId, since: 1000, lapsed: null },
				],
			}));
		},
		changeModel(name, model) {
			change(named(name), { model });
		},
		remove(name) {
			remove(named(name).id);
		},
		calls: {
			listAiInstances: async () => ({ instances: [...instances.values()] }),
			getAccountRouting: async (accountId) => permit(accountId, () => ({})),
			async withdrawProvider(accountId, instanceId) {
				permit(accountId, (entry) => without(entry, instanceId, "not-allowed"));
				return { consentWithdrawn: true, autoDraftStopped: false };
			},
			async chooseAccountProvider(accountId, instanceId, revision) {
				const now = permit(accountId, () => ({}));
				if (now.revision !== revision) return { outcome: "stale", routing: now };
				const next = {
					revision: revision + 1,
					providerId: instanceId,
					refusal: instanceId === null ? ("not-chosen" as const) : null,
				};
				return { outcome: "chosen", routing: permit(accountId, () => next) };
			},
			async createAiInstance({ server, ...asked }) {
				made++;
				const instance: ProviderInstance = {
					...asked,
					...(server === null ? HOSTED : placed(server)),
					id: id(made),
					configurationRevision: 1,
					state: "enabled",
				};
				instances.set(instance.id, instance);
				return { outcome: "saved", instance };
			},
			async changeAiInstance(instanceId, { configurationRevision, server, ...asked }) {
				const instance = instances.get(instanceId);
				if (instance?.configurationRevision !== configurationRevision) return { outcome: "stale" };
				const moved = server === undefined ? {} : placed(server);
				return { outcome: "saved", instance: change(instance, { ...asked, ...moved }) };
			},
			async removeAiInstance(instanceId) {
				remove(instanceId);
				return { outcome: "removed", notices: ["DYTEST_SESSION_OPEN"] };
			},
			async openReview(review) {
				reviews.push(review);
				return "opened";
			},
			takesKeys: true,
		},
	};
}
