import { types } from "node:util";
import { BUILTIN_CREDENTIAL_KINDS } from "../credentials/registry.ts";
import { migrationTables } from "../store/migrator.ts";
import type { SqliteDatabase } from "../store/open.ts";
import type { SqlReader, SqlValue } from "../store/store.ts";

interface Table {
	readonly name: string;
	readonly columns: readonly string[];
	readonly key: readonly string[];
	/** An SQL condition: the rows it doesn't select are left out. */
	readonly rows?: string;
}
const table = (name: string, columns: string, key = "id"): Table => ({
	name,
	columns: columns.split(","),
	key: key.split(","),
});
const challengeColumns =
	"id,nonce,kind,target_id,device_id,user_id,data_class,epoch,target_version,statement,issued_at,expires_at,consumed_at,burned_at,signature";
// Fixed current native schemas. Module KV, files and synced content are not part of this image.
// A composed module's tables are, read from the definitions its own migrations gave them.
export const TABLES: readonly Table[] = [
	table("audit_meta", "singleton,audit_seq,audit_head,audit_tag", "singleton"),
	table("audit_events", "seq,id,at,action,actor_kind,actor_id,refs,previous,mac", "seq"),
	table("hub_meta", "singleton,identity_wrapped,statement_wrapped,identity_cert", "singleton"),
	table("users", "id,created_at"),
	table("approval_pins", "user_id,salt,hash,version,failures,locked_until", "user_id"),
	table("device_authority", "singleton,epoch,bootstrap_done,owner_user_id", "singleton"),
	table(
		"devices",
		"id,user_id,role,name,spki_sha256,approval_key,key_class,claim_window,paired_epoch,paired_at,capabilities,confirmed_epoch,confirmed_via,confirmed_preset,confirmed_by,confirmed_at,revoked_at",
	),
	table("device_recovery", "singleton,id,epoch,started_at,waited_ms,audit_seq,mac", "singleton"),
	table("jobs_meta", "singleton", "singleton"),
	table(
		"jobs",
		"seq,id,account_id,owner_id,kind,ref_id,state,attempts,max_attempts,created_at,next_at,lease_until,token",
		"seq",
	),
	table("events", "seq,user_id,account_id,data_class,kind,ids,at", "seq"),
	table("event_meta", "singleton,last_seq,floor_seq", "singleton"),
	table("native_drafts", "id,payload,audit_seq,mac"),
	table("native_draft_revisions", "draft_id,rev,payload,previous,mac", "draft_id,rev"),
	table("native_draft_locks", "id,draft_id,outbox_id,payload,audit_seq,mac"),
	// data_class is a stored generated column in the canonical credentials table.
	{
		...table("credentials", "id,owner_kind,owner_id,kind,generation,status,value"),
		// An image holds no credential of a module's kind: after a restore its owner connects again.
		rows: `"__source"."kind" IN (${BUILTIN_CREDENTIAL_KINDS.map((kind) => `'${kind}'`).join(",")})`,
	},
	table(
		"native_send_attempts",
		"id,outbox_id,ticket_id,payload,body,state,updated_at,audit_seq,mac",
	),
	table("native_gmail_send_receipts", "attempt_id,receipt", "attempt_id"),
	table("native_slack_send_receipts", "attempt_id,receipt", "attempt_id"),
	table("accounts", "id,user_id,plugin_instance_id,generation,account_json"),
	table("plugin_versions", "id,plugin_id,version,descriptor,created_at"),
	table("plugin_generations", "id,plugin_id,version_id,owner_user_id,epoch,generation,state"),
	table("plugin_registry_identities", "id,plugin_id,owner_user_id,epoch"),
	table(
		"plugin_candidates",
		"id,registry_id,version_id,expected_generation,from_version_id,from_state,created_at",
	),
	table(
		"plugin_instances",
		"id,plugin_id,registry_id,version_id,epoch,generation,artifact_digest,surface_digest,review_digest,operation_id,activated_at",
	),
	table("outbox", "id,user_id,account_id,draft_id,state,schedule_kind,payload,audit_seq,mac"),
	table("approval_challenges", challengeColumns),
	table(
		"pair_confirm_operations",
		"id,approver_id,candidate_id,preset,digest,created_at,expires_at,used_at",
	),
	table(
		"approvals",
		"id,outbox_id,account_id,data_class,challenge_id,device_id,user_id,content_hash,flags_hash,epoch,target_version,iat,not_before,deliver_by,accepted_at,consumed_at,voided_at,void_reason,audit_seq,audit_mac,mac",
	),
	table(
		"native_admin_operations",
		"id,kind,owner_user_id,epoch,account_id,account_generation,state,payload,audit_seq,audit_mac,mac",
	),
	table("native_admin_challenges", challengeColumns),
	table(
		"pending_admin_operations",
		"id,operation,target_digest,device_id,user_id,epoch,opened_at,expires_at,challenge_id,statement_digest,consumed_at,mac",
	),
	table("pending_admin_challenges", challengeColumns),
	table("native_backup_recovery", "singleton,binding", "singleton"),
	table(
		"native_backup_operations",
		"id,kind,owner_user_id,epoch,state,payload,audit_seq,audit_mac,mac",
	),
	table("native_backup_challenges", challengeColumns),
	table("native_runtime_settings", "singleton,sync_paused", "singleton"),
	table("device_listener_binds", "id,epoch,address,port,added_at"),
	table("device_listener_advertised", "singleton,epoch,addresses,set_at", "singleton"),
	..."audit,core,devices,jobs,events,revisions,credentials,tickets,accounts,pluginregistry,pluginactivation,outbox,challenges,verifier,admin,adminchallenges,pendingadmin,backup,backupops,backupchallenges"
		.split(",")
		.flatMap((name) => [
			table(`_migrations_${name}`, "name,timestamp", "name"),
			table(`_migrations_${name}_lock`, "id,is_locked"),
		]),
	table("owner_settings", "user_id,settings_json", "user_id"),
	table("scheduling_notices", "user_id,acknowledged_at", "user_id"),
	table("_migrations_ownersettings", "name,timestamp", "name"),
	table("_migrations_ownersettings_lock", "id,is_locked"),
	table("native_reply_sources", "draft_id,initial_rev,payload,mac", "draft_id"),
	table("_migrations_replysources", "name,timestamp", "name"),
	table("_migrations_replysources_lock", "id,is_locked"),
	table(
		"gmail_credentials",
		"account_id,user_id,credential_ref,invalid_at,delete_at",
		"account_id",
	),
	table("_migrations_gmailcredentials", "name,timestamp", "name"),
	table("_migrations_gmailcredentials_lock", "id,is_locked"),
	table(
		"gmail_poll_journal",
		"account_id,generation,plugin_instance_id,owner_epoch,mode,format_version,revision,payload",
		"account_id,generation,plugin_instance_id,owner_epoch,mode",
	),
	table("_migrations_gmailpoll", "name,timestamp", "name"),
	table("_migrations_gmailpoll_lock", "id,is_locked"),
	table("gmail_account_clients", "account_id,client_id,secret_ref", "account_id"),
	table(
		"gmail_connection_flows",
		"id,generation,live,user_id,device_id,account_id,reconnect,alias,mode,history_limit_days,disclosure_version,phase,reason,cleanup,created_at,expires_at",
	),
	table("_migrations_gmailconnections", "name,timestamp", "name"),
	table("_migrations_gmailconnections_lock", "id,is_locked"),
	table(
		"known_contacts",
		"account_id,address_norm,first_kind,first_ref,first_at,last_kind,last_ref,last_at",
		"account_id,address_norm",
	),
	table("_migrations_contacts", "name,timestamp", "name"),
	table("_migrations_contacts_lock", "id,is_locked"),
	table(
		"draft_runs",
		"id,owner_id,account_id,draft_id,instance_id,destination,model,answer_model,prompt_sha256,repair_prompt_sha256,state,attempts,reason,retry_at,input_tokens,output_tokens,draft_rev,notes,started_at,finished_at",
	),
	table("_migrations_draftruns", "name,timestamp", "name"),
	table("_migrations_draftruns_lock", "id,is_locked"),
	table("native_provider_consents", "account_id,instance_id,payload,mac", "account_id,instance_id"),
	table("native_auto_drafts", "account_id,instance_id,payload,mac", "account_id"),
	table("_migrations_providerconsents", "name,timestamp", "name"),
	table("_migrations_providerconsents_lock", "id,is_locked"),
	table("hub_identity_rotations", "seq,id,old_key,new_key,epoch,iat,statement,signature", "seq"),
	table("_migrations_hubkeys", "name,timestamp", "name"),
	table("_migrations_hubkeys_lock", "id,is_locked"),
	table(
		"ai_instances",
		"id,owner_user_id,plugin_id,provider_name,profile,endpoint,allow_plaintext_lan,format,model,settings,training,configuration_revision,state,created_at,audit_seq,audit_mac,mac",
	),
	table(
		"ai_account_providers",
		"account_id,owner_user_id,instance_id,destination,target_sha256,audit_seq,audit_mac,mac",
		"account_id",
	),
	table("_migrations_aiinstances", "name,timestamp", "name"),
	table("_migrations_aiinstances_lock", "id,is_locked"),
];
const nameSet = (names: string): ReadonlySet<string> => new Set(names.split(","));
const indexes = nameSet(
	"accounts_owner,accounts_plugin,events_user_seq,events_at_seq,native_admin_challenges_open,native_admin_operations_owner,pending_admin_operations_expiry,pending_admin_challenges_target,native_backup_challenges_open,native_backup_operations_owner,approval_challenges_open,jobs_one_running_account,jobs_pending,jobs_expiring,outbox_one_live_draft,outbox_draft,outbox_scheduled,approvals_one_live_user,approvals_live_item,draft_runs_one_running,draft_runs_account,ai_instances_owner",
);
const triggers = nameSet(
	"native_draft_revisions_no_update,native_draft_revisions_no_replace,native_gmail_send_receipts_no_update,native_gmail_send_receipts_no_replace,native_slack_send_receipts_no_update,native_slack_send_receipts_no_replace,native_admin_challenges_fixed,native_admin_challenges_final,pending_admin_operations_fixed,pending_admin_operations_final,pending_admin_challenges_fixed,pending_admin_challenges_final,native_backup_challenges_fixed,native_backup_challenges_final,approval_challenges_fixed,approval_challenges_final,pair_confirm_operations_fixed,pair_confirm_operations_final,device_authority_no_delete,device_authority_forward,devices_no_delete,devices_fixed_identity,devices_final_revocation,devices_forward,devices_preset_fixed,approvals_fixed,approvals_final,plugin_versions_no_update,plugin_versions_no_delete,plugin_registry_identities_no_update,plugin_registry_identities_no_delete,plugin_candidates_no_update,plugin_candidates_no_delete,plugin_instances_forward,ai_instances_fixed,ai_instances_forward,ai_instances_removal,ai_account_providers_account,audit_no_update,audit_no_delete,native_reply_sources_no_update,native_reply_sources_no_replace,hub_identity_rotations_no_update,hub_identity_rotations_no_delete,hub_identity_rotations_successor",
);
const tableNames = new Set([...TABLES.map((value) => value.name), "sqlite_sequence"]);
interface Inventory {
	/** The views too. */
	readonly tables: ReadonlySet<string>;
	readonly indexes: ReadonlySet<string>;
	readonly triggers: ReadonlySet<string>;
	/** The most schema objects accepted, automatic indexes included. */
	readonly limit: number;
}
/** What an image holds. */
export const HUB_STATE: Inventory = { tables: tableNames, indexes, triggers, limit: 352 };
/** What the source must hold as well, but an image never does: a restored hub fetches it again. */
export const SYNCED_CONTENT: Inventory = {
	tables: nameSet(
		"content_checkpoints,content_conversations,content_messages,content_message_tokens,content_pages,content_parsed_messages,content_parsed_removed,content_parsed_texts,content_parsed_fts,content_parsed_fts_config,content_parsed_fts_data,content_parsed_fts_docsize,content_parsed_fts_idx,sync_scans,sync_scan_pages,sync_page_observations,sync_scan_anchors,_migrations_content,_migrations_content_lock,rawcontent_objects,rawcontent_chunks,_migrations_rawcontent,_migrations_rawcontent_lock,chatcontent_checkpoints,chatcontent_channels,chatcontent_threads,chatcontent_messages,chatcontent_message_tokens,_migrations_chatcontent,_migrations_chatcontent_lock",
	),
	indexes: nameSet(
		"content_checkpoints_owner,content_conversations_owner,content_messages_owner,content_messages_conversation,content_messages_page,content_messages_raw,content_message_tokens_message,content_parsed_owner,content_parsed_page,content_parsed_thread,content_parsed_search_page,sync_scans_active,sync_scans_owner,sync_scan_continuations,sync_scan_pages_account,sync_page_observations_account,rawcontent_staging,rawcontent_expiry,rawcontent_account_purge,chatcontent_checkpoints_owner,chatcontent_channels_owner,chatcontent_threads_owner,chatcontent_messages_owner,chatcontent_messages_thread,chatcontent_message_tokens_message",
	),
	triggers: nameSet(
		"content_messages_ingress_immutable,content_parsed_invalidate_update,content_parsed_fts_ai,content_parsed_fts_ad,content_parsed_fts_au,content_parsed_removed_ad",
	),
	limit: 128,
};
/** The most schema objects accepted of a composed module, beside the hub's own. */
const MODULE_LIMIT = 256;
// One row more than the limits together: a catalog cut off here always exceeds one of them.
const catalogSql = `SELECT type,name,tbl_name,sql FROM main.sqlite_schema ORDER BY type,name LIMIT ${HUB_STATE.limit + MODULE_LIMIT + SYNCED_CONTENT.limit + 1}`;
interface SchemaObject {
	readonly type: string;
	readonly name: string;
	readonly tbl_name: string;
	readonly sql: string | null;
}
export class BackupImageCopyError extends Error {
	readonly code = "BACKUP_IMAGE_COPY_UNAVAILABLE";
	constructor() {
		super("Backup image copy unavailable");
		this.name = "BackupImageCopyError";
	}
}
function refuse(): never {
	throw new BackupImageCopyError();
}
const quote = (name: string): string => `"${name}"`;
/** The objects of an inventory, and beside them only what a named module's migrations created. */
function catalog(values: SchemaObject[], known: Inventory, module?: string): SchemaObject[] {
	if (values.length > known.limit + (module === undefined ? 0 : MODULE_LIMIT)) refuse();
	const ledger = module === undefined ? [] : Object.values(migrationTables(module));
	const found = new Set<string>();
	for (const value of values) {
		const native = known.tables.has(value.tbl_name);
		const unknown =
			module === undefined ||
			(value.tbl_name.startsWith("_migrations_") && !ledger.includes(value.tbl_name));
		if (found.has(value.name) || (!native && unknown)) refuse();
		found.add(value.name);
		if (value.type === "table" || value.type === "view") {
			// A module brings tables, but no view.
			if (value.name !== value.tbl_name || (value.type === "view" && !native)) refuse();
		} else if (value.type === "index") {
			if (value.sql === null) {
				if (!value.name.startsWith(`sqlite_autoindex_${value.tbl_name}_`)) refuse();
			} else if (native && !known.indexes.has(value.name)) refuse();
		} else if (value.type !== "trigger" || (native && !known.triggers.has(value.name))) refuse();
		if (value.sql !== null && (typeof value.sql !== "string" || value.sql.length > 32768)) refuse();
	}
	for (const name of [...known.tables, ...known.indexes, ...known.triggers, ...ledger])
		if (!found.has(name)) refuse();
	return values;
}
/** A module's table by its definition in the image: each stored column, and the primary key. */
function moduleTable(destination: SqliteDatabase, name: string): Table {
	const columns = destination
		.prepare("SELECT name,pk FROM pragma_table_xinfo(?) WHERE hidden=0 ORDER BY pk")
		.all(name) as { name: string; pk: number }[];
	const key = columns.filter(({ pk }) => pk > 0);
	if (key.length === 0) refuse();
	return { name, columns: columns.map((column) => column.name), key: key.map((part) => part.name) };
}
const catalogColumns: readonly (keyof SchemaObject)[] = ["type", "name", "tbl_name", "sql"];
function sameCatalog(left: readonly SchemaObject[], right: readonly SchemaObject[]): boolean {
	return (
		left.length === right.length &&
		left.every((row, index) => {
			const other = right[index];
			return other !== undefined && catalogColumns.every((column) => row[column] === other[column]);
		})
	);
}
function value(
	row: Record<string, unknown>,
	column: string,
	index: number,
	native: boolean,
): SqlValue {
	const cell = row[column];
	const kind = row[`__copy_type_${index}`];
	if (kind === "null" && cell === null) return null;
	if (kind === "real" && typeof cell === "number" && !native) return cell;
	if (kind === "text" && typeof cell === "string") return cell;
	if (kind === "integer" && typeof cell === "string" && /^-?(0|[1-9][0-9]*)$/.test(cell))
		return BigInt(cell);
	if (kind === "blob" && types.isUint8Array(cell)) return Buffer.from(cell);
	return refuse();
}
function copyTable(source: SqlReader, destination: SqliteDatabase, spec: Table): void {
	const select = spec.columns
		.flatMap((column, index) => [
			`CASE typeof(${quote(column)}) WHEN 'integer' THEN CAST(${quote(column)} AS TEXT) ELSE ${quote(column)} END AS ${quote(column)}`,
			`typeof(${quote(column)}) AS "__copy_type_${index}"`,
		])
		.join(",");
	// Qualify source keys: the selected integer cells are text only for lossless decoding.
	const order = spec.key.map((column) => `"__source".${quote(column)}`).join(",");
	const columns = spec.columns.map(quote).join(",");
	const insert = destination.prepare(
		`INSERT INTO ${quote(spec.name)}(${columns}) VALUES(${spec.columns.map(() => "?").join(",")})`,
	);
	const native = tableNames.has(spec.name);
	const selected = spec.rows === undefined ? "" : ` AND ${spec.rows}`;
	let after: SqlValue[] = [];
	for (;;) {
		const later = after.length === 0 ? "1" : `(${order}) > (${spec.key.map(() => "?").join(",")})`;
		const where = ` WHERE ${later}${selected}`;
		const rows = source.all<Record<string, unknown>>(
			`SELECT ${select} FROM main.${quote(spec.name)} AS "__source"${where} ORDER BY ${order} LIMIT 8`,
			after,
		);
		if (rows.length > 8) refuse();
		for (const row of rows) {
			const cells: SqlValue[] = [];
			try {
				for (const [index, column] of spec.columns.entries())
					cells.push(value(row, column, index, native));
				if (insert.run(...cells).changes !== 1) refuse();
				after = spec.key.map((key) => {
					const cell = cells[spec.columns.indexOf(key)] ?? refuse();
					return types.isUint8Array(cell) ? Buffer.from(cell) : cell;
				});
			} finally {
				for (const cell of cells) if (types.isUint8Array(cell)) cell.fill(0);
			}
		}
		if (rows.length < 8) return;
	}
}
/**
 * SQL DATA only. The native caller owns authorization, original Store transaction and image lifetime.
 * `template` holds the delivered hub state and `content` the delivered synced content. The source
 * must equal both together, and the image gets the first alone. The template holds the tables of a
 * module only when the caller names its namespace.
 */
export function copyBackupImageRows(
	source: SqlReader,
	destination: SqliteDatabase,
	template: SqlReader,
	content: SqlReader,
	module?: string,
): void {
	try {
		const canonical = catalog(template.all<SchemaObject>(catalogSql), HUB_STATE, module);
		const synced = catalog(content.all<SchemaObject>(catalogSql), SYNCED_CONTENT);
		const state: SchemaObject[] = [];
		const leftOut: SchemaObject[] = [];
		// Sorted by table: an index or trigger on a hub table can't pass as synced content.
		for (const object of source.all<SchemaObject>(catalogSql))
			(SYNCED_CONTENT.tables.has(object.tbl_name) ? leftOut : state).push(object);
		if (
			!sameCatalog(canonical, catalog(state, HUB_STATE, module)) ||
			!sameCatalog(synced, catalog(leftOut, SYNCED_CONTENT))
		)
			refuse();
		if (
			!destination.open ||
			destination.inTransaction ||
			destination.pragma("foreign_keys", { simple: true }) !== 1 ||
			destination.pragma("recursive_triggers", { simple: true }) !== 1
		)
			refuse();
		destination
			.transaction(() => {
				if (destination.prepare(catalogSql).all().length !== 0) refuse();
				destination.pragma("defer_foreign_keys = ON");
				for (const object of canonical) {
					if (object.type === "table" && object.name !== "sqlite_sequence")
						destination.exec(object.sql ?? refuse());
				}
				for (const spec of TABLES) copyTable(source, destination, spec);
				const added = canonical
					.filter(({ type, name }) => type === "table" && !tableNames.has(name))
					.map(({ name }) => name);
				for (const name of added) copyTable(source, destination, moduleTable(destination, name));
				// AUTOINCREMENT creates this internal table. Preserve a sequence above surviving rows.
				const counted = ["jobs", ...added];
				if (
					source.get(
						`SELECT 1 FROM main.sqlite_sequence GROUP BY name HAVING name IS NULL OR name NOT IN (${counted.map(() => "?").join(",")}) OR count(*) <> 1 LIMIT 1`,
						counted,
					)
				)
					refuse();
				destination.prepare("DELETE FROM main.sqlite_sequence").run();
				copyTable(source, destination, table("sqlite_sequence", "name,seq", "name"));
				for (const object of canonical) {
					if (object.type !== "table" && object.sql !== null) destination.exec(object.sql);
				}
				if (destination.prepare("SELECT 1 FROM pragma_foreign_key_check LIMIT 1").get()) refuse();
				const copied = destination.prepare(catalogSql).all() as SchemaObject[];
				if (!sameCatalog(canonical, catalog(copied, HUB_STATE, module))) refuse();
			})
			.immediate();
	} catch {
		throw new BackupImageCopyError();
	}
}
