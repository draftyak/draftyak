import { statSync } from "node:fs";
import path from "node:path";
import type { HubMode } from "@draftyak/protocol/hub-runtime";
import { AI_HTTP_PROFILES, type AiProfile } from "@draftyak/protocol/manifest/ai-http";
import type { Ulid } from "@draftyak/protocol/scalars";
import type { InstanceLifecycleRegistrar } from "../ai/instances/lifecycle.ts";
import type { InstanceLookup } from "../ai/instances/lookup.ts";
import type { AuditChain } from "../audit/chain.ts";
import type { AdminOpRegistry } from "../authz/admin-ops.ts";
import {
	type CredentialKindRegistry,
	type CredentialRefusal,
	isCredentialKindRegistry,
} from "../credentials/registry.ts";
import type { CredentialRefreshError, CredentialVault } from "../credentials/vault.ts";
import { denseArray, inertRecord, isIdentifier, isPlainFunction } from "../extensions/values.ts";
import type { DeviceFacts } from "../identity/devices.ts";
import type {
	AiProfileRegistration,
	AiProfileRegistry,
	createAiProfileRegistry,
} from "../plugins/broker/ai/profile-registry.ts";
import type { AiVerificationError } from "../plugins/broker/ai/types.ts";
import type {
	captureEgressPolicy,
	createPinnedHttpsConnection,
	EgressPolicy,
	resolveEgressAnswers,
	validateEgressAnswers,
} from "../plugins/broker/network/index.ts";
import type { ProviderHttpBroker, ProviderHttpError } from "../plugins/broker/provider-http.ts";
import type { GuardedProviderBroker } from "../plugins/broker/provider-production.ts";
import { BUNDLED_PLUGINS } from "../plugins/installer/policy.ts";
import { isModuleNamespace } from "../store/schema.ts";
import type { HubStore } from "../store/store.ts";
import type { TimerClock } from "./clock.ts";
import type { newId } from "./ids.ts";

/**
 * The module's own schema: its namespace and the absolute folder of its migrations. A backup copies
 * its tables but no credential of its kinds, so each table is an ordinary one with a primary key,
 * holds no secret and has no foreign key to a credential. It leaves out the hub's synced mail and
 * chat tables: an index, a trigger or a foreign key of the module on one of them makes every backup
 * fail, and so does an index or a trigger on any other table of the hub.
 */
export interface HubCompositionEntry {
	readonly namespace: string;
	readonly migrations: string;
}

/** Everything one session lends its module, from after the hub's migrations until close() ends. */
export interface HubCompositionContext {
	/** Opened with the module's entry, whose migrations have run after the hub's own. */
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly clock: TimerClock;
	/** For requests to fixed public hosts, so it never allows a local address. */
	readonly egressPolicy: EgressPolicy;
	/** Accepts the module's credential kinds beside the built-in ones. */
	readonly vault: CredentialVault;
	/**
	 * Finds the owner's instances that take a credential of the module's own kinds, in any state. It
	 * throws while the module composes, until the plugins are open, in a store callback and once the
	 * hub closes: then the hub can't tell, which only a request for a draft or a view may treat as no
	 * instance. Only a callback before a removal tells the module that one goes.
	 */
	readonly lookup: InstanceLookup;
	readonly adminOps: AdminOpRegistry;
	readonly lifecycle: InstanceLifecycleRegistrar<Ulid>;
}

export type HubCallOperation = "ai_describe" | "ai_models_list" | "ai_probe" | "ai_draft_generate";
/** One owner action in progress. Only the module that issued it can read it. */
export type HubCallHandle = object;

/** What only the hub knows of a review: how it runs, and a paired device's facts as they are now. */
export interface HubReviewPorts {
	readonly mode: HubMode;
	readonly device: (id: string) => DeviceFacts | undefined;
}
/**
 * What a device shows before its owner approves an operation on `ids`. A builder refuses by throwing
 * an error whose `code` the hub answers with. It may read the store, so call it outside a callback.
 */
export type HubReviewSubject = (
	ids: readonly string[],
	asked: { readonly device: string },
) => object;
export interface HubApprovalWindow {
	/** One builder for each kind of operation that a device may ask for. */
	readonly subjects: Readonly<Record<string, HubReviewSubject>>;
	/** Answers the device that approved operation `id`, and no other, with what it opens next. */
	authorization(id: string, device: string): { readonly status: number; readonly body: object };
}

/** Who asks, as the route admitted them: the owner's own session, or a confirmed device. */
export type HubStateCaller =
	| { readonly kind: "session" }
	| {
			readonly kind: "device";
			readonly admin: boolean;
			/** The app that runs this hub: the device that bootstrapped it over loopback. */
			readonly ownApp: boolean;
	  };
export interface HubStateAsk {
	readonly instance: Ulid;
	readonly caller: HubStateCaller;
	readonly mode: HubMode;
}

export interface HubComposed {
	readonly registry: AiProfileRegistry;
	/** A broker over `registry` is used only through this wrapper. */
	readonly wrap: (inner: ProviderHttpBroker) => GuardedProviderBroker;
	beginCall(options: {
		readonly instance: Ulid;
		readonly operation: HubCallOperation;
		readonly signal: AbortSignal;
	}): HubCallHandle;
	closeCall(call: HubCallHandle): void;
	/** Serves the approval window for the operations the module registered. */
	approvalWindow(ports: HubReviewPorts): HubApprovalWindow;
	/**
	 * What the owner may see of one instance, without a secret. The hub asks only for an instance that
	 * `lookup` finds. It refuses as a review builder does.
	 */
	readState(ask: HubStateAsk): object;
	/** The store closes only after this settles, whether it resolves or rejects. */
	close(): Promise<void>;
}

/**
 * A plugin that ships with the module, in the package `@draftyak/<id>`. Its pin, archive and
 * manifest pass every check that the hub's own bundled plugins pass.
 */
export interface HubCompositionPlugin {
	readonly id: string;
	readonly kind: "ai-provider";
	/** The only network profiles its manifest may name; no other bundled plugin has one of them. */
	readonly profiles: readonly AiProfile[];
}

/** One optional module for one session; a second session needs a second composition. */
export interface HubComposition {
	readonly entry: HubCompositionEntry;
	/** Admitted beside the hub's own bundled plugins, in this session only. */
	readonly plugins?: readonly HubCompositionPlugin[];
	/**
	 * Takes the module's kinds until compose ends; those it holds then keep answering. One for a
	 * profile of the hub's own ends the hub's open.
	 */
	readonly credentialKinds: CredentialKindRegistry;
	/**
	 * No answer within ten seconds counts as a failure, and a failure ends the hub's open. A later
	 * answer is dropped and its close() is never called. After a restore the module finds its tables
	 * as the backup held them and none of its credentials.
	 */
	compose(context: HubCompositionContext): Promise<HubComposed>;
}

/** The hub functions a module may use, handed over so that it imports none of them. */
export interface HubCompositionRuntime {
	readonly captureEgressPolicy: typeof captureEgressPolicy;
	readonly resolveEgressAnswers: typeof resolveEgressAnswers;
	readonly validateEgressAnswers: typeof validateEgressAnswers;
	readonly createPinnedHttpsConnection: typeof createPinnedHttpsConnection;
	readonly createAiProfileRegistry: typeof createAiProfileRegistry;
	readonly AiVerificationError: typeof AiVerificationError;
	readonly builtinRegistrations: readonly AiProfileRegistration[];
	readonly refuse: () => never;
	readonly responsesSchema: () => Record<string, unknown>;
	readonly ProviderHttpError: typeof ProviderHttpError;
	readonly CredentialRefusal: typeof CredentialRefusal;
	readonly CredentialKindRegistry: new () => CredentialKindRegistry;
	readonly CredentialRefreshError: typeof CredentialRefreshError;
	readonly newId: typeof newId;
}

export type HubCompositionAdapter = (runtime: HubCompositionRuntime) => HubComposition;
/** Imports the module's code, which gives its adapter as the default export. */
export type HubCompositionLoader = () => Promise<{ readonly default: HubCompositionAdapter }>;

const refused = (): TypeError => new TypeError("Hub composition refused");

/** Copies an entry once; a hub namespace or anything but an absolute folder refuses. */
export function captureCompositionEntry(value: unknown): HubCompositionEntry {
	try {
		const { namespace, migrations } = inertRecord(value, ["namespace", "migrations"], [], "config");
		if (
			isModuleNamespace(namespace) &&
			typeof migrations === "string" &&
			path.isAbsolute(migrations) &&
			statSync(migrations).isDirectory()
		)
			return Object.freeze({ namespace, migrations });
	} catch {
		/* Refused below, without the cause. */
	}
	throw refused();
}

/** The entry as the folders HubStore's migrations option takes, or none. */
export const entryMigrations = (
	entry: HubCompositionEntry | undefined,
): Readonly<Record<string, string>> => (entry ? { [entry.namespace]: entry.migrations } : {});

/** Copies the module's plugins once; an id or a profile that is already taken refuses. */
function captureCompositionPlugins(value: unknown): readonly HubCompositionPlugin[] {
	const ids = new Set(BUNDLED_PLUGINS.map((plugin) => plugin.id));
	const taken = new Set(BUNDLED_PLUGINS.flatMap((plugin) => plugin.profiles));
	// Each plugin needs a profile of its own, so there are never more plugins than profiles.
	const plugins = denseArray(value, AI_HTTP_PROFILES.length, "config").map((item) => {
		const { id, kind, profiles } = inertRecord(item, ["id", "kind", "profiles"], [], "config");
		const own = denseArray(profiles, AI_HTTP_PROFILES.length, "config").map((name) => {
			const profile = AI_HTTP_PROFILES.find((known) => known === name);
			if (profile === undefined || taken.has(profile)) throw refused();
			taken.add(profile);
			return profile;
		});
		if (!isIdentifier(id) || ids.has(id) || kind !== "ai-provider" || own.length === 0)
			throw refused();
		ids.add(id);
		return Object.freeze({ id, kind, profiles: Object.freeze(own) });
	});
	return Object.freeze(plugins);
}

/** Accepts only a frozen composition with its own members and no other, before any store opens. */
export function captureHubComposition(value: unknown): HubComposition {
	try {
		const { entry, plugins, credentialKinds, compose } = inertRecord(
			value,
			["entry", "credentialKinds", "compose"],
			["plugins"],
			"config",
		);
		if (
			Object.isFrozen(value) &&
			isCredentialKindRegistry(credentialKinds) &&
			isPlainFunction(compose)
		)
			return Object.freeze({
				entry: captureCompositionEntry(entry),
				...(plugins === undefined ? {} : { plugins: captureCompositionPlugins(plugins) }),
				credentialKinds,
				compose: (context: HubCompositionContext) =>
					Reflect.apply(compose, value, [context]) as Promise<HubComposed>,
			});
	} catch {
		/* Refused below, without the cause. */
	}
	throw refused();
}
