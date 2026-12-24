import type { PluginRegistry } from "../../plugins/registry/index.ts";
import { HubStore, type SqlReader } from "../../store/store.ts";
import type { InstanceLookup } from "./lookup.ts";
import type { AiInstance, AiInstanceReads } from "./store.ts";

const readStore = HubStore.prototype.read;

export interface InstanceLookupSource {
	readonly store: HubStore;
	readonly instances: Pick<AiInstanceReads, "find">;
	/** Holds the installed manifests, of which only the auth block is handed out. */
	readonly plugins: Pick<PluginRegistry, "get">;
}

/**
 * Finds the stored instances for `openHubSession`. A session takes its lookup before its store is
 * open, so `source` may answer undefined until then, and no instance is found.
 *
 * An instance is found in any state, since one being removed can still have a session to end. The
 * lookup throws for a plugin that the session doesn't know, and inside a store callback, because it
 * opens reads of its own.
 */
export function createInstanceLookup(
	source: () => InstanceLookupSource | undefined,
): InstanceLookup {
	return (instance) => {
		const parts = source();
		if (!parts) return undefined;
		const { store, instances, plugins } = parts;
		const found = readStore.call(store, (db: SqlReader) => instances.find(db, instance)) as
			| AiInstance
			| undefined;
		const plugin = found && plugins.get(found.pluginId);
		return (
			plugin && Object.freeze({ name: found.providerName, auth: plugin.installed.manifest.auth })
		);
	};
}
