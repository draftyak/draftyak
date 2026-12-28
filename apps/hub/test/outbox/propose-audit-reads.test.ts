import { afterEach, expect, it, vi } from "vitest";
import { newId } from "../../src/kernel/ids.ts";
import { expireNativeOutboxPending, ProposalError } from "../../src/outbox/propose.ts";
import { openEncrypted } from "../../src/store/open.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { appendForgedRow, watchChainReads } from "../audit/segment-fixture.ts";
import { nativeBinding } from "../store/helpers.ts";
import { type Fixture, fixture, native } from "./propose-fixture.ts";

const fixtures: Fixture[] = [];
async function setup(): Promise<Fixture> {
	const f = await fixture();
	fixtures.push(f);
	return f;
}
afterEach(async () => {
	vi.restoreAllMocks();
	for (const f of fixtures.splice(0)) await f.close();
});

const auditRows = (f: Fixture): number[] =>
	f.native.store.read((db) =>
		db.all<{ seq: number }>("SELECT seq FROM main.audit_events ORDER BY seq").map((row) => row.seq),
	);
/** Proposes scheduled sends that share one account; returns its id. */
function scheduledSends(f: Fixture, count: number): string {
	const providers = f.providers;
	if (!providers) throw new Error("DYTEST providers missing");
	const notBefore = Math.ceil((f.time.wall + 120_000) / 60_000) * 60_000,
		first = f.candidate({
			schedule: {
				kind: "at",
				notBefore,
				zone: "UTC",
				localWallTime: `${new Date(notBefore).toISOString().slice(0, 16)}+00:00`,
				latenessSec: 900,
				holdIfNewInbound: true,
			},
		});
	// The sends differ only in their draft, so the first one's facts hold for all of them.
	f.replaceTarget({
		facts: (tx, _binding, current) => providers.facts(tx, first.binding, current),
		flags: providers.flags,
	});
	f.target.propose(f.device.peer, first.input);
	for (let sends = 1; sends < count; sends++) {
		const binding = { ...first.binding, draftId: newId(f.time.wall) },
			draft = f.native.store.write((tx) =>
				f.revisions.createInTransaction(tx, {
					...binding,
					content: first.current.revision.content,
					flags: [],
					author: { kind: "owner", id: native.owner(f.native) },
				}),
			);
		f.target.propose(f.device.peer, {
			...first.input,
			binding,
			snapshot: {
				...first.input.snapshot,
				outbox: newId(f.time.wall),
				source: { draft: binding.draftId, rev: draft.revision.rev, authors: draft.authors },
			},
		});
	}
	return first.binding.accountId;
}
/** Shifts the oldest audit row's time on another connection, lifting the trigger that forbids it. */
function shiftOldestRow(f: Fixture, by: 1 | -1): void {
	const db = openEncrypted({ filename: f.native.filename, nativeBinding }, f.native.key);
	try {
		const trigger = db
			.prepare("SELECT sql FROM main.sqlite_schema WHERE type='trigger' AND name='audit_no_update'")
			.get() as { sql: string } | undefined;
		if (!trigger) throw new Error("DYTEST audit trigger required");
		db.exec(
			`BEGIN IMMEDIATE; DROP TRIGGER audit_no_update; UPDATE audit_events SET at=at+(${by}) WHERE seq=1; ${trigger.sql}; COMMIT;`,
		);
	} finally {
		db.close();
	}
}

it("reads only the newest audit rows to count twenty scheduled sends", async () => {
	const f = await setup(),
		account = scheduledSends(f, 20),
		rows = auditRows(f),
		reads = watchChainReads();
	expect(f.target.write((tx) => f.target.scheduledCount(tx, account, newId(f.time.wall)))).toBe(20);
	// The last send's check ended at the row before the one that it appended.
	expect(reads).toEqual(rows.slice(-2));
});

it("reads the last checked audit row once in each transaction, however often it reads the outbox", async () => {
	const f = await setup(),
		p = f.proposal(),
		rows = auditRows(f),
		reads = watchChainReads();
	const calls: Record<string, (tx: SqlTransaction) => unknown> = {
		"no read": () => undefined,
		get: (tx) => f.target.get(tx, p.id),
		item: (tx) => f.target.item(tx, p.id),
		draftLocked: (tx) => f.target.draftLocked(tx, p.binding.draftId),
		scheduledCount: (tx) => f.target.scheduledCount(tx, p.binding.accountId, p.id),
	};
	f.target.write(() => undefined);
	expect(reads.splice(0)).toEqual(rows.slice(-2));
	for (const [name, call] of Object.entries(calls)) {
		f.target.write(call);
		expect(reads.splice(0), name).toEqual(rows.slice(-1));
	}
	f.target.write((tx) => {
		for (const call of Object.values(calls)) call(tx);
	});
	expect(reads).toEqual(rows.slice(-1));
});

it("reads each audit row that a re-proposal appends only once", async () => {
	const f = await setup(),
		p = f.proposal(),
		rows = auditRows(f),
		reads = watchChainReads();
	f.target.propose(f.device.peer, {
		...p.input,
		snapshot: { ...p.input.snapshot, outbox: newId(f.time.wall) },
	});
	expect(reads.length).toBeGreaterThan(2);
	expect(reads).toEqual(auditRows(f).slice(rows.length - 2, rows.length - 2 + reads.length));
});

it("reads each audit row that the end of a proposal appends only once", async () => {
	const f = await setup(),
		p = f.proposal(),
		rows = auditRows(f),
		reads = watchChainReads();
	f.time.wall = p.record.expiresAt;
	expect(expireNativeOutboxPending(f.target, p.id)).toBe(true);
	expect(reads.length).toBeGreaterThan(2);
	expect(reads).toEqual(auditRows(f).slice(rows.length - 2, rows.length - 2 + reads.length));
});

it("authenticates a row appended in the transaction before the next outbox read", async () => {
	const f = await setup(),
		p = f.proposal(),
		rows = auditRows(f),
		appended = rows.length + 1,
		reads = watchChainReads();
	f.target.write((tx) => {
		f.native.audit.append(tx, {
			id: newId(f.time.wall),
			at: f.time.wall,
			action: "fixture.foreign_event",
			actor: { kind: "hub", id: null },
			refs: { outbox: p.id },
		});
		f.target.get(tx, p.id);
	});
	expect(reads).toEqual([...rows.slice(-2), appended]);
	const key = f.native.key.derive("audit");
	try {
		expect(() =>
			f.target.write((tx) => {
				appendForgedRow(tx, key);
				f.target.get(tx, p.id);
			}),
		).toThrow(ProposalError);
	} finally {
		key.fill(0);
	}
	expect(auditRows(f)).toEqual([...rows, appended]);
});

it("refuses an altered old audit row in the next transaction and commits nothing", async () => {
	const f = await setup(),
		p = f.proposal(),
		next = f.candidate(),
		rows = auditRows(f);
	expect(f.target.write((tx) => f.target.get(tx, p.id))?.id).toBe(p.id);
	shiftOldestRow(f, 1);
	try {
		expect(() => f.target.write((tx) => f.target.get(tx, p.id))).toThrow(ProposalError);
		expect(() =>
			f.target.write((tx) => f.target.scheduledCount(tx, p.binding.accountId, p.id)),
		).toThrow(ProposalError);
		expect(() => f.target.propose(f.device.peer, next.input)).toThrow(ProposalError);
		expect(auditRows(f)).toEqual(rows);
	} finally {
		shiftOldestRow(f, -1);
	}
	expect(f.target.propose(f.device.peer, next.input).state).toBe("PENDING_APPROVAL");
});
