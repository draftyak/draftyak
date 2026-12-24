import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkScope } from "../../src/jobs/database.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const { closeFixture, envelope, fixture, issue, native, proposal } = await import(
	"../identity/challenges-fixture.ts"
);
const {
	approvalRows,
	approve,
	claim,
	everything,
	itemRow,
	refusal,
	resignItem,
	setWall,
	version,
	withFault,
} = await import("./claim-fixture.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const {
	expireNativeOutboxMissed,
	expireNativeOutboxPendingForRestoreInTransaction,
	NATIVE_OUTBOX_VOID_REASONS,
	NativeOutboxProposals,
	resetNativeOutboxProposalsForRestoreInTransaction,
	voidNativeOutboxTarget,
} = await import("../../src/outbox/propose.ts");
const { NativeApprovalRestore, resetNativeApprovalStorageForRestoreInTransaction } = await import(
	"../../src/outbox/restore-approvals.ts"
);
const { claimApprovedSend, readSendClaim } = await import("../../src/outbox/verifier.ts");
const { ApprovalRows } = await import("../../src/outbox/verifier-rows.ts");
const { voidNativeOutboxItem, voidNativeOutboxItems } = await import("../../src/outbox/void.ts");

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Proposal = ReturnType<typeof proposal>;
type Selector = Parameters<typeof voidNativeOutboxItems>[3];
type Work<T> = (tx: SqlTransaction, scope: WorkScope) => T;
const openStates = ["PENDING_APPROVAL", "APPROVED", "SCHEDULED", "RETRY_WAIT"] as const;
const fixtures: Fixture[] = [];
async function setup(): Promise<Fixture> {
	const f = await fixture();
	fixtures.push(f);
	return f;
}
afterEach(async () => {
	for (const f of fixtures.splice(0)) await closeFixture(f);
});

const later = (f: Fixture): void => setWall(f, f.time.wall + 1_000);
const stored = (f: Fixture, id: string) => f.target.write((tx) => f.target.get(tx, id));
/** Gives one approval with the device's PIN. */
async function approveOnce(f: Fixture, id: string): Promise<void> {
	const challenge = issue(f, id);
	await f.challenges.accept(f.device.peer, challenge.kind, envelope(f, challenge));
}
/** One item in this state. A pending one has the first of the two approvals that it needs. */
async function open(
	f: Fixture,
	state: (typeof openStates)[number],
	options: Parameters<typeof proposal>[1] = {},
): Promise<Pick<Proposal, "id" | "binding">> {
	if (state === "PENDING_APPROVAL") {
		const p = proposal(f, { ...options, requiredApprovals: 2 });
		await approveOnce(f, p.id);
		return p;
	}
	const item = await approve(f, state === "SCHEDULED" ? "at" : "now", options);
	if (state === "RETRY_WAIT") {
		claim(f, item.input);
		// Nothing retries yet, so only a rewritten row can be in this state.
		resignItem(f, item.id, (payload) => Object.assign(payload, { state }));
	}
	return item;
}
/** What the work did, as seen inside its write, which is then undone. */
function undone<T>(f: Fixture, work: Work<T>): T {
	const seen: T[] = [];
	expect(() =>
		f.target.write((tx, scope) => {
			seen.push(work(tx, scope));
			throw new Error("DYTEST undo");
		}),
	).toThrow();
	if (seen.length !== 1) throw new Error("DYTEST work refused");
	return seen[0] as T;
}
/** The code of a refusal that the caller catches. Nothing of that write may commit then. */
function refused(f: Fixture, work: Work<unknown>): unknown {
	const before = everything(f);
	let failure: unknown;
	expect(() =>
		f.target.write((tx, scope) => {
			tx.run("UPDATE main.approval_pins SET failures=failures+1");
			try {
				work(tx, scope);
			} catch (error) {
				failure = error;
			}
		}),
	).toThrow();
	expect(everything(f)).toEqual(before);
	return (failure as { code?: unknown } | undefined)?.code;
}
const heads = (f: Fixture) =>
	f.native.store.read((db) => ({
		audit: db.get<{ n: number }>("SELECT audit_seq AS n FROM main.audit_meta")?.n ?? 0,
		events: db.get<{ n: number }>("SELECT last_seq AS n FROM main.event_meta")?.n ?? 0,
	}));
/** One item with everything that belongs to it, and what the log and the events gained. */
function look(
	f: Fixture,
	tx: SqlTransaction,
	item: Pick<Proposal, "id" | "binding">,
	from: ReturnType<typeof heads>,
) {
	const { draft, lockId } = f.revisions.currentInTransaction(tx, item.binding);
	return {
		item: f.target.get(tx, item.id),
		draft: { state: draft.state, lockId },
		lock: tx.get<{ status: string }>(
			"SELECT json_extract(payload,'$.status') AS status FROM main.native_draft_locks WHERE outbox_id=?",
			[item.id],
		)?.status,
		approvals: tx.all(
			"SELECT consumed_at,voided_at,void_reason FROM main.approvals WHERE outbox_id=? ORDER BY id",
			[item.id],
		),
		audit: tx.all("SELECT action,at,actor_kind FROM main.audit_events WHERE seq>? ORDER BY seq", [
			from.audit,
		]),
		events: tx.all("SELECT account_id,kind,ids FROM main.events WHERE seq>? ORDER BY seq", [
			from.events,
		]),
	};
}
const states = (f: Fixture, ids: readonly string[]) => ids.map((id) => itemRow(f, id).state);

describe.each(openStates)("stopping an item in %s", (state) => {
	it("ends it, its approvals and its lock for every reason, or nothing when a step fails", async () => {
		const f = await setup(),
			item = await open(f, state),
			used = state === "RETRY_WAIT",
			approved = approvalRows(f, item.id),
			record = stored(f, item.id);
		expect(record?.state).toBe(state);
		expect(approved).toMatchObject([{ consumed_at: used ? f.time.wall : null, voided_at: null }]);
		later(f);
		const before = everything(f),
			head = heads(f),
			at = f.time.wall,
			stopped = (reason: string) => ({
				item: { ...record, state: "NEEDS_REAPPROVAL", stateReason: reason, updatedAt: at },
				draft: { state: "open", lockId: null },
				lock: used ? "consumed" : "released",
				approvals: used
					? [{ consumed_at: approved[0]?.consumed_at, voided_at: null, void_reason: null }]
					: [{ consumed_at: null, voided_at: at, void_reason: reason }],
				audit: (used
					? ["draft.returned", "outbox.voided"]
					: ["approval.lapsed", "draft.freeze_released", "draft.unlocked", "outbox.voided"]
				).map((action) => ({ action, at, actor_kind: "hub" })),
				events: [
					{
						account_id: item.binding.accountId,
						kind: "outbox.changed",
						ids: canonicalize([item.id]),
					},
				],
			});
		for (const reason of NATIVE_OUTBOX_VOID_REASONS) {
			const seen = undone(f, (tx, scope) => ({
				changed: voidNativeOutboxItem(f.target, tx, scope, item.id, reason),
				...look(f, tx, item, head),
			}));
			expect(seen, reason).toEqual({ changed: true, ...stopped(reason) });
			expect(everything(f), reason).toEqual(before);
		}
		const stop: Work<boolean> = (tx, scope) =>
			voidNativeOutboxItem(f.target, tx, scope, item.id, "policy");
		for (const [table, event, action] of [
			...(used
				? ([["audit_events", "INSERT", "draft.returned"]] as const)
				: ([
						["audit_events", "INSERT", "approval.lapsed"],
						["approvals", "UPDATE"],
						["audit_events", "INSERT", "draft.freeze_released"],
						["native_draft_locks", "UPDATE"],
						["audit_events", "INSERT", "draft.unlocked"],
					] as const)),
			["native_drafts", "UPDATE"],
			["audit_events", "INSERT", "outbox.voided"],
			["outbox", "UPDATE"],
			["events", "INSERT"],
		] as const)
			withFault(f, `${event} ON ${table}${action ? ` WHEN NEW.action='${action}'` : ""}`, () =>
				expect(refused(f, stop), `${table} ${action}`).toBe("PROPOSAL_STALE"),
			);
		expect(f.target.write(stop)).toBe(true);
		expect(f.target.write((tx) => look(f, tx, item, head))).toEqual(stopped("policy"));
		f.native.store.read((db) => f.native.audit.verify(db));
	});
});

describe("a stopped item", () => {
	it("cannot be approved, claimed, missed or stopped again", async () => {
		const f = await setup(),
			approved = await approve(f, "at"),
			pending = proposal(f),
			challenge = issue(f, pending.id),
			items = [pending.id, approved.id];
		for (const id of items)
			expect(
				f.target.write((tx, scope) =>
					voidNativeOutboxItem(f.target, tx, scope, id, "channel_changed"),
				),
			).toBe(true);
		await expect(
			f.challenges.accept(f.device.peer, challenge.kind, envelope(f, challenge)),
		).rejects.toMatchObject({ code: "STALE" });
		expect(() => issue(f, pending.id)).toThrow(expect.objectContaining({ code: "STALE" }));
		expect(refusal(f, approved.input)).toBe("STALE");
		expect(refusal(f, { ...approved.input, version: version(f, approved.id) })).toBe("STALE");
		const before = everything(f);
		setWall(f, approved.deliverBy + 1);
		for (const id of items) {
			expect(expireNativeOutboxMissed(f.target, id)).toBe(false);
			for (const reason of NATIVE_OUTBOX_VOID_REASONS)
				expect(
					f.target.write((tx, scope) => voidNativeOutboxItem(f.target, tx, scope, id, reason)),
				).toBe(false);
		}
		expect(everything(f)).toEqual(before);
	});

	it("gives its draft back for an edit and a new proposal, which the old approval never joins", async () => {
		const f = await setup(),
			p = proposal(f);
		await approveOnce(f, p.id);
		const old = stored(f, p.id);
		expect(old?.state).toBe("APPROVED");
		f.target.write((tx, scope) => voidNativeOutboxItem(f.target, tx, scope, p.id, "new_reply"));
		const next = f.target.appendRevision(f.device.peer, {
				...p.binding,
				expectedRev: 1,
				content: { ...p.current.revision.content, body: "DYTEST answer to the new reply" },
				flags: [],
				author: { kind: "owner", id: native.owner(f.native) },
			}),
			again = (rev: typeof next) => ({
				...p.input,
				expectedRev: rev.revision.rev,
				snapshot: {
					...p.input.snapshot,
					outbox: newId(f.time.wall),
					body: { ...p.input.snapshot.body, text: rev.revision.content.body },
					source: { draft: p.binding.draftId, rev: rev.revision.rev, authors: rev.authors },
				},
			}),
			{ id } = f.target.propose(f.device.peer, again(next));
		expect(stored(f, id)).toMatchObject({ state: "PENDING_APPROVAL", rev: 2 });
		expect(approvalRows(f, id)).toEqual([]);
		expect(refusal(f, { outboxId: id, version: version(f, id), accountGeneration: 1 })).toBe(
			"STALE",
		);
		await approveOnce(f, id);
		expect(stored(f, id)?.sealedApprovals?.approvalIds).toEqual(
			approvalRows(f, id).map((row) => row.id),
		);
		expect(approvalRows(f, p.id)).toMatchObject([{ void_reason: "new_reply" }]);
		expect(stored(f, p.id)?.state).toBe("NEEDS_REAPPROVAL");
	});

	it("leaves nothing to a restore, which still stops the rest", async () => {
		const f = await setup(),
			stopped = [
				await open(f, "PENDING_APPROVAL"),
				await open(f, "SCHEDULED"),
				await open(f, "RETRY_WAIT"),
			],
			rest = await open(f, "APPROVED");
		for (const { id } of stopped)
			f.target.write((tx, scope) => voidNativeOutboxItem(f.target, tx, scope, id, "policy"));
		const before = stopped.map(({ id }) => [itemRow(f, id), approvalRows(f, id)]),
			restore = new NativeApprovalRestore(f.native.store, f.native.audit, f.native.key, f.clock);
		expect(
			f.native.store.write((tx) => [
				expireNativeOutboxPendingForRestoreInTransaction(f.target, tx),
				resetNativeOutboxProposalsForRestoreInTransaction(f.target, tx),
				resetNativeApprovalStorageForRestoreInTransaction(restore, tx),
			]),
		).toEqual([0, 1, 1]);
		expect(stopped.map(({ id }) => [itemRow(f, id), approvalRows(f, id)])).toEqual(before);
		expect(stored(f, rest.id)).toMatchObject({ stateReason: "restored" });
	});
});

describe("stopping against a claim", () => {
	it("lets only the first one through, also inside one write", async () => {
		const f = await setup(),
			claimed = await approve(f, "now"),
			stopped = await approve(f, "at"),
			stop =
				(id: string): Work<boolean> =>
				(tx, scope) =>
					voidNativeOutboxItem(f.target, tx, scope, id, "credential_lost");
		// The claim comes first: the item stays claimed, and the handle still says so.
		const facts = undone(f, (tx, scope) => {
			const handle = claimApprovedSend(f.verifier, tx, scope, claimed.input),
				changed = stop(claimed.id)(tx, scope);
			return { changed, state: readSendClaim(f.verifier, tx, scope, handle).item.state };
		});
		expect(facts).toEqual({ changed: false, state: "SENDING" });
		// The stop comes first: the claim refuses, and with it the whole write.
		expect(
			refused(f, (tx, scope) => {
				stop(stopped.id)(tx, scope);
				claimApprovedSend(f.verifier, tx, scope, stopped.input);
			}),
		).toBe("STALE");
		expect(f.target.write(stop(stopped.id))).toBe(true);
		expect(refusal(f, stopped.input)).toBe("STALE");
		claim(f, claimed.input);
		expect(states(f, [claimed.id, stopped.id])).toEqual(["SENDING", "NEEDS_REAPPROVAL"]);
	});

	it("never touches an item that is under way, uncertain or finished", async () => {
		const f = await setup(),
			item = await approve(f, "now");
		claim(f, item.input);
		for (const state of [
			"SENDING",
			"UNKNOWN",
			"SENT",
			"FAILED",
			"NEEDS_REAPPROVAL",
			"CANCELLED",
			"REJECTED",
			"SUPERSEDED",
			"EXPIRED",
		]) {
			resignItem(f, item.id, (payload) =>
				Object.assign(payload, {
					state,
					stateReason: state === "NEEDS_REAPPROVAL" ? "not_found" : null,
				}),
			);
			const before = everything(f);
			expect(
				f.target.write((tx, scope) => [
					voidNativeOutboxItem(f.target, tx, scope, item.id, "policy"),
					voidNativeOutboxItems(
						f.target,
						tx,
						scope,
						{ accountId: item.binding.accountId },
						"policy",
					),
					voidNativeOutboxItems(f.target, tx, scope, { deviceId: native.idOf(f.device) }, "policy"),
				]),
				state,
			).toEqual([false, { voided: 0, more: false }, { voided: 0, more: false }]);
			expect(everything(f), state).toEqual(before);
		}
	});
});

it("refuses a wrong reason, item, transaction, scope or target, and that write never commits", async () => {
	const f = await setup(),
		other = await setup(),
		item = await approve(f, "now"),
		finished = await approve(f, "now"),
		{ accountId } = item.binding,
		{ target } = f;
	f.target.write((tx, scope) => voidNativeOutboxItem(target, tx, scope, finished.id, "policy"));
	for (const reason of ["missed", "restored", "not_found", "POLICY", "", undefined, null, {}]) {
		const wrong = reason as never;
		for (const { id } of [item, finished])
			expect(
				refused(f, (tx, scope) => voidNativeOutboxItem(target, tx, scope, id, wrong)),
				String(reason),
			).toBe("PROPOSAL_STALE");
		expect(
			refused(f, (tx, scope) => voidNativeOutboxTarget(target, tx, scope, item.id, wrong)),
			String(reason),
		).toBe("PROPOSAL_STALE");
		expect(
			refused(f, (tx, scope) =>
				voidNativeOutboxItems(target, tx, scope, { accountId: newId(f.time.wall) }, wrong),
			),
			String(reason),
		).toBe("PROPOSAL_STALE");
	}
	for (const id of [newId(f.time.wall), "not-an-id", undefined])
		expect(
			refused(f, (tx, scope) => voidNativeOutboxItem(target, tx, scope, id as never, "policy")),
		).toBe("PROPOSAL_STALE");
	let effects = 0;
	for (const selector of [
		undefined,
		{},
		{ accountId, deviceId: native.idOf(f.device) },
		{ accountId: "not-an-id" },
		{ userId: native.owner(f.native) },
		{ toString: accountId },
		new Proxy({ accountId }, { get: () => effects++ }),
		Object.defineProperty({}, "accountId", { enumerable: true, get: () => effects++ }),
	])
		expect(
			refused(f, (tx, scope) =>
				voidNativeOutboxItems(target, tx, scope, selector as unknown as Selector, "policy"),
			),
		).toBe("PROPOSAL_STALE");
	expect(effects).toBe(0);
	const calls: ((target: unknown, ...write: Parameters<Work<unknown>>) => unknown)[] = [
		(target, tx, scope) => voidNativeOutboxItem(target, tx, scope, item.id, "policy"),
		(target, tx, scope) => voidNativeOutboxItems(target, tx, scope, { accountId }, "policy"),
	];
	for (const call of calls) {
		// The transaction of the write with another scope, and its scope with another transaction.
		expect(refused(f, (tx) => call(target, tx, { sql: tx }))).toBe("PROPOSAL_STALE");
		expect(refused(f, (tx, scope) => call(target, { ...tx }, scope))).toBe("PROPOSAL_STALE");
		// A target that is not this write's own has no authority over it: nothing happens at all.
		for (const wrong of [
			undefined,
			{},
			{ ...target },
			new Proxy(target, {}),
			Object.create(NativeOutboxProposals.prototype),
			other.target,
		]) {
			const before = everything(f);
			f.target.write((tx, scope) => {
				let code: unknown;
				try {
					call(wrong, tx, scope);
				} catch (error) {
					({ code } = error as { code: unknown });
				}
				if (code !== "PROPOSAL_STALE") throw new Error("DYTEST wrong target accepted");
			});
			expect(everything(f)).toEqual(before);
		}
	}
	const ended = f.target.write((tx, scope) => ({ tx, scope }));
	for (const call of calls)
		expect(() => call(target, ended.tx, ended.scope)).toThrow(
			expect.objectContaining({ code: "PROPOSAL_STALE" }),
		);
	expect(stored(f, item.id)?.state).toBe("APPROVED");
	target.destroy();
	for (const call of calls)
		expect(() => call(target, ended.tx, ended.scope)).toThrow(
			expect.objectContaining({ code: "PROPOSAL_STALE" }),
		);
});

it("refuses a damaged item, approval, lock or draft and leaves all of it as it is", async () => {
	const f = await setup(),
		item = await approve(f, "at"),
		{ accountId } = item.binding;
	for (const table of ["outbox", "approvals", "native_draft_locks", "native_drafts"]) {
		const sign = (mac: string | undefined) =>
				f.native.store.write((tx) => tx.run(`UPDATE main.${table} SET mac=?`, [mac ?? null])),
			row = f.native.store.read((db) => db.get<{ mac: string }>(`SELECT mac FROM main.${table}`));
		sign("0".repeat(64));
		expect(
			refused(f, (tx, scope) => voidNativeOutboxItem(f.target, tx, scope, item.id, "policy")),
			table,
		).toBe("PROPOSAL_STALE");
		expect(
			refused(f, (tx, scope) =>
				voidNativeOutboxItems(f.target, tx, scope, { accountId }, "policy"),
			),
			table,
		).toBe("PROPOSAL_STALE");
		sign(row?.mac);
	}
	expect(
		f.target.write((tx, scope) => voidNativeOutboxItem(f.target, tx, scope, item.id, "policy")),
	).toBe(true);
});

describe("an item that ends in another way", () => {
	it("leaves no live approval when it is missed", async () => {
		const f = await setup();
		for (const kind of ["now", "at"] as const) {
			const item = await approve(f, kind);
			setWall(f, item.deliverBy + 1);
			expect(expireNativeOutboxMissed(f.target, item.id)).toBe(true);
			expect(stored(f, item.id)).toMatchObject({ stateReason: "missed", updatedAt: f.time.wall });
			expect(approvalRows(f, item.id)).toMatchObject([
				{ consumed_at: null, voided_at: f.time.wall, void_reason: "missed" },
			]);
		}
	});

	it("leaves no live approval when a newer proposal or an edit replaces it", async () => {
		const f = await setup(),
			p = proposal(f, { requiredApprovals: 2 });
		await approveOnce(f, p.id);
		const { id } = f.target.propose(f.device.peer, {
			...p.input,
			snapshot: { ...p.input.snapshot, outbox: newId(f.time.wall) },
		});
		await approveOnce(f, id);
		expect(states(f, [p.id, id])).toEqual(["SUPERSEDED", "PENDING_APPROVAL"]);
		expect(approvalRows(f, p.id)).toMatchObject([{ voided_at: f.time.wall }]);
		expect(approvalRows(f, id)).toMatchObject([{ voided_at: null }]);
		f.target.appendRevision(f.device.peer, {
			...p.binding,
			expectedRev: 1,
			content: { ...p.current.revision.content, body: "DYTEST edit" },
			flags: [],
			author: { kind: "owner", id: native.owner(f.native) },
		});
		expect(states(f, [p.id, id])).toEqual(["SUPERSEDED", "SUPERSEDED"]);
		expect([p.id, id].map((old) => approvalRows(f, old)[0]?.void_reason)).toEqual([
			"policy",
			"policy",
		]);
	});
});

/** Proposes many sends of one account in one write. They differ only in their draft. */
function manySends(f: Fixture, count: number): { accountId: string; ids: string[] } {
	const { providers } = f,
		first = f.candidate();
	if (!providers) throw new Error("DYTEST providers missing");
	const target = f.replaceTarget({
			facts: (tx, _binding, current) => providers.facts(tx, first.binding, current),
			flags: providers.flags,
		}),
		drafts = f.native.store.write((tx) =>
			Array.from({ length: count }, () => {
				const binding = { ...first.binding, draftId: newId(f.time.wall) };
				return {
					binding,
					draft: f.revisions.createInTransaction(tx, {
						...binding,
						content: first.current.revision.content,
						flags: [],
						author: { kind: "owner", id: native.owner(f.native) },
					}),
				};
			}),
		);
	return {
		accountId: first.binding.accountId,
		ids: target.write((_tx, scope) =>
			drafts.map(
				({ binding, draft }) =>
					target.proposeInTransaction(scope, f.device.peer, {
						...first.input,
						binding,
						snapshot: {
							...first.input.snapshot,
							outbox: newId(f.time.wall),
							source: { draft: binding.draftId, rev: draft.revision.rev, authors: draft.authors },
						},
					}).id,
			),
		),
	};
}

/** A second device of the owner, copied from the first one with keys of its own. */
function secondDevice(f: Fixture): string {
	const id = newId(f.time.wall);
	f.native.store.write((tx) =>
		tx.run(
			`INSERT INTO main.devices SELECT ?,user_id,role,name,?,substr(approval_key,1,36)||substr(approval_key,38)||'A',
 key_class,claim_window,paired_epoch,paired_at,capabilities,confirmed_epoch,confirmed_via,confirmed_preset,confirmed_by,confirmed_at,revoked_at
 FROM main.devices`,
			[id, "0".repeat(64)],
		),
	);
	return id;
}

describe("stopping many items", () => {
	it("stops 250 items of an account in pages, in one write or in several", {
		timeout: 120_000,
	}, async () => {
		const f = await setup(),
			{ accountId } = proposal(f).binding,
			many = manySends(f, 250),
			page: Work<ReturnType<typeof voidNativeOutboxItems>> = (tx, scope) =>
				voidNativeOutboxItems(
					f.target,
					tx,
					scope,
					{ accountId: many.accountId },
					"credential_lost",
				),
			left = (tx: SqlTransaction) =>
				tx.all<{ account_id: string; n: number }>(
					"SELECT account_id,count(*) AS n FROM main.outbox WHERE state='PENDING_APPROVAL' GROUP BY account_id",
				);
		expect(
			undone(f, (tx, scope) => ({
				pages: [page(tx, scope), page(tx, scope), page(tx, scope), page(tx, scope)],
				left: left(tx),
			})),
		).toEqual({
			pages: [
				{ voided: 100, more: true },
				{ voided: 100, more: true },
				{ voided: 50, more: false },
				{ voided: 0, more: false },
			],
			left: [{ account_id: accountId, n: 1 }],
		});
		f.target.write((tx, scope) => {
			for (const id of many.ids.slice(0, 50))
				voidNativeOutboxItem(f.target, tx, scope, id, "policy");
		});
		// Exactly two pages are left, so the second one already knows that it is the last.
		expect(f.target.write(page)).toEqual({ voided: 100, more: true });
		expect(f.target.write(page)).toEqual({ voided: 100, more: false });
		expect(f.native.store.write(left)).toEqual([{ account_id: accountId, n: 1 }]);
		expect(new Set(states(f, many.ids))).toEqual(new Set(["NEEDS_REAPPROVAL"]));
	});

	it("finds exactly the open items of an account, a plugin instance or an approving device", async () => {
		const f = await setup(),
			plugin = newId(f.time.wall),
			otherPlugin = newId(f.time.wall),
			on = (pluginInstanceId: string) => ({
				account: (value: Proposal["account"]) => ({ ...value, pluginInstanceId }),
			}),
			approved = await open(f, "APPROVED", on(plugin)),
			waiting = await open(f, "RETRY_WAIT", on(otherPlugin)),
			partly = await open(f, "PENDING_APPROVAL", on(plugin)),
			untouched = proposal(f, on(otherPlugin)),
			sending = await approve(f, "now", on(plugin)),
			second = secondDevice(f),
			elsewhere = proposal(f, { ...on(otherPlugin), requiredApprovals: 2 });
		claim(f, sending.input);
		// The other device gave the first of two approvals here.
		issue(f, elsewhere.id);
		const [given] = approvalRows(f, partly.id);
		f.native.store.write((tx) => {
			const challenge = tx.get<{ id: string }>(
				"SELECT id FROM main.approval_challenges WHERE target_id=?",
				[elsewhere.id],
			);
			if (!given || !challenge) throw new Error("DYTEST approval source missing");
			new ApprovalRows(f.native.store, f.native.audit, f.native.key).insert(
				tx,
				{
					approvalId: newId(f.time.wall),
					outboxId: elsewhere.id,
					challengeId: challenge.id,
					userId: native.owner(f.native),
					deviceId: second,
					hub: f.native.identity.hid,
					epoch: Number(given.epoch),
					contentHash: elsewhere.record.contentHash,
					flagsHash: elsewhere.record.flagsHash,
					flagsAcked: [],
					targetVersion: elsewhere.record.targetVersion,
					iat: f.time.wall,
					notBefore: null,
					deliverBy: f.time.wall + 86_400_000,
					approvedAt: f.time.wall,
				},
				elsewhere.binding.accountId,
				elsewhere.record.dataClass,
			);
		});
		const all = [approved, waiting, partly, untouched, sending, elsewhere],
			before = all.map(({ id }) => itemRow(f, id).state),
			found = (selector: Selector) =>
				undone(f, (tx, scope) => {
					const page = voidNativeOutboxItems(f.target, tx, scope, selector, "approver_revoked"),
						changed = all.filter(({ id }, index) => f.target.get(tx, id)?.state !== before[index]);
					return { ...page, changed };
				});
		for (const [selector, changed] of [
			[{ accountId: approved.binding.accountId }, [approved]],
			[{ accountId: sending.binding.accountId }, []],
			[{ pluginInstanceId: plugin }, [approved, partly]],
			[{ pluginInstanceId: otherPlugin }, [waiting, untouched, elsewhere]],
			[{ deviceId: native.idOf(f.device) }, [approved, waiting, partly]],
			[{ deviceId: second }, [elsewhere]],
			[{ accountId: newId(f.time.wall) }, []],
			[{ pluginInstanceId: newId(f.time.wall) }, []],
			[{ deviceId: newId(f.time.wall) }, []],
		] as const)
			expect(found(selector), Object.keys(selector)[0]).toEqual({
				voided: changed.length,
				more: false,
				changed,
			});
		// An account that is gone still has its row, so its items can be stopped after it.
		f.native.store.write((tx) =>
			tx.run("UPDATE main.accounts SET account_json=NULL WHERE plugin_instance_id=?", [plugin]),
		);
		expect(found({ pluginInstanceId: plugin }).changed).toEqual([approved, partly]);
	});

	it("undoes the whole page when one of its items is damaged", async () => {
		const f = await setup(),
			{ accountId, ids } = manySends(f, 3);
		f.native.store.write((tx) =>
			tx.run("UPDATE main.outbox SET mac=? WHERE id=?", [
				"0".repeat(64),
				[...ids].sort()[2] ?? null,
			]),
		);
		expect(
			refused(f, (tx, scope) =>
				voidNativeOutboxItems(f.target, tx, scope, { accountId }, "plugin_quarantined"),
			),
		).toBe("PROPOSAL_STALE");
		expect(new Set(states(f, ids))).toEqual(new Set(["PENDING_APPROVAL"]));
	});
});
