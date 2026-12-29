import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type HeaderList, headersSha256, sha256Hex } from "@draftyak/protocol/hash";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AuditChain } from "../../src/audit/chain.ts";
import { type CredentialValue, CredentialVault } from "../../src/credentials/vault.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { CONTENT_NAMESPACES, HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import {
	MAX_GMAIL_RECEIPT_BLOB_BYTES,
	type NativeGmailSendReceiptData,
} from "../../src/outbox/gmail-receipt.ts";
import {
	type SendTicketInsert,
	SendTicketStorage,
	type StoredAttempt,
} from "../../src/outbox/ticket-storage.ts";
import { SendTicketLedger } from "../../src/outbox/tickets.ts";
import { BackupImageCopyError, copyBackupImageRows } from "../../src/recovery/backup-image-copy.ts";
import { openEncrypted, type SqliteDatabase } from "../../src/store/open.ts";
import { HubStore } from "../../src/store/store.ts";
import { nativeBinding } from "../store/helpers.ts";

let root: string;
let born: { readonly dev: number; readonly ino: number };
let key: MasterKey;
let audit: AuditChain;
let source: HubStore;
let template: HubStore;
let content: HubStore;
const stores: HubStore[] = [];
const images: SqliteDatabase[] = [];
const vaults: CredentialVault[] = [];
const ledgers: SendTicketLedger[] = [];
const storages: SendTicketStorage[] = [];
const temporary = realpathSync.native(os.tmpdir());
const now = 1_800_000_000_000;
const clock = { wallMs: () => now, monotonicMs: () => 10_000 };

beforeEach(async () => {
	root = realpathSync.native(mkdtempSync(path.join(temporary, "draftyak-gmail-backup-")));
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
		for (const storage of storages.splice(0)) storage.destroy();
		for (const ledger of ledgers.splice(0)) ledger.destroy();
		for (const vault of vaults.splice(0)) vault.destroy();
		for (const image of images.splice(0)) if (image.open) image.close();
		for (const current of stores.splice(0)) current.close();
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
		throw new Error("Unowned Gmail backup fixture folder");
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

function session(current: HubStore) {
	const vault = new CredentialVault(current, audit, key);
	vaults.push(vault);
	const storage = new SendTicketStorage(current, audit, vault, key, clock);
	storages.push(storage);
	const ledger = new SendTicketLedger(current, audit, vault, key, clock);
	ledgers.push(ledger);
	return { vault, storage, ledger };
}

function image(name: string): SqliteDatabase {
	const opened = openEncrypted(
		{ filename: path.join(root, name), nativeBinding, create: true },
		key,
		"db",
	);
	images.push(opened);
	return opened;
}

function copy(destination: SqliteDatabase): void {
	source.write((reader) =>
		template.read((canonical) =>
			content.read((synced) => copyBackupImageRows(reader, destination, canonical, synced)),
		),
	);
}

function blob(current: HubStore, attemptId: string): Buffer {
	return current.read((sql) => {
		const row = sql.get<{ receipt: Uint8Array; storage_type: string }>(
			"SELECT receipt,typeof(receipt) AS storage_type FROM native_gmail_send_receipts WHERE attempt_id=?",
			[attemptId],
		);
		expect(row?.storage_type).toBe("blob");
		if (!row) throw new Error("Missing Gmail receipt BLOB");
		try {
			return Buffer.from(row.receipt);
		} finally {
			row.receipt.fill(0);
		}
	});
}

type Wire = Pick<SendTicketInsert, "url" | "contentType" | "body">;
type AccountCredential = Extract<CredentialValue, { kind: SendTicketInsert["credentialKind"] }>;
function dispatched(current: HubStore, credential: AccountCredential, wire: Wire) {
	const active = session(current);
	const accountId = newId(now);
	const { kind } = credential;
	const reference = current.write((sql) =>
		active.vault.createInTransaction(
			sql,
			{ ownerKind: "account", ownerId: accountId, kind },
			credential,
		),
	);
	const headers: HeaderList = [["content-type", wire.contentType]];
	const input: SendTicketInsert = {
		...wire,
		accountId,
		credentialReference: reference,
		credentialGeneration: 1,
		credentialKind: kind,
		epoch: 4,
		contentHash: sha256Hex("DYTEST approved content"),
		flagsHash: sha256Hex("DYTEST approved flags"),
		notBefore: null,
		deliverBy: now + 120_000,
		outboxId: newId(now),
		instanceId: newId(now),
		method: "POST",
		headers,
		approvedHeadersSha256: headersSha256(headers),
		approvedBodySha256: sha256Hex(wire.body),
	};
	// SQL DATA setup exercises persistence, without approval or native IO authority.
	const ticket = current.write((sql) => active.storage.insertInTransaction(sql, input));
	const { instanceId, method } = input;
	const { dispatch } = active.ledger.beginDispatch(
		active.ledger.redeem({ ...wire, ticket, instanceId, method, headers }),
	);
	active.ledger.prepareDispatchWrite(dispatch);
	const read = () =>
		active.storage.read((sql) =>
			active.storage.find(sql, "outbox_id", input.outboxId),
		) as StoredAttempt;
	return { ...active, input, dispatch, read };
}

function completedGmail(current: HubStore) {
	const { dispatch, read, ...active } = dispatched(
		current,
		{
			kind: "gmail-oauth",
			accessToken: `DYTEST-${randomBytes(24).toString("hex")}`,
			refreshToken: `DYTEST-${randomBytes(24).toString("hex")}`,
			expiresAt: now + 3_600_000,
		},
		{
			url: "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart",
			contentType: `multipart/related; boundary="DYTEST-${randomBytes(12).toString("hex")}"`,
			body: Buffer.from(`DYTEST-${randomBytes(24).toString("hex")}`),
		},
	);
	const literal = "literal different\r\n folded Message-ID value ".repeat(1500);
	const receipt: NativeGmailSendReceiptData = {
		message: {
			kind: "email.message",
			providerId: "DYTEST-backup-message",
			threadId: "DYTEST-backup-thread",
			internalDate: now,
			labelIds: ["SENT", "DYTEST-backup-label"],
			sizeBytes: 321,
		},
		messageIdHeader: literal,
		bytesRead: Buffer.byteLength(literal) + 512,
	};
	const completed = active.ledger.completeGmailSend(dispatch, receipt);
	const row = read();
	expect(completed.attempt.state).toBe("SENT");
	expect(completed.receipt).toEqual(receipt);
	expect(active.ledger.getAttempt(active.input.outboxId)).toEqual(completed.attempt);
	expect(Buffer.byteLength(row.payload)).toBeLessThanOrEqual(32768);
	return { ...active, receipt, row, attempt: completed.attempt };
}

it("copies an authenticated nonempty Gmail receipt and matching attempt through encrypted reopen", () => {
	const completed = completedGmail(source);
	const originalBlob = blob(source, completed.row.id);
	const destination = image("image.db");
	let restoredBlob: Buffer | undefined;
	try {
		expect(originalBlob.byteLength).toBeGreaterThan(32768);
		expect(originalBlob.byteLength).toBeLessThanOrEqual(MAX_GMAIL_RECEIPT_BLOB_BYTES);
		copy(destination);
		expect(destination.pragma("foreign_key_check")).toEqual([]);
		destination.pragma("wal_checkpoint(TRUNCATE)");
		destination.close();
		const restored = new HubStore({
			filename: path.join(root, "image.db"),
			nativeBinding,
			masterKey: key,
		});
		stores.push(restored);
		restoredBlob = blob(restored, completed.row.id);
		expect(restoredBlob).toEqual(originalBlob);
		const reopened = session(restored);
		const saved = reopened.storage.read((sql) =>
			reopened.storage.find(sql, "outbox_id", completed.input.outboxId),
		) as StoredAttempt;
		expect(saved).toEqual(completed.row);
		expect(saved.mac).toEqual(completed.row.mac);
		expect(reopened.ledger.getAttempt(completed.input.outboxId)).toEqual(completed.attempt);
		expect(reopened.storage.read((sql) => reopened.storage.gmailReceipt(sql, saved))).toEqual(
			completed.receipt,
		);
		expect(reopened.ledger.getGmailSend(completed.input.outboxId)).toEqual({
			attempt: completed.attempt,
			receipt: completed.receipt,
		});
		// Only the sent item is refused: the same restored credential still tickets a new one.
		const reissue = (outboxId: string) =>
			restored.write((sql) =>
				reopened.storage.insertInTransaction(sql, { ...completed.input, outboxId }),
			);
		expect(() => reissue(completed.input.outboxId)).toThrow("Send ticket unavailable");
		const other = newId(now);
		expect(reissue(other).outboxId).toBe(other);
		restored.read((sql) => audit.verify(sql));
		expect(() =>
			restored.write((sql) =>
				sql.run("UPDATE native_send_attempts SET payload=? WHERE id=?", [
					"x".repeat(32769),
					saved.id,
				]),
			),
		).toThrow();
		const tooLarge = Buffer.alloc(MAX_GMAIL_RECEIPT_BLOB_BYTES + 1);
		try {
			expect(() =>
				restored.write((sql) => {
					sql.run("DELETE FROM native_gmail_send_receipts WHERE attempt_id=?", [saved.id]);
					sql.run("INSERT INTO native_gmail_send_receipts(attempt_id,receipt) VALUES(?,?)", [
						saved.id,
						tooLarge,
					]);
				}),
			).toThrow("CHECK constraint failed");
			expect(() =>
				restored.write((sql) =>
					sql.run("UPDATE native_gmail_send_receipts SET receipt=X'7b7d' WHERE attempt_id=?", [
						saved.id,
					]),
				),
			).toThrow("Gmail send receipts are immutable");
		} finally {
			tooLarge.fill(0);
		}
		expect(reopened.ledger.getAttempt(completed.input.outboxId)).toEqual(completed.attempt);
		expect(reopened.storage.read((sql) => reopened.storage.gmailReceipt(sql, saved))).toEqual(
			completed.receipt,
		);
	} finally {
		originalBlob.fill(0);
		restoredBlob?.fill(0);
		completed.input.body.fill(0);
		completed.row.body.fill(0);
	}
});

it("copies an authenticated Slack receipt and its attempt through encrypted reopen", () => {
	const receipt = { channelId: "C0BACKUP1", ts: "1760000001.000100" };
	const sent = dispatched(
		source,
		{
			kind: "slack-token",
			accessToken: `DYTEST-${randomBytes(24).toString("hex")}`,
			expiresAt: null,
		},
		{
			url: "https://slack.com/api/chat.postMessage",
			contentType: "application/json",
			body: Buffer.from(JSON.stringify({ channel: receipt.channelId, text: "DYTEST approved" })),
		},
	);
	const { attempt } = sent.ledger.completeSlackSend(sent.dispatch, {
		status: 200,
		headers: [],
		body: Buffer.from(JSON.stringify({ ok: true, channel: receipt.channelId, ts: receipt.ts })),
	});
	expect(attempt.state).toBe("SENT");
	const row = sent.read();
	const destination = image("image.db");
	copy(destination);
	destination.pragma("wal_checkpoint(TRUNCATE)");
	destination.close();
	const restored = new HubStore({
		filename: path.join(root, "image.db"),
		nativeBinding,
		masterKey: key,
	});
	stores.push(restored);
	const { ledger, storage } = session(restored);
	expect(storage.read((sql) => storage.find(sql, "outbox_id", sent.input.outboxId))).toEqual(row);
	expect(ledger.getSlackSend(sent.input.outboxId)).toEqual({ attempt, receipt });
	expect(() =>
		restored.write((sql) => sql.run("UPDATE native_slack_send_receipts SET receipt=X'7b7d'")),
	).toThrow("Slack send receipts are immutable");
	restored.read((sql) => audit.verify(sql));
});

it.each(["source", "template"] as const)(
	"keeps unknown %s schema refusal beside an authenticated Gmail receipt",
	async (side) => {
		const extra = path.join(root, "extra");
		mkdirSync(extra, { mode: 0o700 });
		writeFileSync(
			path.join(extra, "0001_extra.sql"),
			"CREATE TABLE unsupported_receipt_scope(id TEXT PRIMARY KEY) STRICT;",
			{ mode: 0o600 },
		);
		const changed = await store(`${side}-extra.db`, { ...FOLDERS[side], extra });
		if (side === "source") source = changed;
		else template = changed;
		const completed = completedGmail(source);
		const before = blob(source, completed.row.id);
		const destination = image("refused.db");
		try {
			expect(() => copy(destination)).toThrow(BackupImageCopyError);
			expect(destination.prepare("SELECT name FROM sqlite_schema").all()).toEqual([]);
			expect(completed.ledger.getAttempt(completed.input.outboxId)).toEqual(completed.attempt);
			const after = blob(source, completed.row.id);
			try {
				expect(after).toEqual(before);
			} finally {
				after.fill(0);
			}
			source.read((sql) => audit.verify(sql));
		} finally {
			before.fill(0);
			completed.input.body.fill(0);
			completed.row.body.fill(0);
		}
	},
);
