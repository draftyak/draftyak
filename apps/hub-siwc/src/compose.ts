import { isProxy } from "node:util/types";
import type {
	AdminOpHandler,
	AdminOpRegistry,
	AiProfileRegistration,
	AiProfileRegistry,
	AuditChain,
	CredentialRefreshError,
	CredentialVault,
	EgressPolicy,
	HubStore,
	ProviderHttpBroker,
	TimerClock,
} from "@draftyak/hub";
import type { InstanceLifecycleRegistry } from "../../hub/src/ai/instances/lifecycle.ts";
import type {
	CredentialKindRegistry,
	CredentialRefusal,
} from "../../hub/src/credentials/registry.ts";
import type { SiwcAuthBase, SiwcNetwork } from "./auth-host.ts";
import {
	createSiwcBroker,
	SIWC_OUTAGES,
	type SiwcAudit,
	type SiwcBroker,
	type SiwcBrokerHub,
	type SiwcPlanBroker,
} from "./broker.ts";
import {
	composeSiwcCredentials,
	type SiwcCredentialDeps,
	type SiwcCredentialHooks,
	type SiwcCredentials,
	type SiwcKindRegistration,
	type SiwcVaultPort,
} from "./credential.ts";
import {
	createSiwcInstanceGate,
	type SiwcInstanceInfo,
	type SiwcInstances,
} from "./instance-gate.ts";
import { siwcNamespace } from "./registration.ts";
import { siwcBeforeRemove } from "./removal.ts";
import { createSiwcSignIn, registerSiwcSignIn, type SiwcSignIn } from "./signin.ts";
import { type SiwcSignInWindow, type SiwcWindowHub, siwcSignInWindow } from "./signin-window.ts";
import { siwcHostsFor } from "./state.ts";

export const SIWC_SIGN_IN_AUTH_KIND = "oauth2-dynamic-agent";

export interface SiwcPlanParts {
	readonly registry: AiProfileRegistry;
	readonly wrap: (inner: ProviderHttpBroker) => SiwcPlanBroker;
	readonly beginCall: SiwcBroker["beginSiwcCall"];
	readonly closeCall: SiwcBroker["closeSiwcCall"];
}

function plain(value: unknown): value is object {
	if (value === null || typeof value !== "object" || isProxy(value)) return false;
	const prototype: unknown = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function own(value: object, key: PropertyKey): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

export function siwcSignInInstances(lookup: (instance: string) => unknown): SiwcInstances {
	return Object.freeze({
		describe(instance: string): SiwcInstanceInfo | undefined {
			try {
				const answer: unknown = lookup(instance);
				if (!plain(answer)) return undefined;
				const name = own(answer, "name");
				const auth = own(answer, "auth");
				if (typeof name !== "string" || !plain(auth)) return undefined;
				if (own(auth, "kind") !== SIWC_SIGN_IN_AUTH_KIND) return undefined;
				return Object.freeze({ name, auth });
			} catch {
				return undefined;
			}
		},
	});
}

export function siwcPlanParts(hub: SiwcBrokerHub, audit: SiwcAudit): SiwcPlanParts {
	const broker = createSiwcBroker(hub);
	return Object.freeze({
		registry: broker.createSiwcAiProfileRegistry(audit),
		wrap: (inner: ProviderHttpBroker) => broker.guardSiwcPlanBroker(inner, audit),
		beginCall: broker.beginSiwcCall,
		closeCall: broker.closeSiwcCall,
	});
}

// The hub's composition types, with the members that this package serves so far.
type Lifecycle = InstanceLifecycleRegistry<string>;
export interface HubCompositionContext {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly clock: TimerClock;
	readonly egressPolicy: EgressPolicy;
	readonly vault: CredentialVault;
	readonly lookup: (instance: string) => SiwcInstanceInfo | undefined;
	readonly adminOps: AdminOpRegistry;
	readonly lifecycle: Pick<Lifecycle, "registerBeforeRemove" | "registerInstanceHosts">;
}
export interface HubComposed {
	readonly registry: AiProfileRegistry;
	readonly wrap: (inner: ProviderHttpBroker) => SiwcPlanBroker;
	beginCall(options: Parameters<SiwcBroker["beginSiwcCall"]>[0]): object;
	closeCall(call: object): void;
	approvalWindow(hub: SiwcWindowHub): SiwcSignInWindow;
	close(): Promise<void>;
}
export interface HubComposition {
	readonly entry: { readonly namespace: string; readonly migrations: string };
	readonly credentialKinds: CredentialKindRegistry;
	compose(context: HubCompositionContext): Promise<HubComposed>;
}
export interface HubCompositionRuntime extends SiwcNetwork, SiwcBrokerHub {
	readonly CredentialRefusal: typeof CredentialRefusal;
	readonly CredentialKindRegistry: new () => CredentialKindRegistry;
	readonly CredentialRefreshError: typeof CredentialRefreshError;
	readonly newId: (now: number) => string;
}
export type HubCompositionAdapter = (runtime: HubCompositionRuntime) => HubComposition;

export interface SiwcComposePorts {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly clock: TimerClock;
	readonly newId: (now: number) => string;
	readonly auth: SiwcAuthBase;
	readonly vault: SiwcVaultPort;
	readonly broker: SiwcBrokerHub;
	readonly refusal: SiwcCredentialDeps["refusal"];
	readonly refreshFailure: SiwcCredentialDeps["refreshFailure"];
	readonly instances: { describe(instance: string): unknown };
}
export interface SiwcComposeHooks {
	readonly adminOps: AdminOpRegistry;
	readonly credentialKinds: Pick<CredentialKindRegistry, "registerCredentialKind">;
	readonly lifecycle: Pick<Lifecycle, "registerBeforeRemove" | "registerInstanceHosts">;
}
export interface SiwcComposition extends SiwcPlanParts {
	approvalWindow(hub: SiwcWindowHub): SiwcSignInWindow;
	close(): Promise<void>;
	settled(): Promise<void>;
	toJSON(): "[REDACTED]";
}

type Recorded =
	| readonly ["registerCredentialKind", string, SiwcKindRegistration]
	| readonly ["registerAdminOp", string, AdminOpHandler];

const OBJECTS = ["store", "audit", "vault", "clock", "auth", "broker", "instances"] as const;
const FUNCTIONS = ["refusal", "refreshFailure", "newId"] as const;
const HOOKS = ["adminOps", "credentialKinds", "lifecycle"] as const;
const stores = new WeakSet<object>();
const refused = (): Error => new Error("Sign-in composition refused");
const redacted = (): "[REDACTED]" => "[REDACTED]";
const shown = (): string => "[SiwcComposition]";

function fields<T extends object>(value: T, keys: readonly (keyof T & string)[]): T {
	if (!plain(value) || Reflect.ownKeys(value).length !== keys.length) throw refused();
	const read: Partial<T> = {};
	for (const key of keys) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) throw refused();
		read[key] = descriptor.value;
	}
	return read as T;
}

function member<T extends object, K extends keyof T>(holder: T, name: K): T[K] {
	let value: unknown;
	try {
		value = typeof holder === "object" && holder !== null ? Reflect.get(holder, name) : undefined;
	} catch {
		throw refused();
	}
	if (typeof value !== "function") throw refused();
	return value as T[K];
}

function checked(ports: SiwcComposePorts, hooks: SiwcComposeHooks) {
	const port = fields(ports, [...OBJECTS, ...FUNCTIONS]);
	const hook = fields(hooks, HOOKS);
	if (OBJECTS.some((key) => typeof port[key] !== "object" || port[key] === null)) throw refused();
	if (FUNCTIONS.some((key) => typeof port[key] !== "function")) throw refused();
	for (const name of ["monotonicMs", "after"] as const) member(port.clock, name);
	return {
		...port,
		...hook,
		wallMs: member(port.clock, "wallMs"),
		registerAdminOp: member(hook.adminOps, "registerAdminOp"),
		registerCredentialKind: member(hook.credentialKinds, "registerCredentialKind"),
		registerBeforeRemove: member(hook.lifecycle, "registerBeforeRemove"),
		registerInstanceHosts: member(hook.lifecycle, "registerInstanceHosts"),
	};
}

export async function composeSiwc(
	ports: SiwcComposePorts,
	hooks: SiwcComposeHooks,
): Promise<SiwcComposition> {
	const input = checked(ports, hooks);
	const { store, audit, vault, clock, auth, newId, refusal, refreshFailure } = input;
	if (stores.has(store)) throw refused();
	stores.add(store);
	let credentials: SiwcCredentials | undefined;
	let signIn: SiwcSignIn | undefined;
	const settled = async (): Promise<void> => {
		await signIn?.settled();
		await credentials?.settled();
	};
	try {
		await store.migrate("siwc");
		const gate = createSiwcInstanceGate();
		const instances = siwcSignInInstances((instance) => input.instances.describe(instance));
		// The row names the instance alone, or nobody when no hub call was running.
		const denied: SiwcAudit = ({ instance, problems }) => {
			if (problems.some((problem) => SIWC_OUTAGES.includes(problem))) return;
			const at = Reflect.apply(input.wallMs, clock, []);
			store.write((tx) =>
				audit.append(tx, {
					id: newId(at),
					at,
					action: "broker.denied.on_demand",
					actor: instance === null ? { kind: "hub", id: null } : { kind: "plugin", id: instance },
					refs: instance === null ? {} : { instance },
				}),
			);
		};
		const parts = siwcPlanParts(input.broker, denied);
		const recorded: Recorded[] = [];
		const recording: SiwcCredentialHooks = Object.freeze({
			registerCredentialKind(kind: string, registration: SiwcKindRegistration): void {
				recorded.push(["registerCredentialKind", kind, registration]);
			},
			registerAdminOp(kind: string, handler: AdminOpHandler): void {
				recorded.push(["registerAdminOp", kind, handler]);
			},
		});
		const deps = { store, audit, vault, clock, auth, instances, gate, refreshFailure, refusal };
		credentials = composeSiwcCredentials(recording, Object.freeze(deps));
		const made = credentials;
		const [first, second] = recorded;
		if (
			recorded.length !== 2 ||
			first?.[0] !== "registerCredentialKind" ||
			second?.[0] !== "registerAdminOp"
		)
			throw refused();
		Reflect.apply(input.registerCredentialKind, input.credentialKinds, [first[1], first[2]]);
		Reflect.apply(input.registerAdminOp, input.adminOps, [second[1], second[2]]);
		const hints = Object.freeze({
			signInHint: (instance: string, signal: AbortSignal) => made.signInHint(instance, signal),
			settled: () => made.settled(),
		});
		const sink = made.tokenSink;
		signIn = createSiwcSignIn({ clock, store, audit, auth, sink, hints, instances, gate });
		const started = signIn;
		registerSiwcSignIn(input.adminOps, started);
		Reflect.apply(input.registerBeforeRemove, input.lifecycle, [first[1], siwcBeforeRemove(made)]);
		const hostsFor = siwcHostsFor(instances);
		Reflect.apply(input.registerInstanceHosts, input.lifecycle, [first[1], hostsFor]);
		let closing: Promise<void> | undefined;
		const close = (): Promise<void> => {
			closing ??= (async () => {
				started.close();
				await made.close();
				await settled();
			})();
			return closing;
		};
		const composition: SiwcComposition = Object.assign(Object.create(null) as object, {
			registry: parts.registry,
			wrap: parts.wrap,
			beginCall: parts.beginCall,
			closeCall: parts.closeCall,
			approvalWindow: (hub: SiwcWindowHub) => siwcSignInWindow(started, instances, hub),
			close,
			settled,
			toJSON: redacted,
			[Symbol.for("nodejs.util.inspect.custom")]: shown,
		});
		return Object.freeze(composition);
	} catch {
		try {
			signIn?.close();
			await credentials?.close();
			await settled();
		} catch {
			throw refused();
		}
		throw refused();
	}
}

const NETWORK = [
	"captureEgressPolicy",
	"resolveEgressAnswers",
	"validateEgressAnswers",
	"createPinnedHttpsConnection",
] as const;
const BROKER = [
	"createAiProfileRegistry",
	"builtinRegistrations",
	"refuse",
	"AiVerificationError",
	"ProviderHttpError",
	"responsesSchema",
] as const;
const CLASSES = ["CredentialRefusal", "CredentialKindRegistry", "CredentialRefreshError"] as const;
const CONTEXT = [
	"store",
	"audit",
	"clock",
	"egressPolicy",
	"vault",
	"lookup",
	"adminOps",
	"lifecycle",
] as const;
const VAULT = [
	"createInTransaction",
	"replaceInTransaction",
	"invalidateInTransaction",
	"purgeInTransaction",
	"purgeOwnerInTransaction",
	"describeInTransaction",
	"withCredential",
	"withRevocableCredential",
	"assertRefreshCurrentInTransaction",
	"hasCredentialInTransaction",
] as const satisfies readonly (keyof SiwcVaultPort & keyof CredentialVault)[];

function pick<T extends object, K extends keyof T>(from: T, keys: readonly K[]): Pick<T, K> {
	const picked: Partial<Pick<T, K>> = {};
	for (const key of keys) picked[key] = from[key];
	return Object.freeze(picked) as Pick<T, K>;
}

/** What a registration may hold. A hosted profile also names the one address of its drafts. */
function memberType(key: PropertyKey): string | undefined {
	if (key === "profile" || key === "endpoint") return "string";
	return key === "verify" || key === "verifyMetadata" ? "function" : undefined;
}

// The entries it checked, in a new list: the given one's own iterator could answer others.
function registrations(value: unknown): readonly AiProfileRegistration[] {
	if (!Array.isArray(value) || isProxy(value) || !Object.isFrozen(value)) throw refused();
	const copy: AiProfileRegistration[] = [];
	for (let at = 0; at < value.length; at++) {
		const entry = own(value, String(at));
		if (typeof entry !== "object" || entry === null || isProxy(entry) || !Object.isFrozen(entry))
			throw refused();
		const keys = Reflect.ownKeys(entry);
		if (!keys.includes("profile") || !keys.includes("verify")) throw refused();
		for (const key of keys) if (typeof own(entry, key) !== memberType(key)) throw refused();
		copy.push(entry as AiProfileRegistration);
	}
	return Object.freeze(copy);
}

function runtimeList(runtime: HubCompositionRuntime): HubCompositionRuntime {
	const keys = [...NETWORK, ...BROKER, ...CLASSES, "newId"] as const;
	const list = fields(runtime, keys);
	for (const key of keys)
		if (key !== "builtinRegistrations" && typeof list[key] !== "function") throw refused();
	return { ...list, builtinRegistrations: registrations(list.builtinRegistrations) };
}

function holder(list: HubCompositionRuntime): CredentialKindRegistry {
	try {
		return new list.CredentialKindRegistry();
	} catch {
		throw refused();
	}
}

function vaultPort(vault: object): SiwcVaultPort {
	const port: Record<string, unknown> = {};
	for (const name of VAULT) {
		const method = member(vault as SiwcVaultPort, name);
		port[name] = (...args: unknown[]): unknown => Reflect.apply(method, vault, args);
	}
	return Object.freeze(port) as unknown as SiwcVaultPort;
}

function siwcPorts(list: HubCompositionRuntime, context: HubCompositionContext) {
	const given = fields(context, CONTEXT);
	try {
		const { allowLocal } = list.captureEgressPolicy(given.egressPolicy);
		if (allowLocal !== false && allowLocal !== undefined) throw refused();
	} catch {
		throw refused();
	}
	const refusal: SiwcCredentialDeps["refusal"] = (code, status, recovery) => {
		const made = new list.CredentialRefusal(code, recovery);
		if (made.status !== status) throw new TypeError("Credential refusal mismatch");
		return made;
	};
	const refreshFailure: SiwcCredentialDeps["refreshFailure"] = (failure) => {
		if (failure !== "temporary") throw new TypeError("Credential refresh failure refused");
		return new list.CredentialRefreshError(failure);
	};
	const network = pick(list, NETWORK);
	const ports: SiwcComposePorts = Object.freeze({
		store: given.store,
		audit: given.audit,
		clock: given.clock,
		newId: list.newId,
		auth: Object.freeze({ network, policy: given.egressPolicy, clock: given.clock }),
		vault: vaultPort(given.vault),
		broker: pick(list, BROKER),
		refusal,
		refreshFailure,
		instances: Object.freeze({ describe: given.lookup }),
	});
	return { ports, adminOps: given.adminOps, lifecycle: given.lifecycle };
}

const adapter: HubCompositionAdapter = Object.freeze(
	(runtime: HubCompositionRuntime): HubComposition => {
		const list = runtimeList(runtime);
		const credentialKinds = holder(list);
		return Object.freeze({
			entry: siwcNamespace(),
			credentialKinds,
			async compose(context: HubCompositionContext): Promise<SiwcComposition> {
				const { ports, adminOps, lifecycle } = siwcPorts(list, context);
				return composeSiwc(ports, Object.freeze({ adminOps, credentialKinds, lifecycle }));
			},
		});
	},
);

export default adapter;
