import type { AiProfile, ChannelProfile, PluginManifestV1 } from "@draftyak/protocol/manifest";
import { readAuthority } from "../identity/devices-rows.ts";
import { type ApprovedInstance, approvedInstance } from "../plugins/activation/instances.ts";
import { inventoryDigest } from "../plugins/activation/review.ts";
import {
	type ChannelRequestClass,
	PROFILE_CLASSES,
	PROFILE_HOSTS,
} from "../plugins/broker/channel/profiles.ts";
import type { BundledPluginId } from "../plugins/installer/index.ts";
import { admitManifest } from "../plugins/installer/policy.ts";
import {
	type PluginListing,
	type PluginRecordState,
	type PluginRegistry,
	PluginRegistryError,
} from "../plugins/registry/index.ts";
import type { SqlReader } from "../store/store.ts";

export interface PluginEgress {
	readonly profile: ChannelProfile | AiProfile;
	/** Empty for an AI provider: its destination comes from the provider connection. */
	readonly hosts: readonly string[];
	readonly access: readonly ChannelRequestClass[];
}
export interface ListedPlugin {
	/** Stays the same for as long as the plugin is installed. */
	readonly id: string;
	readonly pluginId: BundledPluginId;
	readonly kind: "channel" | "ai-provider";
	readonly versionId: string;
	readonly version: string;
	/** "enabled" only while the owner's approval of this very version holds and the release has it. */
	readonly state: "available" | "enabled" | PluginRecordState;
	/** A restore ended the approval that it had, and there is no new one yet. */
	readonly restored: boolean;
	readonly trust: "first-party";
	readonly runtime: "node";
	readonly isolation: "standard";
	readonly dataClasses: readonly string[];
	readonly egress: PluginEgress;
	readonly digests: {
		readonly package: string;
		readonly manifest: string;
		readonly egress: string;
		readonly send: string | null;
		/** The surface that the owner approved, so there is none for a plugin that is off. */
		readonly surface: string | null;
	};
	/** The version that waits for the owner's review. */
	readonly candidate: { readonly versionId: string; readonly version: string } | null;
}
export interface PluginList {
	readonly plugins: readonly ListedPlugin[];
}

const NONE: readonly never[] = Object.freeze([]);

/** The plugin's kind, and what the network broker lets its profile reach. */
function reachOf(manifest: PluginManifestV1): Pick<ListedPlugin, "kind" | "egress"> {
	if (manifest.kind === "ai-provider") {
		const { profile } = manifest.egress;
		return { kind: "ai-provider", egress: { profile, hosts: NONE, access: NONE } };
	}
	if (manifest.kind !== "channel" || !("profile" in manifest.egress))
		throw new PluginRegistryError("data");
	const { profile } = manifest.egress;
	return {
		kind: "channel",
		egress: { profile, hosts: PROFILE_HOSTS[profile], access: PROFILE_CLASSES[profile] },
	};
}

function rowOf(
	{ pluginId, record, held, waiting }: PluginListing,
	approved: ApprovedInstance | undefined,
	epoch: number,
): ListedPlugin {
	// A plugin whose approval names other files is never started, so it isn't on either.
	if (approved && approved.artifactDigest !== (record && inventoryDigest(record)))
		throw new PluginRegistryError("data");
	const on = held ? approved : undefined;
	// The version that is on has nothing left to review.
	const candidate = waiting.findLast(({ versionId }) => versionId !== on?.versionId);
	const shown = record ?? candidate;
	if (!shown) throw new PluginRegistryError("data");
	const { installed, version, versionId } = shown;
	const { bundle, digests, manifest } = installed;
	// Refuses every kind, runtime, isolation and network profile but the ones named below.
	admitManifest(manifest, pluginId);
	return Object.freeze({
		id: "registryId" in shown ? shown.registryId : shown.id,
		pluginId,
		...reachOf(manifest),
		versionId,
		version,
		state: on ? "enabled" : (record?.state ?? "available"),
		restored: record?.state === "staged" && record.epoch < epoch,
		trust: "first-party",
		runtime: "node",
		isolation: "standard",
		dataClasses: manifest.dataClasses,
		digests: {
			package: bundle.inventory.integrity,
			manifest: digests.manifest,
			egress: digests.egress,
			send: digests.send,
			surface: on?.surfaceDigest ?? null,
		},
		candidate: candidate ? { versionId: candidate.versionId, version: candidate.version } : null,
	});
}

/** The built-in plugins the hub holds something of. One bad record refuses the whole list. */
export function pluginList(registry: PluginRegistry, sql: SqlReader): PluginList {
	const { epoch } = readAuthority(sql);
	const plugins = registry
		.list(sql)
		.map((listing) => rowOf(listing, approvedInstance(sql, listing.pluginId), epoch));
	return Object.freeze({ plugins: Object.freeze(plugins) });
}
