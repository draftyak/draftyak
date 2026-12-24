import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GmailPacing } from "../../src/channels/gmail/quota.ts";
import type { GmailSendReport } from "../../src/channels/gmail/send.ts";
import { newId } from "../../src/kernel/ids.ts";
import { type GmailFixture, gmailFixture, type WireRequest } from "./send-fixture.ts";

let f: GmailFixture;
beforeEach(async () => {
	f = await gmailFixture();
});
afterEach(() => f.close());

const refused = { code: "GMAIL_SEND_UNAVAILABLE" };
const signal = (): AbortSignal => new AbortController().signal;
const send = (attemptId: string, retryAttempt = 0): Promise<GmailSendReport> =>
	f.online(() => f.sender.send(attemptId, { retryAttempt }, signal()));
const posts = (): WireRequest[] => f.wire.filter(({ method }) => method === "POST");
const turns = async (count = 20): Promise<void> => {
	for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setImmediate(resolve));
};

describe("Gmail sending", () => {
	it("sends the stored bytes once and records what the mailbox holds", async () => {
		const { attemptId, outboxId } = await f.issue({ cc: ["copy@example.test"] }),
			row = f.store.read((db) => f.storage.find(db, "id", attemptId)),
			report = await send(attemptId);
		expect(posts()).toHaveLength(1);
		const [post] = posts();
		expect(post?.body).toEqual(Buffer.from(row?.body ?? []));
		expect(post).toMatchObject({
			path: "/upload/gmail/v1/users/me/messages/send?uploadType=multipart",
			authorization: `Bearer ${f.token}`,
			contentType: f.sends.read(attemptId) && row && f.storage.payload(row).ticket.contentType,
		});
		const stored = f.fake.message("sent_1");
		expect(report).toEqual({
			state: "SENT",
			reference: {
				providerId: "sent_1",
				threadId: stored.threadId,
				labelIds: ["SENT"],
				messageId: f.sends.read(attemptId)?.evidence.messageId,
				internalDate: f.time.wall,
			},
		});
		expect(f.sends.read(attemptId)).toMatchObject({ state: "SENT", candidate: "sent_1" });
		expect(f.ledger.getAttempt(outboxId)?.state).toBe("SENT");
	});

	it("records the Message-ID Gmail reports, even when it replaced ours", async () => {
		f.fake.queueSend({ kind: "accept", messageId: "<replaced@mail.example>" });
		const { attemptId } = await f.issue(),
			report = await send(attemptId);
		expect(report).toMatchObject({
			state: "SENT",
			reference: { messageId: "<replaced@mail.example>" },
		});
		expect(f.sends.read(attemptId)?.evidence.messageId).toMatch(/@draftyak\.invalid>$/);
	});

	it("refuses to send one attempt twice", async () => {
		const { attemptId } = await f.issue(),
			both = await Promise.allSettled([send(attemptId), send(attemptId)]);
		expect(both.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
		await expect(send(attemptId)).rejects.toMatchObject(refused);
		expect(posts()).toHaveLength(1);
	});

	it.each([
		["body", "UPDATE main.native_send_attempts SET body=X'41'"],
		["ticket", "UPDATE main.native_send_attempts SET payload=replace(payload,'draftyak','x')||' '"],
		["evidence", "UPDATE main.native_gmail_sends SET payload=replace(payload,'sent','tnes')"],
	])("sends nothing when the stored %s was changed", async (_name, sql) => {
		const { attemptId } = await f.issue();
		f.store.write((tx) => tx.run(sql));
		await expect(send(attemptId)).rejects.toMatchObject(refused);
		expect(f.wire).toEqual([]);
	});

	it("sends nothing for an account that became read-only or was disconnected", async () => {
		const first = await f.issue(),
			second = await f.issue();
		f.modes.set(f.accountId, "read_only");
		await expect(send(first.attemptId)).rejects.toMatchObject(refused);
		f.modes.delete(f.accountId);
		await expect(send(second.attemptId)).rejects.toMatchObject(refused);
		expect(f.wire).toEqual([]);
		for (const { attemptId } of [first, second])
			expect(f.sends.read(attemptId)?.state).toBe("NEEDS_REAPPROVAL");
	});

	it("sends nothing once the ticket or the sign-in changed", async () => {
		const late = await f.issue({}, { deliverBy: f.time.wall + 30_000 });
		f.time.advance(30_001);
		expect(await send(late.attemptId)).toEqual({ state: "NEEDS_REAPPROVAL", reason: "missed" });
		expect(f.sends.read(late.attemptId)?.state).toBe("EXPIRED");
		const replaced = await f.issue();
		f.store.write((tx) =>
			f.vault.invalidateInTransaction(
				tx,
				f.reference,
				{ ownerKind: "account", ownerId: f.accountId, kind: "gmail-oauth" },
				"disconnect",
			),
		);
		expect(await send(replaced.attemptId)).toMatchObject({ state: "RETRY_WAIT" });
		expect(f.wire).toEqual([]);
	});
});

describe("Gmail refusals", () => {
	it("waits as long as Gmail asks and ends the attempt", async () => {
		f.fake.queueSend({ kind: "mail-rate-limit", retryAfterSeconds: 120 });
		const { attemptId } = await f.issue();
		expect(await send(attemptId)).toEqual({
			state: "RETRY_WAIT",
			notBefore: f.time.wall + 120_000,
			reason: "mail_sending",
		});
		expect(f.sends.read(attemptId)?.state).toBe("FAILED");
		expect(f.sends.claimedSince(f.accountId, 0)).toEqual([]);
		expect(f.wire).toHaveLength(1);
	});

	it("ends a long rate limit as missed and never sends later", async () => {
		f.fake.queueSend({ kind: "mail-rate-limit", retryAfterSeconds: 7_200 });
		const { attemptId } = await f.issue();
		expect(await send(attemptId)).toEqual({ state: "NEEDS_REAPPROVAL", reason: "missed" });
		f.time.advance(7_300_000);
		await expect(send(attemptId)).rejects.toMatchObject(refused);
		expect(posts()).toHaveLength(1);
	});

	it("reports a rejected message without another try", async () => {
		f.intercept = (_request, response) => {
			response.statusCode = 400;
			response.setHeader("content-type", "application/json");
			response.end(
				JSON.stringify({
					error: { code: 400, message: "no", errors: [{ reason: "invalidArgument" }] },
				}),
			);
			return true;
		};
		const { attemptId } = await f.issue();
		expect(await send(attemptId)).toEqual({
			state: "FAILED",
			reason: "rejected",
			code: "invalidArgument",
		});
		expect(f.sends.read(attemptId)?.state).toBe("FAILED");
	});

	it.each([
		["a server error", 503, "{}"],
		["a request timeout", 408, "{}"],
		["an answer without an id", 200, "{}"],
		["a page instead of an answer", 200, "<html>"],
	])("stays uncertain after %s", async (_name, status, body) => {
		f.intercept = (_request, response) => {
			response.statusCode = status;
			response.end(body);
			return true;
		};
		const { attemptId } = await f.issue();
		expect(await send(attemptId)).toEqual({ state: "UNKNOWN", reason: "ambiguous" });
		expect(f.sends.read(attemptId)).toMatchObject({ state: "UNKNOWN", candidate: null });
		expect(f.wire).toHaveLength(1);
	});

	it("stays uncertain when the connection ends before the answer", async () => {
		const { attemptId } = await f.uncertain();
		expect(f.sends.read(attemptId)?.state).toBe("UNKNOWN");
		await expect(send(attemptId)).rejects.toMatchObject(refused);
		expect(posts()).toHaveLength(1);
	});

	it.each([
		["fails", (request: WireRequest) => request.method === "GET"],
		["names another message", null],
	])("keeps Gmail's id but proves nothing when the read-back %s", async (_name, drop) => {
		f.intercept = (request, response, socket) => {
			if (request.method !== "GET") return false;
			if (drop?.(request)) socket.destroy();
			else response.end(JSON.stringify({ id: "sent_2", threadId: "t", internalDate: "1" }));
			return true;
		};
		const { attemptId } = await f.issue();
		expect(await send(attemptId)).toEqual({ state: "UNKNOWN", reason: "ambiguous" });
		expect(f.sends.read(attemptId)).toMatchObject({
			state: "UNKNOWN",
			candidate: "sent_1",
			sent: null,
		});
	});

	it("stays uncertain when the item's own update fails", async () => {
		const { attemptId } = await f.issue(),
			report = await f.online(() =>
				f.sender.send(
					attemptId,
					{
						retryAttempt: 0,
						within: () => {
							throw new Error("DYTEST item update failed");
						},
					},
					signal(),
				),
			);
		expect(report).toEqual({ state: "UNKNOWN", reason: "ambiguous" });
		expect(f.sends.read(attemptId)).toMatchObject({ state: "UNKNOWN", candidate: "sent_1" });
		expect(posts()).toHaveLength(1);
	});

	it.each([["DRAFT"], ["SCHEDULED"], []].map((labels) => [labels]))(
		"does not take a message labelled %j for sent mail",
		async (labels) => {
			f.intercept = (request) => {
				if (request.method === "GET") f.fake.setLabels("sent_1", labels);
				return false;
			};
			const { attemptId } = await f.issue();
			expect(await send(attemptId)).toMatchObject({ state: "UNKNOWN" });
		},
	);
});

describe("Gmail pacing", () => {
	it("keeps two seconds between the sends of one account", async () => {
		const [one, two] = [await f.issue(), await f.issue()],
			other = f.addAccount(),
			third = await f.issue(
				{ accountId: other.accountId },
				{ credentialReference: other.reference },
			);
		const first = await send(one.attemptId);
		expect(first.state).toBe("SENT");
		const second = send(two.attemptId);
		await turns();
		expect(posts()).toHaveLength(1);
		expect((await send(third.attemptId)).state).toBe("SENT");
		expect(posts()).toHaveLength(2);
		f.time.advance(1_999);
		await turns();
		expect(posts()).toHaveLength(2);
		f.time.advance(1);
		expect((await second).state).toBe("SENT");
		expect(posts()).toHaveLength(3);
	});

	it("still waits after a restart, by the stored sends", async () => {
		const { attemptId } = await f.issue();
		await send(attemptId);
		f.time.advance(500);
		const restarted = new GmailPacing(f.time, (id) => f.sends.lastActivity(id));
		expect(restarted.waitMs(f.accountId)).toBe(1_500);
		expect(restarted.waitMs(newId())).toBe(0);
	});

	it("ends a waiting send as unsent when the hub stops", async () => {
		const [one, two] = [await f.issue(), await f.issue()];
		await send(one.attemptId);
		const waiting = send(two.attemptId);
		await turns();
		f.sender.close();
		expect(await waiting).toMatchObject({ state: "RETRY_WAIT", reason: "not_written" });
		expect(f.sends.read(two.attemptId)?.state).toBe("NEEDS_REAPPROVAL");
		await expect(send(two.attemptId)).rejects.toMatchObject(refused);
		expect(posts()).toHaveLength(1);
	});
});

describe("a stop between the steps", () => {
	it("turns an unsent attempt into a new approval and a started one into a check", async () => {
		const [issued, sending] = [await f.issue(), await f.issue()];
		for (const state of ["REDEEMED", "SENDING"] as const)
			f.storage.write((tx) => {
				const row = f.storage.find(tx, "id", sending.attemptId);
				if (row) f.storage.transition(tx, row, state);
			});
		expect(f.ledger.getAttempt(issued.outboxId)?.state).toBe("ISSUED");
		await f.restart();
		expect(f.sends.read(issued.attemptId)?.state).toBe("NEEDS_REAPPROVAL");
		expect(f.sends.read(sending.attemptId)?.state).toBe("UNKNOWN");
		expect(f.sends.uncertain(10).map(({ attemptId }) => attemptId)).toEqual([sending.attemptId]);
		for (const { attemptId } of [issued, sending])
			await expect(send(attemptId)).rejects.toMatchObject(refused);
		expect(f.wire).toEqual([]);
	});
});
