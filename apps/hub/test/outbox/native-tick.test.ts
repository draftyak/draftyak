import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TickReason } from "../../src/outbox/scheduler-loop.ts";
import type {
	AccountModes,
	HoldView,
	PreclaimObservation,
} from "../../src/outbox/scheduler-ports.ts";
import type { OutboxTick } from "../../src/outbox/tick.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedItem } from "./claim-fixture.ts";
import type { PortFixture } from "./claim-port-fixture.ts";

requireLoopbackNetworkGuard();
const { proposal } = await import("../identity/challenges-fixture.ts");
const { approvalRows, itemRow, restart, setWall } = await import("./claim-fixture.ts");
const { approved, claimItem, credential, credentialOf, portFixture } = await import(
	"./claim-port-fixture.ts"
);
const { advance, finish } = await import("./settle-fixture.ts");
const { observe } = await import("./scheduler-fixture.ts");
const { createSendClaims } = await import("../../src/outbox/claim.ts");
const { nativeTickPorts } = await import("../../src/outbox/native-tick.ts");
const { SchedulerLoop } = await import("../../src/outbox/scheduler-loop.ts");
const { createOutboxTick } = await import("../../src/outbox/tick.ts");

const SECOND = 1_000;
const MINUTE = 60_000;
const opened: PortFixture[] = [];
afterEach(async () => {
	for (const p of opened.splice(0)) await p.close();
});
async function setup(): Promise<PortFixture> {
	const p = await portFixture();
	opened.push(p);
	return p;
}

interface Scheduler {
	readonly body: OutboxTick;
	/** The accounts that were checked ahead, the items that were looked up and those that were sent. */
	readonly checks: string[];
	readonly reads: string[];
	readonly sent: string[];
	readonly told: HoldView[];
	readonly errors: string[];
	/** Changes what the provider reports. */
	readonly observed: Partial<PreclaimObservation>;
	tick(reason?: TickReason): Promise<number>;
	/** Runs ticks as they ask for the next one, until this much time has passed. */
	run(ms: number): Promise<void>;
}
/** The hub's own outbox and claim. The provider and the executor are made up. */
function scheduler(
	p: PortFixture,
	port = p.port,
	modes?: Parameters<typeof nativeTickPorts>[2],
): Scheduler {
	const { f, options } = p;
	const { clock, time } = f;
	const sends = { f, vault: options.vault, storage: options.attempts };
	const s = {
		checks: [] as string[],
		reads: [] as string[],
		sent: [] as string[],
		told: [] as HoldView[],
		errors: [] as string[],
		observed: {} as Partial<PreclaimObservation>,
	};
	const date = (readId: string, accountId: string) => {
		const { wall, mono } = time;
		const times = { requestWall: wall, requestMono: mono, responseWall: wall, responseMono: mono };
		return observe(wall, times, readId, accountId);
	};
	const hooks = {
		preflight: async ({ readId, accountId }: { readId: string; accountId: string }) => {
			s.checks.push(accountId);
			return { ok: true as const, date: date(readId, accountId) };
		},
		preclaim: async (target: { readId: string; accountId: string; outboxId: string }) => {
			s.reads.push(target.outboxId);
			return {
				date: date(target.readId, target.accountId),
				complete: true,
				facts: "unchanged" as const,
				newestInbound: null,
				...s.observed,
			};
		},
	};
	const body = createOutboxTick({
		clock,
		gate: { state: () => "running" },
		channels: { email: hooks, chat: hooks },
		...nativeTickPorts(f.target, clock, modes),
		executor: {
			async execute({ claim }, signal) {
				const result = await port.claim(claim, signal);
				if (result.kind !== "claimed") return result;
				advance(sends, claim.outboxId, "REDEEMED", "SENDING");
				s.sent.push(claim.outboxId);
				finish(sends, claim.outboxId, "SENT");
				return { kind: "ended" };
			},
			pacingReleaseMono: () => undefined,
		},
		wake: () => {},
		onHold: (hold) => {
			s.told.push(hold);
		},
		onError: (code) => {
			s.errors.push(code);
		},
	});
	const tick = async (reason: TickReason = "timer") =>
		body.tick({
			reason,
			now: { wall: time.wall, mono: time.mono },
			signal: new AbortController().signal,
		});
	return {
		...s,
		body,
		tick,
		async run(ms) {
			for (const end = time.wall + ms; time.wall < end; ) {
				const wait = await tick();
				setWall(f, Math.min(end, time.wall + Math.max(wait, SECOND)));
			}
		},
	};
}

const stateOf = ({ f }: PortFixture, id: string) => {
	const record = f.target.write((tx) => f.target.get(tx, id));
	return [record?.state, record?.stateReason ?? null];
};
const draftOf = ({ f }: PortFixture, { binding }: ApprovedItem) => {
	const { draft, lockId } = f.revisions.current(binding);
	return { state: draft.state, locked: lockId !== null };
};
const kinds = (body: OutboxTick) =>
	body.holds().map(({ kind, scope, outboxId }) => [kind, scope, outboxId]);
/** The channels say that every account of theirs may only read. */
const readOnly = () => {
	const mode = vi.fn<AccountModes["mode"]>().mockReturnValue("read_only");
	return { mode, modes: { email: { mode }, chat: { mode } } };
};
/** How often the log says so; it is checked as a whole. */
const logged = ({ f }: PortFixture, action: string): number =>
	f.native.store.read((db) => {
		f.native.audit.verify(db);
		return db.all("SELECT seq FROM main.audit_events WHERE action=?", [action]).length;
	});

describe("a due item of the hub's own outbox", () => {
	it.each([
		["at", "email"],
		["now", "email"],
		["at", "chat"],
	] as const)("is claimed once and ends as sent (%s, %s)", async (kind, channel) => {
		const p = await setup();
		const item = await approved(p, kind, channel);
		const s = scheduler(p);
		await s.tick("start");
		await s.tick();
		expect(s.sent).toEqual([item.id]);
		expect(stateOf(p, item.id)).toEqual(["SENT", null]);
		expect(draftOf(p, item)).toEqual({ state: "sent", locked: false });
		const { accountId } = item.binding;
		expect([s.checks, s.reads]).toEqual(kind === "at" ? [[accountId], [item.id]] : [[], []]);
		expect([s.told, s.errors, s.body.nextDue()]).toEqual([[], [], null]);
		expect(logged(p, "outbox.claimed")).toBe(1);
	});

	it.each([
		["new_reply", "email", (wall: number) => ({ newestInbound: String(wall) })],
		["channel_changed", "chat", () => ({ facts: "changed" as const })],
	] as const)(
		"needs a new approval after a change that its read finds (%s)",
		async (reason, channel, change) => {
			const p = await setup();
			const item = await approved(p, "at", channel);
			const s = scheduler(p);
			Object.assign(s.observed, change(p.f.time.wall));
			await s.tick("start");
			expect(stateOf(p, item.id)).toEqual(["NEEDS_REAPPROVAL", reason]);
			expect(draftOf(p, item)).toEqual({ state: "open", locked: false });
			expect(s.reads).toEqual([item.id]);
			expect([s.sent, s.told, s.errors, s.body.holds()]).toEqual([[], [], [], []]);
		},
	);

	it("needs a new approval after a reply that only its claim finds", async () => {
		const p = await setup();
		const { f, options } = p;
		const { providers } = f;
		if (!providers) throw new Error("DYTEST providers missing");
		let newest: number | undefined;
		const { verifier, challenges } = restart(f, {
			...providers,
			facts: (...args) => {
				const facts = providers.facts(...args);
				return facts && newest !== undefined ? { ...facts, inboundWatermark: newest } : facts;
			},
		});
		Object.assign(f, { challenges });
		const item = await approved(p, "at", "chat");
		const record = f.target.write((tx) => f.target.get(tx, item.id));
		const s = scheduler(p, createSendClaims({ ...options, target: f.target, verifier }));
		newest = (record?.inboundWatermark ?? 0) + 1;
		await s.tick("start");
		expect(s.reads).toEqual([item.id]);
		expect(stateOf(p, item.id)).toEqual(["NEEDS_REAPPROVAL", "new_reply"]);
		expect([s.sent, s.told, s.errors, s.body.holds()]).toEqual([[], [], [], []]);
	});

	it("is held, and its owner told, while its account needs a new token", async () => {
		const p = await setup();
		const item = await approved(p, "at", "email");
		const { vault } = p.options;
		const renew = (expiresAt: number) =>
			p.f.native.store.write((tx) => {
				const owner = credentialOf(item);
				const { reference } = vault.describeBindingInTransaction(tx, owner);
				vault.replaceInTransaction(tx, reference, owner, {
					...credential("email"),
					expiresAt,
				} as ReturnType<typeof credential>);
			});
		renew(Date.now() - SECOND);
		const s = scheduler(p);
		await s.run(MINUTE);
		expect(stateOf(p, item.id)).toEqual(["SCHEDULED", null]);
		expect(kinds(s.body)).toEqual([["account", "account", null]]);
		expect([s.sent, s.told.length, s.errors]).toEqual([[], 1, []]);
		renew(Date.now() + 60 * MINUTE);
		await s.run(MINUTE);
		expect(stateOf(p, item.id)).toEqual(["SENT", null]);
		expect(s.body.holds()).toEqual([]);
	});
});

describe("an account that can't send", () => {
	it("has its item held while it is paused, and is checked again before that goes", async () => {
		const p = await setup();
		const item = await approved(p, "at", "email");
		const { accountId } = item.binding;
		setWall(p.f, item.notBefore - MINUTE);
		const s = scheduler(p);
		await s.tick("start");
		p.f.replaceAccount(accountId, (account) => ({ ...account, status: "paused" }));
		setWall(p.f, item.notBefore);
		const wait = await s.tick();
		expect(kinds(s.body)).toEqual([["account", "item", item.id]]);
		expect([stateOf(p, item.id), s.checks, s.reads]).toEqual([
			["SCHEDULED", null],
			[accountId],
			[],
		]);
		p.f.replaceAccount(accountId, (account) => ({ ...account, status: "active" }));
		setWall(p.f, p.f.time.wall + wait);
		await s.run(5 * SECOND);
		expect([s.checks, s.sent]).toEqual([[accountId, accountId], [item.id]]);
		expect([s.told.length, s.body.holds(), s.errors]).toEqual([1, [], []]);
	});

	it("has its item missed when it stays paused until the window is over", async () => {
		const p = await setup();
		const missed = await approved(p, "at", "email");
		const s = scheduler(p);
		p.f.replaceAccount(missed.binding.accountId, (account) => ({ ...account, status: "paused" }));
		await s.run(MINUTE);
		expect(stateOf(p, missed.id)).toEqual(["SCHEDULED", null]);
		expect(kinds(s.body)).toEqual([["account", "item", missed.id]]);
		expect(s.told).toHaveLength(1);
		setWall(p.f, missed.deliverBy + 1);
		await s.tick();
		expect(stateOf(p, missed.id)).toEqual(["NEEDS_REAPPROVAL", "missed"]);
		expect(draftOf(p, missed)).toEqual({ state: "open", locked: false });
		expect([s.checks, s.reads, s.sent, s.errors, s.body.holds()]).toEqual([[], [], [], [], []]);
	});

	it("has its item cancelled once it is read-only, even if it may send again", async () => {
		const p = await setup();
		const item = await approved(p, "at", "email");
		const s = scheduler(p);
		const mode = (value: "full" | "read_only") =>
			p.f.replaceAccount(item.binding.accountId, (account) => ({ ...account, mode: value }));
		mode("read_only");
		await s.tick();
		expect(stateOf(p, item.id)).toEqual(["CANCELLED", null]);
		expect(draftOf(p, item)).toEqual({ state: "open", locked: false });
		mode("full");
		await s.run(MINUTE);
		expect([s.checks, s.reads, s.sent]).toEqual([[], [], []]);
		expect([s.told, s.errors, s.body.holds()]).toEqual([[], [], []]);
	});

	it.each(["email", "chat"] as const)(
		"has its item ended for good when only its channel says that it is read-only (%s)",
		async (channel) => {
			const p = await setup();
			const item = await approved(p, "at", channel);
			const { mode, modes } = readOnly();
			const s = scheduler(p, p.port, modes);
			await s.tick();
			expect(stateOf(p, item.id)).toEqual(["NEEDS_REAPPROVAL", "policy"]);
			expect(draftOf(p, item)).toEqual({ state: "open", locked: false });
			mode.mockReturnValue("full");
			expect(approvalRows(p.f, item.id)).toMatchObject([
				{ consumed_at: null, void_reason: "policy" },
			]);
			expect(await claimItem(p, item)).toEqual({ kind: "refused", reason: "state" });
			await s.run(MINUTE);
			expect(stateOf(p, item.id)).toEqual(["NEEDS_REAPPROVAL", "policy"]);
			expect(logged(p, "outbox.voided")).toBe(1);
			expect([s.checks, s.reads, s.sent]).toEqual([[], [], []]);
			expect([s.told, s.errors, s.body.holds(), s.body.nextDue()]).toEqual([[], [], [], null]);
		},
	);

	it("ends an item once, with a reason unless its own record is read-only", async () => {
		const p = await setup();
		const [own, other] = [await approved(p, "at", "chat"), await approved(p, "at", "chat")];
		p.f.replaceAccount(own.binding.accountId, (account) => ({ ...account, mode: "read_only" }));
		const { items, end } = nativeTickPorts(p.f.target, p.f.clock, readOnly().modes);
		const due = [own, other].map(({ id }) => items.item(id));
		expect(due.map((item) => item?.accountMode)).toEqual(["read_only", "read_only"]);
		for (const ended of [true, false])
			expect(due.map((item) => item && end(item, "policy"))).toEqual([ended, ended]);
		expect([own, other].map(({ id }) => stateOf(p, id))).toEqual([
			["CANCELLED", null],
			["NEEDS_REAPPROVAL", "policy"],
		]);
		for (const action of ["outbox.cancelled", "outbox.voided"]) expect(logged(p, action)).toBe(1);
	});

	it.each([
		["is being disconnected", ["CANCELLED", null], { status: "disconnecting" }],
		[
			"has lost its sign-in",
			["NEEDS_REAPPROVAL", "credential_lost"],
			{ status: "credential_lost", deletionDeadline: 4_000_000_000_000 },
		],
		["has no credential left", ["NEEDS_REAPPROVAL", "credential_lost"], undefined],
	] as const)(
		"has every item ended that is still open when it %s, due or not",
		async (_, end, change) => {
			const p = await setup();
			const { f, options } = p;
			const { vault } = options;
			const pending = proposal(f);
			const { accountId } = pending.binding;
			f.native.store.write((tx) =>
				vault.createInTransaction(
					tx,
					{ ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" },
					credential("email"),
				),
			);
			const due = await approved(p, "at", "email");
			setWall(f, due.notBefore - 10 * MINUTE);
			const s = scheduler(p);
			await s.tick("start");
			expect([due, pending].map(({ id }) => stateOf(p, id)[0])).toEqual([
				"SCHEDULED",
				"PENDING_APPROVAL",
			]);
			for (const ownerId of [due.binding.accountId, accountId])
				if (change) f.replaceAccount(ownerId, (account) => ({ ...account, ...change }));
				else
					f.native.store.write((tx) =>
						vault.purgeOwnerInTransaction(tx, { ownerKind: "account", ownerId }),
					);
			await s.run(6 * MINUTE);
			expect([due, pending].map(({ id }) => stateOf(p, id))).toEqual([end, end]);
			expect(draftOf(p, due)).toEqual({ state: "open", locked: false });
			expect([s.reads, s.sent, s.told, s.errors]).toEqual([[], [], [], []]);
			expect([s.body.holds(), s.body.nextDue()]).toEqual([[], null]);
		},
	);
});

describe("the mode of an account", () => {
	it("is what its channel says while the account itself may send", async () => {
		const p = await setup();
		const item = await approved(p, "at", "chat");
		const other = await approved(p, "at", "email");
		const mode = vi.fn<AccountModes["mode"]>();
		const { items } = nativeTickPorts(p.f.target, p.f.clock, { chat: { mode } });
		const until = Math.max(item.notBefore, other.notBefore);
		const modes = ({ id, binding }: ApprovedItem) => [
			items.page(binding.accountId, until, null).items.map(({ accountMode }) => accountMode),
			items.item(id)?.accountMode,
		];
		for (const answer of ["full", "read_only", "unavailable"] as const) {
			mode.mockReturnValue(answer);
			expect(modes(item)).toEqual([[answer], answer]);
		}
		mode.mockImplementation(() => {
			throw new Error("DYTEST-private");
		});
		expect(modes(item)).toEqual([["unavailable"], "unavailable"]);
		expect(new Set(mode.mock.calls.flat())).toEqual(new Set([item.binding.accountId]));
		expect(modes(other)).toEqual([["full"], "full"]);

		mode.mockReset().mockReturnValue("full");
		p.f.replaceAccount(item.binding.accountId, (account) => ({ ...account, status: "paused" }));
		expect(modes(item)).toEqual([["unavailable"], "unavailable"]);
		expect(mode).not.toHaveBeenCalled();
	});

	it.each([undefined, null, "", "Full", "paused", { mode: "full" }])(
		"is unavailable when its channel answers %o",
		async (answer) => {
			const p = await setup();
			const { id, binding, notBefore } = await approved(p, "at", "chat");
			const mode = vi.fn().mockReturnValue(answer);
			const { items } = nativeTickPorts(p.f.target, p.f.clock, { chat: { mode } });
			expect(items.item(id)?.accountMode).toBe("unavailable");
			expect(items.page(binding.accountId, notBefore, null).items).toMatchObject([
				{ accountMode: "unavailable" },
			]);
			expect(mode).toHaveBeenCalledWith(binding.accountId);
		},
	);
});

describe("the first tick after a start or a sleep", () => {
	it("ends what was missed, sends what is due and keeps what comes later", async () => {
		const p = await setup();
		const { f, options } = p;
		const waiting = proposal(f, { expiresAt: f.time.wall + 10 * MINUTE });
		const missed = await approved(p, "at", "email");
		setWall(f, missed.deliverBy + MINUTE);
		const later = await approved(p, "at", "email");
		setWall(f, later.notBefore - MINUTE);
		const due = await approved(p, "now", "email");
		const { verifier } = restart(f);
		const s = scheduler(p, createSendClaims({ ...options, target: f.target, verifier }));
		const wait = await s.tick("start");
		expect(stateOf(p, missed.id)).toEqual(["NEEDS_REAPPROVAL", "missed"]);
		expect(draftOf(p, missed)).toEqual({ state: "open", locked: false });
		expect(stateOf(p, waiting.id)[0]).toBe("EXPIRED");
		expect(s.sent).toEqual([due.id]);
		expect(stateOf(p, later.id)).toEqual(["SCHEDULED", null]);
		expect(wait).toBeLessThanOrEqual(15 * SECOND);
		const { notBefore, deliverBy } = later;
		expect(s.body.nextDue()).toEqual({ notBefore, deliverBy });
		setWall(f, notBefore);
		await s.tick();
		expect(s.sent).toEqual([due.id, later.id]);
		expect(["outbox.missed", "outbox.expired"].map((action) => logged(p, action))).toEqual([1, 1]);
		expect([s.told, s.errors, s.body.nextDue()]).toEqual([[], [], null]);
	});

	it.each([
		["goes on", 30 * MINUTE],
		["stands still", SECOND],
	])("ends what was missed in a sleep while the monotonic clock %s", async (_, mono) => {
		const p = await setup();
		const item = await approved(p, "at", "email");
		const { time } = p.f;
		setWall(p.f, item.notBefore - MINUTE);
		const s = scheduler(p);
		let ticks = 0;
		const loop = new SchedulerLoop({
			clock: p.f.clock,
			gate: { state: () => "running" },
			tick: async (context) => {
				const wait = await s.body.tick(context);
				ticks++;
				return wait;
			},
		});
		const until = async (count: number) => {
			for (const end = performance.now() + 20_000; ticks < count; await sleep(5))
				if (performance.now() > end) throw new Error("Timed out waiting for the tick");
		};
		loop.start();
		try {
			await until(1);
			expect(stateOf(p, item.id)).toEqual(["SCHEDULED", null]);
			time.wall += 30 * MINUTE;
			time.mono += mono;
			loop.resumed();
			await until(2);
		} finally {
			await loop.stop();
		}
		expect(stateOf(p, item.id)).toEqual(["NEEDS_REAPPROVAL", "missed"]);
		expect([s.reads, s.sent, s.body.nextDue()]).toEqual([[], [], null]);
	});
});

describe("a damaged item", () => {
	const put = ({ f }: PortFixture, id: string, column: "mac" | "account_id", value: string) =>
		f.native.store.write((tx) =>
			tx.run(`UPDATE main.outbox SET ${column}=? WHERE id=?`, [value, id]),
		);

	it("holds its own account and no other", async () => {
		const p = await setup();
		const damaged = await approved(p, "at", "email");
		const other = await approved(p, "at", "email");
		put(p, damaged.id, "mac", "0".repeat(64));
		const s = scheduler(p);
		await s.run(MINUTE);
		expect(s.sent).toEqual([other.id]);
		expect(kinds(s.body)).toEqual([["data", "account", null]]);
		expect(s.told).toMatchObject([{ accountId: damaged.binding.accountId }]);
		expect(s.errors).toEqual(["SCHEDULER_STORE"]);
		expect(itemRow(p.f, damaged.id).state).toBe("SCHEDULED");
	});

	it("doesn't stop the sweep from ending the others whose account can't send any more", async () => {
		const p = await setup();
		const items = [];
		for (let left = 3; left > 0; left--) items.push(await approved(p, "at", "email"));
		const [first, damaged, last] = items.sort((a, b) => (a.id < b.id ? -1 : 1));
		if (!first || !damaged || !last) throw new Error("DYTEST items missing");
		put(p, damaged.id, "mac", "0".repeat(64));
		for (const { binding } of items)
			p.f.replaceAccount(binding.accountId, (account) => ({ ...account, status: "disconnecting" }));
		const s = scheduler(p);
		await s.tick("start");
		expect([first, damaged, last].map(({ id }) => itemRow(p.f, id).state)).toEqual([
			"CANCELLED",
			"SCHEDULED",
			"CANCELLED",
		]);
		expect([s.sent, s.errors]).toEqual([[], ["SCHEDULER_STORE"]]);
	});

	it.each(["approvals", "native_draft_locks", "native_drafts"])(
		"is held, not ended, when its channel says that its account is read-only (%s)",
		async (table) => {
			const p = await setup();
			const damaged = await approved(p, "at", "email");
			const { accountId, draftId } = damaged.binding;
			const [column, id] = table === "native_drafts" ? ["id", draftId] : ["outbox_id", damaged.id];
			const { changes } = p.f.native.store.write((tx) =>
				tx.run(`UPDATE main.${table} SET mac=? WHERE ${column}=?`, ["0".repeat(64), id]),
			);
			expect(changes).toBe(1);
			const s = scheduler(p, p.port, readOnly().modes);
			await s.run(MINUTE);
			expect(itemRow(p.f, damaged.id).state).toBe("SCHEDULED");
			expect(kinds(s.body)).toEqual([["data", "item", damaged.id]]);
			expect(s.told).toMatchObject([{ accountId, kind: "data" }]);
			expect([logged(p, "outbox.voided"), s.sent, s.errors]).toEqual([0, [], []]);
		},
	);

	it("is refused as well when it was read before the damage", async () => {
		const p = await setup();
		const damaged = await approved(p, "at", "email");
		const { items, end } = nativeTickPorts(p.f.target, p.f.clock, readOnly().modes);
		const due = items.item(damaged.id);
		if (!due) throw new Error("DYTEST due item missing");
		put(p, damaged.id, "mac", "0".repeat(64));
		expect(() => end(due, "policy")).toThrow();
		expect(itemRow(p.f, damaged.id).state).toBe("SCHEDULED");
	});

	it("holds up no account when its own can't even be named", async () => {
		const p = await setup();
		const damaged = await approved(p, "at", "email");
		const other = await approved(p, "at", "email");
		const { items } = nativeTickPorts(p.f.target, p.f.clock);
		const accounts = [damaged, other].map(({ binding }) => binding.accountId);
		expect([...items.accounts()].sort()).toEqual(accounts.sort());
		put(p, damaged.id, "account_id", "-".repeat(26));
		expect(items.accounts()).toEqual([other.binding.accountId]);
		const s = scheduler(p);
		await s.run(MINUTE);
		expect(s.sent).toEqual([other.id]);
		expect(s.errors).toEqual(["SCHEDULER_STORE"]);
	});
});
