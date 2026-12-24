import { afterEach, beforeEach, expect, it } from "vitest";
import type { GmailGrantFacts } from "../../src/channels/gmail/horizon.ts";
import { prepareGmailSend } from "../../src/channels/gmail/send-evidence.ts";
import { createGmailSending, type GmailSending } from "../../src/channels/gmail/send-services.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { NativeProposalRecord } from "../../src/outbox/propose.ts";
import { decidePreclaim, secondClock } from "../../src/outbox/scheduler-rules.ts";
import { native } from "../outbox/propose-fixture.ts";
import { type ExpiryFixture, expiryFixture } from "../outbox/scheduler-expiry-fixture.ts";
import { GMAIL_SEND_NAMESPACES, type GmailFixture, gmailFixture } from "./send-fixture.ts";

let e: ExpiryFixture, g: GmailFixture, gmail: GmailSending;
let dailyLimit: number, grant: GmailGrantFacts | undefined;
const credentials = new Map<string, { readonly reference: string }>();
beforeEach(async () => {
	dailyLimit = 500;
	grant = undefined;
	e = await expiryFixture({ extraMigrations: GMAIL_SEND_NAMESPACES });
	const f = e.base.native;
	g = await gmailFixture({ base: f });
	gmail = createGmailSending({
		store: f.store,
		audit: f.audit,
		vault: g.vault,
		masterKey: f.key,
		accounts: e.base.accounts,
		ownerUserId: native.owner(f),
		credentials: {
			refresh: async () => {
				throw new Error("DYTEST no refresh");
			},
			deadline: () => null,
		},
		outbox: e.target,
		ledger: g.ledger,
		transport: g.transport,
		networkPolicy: { deniedAddresses: [], deniedPorts: [] },
		dailyLimit: () => dailyLimit,
		synced: () => [],
		grant: () => grant,
		clock: g.time,
	});
	g.intercept = (request, response) => {
		if (!request.path.endsWith("/profile")) return false;
		response.end('{"emailAddress":"dytest-owner@example.invalid"}');
		return true;
	};
});
afterEach(async () => {
	await gmail?.close();
	await g?.close();
	await e?.close();
});

const signal = (): AbortSignal => new AbortController().signal;
async function scheduled(): Promise<
	NativeProposalRecord & { readonly notBefore: number; readonly deliverBy: number }
> {
	const { id } = await e.approve("at"),
		item = e.read(id);
	if (item?.state !== "SCHEDULED" || item.notBefore === null || item.deliverBy === null)
		throw new Error("DYTEST scheduled item required");
	return { ...item, notBefore: item.notBefore, deliverBy: item.deliverBy };
}
/** The test's own claim, made only when the scheduler's rules admit one. */
async function claim(item: Awaited<ReturnType<typeof scheduled>>): Promise<string> {
	const readId = newId(),
		seen = await g.online(() =>
			gmail.hooks.preclaim(
				{
					readId,
					outboxId: item.id,
					accountId: item.accountId,
					kind: "email",
					conversationId: null,
					inboundWatermark: null,
					email: {},
				},
				signal(),
			),
		),
		second = secondClock(seen.date, { wall: g.time.wall, mono: g.time.mono }, item.accountId),
		verdict = decidePreclaim({
			window: { notBefore: item.notBefore, deliverBy: item.deliverBy },
			hubNow: g.time.wall,
			immediate: false,
			accountMode: gmail.modes.mode(item.accountId),
			holdIfNewInbound: true,
			watermark: null,
			observation: { complete: seen.complete, facts: seen.facts, newestInbound: null },
			sampleUsable: second !== undefined,
			second,
		});
	if (verdict.kind !== "claim") throw new Error(`DYTEST ${JSON.stringify(verdict)}`);
	const prepared = await prepareGmailSend({
			snapshot: item.snapshot,
			attachments: [],
			nowMs: g.time.wall,
		}),
		reference = credentials.get(item.accountId)?.reference;
	if (reference === undefined) throw new Error("DYTEST credential required");
	g.store.write((tx) =>
		gmail.sends.issueInTransaction(
			tx,
			{
				outboxId: item.id,
				accountId: item.accountId,
				instanceId: newId(),
				credentialReference: reference,
				credentialGeneration: 1,
				epoch: item.snapshot.epoch,
				contentHash: item.contentHash,
				flagsHash: item.flagsHash,
				notBefore: item.notBefore,
				deliverBy: item.deliverBy,
			},
			prepared,
		),
	);
	const attemptId = g.ledger.getAttempt(item.id)?.id;
	if (attemptId === undefined) throw new Error("DYTEST attempt required");
	return attemptId;
}

it("takes a scheduled message from its early check to Gmail's sent mail", async () => {
	const item = await scheduled(),
		{ accountId, notBefore, deliverBy } = item;
	credentials.set(accountId, g.addAccount(accountId));
	g.time.wall = notBefore - 60_000;
	expect(
		await g.online(() =>
			gmail.hooks.preflight(
				{ readId: newId(), accountId, outboxIds: [item.id], earliestNotBefore: notBefore },
				signal(),
			),
		),
	).toMatchObject({ ok: true });
	await expect(claim(item)).rejects.toThrow('"hold":"early"');
	g.time.advance(65_000);
	const attemptId = await claim(item);
	expect(
		await g.online(() => gmail.sender.send(attemptId, { retryAttempt: 0 }, signal())),
	).toMatchObject({ state: "SENT", reference: { providerId: "sent_1" } });
	expect(g.wire.filter(({ method }) => method === "POST")).toHaveLength(1);

	expect(gmail.advise(accountId, deliverBy)).toEqual({ schedule: true, warnings: [] });
	// One message was sent and one is still scheduled.
	dailyLimit = 2;
	grant = { publishing: "testing", consentedAt: deliverBy - 7 * 86_400_000 };
	expect(gmail.advise(accountId, deliverBy)).toEqual({
		schedule: true,
		warnings: [
			{ kind: "daily_limit", expected: 2, limit: 2, complete: true },
			{ kind: "sign_in_ends", endsAt: deliverBy },
		],
	});
});

it("sends nothing once the stored account is read-only", async () => {
	const item = await scheduled(),
		{ accountId, notBefore, deliverBy } = item;
	credentials.set(accountId, g.addAccount(accountId));
	g.time.wall = notBefore + 5_000;
	const attemptId = await claim(item);
	e.base.replaceAccount(accountId, (value) => ({ ...value, mode: "read_only" }));
	g.wire.length = 0;
	await expect(
		g.online(() => gmail.sender.send(attemptId, { retryAttempt: 0 }, signal())),
	).rejects.toMatchObject({ code: "GMAIL_SEND_UNAVAILABLE" });
	expect(g.wire).toEqual([]);
	expect(gmail.sends.read(attemptId)?.state).toBe("NEEDS_REAPPROVAL");
	expect(gmail.advise(accountId, deliverBy)).toEqual({ schedule: false, reason: "read_only" });
	expect(gmail.modes.mode(accountId)).toBe("read_only");
});
