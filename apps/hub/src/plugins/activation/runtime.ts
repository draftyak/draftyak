import { NativeAccounts } from "../../accounts/records.ts";
import { CredentialVault } from "../../credentials/vault.ts";
import { consumePluginApproval } from "../../identity/pending-admin/plugins.ts";
import type { MasterKey } from "../../kernel/master-key.ts";
import { nativePluginInputs } from "../../lifecycle/native-session-context.ts";
import { nativePluginRuntimeLifetime } from "../../lifecycle/session.ts";
import { SendTicketLedger } from "../../outbox/tickets.ts";
import { stopNativePluginOutbox } from "../../outbox/void-plugin.ts";
import { createPluginHostHandler } from "../broker/host.ts";
import { createChannelHostFetch } from "../broker/host-fetch.ts";
import type { EgressPolicy } from "../broker/network/index.ts";
import { createProductionProviderBroker } from "../broker/provider-production.ts";
import { type ChannelProcesses, createChannelProcesses } from "./channel-processes.ts";
import { bundledPlugin } from "./instances.ts";
import { type NativePluginActivationsOptions, openNativePluginActivations } from "./native.ts";
import type { PluginActivations } from "./service.ts";

/** What the session's channels share. A second vault or ledger wouldn't know what the first one did. */
export interface NativeChannelHost {
	readonly vault: CredentialVault;
	readonly tickets: SendTicketLedger;
	readonly processes: Pick<ChannelProcesses, "add">;
}
export interface NativePluginRuntime {
	/**
	 * The session's one switch. A later call tries a failed opening again. If one of the app's files
	 * couldn't be read, that can only succeed after the hub's next start.
	 */
	activations(): Promise<PluginActivations>;
	channels(): NativeChannelHost;
}
interface Composed {
	readonly options: NativePluginActivationsOptions;
	readonly channels: NativeChannelHost;
}

/** The hub's own services aren't providers, so plugins reach public addresses only. */
const NETWORK: EgressPolicy = Object.freeze({
	deniedAddresses: Object.freeze([]),
	deniedPorts: Object.freeze([]),
});
const approvals = Object.freeze({ consume: consumePluginApproval });

/**
 * Joins the plugin switch to the services of its session: the owner's approvals, the waiting messages
 * and what a started plugin may ask for.
 */
export function createNativePluginRuntime(
	session: unknown,
	masterKey: MasterKey,
	proposals: () => unknown,
): NativePluginRuntime {
	let composed: Composed | undefined;
	let opening: Promise<PluginActivations> | undefined;
	let service: PluginActivations | undefined;

	const compose = (): Composed => {
		const { store, database, devices, audit, events, clock } = nativePluginInputs(session);
		const lifetime = nativePluginRuntimeLifetime(session);
		const accounts = new NativeAccounts(database, events, audit, () => clock.wallMs());
		const processes = createChannelProcesses({ database, devices, accounts });
		const vault = new CredentialVault(store, audit, masterKey, clock);
		let tickets: SendTicketLedger;
		try {
			tickets = new SendTicketLedger(store, audit, vault, masterKey, clock);
		} catch (error) {
			vault.destroy();
			throw error;
		}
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
			onMisuse({ pluginId, generation }) {
				// Its accounts are out of reach at once, also when the switch can't save it now.
				processes.drop(pluginId);
				const current = service;
				try {
					current?.write((scope) =>
						current.quarantine(scope, bundledPlugin(pluginId), Number(generation)),
					);
				} catch {
					/* That generation is over already, or no process of it has an account any more. */
				}
			},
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
		const switchedOff: NativePluginActivationsOptions["switchedOff"] = ({ pluginInstanceId }) =>
			stopNativePluginOutbox(proposals(), pluginInstanceId);
		return {
			options: { host, approvals, switchedOff },
			channels: Object.freeze({ vault, tickets, processes: Object.freeze({ add: processes.add }) }),
		};
	};
	const parts = (): Composed => {
		composed ??= compose();
		return composed;
	};
	const open = async (): Promise<PluginActivations> => {
		service = await openNativePluginActivations(session, parts().options);
		return service;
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
	});
}
