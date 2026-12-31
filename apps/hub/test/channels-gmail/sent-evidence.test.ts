import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GmailSendEvidence } from "../../src/channels/gmail/send-evidence.ts";
import type { GmailUnproven } from "../../src/channels/gmail/sent-evidence.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { NativeGmailSendReceiptData } from "../../src/outbox/gmail-receipt.ts";
import { decodeGmailSendReceipt } from "../../src/outbox/gmail-send-data.ts";
import { settleNativeOutboxAttempt } from "../../src/outbox/settle.ts";
import type { SendAttemptState } from "../../src/outbox/ticket-storage.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedItem } from "../outbox/claim-fixture.ts";
import type { ApprovalOptions } from "../outbox/claim-port-fixture.ts";
import type { GmailHub as Gmail } from "./send-fixture.ts";

requireLoopbackNetworkGuard();
const { GmailHub } = await import("./send-fixture.ts");
const { GmailSends } = await import("../../src/channels/gmail/sent-evidence.ts");

let gmail: Gmail;
let sends: InstanceType<typeof GmailSends>;
/** The attempts that were handed on to the owner's own mail, as that write found them. */
let recorded: { readonly id: string; readonly state: string | undefined }[];
beforeEach(async () => {
	recorded = [];
	gmail = await GmailHub.open();
	const { native, target } = gmail.hub.f,
		{ attempts } = gmail.hub.port.options;
	sends = new GmailSends({
		store: native.store,
		attempts,
		outbox: target,
		ownSends: {
			record: (tx, id) => void recorded.push({ id, state: attempts.find(tx, "id", id)?.state }),
		},
		masterKey: native.key,
	});
});
afterEach(async () => {
	sends.destroy();
	await gmail.close();
});

const refused = expect.objectContaining({ code: "GMAIL_SEND_UNAVAILABLE" });
const attemptId = (item: ApprovedItem): string => String(gmail.attempt(item)?.id);
const evidence = (item: ApprovedItem): GmailSendEvidence =>
	JSON.parse(String(gmail.kept(item)?.evidence));
const receipt = (id = "sent_1"): NativeGmailSendReceiptData =>
	decodeGmailSendReceipt(
		id,
		Buffer.from(
			JSON.stringify({
				id,
				threadId: id,
				labelIds: ["SENT"],
				internalDate: String(gmail.hub.clock.wall),
				payload: {
					headers: [
						{ name: "Message-ID", value: "<other@mail.example>" },
						{ name: "To", value: "dytest-recipient@example.invalid" },
						{ name: "Subject", value: "DYTEST subject" },
					],
				},
			}),
		),
	);
/** Ends the attempt that was left on the way, with its item, as the ledger and the executor do. */
function finish(item: ApprovedItem, state: SendAttemptState): void {
	const { attempts } = gmail.hub.port.options,
		id = attemptId(item);
	attempts.write((tx) => {
		const row = attempts.find(tx, "id", id);
		if (!row) throw new Error("DYTEST attempt required");
		attempts.transition(tx, row, state);
		settleNativeOutboxAttempt(gmail.hub.f.target, tx, id);
	});
}
/** Nobody knows whether this approved message went out. */
async function uncertain(options?: ApprovalOptions): Promise<ApprovedItem> {
	const item = await gmail.approve("now", options);
	await gmail.leave(item, "SENDING");
	finish(item, "UNKNOWN");
	return item;
}
const sameAccount = ({ binding: { accountId } }: ApprovedItem): ApprovalOptions => ({ accountId });
const found = (item: ApprovedItem) => {
	const send = sends.read(attemptId(item));
	if (!send) throw new Error("DYTEST uncertain send required");
	return send;
};

describe("what the hub keeps of a claimed message", () => {
	it("is the Date, the Message-ID and the boundaries of the stored request", async () => {
		const item = await gmail.approve("now", { mail: { cc: ["copy@example.invalid"] } });
		await gmail.leave(item, "ISSUED");
		const { dateMs, messageId, uploadBoundary, mimeBoundary } = evidence(item),
			{ body = new Uint8Array(), contentType } = gmail.attempt(item) ?? {},
			text = Buffer.from(body).toString("latin1");
		expect(text).toContain(`Message-ID: ${messageId}\r\n`);
		expect(text).toContain(`Date: ${new Date(dateMs).toUTCString().replace("GMT", "+0000")}\r\n`);
		expect(text.startsWith(`--${uploadBoundary}\r\n`)).toBe(true);
		expect(contentType).toBe(`multipart/related; boundary="${uploadBoundary}"`);
		expect(mimeBoundary).not.toBe(uploadBoundary);
		expect(gmail.kept(item)).toMatchObject({ namedId: null, ended: null });
	});

	it("holds no address, subject or text", async () => {
		const item = await gmail.approve("now", {
			mail: {
				to: ["secret-person@example.invalid"],
				cc: ["quiet-person@example.invalid"],
				subject: "Hidden topic",
				body: "Hush",
			},
		});
		await gmail.leave(item, "ISSUED");
		const row = JSON.stringify(
			gmail.hub.f.native.store.read((db) => db.all("SELECT * FROM main.native_gmail_sends")),
		);
		expect(row).toContain(evidence(item).toSha256);
		for (const text of ["person", "Hidden", "Hush"]) expect(row).not.toContain(text);
	});

	it("isn't stored without the ticket, nor the ticket without it", async () => {
		const item = await gmail.approve();
		gmail.hub.alter(
			"CREATE TRIGGER dytest_full BEFORE INSERT ON native_gmail_sends BEGIN SELECT RAISE(ABORT,'DYTEST'); END",
		);
		await expect(gmail.leave(item, "ISSUED")).rejects.toThrow();
		expect(gmail.attempt(item)).toBeUndefined();
		expect(gmail.kept(item)).toBeUndefined();
	});

	it("goes with its attempt", async () => {
		const item = await uncertain();
		gmail.hub.alter(
			`PRAGMA foreign_keys=ON; DELETE FROM native_send_attempts WHERE id='${attemptId(item)}'`,
		);
		expect(gmail.kept(item)).toBeUndefined();
	});

	it.each([
		["account_id", "'01JGA00000000000000000000A'"],
		["claimed_at", "claimed_at+1"],
		["named_id", "'sent_9'"],
		["ended", "'not_found'"],
		["evidence", "replace(evidence,'null','\"t9\"')"],
		["mac", "replace(mac,substr(mac,1,1),'z')"],
	])("is refused once %s was changed from outside", async (column, value) => {
		const item = await uncertain(),
			id = attemptId(item);
		expect(sends.read(id)).toBeDefined();
		gmail.hub.alter(`UPDATE native_gmail_sends SET ${column}=${value}`);
		expect(() => sends.read(id)).toThrow(refused);
		expect(() => sends.name(id, "sent_1")).toThrow(refused);
		expect(() => sends.end(id, "not_found")).toThrow();
		expect(gmail.hub.state(item)).toEqual({ state: "UNKNOWN", reason: null });
	});

	it("is no answer for another send either once it was changed from outside", async () => {
		const first = await uncertain(),
			named = await uncertain(sameAccount(first));
		await uncertain(sameAccount(first));
		sends.name(attemptId(named), "sent_1");
		gmail.hub.alter(
			`UPDATE native_gmail_sends SET claimed_at=claimed_at+1 WHERE attempt_id<>'${attemptId(first)}'`,
		);
		expect(() => sends.isTaken(found(first), "sent_1")).toThrow(refused);
		expect(() => sends.hasTwin(found(first))).toThrow(refused);
	});

	it("can't be read any more once its key is gone", async () => {
		const id = attemptId(await uncertain());
		sends.destroy();
		expect(() => sends.read(id)).toThrow(refused);
		expect(() => sends.name(id, "sent_1")).toThrow(refused);
	});
});

describe("the id in Gmail's answer", () => {
	it("is kept once and never replaced", async () => {
		const item = await uncertain(),
			id = attemptId(item);
		sends.name(id, "sent_1");
		expect(found(item).namedId).toBe("sent_1");
		for (const other of ["sent_1", "sent_2"]) expect(() => sends.name(id, other)).toThrow(refused);
		expect(found(item).namedId).toBe("sent_1");
	});

	it("belongs to one send of its account", async () => {
		const first = await uncertain(),
			second = await uncertain(sameAccount(first)),
			elsewhere = await uncertain();
		sends.name(attemptId(first), "sent_1");
		expect(sends.isTaken(found(second), "sent_1")).toBe(true);
		expect(sends.isTaken(found(second), "sent_2")).toBe(false);
		expect(sends.isTaken(found(first), "sent_1")).toBe(false);
		expect(sends.isTaken(found(elsewhere), "sent_1")).toBe(false);
		expect(() => sends.name(attemptId(second), "sent_1")).toThrow();
		expect(() => sends.end(attemptId(second), receipt("sent_1"))).toThrow();
		expect(gmail.hub.state(second).state).toBe("UNKNOWN");
		sends.end(attemptId(elsewhere), receipt("sent_1"));
		expect(gmail.hub.state(elsewhere).state).toBe("SENT");
	});
});

describe("a send whose equal copy could be that of another one", () => {
	it("is one of the same account that says the same, while nobody has named its message", async () => {
		const first = await uncertain(),
			own = sameAccount(first),
			twin = await uncertain(own),
			other = await uncertain({ ...own, mail: { subject: "DYTEST other" } }),
			elsewhere = await uncertain(),
			hasTwin = (item: ApprovedItem): boolean => sends.hasTwin(found(item));
		expect([first, twin, other, elsewhere].map(hasTwin)).toEqual([true, true, false, false]);
		// One that ended without a proof can still have a copy.
		sends.end(attemptId(twin), "copies");
		expect(hasTwin(first)).toBe(true);
		gmail.hub.clock.advance(3_600_000);
		const later = await uncertain(own);
		expect(hasTwin(later)).toBe(false);
		const next = await uncertain(own);
		expect(hasTwin(later)).toBe(true);
		sends.name(attemptId(next), "sent_1");
		expect(hasTwin(later)).toBe(false);
	});

	it.each(["FAILED", "EXPIRED"] as const)("isn't one that never arrived: %s", async (state) => {
		const first = await uncertain(),
			other = await gmail.approve("now", sameAccount(first));
		await gmail.leave(other, "SENDING");
		expect(sends.hasTwin(found(first))).toBe(true);
		finish(other, state);
		expect(sends.hasTwin(found(first))).toBe(false);
	});
});

describe("the end of an uncertain send", () => {
	it("is one write for the attempt, the item and the draft", async () => {
		const item = await uncertain();
		expect(sends.open()).toEqual([
			{ attemptId: attemptId(item), accountId: item.binding.accountId },
		]);
		sends.end(attemptId(item), receipt());
		expect(gmail.attempt(item)).toMatchObject({ state: "SENT", receipt: receipt() });
		expect(gmail.hub.state(item)).toEqual({ state: "SENT", reason: null });
		expect(gmail.draft(item)).toEqual({ state: "sent", locked: false });
		expect(gmail.kept(item)).toMatchObject({ namedId: "sent_1", ended: "proven" });
		expect(recorded).toEqual([{ id: attemptId(item), state: "SENT" }]);
		expect(sends.open()).toEqual([]);
		expect(sends.read(attemptId(item))).toBeUndefined();
	});

	it.each<GmailUnproven>(["not_found", "copies", "partial", "unreadable"])(
		"asks the owner again when it is %s",
		async (ended) => {
			const item = await uncertain();
			sends.end(attemptId(item), ended);
			expect(gmail.attempt(item)).toMatchObject({ state: "NEEDS_REAPPROVAL" });
			expect(gmail.hub.state(item)).toEqual({ state: "NEEDS_REAPPROVAL", reason: "not_found" });
			expect(gmail.draft(item)).toEqual({ state: "open", locked: false });
			expect(gmail.kept(item)).toMatchObject({ namedId: null, ended });
			expect(sends.open()).toEqual([]);
			for (const again of [receipt(), "not_found"] as const)
				expect(() => sends.end(attemptId(item), again)).toThrow(refused);
			expect(gmail.attempt(item)).toMatchObject({ state: "NEEDS_REAPPROVAL" });
		},
	);

	it("changes nothing when the item can't follow", async () => {
		const item = await uncertain();
		gmail.hub.alter("UPDATE outbox SET mac=replace(mac,substr(mac,1,1),'z')");
		expect(() => sends.end(attemptId(item), receipt())).toThrow();
		expect(recorded).toEqual([]);
		expect(gmail.attempt(item)).toMatchObject({ state: "UNKNOWN", receipt: undefined });
		expect(gmail.kept(item)).toMatchObject({ namedId: null, ended: null });
	});

	it.each(["ISSUED", "REDEEMED", "SENDING"] as const)(
		"isn't decided while the attempt is %s",
		async (step) => {
			const item = await gmail.approve();
			await gmail.leave(item, step);
			expect(sends.open()).toEqual([]);
			expect(sends.read(attemptId(item))).toBeUndefined();
			expect(() => sends.end(attemptId(item), receipt())).toThrow(refused);
			expect(gmail.attempt(item)).toMatchObject({ state: step, receipt: undefined });
		},
	);

	it("is looked for only in the time in which the request can have been under way", async () => {
		const quick = await gmail.approve();
		await gmail.leave(quick, "SENDING");
		const claimedAt = gmail.hub.clock.wall;
		gmail.hub.clock.advance(3_000);
		finish(quick, "UNKNOWN");
		expect(found(quick).endedBy).toBe(claimedAt + 3_000);
		// The hub was off for a day before it ended this one.
		const late = await gmail.approve();
		await gmail.leave(late, "SENDING");
		const at = gmail.hub.clock.wall;
		gmail.hub.clock.advance(86_400_000);
		finish(late, "UNKNOWN");
		expect(found(late).endedBy).toBe(at + 90_000);
	});
});

describe("the sends that count against the daily limit", () => {
	it("are those of the account that Gmail has or may have", async () => {
		const first = await gmail.approve();
		await gmail.leave(first, "SENDING");
		const own = sameAccount(first),
			since = gmail.hub.clock.wall - 1,
			ids = (at = since): string[] =>
				sends
					.since(first.binding.accountId, at)
					.map((send) => send.attemptId)
					.sort(),
			under = attemptId(first);
		await uncertain();
		expect(ids()).toEqual([under]);

		const counted = [under];
		for (const ended of ["copies", "partial", "unreadable", "not_found"] as const) {
			const item = await uncertain(own);
			expect(ids()).toContain(attemptId(item));
			sends.end(attemptId(item), ended);
			if (ended !== "not_found") counted.push(attemptId(item));
		}
		for (const state of ["FAILED", "EXPIRED"] as const) {
			const item = await gmail.approve("now", own);
			await gmail.leave(item, "SENDING");
			finish(item, state);
		}
		const proven = await uncertain(own);
		sends.end(attemptId(proven), receipt());
		counted.push(attemptId(proven));
		expect(ids()).toEqual(counted.sort());
		expect(sends.since(first.binding.accountId, since)).toContainEqual({
			attemptId: attemptId(proven),
			claimedAt: proven.notBefore,
			namedId: "sent_1",
		});
		expect(ids(gmail.hub.clock.wall)).toEqual([]);
		expect(sends.since(newId(), since)).toEqual([]);
	});
});
