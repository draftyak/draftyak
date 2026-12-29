import type { CredentialKindRegistry } from "../../credentials/registry.ts";
import { CredentialVault } from "../../credentials/vault.ts";
import type { TimerClock } from "../../kernel/clock.ts";
import type { MasterKey } from "../../kernel/master-key.ts";
import type { HubSession } from "../../lifecycle/session.ts";
import type { NativePluginPart } from "../../plugins/activation/runtime.ts";
import type { PluginActivations } from "../../plugins/activation/service.ts";
import { createPluginHostHandler } from "../../plugins/broker/host.ts";
import { captureEgressPolicy, type EgressPolicy } from "../../plugins/broker/network/index.ts";
import { PluginHostRefusal } from "../../plugins/supervisor/index.ts";
import type { NativeAiInstances } from "../instances/service.ts";
import { answerProviderFetch } from "./plugin-draft.ts";
import { type AiProviderPool, type AiProviderPoolOptions, openAiProviderPool } from "./pool.ts";

/** Where a draft may go at all. The rule that allows it looks an address up under the same one. */
export const PROVIDER_NETWORK: EgressPolicy = captureEgressPolicy({
	deniedAddresses: [],
	deniedPorts: [],
});

export interface NativeAiProvidersParts {
	readonly session: HubSession;
	/** The very one that the draft runs use, since the providers check inside their transactions. */
	readonly database: AiProviderPoolOptions["database"];
	readonly masterKey: MasterKey;
	readonly clock: TimerClock;
	readonly instances: NativeAiInstances;
	readonly choices: AiProviderPoolOptions["choices"];
	/** The session's one plugin switch. */
	readonly activations: () => Promise<PluginActivations>;
	readonly credentialKinds?: CredentialKindRegistry | undefined;
	readonly composed?: AiProviderPoolOptions["composed"];
}
/** Internal session lifetime seam; it is not a second public construction entry. */
export interface NativeAiProvidersHandle {
	readonly pool: AiProviderPool;
	/** What the session's plugin switch needs for the plugins of the providers. */
	readonly plugins: NativePluginPart;
	close(): Promise<void>;
}

/** The live providers of one unlocked session, over its own instances, choices and plugins. */
export function createNativeAiProvidersHandle({
	session,
	database,
	masterKey,
	clock,
	instances,
	choices,
	activations,
	credentialKinds,
	composed,
}: NativeAiProvidersParts): NativeAiProvidersHandle {
	const { store, devices, audit } = session;
	const vault = new CredentialVault(store, audit, masterKey, clock, credentialKinds);
	const pool = openAiProviderPool({
		database,
		owner: () => devices.currentState().ownerUserId,
		choices,
		instances: instances.records,
		lifecycle: instances.lifecycle,
		plugins: async () => ({
			registry: await session.plugins(),
			activations: await activations(),
		}),
		vault,
		networkPolicy: PROVIDER_NETWORK,
		credentialKinds,
		composed,
	});
	const plugins = Object.freeze<NativePluginPart>({
		host: createPluginHostHandler({
			processFor: (context) => pool.processFor(context),
			channelFetch: () => Promise.reject(new PluginHostRefusal("DENIED")),
			providerFetch: answerProviderFetch,
			onChanged: async () => {},
			clock,
		}),
		switchedOff: (plugin) => pool.switchedOff(plugin),
		// A provider has no messages waiting, and the switch itself ends its last version.
		surfaceReplaced: () => {},
	});
	return Object.freeze<NativeAiProvidersHandle>({
		pool,
		plugins,
		close: async () => {
			await pool.close();
			vault.destroy();
		},
	});
}
