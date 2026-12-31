import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const { closeFixture, envelope, fixture, issue, proposal } = await import(
	"../identity/challenges-fixture.ts"
);
const {
	approvalRows,
	approve,
	approveOnce,
	claim,
	everything,
	heads,
	itemRow,
	look,
	manySends,
	resignItem,
	setWall,
	version,
	withFault,
} = await import("./claim-fixture.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { readPendingExpiryPage } = await import("../../src/outbox/pending-expiry.ts");
const {
	expireNativeOutboxPending,
	expireNativeOutboxPendingForRestoreInTransaction,
	NativeOutboxProposals,
	resetNativeOutboxProposalsForRestoreInTransaction,
} = await import("../../src/outbox/propose.ts");
const { NativeApprovalRestore, resetNativeApprovalStorageForRestoreInTransaction } = await import(
	"../../src/outbox/restore-approvals.ts"
);

type Fixture = Awaited<ReturnType<typeof fixture>>;
const fixtures: Fixture[] = [];
async function setup(): Promise<Fixture> {
	const f = await fixture();
	fixtures.push(f);
	return f;
}
afterEach(async () => {
	for (const f of fixtures.splice(0)) await closeFixture(f);
});
const code = (value: string) => expect.objectContaining({ code: value });
const stored = (f: Fixture, id: string) => f.target.write((tx) => f.target.get(tx, id));
const sql = (f: Fixture, statement: string, ...values: (string | null)[]) =>
	f.native.store.write((tx) => tx.run(statement, values));

it("ends a proposal with its one approval of two and its lock, all or nothing and never early", async () => {
	const f = await setup(),
		p = proposal(f, { requiredApprovals: 2 }),
		{ expiresAt } = p.record,
		expire = () => expireNativeOutboxPending(f.target, p.id),
		overdue = () => readPendingExpiryPage(f.target, f.time.wall);
	await approveOnce(f, p.id);
	const before = everything(f),
		record = stored(f, p.id),
		head = heads(f);
	setWall(f, expiresAt - 1);
	expect(overdue()).toEqual({ ids: [], nextCursor: null });
	expect(expire()).toBe(false);
	setWall(f, expiresAt);
	expect(overdue()).toEqual({ ids: [p.id], nextCursor: null });
	for (const [table, event, action] of [
		["audit_events", "INSERT", "approval.lapsed"],
		["approvals", "UPDATE"],
		["audit_events", "INSERT", "draft.freeze_released"],
		["native_draft_locks", "UPDATE"],
		["audit_events", "INSERT", "draft.unlocked"],
		["native_drafts", "UPDATE"],
		["audit_events", "INSERT", "outbox.expired"],
		["outbox", "UPDATE"],
		["events", "INSERT"],
	] as const)
		withFault(f, `${event} ON ${table}${action ? ` WHEN NEW.action='${action}'` : ""}`, () =>
			expect(expire, `${table} ${action}`).toThrow(code("PROPOSAL_STALE")),
		);
	expect(everything(f)).toEqual(before);
	expect(expire()).toBe(true);
	expect(f.target.write((tx) => look(f, tx, p, head))).toEqual({
		item: { ...record, state: "EXPIRED", updatedAt: expiresAt },
		draft: { state: "open", lockId: null },
		lock: "released",
		approvals: [{ consumed_at: null, voided_at: expiresAt, void_reason: "missed" }],
		audit: ["approval.lapsed", "draft.freeze_released", "draft.unlocked", "outbox.expired"].map(
			(action) => ({ action, at: expiresAt, actor_kind: "hub" }),
		),
		events: [
			{ account_id: p.binding.accountId, kind: "outbox.changed", ids: canonicalize([p.id]) },
		],
	});
	f.native.store.read((db) => f.native.audit.verify(db));
	const after = everything(f);
	expect(overdue().ids).toEqual([]);
	expect(expire()).toBe(false);
	expect(everything(f)).toEqual(after);
});

it("leaves an item alone that got its approval in the last millisecond", async () => {
	const f = await setup(),
		expiresAt = f.time.wall + 60_000,
		won = proposal(f, { expiresAt }),
		lost = proposal(f, { expiresAt }),
		accept = [won, lost].map(({ id }) => {
			const challenge = issue(f, id);
			return () => f.challenges.accept(f.device.peer, challenge.kind, envelope(f, challenge));
		});
	setWall(f, expiresAt - 1);
	await accept[0]?.();
	setWall(f, expiresAt);
	await expect(accept[1]?.()).rejects.toHaveProperty("code");
	const approved = stored(f, won.id);
	expect(approved?.state).toBe("APPROVED");
	expect(readPendingExpiryPage(f.target, expiresAt).ids).toEqual([lost.id]);
	expect(expireNativeOutboxPending(f.target, won.id)).toBe(false);
	expect(expireNativeOutboxPending(f.target, lost.id)).toBe(true);
	expect(stored(f, won.id)).toEqual(approved);
	expect(approvalRows(f, won.id)).toMatchObject([{ consumed_at: null, voided_at: null }]);
	setWall(f, approved?.notBefore ?? 0);
	const input = {
		outboxId: won.id,
		version: version(f, won.id),
		accountGeneration: f.readAccount(won.binding.accountId)?.generation ?? 0,
	};
	expect(claim(f, input).item.state).toBe("SENDING");
	expect(expireNativeOutboxPending(f.target, won.id)).toBe(false);
});

it("gives the draft back for a new proposal, which alone is left to a restore", async () => {
	const f = await setup(),
		p = proposal(f, { requiredApprovals: 2 });
	await approveOnce(f, p.id);
	setWall(f, p.record.expiresAt);
	expect(expireNativeOutboxPending(f.target, p.id)).toBe(true);
	const { id } = f.target.propose(f.device.peer, {
		...p.input,
		snapshot: { ...p.input.snapshot, outbox: newId(f.time.wall) },
		expiresAt: f.time.wall + 60_000,
	});
	expect(approvalRows(f, id)).toEqual([]);
	await approveOnce(f, id);
	expect(stored(f, id)?.state).toBe("PENDING_APPROVAL");
	const old = () => [itemRow(f, p.id), approvalRows(f, p.id)],
		before = old(),
		restore = new NativeApprovalRestore(f.native.store, f.native.audit, f.native.key, f.clock);
	expect(
		f.native.store.write((tx) => [
			expireNativeOutboxPendingForRestoreInTransaction(f.target, tx),
			resetNativeOutboxProposalsForRestoreInTransaction(f.target, tx),
			resetNativeApprovalStorageForRestoreInTransaction(restore, tx),
		]),
	).toEqual([0, 1, 1]);
	expect(old()).toEqual(before);
	expect(stored(f, id)).toMatchObject({ state: "NEEDS_REAPPROVAL", stateReason: "restored" });
	expect(approvalRows(f, id)).toMatchObject([{ consumed_at: null, void_reason: "restored" }]);
});

it("changes nothing for an unknown item or one that is no longer waiting for approval", async () => {
	const f = await setup(),
		item = await approve(f, "now");
	setWall(f, f.time.wall + 86_400_000);
	expect(expireNativeOutboxPending(f.target, newId(f.time.wall))).toBe(false);
	const states = [
		"SENDING",
		"RETRY_WAIT",
		"UNKNOWN",
		"SENT",
		"FAILED",
		"NEEDS_REAPPROVAL",
		"CANCELLED",
		"REJECTED",
		"SUPERSEDED",
		"EXPIRED",
	];
	for (const state of ["APPROVED", ...states]) {
		if (state !== "APPROVED")
			resignItem(f, item.id, (payload) =>
				Object.assign(payload, {
					state,
					stateReason: state === "NEEDS_REAPPROVAL" ? "missed" : null,
				}),
			);
		const before = everything(f);
		expect(expireNativeOutboxPending(f.target, item.id), state).toBe(false);
		expect(readPendingExpiryPage(f.target, f.time.wall).ids, state).toEqual([]);
		expect(everything(f), state).toEqual(before);
	}
});

it("refuses a damaged item, approval, lock or draft, a wrong id and a wrong target", async () => {
	const f = await setup(),
		other = await setup(),
		p = proposal(f, { requiredApprovals: 2 }),
		{ target } = f;
	await approveOnce(f, p.id);
	setWall(f, p.record.expiresAt);
	const before = everything(f),
		refuses = (receiver: unknown, id: unknown, name?: string) =>
			expect(() => expireNativeOutboxPending(receiver, id as string), name).toThrow(
				code("PROPOSAL_STALE"),
			);
	for (const table of ["outbox", "approvals", "native_draft_locks", "native_drafts"]) {
		const row = f.native.store.read((db) =>
			db.get<{ mac: string }>(`SELECT mac FROM main.${table}`),
		);
		sql(f, `UPDATE main.${table} SET mac=?`, "0".repeat(64));
		const damaged = everything(f);
		refuses(target, p.id, table);
		expect(everything(f), table).toEqual(damaged);
		sql(f, `UPDATE main.${table} SET mac=?`, row?.mac ?? null);
	}
	for (const id of ["not-an-id", "", undefined, null, 1, {}]) refuses(target, id);
	let effects = 0;
	const effect = () => effects++;
	for (const receiver of [
		undefined,
		null,
		{},
		{ ...target },
		new Proxy(target, { get: effect }),
		Object.create(NativeOutboxProposals.prototype),
	]) {
		refuses(receiver, p.id);
		expect(() => readPendingExpiryPage(receiver, f.time.wall)).toThrow(code("SCHEDULER_STORE"));
	}
	expect(expireNativeOutboxPending(other.target, p.id)).toBe(false);
	expect(everything(f)).toEqual(before);
	// Methods that somebody puts on the instance later are never called.
	for (const name of ["write", "expirePending"])
		Object.defineProperty(target, name, { value: effect, configurable: true });
	expect(readPendingExpiryPage(target, f.time.wall).ids).toEqual([p.id]);
	expect(expireNativeOutboxPending(target, p.id)).toBe(true);
	expect(effects).toBe(0);
	target.destroy();
	refuses(target, p.id);
	expect(() => readPendingExpiryPage(target, f.time.wall)).toThrow(code("SCHEDULER_STORE"));
});

it("finds overdue proposals page by page and goes on after damaged ones", {
	timeout: 120_000,
}, async () => {
	const f = await setup(),
		waiting = proposal(f),
		expiresAt = f.time.wall + 60_000,
		ids = manySends(f, 102, { expiresAt }).ids.sort(),
		page = (after?: string | null, now = expiresAt) => readPendingExpiryPage(f.target, now, after),
		damage = (id: string | undefined, payload: string) =>
			sql(f, `UPDATE main.outbox SET payload=${payload} WHERE id=?`, id ?? null);
	setWall(f, expiresAt);
	expect(page(null, expiresAt - 1)).toEqual({ ids: [], nextCursor: null });
	expect(page()).toEqual({ ids: ids.slice(0, 100), nextCursor: ids[99] });
	expect(page(ids[99])).toEqual({ ids: ids.slice(100), nextCursor: null });
	expect(page(ids[1])).toEqual({ ids: ids.slice(2), nextCursor: ids[101] });
	expect(page(ids[101])).toEqual({ ids: [], nextCursor: null });
	damage(ids[0], "'{'");
	damage(ids[1], "json_set(payload,'$.expiresAt','soon')");
	damage(ids[100], "json_remove(payload,'$.expiresAt')");
	const refused: string[] = [];
	let after: string | null = null,
		expired = 0;
	do {
		const { ids: found, nextCursor } = page(after);
		for (const id of found)
			try {
				if (expireNativeOutboxPending(f.target, id)) expired++;
			} catch {
				refused.push(id);
			}
		after = nextCursor;
	} while (after !== null);
	expect({ expired, refused }).toEqual({ expired: 99, refused: [ids[0], ids[1], ids[100]] });
	expect(page().ids).toEqual(refused);
	expect(itemRow(f, waiting.id).state).toBe("PENDING_APPROVAL");
	for (const now of [undefined, null, "1", -1, 0.5, Number.NaN, 2 ** 53])
		expect(() => readPendingExpiryPage(f.target, now as number), String(now)).toThrow(
			code("INVALID_INPUT"),
		);
	for (const cursor of ["", "not-an-id", 1, {}])
		expect(() => page(cursor as string), String(cursor)).toThrow(code("INVALID_INPUT"));
});
