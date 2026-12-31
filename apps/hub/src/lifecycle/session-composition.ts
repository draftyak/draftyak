import type { Ulid } from "@draftyak/protocol/scalars";
import {
	type BeforeRemoveOptions,
	createInstanceLifecycleRegistry,
	type InstanceLifecycleRegistry,
} from "../ai/instances/lifecycle.ts";
import type { InstanceLookup } from "../ai/instances/lookup.ts";
import type { AuditChain } from "../audit/chain.ts";
import { type AdminOps, createAdminOps } from "../authz/admin-ops.ts";
import { CredentialKindRegistry, findProfileCredentialKind } from "../credentials/registry.ts";
import { CredentialVault } from "../credentials/vault.ts";
import { MODULE_TIMEOUT_MS } from "../extensions/registry.ts";
import { dataMember, isPlainFunction } from "../extensions/values.ts";
import type { DeviceRegistry } from "../identity/devices.ts";
import type { PinService } from "../identity/pin.ts";
import { type TimerClock, withDeadline } from "../kernel/clock.ts";
import type {
	HubCallHandle,
	HubComposed,
	HubComposition,
	HubCompositionContext,
	HubReviewPorts,
	HubStateAsk,
} from "../kernel/composition.ts";
import type { MasterKey } from "../kernel/master-key.ts";
import type { AiProfileRegistry } from "../plugins/broker/ai/profile-registry.ts";
import { builtinRegistrations } from "../plugins/broker/ai/verifiers.ts";
import { captureEgressPolicy } from "../plugins/broker/network/index.ts";
import type { HubStore } from "../store/store.ts";

/**
 * What a session offers the hub once its module is composed. The session alone closes it: from then
 * on everything here that runs the module's code refuses, while a call in progress can still end.
 */
export interface HubSessionComposition extends Omit<HubComposed, "close"> {
	readonly vault: CredentialVault;
	/** Runs the administrator operations the module registered. */
	readonly adminOps: AdminOps;
	/** Runs the callbacks the module registered for its instances. */
	readonly lifecycle: InstanceLifecycleRegistry<Ulid>;
}

export interface ComposedModule {
	readonly services: HubSessionComposition;
	/** The module's own kinds, to which nothing is added any more. */
	readonly credentialKinds: CredentialKindRegistry;
	/** Never rejects, and closes once however often it is called. */
	close(): Promise<void>;
}

interface SessionParts {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly devices: DeviceRegistry;
	readonly pins: PinService;
	readonly masterKey: MasterKey;
	readonly clock: TimerClock;
	readonly lookup: InstanceLookup;
}

const refused = (): TypeError => new TypeError("Composed module refused");
/** How the module refuses to show an instance that it doesn't know. */
const unknownInstance = (): Error =>
	Object.assign(new Error("Unknown AI instance"), { code: "NOT_FOUND" });
const closeKinds = CredentialKindRegistry.prototype.close;
/** A kind for one of the hub's own profiles would answer for instances that have an API key. */
const takesOwnProfile = (kinds: CredentialKindRegistry): boolean =>
	builtinRegistrations.some(({ profile }) => findProfileCredentialKind(kinds, profile));

/**
 * Builds the services a module is lent, for this session only, and composes it. A failure, or no
 * answer within ten seconds, closes them before it rejects, never with the module's own error. The
 * store, audit chain and master key must outlive close().
 */
export async function composeModule(
	composition: HubComposition,
	{ store, audit, devices, pins, masterKey, clock, lookup }: SessionParts,
): Promise<ComposedModule> {
	const { credentialKinds } = composition;
	const lifecycle = createInstanceLifecycleRegistry<Ulid>();
	const { registerBeforeRemove, registerInstanceHosts } = lifecycle;
	const vault = new CredentialVault(store, audit, masterKey, clock, credentialKinds);
	const adminOps = createAdminOps({ store, audit, devices, pins, clock });
	const context: HubCompositionContext = Object.freeze({
		store,
		audit,
		clock,
		egressPolicy: captureEgressPolicy({ deniedAddresses: [], deniedPorts: [] }),
		vault,
		lookup,
		adminOps: adminOps.registry,
		lifecycle: Object.freeze({ registerBeforeRemove, registerInstanceHosts }),
	});
	let state: "open" | "closing" | "closed" = "open";
	const whileOpen =
		<Input extends unknown[], Output>(work: (...input: Input) => Output) =>
		(...input: Input): Output => {
			if (state !== "open") throw refused();
			return work(...input);
		};
	let closeComposed: HubComposed["close"] | undefined;
	let closing: Promise<void> | undefined;
	const shut = async (): Promise<void> => {
		state = "closing";
		// A close can start inside a store callback, which keeps the store busy until it returns.
		await Promise.resolve();
		// Both end at the same time, since an operation may settle only once its module closes.
		const operations = adminOps.close();
		try {
			await closeComposed?.();
		} catch {
			/* The store still closes. */
		}
		await operations;
		state = "closed";
		vault.destroy();
	};
	const close = (): Promise<void> => {
		closing ??= shut();
		return closing;
	};
	try {
		const answer = await withDeadline(clock, MODULE_TIMEOUT_MS, () => composition.compose(context));
		closeKinds.call(credentialKinds);
		const composed: unknown = answer.ok ? answer.value : undefined;
		if (composed === null || typeof composed !== "object") throw refused();
		const method = <Name extends Exclude<keyof HubComposed, "registry">>(name: Name) => {
			const value = dataMember(composed, name, "config");
			if (!isPlainFunction(value)) throw refused();
			return ((...input: unknown[]) => Reflect.apply(value, composed, input)) as HubComposed[Name];
		};
		closeComposed = method("close");
		if (takesOwnProfile(credentialKinds)) throw refused();
		const closeCall = method("closeCall");
		const openWindow = whileOpen(method("approvalWindow"));
		const readState = method("readState");
		const registry = dataMember(composed, "registry", "config");
		if (registry === null || typeof registry !== "object") throw refused();
		const services: HubSessionComposition = Object.freeze({
			registry: registry as AiProfileRegistry,
			wrap: whileOpen(method("wrap")),
			beginCall: whileOpen(method("beginCall")),
			closeCall(call: HubCallHandle) {
				if (state !== "closed") closeCall(call);
			},
			approvalWindow(ports: HubReviewPorts) {
				const window = openWindow(ports);
				const subjects = Object.entries(window.subjects).map(
					([kind, subject]) => [kind, whileOpen(subject)] as const,
				);
				return Object.freeze({
					subjects: Object.freeze(Object.fromEntries(subjects)),
					authorization: whileOpen((id: string, device: string) =>
						window.authorization(id, device),
					),
				});
			},
			readState: whileOpen((ask: HubStateAsk) => {
				if (!lookup(ask.instance)) throw unknownInstance();
				return readState(ask);
			}),
			vault,
			adminOps,
			lifecycle: Object.freeze({
				...lifecycle,
				beforeRemove: async (instance: Ulid, options?: BeforeRemoveOptions) =>
					whileOpen(lifecycle.beforeRemove)(instance, options),
				destinationData: async (instance: Ulid, pluginEgress: readonly string[]) =>
					whileOpen(lifecycle.destinationData)(instance, pluginEgress),
			}),
		});
		return Object.freeze({ services, credentialKinds, close });
	} catch {
		await close();
		throw refused();
	}
}
