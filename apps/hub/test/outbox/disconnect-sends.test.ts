import type { Account } from "@draftyak/protocol/entities/account";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkScope } from "../../src/jobs/database.ts";
import type { SendAttemptState } from "../../src/outbox/ticket-storage.ts";
import type { SqlReader, SqlTransaction } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedItem } from "./claim-fixture.ts";
import type { PortFixture } from "./claim-port-fixture.ts";

requireLoopbackNetworkGuard();
const { openOutside } = await import("../audit/segment-fixture.ts");
const { native, proposal } = await import("../identity/challenges-fixture.ts");
const {
	approvalRows,
	approve,
	approveOnce,
	claim,
	everything,
	heads,
	itemRow,
	manySends,
	resignItem,
	restart,
	setWall,
	withFault,
} = await import("./claim-fixture.ts");
const { approved, attemptOf, claimItem, portFixture, restored } = await import(
	"./claim-port-fixture.ts"
);
const { newId } = await import("../../src/kernel/ids.ts");
const { createSendClaims } = await import("../../src/outbox/claim.ts");
const { endNativeOutboxForDisconnectInTransaction } = await import("../../src/outbox/propose.ts");
const { openEncrypted } = await import("../../src/store/open.ts");
const { nativeBinding } = await import("../store/helpers.ts");

type Item = Pick<ApprovedItem, "id" | "binding">;
type Row = Record<string, string | number | null>;
const opened: PortFixture[] = [];
afterEach(async () => {
	for (const p of opened.splice(0)) await p.close();
});
async function setup(): Promise<PortFixture> {
	const p = await portFixture();
	opened.push(p);
	return p;
}

const waitingStates = ["PENDING_APPROVAL", "APPROVED", "SCHEDULED", "RETRY_WAIT"] as const;
/** One message in this state, in an account of its own. */
async function waiting(
	{ f }: PortFixture,
	state: (typeof waitingStates)[number] = "APPROVED",
): Promise<Item> {
	if (state === "PENDING_APPROVAL") {
		const item = proposal(f, { requiredApprovals: 2 });
		setWall(f, f.time.wall + 1_000);
		await approveOnce(f, item.id);
		return item;
	}
	const item = await approve(f, state === "SCHEDULED" ? "at" : "now");
	if (state === "RETRY_WAIT") {
		claim(f, item.input);
		// Nothing retries yet, so only a rewritten row can be in this state.
		resignItem(f, item.id, (payload) => Object.assign(payload, { state }));
	}
	return item;
}
/** A claimed message whose send went on through these states. */
async function sending(p: PortFixture, states: readonly SendAttemptState[]): Promise<ApprovedItem> {
	const item = await approved(p, "now", "email"),
		{ attempts } = p.options;
	expect(await claimItem(p, item)).toMatchObject({ kind: "claimed" });
	attempts.write((tx) => {
		for (const state of states) {
			const attempt = attempts.find(tx, "outbox_id", item.id);
			attempts.transition(tx, attempt ?? expect.unreachable("DYTEST attempt missing"), state);
		}
	});
	return item;
}

/** What the write of a disconnect does: the status of the account first, then its messages. */
function end({ f }: PortFixture, scope: WorkScope, { binding: { accountId } }: Item) {
	const { accounts, target } = f,
		stored = accounts.get(scope, native.owner(f.native), accountId),
		{ account, generation } = stored ?? expect.unreachable("DYTEST account missing");
	accounts.replace(scope, { ...account, status: "disconnecting" }, generation);
	return endNativeOutboxForDisconnectInTransaction(target, scope.sql, accountId);
}
const disconnect = (p: PortFixture, item: Item) =>
	p.f.accountDatabase.write((scope) => end(p, scope, item));
/** What the work did, as seen inside its write, which is then undone. */
function undone<T>({ f }: PortFixture, work: (scope: WorkScope) => T): T {
	const seen: T[] = [];
	expect(() =>
		f.accountDatabase.write((scope) => {
			seen.push(work(scope));
			throw new Error("DYTEST undo");
		}),
	).toThrow("DYTEST undo");
	return seen[0] as T;
}
/** The state of the message, and what the log and the events say about it since then. */
const told = (db: SqlReader, { id }: Item, from: ReturnType<typeof heads>) => ({
	state: db.get<{ state: string }>("SELECT state FROM main.outbox WHERE id=?", [id])?.state,
	log: db
		.all<{ action: string; refs: string }>(
			"SELECT action,refs FROM main.audit_events WHERE seq>? AND json_extract(refs,'$.outbox')=? ORDER BY seq",
			[from.audit, id],
		)
		.map(({ action, refs }) => (action.startsWith("outbox.") ? [action, refs] : [action])),
	events: db.all(
		"SELECT account_id,data_class,kind,ids FROM main.events WHERE seq>? AND kind='outbox.changed'",
		[from.events],
	),
});
/** Everything that belongs to the message, whatever happens to its account. */
const kept = ({ f }: PortFixture, { id, binding }: Item): unknown =>
	f.native.store.read((db) => [
		db.all("SELECT * FROM main.outbox WHERE id=?", [id]),
		db.all("SELECT * FROM main.approvals WHERE outbox_id=?", [id]),
		db.all("SELECT * FROM main.native_draft_locks WHERE outbox_id=?", [id]),
		db.all("SELECT * FROM main.native_drafts WHERE id=?", [binding.draftId]),
	]);
const stateOf = ({ f }: PortFixture, id: string): unknown => itemRow(f, id).state;

const NO_TAG = "0".repeat(64);
type Damage = (tx: SqlTransaction, item: Item) => { readonly changes: number };
const inRow =
	(change: string): Damage =>
	(tx, { id }) =>
		tx.run(`UPDATE main.outbox SET ${change} WHERE id=?`, [id]);
/** Each changes one stored part of a message, so that it can't be verified any more. */
const damages: Readonly<Record<string, Damage>> = {
	text: inRow(`payload='{"DYTEST":"DYTEST-altered"}'`),
	"text into something else": inRow("payload='DYTEST-altered{'"),
	tag: inRow(`mac='${NO_TAG}'`),
	state: inRow("state=CASE state WHEN 'APPROVED' THEN 'SCHEDULED' ELSE 'APPROVED' END"),
	"place in the log": inRow("audit_seq=audit_seq+1"),
	"kind of schedule": inRow("schedule_kind=CASE schedule_kind WHEN 'now' THEN 'at' ELSE 'now' END"),
	approvals: (tx, { id }) =>
		tx.run("UPDATE main.approvals SET mac=? WHERE outbox_id=?", [NO_TAG, id]),
	"draft lock": (tx, { id }) =>
		tx.run("UPDATE main.native_draft_locks SET mac=? WHERE outbox_id=?", [NO_TAG, id]),
	draft: (tx, { binding }) =>
		tx.run("UPDATE main.native_drafts SET mac=? WHERE id=?", [NO_TAG, binding.draftId]),
};
/** With these the message's own row is whole, so it still says how the message ended. */
const outside = new Set(["approvals", "draft lock", "draft"]);
const damage = (tx: SqlTransaction, item: Item, how: Damage): void => {
	expect(how(tx, item).changes).toBe(1);
};

describe.each(waitingStates)("a message in %s", (state) => {
	it("ends with the disconnect, whichever part of it is damaged", async () => {
		const p = await setup(),
			{ f } = p,
			item = await waiting(p, state),
			from = heads(f),
			before = everything(f),
			used = state === "RETRY_WAIT",
			refs = canonicalize({ outbox: item.id }),
			events = [
				{
					account_id: item.binding.accountId,
					data_class: "gmail.content",
					kind: "outbox.changed",
					ids: canonicalize([item.id]),
				},
			];
		expect(
			undone(p, (scope) => [end(p, scope, item), told(scope.sql, item, from)]),
			"nothing damaged",
		).toEqual([
			{ cancelled: 1, unknown: 0, damaged: 0 },
			{
				state: "CANCELLED",
				log: [
					...(used ? [] : [["approval.lapsed"], ["draft.freeze_released"]]),
					["outbox.cancelled", refs],
				],
				events,
			},
		]);
		for (const [name, how] of Object.entries(damages)) {
			// Nobody looks at an approval again that is used up.
			if (used && name === "approvals") continue;
			const [counts, row, after, approvals] = undone(p, (scope) => {
				const { sql } = scope;
				damage(sql, item, how);
				const stored = sql.get<Row>("SELECT * FROM main.outbox WHERE id=?", [item.id]);
				return [
					end(p, scope, item),
					[stored, sql.get<Row>("SELECT * FROM main.outbox WHERE id=?", [item.id])],
					told(sql, item, from),
					sql.all("SELECT void_reason FROM main.approvals WHERE outbox_id=?", [item.id]),
				] as const;
			});
			expect(counts, name).toEqual({ cancelled: 1, unknown: 0, damaged: 1 });
			expect(after, name).toEqual({
				state: "CANCELLED",
				log: [
					...(used || name === "approvals" ? [] : [["approval.lapsed"]]),
					["outbox.damaged", refs],
					["outbox.cancelled", refs],
				],
				events,
			});
			expect(approvals, name).toEqual([
				{ void_reason: used || name === "approvals" ? null : "policy" },
			]);
			if (outside.has(name))
				expect(JSON.parse(String(row[1]?.payload)), name).toMatchObject({ state: "CANCELLED" });
			else expect(row[1], name).toEqual({ ...row[0], state: "CANCELLED" });
		}
		expect(everything(f)).toEqual(before);
	});

	it("becomes UNKNOWN if its send began and only its state was changed", async () => {
		const p = await setup(),
			{ f } = p,
			begun: readonly (readonly SendAttemptState[])[] = [
				[],
				["REDEEMED"],
				["REDEEMED", "SENDING"],
				["REDEEMED", "SENDING", "UNKNOWN"],
				["REDEEMED", "SENDING", "SENT"],
			];
		for (const states of begun) {
			const item = await sending(p, states),
				from = heads(f),
				refs = canonicalize({ outbox: item.id }),
				[counts, after] = undone(p, (scope) => {
					damage(scope.sql, item, inRow(`state='${state}'`));
					return [end(p, scope, item), told(scope.sql, item, from)] as const;
				});
			expect(counts, String(states)).toEqual({ cancelled: 0, unknown: 1, damaged: 1 });
			expect(after, String(states)).toMatchObject({
				state: "UNKNOWN",
				log: [
					["outbox.damaged", refs],
					["outbox.unknown", refs],
				],
				events: [{ ids: canonicalize([item.id]) }],
			});
		}
	});

	it("ends as unsent if the log knows that its send delivered nothing", async () => {
		const p = await setup(),
			ended: readonly (readonly SendAttemptState[])[] = [
				["EXPIRED"],
				["REDEEMED", "NEEDS_REAPPROVAL"],
				["REDEEMED", "SENDING", "FAILED"],
				["REDEEMED", "SENDING", "UNKNOWN", "NEEDS_REAPPROVAL"],
			];
		for (const states of ended) {
			const item = await sending(p, states),
				from = heads(p.f),
				[counts, after] = undone(p, (scope) => {
					damage(scope.sql, item, inRow(`state='${state}'`));
					return [end(p, scope, item), told(scope.sql, item, from)] as const;
				});
			expect(counts, String(states)).toEqual({ cancelled: 1, unknown: 0, damaged: 1 });
			expect(after, String(states)).toMatchObject({ state: "CANCELLED" });
		}
	});
});

it("becomes UNKNOWN if its send began, also when an index of the log says nothing of that", async () => {
	const p = await setup(),
		{ native: hub } = p.f,
		item = await sending(p, ["REDEEMED", "SENDING"]),
		db = openOutside(hub.filename, hub.key);
	try {
		// It lists every row, but those about a send without their message. Its stored text hides that.
		const message = "json_extract(refs,'$.outbox')",
			index = (key: string) => `CREATE INDEX planted ON audit_events(${key})`,
			indexed = `SELECT 1 FROM main.audit_events WHERE action LIKE 'send.%' AND ${message}=?`;
		db.exec(index(`iif(action LIKE 'send.%',NULL,${message})`));
		db.unsafeMode().pragma("writable_schema=ON");
		db.prepare("UPDATE sqlite_schema SET sql=? WHERE name='planted'").run(index(message));
		expect(hub.store.read((reader) => reader.get(indexed, [item.id]))).toBeUndefined();
		// Without this trigger no row counts as checked, so a look-up reads the whole log.
		for (const change of ["", "DROP TRIGGER audit_no_update"]) {
			db.exec(change);
			const ended = undone(p, (scope) => {
				damage(scope.sql, item, inRow("state='APPROVED'"));
				return [
					end(p, scope, item),
					scope.sql.get("SELECT state FROM main.outbox WHERE id=?", [item.id]),
				];
			});
			expect(ended, change).toEqual([
				{ cancelled: 0, unknown: 1, damaged: 1 },
				{ state: "UNKNOWN" },
			]);
		}
	} finally {
		db.close();
	}
});

/** Takes down everything that a claim reads of the message, to put it back byte for byte. */
function remember({ f }: PortFixture, { id, binding }: Item): () => void {
	const tables = [
			["outbox", "id", id],
			["native_draft_locks", "outbox_id", id],
			["native_drafts", "id", binding.draftId],
			["accounts", "id", binding.accountId],
			["approvals", "outbox_id", id],
		] as const,
		rows = f.native.store.read((db) =>
			tables.map(([table, column, value]) => {
				const row = db.get<Row>(`SELECT * FROM main.${table} WHERE ${column}=?`, [value]);
				return { table, column, value, row: row ?? expect.unreachable("DYTEST row missing") };
			}),
		);
	return () =>
		f.native.store.write((tx) => {
			for (const { table, column, value, row } of rows) {
				const names = Object.keys(row);
				if (table !== "approvals") {
					tx.run(
						`UPDATE main.${table} SET ${names.map((it) => `${it}=?`).join(",")} WHERE ${column}=?`,
						[...Object.values(row), value],
					);
					continue;
				}
				// An approval that has ended can't change any more.
				tx.run("DELETE FROM main.approvals WHERE outbox_id=?", [value]);
				tx.run(
					`INSERT INTO main.approvals(${names.join(",")}) VALUES(${names.map(() => "?").join(",")})`,
					Object.values(row),
				);
			}
		});
}
/** The same hub with new services, as after a restart. */
function restarted(p: PortFixture, providers?: Parameters<typeof restart>[1]): void {
	Object.assign(p.f, restart(p.f, providers));
	const { target, verifier } = p.f;
	Object.assign(p, { port: createSendClaims({ ...p.options, target, verifier }) });
}
const refusedState = { kind: "refused", reason: "state" };

it.each(Object.entries(damages))(
	"never sends a message with a changed %s once it has ended, not even if all of it is put back",
	async (_name, how) => {
		const p = await setup(),
			{ f } = p,
			other = await approved(p, "now", "email"),
			item = await approved(p, "now", "email");
		for (const each of [other, item]) {
			const putBack = remember(p, each);
			f.native.store.write((tx) => damage(tx, each, how));
			expect((await claimItem(p, each)).kind).toBe("refused");
			if (each === item)
				expect(disconnect(p, item)).toEqual({ cancelled: 1, unknown: 0, damaged: 1 });
			for (const again of [false, true]) {
				if (again) restarted(p);
				expect((await claimItem(p, each)).kind).toBe("refused");
			}
			putBack();
			expect(f.readAccount(each.binding.accountId)?.account.status).toBe("active");
		}
		// Without the disconnect, the same steps leave a message that goes out.
		expect(await claimItem(p, item)).toEqual(refusedState);
		expect(await claimItem(p, other)).toMatchObject({ kind: "claimed" });
		restarted(p);
		expect(await claimItem(p, item)).toEqual(refusedState);
		expect(attemptOf(p, item.id)).toBeUndefined();
		f.native.store.read((db) => f.native.audit.verify(db));
	},
);

it("restores a backup once every damaged message has ended, and none of them keeps an approval", async () => {
	const p = await setup(),
		{ f } = p,
		items: ApprovedItem[] = [],
		putBack: (() => void)[] = [];
	for (const [name, how] of Object.entries(damages)) {
		const item = await approved(p, "now", "email");
		items.push(item);
		putBack.push(remember(p, item));
		f.native.store.write((tx) => damage(tx, item, how));
		expect(() => restored(p), name).toThrow();
		expect(disconnect(p, item), name).toEqual({ cancelled: 1, unknown: 0, damaged: 1 });
		const ended = itemRow(f, item.id);
		restored(p);
		expect(itemRow(f, item.id), name).toEqual(ended);
		expect(approvalRows(f, item.id), name).toMatchObject([
			{ consumed_at: null, void_reason: name === "approvals" ? "restored" : "policy" },
		]);
	}
	const settled = everything(f);
	restored(p);
	expect(everything(f)).toEqual(settled);
	restarted(p);
	for (const item of items) expect((await claimItem(p, item)).kind).toBe("refused");
	putBack[0]?.();
	expect(() => restored(p)).toThrow();
});

it("leaves a message alone that is under way or uncertain, also a damaged one", async () => {
	const p = await setup(),
		{ f } = p,
		item = await sending(p, ["REDEEMED", "SENDING"]),
		{ mac } = itemRow(f, item.id);
	for (const state of ["SENDING", "UNKNOWN"])
		for (const tag of [String(mac), NO_TAG]) {
			f.native.store.write((tx) => damage(tx, item, inRow(`state='${state}',mac='${tag}'`)));
			const row = itemRow(f, item.id),
				from = heads(f);
			expect(
				undone(p, (scope) => [
					end(p, scope, item),
					told(scope.sql, item, from),
					scope.sql.get("SELECT * FROM main.outbox WHERE id=?", [item.id]),
				]),
				state,
			).toEqual([{ cancelled: 0, unknown: 0, damaged: 0 }, { state, log: [], events: [] }, row]);
		}
});

it("ends another message of the same draft before the one that may have been sent", async () => {
	const p = await setup(),
		{ f } = p,
		item = await sending(p, ["REDEEMED", "SENDING"]);
	for (const other of [newId(f.time.wall - 60_000), newId(f.time.wall + 60_000)]) {
		const [counts, states] = undone(p, (scope) => {
			const { sql } = scope;
			damage(sql, item, inRow("state='PENDING_APPROVAL'"));
			sql.run(
				"INSERT INTO main.outbox SELECT ?,user_id,account_id,draft_id,'APPROVED',schedule_kind,payload,audit_seq,mac FROM main.outbox WHERE id=?",
				[other, item.id],
			);
			return [
				end(p, scope, item),
				Object.fromEntries(
					sql
						.all<{ id: string; state: string }>("SELECT id,state FROM main.outbox")
						.map(({ id, state }) => [id, state]),
				),
			] as const;
		});
		expect(counts).toEqual({ cancelled: 1, unknown: 1, damaged: 2 });
		expect(states).toEqual({ [item.id]: "UNKNOWN", [other]: "CANCELLED" });
	}
});

it("ends all of an account's waiting messages and no others, and counts the damaged ones", async () => {
	const p = await setup(),
		{ f } = p,
		{ accountId, ids } = manySends(f, 7),
		[first = "", second = "", underWay = "", sent = "", ...sound] = ids,
		others = [underWay, sent],
		from = heads(f),
		of = (id: string): Item => ({ id, binding: { accountId } as Item["binding"] });
	f.native.store.write((tx) => {
		damage(tx, of(first), damages.text as Damage);
		damage(tx, of(second), damages.tag as Damage);
	});
	resignItem(f, underWay, (payload) => Object.assign(payload, { state: "SENDING" }));
	resignItem(f, sent, (payload) => Object.assign(payload, { state: "SENT" }));
	const rows = others.map((id) => itemRow(f, id));
	expect(disconnect(p, of(first))).toEqual({ cancelled: 5, unknown: 0, damaged: 2 });
	for (const id of [first, second, ...sound]) expect(stateOf(p, id)).toBe("CANCELLED");
	expect(others.map((id) => itemRow(f, id))).toEqual(rows);
	// A second call finds nothing.
	expect(
		f.accountDatabase.write(({ sql }) =>
			endNativeOutboxForDisconnectInTransaction(f.target, sql, accountId),
		),
	).toEqual({ cancelled: 0, unknown: 0, damaged: 0 });
	f.native.store.read((db) => {
		expect(
			db.all(
				"SELECT json_extract(refs,'$.outbox') AS id FROM main.audit_events WHERE seq>? AND action='outbox.damaged' ORDER BY seq",
				[from.audit],
			),
		).toEqual([first, second].sort().map((id) => ({ id })));
		f.native.audit.verify(db);
	});
});

it("doesn't call a message damaged that could not be read at first", async () => {
	const p = await setup(),
		{ f } = p,
		{ accountId, ids } = manySends(f, 2),
		[first = "", second = ""] = ids.sort(),
		item = { id: first, binding: { accountId } as Item["binding"] },
		{ mac } = itemRow(f, first),
		from = heads(f);
	f.native.store.write((tx) => damage(tx, item, damages.tag as Damage));
	// Its row is whole again as soon as the next message ends.
	withFault(
		f,
		`UPDATE ON outbox WHEN NEW.id='${second}'`,
		() => expect(disconnect(p, item)).toEqual({ cancelled: 2, unknown: 0, damaged: 0 }),
		`UPDATE outbox SET mac='${String(mac)}' WHERE id='${first}'`,
	);
	expect(f.native.store.read((db) => told(db, item, from))).toMatchObject({
		state: "CANCELLED",
		log: [["draft.freeze_released"], ["outbox.cancelled", canonicalize({ outbox: first })]],
	});
});

/** A change by another program, which the checks of the table don't stop. */
function tamper({ f }: PortFixture, change: string): void {
	const db = openEncrypted({ filename: f.native.filename, nativeBinding }, f.native.key);
	try {
		db.exec(`PRAGMA ignore_check_constraints=ON;UPDATE outbox SET ${change}`);
	} finally {
		db.close();
	}
}
it("is held up by nothing in another account, and changes nothing there", async () => {
	const p = await setup(),
		{ f } = p,
		mine = await waiting(p),
		theirs = [await waiting(p), await waiting(p)] as const;
	f.native.store.write((tx) => {
		for (const item of [mine, ...theirs]) damage(tx, item, damages.text as Damage);
	});
	tamper(p, `state='DYTEST' WHERE id='${theirs[1].id}'`);
	const before = theirs.map((item) => kept(p, item));
	expect(disconnect(p, mine)).toEqual({ cancelled: 1, unknown: 0, damaged: 1 });
	expect(theirs.map((item) => kept(p, item))).toEqual(before);
	expect(stateOf(p, theirs[0].id)).toBe("APPROVED");
});

it("refuses an account with a message whose state or id nobody knows, and ends none then", async () => {
	const p = await setup(),
		{ f } = p,
		{ accountId, ids } = manySends(f, 2),
		[known = "", id = ""] = ids,
		item = { id: known, binding: { accountId } as Item["binding"] };
	for (const change of ["state='DYTEST'", `state=''`, "id='DYTEST-DYTEST-DYTEST-DYTES'"]) {
		const { state } = itemRow(f, id);
		tamper(p, `${change} WHERE id='${id}'`);
		const before = everything(f);
		expect(() => disconnect(p, item), change).toThrow("Native outbox unavailable");
		expect(everything(f), change).toEqual(before);
		tamper(p, `id='${id}',state='${String(state)}' WHERE id<>'${known}'`);
	}
	expect(disconnect(p, item)).toEqual({ cancelled: 2, unknown: 0, damaged: 0 });
});

it("ends nothing for an account that isn't being disconnected", async () => {
	const p = await setup(),
		{ f } = p,
		item = await waiting(p),
		{ accountId } = item.binding,
		ask = (target: unknown, id: string) => () =>
			f.accountDatabase.write(({ sql }) =>
				endNativeOutboxForDisconnectInTransaction(target, sql, id),
			),
		others: Partial<Pick<Account, "status" | "mode" | "deletionDeadline">>[] = [
			{ status: "active" },
			{ status: "paused" },
			{ status: "active", mode: "read_only" },
			{ status: "credential_lost", deletionDeadline: 4_000_000_000_000 },
		];
	f.native.store.write((tx) => damage(tx, item, damages.text as Damage));
	for (const change of others) {
		f.replaceAccount(accountId, (value) => ({ ...value, deletionDeadline: null, ...change }));
		const before = everything(f);
		expect(ask(f.target, accountId), change.status).toThrow("Native outbox unavailable");
		expect(everything(f), change.status).toEqual(before);
	}
	f.replaceAccount(accountId, (value) => ({
		...value,
		status: "disconnecting",
		deletionDeadline: null,
	}));
	const before = everything(f),
		{ sql: over } = f.accountDatabase.write((scope) => scope);
	for (const id of [newId(f.time.wall), "", "not-an-id", undefined, {}] as string[])
		expect(ask(f.target, id)).toThrow();
	for (const target of [undefined, {}, { ...f.target }]) expect(ask(target, accountId)).toThrow();
	expect(() => endNativeOutboxForDisconnectInTransaction(f.target, over, accountId)).toThrow();
	expect(everything(f)).toEqual(before);
	expect(ask(f.target, accountId)()).toEqual({ cancelled: 1, unknown: 0, damaged: 1 });
});

it("undoes the whole disconnect when one step fails, also if the caller goes on", async () => {
	const p = await setup(),
		{ f } = p,
		{ accountId, ids, providers } = manySends(f, 2),
		[first = "", second = ""] = ids.sort(),
		item = { id: first, binding: { accountId } as Item["binding"] };
	restarted(p, providers);
	await approveOnce(f, second);
	f.native.store.write((tx) => damage(tx, { ...item, id: second }, damages.text as Damage));
	const before = everything(f);
	for (const statement of [
		`UPDATE ON outbox WHEN NEW.id='${second}'`,
		"UPDATE ON approvals",
		"INSERT ON audit_events WHEN NEW.action='outbox.damaged'",
		`INSERT ON audit_events WHEN NEW.action='outbox.cancelled' AND NEW.refs LIKE '%${second}%'`,
		`INSERT ON events WHEN NEW.ids LIKE '%${second}%'`,
	])
		withFault(f, statement, () => {
			expect(() => disconnect(p, item), statement).toThrow("Native outbox unavailable");
			expect(everything(f), statement).toEqual(before);
			expect(() =>
				f.accountDatabase.write((scope) => {
					expect(() => end(p, scope, item), statement).toThrow();
				}),
			).toThrow();
			expect(everything(f), statement).toEqual(before);
		});
	expect(disconnect(p, item)).toEqual({ cancelled: 2, unknown: 0, damaged: 1 });
});
