import type { ApiCallOptions, ApiClient } from "@draftyak/client";
import { TrainingPosture } from "@draftyak/protocol/entities/tool";
import { Ulid } from "@draftyak/protocol/scalars";
import * as z from "zod";
import type { RoutingPermission } from "./AiRoutingScreen.tsx";

/** One provider instance as the hub lists it. Nothing in it tells about a key. */
export interface ProviderInstance {
	readonly id: string;
	readonly name: string;
	readonly pluginId: string;
	readonly profile: string;
	readonly endpoint: string;
	readonly model: string | null;
	readonly training: TrainingPosture;
	/** Grows with every change of the instance. */
	readonly configurationRevision: number;
	readonly state: "enabled" | "disabled" | "removing";
	/** Null for a server known by name, which the hub looks up before each draft. */
	readonly destination: "local" | "local-network" | "cloud" | null;
}

/**
 * Why no provider drafts for an account: the owner chose none, the account isn't active, the chosen
 * one isn't what it was, nothing allows it the content, or the hub can't read its record.
 */
export type ChoiceRefusal = "not-chosen" | "account" | "provider" | "not-allowed" | "unavailable";

/** The provider that drafts for one account, and what the owner allowed for it. */
export interface AccountRouting {
	readonly accountId: string;
	/** Moves with every choice. The hub refuses a choice made for an older one. */
	readonly revision: number;
	readonly providerId: string | null;
	/** Null if there is a provider. */
	readonly refusal: ChoiceRefusal | null;
	/** Whether that provider also drafts without being asked. */
	readonly automatic: boolean;
	readonly permissions: readonly RoutingPermission[];
}

/**
 * What holds after a choice. One that came after another device's, or for a provider that nothing
 * allows the content, changed nothing.
 */
export interface ProviderChoiceAnswer {
	readonly outcome: "chosen" | "stale" | "refused";
	readonly routing: AccountRouting;
}

export type ProviderFormat = "json_schema" | "json_object" | "ollama";

/** A server of the owner's own. A hosted provider's address is the hub's. */
export interface ProviderServer {
	readonly endpoint: string;
	readonly format: ProviderFormat;
	readonly allowPlaintextLan: boolean;
}

/** What the owner fills in. The key is never part of it. */
export interface NewProvider {
	readonly name: string;
	readonly pluginId: string;
	readonly profile: string;
	readonly model: string;
	readonly training: TrainingPosture;
	/** Null for a hosted provider. */
	readonly server: ProviderServer | null;
}

/**
 * Only the parts that are given change. A new address deletes the key the hub holds, and comes with
 * the owner's answer about training there. Another address or answer also ends every account's
 * permission and choice for the provider.
 */
export interface ProviderChange {
	/** The revision that the owner saw. The hub refuses a change of an older one. */
	readonly configurationRevision: number;
	readonly model?: string;
	readonly training?: TrainingPosture;
	readonly server?: ProviderServer;
}

/**
 * stale: the hub holds something newer than the page showed, or nothing anymore. invalid: it doesn't
 * accept the name, model or address. limit: it holds as many providers as it can.
 */
export type InstanceAnswer =
	| { readonly outcome: "saved"; readonly instance: ProviderInstance }
	| { readonly outcome: "stale" | "invalid" | "limit" };

/** The notices are codes for what the hub couldn't confirm, such as a session at the provider. */
export type RemovalAnswer =
	| { readonly outcome: "removed"; readonly notices: readonly string[] }
	| { readonly outcome: "stale" };

/** What the approval window of the desktop app shows. It looks up everything but the ids itself. */
export type ProviderReview =
	| {
			readonly kind: "policy.routing-loosen";
			readonly ids: readonly [accountId: string, instanceId: string];
	  }
	| { readonly kind: "tool.secret-set"; readonly ids: readonly [instanceId: string] };

export type ReviewAnswer = "opened" | "FORBIDDEN" | "STALE" | "UNAVAILABLE";

/** The hub's calls for providers, and the approval window that only the desktop app has. */
export interface ProviderCalls {
	listAiInstances(
		options?: ApiCallOptions,
	): Promise<{ readonly instances: readonly ProviderInstance[] }>;
	getAccountRouting(accountId: string, options?: ApiCallOptions): Promise<AccountRouting>;
	withdrawProvider(
		accountId: string,
		instanceId: string,
		options?: ApiCallOptions,
	): Promise<unknown>;
	/** Null takes the choice back. The revision is the one that the owner saw. */
	chooseAccountProvider(
		accountId: string,
		instanceId: string | null,
		revision: number,
		options?: ApiCallOptions,
	): Promise<ProviderChoiceAnswer>;
	createAiInstance(instance: NewProvider, options?: ApiCallOptions): Promise<InstanceAnswer>;
	changeAiInstance(
		instanceId: string,
		change: ProviderChange,
		options?: ApiCallOptions,
	): Promise<InstanceAnswer>;
	/** Can be repeated for an instance that is being removed. */
	removeAiInstance(instanceId: string, options?: ApiCallOptions): Promise<RemovalAnswer>;
	openReview(review: ProviderReview, signal: AbortSignal): Promise<ReviewAnswer>;
	/** Whether the hub and that window know how to ask for a key. */
	readonly takesKeys: boolean;
}

/** What is missing isn't available in this version, or not in this kind of window. */
export interface ProviderPort extends Pick<ApiClient, "pageAccounts">, Partial<ProviderCalls> {}

const MAX_INSTANCES = 32;
const LAPSES = ["provider", "account", "device", "other"] as const;
const REFUSALS = ["not-chosen", "account", "provider", "not-allowed", "unavailable"] as const;

const Instance = z.strictObject({
	id: Ulid,
	name: z.string().min(1).max(64),
	pluginId: z.string().min(1).max(214),
	profile: z.string().min(1).max(64),
	endpoint: z.string().min(1).max(2048),
	model: z.string().min(1).max(256).nullable(),
	training: TrainingPosture,
	configurationRevision: z.int().positive(),
	state: z.enum(["enabled", "disabled", "removing"]),
	destination: z.enum(["local", "local-network", "cloud"]).nullable(),
});
const Instances = z.strictObject({ instances: z.array(Instance).max(MAX_INSTANCES) });
const Routing = z.strictObject({
	accountId: Ulid,
	revision: z.int().nonnegative(),
	providerId: Ulid.nullable(),
	refusal: z.enum(REFUSALS).nullable(),
	automatic: z.boolean(),
	permissions: z.array(
		z.strictObject({
			providerId: Ulid,
			since: z.int().nonnegative(),
			lapsed: z.enum(LAPSES).nullable(),
		}),
	),
});
const Choice = z.strictObject({
	outcome: z.enum(["chosen", "stale", "refused"]),
	routing: z.unknown(),
});
const Changed = z.discriminatedUnion("outcome", [
	z.strictObject({ outcome: z.literal("saved"), instance: Instance }),
	z.strictObject({ outcome: z.enum(["stale", "invalid", "limit"]) }),
]);
const Removed = z.discriminatedUnion("outcome", [
	z.strictObject({
		outcome: z.literal("removed"),
		notices: z.array(z.string().min(1).max(256)).max(MAX_INSTANCES),
	}),
	z.strictObject({ outcome: z.literal("stale") }),
]);

const oncePerId = (ids: readonly string[]): void => {
	if (new Set(ids).size !== ids.length) throw new Error("Providers unavailable");
};

/** Each of these throws for anything but a complete answer of its call. */
export function readInstances(answer: unknown): readonly ProviderInstance[] {
	const { instances } = Instances.parse(answer);
	oncePerId(instances.map(({ id }) => id));
	return instances;
}

export function readRouting(answer: unknown, accountId: string): AccountRouting {
	const routing = Routing.parse(answer);
	oncePerId(routing.permissions.map(({ providerId }) => providerId));
	if (
		routing.accountId !== accountId ||
		(routing.providerId === null) === (routing.refusal === null)
	)
		throw new Error("Providers unavailable");
	return routing;
}

export function readChoice(answer: unknown, accountId: string): ProviderChoiceAnswer {
	const { outcome, routing } = Choice.parse(answer);
	return { outcome, routing: readRouting(routing, accountId) };
}

export const readInstanceAnswer = (answer: unknown): InstanceAnswer => Changed.parse(answer);
export const readRemovalAnswer = (answer: unknown): RemovalAnswer => Removed.parse(answer);
