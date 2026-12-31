import { afterEach, beforeEach, expect, it } from "vitest";
import type { HoldKind, HoldView } from "../../src/outbox/scheduler-ports.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { Fixture } from "../identity/challenges-fixture.ts";

requireLoopbackNetworkGuard();
const { closeFixture, fixture } = await import("../identity/challenges-fixture.ts");
const { manySends } = await import("./claim-fixture.ts");
const { createHoldNotice } = await import("../../src/outbox/hold-notice.ts");
const { EventLog } = await import("../../src/events/log.ts");

const MINUTE = 60_000;
/** A check looks at the messages of the next 15 minutes. */
const AHEAD = 15 * MINUTE;
let f: Fixture;
beforeEach(async () => {
	f = await fixture();
});
afterEach(async () => {
	await closeFixture(f);
});

/** What one run of the hub does about a hold of the account, or of one of its messages. */
function run(
	accountId: string,
	kind: HoldKind = "preflight",
	outboxId: string | null = null,
): () => void {
	const { native, accountDatabase, clock } = f,
		ownerUserId = native.registry.currentState().ownerUserId ?? expect.unreachable(),
		note = createHoldNotice({
			database: accountDatabase,
			audit: native.audit,
			events: new EventLog(accountDatabase, clock.wallMs),
			ownerUserId,
			now: clock.wallMs,
		}),
		hold: HoldView = {
			outboxId,
			accountId,
			kind,
			scope: outboxId === null ? "account" : "item",
			sinceWall: clock.wallMs(),
		};
	return () => note(hold);
}
function set(id: string, change: string): void {
	f.native.store.write((tx) => {
		expect(tx.run(`UPDATE main.outbox SET ${change} WHERE id=?`, [id]).changes).toBe(1);
	});
}
const due = (id: string, notBefore: number): void =>
	set(id, `state='APPROVED',payload=json_set(payload,'$.notBefore',${notBefore})`);
const entries = (): number =>
	f.native.store.read(
		(db) =>
			db.get<{ n: number }>(
				"SELECT count(*) AS n FROM main.audit_events WHERE action LIKE 'outbox.held.%'",
			)?.n ?? 0,
	);

it("tells after a restart whether a hold of an account is a new one, by what it held before", () => {
	const { accountId, ids } = manySends(f, 3),
		[first = "", second = "", third = ""] = ids,
		{ wall } = f.time;
	due(first, wall + MINUTE);
	due(second, wall + AHEAD + 1);
	run(accountId)();
	expect(entries()).toBe(1);
	// The first message still waits, so this is the same hold, whatever else waits now.
	due(third, wall + MINUTE);
	f.time.wall += AHEAD;
	run(accountId)();
	expect(entries()).toBe(1);

	// The two others weren't due then, or came later.
	set(first, "state='NEEDS_REAPPROVAL'");
	set(third, "audit_seq=9007199254740991");
	const next = run(accountId);
	next();
	expect(entries()).toBe(2);
	// By this last entry the second message was due.
	run(accountId)();
	expect(entries()).toBe(2);
	next();
	expect(entries()).toBe(3);
});

it("takes a message that can't say when it is due for one of the held ones", () => {
	const { accountId, ids } = manySends(f, 2),
		[first = "", second = ""] = ids;
	due(first, f.time.wall + 2 * AHEAD);
	set(second, "state='APPROVED',payload='{'");
	run(accountId)();
	run(accountId)();
	expect(entries()).toBe(1);
	set(second, `payload='{"notBefore":null}'`);
	run(accountId)();
	expect(entries()).toBe(1);
	set(second, "state='CANCELLED'");
	run(accountId)();
	expect(entries()).toBe(2);
});

it("enters an account that can't be read once, however far ahead its message is planned", () => {
	const { accountId, ids } = manySends(f, 1),
		[id = ""] = ids;
	due(id, f.time.wall + 2 * AHEAD);
	run(accountId, "data")();
	run(accountId, "data")();
	expect(entries()).toBe(1);
	// No other hold looks that far ahead, so this message wasn't one of those held then.
	run(accountId)();
	run(accountId)();
	expect(entries()).toBe(3);
});

it("enters every reason, and an account beside its message, each of them once", () => {
	const { accountId, ids } = manySends(f, 1),
		[id = ""] = ids;
	due(id, f.time.wall);
	for (let start = 1; start <= 2; start++) {
		run(accountId, "read", id)();
		run(accountId, "data", id)();
		run(accountId, "data")();
		run(accountId)();
		expect(entries()).toBe(4);
	}
});

it("names every waiting message of a held account, in as many events as that takes", () => {
	const { accountId, ids } = manySends(f, 102),
		{ accountDatabase, clock, native } = f,
		events = new EventLog(accountDatabase, clock.wallMs),
		userId = native.registry.currentState().ownerUserId ?? expect.unreachable();
	for (const id of ids.slice(1)) due(id, f.time.wall);
	const { lastSeq: afterSeq } = accountDatabase.write((scope) =>
		events.page(scope, { userId, afterSeq: 0, limit: 1 }),
	);
	run(accountId)();
	const named = accountDatabase
		.write((scope) => events.page(scope, { userId, afterSeq }))
		.events.map((event) => event.ids);
	expect(named.map(({ length }) => length)).toEqual([100, 1]);
	expect(named.flat().sort()).toEqual(ids.slice(1).sort());
	expect(entries()).toBe(1);
});
