import type { HostMethod, HostMethods } from "@draftyak/protocol/host-channel";
import { NativeAccounts } from "../../accounts/records.ts";
import { CredentialVault } from "../../credentials/vault.ts";
import type { ExtensionLogEntry } from "../../extensions/registry.ts";
import { isThenable } from "../../extensions/values.ts";
import { consumePluginApproval } from "../../identity/pending-admin/plugins.ts";
import type { TimerClock } from "../../kernel/clock.ts";
import type { MasterKey } from "../../kernel/master-key.ts";
import {
	type NativePluginSessionParts,
	nativePluginInputs,
} from "../../lifecycle/native-session-context.ts";
import { nativePluginRuntimeLifetime } from "../../lifecycle/session.ts";
import { SendTicketLedger } from "../../outbox/tickets.ts";
import { stopNativePluginOutbox } from "../../outbox/void-plugin.ts";
import { endNativeAccountSends, endNativePluginSends } from "../../outbox/void-triggers.ts";
import { createPluginHostHandler } from "../broker/host.ts";
import { createChannelHostFetch } from "../broker/host-fetch.ts";
import type { EgressPolicy } from "../broker/network/index.ts";
import { createProductionProviderBroker } from "../broker/provider-production.ts";
import {
	type PluginHostHandler,
	PluginHostRefusal,
	type PluginHostRequestContext,
	type PluginKind,
} from "../supervisor/index.ts";
import { type ChannelProcesses, createChannelProcesses } from "./channel-processes.ts";
import { refuseActivation } from "./errors.ts";
import type { PluginActivationLifetime } from "./lifetime.ts";
import { type NativePluginActivationsOptions, openNativePluginActivations } from "./native.ts";
import type { PluginActivations, PluginActivationsOptions } from "./service.ts";

/** The wait after a failed try. Each one reads the app's files or the audit log from end to end. */
export const RETRY_PAUSE_MS = 10_000;

/** What the session's channels share. A second vault or ledger wouldn't know what the first one did. */
export interface NativeChannelHost {
	readonly vault: CredentialVault;
	readonly tickets: SendTicketLedger;
	readonly processes: Pick<ChannelProcesses, "add">;
}
/** What one kind of plugin brings to the session's one switch. */
export interface NativePluginPart
	/** Both hear of every plugin, of whatever kind, and end only what is their own. */
	extends Pick<PluginActivationsOptions, "switchedOff" | "surfaceReplaced"> {
	/** Answers the plugins of its kind. No other plugin's request gets here. */
	readonly host: PluginHostHandler;
}
/**
 * The kinds beside the channels, which the runtime serves itself. Each is asked for when it is
 * needed, so a part can be built later than the switch.
 */
export type NativePluginParts = Readonly<
	Partial<Record<Exclude<PluginKind, "channel">, () => NativePluginPart | undefined>>
>;
export interface NativePluginRuntime {
	/** The session's one switch. After a failed opening, a call tries again once a pause is over. */
	activations(): Promise<PluginActivations>;
	channels(): NativeChannelHost;
	/** For the last moment before the session closes, as the plugin list can't be written after it. */
	save(): void;
}
/** What answers the channels' requests. */
interface Services extends Pick<NativeChannelHost, "vault" | "tickets"> {
	readonly host: PluginHostHandler;
}
interface Tries {
	/** Refuses during the pause after a failure. */
	begin(): void;
	failed(): void;
}
interface Composed {
	readonly options: NativePluginActivationsOptions;
	readonly channels: NativeChannelHost;
	readonly lifetime: PluginActivationLifetime;
	readonly openings: Tries;
}

/** The hub's own services aren't providers, so plugins reach public addresses only. */
const NETWORK: EgressPolicy = Object.freeze({
	deniedAddresses: Object.freeze([]),
	deniedPorts: Object.freeze([]),
});
const approvals = Object.freeze({ consume: consumePluginApproval });

/**
 * Joins the plugin switch to the services of its session: the owner's approvals, the waiting messages
 * and what a started plugin may ask for. A session has only one, so every kind of plugin joins here.
 */
export function createNativePluginRuntime(
	session: unknown,
	masterKey: MasterKey,
	proposals: () => unknown,
	log?: (entry: ExtensionLogEntry) => void,
	others: NativePluginParts = {},
): NativePluginRuntime {
	let composed: Composed | undefined;
	let opening: Promise<PluginActivations> | undefined;
	let service: PluginActivations | undefined;

	/** One fixed line. A failing sink never stops the hub. */
	const say = (action: string): void => {
		try {
			log?.(Object.freeze({ module: "hub", level: "warn", action, refs: Object.freeze({}) }));
		} catch {
			/* There is nobody else to tell. */
		}
	};
	const tries = (clock: TimerClock, action: string): Tries => {
		let next = Number.NEGATIVE_INFINITY;
		let said = false;
		return {
			begin() {
				if (clock.monotonicMs() < next) refuseActivation();
			},
			failed() {
				next = clock.monotonicMs() + RETRY_PAUSE_MS;
				if (!said) say(action);
				said = true;
			},
		};
	};

	const build = (
		{ store, audit, clock }: NativePluginSessionParts,
		lifetime: PluginActivationLifetime,
		processes: ChannelProcesses,
	): Services => {
		const endSends = endNativeAccountSends(proposals());
		const vault = new CredentialVault(store, audit, masterKey, clock, undefined, endSends);
		let tickets: SendTicketLedger;
		try {
			tickets = new SendTicketLedger(store, audit, vault, masterKey, clock);
		} catch (error) {
			vault.destroy();
			throw error;
		}
		if (tickets.damaged) say("plugins.attempt_damaged");
		const provider = createProductionProviderBroker({ vault, networkPolicy: NETWORK });
		lifetime.retainSupervisor({
			async close() {
				provider.close();
				await vault.drain();
				tickets.destroy();
				return { cleanupFailures: 0 };
			},
		});
		const channelFetch = createChannelHostFetch({
			...{ store, audit, vault, clock, tickets, networkPolicy: NETWORK },
			bindingFor: processes.bindingFor,
			admitRead: processes.admit,
			serves: processes.serves,
			// The channel's own store has its own limit.
			blobWriter: (_binding, _maxBytes, context) => processes.openRaw(context),
			// Its processes end in this same turn, and each loses its account with that.
			onMisuse: ({ pluginId, generation }) => service?.misused(pluginId, generation),
		});
		const host = createPluginHostHandler({
			processFor: processes.processFor,
			channelFetch,
			provider,
			// No AI call of the hub is behind any request yet.
			providerCallFor: () => undefined,
			onChanged: processes.changed,
			clock,
		});
		return { vault, tickets, host };
	};
	const compose = (): Composed => {
		const inputs = nativePluginInputs(session);
		const { database, devices, audit, events, clock } = inputs;
		const lifetime = nativePluginRuntimeLifetime(session);
		const accounts = new NativeAccounts(database, events, audit, () => clock.wallMs());
		const processes = createChannelProcesses({ database, devices, accounts });
		const builds = tries(clock, "plugins.host_failed");
		let built: Services | undefined;
		/** Vault and ledger read the whole audit log first, so they wait for whoever needs them. */
		const services = (): Services => {
			if (built) return built;
			if (lifetime.closing) refuseActivation();
			builds.begin();
			try {
				built = build(inputs, lifetime, processes);
				return built;
			} catch (error) {
				builds.failed();
				throw error;
			}
		};
		const channel = Object.freeze<NativePluginPart>({
			host: Object.freeze({
				request: <M extends HostMethod>(
					method: M,
					params: HostMethods[M]["params"],
					context: PluginHostRequestContext,
				) => services().host.request(method, params, context),
			}),
			switchedOff: ({ pluginInstanceId }) => stopNativePluginOutbox(proposals(), pluginInstanceId),
			surfaceReplaced: (sql, instance) =>
				endNativePluginSends(proposals()).surfaceReplaced(sql, instance),
		});
		const parts = Object.freeze({ channel: () => channel, "ai-provider": others["ai-provider"] });
		const host: PluginHostHandler = Object.freeze({
			request: <M extends HostMethod>(
				method: M,
				params: HostMethods[M]["params"],
				context: PluginHostRequestContext,
			) =>
				parts[context.kind]?.()?.host.request(method, params, context) ??
				Promise.reject(new PluginHostRefusal("DENIED")),
		});
		const kinds = Object.values(parts);
		const switchedOff: NativePluginPart["switchedOff"] = (instance) => {
			let failed = false;
			// One that fails keeps no other from ending its own.
			for (const part of kinds)
				try {
					if (isThenable(part?.()?.switchedOff(instance))) failed = true;
				} catch {
					failed = true;
				}
			if (failed) refuseActivation();
		};
		const surfaceReplaced: NativePluginPart["surfaceReplaced"] = (sql, instance) => {
			for (const part of kinds) part?.()?.surfaceReplaced(sql, instance);
		};
		return {
			options: { host, approvals, switchedOff, surfaceReplaced },
			channels: Object.freeze({
				get vault() {
					return services().vault;
				},
				get tickets() {
					return services().tickets;
				},
				processes: Object.freeze({ add: processes.add }),
			}),
			lifetime,
			openings: tries(clock, "plugins.open_failed"),
		};
	};
	const parts = (): Composed => {
		composed ??= compose();
		return composed;
	};
	const open = async (): Promise<PluginActivations> => {
		const { options, lifetime, openings } = parts();
		openings.begin();
		try {
			service = await openNativePluginActivations(session, options);
			return service;
		} catch (error) {
			// That the session ends meanwhile is no fault.
			if (!lifetime.closing) openings.failed();
			throw error;
		}
	};
	return Object.freeze({
		activations(): Promise<PluginActivations> {
			opening ??= open().catch((error) => {
				opening = undefined;
				throw error;
			});
			return opening;
		},
		channels: () => parts().channels,
		save(): void {
			if (service?.save() === false) say("plugins.switch_off_lost");
		},
	});
}
