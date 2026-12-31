import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import type { AuditChain } from "../../src/audit/chain.ts";
import { Authorizer } from "../../src/authz/authorizer.ts";
import { NativeDraftRevisions } from "../../src/drafts/revisions.ts";
import { DeviceRegistry } from "../../src/identity/devices.ts";
import { HubIdentity } from "../../src/identity/hub-key.ts";
import { PinService } from "../../src/identity/pin.ts";
import type { MasterKey } from "../../src/kernel/master-key.ts";
import { CONTENT_NAMESPACES, HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import { NativeOutboxProposals, type NativeProposalRecord } from "../../src/outbox/propose.ts";
import { readExpiryCandidatePage } from "../../src/outbox/scheduler-expiry-candidates.ts";
import { openEncrypted, type SqliteDatabase } from "../../src/store/open.ts";
import { HubStore, type SqlValue } from "../../src/store/store.ts";
import { CONTENT_MIGRATIONS } from "../../src/sync/apply.ts";
import { CHAT_CONTENT_MIGRATIONS } from "../../src/sync/chat-store.ts";
import { RAW_CONTENT_MIGRATIONS } from "../../src/sync/raw-store.ts";
import { expiryFixture } from "../outbox/scheduler-expiry-fixture.ts";
import { newCanary } from "./fts-fixture.ts";
import { nativeBinding } from "./helpers.ts";

/** Every delivered namespace, in the order a hub applies them. */
export const FOLDERS: Readonly<Record<string, string>> = Object.freeze({
	...HUB_NAMESPACES,
	content: CONTENT_MIGRATIONS,
	rawcontent: RAW_CONTENT_MIGRATIONS,
	chatcontent: CHAT_CONTENT_MIGRATIONS,
	gmailsync: CONTENT_NAMESPACES.gmailsync,
});
/** A namespace's migrations by the names the migrator records. */
export const delivered = (namespace: string): string[] =>
	readdirSync(FOLDERS[namespace] as string)
		.toSorted()
		.map((file) => path.basename(file, ".sql"));

export type Row = Readonly<Record<string, SqlValue>>;
export type Rows = Readonly<Record<string, readonly Row[]>>;

const T0 = 1_800_000_000_000;
const id = (value: number): string => String(value).padStart(26, "0");
const sha = (value: string): string => createHash("sha256").update(value).digest("hex");
const hex = (value: SqlValue | undefined): string => Buffer.from(String(value)).toString("hex");
/** The message whose stored body holds the body canary. */
export const STORED_BODY: string = id(20);

const MAILBOXES = {
	from: [{ address: "sender@example.invalid", name: "DYTEST Sender" }],
	to: [{ address: "owner@example.invalid" }],
};
/**
 * What content's 0005_parsed_search gives each stored body, a number by message id and its text,
 * and what 0009_search_headers takes from its header.
 */
export const searchable = (rows: readonly Row[]): Row[] =>
	rows
		.toSorted((a, b) => (String(a.message_id) < String(b.message_id) ? -1 : 1))
		.map((row, index) => ({
			seq: index + 1,
			scope_token: [
				"dyparsedv1",
				hex(row.user_id),
				hex(row.account_id),
				row.generation,
				hex(row.plugin_instance_id),
				hex(row.mode),
				row.account_digest,
			].join("z"),
			cleaned_body: JSON.parse(String(row.parsed_json)).body.text,
			subject: JSON.parse(String(row.parsed_json)).subject,
			addresses: "DYTEST Sender sender@example.invalid\n owner@example.invalid",
			...row,
		}));

export type Canaries = Readonly<Record<"body" | "subject" | "raw" | "sent" | "token", string>>;

// Rows for the tables that the scheduled item leaves empty, as the newest files store them.
function syntheticRows(userId: string, deviceId: string, canaries: Canaries): Rows {
	const accountId = id(1);
	const pluginInstance = id(2);
	const thread = "DYTEST-thread";
	const scope = { account_id: accountId, generation: 1 };
	const owner = { ...scope, user_id: userId, plugin_instance_id: pluginInstance, mode: "full" };
	const cursor = { cursor: "DYTEST-cursor", revision: 1 };
	const message = (value: number): Row => ({
		...scope,
		id: id(value),
		user_id: userId,
		provider_id: `DYTEST-message-${value}`,
		conversation_id: id(10),
		internal_date: T0 + value,
		label_json: JSON.stringify(["INBOX", `DYTEST-label-${value}`]),
		size_bytes: 7,
		state: "unparsed",
		direction: "inbound",
		received_at: T0 + value,
		ingress_source_id: pluginInstance,
		raw_ref: value === 22 ? null : id(40),
	});
	const parsed = (value: number, text: string): Row => {
		const removals = { hidden: 0, invisible: 0, quoted: 0, truncated: 0, uris: 0 };
		const body = { text, removals, links: [], suspectedInstructions: false };
		const json = JSON.stringify({ ...MAILBOXES, subject: canaries.subject, body });
		return {
			...owner,
			message_id: id(value),
			provider_id: `DYTEST-message-${value}`,
			thread_id: thread,
			account_digest: sha("account"),
			metadata_digest: sha("metadata"),
			source_cursor: cursor.cursor,
			source_revision: 1,
			raw_ref: id(40),
			raw_sha256: sha(canaries.raw),
			raw_bytes: canaries.raw.length,
			parsed_json: json,
			parsed_digest: sha(json),
			association: "unverified",
			digest_labels: null,
		};
	};
	const registry = { id: id(50), plugin_id: "dytest-plugin", owner_user_id: userId, epoch: 0 };
	const channel = { ...scope, user_id: userId, channel_id: "DYTEST-channel" };
	return {
		credentials: [
			{
				id: id(60),
				owner_kind: "account",
				owner_id: accountId,
				kind: "gmail-oauth",
				generation: 3,
				status: "active",
				value: Buffer.alloc(64, 7),
			},
		],
		device_listener_binds: [
			{ id: id(80), epoch: 1, address: "192.0.2.10", port: 8443, added_at: T0 },
		],
		device_listener_advertised: [
			{ singleton: 1, epoch: 1, addresses: '["192.0.2.10:8443"]', set_at: T0 },
		],
		pending_admin_operations: [
			{
				id: id(54),
				operation: "{}",
				target_digest: sha("target"),
				device_id: deviceId,
				user_id: userId,
				epoch: 1,
				opened_at: T0,
				expires_at: T0 + 60_000,
				mac: sha("operation"),
			},
		],
		native_provider_consents: [
			{ account_id: accountId, instance_id: id(53), payload: "{}", mac: sha("consent") },
		],
		native_send_attempts: [
			{
				id: id(70),
				outbox_id: id(71),
				ticket_id: id(72),
				payload: "{}",
				body: Buffer.from(canaries.sent),
				state: "SENT",
				updated_at: T0,
				audit_seq: 1,
				mac: sha("attempt"),
			},
		],
		native_gmail_send_receipts: [{ attempt_id: id(70), receipt: Buffer.from("{}") }],
		owner_settings: [{ user_id: userId, settings_json: '{"theme":"dark"}' }],
		plugin_versions: [
			{
				id: id(51),
				plugin_id: "dytest-plugin",
				version: "1.0.0",
				descriptor: "{}",
				created_at: T0,
			},
		],
		plugin_generations: [{ ...registry, version_id: id(51), generation: 1, state: "staged" }],
		plugin_registry_identities: [registry],
		plugin_candidates: [
			{
				id: id(52),
				registry_id: id(50),
				version_id: id(51),
				expected_generation: 1,
				from_version_id: id(51),
				from_state: "staged",
				created_at: T0,
			},
		],
		content_checkpoints: [{ ...owner, ...cursor }],
		content_conversations: [{ ...scope, id: id(10), user_id: userId, provider_id: thread }],
		content_messages: [message(20), message(21), message(22)],
		content_message_tokens: [{ message_id: id(20), token: "dytest@example.invalid" }],
		content_own_mail: [
			{
				account_id: accountId,
				provider_id: "DYTEST-message-21",
				kind: "verified-send",
				proof: id(70),
				message_id: "<dytest@example.invalid>",
			},
		],
		content_pages: [{ ...scope, ...cursor, job_id: id(30), payload_digest: sha("page") }],
		// Stored newest first: 0005 numbers the rows by message id, not by the order they came in. The
		// long body makes its UTF-8 walk cross several 1,024-digit chunks inside multi-byte text.
		content_parsed_messages: searchable([
			parsed(21, ""),
			parsed(20, `${"DYTEST Grüße 😀 ".repeat(200)}${canaries.body}`),
		]).toReversed(),
		// A deleted text that the search index still has.
		content_parsed_removed: [
			{
				seq: 9,
				account_id: accountId,
				scope_token: "DYTEST-scope",
				subject: "DYTEST removed subject",
				addresses: "DYTEST removed addresses",
				cleaned_body: "DYTEST removed body",
			},
		],
		sync_scans: [
			{
				...owner,
				...cursor,
				id: id(31),
				owner_epoch: 0,
				job_id: id(30),
				status: "waiting",
				version: 1,
				ordinal: 1,
				resync_count: 0,
				request_mode: "initial",
				since: T0,
				origin_cursor: null,
				origin_revision: 0,
			},
		],
		sync_scan_pages: [
			{
				...scope,
				scan_id: id(31),
				ordinal: 0,
				job_id: id(30),
				previous_cursor: null,
				previous_revision: 0,
				reported_more: 1,
				resync_count: 0,
				continuation_digest: sha("continuation"),
			},
		],
		sync_page_observations: [
			{
				...scope,
				scan_id: id(31),
				page_ordinal: 0,
				change_index: 0,
				kind: "email.message",
				provider_id: "DYTEST-message-20",
				thread_id: thread,
				message_id: id(20),
			},
		],
		sync_scan_anchors: [
			{
				scan_id: id(31),
				anchor_version: 1,
				sampled_at: T0,
				history_days: 30,
				anchor_job_id: id(30),
				job_created_at: T0,
			},
		],
		rawcontent_objects: [
			{
				...owner,
				id: id(40),
				owner_epoch: 0,
				state: "committed",
				created_at: T0,
				expires_at: T0 + 60_000,
				max_bytes: 1024,
				byte_count: canaries.raw.length,
				chunk_count: 1,
				sha256: sha(canaries.raw),
				sent_id: "DYTEST-message-20",
			},
		],
		rawcontent_chunks: [
			{ object_id: id(40), seq: 0, bytes: Buffer.from(canaries.raw), sha256: sha(canaries.raw) },
		],
		chatcontent_checkpoints: [{ ...owner, ...cursor }],
		chatcontent_channels: [{ ...channel, metadata_json: "{}" }],
		chatcontent_threads: [{ ...channel, id: id(80), thread_ts: "1.1", revision: 1 }],
		chatcontent_messages: [
			{
				...channel,
				id: id(81),
				ts: "1.1",
				thread_ts: "1.1",
				conversation_id: id(80),
				sent_at: T0,
				deleted: 0,
				payload_json: "{}",
				payload_sha256: sha("{}"),
			},
			{ ...channel, id: id(82), ts: "1.2", deleted: 1 },
		],
		chatcontent_message_tokens: [{ message_id: id(81), token: "dytest@example.invalid" }],
		gmail_sync_state: [
			{ ...scope, user_id: userId, history_id: "1000", synced_at: T0, stop_code: null },
		],
		gmail_rescans: [
			{
				...owner,
				owner_epoch: 0,
				scan_id: id(31),
				since: T0,
				scanned_at: T0,
				attempts: 0,
				next_at: 0,
				removed: 0,
				kept: 0,
				completed_at: null,
			},
		],
		gmail_rescan_checks: [{ account_id: accountId, message_id: id(21) }],
		gmail_bodies: [
			{
				...scope,
				message_id: id(20),
				raw_ref: id(40),
				fetched_at: T0,
				accessed_at: T0,
				eviction_id: id(41),
			},
		],
		committed_body_evictions: [
			{
				...owner,
				eviction_id: id(41),
				message_id: id(20),
				raw_ref: id(40),
				owner_epoch: 0,
				raw_sha256: sha(canaries.raw),
				raw_bytes: canaries.raw.length,
				chunk_count: 1,
				raw_created_at: T0,
				raw_expires_at: T0 + 60_000,
				raw_max_bytes: 1024,
				phase: "discarding",
				refetch_state: "pending",
			},
		],
		gmail_prefetch: [
			{ ...scope, message_id: id(20), internal_date: T0 + 20, attempts: 1, next_at: null },
		],
	};
}

// 0001 kept the credential's plaintext. The second row was already disconnected.
const plaintextCredentials = (token: string): Row[] => {
	const row = { owner_kind: "account", owner_id: id(1), kind: "gmail-oauth", generation: 3 };
	const value = JSON.stringify({ refreshToken: token });
	return [
		{ ...row, id: id(60), status: "active", value },
		{ ...row, id: id(61), status: "disconnected", value: null },
	];
};

/** Works on a closed hub file, or beside its open store. */
export function inspect<T>(filename: string, key: MasterKey, work: (db: SqliteDatabase) => T): T {
	const db = openEncrypted({ filename, nativeBinding }, key);
	try {
		return work(db);
	} finally {
		db.close();
	}
}

// Ordinary tables in the order they were made, which puts a referenced table first.
const tableNames = (db: SqliteDatabase): string[] =>
	db
		.prepare(
			`SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT GLOB '_migrations_*'
			AND name IN (SELECT name FROM pragma_table_list WHERE schema='main' AND type='table')
			AND name NOT GLOB 'sqlite_*' ORDER BY rowid`,
		)
		.pluck()
		.all() as string[];

/** Every stored row but the migrator's own, by table. */
export const allRows = (db: SqliteDatabase): Rows =>
	Object.fromEntries(
		tableNames(db).map((table) => [table, db.prepare(`SELECT * FROM "${table}"`).all() as Row[]]),
	);

/** The migrator's own rows: which files ran, and when. */
export const ledgers = (db: SqliteDatabase): Rows =>
	Object.fromEntries(
		Object.keys(FOLDERS).map((namespace) => [
			namespace,
			db.prepare(`SELECT * FROM "_migrations_${namespace}" ORDER BY name`).all() as Row[],
		]),
	);

function plant(db: SqliteDatabase, rows: Rows): void {
	for (const table of tableNames(db)) {
		const known = db
			.prepare(`SELECT * FROM "${table}"`)
			.columns()
			.map(({ name }) => name);
		for (const row of rows[table] ?? []) {
			const names = known.filter((name) => Object.hasOwn(row, name));
			// The migration itself made a singleton's row.
			const conflict = names.includes("singleton")
				? `ON CONFLICT(singleton) DO UPDATE SET ${names.map((name) => `${name}=excluded.${name}`)}`
				: "";
			db.prepare(
				`INSERT INTO "${table}"(${names}) VALUES(${names.map(() => "?")}) ${conflict}`,
			).run(...names.map((name) => row[name]));
		}
		if (table === "content_parsed_removed")
			db.exec("INSERT INTO content_parsed_fts(content_parsed_fts) VALUES('rebuild')");
	}
}

export interface OldHub {
	readonly filename: string;
	/** The tables a namespace's old files made. */
	tables(namespace: string): readonly string[];
	readonly rows: Rows;
	readonly ledgers: Rows;
}

export interface ScheduledHub {
	readonly key: MasterKey;
	readonly audit: AuditChain;
	readonly record: NativeProposalRecord;
	readonly canaries: Canaries;
	/** A closed database whose named namespaces hold only their first files; the others hold all. */
	old(dir: string, applied: Readonly<Record<string, number>>): Promise<OldHub>;
	/** The item as a reopened hub's own services authenticate it, and what a scheduler would visit. */
	read(store: HubStore): Promise<{ record: unknown; candidates: readonly string[] }>;
	close(): Promise<void>;
}

/** An approved SCHEDULED item made by the hub's own services, with the rows those services wrote. */
export async function scheduledHub(): Promise<ScheduledHub> {
	const hub = await expiryFixture();
	try {
		const { native, clock } = hub.base;
		const { key, audit } = native;
		const { id: outboxId } = await hub.approve("at");
		const record = hub.read(outboxId);
		const userId = native.ownerUserId;
		if (!record || !userId) throw new Error("Scheduled fixture item unavailable");
		const canaries: Canaries = {
			body: newCanary(),
			subject: newCanary(),
			raw: newCanary(),
			sent: newCanary(),
			token: newCanary(),
		};
		const written = inspect(native.filename, key, allRows);
		const deviceId = String(written.devices?.[0]?.id);
		const latest: Rows = { ...written, ...syntheticRows(userId, deviceId, canaries) };
		return {
			key,
			audit,
			record,
			canaries,
			async old(dir, applied) {
				const folders = { ...FOLDERS };
				for (const [namespace, count] of Object.entries(applied)) {
					const folder = path.join(dir, `old-${namespace}`);
					mkdirSync(folder);
					for (const name of delivered(namespace).slice(0, count))
						copyFileSync(
							path.join(FOLDERS[namespace] as string, `${name}.sql`),
							path.join(folder, `${name}.sql`),
						);
					folders[namespace] = folder;
				}
				const filename = path.join(dir, "draftyak.db");
				const made = new Map<string, readonly string[]>();
				const store = new HubStore({
					filename,
					nativeBinding,
					masterKey: key,
					create: true,
					migrations: folders,
				});
				try {
					let known: string[] = [];
					for (const namespace of Object.keys(folders)) {
						await store.migrate(namespace);
						const tables = store.read((db) =>
							db.all<{ name: string }>("SELECT name FROM main.sqlite_schema WHERE type='table'"),
						);
						const names = tables.map(({ name }) => name);
						made.set(
							namespace,
							names.filter((name) => !known.includes(name)),
						);
						known = names;
					}
				} finally {
					store.close();
				}
				const planted =
					applied.credentials === 1
						? { ...latest, credentials: plaintextCredentials(canaries.token) }
						: latest;
				return inspect(filename, key, (db) => {
					db.transaction(() => {
						plant(db, planted);
						// Content's 0010 keeps a removed text until the search index has let go of it.
						if (tableNames(db).includes("content_parsed_removed"))
							db.prepare("DELETE FROM content_parsed_messages WHERE message_id=?").run(id(21));
					})();
					const rows = allRows(db);
					const tables = (namespace: string): string[] =>
						(made.get(namespace) ?? []).filter((table) => Object.hasOwn(rows, table));
					return { filename, tables, rows, ledgers: ledgers(db) };
				});
			},
			async read(store) {
				const identity = await HubIdentity.loadOrCreate(store, key);
				const pins = new PinService(store, audit);
				const registry = new DeviceRegistry(store, audit, pins, { identity });
				const revisions = new NativeDraftRevisions(store, audit, key, clock);
				const target = new NativeOutboxProposals(
					store,
					audit,
					key,
					revisions,
					registry,
					new Authorizer(registry),
					identity,
					clock,
				);
				try {
					return {
						record: target.write((tx) => target.get(tx, outboxId)),
						candidates: readExpiryCandidatePage(target).ids,
					};
				} finally {
					target.destroy();
					revisions.destroy();
					registry.lock();
					pins.lock();
					identity.lock();
				}
			},
			close: () => hub.close(),
		};
	} catch (error) {
		await hub.close();
		throw error;
	}
}
