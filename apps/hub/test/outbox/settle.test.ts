import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeGmailSendReceiptData } from "../../src/outbox/gmail-receipt.ts";
import type { NativeSlackSendReceiptData } from "../../src/outbox/slack-receipt.ts";
import type { SendAttemptState, StoredAttempt } from "../../src/outbox/ticket-storage.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedItem } from "./claim-fixture.ts";
import type { ClaimedItem, Sends } from "./settle-fixture.ts";
import type { OpenHub } from "./settle-hub.ts";

requireLoopbackNetworkGuard();
const { closeFixture, proposal } = await import("../identity/challenges-fixture.ts");
const { approvalRows, approve, claim, everything, itemRow, refusal, resignItem, restart, version } =
	await import("./claim-fixture.ts");
const {
	advance,
	approveItem,
	attemptRow,
	beforeEnding,
	draftOf,
	failAt,
	finish,
	gmailReceipt,
	issueTicket,
	journal,
	move,
	openLedger,
	proposeAgain,
	putBack,
	record,
	requestOf,
	resignAttempt,
	send,
	sends,
	settle,
} = await import("./settle-fixture.ts");
const { openHub, SLACK_CHANNEL } = await import("./settle-hub.ts");
const { canonicalize } = await import("@draftyak/protocol/jcs");
const { newId } = await import("../../src/kernel/ids.ts");
const {
	readNativeOutboxTarget,
	resetNativeOutboxProposalsForRestoreInTransaction,
	writeNativeOutboxTarget,
} = await import("../../src/outbox/propose.ts");
const { settleNativeOutboxAttempt, settleNativeOutboxSend, settleNativeOutboxSends } = await import(
	"../../src/outbox/settle.ts"
);
const { resetSendTicketStorageForRestore } = await import("../../src/outbox/ticket-storage.ts");

const open: Sends[] = [];
async function setup(seed?: Uint8Array): Promise<Sends> {
	const s = await sends(seed);
	open.push(s);
	return s;
}
/** Puts the items and the attempts where the start from a backup puts them. */
const restore = (s: Sends) =>
	s.f.native.store.write((tx) => [
		resetNativeOutboxProposalsForRestoreInTransaction(s.f.target, tx),
		resetSendTicketStorageForRestore(s.storage, tx),
	]);
afterEach(async () => {
	for (const { f, storage } of open.splice(0)) {
		storage.destroy();
		await closeFixture(f);
	}
});

interface Ending {
	readonly attempt: SendAttemptState;
	readonly state: string;
	readonly stateReason: string | null;
	readonly audit: readonly string[];
	/** What the draft is afterwards; a locked one keeps the item's lock. */
	readonly draft: "sent" | "open" | "locked";
}
const endings: readonly Ending[] = [
	{
		attempt: "SENT",
		state: "SENT",
		stateReason: null,
		audit: ["draft.sent", "outbox.sent"],
		draft: "sent",
	},
	{
		attempt: "FAILED",
		state: "FAILED",
		stateReason: null,
		audit: ["draft.returned", "outbox.failed"],
		draft: "open",
	},
	{
		attempt: "NEEDS_REAPPROVAL",
		state: "NEEDS_REAPPROVAL",
		stateReason: "policy",
		audit: ["draft.returned", "outbox.refused"],
		draft: "open",
	},
	{
		attempt: "EXPIRED",
		state: "NEEDS_REAPPROVAL",
		stateReason: "missed",
		audit: ["draft.returned", "outbox.missed"],
		draft: "open",
	},
	{
		attempt: "UNKNOWN",
		state: "UNKNOWN",
		stateReason: null,
		audit: ["outbox.unknown"],
		draft: "locked",
	},
];

const stale = expect.objectContaining({ code: "PROPOSAL_STALE" });
/** The settling after a restart names the item at which it stops. */
const stoppedAt = (outboxId: string) =>
	expect.objectContaining({ code: "PROPOSAL_STALE", outboxId });
/** The code of a refusal that the caller catches. Nothing of that write may commit, whatever it did. */
function refused(s: Sends, id: string): unknown {
	const before = everything(s.f);
	let failure: unknown;
	expect(() =>
		s.f.target.write((tx, scope) => {
			tx.run("UPDATE main.approval_pins SET failures=failures+1");
			try {
				settleNativeOutboxSend(s.f.target, tx, scope, id);
			} catch (error) {
				failure = error;
			}
		}),
	).toThrow();
	expect(everything(s.f)).toEqual(before);
	return (failure as { code?: unknown } | undefined)?.code;
}
const same = (left: unknown, right: unknown): boolean => {
	try {
		expect(left).toEqual(right);
		return true;
	} catch {
		return false;
	}
};

describe.each(endings)("an attempt that ends $attempt", (ending) => {
	it("ends the item and its draft in the same write", async () => {
		const s = await setup(),
			{ f } = s,
			item = await send(s, beforeEnding(ending.attempt)),
			claimed = record(s, item.id),
			before = everything(f),
			written = journal(s);
		f.time.wall += 5;
		const result = finish(s, item.id, ending.attempt),
			{ state, stateReason } = ending;
		expect(result).toEqual({ outboxId: item.id, state, stateReason, changed: true });
		expect(Object.isFrozen(result)).toBe(true);
		expect(record(s, item.id)).toEqual({
			...claimed,
			state,
			stateReason,
			updatedAt: f.time.wall,
		});
		const { draft, lockId } = draftOf(s, item);
		expect({ state: draft.state, lockId }).toEqual({
			state: ending.draft === "sent" ? "sent" : "open",
			lockId: ending.draft === "locked" ? claimed.lockId : null,
		});
		const { audit, events } = written();
		expect(audit.map(({ action }) => action)).toEqual([
			`send.${ending.attempt.toLowerCase()}`,
			...ending.audit,
		]);
		expect(audit.at(-1)?.refs).toBe(canonicalize({ outbox: item.id }));
		expect(events).toEqual([{ kind: "outbox.changed", ids: canonicalize([item.id]) }]);
		const after = everything(f);
		expect(Object.keys(after).filter((table) => !same(after[table], before[table]))).toEqual(
			[
				"audit_events",
				"audit_meta",
				"event_meta",
				"events",
				...(ending.draft === "locked" ? [] : ["native_drafts"]),
				"native_send_attempts",
				"outbox",
			].sort(),
		);
	});

	it("changes nothing when any step of that write fails, even if the caller goes on", async () => {
		const s = await setup(),
			{ f } = s,
			item = await send(s, beforeEnding(ending.attempt)),
			steps = [
				"attempt",
				...(ending.draft === "locked" ? [] : ["draft"]),
				...ending.audit,
				"item",
				"event",
			];
		for (const step of steps) {
			failAt(s, step);
			const before = everything(f);
			let code: unknown;
			expect(
				() =>
					f.target.write((tx, scope) => {
						move(s, tx, item.id, ending.attempt);
						try {
							settleNativeOutboxSend(f.target, tx, scope, item.id);
						} catch (error) {
							({ code } = error as { code?: unknown });
						}
					}),
				step,
			).toThrow();
			expect(code, step).toBe(step === "attempt" ? undefined : "PROPOSAL_STALE");
			expect(everything(f), step).toEqual(before);
		}
		failAt(s, "");
		expect(finish(s, item.id, ending.attempt).changed).toBe(true);
	});

	it("is final: a stored attempt that says something else later changes nothing", async () => {
		const s = await setup(),
			item = await send(s, beforeEnding(ending.attempt));
		finish(s, item.id, ending.attempt);
		for (const attempt of [
			"ISSUED",
			"REDEEMED",
			"SENDING",
			"SENT",
			"FAILED",
			"NEEDS_REAPPROVAL",
			"EXPIRED",
			"UNKNOWN",
		] as const) {
			if (attempt === ending.attempt) continue;
			// Those two are what a look at the provider's own records can find out later.
			if (ending.attempt === "UNKNOWN" && (attempt === "SENT" || attempt === "NEEDS_REAPPROVAL"))
				continue;
			resignAttempt(s, item.id, attempt);
			expect(refused(s, item.id), attempt).toBe("PROPOSAL_STALE");
			expect(settleNativeOutboxSends(s.f.target)).toBe(0);
			expect(record(s, item.id)).toMatchObject({
				state: ending.state,
				stateReason: ending.stateReason,
			});
		}
		resignAttempt(s, item.id, ending.attempt);
		expect(settle(s, item.id).changed).toBe(false);
	});

	it("is final: the item's row from before, put back with its old signature, refuses", async () => {
		const s = await setup(),
			{ f } = s,
			item = await send(s, beforeEnding(ending.attempt)),
			sending = itemRow(f, item.id);
		finish(s, item.id, ending.attempt);
		const ended = itemRow(f, item.id);
		putBack(s, sending);
		expect(refused(s, item.id)).toBe("PROPOSAL_STALE");
		expect(() => settleNativeOutboxSends(f.target)).toThrow(stoppedAt(item.id));
		putBack(s, ended);
		expect(settle(s, item.id).changed).toBe(false);
	});

	it("can be read by id with its draft, also after a restart", async () => {
		const s = await setup(),
			{ f } = s,
			item = await send(s, beforeEnding(ending.attempt), "at"),
			locked = ending.draft === "locked";
		finish(s, item.id, ending.attempt);
		const stored = record(s, item.id);
		restart(f);
		expect(record(s, item.id)).toEqual(stored);
		expect(stored).toMatchObject({ state: ending.state, stateReason: ending.stateReason });
		expect(draftOf(s, item).revision.rev).toBe(stored.rev);
		expect(
			f.target.write((tx) => ({
				locked: f.target.draftLocked(tx, item.binding.draftId),
				scheduled: f.target.scheduledCount(tx, item.binding.accountId, stored.binding.draftId),
			})),
		).toEqual({ locked, scheduled: locked ? 1 : 0 });
		// Only an item that still waits is a target for an approval.
		expect(() => f.target.write((tx) => readNativeOutboxTarget(f.target, tx, item.id))).toThrow(
			expect.objectContaining({ code: "PROPOSAL_STALE" }),
		);
	});

	it("leaves the item alone until then, and when it is told a second time", async () => {
		const s = await setup(),
			item = await send(s),
			last = beforeEnding(ending.attempt);
		for (const state of [undefined, "REDEEMED", "SENDING"] as const) {
			if (state) {
				if (last === "ISSUED") break;
				advance(s, item.id, state);
			}
			const before = everything(s.f);
			expect(settle(s, item.id)).toEqual({
				outboxId: item.id,
				state: "SENDING",
				stateReason: null,
				changed: false,
			});
			expect(everything(s.f)).toEqual(before);
		}
		const first = finish(s, item.id, ending.attempt),
			ended = everything(s.f);
		expect(first.changed).toBe(true);
		expect(settle(s, item.id)).toEqual({ ...first, changed: false });
		expect(everything(s.f)).toEqual(ended);
	});

	it(`${ending.draft === "open" ? "returns the draft for a new approval" : "gives the draft to no other send"}`, async () => {
		const s = await setup(),
			{ f } = s,
			item = await send(s, beforeEnding(ending.attempt)),
			spent = approvalRows(f, item.id);
		finish(s, item.id, ending.attempt);
		expect(approvalRows(f, item.id)).toEqual(spent);
		expect(spent).toMatchObject([{ consumed_at: expect.any(Number), voided_at: null }]);
		expect(refusal(f, { ...item.input, version: version(f, item.id) })).toBe("STALE");
		if (ending.draft !== "open") {
			const before = everything(f);
			expect(() => proposeAgain(s, item)).toThrow(
				expect.objectContaining({
					code: ending.draft === "locked" ? "DRAFT_LOCKED" : "PROPOSAL_STALE",
				}),
			);
			expect(everything(f)).toEqual(before);
			return;
		}
		const again = proposeAgain(s, item);
		expect(record(s, again)).toMatchObject({ state: "PENDING_APPROVAL" });
		expect(approvalRows(f, again)).toEqual([]);
		expect(refusal(f, { ...item.input, outboxId: again, version: version(f, again) })).toBe(
			"STALE",
		);
		await approveItem(s, again);
		expect(record(s, again)).toMatchObject({ state: "APPROVED", draftId: item.binding.draftId });
		expect(approvalRows(f, item.id)).toEqual(spent);
	});
});

describe("a write that the ticket ledger opened", () => {
	it.each(endings)("lets the item follow an attempt that ends $attempt there", async (ending) => {
		const s = await setup(),
			item = await send(s, beforeEnding(ending.attempt)),
			{ id } = attemptRow(s, item.id);
		const result = s.storage.write((tx) => {
			move(s, tx, item.id, ending.attempt);
			return settleNativeOutboxAttempt(s.f.target, tx, id);
		});
		const { state, stateReason } = ending;
		expect(result).toEqual({ outboxId: item.id, state, stateReason, changed: true });
		expect(record(s, item.id)).toMatchObject({ state, stateReason });
		expect(attemptRow(s, item.id).state).toBe(ending.attempt);
		expect(draftOf(s, item).draft.state).toBe(ending.draft === "sent" ? "sent" : "open");
	});

	it("is undone as a whole when the item can't follow, also when the ledger goes on", async () => {
		const s = await setup(),
			{ f } = s,
			item = await send(s, "SENDING"),
			{ id } = attemptRow(s, item.id);
		for (const step of ["draft", "outbox.sent", "item", "event"]) {
			failAt(s, step);
			const before = everything(f);
			let code: unknown;
			expect(() =>
				s.storage.write((tx) => {
					move(s, tx, item.id, "SENT");
					try {
						settleNativeOutboxAttempt(f.target, tx, id);
					} catch (error) {
						({ code } = error as { code?: unknown });
					}
				}),
			).toThrow();
			expect(code, step).toBe("PROPOSAL_STALE");
			expect(everything(f)).toEqual(before);
		}
		failAt(s, "");
		// The ledger then stores the outcome alone, and the item catches up in a write of its own.
		advance(s, item.id, "SENT");
		expect(settle(s, item.id)).toMatchObject({ state: "SENT", changed: true });
	});

	it("belongs to its own hub and is not joined twice", async () => {
		const s = await setup(),
			other = await setup(),
			item = await send(s, "SENDING"),
			{ id } = attemptRow(s, item.id),
			before = everything(s.f);
		for (const attemptId of [item.id, "not-an-id", undefined as unknown as string])
			expect(() =>
				s.storage.write((tx) => settleNativeOutboxAttempt(s.f.target, tx, attemptId)),
			).toThrow(expect.objectContaining({ code: "PROPOSAL_STALE" }));
		expect(() =>
			s.storage.write((tx) => settleNativeOutboxAttempt(other.f.target, tx, id)),
		).toThrow(expect.objectContaining({ code: "PROPOSAL_STALE" }));
		expect(() => s.f.target.write((tx) => settleNativeOutboxAttempt(s.f.target, tx, id))).toThrow(
			expect.objectContaining({ code: "PROPOSAL_STALE" }),
		);
		expect(everything(s.f)).toEqual(before);
	});
});

type Kind = "slack-token" | "gmail-oauth";
type Receipt = NativeSlackSendReceiptData | NativeGmailSendReceiptData;
const slackReceipt = (change: Partial<NativeSlackSendReceiptData> = {}): Receipt => ({
	channelId: SLACK_CHANNEL,
	ts: "1800000000.000100",
	...change,
});
const receiptOf = (kind: Kind): Receipt =>
	kind === "slack-token" ? slackReceipt() : gmailReceipt();
function complete(
	storage: Sends["storage"],
	tx: SqlTransaction,
	row: StoredAttempt,
	receipt: Receipt,
): StoredAttempt {
	return "ts" in receipt
		? storage.completeSlackSendInTransaction(tx, row, receipt)
		: storage.completeGmailSendInTransaction(tx, row, receipt);
}
const hubOf = ({ f, storage }: Sends): Pick<OpenHub, "target" | "storage"> => ({
	target: f.target,
	storage,
});
/** What a channel writes after a look at the provider's own records: the receipt, or that it has none. */
function conclude(
	hub: Pick<OpenHub, "target" | "storage">,
	attemptId: string,
	receipt: Receipt | undefined,
) {
	return writeNativeOutboxTarget(hub.target, (tx, scope) => {
		const row = hub.storage.find(tx, "id", attemptId);
		if (row?.state !== "UNKNOWN") throw new Error("DYTEST nothing to conclude");
		if (receipt) complete(hub.storage, tx, row, receipt);
		else hub.storage.transition(tx, row, "NEEDS_REAPPROVAL");
		return settleNativeOutboxSend(hub.target, tx, scope, row.outbox_id);
	});
}

describe("a later proof about an item of which nobody knew whether it went out", () => {
	const kinds = ["slack-token", "gmail-oauth"] as const;
	const found = {
		attempt: "SENT",
		state: "SENT",
		stateReason: null,
		audit: ["draft.sent", "outbox.sent"],
		draft: "sent",
	} as const;
	const missing = {
		attempt: "NEEDS_REAPPROVAL",
		state: "NEEDS_REAPPROVAL",
		stateReason: "not_found",
		audit: ["draft.returned", "outbox.not_found"],
		draft: "open",
	} as const;
	const cases = kinds.flatMap((kind) => [
		{ kind, ...found, receipt: receiptOf(kind) },
		{ kind, ...missing, receipt: undefined },
	]);
	/** An item whose attempt has got as far as the given state, and ended if that one is an end. */
	async function sending(s: Sends, kind: Kind, state: SendAttemptState): Promise<ClaimedItem> {
		const approved = await approve(s.f, "now", kind === "slack-token" ? { channel: "chat" } : {}),
			item = issueTicket(s, approved, kind);
		if (state !== "ISSUED") advance(s, item.id, "REDEEMED");
		if (state === "SENDING" || state === "UNKNOWN") advance(s, item.id, "SENDING");
		if (state === "UNKNOWN") finish(s, item.id, "UNKNOWN");
		return item;
	}
	const uncertain = (s: Sends, kind: Kind) => sending(s, kind, "UNKNOWN");
	const attemptId = (s: Sends, item: ClaimedItem): string => attemptRow(s, item.id).id;
	const receipts = (s: Sends): unknown[] =>
		s.f.native.store.read((db) =>
			["slack", "gmail"].flatMap((provider) =>
				db.all(`SELECT attempt_id FROM main.native_${provider}_send_receipts`),
			),
		);
	/** The write has to refuse, and nothing of it may stay. */
	function unchanged(s: Sends, label: string, work: () => unknown): void {
		const before = [everything(s.f), receipts(s)];
		expect(work, label).toThrow(/^(Send ticket|Native outbox) unavailable$/);
		expect([everything(s.f), receipts(s)], label).toEqual(before);
	}
	/** Whatever happens now, this item is never sent again. */
	function expectSpent(s: Sends, item: ClaimedItem): void {
		expect(refusal(s.f, { ...item.input, version: version(s.f, item.id) })).toBe("STALE");
		expect(() => s.storage.write((tx) => s.storage.insertInTransaction(tx, item.request))).toThrow(
			"Send ticket unavailable",
		);
	}

	it.each(cases)("ends it $state: $kind", async ({ kind, receipt, ...ending }) => {
		const s = await setup(),
			{ f } = s,
			item = await uncertain(s, kind),
			stored = record(s, item.id),
			written = journal(s),
			{ state, stateReason } = ending;
		f.time.wall += 5;
		const result = conclude(hubOf(s), attemptId(s, item), receipt);
		expect(result).toEqual({ outboxId: item.id, state, stateReason, changed: true });
		expect(record(s, item.id)).toEqual({ ...stored, state, stateReason, updatedAt: f.time.wall });
		expect(attemptRow(s, item.id)).toMatchObject({
			state: ending.attempt,
			updated_at: f.time.wall,
		});
		expect(draftOf(s, item)).toMatchObject({ draft: { state: ending.draft }, lockId: null });
		const { audit, events } = written();
		expect(audit.map(({ action }) => action)).toEqual([
			`send.${ending.attempt.toLowerCase()}`,
			...ending.audit,
		]);
		expect(events).toEqual([{ kind: "outbox.changed", ids: canonicalize([item.id]) }]);
		expect(
			s.storage.read((db) => {
				const row = s.storage.find(db, "outbox_id", item.id) as StoredAttempt;
				return [s.storage.slackReceipt(db, row), s.storage.gmailReceipt(db, row)];
			}),
		).toEqual(kind === "slack-token" ? [receipt, undefined] : [undefined, receipt]);
		expectSpent(s, item);
		const ended = everything(f);
		expect(settle(s, item.id)).toEqual({ ...result, changed: false });
		expect(settleNativeOutboxSends(f.target)).toBe(0);
		expect(everything(f)).toEqual(ended);
		restart(f);
		expect(record(s, item.id)).toMatchObject({ state, stateReason });
	});

	it.each(cases)("follows in a write that the ledger opened: $kind, $state", async (ending) => {
		const s = await setup(),
			item = await uncertain(s, ending.kind),
			id = attemptId(s, item);
		const result = s.storage.write((tx) => {
			const row = s.storage.find(tx, "id", id) as StoredAttempt;
			if (ending.receipt) complete(s.storage, tx, row, ending.receipt);
			else s.storage.transition(tx, row, "NEEDS_REAPPROVAL");
			return settleNativeOutboxAttempt(s.f.target, tx, id);
		});
		const { state, stateReason } = ending;
		expect(result).toEqual({ outboxId: item.id, state, stateReason, changed: true });
	});

	it.each(cases)(
		"leaves everything as it was when it breaks off: $kind, $state",
		async (ending) => {
			const s = await setup(),
				item = await uncertain(s, ending.kind),
				id = attemptId(s, item);
			for (const step of [
				`send.${ending.attempt.toLowerCase()}`,
				"attempt",
				"draft",
				...ending.audit,
				"item",
				"event",
			]) {
				failAt(s, step);
				unchanged(s, step, () => conclude(hubOf(s), id, ending.receipt));
			}
			failAt(s, "");
			expect(conclude(hubOf(s), id, ending.receipt).changed).toBe(true);
		},
	);

	it.each(
		cases.flatMap((ending) =>
			(["attempt", "item"] as const).map((later) => ({ ...ending, later })),
		),
	)("passes with a clock before the $later's time: $kind, $state", async (ending) => {
		const s = await setup(),
			{ f } = s,
			item = await sending(s, ending.kind, "SENDING"),
			at = f.time.wall;
		if (ending.later === "attempt") finish(s, item.id, "UNKNOWN");
		else {
			advance(s, item.id, "UNKNOWN");
			f.time.wall = at + 10_000;
			settle(s, item.id);
		}
		const before = { item: record(s, item.id), draft: draftOf(s, item).draft },
			now = at + (ending.later === "attempt" ? -60_000 : 5_000);
		expect(before.item.updatedAt).toBe(at + (ending.later === "attempt" ? 0 : 10_000));
		f.time.wall = now;
		expect(conclude(hubOf(s), attemptId(s, item), ending.receipt)).toMatchObject({
			state: ending.state,
			changed: true,
		});
		expect(attemptRow(s, item.id)).toMatchObject({
			state: ending.attempt,
			updated_at: Math.max(at, now),
		});
		expect(
			f.native.store.read((db) =>
				db.get("SELECT at FROM main.audit_events WHERE action=? ORDER BY seq DESC LIMIT 1", [
					`send.${ending.attempt.toLowerCase()}`,
				]),
			),
		).toEqual({ at: Math.max(at, now) });
		expect(record(s, item.id).updatedAt).toBe(before.item.updatedAt);
		expect(draftOf(s, item).draft.updatedAt).toBeGreaterThanOrEqual(before.draft.updatedAt);
		f.native.store.read((db) => f.native.audit.verify(db));
	});

	it.each(kinds)("still refuses an earlier clock while it is under way: %s", async (kind) => {
		const s = await setup(),
			item = await sending(s, kind, "SENDING");
		s.f.time.wall--;
		for (const next of [receiptOf(kind), "UNKNOWN", "FAILED"] as const)
			unchanged(s, typeof next === "string" ? next : "SENT", () =>
				s.storage.write((tx) => {
					const row = s.storage.find(tx, "outbox_id", item.id) as StoredAttempt;
					return typeof next === "string"
						? s.storage.transition(tx, row, next)
						: complete(s.storage, tx, row, next);
				}),
			);
		s.f.time.wall++;
		expect(finish(s, item.id, "UNKNOWN").state).toBe("UNKNOWN");
	});

	it.each(cases)(
		"counts after a restart that came after the look: $kind, $state",
		async (ending) => {
			const seed = randomBytes(32),
				s = await setup(Uint8Array.from(seed)),
				{ f } = s,
				item = await uncertain(s, ending.kind),
				id = attemptId(s, item),
				facts = f.target.write((tx) =>
					f.providers?.facts(tx, item.binding, f.revisions.currentInTransaction(tx, item.binding)),
				);
			if (!facts) throw new Error("DYTEST provider facts missing");
			const { filename } = f.native,
				hub = await openHub({ filename, seed: Uint8Array.from(seed), wall: f.time.wall, facts });
			try {
				expect(hub.ended).toBe(0);
				expect(hub.ledger.getAttempt(item.id)?.state).toBe("UNKNOWN");
				const { state, stateReason } = ending;
				expect(conclude(hub, id, ending.receipt)).toMatchObject({
					state,
					stateReason,
					changed: true,
				});
				expect(hub.ledger.getAttempt(item.id)?.state).toBe(ending.attempt);
				expect(hub.revisions.current(item.binding).lockId).toBeNull();
			} finally {
				hub.close();
			}
		},
	);

	it.each(
		cases.flatMap((ending) =>
			(["ISSUED", "SENDING", "UNKNOWN"] as const).map((backup) => ({ ...ending, backup })),
		),
	)("counts after a restore of a $backup send: $kind, $state", async ({ backup, ...ending }) => {
		const s = await setup(),
			item = await sending(s, ending.kind, backup);
		expect(restore(s)).toEqual(backup === "UNKNOWN" ? [0, 0] : [1, 1]);
		openLedger(s).destroy();
		expect(settleNativeOutboxSends(s.f.target)).toBe(0);
		expect(() => proposeAgain(s, item)).toThrow(expect.objectContaining({ code: "DRAFT_LOCKED" }));
		const { state, stateReason } = ending;
		expect(conclude(hubOf(s), attemptId(s, item), ending.receipt)).toMatchObject({
			state,
			stateReason,
			changed: true,
		});
		expect(draftOf(s, item)).toMatchObject({ draft: { state: ending.draft }, lockId: null });
		expectSpent(s, item);
	});

	it.each(cases)("comes only once: $kind, $state", async (ending) => {
		const s = await setup(),
			item = await uncertain(s, ending.kind),
			old = attemptRow(s, item.id);
		conclude(hubOf(s), old.id, ending.receipt);
		const other =
			ending.kind === "slack-token"
				? slackReceipt({ ts: "1800000000.000200" })
				: { ...gmailReceipt(), messageIdHeader: "DYTEST another Message-ID" };
		for (const again of [receiptOf(ending.kind), other, undefined]) {
			unchanged(s, "a second look", () => conclude(hubOf(s), old.id, again));
			for (const row of [old, attemptRow(s, item.id)])
				unchanged(s, `the row as ${row.state}`, () =>
					s.storage.write((tx) =>
						again
							? complete(s.storage, tx, row, again)
							: s.storage.transition(tx, row, "NEEDS_REAPPROVAL"),
					),
				);
		}
		expect(record(s, item.id).state).toBe(ending.state);
	});

	it.each(kinds)("gives the draft back only when nothing was found: %s", async (kind) => {
		const s = await setup(),
			[lost, sent] = [await uncertain(s, kind), await uncertain(s, kind)];
		for (const item of [lost, sent])
			expect(() => proposeAgain(s, item)).toThrow(
				expect.objectContaining({ code: "DRAFT_LOCKED" }),
			);
		conclude(hubOf(s), attemptId(s, lost), undefined);
		conclude(hubOf(s), attemptId(s, sent), receiptOf(kind));
		const again = proposeAgain(s, lost);
		expect(record(s, again).state).toBe("PENDING_APPROVAL");
		expect(approvalRows(s.f, again)).toEqual([]);
		await approveItem(s, again);
		expect(record(s, again).state).toBe("APPROVED");
		expect(() => proposeAgain(s, sent)).toThrow(
			expect.objectContaining({ code: "PROPOSAL_STALE" }),
		);
		for (const item of [lost, sent]) expectSpent(s, item);
	});

	it.each(kinds)("ends nothing that is still under way: %s", async (kind) => {
		const s = await setup();
		for (const state of ["ISSUED", "REDEEMED", "SENDING"] as const) {
			const item = await sending(s, kind, state),
				row = attemptRow(s, item.id);
			expect(row.state).toBe(state);
			unchanged(s, state, () =>
				s.storage.write((tx) =>
					state === "SENDING"
						? s.storage.transition(tx, row, "NEEDS_REAPPROVAL")
						: complete(s.storage, tx, row, receiptOf(kind)),
				),
			);
			expect(settle(s, item.id)).toMatchObject({ state: "SENDING", changed: false });
		}
	});

	it.each(kinds)("needs a receipt to be sent, and can't be anything else: %s", async (kind) => {
		const s = await setup(),
			item = await uncertain(s, kind),
			row = attemptRow(s, item.id);
		for (const state of [
			"ISSUED",
			"REDEEMED",
			"SENDING",
			"SENT",
			"FAILED",
			"EXPIRED",
			"UNKNOWN",
		] as const)
			unchanged(s, state, () => s.storage.write((tx) => s.storage.transition(tx, row, state)));
		expect(record(s, item.id).state).toBe("UNKNOWN");
	});

	it("needs a receipt of the right kind, for its own message", async () => {
		const s = await setup();
		for (const kind of kinds) {
			const [first, second] = [await uncertain(s, kind), await uncertain(s, kind)],
				ids = [first, second].map((item) => attemptId(s, item)),
				wrong = kind === "slack-token" ? gmailReceipt() : slackReceipt();
			unchanged(s, "wrong kind", () => conclude(hubOf(s), String(ids[0]), wrong));
			if (kind === "slack-token")
				unchanged(s, "another channel", () =>
					conclude(hubOf(s), String(ids[0]), slackReceipt({ channelId: "C0DYTEST02" })),
				);
			conclude(hubOf(s), String(ids[0]), receiptOf(kind));
			if (kind === "slack-token")
				unchanged(s, "a message that proved another send", () =>
					conclude(hubOf(s), String(ids[1]), receiptOf(kind)),
				);
			expect(record(s, second.id).state).toBe("UNKNOWN");
			expect(conclude(hubOf(s), String(ids[1]), undefined).state).toBe("NEEDS_REAPPROVAL");
		}
	});

	it.each(kinds)(
		"doesn't count for an attempt that was issued for other facts: %s",
		async (kind) => {
			const s = await setup(),
				{ f } = s;
			for (const wrong of [
				{ accountId: newId(f.time.wall) },
				{ epoch: 999 },
				{ contentHash: "0".repeat(64) },
				{ flagsHash: "0".repeat(64) },
			]) {
				const approved = await approve(f, "now", kind === "slack-token" ? { channel: "chat" } : {}),
					item = issueTicket(s, approved, kind, wrong);
				advance(s, item.id, "REDEEMED", "SENDING", "UNKNOWN");
				resignItem(f, item.id, (payload) => {
					payload.state = "UNKNOWN";
				});
				for (const receipt of [receiptOf(kind), undefined])
					unchanged(s, Object.keys(wrong).join(), () =>
						conclude(hubOf(s), attemptId(s, item), receipt),
					);
			}
		},
	);

	it("follows nothing else, and neither while it is being sent nor after it has ended", async () => {
		const s = await setup(),
			item = await uncertain(s, "slack-token");
		for (const attempt of ["ISSUED", "REDEEMED", "SENDING", "FAILED", "EXPIRED"] as const) {
			resignAttempt(s, item.id, attempt);
			expect(refused(s, item.id), attempt).toBe("PROPOSAL_STALE");
		}
		resignAttempt(s, item.id, "UNKNOWN");
		conclude(hubOf(s), attemptId(s, item), undefined);
		for (const attempt of ["SENT", "FAILED", "EXPIRED", "UNKNOWN"] as const) {
			resignAttempt(s, item.id, attempt);
			expect(refused(s, item.id), attempt).toBe("PROPOSAL_STALE");
		}
		// A refused send ends with the reason of a refusal, not as one that wasn't found.
		const other = await send(s);
		finish(s, other.id, "NEEDS_REAPPROVAL");
		expect(record(s, other.id).stateReason).toBe("policy");
	});
});

describe("an item that can't be matched with an attempt", () => {
	it("refuses without an attempt of its own, and stops the caller's write", async () => {
		const s = await setup(),
			{ f } = s,
			unsent = await approve(f, "now", { channel: "chat" }),
			waiting = await approve(f, "now", { channel: "chat" }),
			other = await send(s, "SENDING");
		claim(f, unsent.input);
		advance(s, other.id, "SENT");
		for (const id of [unsent.id, waiting.id, newId(f.time.wall), "not-an-id"])
			expect(refused(s, id), id).toBe("PROPOSAL_STALE");
		expect(settle(s, other.id).state).toBe("SENT");
		expect(record(s, unsent.id).state).toBe("SENDING");
		expect(record(s, waiting.id).state).toBe("APPROVED");
	});

	it("refuses an item that was never claimed, whatever its attempt says", async () => {
		const s = await setup(),
			{ f } = s,
			item = await send(s, "SENDING");
		advance(s, item.id, "SENT");
		for (const state of ["APPROVED", "RETRY_WAIT", "CANCELLED"]) {
			resignItem(f, item.id, (payload) => {
				payload.state = state;
			});
			expect(refused(s, item.id), state).toBe("PROPOSAL_STALE");
		}
		resignItem(f, item.id, (payload) => {
			payload.state = "SENDING";
		});
		expect(settle(s, item.id).state).toBe("SENT");
	});

	it("refuses altered rows of the attempt, the item and the draft", async () => {
		const s = await setup(),
			{ f } = s,
			item = await send(s, "SENDING"),
			other = await approve(f, "now", { channel: "chat" });
		claim(f, other.input);
		const run = (sql: string, ...values: (string | number)[]) =>
			f.native.store.write((tx) => tx.run(sql, values));
		for (const [table, key] of [
			["native_send_attempts", "outbox_id"],
			["outbox", "id"],
		] as const) {
			const { mac } = f.native.store.read((db) =>
				db.get<{ mac: string }>(`SELECT mac FROM ${table} WHERE ${key}=?`, [item.id]),
			) ?? { mac: "" };
			run(`UPDATE ${table} SET mac=? WHERE ${key}=?`, "0".repeat(64), item.id);
			expect(refused(s, item.id), table).toBe("PROPOSAL_STALE");
			expect(() => settleNativeOutboxSends(f.target), table).toThrow(stoppedAt(item.id));
			run(`UPDATE ${table} SET mac=? WHERE ${key}=?`, mac, item.id);
		}
		run("UPDATE native_send_attempts SET state='SENT' WHERE outbox_id=?", item.id);
		expect(refused(s, item.id)).toBe("PROPOSAL_STALE");
		run("UPDATE native_send_attempts SET state='SENDING' WHERE outbox_id=?", item.id);
		run("UPDATE native_send_attempts SET outbox_id=? WHERE outbox_id=?", other.id, item.id);
		for (const { id } of [item, other]) expect(refused(s, id)).toBe("PROPOSAL_STALE");
		run("UPDATE native_send_attempts SET outbox_id=? WHERE outbox_id=?", item.id, other.id);
		advance(s, item.id, "UNKNOWN");
		// The draft was given back behind the item's back, so nothing keeps it from being sent again.
		const { lockId, revision } = draftOf(s, item);
		f.native.store.write((tx) =>
			f.revisions.settleConsumedInTransaction(tx, {
				...item.binding,
				expectedRev: revision.rev,
				lockId: String(lockId),
				outboxId: item.id,
				outcome: "returned",
			}),
		);
		expect(refused(s, item.id)).toBe("PROPOSAL_STALE");
	});

	it("never takes a lost attempt for one that didn't happen", async () => {
		const s = await setup(),
			{ f } = s,
			item = await send(s, "SENDING");
		f.native.store.write((tx) =>
			tx.run("DELETE FROM main.native_send_attempts WHERE outbox_id=?", [item.id]),
		);
		expect(refused(s, item.id)).toBe("PROPOSAL_STALE");
		const before = everything(f);
		expect(() => settleNativeOutboxSends(f.target)).toThrow(stoppedAt(item.id));
		expect(everything(f)).toEqual(before);
	});

	it("refuses an attempt whose ticket was issued for other facts", async () => {
		const s = await setup(),
			{ f } = s;
		for (const wrong of [
			{ accountId: newId(f.time.wall) },
			{ epoch: 999 },
			{ contentHash: "0".repeat(64) },
			{ flagsHash: "0".repeat(64) },
		]) {
			const [fact] = Object.keys(wrong),
				item = issueTicket(s, await approve(f, "now", { channel: "chat" }), "slack-token", wrong);
			advance(s, item.id, "REDEEMED", "SENDING", "SENT");
			expect(refused(s, item.id), fact).toBe("PROPOSAL_STALE");
			expect(record(s, item.id).state, fact).toBe("SENDING");
			expect(draftOf(s, item).lockId, fact).toBe(record(s, item.id).lockId);
		}
	});

	it("refuses a foreign target, a foreign write and a hub whose ledger is closed", async () => {
		const s = await setup(),
			other = await setup(),
			{ f } = s,
			item = await send(s, "SENDING");
		advance(s, item.id, "FAILED");
		const before = everything(f);
		for (const target of [
			other.f.target,
			new Proxy(f.target, {}),
			Object.create(f.target),
			undefined,
		])
			f.target.write((tx, scope) => {
				expect(() => settleNativeOutboxSend(target, tx, scope, item.id)).toThrow(stale);
			});
		other.f.target.write((tx, scope) => {
			expect(() => settleNativeOutboxSend(f.target, tx, scope, item.id)).toThrow(stale);
		});
		expect(() =>
			f.target.write((_, scope) =>
				other.f.target.write((tx) => settleNativeOutboxSend(f.target, tx, scope, item.id)),
			),
		).toThrow(stale);
		s.storage.destroy();
		expect(refused(s, item.id)).toBe("PROPOSAL_STALE");
		expect(everything(f)).toEqual(before);
		const ledger = openLedger(s);
		expect(settle(s, item.id).state).toBe("FAILED");
		ledger.destroy();
		const { target } = f;
		target.destroy();
		expect(() => settleNativeOutboxSends(target)).toThrow(stale);
	});
});

describe("with the real ticket ledger", () => {
	it.each([
		["FAILED", "FAILED"],
		["EXPIRED", "NEEDS_REAPPROVAL"],
		["UNKNOWN", "UNKNOWN"],
	] as const)("follows a recorded outcome: %s", async (outcome, state) => {
		const s = await setup(),
			ledger = openLedger(s),
			item = await send(s),
			{ dispatch } = ledger.beginDispatch(ledger.redeem(requestOf(item)));
		expect(settle(s, item.id)).toMatchObject({ state: "SENDING", changed: false });
		ledger.recordOutcome(dispatch, outcome);
		expect(settle(s, item.id)).toMatchObject({ state, changed: true });
		ledger.destroy();
	});

	it("follows a refused, an expired and an outdated ticket", async () => {
		const s = await setup(),
			ledger = openLedger(s),
			wrong = await send(s),
			late = await send(s),
			outdated = await send(s);
		expect(() =>
			ledger.redeem({ ...requestOf(wrong), instanceId: newId(s.f.time.wall) }),
		).toThrow();
		const redemption = ledger.redeem(requestOf(outdated));
		s.f.time.wall += 60_001;
		s.f.time.mono += 60_001;
		expect(() => ledger.redeem(requestOf(late))).toThrow();
		expect(() => ledger.beginDispatch(redemption)).toThrow();
		expect([wrong, late, outdated].map(({ id }) => settle(s, id).stateReason)).toEqual([
			"policy",
			"missed",
			"policy",
		]);
		ledger.destroy();
	});

	it("follows a Gmail send with a stored receipt", async () => {
		const s = await setup(),
			ledger = openLedger(s),
			item = issueTicket(s, await approve(s.f, "now"), "gmail-oauth"),
			{ dispatch } = ledger.beginDispatch(ledger.redeem(requestOf(item)));
		ledger.prepareDispatchWrite(dispatch);
		ledger.completeGmailSend(dispatch, gmailReceipt());
		expect(settle(s, item.id)).toMatchObject({ state: "SENT", changed: true });
		ledger.destroy();
	});

	it.each([
		["SENT", { ok: true, channel: SLACK_CHANNEL, ts: "1800000000.000100" }],
		["FAILED", { ok: false, error: "not_in_channel" }],
		["UNKNOWN", { ok: true, channel: "C0DYTEST02", ts: "1800000000.000100" }],
	] as const)("follows Slack's own answer: %s", async (state, answer) => {
		const s = await setup(),
			ledger = openLedger(s),
			item = await send(s),
			{ dispatch } = ledger.beginDispatch(ledger.redeem(requestOf(item)));
		ledger.prepareDispatchWrite(dispatch);
		expect(settle(s, item.id)).toMatchObject({ state: "SENDING", changed: false });
		ledger.completeSlackSend(dispatch, {
			status: 200,
			headers: [],
			body: Buffer.from(JSON.stringify(answer)),
		});
		expect(settle(s, item.id)).toMatchObject({ state, changed: true });
		ledger.destroy();
	});
});

describe("after a restart", () => {
	it.each([
		["ISSUED", "NEEDS_REAPPROVAL"],
		["REDEEMED", "NEEDS_REAPPROVAL"],
		["SENDING", "UNKNOWN"],
	] as const)(
		"refuses while the ledger hasn't ended an attempt that is %s",
		async (attempt, state) => {
			const s = await setup(),
				{ f } = s,
				item = await send(s, attempt),
				before = everything(f);
			expect(() => settleNativeOutboxSends(f.target)).toThrow(stoppedAt(item.id));
			expect(everything(f)).toEqual(before);
			openLedger(s).destroy();
			expect(settleNativeOutboxSends(f.target)).toBe(1);
			expect(record(s, item.id).state).toBe(state);
		},
	);

	it("ends an item although the clock was set back, and doesn't move its time back", async () => {
		const s = await setup(),
			{ f } = s;
		for (const state of ["SENT", "FAILED", "UNKNOWN"] as const) {
			const item = await send(s, state),
				{ updatedAt } = record(s, item.id);
			f.time.wall = updatedAt - 60_000;
			expect(settleNativeOutboxSends(f.target), state).toBe(1);
			expect(record(s, item.id), state).toMatchObject({ state, updatedAt });
			f.time.wall = updatedAt;
		}
	});

	it("names an item by its id and by nothing else", async () => {
		const s = await setup(),
			{ f } = s,
			item = await send(s, "SENT"),
			failure = (): unknown => {
				try {
					return settleNativeOutboxSends(f.target);
				} catch (error) {
					return error;
				}
			};
		f.native.store.write((tx) => tx.run("UPDATE main.outbox SET mac=?", ["0".repeat(64)]));
		expect(String(failure())).toBe("SendSettlementError: Native outbox unavailable");
		expect({ ...(failure() as object) }).toEqual({
			name: "SendSettlementError",
			code: "PROPOSAL_STALE",
			outboxId: item.id,
		});
		f.native.store.write((tx) =>
			tx.run("UPDATE main.outbox SET id=?", ["DYTEST text, but not an id"]),
		);
		expect({ ...(failure() as object) }).toEqual({
			name: "ProposalError",
			code: "PROPOSAL_STALE",
		});
	});

	it("ends every item that was being sent the way its attempt ended", async () => {
		const s = await setup(),
			{ f } = s,
			expected: Record<string, readonly [string, string | null]> = {};
		for (const [attempt, state, reason] of [
			["SENT", "SENT", null],
			["FAILED", "FAILED", null],
			["UNKNOWN", "UNKNOWN", null],
			["NEEDS_REAPPROVAL", "NEEDS_REAPPROVAL", "policy"],
			["EXPIRED", "NEEDS_REAPPROVAL", "missed"],
			["ISSUED", "NEEDS_REAPPROVAL", "policy"],
			["REDEEMED", "NEEDS_REAPPROVAL", "policy"],
			["SENDING", "UNKNOWN", null],
		] as const)
			expected[(await send(s, attempt)).id] = [state, reason];
		const unsent = await approve(f, "now", { channel: "chat" }),
			waiting = await approve(f, "at", { channel: "chat" });
		claim(f, unsent.input);
		expected[unsent.id] = ["NEEDS_REAPPROVAL", "policy"];
		expected[waiting.id] = ["SCHEDULED", null];
		openLedger(s).destroy();
		expect(settleNativeOutboxSends(f.target)).toBe(9);
		for (const [id, [state, stateReason]] of Object.entries(expected))
			expect(record(s, id)).toMatchObject({ state, stateReason });
		expect(draftOf(s, unsent)).toMatchObject({ draft: { state: "open" }, lockId: null });
		const settled = everything(f);
		expect(settleNativeOutboxSends(f.target)).toBe(0);
		expect(everything(f)).toEqual(settled);
	});

	it("goes on over several pages, one write each, and keeps the pages before a damaged item", async () => {
		const s = await setup(),
			{ f } = s,
			ids: string[] = [];
		while (ids.length < 10) ids.push((await send(s, "SENT")).id);
		ids.sort();
		const damaged = String(ids[9]),
			mac = attemptRow(s, damaged).mac,
			alter = (value: string) =>
				f.native.store.write((tx) =>
					tx.run("UPDATE main.native_send_attempts SET mac=? WHERE outbox_id=?", [value, damaged]),
				),
			sent = () => ids.filter((id) => record(s, id).state === "SENT");
		alter("0".repeat(64));
		expect(() => settleNativeOutboxSends(f.target)).toThrow(stoppedAt(damaged));
		expect(sent()).toEqual(ids.slice(0, 8));
		alter(mac);
		expect(settleNativeOutboxSends(f.target)).toBe(2);
		expect(sent()).toEqual(ids);
	});

	it("goes on past the items that can't end when it may leave them", async () => {
		const s = await setup(),
			{ f } = s,
			ids: string[] = [],
			aside = vi.fn(),
			alter = (sql: string, id: unknown) =>
				f.native.store.write((tx) => tx.run(sql, ["0".repeat(26), String(id)]));
		while (ids.length < 11) ids.push((await send(s, "SENT")).id);
		ids.sort();
		const [unnamed, waiting] = [ids[2], ids[5]],
			damaged = String(ids[10]);
		alter("UPDATE main.outbox SET account_id=? WHERE id=?", damaged);
		alter("UPDATE main.outbox SET id=? WHERE id=?", unnamed);
		resignAttempt(s, String(waiting), "SENDING");
		expect(settleNativeOutboxSends(f.target, aside)).toBe(8);
		expect(aside).toHaveBeenCalledTimes(3);
		const left = f.native.store.read((db) =>
			db.all<{ id: string }>("SELECT id FROM main.outbox WHERE state='SENDING'"),
		);
		expect(new Set(left.map(({ id }) => id))).toEqual(new Set(["0".repeat(26), waiting, damaged]));
		// A write that fails for every item isn't the fault of one.
		f.target.destroy();
		expect(() => settleNativeOutboxSends(f.target, aside)).toThrow(stale);
		expect(aside).toHaveBeenCalledTimes(3);
	});
});

describe("after a restore", () => {
	it("nothing is being sent any more, and what may have gone out stays locked", async () => {
		const s = await setup(),
			{ f } = s,
			sending: ApprovedItem[] = [];
		for (const attempt of ["ISSUED", "REDEEMED", "SENDING", "SENT"] as const)
			sending.push(await send(s, attempt));
		const unsent = await approve(f, "now", { channel: "chat" });
		claim(f, unsent.input);
		sending.push(unsent);
		const locks = sending.map((item) => draftOf(s, item).lockId),
			spent = sending.map(({ id }) => approvalRows(f, id));
		expect(restore(s)).toEqual([5, 3]);
		for (const { id } of sending)
			expect(record(s, id)).toMatchObject({ state: "UNKNOWN", stateReason: null });
		// The attempts that were under way say the same as their items.
		for (const { id } of sending.slice(0, 3)) {
			expect(attemptRow(s, id).state).toBe("UNKNOWN");
			expect(settle(s, id)).toMatchObject({ state: "UNKNOWN", changed: false });
		}
		expect(sending.map((item) => draftOf(s, item).lockId)).toEqual(locks);
		expect(sending.map(({ id }) => approvalRows(f, id))).toEqual(spent);
		for (const item of sending)
			expect(() => proposeAgain(s, item)).toThrow(
				expect.objectContaining({ code: "DRAFT_LOCKED" }),
			);
		const restored = everything(f);
		expect(restore(s)).toEqual([0, 0]);
		openLedger(s).destroy();
		expect(settleNativeOutboxSends(f.target)).toBe(0);
		expect(everything(f)).toEqual(restored);
	});

	it("ended items stay as they are, and approved ones need a new approval", async () => {
		const s = await setup(),
			{ f } = s,
			expected: Record<string, readonly [string, string | null]> = {};
		for (const { attempt, state, stateReason } of endings) {
			const item = await send(s, beforeEnding(attempt));
			finish(s, item.id, attempt);
			expected[item.id] = [state, stateReason];
		}
		const pending = proposal(f, { channel: "chat" });
		expected[pending.id] = ["PENDING_APPROVAL", null];
		for (const kind of ["now", "at"] as const)
			expected[(await approve(f, kind, { channel: "chat" })).id] = ["NEEDS_REAPPROVAL", "restored"];
		expect(restore(s)).toEqual([2, 0]);
		for (const [id, [state, stateReason]] of Object.entries(expected))
			expect(record(s, id)).toMatchObject({ state, stateReason });
	});

	it("writes one audit entry and one event for it, or nothing at all", async () => {
		const s = await setup(),
			{ f } = s,
			item = await send(s, "SENDING");
		for (const step of ["outbox.unknown", "item", "event"]) {
			failAt(s, step);
			const before = everything(f);
			expect(() => restore(s), step).toThrow();
			expect(everything(f), step).toEqual(before);
		}
		failAt(s, "");
		const written = journal(s);
		restore(s);
		const { audit, events } = written();
		expect(audit.map(({ action }) => action)).toEqual(["outbox.unknown", "send.unknown"]);
		expect(events).toEqual([{ kind: "outbox.changed", ids: canonicalize([item.id]) }]);
	});
});
