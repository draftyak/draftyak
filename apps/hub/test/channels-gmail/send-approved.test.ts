import { fromBase64Url } from "@draftyak/protocol/scalars";
import { signStatement } from "@draftyak/protocol/sign";
import { contentHash } from "@draftyak/protocol/snapshot";
import { parseStatement } from "@draftyak/protocol/statements";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareGmailSend } from "../../src/channels/gmail/send-evidence.ts";
import type { GmailSendClaim } from "../../src/channels/gmail/sent-evidence.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { NativeProposalRecord } from "../../src/outbox/propose.ts";
import { type ExpiryFixture, expiryFixture } from "../outbox/scheduler-expiry-fixture.ts";
import { GMAIL_SEND_NAMESPACES, type GmailFixture, gmailFixture } from "./send-fixture.ts";

let e: ExpiryFixture, g: GmailFixture;
beforeEach(async () => {
	e = await expiryFixture({ extraMigrations: GMAIL_SEND_NAMESPACES });
	g = await gmailFixture({ base: e.base.native });
});
afterEach(async () => {
	await g?.close();
	await e?.close();
});

const refused = { code: "GMAIL_SEND_UNAVAILABLE" };
const signal = (): AbortSignal => new AbortController().signal;
const approved = (outboxId: string): NativeProposalRecord => {
	const item = e.read(outboxId);
	if (item?.state !== "APPROVED") throw new Error("DYTEST item is not approved");
	return item;
};
/** The test's own claim: it takes every fact from the approved item. */
async function claim(
	outboxId: string,
	change: Partial<GmailSendClaim> = {},
	alter: (item: NativeProposalRecord) => NativeProposalRecord["snapshot"] = (item) => item.snapshot,
): Promise<{ attemptId: string; item: NativeProposalRecord; token: string }> {
	const item = approved(outboxId),
		{ notBefore, deliverBy } = item,
		{ reference, token } = g.addAccount(item.accountId);
	if (notBefore === null || deliverBy === null) throw new Error("DYTEST window required");
	g.time.wall = notBefore;
	const prepared = await prepareGmailSend({
		snapshot: alter(item),
		attachments: [],
		nowMs: g.time.wall,
	});
	g.store.write((tx) =>
		g.sends.issueInTransaction(
			tx,
			{
				outboxId,
				accountId: item.accountId,
				instanceId: newId(),
				credentialReference: reference,
				credentialGeneration: 1,
				epoch: item.snapshot.epoch,
				contentHash: item.contentHash,
				flagsHash: item.flagsHash,
				notBefore,
				deliverBy,
				...change,
			},
			prepared,
		),
	);
	const attemptId = g.ledger.getAttempt(outboxId)?.id;
	if (attemptId === undefined) throw new Error("DYTEST attempt required");
	return { attemptId, item, token };
}

describe("a message approved with a PIN", () => {
	it("goes out once, exactly as approved", async () => {
		const { id } = await e.approve(),
			{ attemptId, item, token } = await claim(id),
			stored = g.store.read((db) => g.storage.find(db, "id", attemptId))?.body,
			report = await g.online(() => g.sender.send(attemptId, { retryAttempt: 0 }, signal()));
		expect(report).toMatchObject({ state: "SENT", reference: { providerId: "sent_1" } });
		const posts = g.wire.filter(({ method }) => method === "POST");
		expect(posts).toHaveLength(1);
		expect(posts[0]?.body).toEqual(Buffer.from(stored ?? []));
		expect(posts[0]?.authorization).toBe(`Bearer ${token}`);
		const mail = Buffer.from(g.fake.message("sent_1").raw).toString("latin1"),
			[head = "", text = ""] = mail.split("\r\n\r\n");
		for (const line of [
			"From: dytest-owner@example.invalid",
			"To: dytest-recipient@example.invalid",
			"Subject: DYTEST subject",
			`Message-ID: ${g.sends.read(attemptId)?.evidence.messageId}`,
		])
			expect(head.split("\r\n")).toContain(line);
		expect(text.trimEnd()).toBe("DYTEST draft body\r\nDYTEST native footer");
		expect(g.sends.read(attemptId)?.evidence.contentHash).toBe(contentHash(item.snapshot));
		await expect(claim(id)).rejects.toMatchObject(refused);
		await expect(g.sender.send(attemptId, { retryAttempt: 0 }, signal())).rejects.toMatchObject(
			refused,
		);
		expect(g.wire.filter(({ method }) => method === "POST")).toHaveLength(1);
	});

	it("gets no ticket once its text, recipients, item or epoch differ from the approval", async () => {
		const { id } = await e.approve(),
			altered = (change: (item: NativeProposalRecord) => unknown) => () =>
				claim(id, {}, (item) => change(item) as NativeProposalRecord["snapshot"]);
		for (const attempt of [
			altered(({ snapshot }) => ({ ...snapshot, body: { ...snapshot.body, text: "Else" } })),
			altered(({ snapshot }) => ({ ...snapshot, body: { ...snapshot.body, footer: "" } })),
			altered(({ snapshot }) =>
				snapshot.kind === "email"
					? { ...snapshot, email: { ...snapshot.email, to: ["else@example.invalid"] } }
					: snapshot,
			),
			altered(({ snapshot }) => ({ ...snapshot, outbox: newId() })),
			() => claim(id, { epoch: 9 }),
		])
			await expect(attempt()).rejects.toMatchObject(refused);
		expect(g.ledger.getAttempt(id)).toBeUndefined();
		// The untouched message still gets its one ticket, so only the changes were refused.
		await claim(id);
		expect(g.ledger.getAttempt(id)?.state).toBe("ISSUED");
		expect(g.wire).toEqual([]);
	});
});

it.each([
	["a wrong PIN", { pin: "000000" }],
	["no PIN", {}],
])("sends nothing after %s", async (_name, proof) => {
	const proposal = e.base.proposal(),
		{ peer, privateKey } = e.base.device,
		challenge = e.challenges.issue(peer, {
			kind: "approval.send.v1",
			id: proposal.id,
			flagsAcked: [],
		}),
		bytes = fromBase64Url(challenge.statement),
		statement = bytes && parseStatement(challenge.kind, bytes);
	if (!statement) throw new Error("DYTEST statement required");
	await expect(
		e.challenges.accept(peer, challenge.kind, {
			statement: challenge.statement,
			signature: signStatement(challenge.kind, statement, privateKey),
			...proof,
		} as never),
	).rejects.toThrow();
	expect(e.read(proposal.id)?.state).toBe("PENDING_APPROVAL");
	await expect(claim(proposal.id)).rejects.toThrow("DYTEST item is not approved");
	expect(g.ledger.getAttempt(proposal.id)).toBeUndefined();
	expect(g.wire).toEqual([]);
});
