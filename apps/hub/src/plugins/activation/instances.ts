import { integer, id as ulid } from "../../jobs/values.ts";
import { newId } from "../../kernel/ids.ts";
import type { SqlReader, SqlTransaction } from "../../store/store.ts";
import { BUNDLED_PLUGINS, type BundledPlugin, type BundledPluginId } from "../installer/index.ts";
import { refuseActivation } from "./errors.ts";

export interface ActivePluginInstance {
	/** Stays the same for as long as the plugin is installed: its accounts belong to it. */
	readonly pluginInstanceId: string;
	/** Moves with every approval, so work begun under an earlier one can tell that it is over. */
	readonly generation: number;
}
/** What the owner approved: the exact files and the surface the plugin may answer with. */
export interface ApprovedInstance extends ActivePluginInstance {
	readonly versionId: string;
	readonly epoch: number;
	readonly artifactDigest: string;
	readonly surfaceDigest: string;
}
/** A plugin that is switched off, by the instance its accounts belong to. */
export interface SwitchedOffInstance {
	readonly pluginId: BundledPluginId;
	readonly pluginInstanceId: string;
	readonly state: "disabled" | "quarantined";
}
export interface InstanceApproval extends Omit<ApprovedInstance, "pluginInstanceId"> {
	readonly pluginId: BundledPluginId;
	readonly registryId: string;
	readonly reviewDigest: string;
	readonly operationId: string;
	readonly at: number;
}

const HASH = /^[0-9a-f]{64}$/;
const SWITCHED_ON = `FROM main.plugin_instances AS i
 JOIN main.plugin_generations AS g ON g.id=i.registry_id AND g.plugin_id=i.plugin_id
  AND g.version_id=i.version_id AND g.generation=i.generation AND g.epoch=i.epoch AND g.state='staged'
 JOIN main.device_authority AS a ON a.singleton=1 AND a.bootstrap_done=1 AND a.epoch=i.epoch
  AND a.owner_user_id=g.owner_user_id`;
const ACTIVE = `SELECT i.id AS pluginInstanceId,i.generation AS generation,i.version_id AS versionId,
 i.epoch AS epoch,i.artifact_digest AS artifactDigest,i.surface_digest AS surfaceDigest
 ${SWITCHED_ON} WHERE i.plugin_id=?`;
const SWITCHED_OFF = `SELECT i.id AS pluginInstanceId,g.state AS state FROM main.plugin_instances AS i
 JOIN main.plugin_generations AS g ON g.id=i.registry_id AND g.plugin_id=i.plugin_id
 WHERE i.plugin_id=? AND g.state IN ('disabled','quarantined')`;

export function bundledPlugin(
	raw: unknown,
	plugins: readonly BundledPlugin[] = BUNDLED_PLUGINS,
): BundledPluginId {
	return plugins.find(({ id }) => id === raw)?.id ?? refuseActivation("input");
}
function digest(value: unknown): string {
	return typeof value === "string" && HASH.test(value) ? value : refuseActivation();
}

export function approvedInstance(
	sql: SqlReader,
	plugin: BundledPluginId,
	plugins: readonly BundledPlugin[] = BUNDLED_PLUGINS,
): ApprovedInstance | undefined {
	const row = sql.get<Record<keyof ApprovedInstance, unknown>>(ACTIVE, [
		bundledPlugin(plugin, plugins),
	]);
	return row
		? Object.freeze({
				pluginInstanceId: ulid(row.pluginInstanceId),
				generation: integer(row.generation, 1),
				versionId: ulid(row.versionId),
				epoch: integer(row.epoch),
				artifactDigest: digest(row.artifactDigest),
				surfaceDigest: digest(row.surfaceDigest),
			})
		: undefined;
}

/**
 * The plugin's switched-on instance, read inside the caller's own transaction. There is none before
 * the owner's first approval, once the plugin is switched off, quarantined or staged anew, and after
 * a restore. A plugin that isn't the hub's own needs the list of those that the session admits.
 */
export function activePluginInstance(
	sql: SqlReader,
	plugin: BundledPluginId,
	plugins?: readonly BundledPlugin[],
): ActivePluginInstance | undefined {
	const row = approvedInstance(sql, plugin, plugins);
	return (
		row && Object.freeze({ pluginInstanceId: row.pluginInstanceId, generation: row.generation })
	);
}

/**
 * The same question for the instance that an account belongs to, always one of the hub's own plugins.
 * A claim asks it in its write.
 */
export function isPluginInstanceOn(sql: SqlReader, pluginInstanceId: string): boolean {
	const row = sql.get<{ pluginId: unknown }>(
		`SELECT i.plugin_id AS pluginId ${SWITCHED_ON} WHERE i.id=?`,
		[ulid(pluginInstanceId)],
	);
	return BUNDLED_PLUGINS.some(({ id }) => id === row?.pluginId);
}

/** The surface that the owner approved last, whether or not the plugin is on now. */
export function reviewedSurface(sql: SqlReader, plugin: BundledPluginId): string | undefined {
	const row = sql.get<{ surfaceDigest: unknown }>(
		"SELECT surface_digest AS surfaceDigest FROM main.plugin_instances WHERE plugin_id=?",
		[plugin],
	);
	return row && digest(row.surfaceDigest);
}

/** None for a plugin that is on, and none for one that the owner has never approved. */
export function switchedOffInstance(
	sql: SqlReader,
	pluginId: BundledPluginId,
): SwitchedOffInstance | undefined {
	const row = sql.get<{ pluginInstanceId: unknown; state: SwitchedOffInstance["state"] }>(
		SWITCHED_OFF,
		[pluginId],
	);
	return (
		row &&
		Object.freeze({
			pluginId,
			pluginInstanceId: ulid(row.pluginInstanceId),
			state: row.state,
		})
	);
}

/** Records an approved generation, for a new instance the first time and for the same one later. */
export function recordInstance(
	sql: SqlTransaction,
	approval: InstanceApproval,
	plugins?: readonly BundledPlugin[],
): string {
	const { registryId, versionId, epoch, generation, at } = approval;
	const plugin = bundledPlugin(approval.pluginId, plugins);
	const facts = [
		versionId,
		epoch,
		generation,
		approval.artifactDigest,
		approval.surfaceDigest,
		approval.reviewDigest,
		approval.operationId,
		at,
	];
	const existing = sql.get<{ id: unknown }>(
		"SELECT id FROM main.plugin_instances WHERE plugin_id=? AND registry_id=?",
		[plugin, registryId],
	);
	const id = existing ? ulid(existing.id) : newId(at);
	const { changes } = existing
		? sql.run(
				"UPDATE main.plugin_instances SET version_id=?,epoch=?,generation=?,artifact_digest=?,surface_digest=?,review_digest=?,operation_id=?,activated_at=? WHERE id=?",
				[...facts, id],
			)
		: sql.run(
				"INSERT INTO main.plugin_instances(version_id,epoch,generation,artifact_digest,surface_digest,review_digest,operation_id,activated_at,id,plugin_id,registry_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
				[...facts, id, plugin, registryId],
			);
	if (changes !== 1) refuseActivation();
	return id;
}
