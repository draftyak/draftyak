import { NativeAccounts } from "../../accounts/records.ts";
import { Authorizer } from "../../authz/authorizer.ts";
import type { CredentialKindRegistry } from "../../credentials/registry.ts";
import { CredentialVault } from "../../credentials/vault.ts";
import type { TimerClock } from "../../kernel/clock.ts";
import type { MasterKey } from "../../kernel/master-key.ts";
import { nativePluginInputs } from "../../lifecycle/native-session-context.ts";
import type { HubSession } from "../../lifecycle/session.ts";
import { openNativePluginActivations } from "../../plugins/activation/native.ts";
import { createPluginHostHandler } from "../../plugins/broker/host.ts";
import { captureEgressPolicy } from "../../plugins/broker/network/index.ts";
import { PluginHostRefusal } from "../../plugins/supervisor/index.ts";
import { NativeProviderConsent } from "../../policy/consent.ts";
import type { NativeAiInstances } from "../instances/service.ts";
import { answerProviderFetch } from "./plugin-draft.ts";
import { type AiProviderPool, type AiProviderPoolOptions, openAiProviderPool } from "./pool.ts";

export interface NativeAiProvidersParts {
	readonly session: HubSession;
	readonly masterKey: MasterKey;
	readonly clock: TimerClock;
	readonly instances: NativeAiInstances;
	readonly credentialKinds?: CredentialKindRegistry | undefined;
	readonly composed?: AiProviderPoolOptions["composed"];
}
/** Internal session lifetime seam; it is not a second public construction entry. */
export interface NativeAiProvidersHandle {
	readonly pool: AiProviderPool;
	close(): Promise<void>;
}

/** The live providers of one unlocked session, over its own instances, accounts and plugins. */
export function createNativeAiProvidersHandle({
	session,
	masterKey,
	clock,
	instances,
	credentialKinds,
	composed,
}: NativeAiProvidersParts): NativeAiProvidersHandle {
	const { database, events } = nativePluginInputs(session);
	const { store, devices, audit, pins } = session;
	const accounts = new NativeAccounts(database, events, audit, () => clock.wallMs());
	const authorizer = new Authorizer(devices);
	const consent = new NativeProviderConsent(
		store,
		database,
		authorizer,
		accounts,
		audit,
		pins,
		masterKey,
		clock,
	);
	const vault = new CredentialVault(store, audit, masterKey, clock, credentialKinds);
	// The hub runs no channel plugin yet. Their requests, changes, switch-offs and replaced surfaces
	// join here, since a session has one plugin host.
	const host = createPluginHostHandler({
		processFor: (context) => pool.processFor(context),
		channelFetch: () => Promise.reject(new PluginHostRefusal("DENIED")),
		providerFetch: answerProviderFetch,
		onChanged: async () => {},
		clock,
	});
	const switchedOff = (plugin: { readonly pluginId: string }): void => pool.switchedOff(plugin);
	// A provider has no messages waiting, and the switch itself ends its last version.
	const surfaceReplaced = (): void => {};
	const pool = openAiProviderPool({
		database,
		owner: () => devices.currentState().ownerUserId,
		accounts,
		instances: instances.records,
		lifecycle: instances.lifecycle,
		consent,
		plugins: async () => ({
			registry: await session.plugins(),
			activations: await openNativePluginActivations(session, {
				host,
				approvals: undefined,
				switchedOff,
				surfaceReplaced,
			}),
		}),
		vault,
		networkPolicy: captureEgressPolicy({ deniedAddresses: [], deniedPorts: [] }),
		credentialKinds,
		composed,
	});
	return Object.freeze<NativeAiProvidersHandle>({
		pool,
		close: async () => {
			await pool.close();
			vault.destroy();
			consent.destroy();
		},
	});
}
