import { contentHash } from "@draftyak/protocol/snapshot";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareGmailSend } from "../../src/channels/gmail/send-evidence.ts";
import type { GmailSentReference } from "../../src/channels/gmail/sent-evidence.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { SendAttemptState } from "../../src/outbox/ticket-storage.ts";
import { type GmailFixture, gmailFixture } from "./send-fixture.ts";

let f: GmailFixture;
beforeEach(async () => {
	f = await gmailFixture();
});
afterEach(() => f.close());

const refused = { code: "GMAIL_SEND_UNAVAILABLE" };
const reference = (change: Partial<GmailSentReference> = {}): GmailSentReference => ({
	providerId: "sent_1",
	threadId: "thread_1",
	labelIds: ["SENT"],
	messageId: "<replaced@mail.example>",
	internalDate: f.time.wall,
	...change,
});
/** Moves a stored attempt through its real states without a request. */
function drive(attemptId: string, ...states: SendAttemptState[]): void {
	for (const state of states)
		f.storage.write((tx) => {
			const row = f.storage.find(tx, "id", attemptId);
			if (!row) throw new Error("DYTEST attempt required");
			f.storage.transition(tx, row, state);
		});
}
async function unknown(): Promise<string> {
	const { attemptId } = await f.issue();
	drive(attemptId, "REDEEMED", "SENDING", "UNKNOWN");
	return attemptId;
}
const opened = (attemptId: string) => {
	const found = f.sends.openUncertain(attemptId);
	if (!found) throw new Error("DYTEST uncertain attempt required");
	return found.handle;
};
/** Changes one stored value without the key that signs the row. */
const alter = (attemptId: string, path: string, value: string | number): void =>
	f.store.write((tx) => {
		tx.run("UPDATE main.native_gmail_sends SET payload=json_set(payload,?,?) WHERE attempt_id=?", [
			path,
			value,
			attemptId,
		]);
	});
const count = (table: string): unknown =>
	f.store.read((db) => db.get<{ n: number }>(`SELECT count(*) AS n FROM main.${table}`)?.n);

describe("evidence stored with the claim", () => {
	it("keeps the Date, Message-ID and boundaries of the exact stored request", async () => {
		const { attemptId, outboxId } = await f.issue({ cc: ["copy@example.test"] }),
			send = f.sends.read(attemptId),
			row = f.store.read((db) => f.storage.find(db, "id", attemptId));
		if (!send || !row) throw new Error("DYTEST send required");
		const body = Buffer.from(row.body).toString("latin1"),
			{ evidence } = send;
		expect(send).toMatchObject({ outboxId, state: "ISSUED", candidate: null, sent: null });
		expect(evidence.dateMs).toBe(f.time.wall);
		expect(body).toContain(`Message-ID: ${evidence.messageId}\r\n`);
		expect(body).toContain(
			`Date: ${new Date(evidence.dateMs).toUTCString().replace("GMT", "+0000")}\r\n`,
		);
		expect(body.startsWith(`--${evidence.uploadBoundary}\r\n`)).toBe(true);
		expect(evidence.mimeBoundary).toMatch(/^[0-9a-f]{48}$/);
		expect(f.storage.payload(row).ticket.contentType).toBe(
			`multipart/related; boundary="${evidence.uploadBoundary}"`,
		);
	});

	it("stores digests instead of addresses, subject and text", async () => {
		await f.issue({ to: ["secret-person@example.test"], subject: "Hidden topic", text: "Hush" });
		const stored = f.store.read((db) =>
			db.get<{ payload: string }>("SELECT payload FROM main.native_gmail_sends"),
		)?.payload;
		expect(stored).toBeDefined();
		for (const text of ["secret-person", "Hidden topic", "Hush"])
			expect(stored).not.toContain(text);
	});

	it("never repeats a random identifier and gives each prepared request to one claim", async () => {
		const input = { snapshot: f.snapshot(), attachments: [], nowMs: f.time.wall };
		const [first, second] = [await f.issue(), await f.issue()].map(
			({ attemptId }) => f.sends.read(attemptId)?.evidence,
		);
		expect(first?.messageId).not.toBe(second?.messageId);
		expect(first?.uploadBoundary).not.toBe(second?.uploadBoundary);
		const prepared = await prepareGmailSend(input),
			claim = {
				outboxId: input.snapshot.outbox,
				accountId: f.accountId,
				instanceId: newId(),
				credentialReference: f.reference,
				credentialGeneration: 1,
				epoch: 4,
				contentHash: "0".repeat(64),
				flagsHash: "f".repeat(64),
				notBefore: null,
				deliverBy: f.time.wall + 1_000,
			};
		for (let use = 0; use < 2; use++)
			expect(() => f.store.write((tx) => f.sends.issueInTransaction(tx, claim, prepared))).toThrow(
				expect.objectContaining(refused),
			);
	});

	it.each([
		["another account", { accountId: "01JGA00000000000000000000A" }],
		["another item", { outboxId: "01JGA00000000000000000000B" }],
		["altered content", { contentHash: "0".repeat(64) }],
		["another epoch", { epoch: 4 }],
		["a replaced credential", { credentialGeneration: 2 }],
		["a closed window", { deliverBy: 1_800_000_000_000 }],
	])("refuses a claim for %s and stores neither ticket nor evidence", async (_name, change) => {
		await expect(f.issue({}, change)).rejects.toMatchObject(refused);
		expect(count("native_send_attempts")).toBe(0);
		expect(count("native_gmail_sends")).toBe(0);
	});

	it("stores neither ticket nor evidence when the rest of the claim fails", async () => {
		const snapshot = f.snapshot(),
			prepared = await prepareGmailSend({ snapshot, attachments: [], nowMs: f.time.wall });
		expect(() =>
			f.store.write((tx) => {
				f.sends.issueInTransaction(
					tx,
					{
						outboxId: snapshot.outbox,
						accountId: f.accountId,
						instanceId: newId(),
						credentialReference: f.reference,
						credentialGeneration: 1,
						epoch: snapshot.epoch,
						contentHash: contentHash(snapshot),
						flagsHash: "f".repeat(64),
						notBefore: null,
						deliverBy: f.time.wall + 600_000,
					},
					prepared,
				);
				throw new Error("DYTEST claim failed");
			}),
		).toThrow("DYTEST claim failed");
		expect(count("native_send_attempts")).toBe(0);
		expect(count("native_gmail_sends")).toBe(0);
	});

	it("refuses a snapshot that is not a current email", async () => {
		await expect(
			prepareGmailSend({
				snapshot: { ...f.snapshot(), v: 2 } as never,
				attachments: [],
				nowMs: f.time.wall,
			}),
		).rejects.toMatchObject(refused);
	});
});

describe("settling an uncertain send", () => {
	it("records what Gmail holds together with the attempt's end", async () => {
		const attemptId = await unknown();
		f.sends.noteCandidate(attemptId, "sent_1");
		const sent = f.sends.settleSent(opened(attemptId), reference(), "read_back");
		expect(sent).toMatchObject({ state: "SENT", candidate: "sent_1", sent: reference() });
		expect(f.sends.read(attemptId)).toEqual(sent);
		expect(f.sends.verified(f.accountId, "sent_1")).toEqual(sent);
		expect(f.sends.verified(newId(), "sent_1")).toBeUndefined();
		expect(sent.evidence.messageId).not.toBe(sent.sent?.messageId);
	});

	it("lets one reading settle one attempt once", async () => {
		const attemptId = await unknown(),
			[first, late] = [opened(attemptId), opened(attemptId)];
		f.sends.settleSent(first, reference(), "reconcile");
		expect(() =>
			f.sends.settleSent(late, reference({ providerId: "sent_2" }), "reconcile"),
		).toThrow(expect.objectContaining(refused));
		expect(() => f.sends.settleUnproven(first)).toThrow(expect.objectContaining(refused));
		expect(f.sends.openUncertain(attemptId)).toBeUndefined();
		expect(f.sends.read(attemptId)?.sent?.providerId).toBe("sent_1");
	});

	it("refuses a reading that something changed since", async () => {
		const attemptId = await unknown(),
			old = opened(attemptId);
		f.sends.noteCandidate(attemptId, "sent_9");
		expect(() => f.sends.settleSent(old, reference(), "reconcile")).toThrow(
			expect.objectContaining(refused),
		);
		expect(f.sends.read(attemptId)?.state).toBe("UNKNOWN");
	});

	it("refuses a reading that is too old to trust", async () => {
		const attemptId = await unknown(),
			handle = opened(attemptId);
		f.time.advance(10 * 60_000);
		expect(() => f.sends.settleSent(handle, reference(), "reconcile")).toThrow(
			expect.objectContaining(refused),
		);
		expect(f.sends.read(attemptId)?.state).toBe("UNKNOWN");
	});

	it("never lets one message prove two sends", async () => {
		const [one, two] = [await unknown(), await unknown()];
		f.sends.settleSent(opened(one), reference(), "reconcile");
		expect(() => f.sends.settleSent(opened(two), reference(), "reconcile")).toThrow(
			expect.objectContaining(refused),
		);
		expect(f.sends.read(two)?.state).toBe("UNKNOWN");
	});

	it("undoes the whole settlement when the caller's part of it fails", async () => {
		const attemptId = await unknown();
		expect(() =>
			f.sends.settleSent(opened(attemptId), reference(), "reconcile", () => {
				throw new Error("DYTEST item update failed");
			}),
		).toThrow(expect.objectContaining(refused));
		expect(f.sends.read(attemptId)).toMatchObject({ state: "UNKNOWN", sent: null });
		expect(f.sends.verified(f.accountId, "sent_1")).toBeUndefined();
	});

	it("settles nothing but an uncertain attempt", async () => {
		const { attemptId } = await f.issue(),
			settle = (state: "SENT" | "NEEDS_REAPPROVAL") => () =>
				f.storage.write((tx) => {
					const row = f.storage.find(tx, "id", attemptId);
					if (row) f.storage.settleUncertain(tx, row, state);
				});
		for (const state of ["REDEEMED", "SENDING", "FAILED"] as const) {
			expect(settle("SENT")).toThrow();
			expect(settle("NEEDS_REAPPROVAL")).toThrow();
			drive(attemptId, state);
		}
		expect(settle("SENT")).toThrow();
		expect(f.sends.read(attemptId)?.state).toBe("FAILED");
	});

	it("asks for approval again when nothing proves the send", async () => {
		const attemptId = await unknown();
		expect(f.sends.settleUnproven(opened(attemptId))).toMatchObject({
			state: "NEEDS_REAPPROVAL",
			sent: null,
		});
		expect(f.sends.uncertain(10)).toEqual([]);
	});

	it("refuses malformed references", async () => {
		const attemptId = await unknown();
		for (const change of [
			{ providerId: "" },
			{ providerId: "two words" },
			{ threadId: "x".repeat(257) },
			{ messageId: "<a@b>\r\nBcc: x@example.test" },
			{ internalDate: -1 },
			{ labelIds: Array.from({ length: 129 }, (_, index) => `L${index}`) },
		])
			expect(() => f.sends.settleSent(opened(attemptId), reference(change), "reconcile")).toThrow(
				expect.objectContaining(refused),
			);
		expect(f.sends.read(attemptId)?.state).toBe("UNKNOWN");
	});

	it("keeps the first id Gmail answered with", async () => {
		const attemptId = await unknown();
		f.sends.noteCandidate(attemptId, "sent_1");
		expect(() => f.sends.noteCandidate(attemptId, "sent_2")).toThrow(
			expect.objectContaining(refused),
		);
		expect(f.sends.read(attemptId)?.candidate).toBe("sent_1");
		const issued = await f.issue();
		expect(() => f.sends.noteCandidate(issued.attemptId, "sent_3")).toThrow(
			expect.objectContaining(refused),
		);
	});

	it("refuses changed rows", async () => {
		const attemptId = await unknown();
		f.store.write((tx) =>
			tx.run("UPDATE main.native_gmail_sends SET account_id=? WHERE attempt_id=?", [
				newId(),
				attemptId,
			]),
		);
		expect(() => f.sends.read(attemptId)).toThrow(expect.objectContaining(refused));
		expect(() => f.sends.openUncertain(attemptId)).toThrow(expect.objectContaining(refused));
	});

	it.each([
		["the id Gmail answered with", "$.candidate", "sent_2"],
		["the Message-ID", "$.evidence.messageId", "<other@mail.example>"],
		["the date", "$.evidence.dateMs", 1],
		["the thread", "$.evidence.threadId", "thread_2"],
		["the recipients", "$.evidence.toSha256", "0".repeat(64)],
		["the copy recipients", "$.evidence.ccSha256", "0".repeat(64)],
		["the subject", "$.evidence.subjectSha256", "0".repeat(64)],
		["the text", "$.evidence.textSha256", "0".repeat(64)],
	])("refuses an uncertain send with %s changed", async (_name, path, value) => {
		const attemptId = await unknown();
		f.sends.noteCandidate(attemptId, "sent_1");
		alter(attemptId, path, value);
		for (const use of [
			() => f.sends.read(attemptId),
			() => f.sends.openUncertain(attemptId),
			() => f.sends.uncertain(10),
		])
			expect(use).toThrow(expect.objectContaining(refused));
	});

	it.each([
		["the thread", "$.sent.threadId", "thread_2"],
		["the Message-ID", "$.sent.messageId", "<other@mail.example>"],
		["the date", "$.sent.internalDate", 1],
	])("refuses a proven send with %s changed", async (_name, path, value) => {
		const attemptId = await unknown();
		f.sends.settleSent(opened(attemptId), reference(), "reconcile");
		alter(attemptId, path, value);
		expect(() => f.sends.read(attemptId)).toThrow(expect.objectContaining(refused));
		expect(() => f.sends.verified(f.accountId, "sent_1")).toThrow(expect.objectContaining(refused));
	});

	it("knows which send Gmail answered with an id", async () => {
		const [one, two] = [await unknown(), await unknown()].map((id) => f.sends.read(id));
		if (!one || !two) throw new Error("DYTEST sends required");
		expect(f.sends.answersAnother(one, "sent_1")).toBe(false);
		f.sends.noteCandidate(two.attemptId, "sent_1");
		expect(f.sends.answersAnother(one, "sent_1")).toBe(true);
		expect(f.sends.answersAnother(one, "sent_2")).toBe(false);
		expect(f.sends.answersAnother(two, "sent_1")).toBe(false);
		expect(f.sends.answersAnother({ ...one, accountId: newId() }, "sent_1")).toBe(false);
		f.sends.settleUnproven(opened(two.attemptId));
		expect(f.sends.answersAnother(one, "sent_1")).toBe(true);
		alter(two.attemptId, "$.candidate", "sent_2");
		expect(() => f.sends.answersAnother(one, "sent_2")).toThrow(expect.objectContaining(refused));
	});
});

describe("the hub's record of sends", () => {
	it("lists uncertain sends and stops counting the ones that never left", async () => {
		const uncertain = await unknown(),
			failed = (await f.issue()).attemptId,
			expired = (await f.issue()).attemptId,
			waiting = (await f.issue()).attemptId;
		drive(failed, "REDEEMED", "SENDING", "FAILED");
		drive(expired, "EXPIRED");
		expect(f.sends.claimedSince(f.accountId, 0)).toHaveLength(4);
		expect(f.sends.uncertain(10)).toEqual([{ attemptId: uncertain, accountId: f.accountId }]);
		expect(f.sends.claimedSince(f.accountId, 0)).toHaveLength(2);
		expect(f.sends.claimedSince(f.accountId, f.time.wall)).toEqual([]);
		expect(f.sends.claimedSince(newId(), 0)).toEqual([]);
		expect(f.sends.read(waiting)?.state).toBe("ISSUED");
	});

	it("withdraws only an attempt that never reached Gmail", async () => {
		const issued = (await f.issue()).attemptId,
			sending = (await f.issue()).attemptId,
			uncertain = await unknown();
		drive(sending, "REDEEMED", "SENDING");
		expect(f.sends.withdraw(issued)).toBe(true);
		expect(f.sends.read(issued)?.state).toBe("NEEDS_REAPPROVAL");
		expect(() => f.sends.request(issued)).toThrow(expect.objectContaining(refused));
		expect(f.sends.withdraw(sending)).toBe(false);
		expect(f.sends.withdraw(uncertain)).toBe(false);
		expect(f.sends.read(uncertain)?.state).toBe("UNKNOWN");
	});

	it("remembers the newest activity of each account for pacing after a restart", async () => {
		expect(f.sends.lastActivity(f.accountId)).toBeUndefined();
		const { attemptId } = await f.issue();
		expect(f.sends.lastActivity(f.accountId)).toBeUndefined();
		f.time.advance(1_500);
		drive(attemptId, "REDEEMED", "SENDING");
		expect(f.sends.lastActivity(f.accountId)).toBe(f.time.wall);
		expect(f.sends.lastActivity(newId())).toBeUndefined();
	});

	it("goes away together with its attempt", async () => {
		const { attemptId } = await f.issue();
		f.store.write((tx) => tx.run("DELETE FROM main.native_send_attempts WHERE id=?", [attemptId]));
		expect(count("native_gmail_sends")).toBe(0);
	});

	it("refuses every call once destroyed", async () => {
		const { attemptId } = await f.issue();
		f.sends.destroy();
		expect(() => f.sends.read(attemptId)).toThrow(expect.objectContaining(refused));
	});
});
