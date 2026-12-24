import type { SendSnapshotV1 } from "@draftyak/protocol/snapshot";
import { afterEach, describe, expect, it } from "vitest";
import type {
	NativeOutboxDueCursor,
	NativeOutboxDueItem,
	NativeOutboxDuePage,
} from "../../src/outbox/due-items.ts";
import type { NativeProposalRecord } from "../../src/outbox/propose.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const { fixture, closeFixture, native, proposal } = await import(
	"../identity/challenges-fixture.ts"
);
const { approve, claim, everything, itemRow, refusal, resignItem, restart, setWall, tamper } =
	await import("./claim-fixture.ts");
const { ChatChannelType } = await import("@draftyak/protocol/entities/common");
const { canonicalize } = await import("@draftyak/protocol/jcs");
const { contentHash } = await import("@draftyak/protocol/snapshot");
const { newId } = await import("../../src/kernel/ids.ts");
const { advanceEpochForRestore } = await import("../../src/identity/devices.ts");
const {
	readNativeOutboxDueAccounts,
	readNativeOutboxDueItem,
	readNativeOutboxDuePage,
	readNativeOutboxNextDue,
	WAITING_ACCOUNTS_SQL,
	WAITING_SQL,
} = await import("../../src/outbox/due-items.ts");
const { expireNativeOutboxMissed, NativeOutboxProposals, viewNativeOutboxTarget } = await import(
	"../../src/outbox/propose.ts"
);
const { SchedulerError } = await import("../../src/outbox/scheduler-ports.ts");
const { decidePreclaim } = await import("../../src/outbox/scheduler-rules.ts");
const { openEncrypted } = await import("../../src/store/open.ts");
const { nativeBinding } = await import("../store/helpers.ts");

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Item = Awaited<ReturnType<typeof approve>>;
type Row = ReturnType<typeof itemRow>;
const fixtures: Fixture[] = [];
async function setup(): Promise<Fixture> {
	const f = await fixture();
	fixtures.push(f);
	return f;
}
afterEach(async () => {
	for (const f of fixtures.splice(0)) await closeFixture(f);
});

const NOTHING = { items: [], nextCursor: null };
const page = (
	f: Fixture,
	accountId: string,
	until: number,
	after: NativeOutboxDueCursor | null = null,
): NativeOutboxDuePage => readNativeOutboxDuePage(f.target, accountId, until, after);
const next = (f: Fixture, after = 0): number | null => readNativeOutboxNextDue(f.target, after);
const run = (f: Fixture, sql: string, ...values: (string | number | null)[]): number =>
	f.native.store.write((tx) => tx.run(sql, values)).changes;
function putRow(f: Fixture, id: string, row: Row): void {
	const names = Object.keys(row);
	expect(
		run(
			f,
			`UPDATE main.outbox SET ${names.map((name) => `${name}=?`).join(",")} WHERE id=?`,
			...Object.values(row),
			id,
		),
	).toBe(1);
}
/** Changes a stored item and signs it again, which only code with the hub's key can do. */
function rewrite(f: Fixture, id: string, change: (stored: NativeProposalRecord) => void): void {
	resignItem(f, id, (payload) => {
		change(payload as unknown as NativeProposalRecord);
		payload.contentHash = contentHash(payload.snapshot as SendSnapshotV1);
	});
}
/** Signed copies of an item with their own ids, drafts and log entries, in any account. */
function copies(
	f: Fixture,
	source: Item,
	accountId: string,
	count: number,
	change: (index: number) => object = () => ({}),
): string[] {
	const { draftId: original } = source.binding;
	return Array.from({ length: count }, (_, index) => {
		const id = newId(f.time.wall),
			draftId = newId(f.time.wall);
		f.native.store.write((tx) => {
			f.native.audit.append(tx, {
				id: newId(f.time.wall),
				at: f.time.wall,
				action: "outbox.approved",
				actor: { kind: "hub", id: null },
				refs: { outbox: id },
			});
			tx.run(
				"INSERT INTO main.native_drafts SELECT ?,payload,audit_seq,mac FROM main.native_drafts WHERE id=?",
				[draftId, original],
			);
			tx.run(
				`INSERT INTO main.outbox SELECT ?,user_id,?,?,state,schedule_kind,payload,
				 (SELECT audit_seq FROM main.audit_meta),mac FROM main.outbox WHERE id=?`,
				[id, accountId, draftId, source.id],
			);
		});
		rewrite(f, id, (stored) => {
			Object.assign(stored, { id, accountId, draftId, ...change(index) });
			Object.assign(stored.binding, { accountId, draftId });
			Object.assign(stored.snapshot, { outbox: id, account: accountId });
			Object.assign(stored.snapshot.source, { draft: draftId });
		});
		return id;
	});
}
function refuses(work: () => unknown, code: string, name?: string): void {
	let failure: unknown;
	try {
		work();
	} catch (error) {
		failure = error;
	}
	expect(failure, name).toBeInstanceOf(SchedulerError);
	expect({ ...(failure as object) }, name).toEqual({ name: "SchedulerError", code });
	expect(failure, name).toMatchObject({ message: code });
	expect(Object.hasOwn(failure as object, "cause"), name).toBe(false);
}
const frozen = (value: unknown): boolean =>
	value === null ||
	typeof value !== "object" ||
	(Object.isFrozen(value) && Object.values(value).every(frozen));

describe.each(["now", "at"] as const)("an approved item (%s)", (kind) => {
	it("is due with what the next steps need and nothing else, until it is claimed", async () => {
		const f = await setup(),
			item = await approve(f, kind),
			{ accountId } = item.binding,
			expected = {
				outboxId: item.id,
				accountId,
				accountGeneration: 1,
				accountMode: "full",
				version: item.input.version,
				state: kind === "now" ? "APPROVED" : "SCHEDULED",
				scheduleKind: kind,
				window: { notBefore: item.notBefore, deliverBy: item.deliverBy },
				holdIfNewInbound: kind === "at",
				preclaim: {
					outboxId: item.id,
					accountId,
					kind: "email",
					conversationId: null,
					inboundWatermark: null,
					email: {},
				},
			};
		const found = page(f, accountId, item.notBefore),
			one = readNativeOutboxDueItem(f.target, item.id);
		expect(found).toStrictEqual({ items: [expected], nextCursor: null });
		expect(one).toStrictEqual(expected);
		expect(frozen(found) && frozen(one)).toBe(true);
		if (!one) throw new Error("DYTEST due item missing");
		const { outboxId, version, accountGeneration } = one;
		claim(f, { outboxId, version, accountGeneration });
		expect(page(f, accountId, item.deliverBy)).toStrictEqual(NOTHING);
		expect(readNativeOutboxDueItem(f.target, item.id)).toBeUndefined();
		expect(next(f)).toBeNull();
	});

	it("is due from the first millisecond of its window until the sweep ends it", async () => {
		const f = await setup(),
			item = await approve(f, kind),
			{ accountId } = item.binding,
			{ notBefore, deliverBy } = item,
			due = (until: number) => page(f, accountId, until).items.map(({ outboxId }) => outboxId);
		expect(due(notBefore - 1)).toEqual([]);
		expect(due(notBefore)).toEqual([item.id]);
		expect(due(deliverBy + 1)).toEqual([item.id]);
		expect(
			[0, notBefore - 1, notBefore, deliverBy, deliverBy + 1].map((after) => next(f, after)),
		).toEqual([notBefore, notBefore, deliverBy + 1, deliverBy + 1, null]);
		setWall(f, deliverBy);
		expect(expireNativeOutboxMissed(f.target, item.id)).toBe(false);
		setWall(f, deliverBy + 1);
		expect(expireNativeOutboxMissed(f.target, item.id)).toBe(true);
		expect(due(deliverBy + 1)).toEqual([]);
		expect(readNativeOutboxDueItem(f.target, item.id)).toBeUndefined();
		expect(next(f)).toBeNull();
	});
});

describe("the due items of an account", () => {
	it("come by start and id, fifty at a time, however many are due", async () => {
		const f = await setup(),
			scheduled = await approve(f, "at"),
			immediate = await approve(f, "now"),
			{ accountId } = scheduled.binding,
			start = scheduled.notBefore,
			starts = new Map([[scheduled.id, start]]);
		const add = (source: Item, count: number, at: (index: number) => number): void => {
			copies(f, source, accountId, count, (index) => ({ notBefore: at(index) })).forEach(
				(id, index) => {
					starts.set(id, at(index));
				},
			);
		};
		const places = ({ items }: NativeOutboxDuePage) =>
			items.map(({ outboxId, window: { notBefore } }) => ({ outboxId, notBefore }));
		const inOrder = () =>
			[...starts]
				.sort(([a, x], [b, y]) => x - y || (a < b ? -1 : 1))
				.map(([outboxId, notBefore]) => ({ outboxId, notBefore }));
		// As many scheduled items as an account can have, and an immediate one on top of them.
		// Many of them start together, and they are stored in neither order.
		add(scheduled, 99, (index) => start + 2 - (index % 3));
		add(immediate, 1, () => start);
		const pages = (until: number): NativeOutboxDuePage[] => {
			const found = [page(f, accountId, until)];
			for (let after = found[0]?.nextCursor; after; after = found.at(-1)?.nextCursor)
				found.push(page(f, accountId, until, after));
			return found;
		};
		let expected = inOrder();
		const due = pages(start + 2);
		expect(due.map(({ items }) => items.length)).toEqual([50, 50, 1]);
		expect(due.flatMap(places)).toEqual(expected);
		expect(due.map(({ nextCursor }) => nextCursor)).toStrictEqual([
			expected[49],
			expected[99],
			null,
		]);
		expect(expected[49]?.notBefore).toBe(expected[50]?.notBefore);
		expect(new Set(due.flatMap(({ items }) => items.map(({ state }) => state)))).toEqual(
			new Set(["APPROVED", "SCHEDULED"]),
		);
		expect(page(f, accountId, start + 2, expected[100])).toStrictEqual(NOTHING);
		expect(page(f, immediate.binding.accountId, immediate.notBefore).items).toHaveLength(1);

		// A full last page doesn't point to an empty one. What isn't due yet stays out.
		add(immediate, 49, (index) => start + (index % 3));
		add(immediate, 50, () => start + 3);
		expected = inOrder();
		expect(pages(start + 2).map(({ items }) => items.length)).toEqual([50, 50, 50]);
		expect(pages(start + 3).flatMap(places)).toEqual(expected);

		// Every waiting item has to be read, so their number has a limit, due or not.
		add(immediate, 1, () => start + 4);
		refuses(() => page(f, accountId, start), "SCHEDULE_LIMIT");
		refuses(() => next(f), "SCHEDULE_LIMIT");
	}, 120_000);

	it.each(["now", "at"] as const)(
		"come with the mode of their account, so that they are canceled or held (%s)",
		async (kind) => {
			const f = await setup(),
				item = await approve(f, kind),
				{ accountId } = item.binding,
				open = { mode: "full", status: "active", deletionDeadline: null } as const;
			const verdict = ({ window, accountMode, holdIfNewInbound }: NativeOutboxDueItem) =>
				decidePreclaim({
					window,
					hubNow: f.time.wall,
					immediate: kind === "now",
					second: { low: f.time.wall, high: f.time.wall },
					sampleUsable: true,
					accountMode,
					observation: { complete: true, facts: "unchanged", newestInbound: null },
					holdIfNewInbound,
					watermark: null,
				});
			const cancel = { kind: "cancel", reason: "read_only" },
				hold = { kind: "hold", hold: "account", scope: "item" };
			for (const [accountMode, change, expected] of [
				["read_only", { mode: "read_only" }, cancel],
				["read_only", { mode: "read_only", status: "paused" }, cancel],
				["unavailable", { status: "paused" }, hold],
				[
					"unavailable",
					{ status: "credential_lost", deletionDeadline: f.time.wall + 86_400_000 },
					hold,
				],
				["full", {}, { kind: "claim" }],
			] as const) {
				const { generation } = f.replaceAccount(accountId, (value) => ({
						...value,
						...open,
						...change,
					})),
					one = readNativeOutboxDueItem(f.target, item.id);
				if (!one) throw new Error("DYTEST due item missing");
				expect(one).toMatchObject({ accountGeneration: generation, accountMode });
				expect(page(f, accountId, item.notBefore).items).toStrictEqual([one]);
				expect([next(f), next(f, item.notBefore)]).toEqual([item.notBefore, item.deliverBy + 1]);
				expect(verdict(one)).toMatchObject(expected);
				const { outboxId, version, accountGeneration } = one;
				if (accountMode === "full") claim(f, { outboxId, version, accountGeneration });
				else expect(refusal(f, { outboxId, version, accountGeneration })).toBe("STALE");
			}
		},
	);

	it("are none for an account that is being disconnected, gone or not the owner's", async () => {
		const f = await setup(),
			item = await approve(f, "at"),
			other = await approve(f, "now"),
			{ accountId } = item.binding,
			owner = native.owner(f.native);
		const none = (id = accountId): void => {
			expect(page(f, id, item.deliverBy)).toStrictEqual(NOTHING);
			expect(readNativeOutboxDueItem(f.target, item.id)).toBeUndefined();
			expect(next(f)).toBe(other.notBefore);
			expect(next(f, other.notBefore)).toBe(other.deliverBy + 1);
		};
		const { generation } = f.replaceAccount(accountId, (value) => ({
			...value,
			status: "disconnecting",
		}));
		none();
		f.accountDatabase.write((scope) => f.accounts.retire(scope, owner, accountId, generation));
		none();
		none(newId(f.time.wall));

		const foreign = f.candidate({
			account: (value) => ({ ...value, userId: newId(f.time.wall) }),
		}).account.id;
		const [copy] = copies(f, item, foreign, 1);
		none(foreign);
		expect(readNativeOutboxDueItem(f.target, copy ?? "")).toBeUndefined();
	});

	it("are none under another owner, hub or epoch", async () => {
		const f = await setup(),
			item = await approve(f, "now"),
			{ accountId } = item.binding,
			original = itemRow(f, item.id),
			other = newId(f.time.wall);
		const none = (name: string): void => {
			expect(page(f, accountId, item.deliverBy), name).toStrictEqual(NOTHING);
			expect(readNativeOutboxDueItem(f.target, item.id), name).toBeUndefined();
			expect(next(f), name).toBeNull();
		};
		run(f, "INSERT INTO main.users(id,created_at) VALUES(?,?)", other, f.time.wall);
		for (const [name, change] of Object.entries({
			owner: (stored: NativeProposalRecord) =>
				Object.assign(stored, { userId: other, requiredUsers: [other] }),
			hub: ({ snapshot }: NativeProposalRecord) => Object.assign(snapshot, { hub: "0".repeat(64) }),
			epoch: ({ snapshot }: NativeProposalRecord) =>
				Object.assign(snapshot, { epoch: snapshot.epoch + 1 }),
		})) {
			rewrite(f, item.id, change);
			none(name);
			putRow(f, item.id, original);
			expect(page(f, accountId, item.notBefore).items, name).toHaveLength(1);
		}
		f.native.store.write((tx) => {
			tx.run("DELETE FROM main.approval_pins WHERE user_id=?", [native.owner(f.native)]);
			advanceEpochForRestore(f.native.registry, tx);
		});
		none("after a restore");
	});

	it("carry the thread of an e-mail, the frozen channel of a chat and the wish to be held", async () => {
		const f = await setup(),
			mail = await approve(f, "at"),
			chat = await approve(f, "at", { channel: "chat" }),
			conversationId = newId(f.time.wall),
			facts = (id: string) => readNativeOutboxDueItem(f.target, id),
			{ inboundWatermark = null }: { readonly inboundWatermark?: number | null } = JSON.parse(
				String(itemRow(f, chat.id).payload),
			);
		rewrite(f, mail.id, (stored) => {
			Object.assign(stored.binding, { conversationId });
			Object.assign(stored.snapshot, {
				conversation: conversationId,
				schedule: { ...stored.snapshot.schedule, holdIfNewInbound: false },
			});
			if (stored.snapshot.kind === "email")
				Object.assign(stored.snapshot.email, { threadId: "DYTEST-thread" });
		});
		expect(facts(mail.id)).toMatchObject({ scheduleKind: "at", holdIfNewInbound: false });
		expect(facts(mail.id)?.preclaim).toStrictEqual({
			outboxId: mail.id,
			accountId: mail.binding.accountId,
			kind: "email",
			conversationId,
			inboundWatermark: null,
			email: { threadId: "DYTEST-thread" },
		});
		for (const channelType of ChatChannelType.options)
			for (const thread of [{}, { threadTs: "1700000000.000100" }]) {
				const channel = {
					channelId: "DYTEST-other",
					channelName: `DYTEST ${channelType}`,
					channelType,
					external: channelType === "public",
					shared: channelType !== "dm",
					memberCount: 7,
					...thread,
				};
				rewrite(f, chat.id, ({ snapshot }) => {
					Object.assign(snapshot, { chat: { ...channel, broadcast: "threadTs" in thread } });
				});
				expect(facts(chat.id)?.holdIfNewInbound).toBe(true);
				expect(facts(chat.id)?.preclaim).toStrictEqual({
					outboxId: chat.id,
					accountId: chat.binding.accountId,
					kind: "chat",
					conversationId: chat.binding.conversationId,
					inboundWatermark,
					chat: channel,
				});
			}
	});
});

describe("the next due moment", () => {
	it("is the earliest one of all accounts, also after a restart", async () => {
		const f = await setup();
		expect(next(f)).toBeNull();
		const pending = proposal(f);
		expect(next(f)).toBeNull();
		expect(readNativeOutboxDueItem(f.target, pending.id)).toBeUndefined();
		expect(page(f, pending.binding.accountId, Number.MAX_SAFE_INTEGER)).toStrictEqual(NOTHING);
		const first = await approve(f, "at"),
			second = await approve(f, "now"),
			deliverBy = second.deliverBy + 1,
			moments = [first.notBefore, second.notBefore, deliverBy, deliverBy + 1],
			walk = (): number[] => {
				const seen: number[] = [];
				for (let at = next(f); at !== null; at = next(f, at)) seen.push(at);
				return seen;
			};
		rewrite(f, first.id, (stored) => Object.assign(stored, { deliverBy }));
		expect(moments).toEqual([...moments].sort((a, b) => a - b));
		expect(walk()).toEqual(moments);
		const { verifier } = restart(f);
		expect(walk()).toEqual(moments);
		setWall(f, second.notBefore);
		claim(f, second.input, verifier);
		expect(walk()).toEqual([first.notBefore, deliverBy + 1]);
	});

	it("is found without a look at ten thousand finished items", async () => {
		const f = await setup(),
			item = await approve(f, "now"),
			{ accountId } = item.binding,
			before = [page(f, accountId, item.notBefore), next(f)];
		// Nothing could read these rows: they have neither a payload nor a signature.
		expect(
			run(
				f,
				`INSERT INTO main.outbox WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<9999)
				 SELECT printf('7%025d',n.i),o.user_id,o.account_id,o.draft_id,
				  CASE n.i%4 WHEN 0 THEN 'SENT' WHEN 1 THEN 'FAILED' WHEN 2 THEN 'SUPERSEDED' ELSE 'NEEDS_REAPPROVAL' END,
				  CASE n.i%2 WHEN 0 THEN 'now' ELSE 'at' END,'{}',1,printf('%064d',0)
				 FROM n, main.outbox AS o WHERE o.id=?`,
				item.id,
			),
		).toBe(10_000);
		expect([page(f, accountId, item.notBefore), next(f)]).toStrictEqual(before);
		claim(f, item.input);
		expect(page(f, accountId, item.deliverBy)).toStrictEqual(NOTHING);
		expect(next(f)).toBeNull();
		const raw = openEncrypted({ filename: f.native.filename, nativeBinding }, f.native.key);
		try {
			const plan = (sql: string, ...values: string[]): string[] =>
				(raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as { detail: string }[]).map(
					({ detail }) => detail.replace("main.", ""),
				);
			expect(plan(WAITING_SQL, accountId)).toEqual([
				"SEARCH outbox USING INDEX outbox_scheduled (account_id=? AND schedule_kind=? AND state=?)",
			]);
			expect(plan(WAITING_ACCOUNTS_SQL)[0]).toBe("SCAN outbox USING INDEX outbox_one_live_draft");
		} finally {
			raw.close();
		}
	});
});

describe("a damaged item", () => {
	it("refuses every read that meets it", async () => {
		const f = await setup(),
			item = await approve(f, "at"),
			other = await approve(f, "now"),
			stranger = newId(f.time.wall),
			original = itemRow(f, item.id),
			{ accountId } = item.binding,
			code = "SCHEDULER_STORE";
		run(f, "INSERT INTO main.users(id,created_at) VALUES(?,?)", stranger, f.time.wall);
		for (const [name, change] of Object.entries({
			payload: { payload: String(original.payload).replace("DYTEST", "DYTESX") },
			"shorter payload": { payload: String(original.payload).slice(1) },
			signature: { mac: "0".repeat(64) },
			owner: { user_id: stranger },
			state: { state: "APPROVED" },
			"schedule kind": { schedule_kind: "now" },
			"log entry": { audit_seq: Number(original.audit_seq) - 1 },
		} as Record<string, Row>)) {
			putRow(f, item.id, { ...original, ...change });
			refuses(() => page(f, accountId, 0), code, name);
			refuses(() => readNativeOutboxDueItem(f.target, item.id), code, name);
			refuses(() => next(f), code, name);
			expect(page(f, other.binding.accountId, other.notBefore).items, name).toHaveLength(1);
			putRow(f, item.id, original);
		}
		for (const [name, id] of Object.entries({
			"malformed id": `${"0".repeat(25)}I`,
			"another id": stranger,
		})) {
			putRow(f, item.id, { ...original, id });
			const end = { notBefore: Number.MAX_SAFE_INTEGER, outboxId: `7${"Z".repeat(25)}` };
			refuses(() => page(f, accountId, item.notBefore, end), code, name);
			refuses(() => next(f), code, name);
			expect(readNativeOutboxDueItem(f.target, item.id), name).toBeUndefined();
			putRow(f, id, original);
		}
		putRow(f, item.id, { ...original, account_id: other.binding.accountId });
		refuses(() => page(f, other.binding.accountId, 0), code);
		refuses(() => next(f), code);
		putRow(f, item.id, original);
		expect(page(f, accountId, item.notBefore).items).toHaveLength(1);
		expect(next(f)).toBe(Math.min(item.notBefore, other.notBefore));
	});

	it("refuses although it is signed when it contradicts itself or its account", async () => {
		const f = await setup(),
			item = await approve(f, "at"),
			chat = await approve(f, "at", { channel: "chat" }),
			original = itemRow(f, item.id);
		rewrite(f, item.id, (stored) => Object.assign(stored, { state: "APPROVED" }));
		refuses(() => page(f, item.binding.accountId, 0), "SCHEDULER_STORE");
		refuses(() => readNativeOutboxDueItem(f.target, item.id), "SCHEDULER_STORE");
		putRow(f, item.id, original);
		const [copy] = copies(f, item, chat.binding.accountId, 1);
		refuses(() => page(f, chat.binding.accountId, 0), "SCHEDULER_STORE");
		refuses(() => readNativeOutboxDueItem(f.target, copy ?? ""), "SCHEDULER_STORE");
		expect(page(f, item.binding.accountId, item.notBefore).items).toHaveLength(1);
	});

	it("refuses when an older row is put back, even if the log is altered to match", async () => {
		const f = await setup(),
			item = await approve(f, "now"),
			approved = itemRow(f, item.id),
			reads = [
				() => page(f, item.binding.accountId, item.notBefore),
				() => readNativeOutboxDueItem(f.target, item.id),
			];
		claim(f, item.input);
		putRow(f, item.id, approved);
		for (const read of [...reads, () => next(f)]) refuses(read, "SCHEDULER_STORE");
		tamper(f, "audit_events", "SET refs='{}' WHERE action='outbox.claimed'");
		for (const read of reads) refuses(read, "SCHEDULER_STORE");
		const refs = canonicalize({ outbox: item.id });
		tamper(f, "audit_events", `SET refs='${refs}' WHERE action='outbox.claimed'`);
		for (const read of [...reads, () => next(f)]) refuses(read, "SCHEDULER_STORE");
	});

	it("is looked for in the log from the oldest item on, and by the claim in all of it", async () => {
		const f = await setup(),
			oldest = await approve(f, "now"),
			{ accountId } = oldest.binding,
			other = await approve(f, "at"),
			[first = ""] = copies(f, other, accountId, 1),
			[last = ""] = copies(f, oldest, accountId, 1),
			due = () => page(f, accountId, other.notBefore).items.length,
			one = (id: string) => readNativeOutboxDueItem(f.target, id)?.outboxId;
		// The page doesn't read them by age: the oldest is neither the first nor the last.
		const read = viewNativeOutboxTarget(
			f.target,
			({ db }) => db.all(WAITING_SQL, [accountId]),
			false,
		);
		expect(read).toEqual([first, oldest.id, last].map((id) => ({ id })));

		tamper(f, "audit_events", "SET at=at+1 WHERE seq=1");
		expect(due()).toBe(3);
		expect(() => claim(f, other.input)).toThrow();
		tamper(f, "audit_events", "SET at=at-1 WHERE seq=1");
		tamper(f, "audit_events", `SET at=at+1 WHERE seq=${oldest.input.version}`);
		refuses(due, "SCHEDULER_STORE");
		refuses(() => one(oldest.id), "SCHEDULER_STORE");
		expect([one(first), one(last)]).toEqual([first, last]);
		// The next due moment only says when to look. Whoever looks is refused, as above.
		expect(next(f)).toBe(oldest.notBefore);
		tamper(f, "audit_events", `SET at=at-1 WHERE seq=${oldest.input.version}`);
		claim(f, other.input);
		expect(due()).toBe(3);
	});
});

describe("the reads", () => {
	it("refuse malformed input without running any of it", async () => {
		const f = await setup(),
			{ accountId } = (await approve(f, "now")).binding,
			outboxId = newId(f.time.wall),
			effect = (): never => {
				throw new Error("DYTEST input ran");
			};
		for (const value of [undefined, null, "", "not-an-id", 1, {}, new Proxy({}, { get: effect })]) {
			refuses(() => page(f, value as never, 0), "INVALID_INPUT");
			refuses(() => readNativeOutboxDueItem(f.target, value as never), "INVALID_INPUT");
		}
		for (const value of [null, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "1"]) {
			refuses(() => page(f, accountId, value as never), "INVALID_INPUT");
			refuses(() => next(f, value as never), "INVALID_INPUT");
		}
		for (const value of [
			outboxId,
			{},
			{ notBefore: 1 },
			{ notBefore: -1, outboxId },
			{ notBefore: 1, outboxId: "not-an-id" },
			{ notBefore: 1, outboxId, extra: 1 },
			Object.defineProperty({ notBefore: 1 }, "outboxId", { enumerable: true, get: effect }),
			new Proxy({ notBefore: 1, outboxId }, { get: effect }),
		])
			refuses(() => page(f, accountId, 1, value as never), "INVALID_INPUT");
	});

	it("name an account with waiting items once, and none whose items are under way", async () => {
		const f = await setup(),
			sending = await approve(f, "now"),
			item = await approve(f, "at");
		copies(f, item, item.binding.accountId, 2);
		claim(f, sending.input);
		expect(readNativeOutboxDueAccounts(f.target)).toEqual([item.binding.accountId]);
		expect(page(f, item.binding.accountId, item.notBefore).items).toHaveLength(3);
	});

	it("take only the original target while it is open, and not inside its write", async () => {
		const f = await setup(),
			item = await approve(f, "now"),
			read = (target: unknown) => [
				() => readNativeOutboxDuePage(target, item.binding.accountId, item.notBefore),
				() => readNativeOutboxDueItem(target, item.id),
				() => readNativeOutboxNextDue(target, 0),
				() => readNativeOutboxDueAccounts(target),
			],
			none = (target: unknown): void => {
				for (const work of read(target)) refuses(work, "SCHEDULER_STORE");
			};
		for (const target of [
			undefined,
			{},
			Object.create(NativeOutboxProposals.prototype),
			new Proxy(f.target, {}),
		])
			none(target);
		f.target.write(() => none(f.target));
		Object.defineProperty(f.target, "view", {
			value: () => {
				throw new Error("DYTEST replaced method ran");
			},
		});
		expect(read(f.target).map((work) => work())).toMatchObject([
			{ items: [{ outboxId: item.id }] },
			{ outboxId: item.id },
			item.notBefore,
			[item.binding.accountId],
		]);
		const closed = f.target;
		restart(f);
		none(closed);
	});

	it("change nothing and cannot", async () => {
		const f = await setup(),
			item = await approve(f, "now"),
			state = () => [
				everything(f),
				f.native.store.read((db) => db.get("SELECT total_changes() AS n")),
			],
			before = state();
		page(f, item.binding.accountId, item.notBefore);
		readNativeOutboxDueItem(f.target, item.id);
		next(f);
		readNativeOutboxDueAccounts(f.target);
		refuses(() => page(f, "", 0), "INVALID_INPUT");
		const reader = viewNativeOutboxTarget(
			f.target,
			({ db }) => {
				expect(Object.keys(db)).toEqual(["get", "all"]);
				for (const read of [db.get, db.all])
					expect(() => read("UPDATE main.outbox SET state='SENT' RETURNING id")).toThrow();
				return db;
			},
			true,
		);
		expect(() => reader.get("SELECT 1")).toThrow();
		expect(state()).toEqual(before);
	});
});
