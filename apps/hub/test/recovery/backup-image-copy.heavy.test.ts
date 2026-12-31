import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AuditChain } from "../../src/audit/chain.ts";
import { HubIdentity } from "../../src/identity/hub-key.ts";
import {
	HubKeyRotation,
	openRotatedIdentity,
} from "../../src/identity/hub-key-rotation/rotation.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { CONTENT_NAMESPACES, HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import { BackupImageCopyError, copyBackupImageRows } from "../../src/recovery/backup-image-copy.ts";
import { openEncrypted, type SqliteDatabase } from "../../src/store/open.ts";
import { HubStore, type SqlTransaction } from "../../src/store/store.ts";
import { nativeBinding } from "../store/helpers.ts";
import {
	CONTENT_ROW_TABLES,
	insertReplySource,
	insertSyncedContent,
} from "./synced-content-rows.ts";

let root: string;
let born: { readonly dev: number; readonly ino: number };
let key: MasterKey;
let audit: AuditChain;
let source: HubStore;
let template: HubStore;
let content: HubStore;
const stores: HubStore[] = [];
const images: SqliteDatabase[] = [];
const temporary = realpathSync.native(os.tmpdir());
beforeEach(async () => {
	root = realpathSync.native(mkdtempSync(path.join(temporary, "draftyak-image-copy-")));
	born = lstatSync(root);
	const bytes = randomBytes(32);
	key = new MasterKey(bytes);
	bytes.fill(0);
	const derived = key.derive("audit");
	try {
		audit = new AuditChain(derived);
	} finally {
		derived.fill(0);
	}
	source = await store("source.db", FOLDERS.source);
	template = await store("template.db", FOLDERS.template);
	content = await store("content.db", FOLDERS.content);
});
afterEach(() => {
	try {
		for (const image of images.splice(0)) if (image.open) image.close();
		for (const store of stores.splice(0)) store.close();
	} finally {
		audit.destroy();
		key.destroy();
	}
	const current = lstatSync(root);
	if (
		path.dirname(root) !== temporary ||
		realpathSync.native(root) !== root ||
		current.isSymbolicLink() ||
		current.dev !== born.dev ||
		current.ino !== born.ino
	)
		throw new Error("Unowned image fixture folder");
	rmSync(root, { recursive: true, force: false });
});
/** What the running hub, the image and the left-out content consist of. */
const FOLDERS = {
	source: { ...HUB_NAMESPACES, ...CONTENT_NAMESPACES },
	template: HUB_NAMESPACES,
	content: CONTENT_NAMESPACES,
} as const;
async function store(name: string, folders: Readonly<Record<string, string>>) {
	const created = new HubStore({
		filename: path.join(root, name),
		nativeBinding,
		masterKey: key,
		create: true,
		migrations: folders,
	});
	stores.push(created);
	for (const namespace of Object.keys(folders)) await created.migrate(namespace);
	return created;
}
function image(name = "image.db"): SqliteDatabase {
	const opened = openEncrypted(
		{ filename: path.join(root, name), nativeBinding, create: true },
		key,
		"db",
	);
	images.push(opened);
	return opened;
}
function copy(source: HubStore, destination: SqliteDatabase, template: HubStore): void {
	source.write((reader) =>
		template.read((canonical) =>
			content.read((synced) => copyBackupImageRows(reader, destination, canonical, synced)),
		),
	);
}
function reopen(filename = "image.db", masterKey = key): HubStore {
	const opened = new HubStore({
		filename: path.join(root, filename),
		nativeBinding,
		masterKey,
	});
	stores.push(opened);
	return opened;
}
function roundTrip(source: HubStore, template: HubStore) {
	const expected = snapshot(source);
	const destination = image();
	copy(source, destination, template);
	expect(destination.pragma("foreign_key_check")).toEqual([]);
	expect(destination.pragma("foreign_keys", { simple: true })).toBe(1);
	expect(destination.pragma("recursive_triggers", { simple: true })).toBe(1);
	destination.pragma("wal_checkpoint(TRUNCATE)");
	destination.close();
	const restored = reopen();
	const actual = snapshot(restored);
	expect(actual).toEqual(expected);
	return { expected, restored, actual };
}
function auditRow(refs: Record<string, string> = {}, action = "backup.fixture") {
	return { id: newId(), at: 1000, action, actor: { kind: "hub" as const, id: null }, refs };
}
function append(source: HubStore, action = "backup.fixture"): void {
	source.write((sql) => audit.append(sql, auditRow({}, action)));
}
function insertJob(sql: SqlTransaction, seq: bigint | null): void {
	sql.run(
		"INSERT INTO jobs(seq,id,account_id,owner_id,kind,ref_id,state,attempts,max_attempts,created_at,next_at) VALUES(?, ?, ?, ?, 'sync', ?, 'PENDING',0,3,1000,1000)",
		[seq, newId(), newId(), newId(), newId()],
	);
}
function expectRefusal(source: HubStore, destination: SqliteDatabase, template: HubStore): void {
	let error: unknown;
	try {
		copy(source, destination, template);
	} catch (caught) {
		error = caught;
	}
	expect(error).toBeInstanceOf(BackupImageCopyError);
	expect(error).toMatchObject({
		code: "BACKUP_IMAGE_COPY_UNAVAILABLE",
		message: "Backup image copy unavailable",
	});
	expect(Object.hasOwn(error as object, "cause")).toBe(false);
	expect(destination.prepare("SELECT name FROM sqlite_schema").all()).toEqual([]);
}
function snapshot(source: HubStore) {
	return source.read((sql) => ({
		authority: sql.get("SELECT * FROM device_authority"),
		devices: sql.all("SELECT * FROM devices ORDER BY id"),
		recovery: sql.all("SELECT * FROM device_recovery"),
		users: sql.all("SELECT * FROM users ORDER BY id"),
		registryIdentities: sql.all("SELECT * FROM plugin_registry_identities ORDER BY id"),
		candidates: sql.all("SELECT * FROM plugin_candidates ORDER BY id"),
		instances: sql.all("SELECT * FROM plugin_instances ORDER BY id"),
		head: sql.get("SELECT * FROM audit_meta"),
		events: sql.all("SELECT * FROM audit_events ORDER BY seq"),
		sequences: sql.all("SELECT name,CAST(seq AS TEXT) AS seq FROM sqlite_sequence ORDER BY rowid"),
		wrapped: sql.get<{ value: Uint8Array }>("SELECT identity_wrapped AS value FROM hub_meta")
			?.value,
		job: sql.get<{ seq: string }>("SELECT CAST(seq AS TEXT) AS seq FROM jobs")?.seq,
	}));
}
function seedDeviceCycle(source: HubStore): readonly string[] {
	const [user, first, second] = [newId(), newId(), newId()] as const;
	source.write((sql) => {
		sql.run("INSERT INTO users(id,created_at) VALUES(?,?)", [user, 1000]);
		const [registry, version] = [newId(), newId()] as const;
		const put = (name: string, values: (string | number | null)[]) =>
			sql.run(`INSERT INTO ${name} VALUES(${values.map(() => "?").join(",")})`, values);
		put("plugin_versions", [version, "DYTEST-copy", "1.0.0", "{}", 1000]);
		put("plugin_registry_identities", [registry, "DYTEST-copy", user, 3]);
		put("plugin_candidates", [newId(), registry, version, 0, null, null, 1000]);
		put("plugin_generations", [registry, "DYTEST-copy", version, user, 3, 1, "staged"]);
		put("plugin_instances", [
			newId(),
			"channel-gmail",
			registry,
			version,
			3,
			1,
			...["a", "b", "c"].map((digit) => digit.repeat(64)),
			newId(),
			1000,
		]);
		for (let epoch = 1; epoch <= 3; epoch++)
			sql.run("UPDATE device_authority SET epoch=? WHERE singleton=1", [epoch]);
		sql.run("UPDATE device_authority SET bootstrap_done=1,owner_user_id=? WHERE singleton=1", [
			user,
		]);
		for (const id of [first, second]) {
			const publicKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey;
			const spki = publicKey.export({ type: "spki", format: "der" });
			const fingerprint = createHash("sha256").update(spki).digest("hex");
			sql.run(
				"INSERT INTO devices(id,user_id,role,name,spki_sha256,approval_key,key_class,claim_window,paired_epoch,paired_at) VALUES(?,?,'device','DYTEST image row',?,?,'dev','sidecar',3,1000)",
				[id, user, fingerprint, spki.toString("base64url")],
			);
		}
		// SQL DATA fixture, not device admission: a valid self-FK cycle cannot use paged insert ordering.
		for (const [id, by] of [
			[first, second],
			[second, first],
		])
			sql.run(
				"UPDATE devices SET capabilities=3,confirmed_epoch=3,confirmed_via='approver',confirmed_preset='cli',confirmed_by=?,confirmed_at=1000 WHERE id=?",
				[by ?? null, id ?? null],
			);
		put("device_recovery", [1, newId(), 3, 1000, 5000, 1, "d".repeat(64)]);
	});
	append(source);
	return [first, second];
}
it("copies epoch above one, a recovery and a real FK cycle before installing all canonical guards", async () => {
	const ids = seedDeviceCycle(source);
	const { expected, restored, actual } = roundTrip(source, template);
	expect(actual.devices).toHaveLength(2);
	expect(actual.recovery).toEqual([
		expect.objectContaining({ singleton: 1, epoch: 3, waited_ms: 5000, mac: "d".repeat(64) }),
	]);
	expect(actual.instances).toHaveLength(1);
	for (const id of ids)
		expect(expected.devices).toContainEqual(expect.objectContaining({ confirmed_by: id }));
	restored.read((sql) => audit.verify(sql));
	for (const [statement, message] of [
		["DELETE FROM device_authority", "permanent"],
		["UPDATE device_authority SET epoch=5", "forward"],
		["UPDATE audit_events SET action='backup.changed'", "append only"],
		["DELETE FROM audit_events", "append only"],
		["UPDATE plugin_instances SET activated_at=2000", "only move forward"],
	] as const)
		expect(() => restored.write((sql) => sql.run(statement))).toThrow(message);
	append(restored, "backup.restored");
	restored.read((sql) => audit.verify(sql));
	expect(
		restored.read((sql) => sql.get<{ n: number }>("SELECT count(*) AS n FROM audit_events")?.n),
	).toBe(2);
});
it("preserves nondefault durable native pause state in the copied image", () => {
	expect(
		template.read((sql) => sql.get("SELECT singleton,sync_paused FROM native_runtime_settings")),
	).toEqual({ singleton: 1, sync_paused: 0 });
	source.write((sql) =>
		sql.run("UPDATE native_runtime_settings SET sync_paused=1 WHERE singleton=1"),
	);
	const { restored } = roundTrip(source, template);
	for (const store of [source, restored])
		expect(
			store.read((sql) => sql.get("SELECT singleton,sync_paused FROM native_runtime_settings")),
		).toEqual({ singleton: 1, sync_paused: 1 });
});
it("preserves a Gmail credential binding and its deletion deadline in the copied image", () => {
	const [account, user, credential] = [newId(), newId(), newId()] as const;
	source.write((sql) => {
		sql.run(
			"INSERT INTO credentials(id,owner_kind,owner_id,kind,generation,status) VALUES(?,'account',?,'gmail-oauth',1,'revoked')",
			[credential, account],
		);
		sql.run(
			"INSERT INTO gmail_credentials(account_id,user_id,credential_ref,invalid_at,delete_at) VALUES(?,?,?,1000,2000)",
			[account, user, credential],
		);
	});
	const { restored } = roundTrip(source, template);
	for (const store of [source, restored])
		expect(store.read((sql) => sql.all("SELECT * FROM gmail_credentials"))).toEqual([
			{
				account_id: account,
				user_id: user,
				credential_ref: credential,
				invalid_at: 1000,
				delete_at: 2000,
			},
		]);
});
it("preserves every Gmail polling journal row in the copied image", () => {
	const [account, plugin] = [newId(), newId()] as const;
	const rows = Array.from({ length: 20 }, (_, index) => ({
		account_id: account,
		generation: (index >> 2) + 1,
		plugin_instance_id: plugin,
		owner_epoch: (index >> 1) & 1,
		mode: index & 1 ? "read_only" : "full",
		format_version: 1,
		revision: index,
		payload: `DYTEST ${index}`,
	}));
	source.write((sql) => {
		for (const row of rows)
			sql.run("INSERT INTO gmail_poll_journal VALUES(?,?,?,?,?,?,?,?)", Object.values(row));
	});
	const { restored } = roundTrip(source, template);
	for (const store of [source, restored])
		expect(
			store.read((sql) => sql.all("SELECT * FROM gmail_poll_journal ORDER BY revision")),
		).toEqual(rows);
});
it("preserves a mailbox's Google client and an ended sign-in in the copied image", () => {
	const [account, credential, flow, user, device] = [newId(), newId(), newId(), newId(), newId()];
	source.write((sql) => {
		sql.run(
			"INSERT INTO credentials(id,owner_kind,owner_id,kind,generation,status) VALUES(?,'provider',?,'provider-key',1,'revoked')",
			[credential, account],
		);
		sql.run(
			"INSERT INTO gmail_account_clients(account_id,client_id,secret_ref) VALUES(?,'DYTEST-client',?)",
			[account, credential],
		);
		sql.run(
			"INSERT INTO gmail_connection_flows VALUES(?,7,NULL,?,?,?,1,'gmail-1','full',90,2,'failed','denied','kept',1000,2000)",
			[flow, user, device, account],
		);
	});
	const { restored } = roundTrip(source, template);
	const copied = (store: HubStore) =>
		store.read((sql) => [
			sql.all("SELECT * FROM gmail_account_clients"),
			sql.all("SELECT * FROM gmail_connection_flows"),
		]);
	expect(copied(restored)).toEqual(copied(source));
	expect(copied(restored).map((rows) => rows.length)).toEqual([1, 1]);
});
it("preserves what the hub knows about its Gmail sends in the copied image", () => {
	const sends = [null, "sent_1"].map((named) => ({
		attempt_id: newId(),
		outbox_id: newId(),
		account_id: newId(),
		claimed_at: 1_800_000_000_000,
		named_id: named,
		ended: named && "proven",
		evidence: '{"messageId":"DYTEST"}',
		mac: "a".repeat(64),
	}));
	source.write((sql) => {
		for (const send of sends) {
			sql.run(
				"INSERT INTO native_send_attempts(id,outbox_id,ticket_id,payload,body,state,updated_at,audit_seq,mac) VALUES(?,?,?,'{}',X'00','UNKNOWN',1000,1,?)",
				[send.attempt_id, send.outbox_id, newId(), send.mac],
			);
			sql.run("INSERT INTO native_gmail_sends VALUES(?,?,?,?,?,?,?,?)", Object.values(send));
		}
	});
	const { restored } = roundTrip(source, template);
	const byId = <T extends { attempt_id: string }>(rows: readonly T[]) =>
		rows.toSorted((a, b) => (a.attempt_id < b.attempt_id ? -1 : 1));
	for (const store of [source, restored])
		expect(
			byId(
				store.read((sql) => sql.all<(typeof sends)[number]>("SELECT * FROM native_gmail_sends")),
			),
		).toEqual(byId(sends));
});
it("preserves a mailbox's purge that is under way and a finished one in the copied image", () => {
	source.write((sql) => {
		const insert = (...rest: readonly (string | number | null)[]): void => {
			sql.run("INSERT INTO gmail_disconnects VALUES(?,?,?,?,?,?,?,?,?,?,?)", [
				newId(),
				newId(),
				newId(),
				...rest,
			]);
		};
		insert("owner", "credentials", "pending", newId(), 1000, 5000, null, '{"messages":3}');
		insert("deadline", "done", "unconfirmed", null, 1000, null, 4000, '{"messages":0}');
	});
	const { restored } = roundTrip(source, template);
	const copied = (store: HubStore) =>
		store.read((sql) => sql.all("SELECT * FROM gmail_disconnects ORDER BY account_id"));
	expect(copied(restored)).toHaveLength(2);
	expect(copied(restored)).toEqual(copied(source));
});
it("pages literal rows and preserves BLOBs, full audit history and exact INT64 sequence state", async () => {
	const bytes = randomBytes(1024),
		userIds = Array.from({ length: 25 }, () => newId());
	const high = 9_007_199_254_741_029n;
	source.write((sql) => {
		for (const id of userIds) {
			sql.run("INSERT INTO users(id,created_at) VALUES(?,1000)", [id]);
			audit.append(sql, auditRow({ user: id }));
		}
		sql.run("UPDATE hub_meta SET identity_wrapped=? WHERE singleton=1", [bytes]);
		for (const seq of [high - 2n, high]) insertJob(sql, seq);
		sql.run("DELETE FROM jobs WHERE seq=?", [high]);
	});
	const { restored, actual } = roundTrip(source, template);
	expect(actual.wrapped).toEqual(bytes);
	expect(actual.sequences).toEqual([{ name: "jobs", seq: high.toString() }]);
	expect(actual.job).toBe((high - 2n).toString());
	restored.write((sql) => insertJob(sql, null));
	const sequences = restored.read((sql) =>
		sql.all<{ seq: string }>("SELECT CAST(seq AS TEXT) AS seq FROM jobs ORDER BY seq"),
	);
	const sequenceValues = sequences.map((row) => row.seq);
	expect(sequenceValues).toEqual([(high - 2n).toString(), (high + 1n).toString()]);
	restored.read((sql) => audit.verify(sql));
	expect(readFileSync(path.join(root, "image.db")).subarray(0, 16).toString()).not.toBe(
		"SQLite format 3\0",
	);
	const wrongBytes = randomBytes(32),
		wrong = new MasterKey(wrongBytes);
	wrongBytes.fill(0);
	try {
		expect(() => reopen("image.db", wrong)).toThrow();
	} finally {
		wrong.destroy();
		bytes.fill(0);
	}
});
it("copies what a draft answers and none of the synced mail, raw bytes or chat", () => {
	const synced = "DYTEST-SYNCED-CONTENT";
	const answered = "DYTEST-REPLY-SOURCE";
	const draft = newId();
	const mac = "0".repeat(64);
	source.write((sql) => {
		sql.run("INSERT INTO native_drafts VALUES(?,'{}',1,?)", [draft, mac]);
		sql.run("INSERT INTO native_draft_revisions VALUES(?,1,'{}','',?)", [draft, mac]);
		insertReplySource(sql, draft, answered);
		insertSyncedContent(sql, synced);
	});
	// The search index has the deleted text too.
	for (const name of CONTENT_ROW_TABLES)
		expect(
			source.read((sql) => sql.get(`SELECT count(*) AS n FROM ${name}`)),
			name,
		).toEqual({
			n: name === "content_parsed_fts" ? 2 : 1,
		});
	const before = source.read((sql) => sql.all("SELECT * FROM native_reply_sources"));
	expect(before).toEqual([
		{ draft_id: draft, initial_rev: 1, payload: JSON.stringify({ source: answered }), mac },
	]);

	const { restored } = roundTrip(source, template);
	expect(restored.read((sql) => sql.all("SELECT * FROM native_reply_sources"))).toEqual(before);
	const names = restored.read((sql) =>
		sql.all<{ name: string }>("SELECT name FROM sqlite_schema").map(({ name }) => name),
	);
	expect(names.filter((name) => /content|^sync_/.test(name))).toEqual([]);
	// The decrypted pages: the same search finds both texts in the running hub.
	const pages = (name: string): Buffer => {
		const opened = openEncrypted({ filename: path.join(root, name), nativeBinding }, key);
		try {
			return opened.serialize();
		} finally {
			opened.close();
		}
	};
	expect([synced, answered].map((text) => pages("source.db").includes(text))).toEqual([true, true]);
	expect([synced, answered].map((text) => pages("image.db").includes(text))).toEqual([false, true]);
	expect(() => restored.write((sql) => sql.run("UPDATE native_reply_sources SET mac=mac"))).toThrow(
		"immutable",
	);
});
it("copies a replaced hub key with the signed row that led to it", async () => {
	const old = await HubIdentity.loadOrCreate(source, key);
	const rotation = new HubKeyRotation(source, key, audit);
	const prepared = await rotation.prepareSuccessor(old);
	const record = source.write((tx) =>
		rotation.commit(tx, prepared, { epoch: 0, actor: { kind: "cli", id: null } }),
	);
	const { restored } = roundTrip(source, template);
	const identity = await openRotatedIdentity(restored, key, audit);
	const copied = new HubKeyRotation(restored, key, audit);
	try {
		expect(identity.hid).toBe(
			createHash("sha256").update(Buffer.from(record.newKey, "base64url")).digest("hex"),
		);
		expect(restored.read((sql) => copied.chain(sql))).toEqual([record]);
		for (const statement of [
			"UPDATE hub_identity_rotations SET epoch=1",
			"DELETE FROM hub_identity_rotations",
		])
			expect(() => restored.write((sql) => sql.run(statement))).toThrow("append only");
	} finally {
		for (const held of [old, identity, rotation, copied]) held.lock();
	}
});
it("refuses a hub without the content tables", async () => {
	source = await store("without-content.db", FOLDERS.template);
	append(source);
	expectRefusal(source, image(), template);
});
it("refuses a nonempty destination without changing its original data", async () => {
	const destination = image();
	destination.exec(
		"CREATE TABLE own_marker(value TEXT) STRICT; INSERT INTO own_marker VALUES('DYTEST retained');",
	);
	expect(() => copy(source, destination, template)).toThrow(BackupImageCopyError);
	const marker = destination.prepare("SELECT value FROM own_marker").all();
	expect(marker).toEqual([{ value: "DYTEST retained" }]);
	expect(
		destination.prepare("SELECT name FROM sqlite_schema WHERE name='audit_events'").get(),
	).toBeUndefined();
});
it.each(["source", "template", "content"] as const)(
	"rejects an unsupported %s namespace without changing the source or empty image",
	async (side) => {
		const migrations = path.join(root, "extra");
		mkdirSync(migrations, { mode: 0o700 });
		writeFileSync(
			path.join(migrations, "0001_extra.sql"),
			"CREATE TABLE private_extra(id TEXT PRIMARY KEY) STRICT;",
			{ mode: 0o600 },
		);
		const extra = { extra: migrations };
		const changed = await store(`${side}-extra.db`, { ...FOLDERS[side], ...extra });
		if (side === "source") source = changed;
		else if (side === "template") template = changed;
		else content = changed;
		append(source);
		const head = source.read((sql) => sql.get("SELECT * FROM audit_meta"));
		const destination = image();
		expectRefusal(source, destination, template);
		expect(source.read((sql) => sql.get("SELECT * FROM audit_meta"))).toEqual(head);
		expect(
			changed.read((sql) => sql.get("SELECT name FROM sqlite_schema WHERE name='private_extra'")),
		).toBeDefined();
		source.read((sql) => audit.verify(sql));
	},
);
it("refuses duplicate native sequence names without losing rows or creating an image schema", async () => {
	source.write((sql) => {
		insertJob(sql, null);
		for (let seq = 2; seq <= 9; seq++)
			sql.run("INSERT INTO sqlite_sequence(name,seq) VALUES('jobs',?)", [seq]);
	});
	const before = snapshot(source);
	expect(before.sequences).toHaveLength(9);
	const destination = image();
	expectRefusal(source, destination, template);
	expect(snapshot(source)).toEqual(before);
	source.read((sql) => audit.verify(sql));
});
