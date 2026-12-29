import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type HeaderList, headersSha256, sha256Hex } from "@draftyak/protocol/hash";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, describe, expect, it } from "vitest";
import { AuditChain } from "../../src/audit/chain.ts";
import { type CredentialBinding, CredentialVault } from "../../src/credentials/vault.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import type { NativeGmailSendReceiptData } from "../../src/outbox/gmail-receipt.ts";
import {
	captureNativeSlackSendReceiptData,
	MAX_SLACK_RECEIPT_BLOB_BYTES,
	type NativeSlackSendReceiptData,
} from "../../src/outbox/slack-receipt.ts";
import type { NativeSlackSendAnswer } from "../../src/outbox/slack-send-data.ts";
import {
	type SendTicketInsert,
	SendTicketStorage,
	type StoredAttempt,
} from "../../src/outbox/ticket-storage.ts";
import { type SendDispatch, SendTicketLedger } from "../../src/outbox/tickets.ts";
import { HubStore, type SqlTransaction } from "../../src/store/store.ts";
import { migrations, nativeBinding } from "../store/helpers.ts";

const channelId = "C0CHAN001",
	ts = "1760000001.000100",
	receipt: NativeSlackSendReceiptData = { channelId, ts },
	gmailReceipt: NativeGmailSendReceiptData = {
		message: {
			kind: "email.message",
			providerId: "DYTEST-message",
			threadId: "DYTEST-thread",
			internalDate: 1_800_000_000_000,
			labelIds: ["SENT"],
		},
		messageIdHeader: "<receipt@example.test>",
		bytesRead: 512,
	},
	unavailable = "Send ticket unavailable";
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const close of cleanup.splice(0).reverse()) close();
});

async function fixture(
	options: {
		kind?: "slack-token" | "gmail-oauth";
		approved?: unknown;
		fault?: string;
		within?: (tx: SqlTransaction) => void;
	} = {},
) {
	const { kind = "slack-token", approved = { channel: channelId, text: "DYTEST approved" } } =
		options;
	const dir = mkdtempSync(path.join(os.tmpdir(), "draftyak-slack-receipt-")),
		fault = path.join(dir, "fault"),
		key = new MasterKey(randomBytes(32)),
		auditKey = key.derive("audit"),
		audit = new AuditChain(auditKey);
	auditKey.fill(0);
	const closers: (() => void)[] = [];
	cleanup.push(() => {
		for (const close of closers.reverse()) close();
		audit.destroy();
		key.destroy();
		rmSync(dir, { recursive: true, force: true });
	});
	mkdirSync(fault);
	writeFileSync(
		path.join(fault, "0001_fault.sql"),
		"CREATE TABLE receipt_parent(id INTEGER PRIMARY KEY); CREATE TABLE receipt_child(id INTEGER REFERENCES receipt_parent(id) DEFERRABLE INITIALLY DEFERRED);" +
			(options.fault
				? `CREATE TRIGGER receipt_fault AFTER UPDATE OF state ON native_send_attempts WHEN NEW.state='SENT' BEGIN ${options.fault} END;`
				: ""),
	);
	const time = { wall: 1_800_000_000_000, mono: 10_000 },
		clock = { wallMs: () => time.wall, monotonicMs: () => time.mono },
		open = (create: boolean) => {
			const store = new HubStore({
				filename: path.join(dir, "hub.db"),
				nativeBinding,
				masterKey: key,
				create,
				migrations: {
					audit: path.join(migrations, "audit"),
					credentials: path.resolve(import.meta.dirname, "../../src/credentials/migrations"),
					tickets: path.resolve(import.meta.dirname, "../../src/outbox/migrations"),
					fault,
				},
			});
			closers.push(() => store.close());
			return store;
		},
		session = (store: HubStore) => {
			const vault = new CredentialVault(store, audit, key),
				ledger = new SendTicketLedger(store, audit, vault, key, clock),
				storage = new SendTicketStorage(store, audit, vault, key, clock);
			closers.push(
				() => vault.destroy(),
				() => ledger.destroy(),
				() => storage.destroy(),
			);
			return { store, vault, ledger, storage };
		};
	const store = open(true);
	for (const name of ["audit", "credentials", "tickets", "fault"]) await store.migrate(name);
	const current = session(store);
	const owner: CredentialBinding = { ownerKind: "account", ownerId: newId(time.wall), kind },
		accessToken = `DYTEST-${randomBytes(24).toString("hex")}`,
		reference = store.write((tx) =>
			current.vault.createInTransaction(
				tx,
				owner,
				kind === "slack-token"
					? { kind, accessToken, expiresAt: null }
					: {
							kind,
							accessToken,
							refreshToken: `DYTEST-${randomBytes(24).toString("hex")}`,
							expiresAt: time.wall + 3_600_000,
						},
			),
		);
	const headers: HeaderList = [["content-type", "application/json"]],
		body = Buffer.from(typeof approved === "string" ? approved : JSON.stringify(approved)),
		input: SendTicketInsert = {
			accountId: owner.ownerId,
			credentialReference: reference,
			credentialGeneration: 1,
			credentialKind: kind,
			epoch: 4,
			contentHash: sha256Hex("DYTEST approved content"),
			flagsHash: sha256Hex("DYTEST approved flags"),
			notBefore: null,
			deliverBy: time.wall + 120_000,
			outboxId: newId(time.wall),
			instanceId: newId(time.wall),
			method: "POST",
			url: "https://slack.com/api/chat.postMessage",
			contentType: "application/json",
			headers,
			body,
			approvedHeadersSha256: headersSha256(headers),
			approvedBodySha256: sha256Hex(body),
		};
	// Internal DML setup proves persistence semantics, not approval, account or native IO authority.
	const ticket = current.store.write((tx) => current.storage.insertInTransaction(tx, input)),
		{ dispatch } = current.ledger.beginDispatch(
			current.ledger.redeem(
				{
					ticket,
					instanceId: input.instanceId,
					method: input.method,
					url: input.url,
					contentType: input.contentType,
					headers,
					body,
				},
				options.within,
			),
		);
	const row = () =>
		current.storage.read((tx) =>
			current.storage.find(tx, "outbox_id", input.outboxId),
		) as StoredAttempt;
	return {
		...current,
		audit,
		input,
		time,
		dispatch,
		row,
		prepare: () => current.ledger.prepareDispatchWrite(dispatch),
		durable: () =>
			current.store.read((tx) => ({
				attempts: tx.all("SELECT * FROM native_send_attempts"),
				receipts: tx.all("SELECT * FROM native_slack_send_receipts"),
				audit: tx.get("SELECT * FROM audit_meta"),
			})),
		reopen: () => {
			current.store.close();
			return session(open(false));
		},
	};
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const answer = (body: unknown, status = 200, headers: HeaderList = []): NativeSlackSendAnswer => ({
	status,
	headers,
	body: Buffer.from(JSON.stringify(body)),
});
const posted = answer({ ok: true, channel: channelId, ts });
async function completed(): Promise<Fixture> {
	const f = await fixture();
	f.prepare();
	expect(f.ledger.completeSlackSend(f.dispatch, posted).attempt.state).toBe("SENT");
	return f;
}
function replaceReceipt(f: Fixture, bytes: Uint8Array | undefined, table = "slack"): void {
	const id = f.row().id;
	f.store.write((tx) => {
		tx.run("DELETE FROM native_slack_send_receipts WHERE attempt_id=?", [id]);
		if (bytes)
			tx.run(`INSERT INTO native_${table}_send_receipts(attempt_id,receipt) VALUES(?,?)`, [
				id,
				bytes,
			]);
	});
}
function expectUnreadable(f: Fixture): void {
	expect(() => f.ledger.getAttempt(f.input.outboxId)).toThrow(unavailable);
	expect(() => f.ledger.getSlackSend(f.input.outboxId)).toThrow(unavailable);
	expect(() => f.ledger.getGmailSend(f.input.outboxId)).toThrow(unavailable);
}

describe("atomic native Slack receipt persistence", () => {
	it("stores only the channel and timestamp with SENT and reads them after a restart", async () => {
		const f = await fixture(),
			prior = f.row();
		f.prepare();
		const result = f.ledger.completeSlackSend(f.dispatch, posted),
			actual = f.row(),
			stored = f.store.read((tx) =>
				tx.all<{ receipt: Uint8Array }>("SELECT * FROM native_slack_send_receipts"),
			);
		expect(result.result).toEqual({ state: "SENT", ...receipt });
		expect(stored).toEqual([{ attempt_id: prior.id, receipt: Buffer.from(canonicalize(receipt)) }]);
		expect(actual).toEqual({
			...prior,
			state: "SENT",
			audit_seq: prior.audit_seq + 1,
			mac: actual.mac,
		});
		const { ledger, store } = f.reopen(),
			saved = ledger.getSlackSend(f.input.outboxId);
		expect(saved).toStrictEqual({ attempt: result.attempt, receipt });
		for (const value of [saved, saved?.attempt, saved?.receipt])
			expect(Object.isFrozen(value)).toBe(true);
		expect(ledger.getGmailSend(f.input.outboxId)).toStrictEqual({ attempt: result.attempt });
		expect(ledger.getSlackSend(newId())).toBeUndefined();
		expect(() => ledger.getSlackSend("DYTEST-not-an-id")).toThrow(unavailable);
		store.read((tx) => f.audit.verify(tx));
	});

	it.each([true, false])(
		"keeps SENT and its receipt whether or not the step that joins them succeeds: %s",
		async (succeeds) => {
			const f = await fixture({
				within: (tx) => {
					expect(tx.get("SELECT attempt_id FROM native_slack_send_receipts")).toBeDefined();
					tx.run("INSERT INTO receipt_parent(id) VALUES(1)");
					if (!succeeds) throw new Error("DYTEST-step");
				},
			});
			f.prepare();
			const { attempt, result } = f.ledger.completeSlackSend(f.dispatch, posted);
			expect(result).toEqual({ state: "SENT", ...receipt });
			expect(f.ledger.getSlackSend(f.input.outboxId)).toStrictEqual({ attempt, receipt });
			expect(f.store.read((db) => db.all("SELECT id FROM receipt_parent"))).toEqual(
				succeeds ? [{ id: 1 }] : [],
			);
			f.store.read((db) => f.audit.verify(db));
		},
	);

	it.each([
		["FAILED", answer({ ok: false, error: "not_in_channel" })],
		["UNKNOWN", answer({ ok: true, channel: "C0CHAN002", ts })],
	] as const)("lets the step join the write that ends the attempt %s", async (state, given) => {
		const seen: unknown[] = [],
			f = await fixture({
				within: (tx) => void seen.push(tx.get("SELECT state FROM native_send_attempts")),
			});
		f.prepare();
		expect(f.ledger.completeSlackSend(f.dispatch, given).attempt.state).toBe(state);
		expect(seen).toEqual([{ state }]);
	});

	it("reports the attempt state while no receipt is stored, also after recovery", async () => {
		const f = await fixture();
		expect(f.ledger.getSlackSend(f.input.outboxId)).toStrictEqual({
			attempt: f.ledger.getAttempt(f.input.outboxId),
		});
		const { ledger } = f.reopen(),
			recovered = ledger.getSlackSend(f.input.outboxId);
		expect(recovered?.attempt.state).toBe("UNKNOWN");
		expect(recovered?.receipt).toBeUndefined();
	});

	it("needs the prepared Slack dispatch of its own ledger, and only once", async () => {
		const f = await fixture(),
			other = await fixture();
		expect(() => f.ledger.completeSlackSend(f.dispatch, posted)).toThrow(unavailable);
		expect(f.row().state).toBe("SENDING");
		other.prepare();
		expect(() => f.ledger.completeSlackSend(other.dispatch, posted)).toThrow(unavailable);
		expect(() => f.ledger.completeSlackSend({} as SendDispatch, posted)).toThrow(unavailable);
		expect(other.ledger.completeSlackSend(other.dispatch, posted).attempt.state).toBe("SENT");
		expect(() => other.ledger.completeSlackSend(other.dispatch, posted)).toThrow(unavailable);
		expect(() => other.ledger.recordOutcome(other.dispatch, "UNKNOWN")).toThrow(unavailable);
	});

	it.each([
		["a posted message", posted],
		["a refusal", answer({ ok: false, error: "not_in_channel" })],
		["a server error", answer({}, 500)],
	])("never ends a Gmail attempt from %s in Slack's form", async (_, given) => {
		const f = await fixture({ kind: "gmail-oauth" });
		f.prepare();
		const before = f.durable();
		expect(() => f.ledger.completeSlackSend(f.dispatch, given)).toThrow(unavailable);
		expect(f.durable()).toEqual(before);
	});

	it("doesn't show a Gmail receipt as Slack's", async () => {
		const f = await fixture({ kind: "gmail-oauth" });
		f.prepare();
		const completed = f.ledger.completeGmailSend(f.dispatch, gmailReceipt);
		expect(f.ledger.getGmailSend(f.input.outboxId)).toStrictEqual(completed);
		expect(f.ledger.getSlackSend(f.input.outboxId)).toStrictEqual({ attempt: completed.attempt });
	});

	it.each([
		["a request without a channel", { text: "DYTEST approved" }],
		["a request with a channel name", { channel: "#general", text: "DYTEST approved" }],
		["a request that isn't JSON", "DYTEST approved"],
	])("proves nothing about %s", async (_, approved) => {
		for (const given of [
			posted,
			answer({ ok: true, channel: "#general", ts }),
			answer({ ok: false, error: "channel_not_found" }),
		]) {
			const f = await fixture({ approved });
			f.prepare();
			expect(f.ledger.completeSlackSend(f.dispatch, given)).toMatchObject({
				attempt: { state: "UNKNOWN" },
				result: { state: "UNKNOWN", reason: "ambiguous" },
			});
		}
	});

	it("measures a rate limit from the stored window and leaves the next step to the caller", async () => {
		for (const [seconds, result] of [
			[60, { state: "RETRY_WAIT", notBefore: 1_800_000_120_000, reason: "rate_limited" }],
			[61, { state: "NEEDS_REAPPROVAL", reason: "missed" }],
		] as const) {
			const f = await fixture();
			f.prepare();
			f.time.wall += 60_000;
			const completion = f.ledger.completeSlackSend(
				f.dispatch,
				answer({}, 429, [["retry-after", String(seconds)]]),
			);
			expect(completion).toMatchObject({ attempt: { state: "FAILED" }, result });
			expect(() => f.store.write((tx) => f.storage.insertInTransaction(tx, f.input))).toThrow(
				unavailable,
			);
			expect(f.reopen().ledger.getSlackSend(f.input.outboxId)).toStrictEqual({
				attempt: completion.attempt,
			});
		}
	});

	it.each([
		["an extra field", { ...receipt, text: "DYTEST-private" }],
		["a missing timestamp", { channelId }],
		["a malformed timestamp", { channelId, ts: `${ts}\n` }],
		["a malformed channel", { channelId: "general", ts }],
		["a proxy", new Proxy({ ...receipt }, {})],
		[
			"a getter",
			{
				channelId,
				get ts(): string {
					throw new Error("DYTEST-private getter ran");
				},
			},
		],
	])("refuses a receipt with %s and changes nothing", async (_, input) => {
		expect(() => captureNativeSlackSendReceiptData(input)).toThrow("INVALID_INPUT");
		const f = await fixture(),
			before = f.durable();
		expect(() =>
			f.storage.write((tx) => {
				const row = f.storage.find(tx, "outbox_id", f.input.outboxId) as StoredAttempt;
				f.storage.completeSlackSendInTransaction(tx, row, input as NativeSlackSendReceiptData);
			}),
		).toThrow("INVALID_INPUT");
		expect(f.durable()).toEqual(before);
	});

	it.each([
		[
			"rewritten",
			"UPDATE native_send_attempts SET state=OLD.state,updated_at=OLD.updated_at,audit_seq=OLD.audit_seq,mac=OLD.mac WHERE id=NEW.id;",
		],
		["failed commit", "INSERT INTO receipt_child(id) VALUES(1);"],
		[
			"changed receipt",
			`DELETE FROM native_slack_send_receipts WHERE attempt_id=NEW.id; INSERT INTO native_slack_send_receipts(attempt_id,receipt) VALUES(NEW.id,CAST('{"channelId":"C0OTHER01","ts":"${ts}"}' AS BLOB));`,
		],
		["deleted receipt", "DELETE FROM native_slack_send_receipts WHERE attempt_id=NEW.id;"],
	])("rolls every write back after a %s", async (_, fault) => {
		const f = await fixture({ fault });
		f.prepare();
		const before = f.durable();
		expect(() => f.ledger.completeSlackSend(f.dispatch, posted)).toThrow(unavailable);
		expect(() => f.ledger.recordOutcome(f.dispatch, "UNKNOWN")).toThrow(unavailable);
		expect(f.durable()).toEqual(before);
	});

	it.each([
		[
			"update",
			"UPDATE native_slack_send_receipts SET receipt=X'7b7d' WHERE attempt_id=?",
			"Slack send receipts are immutable",
		],
		[
			"replacement",
			"INSERT OR REPLACE INTO native_slack_send_receipts(attempt_id,receipt) VALUES(?,X'7b7d')",
			"Slack send receipts are immutable",
		],
		[
			"rowid replacement",
			"INSERT OR REPLACE INTO native_slack_send_receipts(rowid,attempt_id,receipt) VALUES(1,?,X'7b7d')",
			"has no column named rowid",
		],
	])("refuses a direct %s of a stored receipt", async (_, statement, refusal) => {
		const f = await completed(),
			{ id } = f.row(),
			before = f.durable();
		expect(() => f.store.write((tx) => tx.run(statement, [id]))).toThrow(refusal);
		expect(f.durable()).toEqual(before);
	});

	it("bounds a receipt and ties it to an attempt", async () => {
		const f = await fixture(),
			id = f.row().id;
		for (const [attempt, bytes, refusal] of [
			[id, Buffer.alloc(0), "CHECK constraint failed"],
			[id, Buffer.alloc(MAX_SLACK_RECEIPT_BLOB_BYTES + 1), "CHECK constraint failed"],
			[newId(), Buffer.from("{}"), "FOREIGN KEY constraint failed"],
		] as const)
			expect(() =>
				f.store.write((tx) =>
					tx.run("INSERT INTO native_slack_send_receipts(attempt_id,receipt) VALUES(?,?)", [
						attempt,
						bytes,
					]),
				),
			).toThrow(refusal);
		const longest = captureNativeSlackSendReceiptData({
			channelId: `C${"A".repeat(31)}`,
			ts: `${"9".repeat(12)}.${"9".repeat(9)}`,
		});
		expect(Buffer.byteLength(canonicalize(longest))).toBeLessThanOrEqual(
			MAX_SLACK_RECEIPT_BLOB_BYTES,
		);
	});

	it.each([
		["changed", Buffer.from(canonicalize({ channelId, ts: "1760000001.000101" })), "slack"],
		["deleted", undefined, "slack"],
		["filed as a Gmail receipt", Buffer.from(canonicalize(receipt)), "gmail"],
	])("refuses the attempt once its receipt is %s", async (_, bytes, table) => {
		const f = await completed();
		replaceReceipt(f, bytes, table);
		expectUnreadable(f);
	});

	it.each([
		["slack-token", "gmail"],
		["gmail-oauth", "slack"],
	] as const)("refuses a %s attempt with a second receipt filed under %s", async (kind, other) => {
		const f = await fixture({ kind });
		f.prepare();
		if (kind === "slack-token") f.ledger.completeSlackSend(f.dispatch, posted);
		else f.ledger.completeGmailSend(f.dispatch, gmailReceipt);
		const { id, state } = f.row();
		expect(state).toBe("SENT");
		f.store.write((tx) =>
			tx.run(`INSERT INTO native_${other}_send_receipts(attempt_id,receipt) VALUES(?,?)`, [
				id,
				Buffer.from("{}"),
			]),
		);
		expectUnreadable(f);
	});

	it("never stores a Slack receipt for a Gmail attempt", async () => {
		const f = await fixture({ kind: "gmail-oauth" }),
			row = f.row(),
			before = f.durable();
		expect(() =>
			f.storage.write((tx) => f.storage.completeSlackSendInTransaction(tx, row, receipt)),
		).toThrow(unavailable);
		expect(f.durable()).toEqual(before);
	});

	it("never lets a receipt be added to an attempt that failed", async () => {
		const f = await fixture();
		f.prepare();
		f.ledger.completeSlackSend(f.dispatch, answer({ ok: false, error: "not_in_channel" }));
		const ended = f.row(),
			before = f.durable();
		expect(ended.state).toBe("FAILED");
		expect(() =>
			f.storage.write((tx) => f.storage.completeSlackSendInTransaction(tx, ended, receipt)),
		).toThrow(unavailable);
		expect(f.durable()).toEqual(before);
	});

	it.each([
		["FAILED", answer({ ok: false, error: "not_in_channel" })],
		["UNKNOWN", answer({}, 500)],
	] as const)(
		"refuses an attempt that ended %s once a receipt is put beside it",
		async (state, given) => {
			const f = await fixture();
			f.prepare();
			expect(f.ledger.completeSlackSend(f.dispatch, given).attempt.state).toBe(state);
			replaceReceipt(f, Buffer.from(canonicalize(receipt)));
			expectUnreadable(f);
		},
	);

	it("takes a later receipt for an attempt that ended UNKNOWN, also after a restart", async () => {
		const f = await fixture();
		f.prepare();
		f.ledger.completeSlackSend(f.dispatch, answer({}, 500));
		const ended = f.row(),
			{ ledger, storage, store } = f.reopen();
		expect(ledger.getSlackSend(f.input.outboxId)?.attempt.state).toBe("UNKNOWN");
		storage.write((tx) => storage.completeSlackSendInTransaction(tx, ended, receipt));
		const proven = ledger.getSlackSend(f.input.outboxId);
		expect(proven).toMatchObject({ attempt: { state: "SENT" }, receipt });
		expect(() =>
			storage.write((tx) => storage.completeSlackSendInTransaction(tx, ended, receipt)),
		).toThrow(unavailable);
		expect(ledger.getSlackSend(f.input.outboxId)).toStrictEqual(proven);
		store.read((tx) => f.audit.verify(tx));
	});

	it.each([
		["a request without a channel", { text: "DYTEST approved" }],
		["a request that isn't JSON", "DYTEST approved"],
		["another channel's request", { channel: "C0CHAN002", text: "DYTEST approved" }],
	])("takes no later receipt for %s", async (_, approved) => {
		const f = await fixture({ approved });
		f.prepare();
		f.ledger.completeSlackSend(f.dispatch, answer({}, 500));
		const ended = f.row(),
			before = f.durable();
		expect(() =>
			f.storage.write((tx) => f.storage.completeSlackSendInTransaction(tx, ended, receipt)),
		).toThrow(/^(Send ticket unavailable|INVALID_INPUT)$/);
		expect(f.durable()).toEqual(before);
	});
});
