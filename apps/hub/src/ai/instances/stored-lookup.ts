import type { AiProfile } from "@draftyak/protocol/manifest/ai-http";
import {
	type CredentialKindRegistry,
	findProfileCredentialKind,
} from "../../credentials/registry.ts";
import type { PluginRegistry } from "../../plugins/registry/index.ts";
import { HubStore, type SqlReader } from "../../store/store.ts";
import type { InstanceLookup } from "./lookup.ts";
import type { AiInstance, AiInstanceReads } from "./store.ts";

const readStore = HubStore.prototype.read;

/** What the lookup reads of an open session. */
export interface InstanceLookupSource {
	readonly store: HubStore;
	readonly instances: Pick<AiInstanceReads, "get">;
	/** The user whose instances are found, or null while the hub has no owner. */
	owner(db: SqlReader): string | null;
	/** Holds the installed manifests, of which only the auth block is handed out. */
	plugins(): Pick<PluginRegistry, "get">;
}

/**
 * Finds the owner's stored instances for the module that brought `credentialKinds`: only those that
 * take a credential of one of them, but in any state, since the module may have to end the sign-in
 * of one being removed. The lookup throws when `source` or its `plugins` do, which is how they say
 * that they can't be read now, and in a store callback, because it opens a read of its own.
 */
export function createInstanceLookup(
	credentialKinds: CredentialKindRegistry,
	source: () => InstanceLookupSource,
): InstanceLookup {
	return (instance) => {
		const { store, instances, owner, plugins } = source();
		const found = readStore.call(store, (db: SqlReader) => {
			const ownerUserId = owner(db);
			return ownerUserId === null ? undefined : instances.get(db, ownerUserId, instance);
		}) as AiInstance | undefined;
		if (!found || !findProfileCredentialKind(credentialKinds, found.profile as AiProfile))
			return undefined;
		const plugin = plugins().get(found.pluginId);
		return (
			plugin && Object.freeze({ name: found.providerName, auth: plugin.installed.manifest.auth })
		);
	};
}
