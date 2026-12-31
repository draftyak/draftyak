import type { AuditChain } from "../../../src/audit/chain.ts";
import { EventLog } from "../../../src/events/log.ts";
import type { DeviceRegistry } from "../../../src/identity/devices.ts";
import { WorkDatabase } from "../../../src/jobs/database.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { HUB_NAMESPACES } from "../../../src/kernel/namespaces.ts";
import { activePluginInstance, recordInstance } from "../../../src/plugins/activation/instances.ts";
import { openPluginRegistry } from "../../../src/plugins/registry/index.ts";
import type { HubStore } from "../../../src/store/store.ts";
import {
	type Bundle,
	bundle,
	fixture as installerFixture,
	removeFixtures,
} from "../installer-fixtures.ts";

const { pluginregistry, pluginactivation } = HUB_NAMESPACES;
/** The tables of the plugins, for a store that isn't a whole hub's. */
export const PLUGIN_NAMESPACES: Readonly<Record<string, string>> = {
	pluginregistry,
	pluginactivation,
};
type Channel = "email" | "chat";
const PLUGINS: Readonly<Record<Channel, Bundle>> = {
	email: bundle("channel-gmail"),
	chat: bundle("channel-slack"),
};

/** The channels' plugins in a hub's own registry, where a claim looks for them. */
export interface ApprovedPlugins {
	/**
	 * Writes what the owner's approval writes, unless the plugin is on already. Returns the instance
	 * that the channel's accounts belong to.
	 */
	switchOn(channel: Channel): Promise<string>;
	switchOff(channel: Channel): void;
	close(): Promise<void>;
}
export async function approvedPlugins(hub: {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly devices: DeviceRegistry;
}): Promise<ApprovedPlugins> {
	const { store } = hub,
		database = new WorkDatabase(store),
		generationOf = ({ id }: Bundle): number => registry.selection(id)?.generation ?? 0,
		registry = await openPluginRegistry({
			...hub,
			database,
			events: new EventLog(database, Date.now),
			installer: installerFixture().options(Object.values(PLUGINS)),
		});
	return {
		async switchOn(channel) {
			const plugin = PLUGINS[channel],
				{ id, lock, archive } = plugin,
				active = store.read((sql) => activePluginInstance(sql, id));
			if (active) return active.pluginInstanceId;
			const next = generationOf(plugin),
				candidate = await registry.reserveBundledCandidate(id, lock.version, archive, next);
			return database.write((scope) => {
				const {
					pluginId,
					id: registryId,
					versionId,
					epoch,
					generation,
				} = registry.selectCandidate(scope, candidate);
				return recordInstance(database.sql(scope), {
					pluginId,
					registryId,
					versionId,
					epoch,
					generation,
					artifactDigest: "a".repeat(64),
					surfaceDigest: "b".repeat(64),
					reviewDigest: "c".repeat(64),
					operationId: newId(),
					at: Date.now(),
				});
			});
		},
		switchOff(channel) {
			const plugin = PLUGINS[channel],
				generation = generationOf(plugin);
			database.write((scope) => registry.disable(scope, plugin.id, generation));
		},
		async close() {
			await registry.close();
			await removeFixtures();
		},
	};
}
