import { randomBytes } from "node:crypto";
import { CONFIRMATION_PRESETS } from "@draftyak/protocol/entities/device";
import { canonicalize } from "@draftyak/protocol/jcs";
import { toBase64Url } from "@draftyak/protocol/scalars";
import { signStatement } from "@draftyak/protocol/sign";
import { afterEach, describe, expect, it } from "vitest";
import type { HubSession } from "../../src/lifecycle/session.ts";
import type { SendAttemptState } from "../../src/outbox/ticket-storage.ts";
import type { SqlReader, SqlTransaction } from "../../src/store/store.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedItem } from "./claim-fixture.ts";
import type { PortFixture } from "./claim-port-fixture.ts";

requireLoopbackNetworkGuard();
const { native, proposal } = await import("../identity/challenges-fixture.ts");
const {
	approvalRows,
	approve,
	approveOnce,
	claim,
	everything,
	heads,
	itemRow,
	resignItem,
	restart,
	withFault,
} = await import("./claim-fixture.ts");
const { approved, attemptOf, claimItem, portFixture, restored } = await import(
	"./claim-port-fixture.ts"
);
const { pairConfirmPinScope } = await import("../../src/authz/scopes.ts");
const { decideAboutApprover } = await import("../../src/identity/device-revocation/approvals.ts");
const { insertCandidate } = await import("../../src/identity/devices-rows.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { createSendClaims } = await import("../../src/outbox/claim.ts");
const { readNativeOutboxDueItem } = await import("../../src/outbox/due-items.ts");

type Item = Pick<ApprovedItem, "id" | "binding">;
type Row = Record<string, string | number | null>;
type State = "PENDING_APPROVAL" | "APPROVED" | "SCHEDULED" | "RETRY_WAIT";

const opened: PortFixture[] = [];
afterEach(async () => {
	for (const p of opened.splice(0)) await p.close();
});
/** A hub whose first device approves here, and a second one that can approve too. */
async function setup(): Promise<{ readonly p: PortFixture; readonly other: TestDevice }> {
	const p = await portFixture();
	opened.push(p);
	const { native: hub, device } = p.f,
		{ store, registry, pins, identity } = hub,
		other = await native.device(hub),
		candidate = newId(),
		{ epoch, ownerUserId } = registry.currentState(),
		nonce = toBase64Url(randomBytes(16)),
		now = Date.now(),
		keys = { spkiSha256: other.transportSpkiSha256, approvalKey: other.signingKey };
	other.id = candidate;
	store.write((tx) =>
		insertCandidate(store, tx, {
			id: candidate,
			userId: ownerUserId,
			name: "DYTEST second",
			...keys,
			window: "pairing",
			epoch,
			at: now,
		}),
	);
	const approver = native.idOf(device),
		body = {
			v: 1,
			hub: identity.hid,
			epoch,
			device: approver,
			nonce,
			iat: now,
			exp: now + 30_000,
			candidate,
			role: "device",
			transportSpkiSha256: keys.spkiSha256,
			signingKey: keys.approvalKey,
			capabilities: CONFIRMATION_PRESETS.desktop,
		},
		proof = await pins.verify(native.owner(hub), native.PIN, pairConfirmPinScope(nonce));
	store.write((tx) =>
		registry.confirmByApprover(
			tx,
			{
				approver,
				candidate,
				preset: "desktop",
				statement: Buffer.from(canonicalize(body)),
				signature: signStatement("pair-confirm.v1", body, device.privateKey),
			},
			proof,
		),
	);
	return { p, other };
}
/** The same hub, with this device as the one that approves. */
const by = (p: PortFixture, device: TestDevice): PortFixture => ({ ...p, f: { ...p.f, device } });

/** One message in this state that the first device approved. */
async function message({ f }: PortFixture, state: State): Promise<Item> {
	if (state === "PENDING_APPROVAL") {
		const item = proposal(f, { requiredApprovals: 2 });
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

/** What the hub does in the write that takes the first device's right to approve. */
function end<T>(
	{ f }: PortFixture,
	look: (tx: SqlTransaction, reapproval: number) => T,
	first: (tx: SqlTransaction) => void = () => {},
): T {
	const { audit, registry: devices, identity, store, key: masterKey } = f.native,
		lost = native.idOf(f.device);
	return decideAboutApprover(
		{ audit, devices, identity } as HubSession,
		{ store, masterKey, clock: f.clock },
		(tx, endApprovals) => {
			first(tx);
			expect(devices.revoke(tx, lost, { kind: "cli" })).toBe(true);
			return look(tx, endApprovals(lost));
		},
	);
}
const revoke = (p: PortFixture): number => end(p, (_tx, reapproval) => reapproval);
/** What the same write did, as seen inside it. Then it is undone. */
function undone<T>(
	p: PortFixture,
	first: (tx: SqlTransaction) => void,
	look: (tx: SqlTransaction, reapproval: number) => T,
): T {
	const seen: T[] = [];
	expect(() =>
		end(
			p,
			(tx, reapproval) => {
				seen.push(look(tx, reapproval));
				throw new Error("DYTEST undo");
			},
			first,
		),
	).toThrow("DYTEST undo");
	return seen[0] as T;
}
/** The state of the message, what the log and the events say about it since then, and its approvals. */
const told = (tx: SqlReader, { id }: Item, from: ReturnType<typeof heads>) => ({
	state: tx.get<{ state: string }>("SELECT state FROM main.outbox WHERE id=?", [id])?.state,
	log: tx
		.all<{ action: string }>(
			"SELECT action FROM main.audit_events WHERE seq>? AND json_extract(refs,'$.outbox')=? ORDER BY seq",
			[from.audit, id],
		)
		.map(({ action }) => action),
	events: tx
		.all<{ account_id: string; ids: string }>(
			"SELECT account_id,ids FROM main.events WHERE seq>? AND kind='outbox.changed'",
			[from.events],
		)
		.map(({ account_id, ids }) => [account_id, ids]),
	live: tx.get<{ n: number }>(
		"SELECT count(*) AS n FROM main.approvals WHERE consumed_at IS NULL AND voided_at IS NULL",
	)?.n,
});

const NO_TAG = "0".repeat(64);
const NOBODY = "0".repeat(26);
type Damage = (tx: SqlTransaction, item: Item, other: string) => void;
const insertApproval = (tx: SqlTransaction, row: Row): void => {
	const names = Object.keys(row);
	tx.run(
		`INSERT INTO main.approvals(${names.join(",")}) VALUES(${names.map(() => "?").join(",")})`,
		Object.values(row),
	);
};
/** Writes the message's approval anew with this change, or not at all without one. */
const inApproval =
	(change?: (row: Row, other: string) => Row): Damage =>
	(tx, { id }, other) => {
		const row =
			tx.get<Row>("SELECT * FROM main.approvals WHERE outbox_id=?", [id]) ??
			expect.unreachable("DYTEST approval missing");
		tx.run("DELETE FROM main.approvals WHERE outbox_id=?", [id]);
		if (change) insertApproval(tx, { ...row, ...change(row, other) });
	};
const inMessage =
	(change: string): Damage =>
	(tx, { id }) => {
		tx.run(`UPDATE main.outbox SET ${change} WHERE id=?`, [id]);
	};
/** Each changes one stored part of an approval, so that it can't be verified any more. */
const approvals: Readonly<Record<string, Damage>> = {
	tag: inApproval(() => ({ mac: NO_TAG })),
	device: inApproval((_row, other) => ({ device_id: other })),
	message: inApproval(() => ({ outbox_id: newId() })),
	id: inApproval(() => ({ id: newId() })),
	account: inApproval(() => ({ account_id: NOBODY })),
	"kind of data": inApproval(() => ({ data_class: "DYTEST" })),
	"approved text": inApproval(() => ({ content_hash: NO_TAG })),
	time: inApproval((row) => ({ accepted_at: Number(row.accepted_at) + 1 })),
	use: inApproval((row) => ({ consumed_at: row.accepted_at ?? null })),
	end: inApproval((row) => ({ voided_at: row.accepted_at ?? null, void_reason: "policy" })),
	"place in the log": inApproval((row) => ({ audit_seq: Number(row.audit_seq) + 1 })),
	row: inApproval(),
};
/** The same for the message itself and for what it holds of its draft. */
const messages: Readonly<Record<string, Damage>> = {
	text: inMessage(`payload='{"DYTEST":"DYTEST-altered"}'`),
	"text into something else": inMessage("payload='DYTEST-altered{'"),
	tag: inMessage(`mac='${NO_TAG}'`),
	state: inMessage("state=CASE state WHEN 'APPROVED' THEN 'SCHEDULED' ELSE 'APPROVED' END"),
	"place in the log": inMessage("audit_seq=audit_seq+1"),
	"kind of schedule": inMessage(
		"schedule_kind=CASE schedule_kind WHEN 'now' THEN 'at' ELSE 'now' END",
	),
	account: inMessage(`account_id='${NOBODY}'`),
	"draft lock": (tx, { id }) => {
		tx.run("UPDATE main.native_draft_locks SET mac=? WHERE outbox_id=?", [NO_TAG, id]);
	},
	draft: (tx, { binding }) => {
		tx.run("UPDATE main.native_drafts SET mac=? WHERE id=?", [NO_TAG, binding.draftId]);
	},
};

describe.each(["PENDING_APPROVAL", "APPROVED", "SCHEDULED", "RETRY_WAIT"] as const)(
	"a message in %s whose approver loses the right to approve",
	(state) => {
		const waits = state === "PENDING_APPROVAL",
			used = state === "RETRY_WAIT";

		it("goes back for approval or waits on, whatever happened to that approval", async () => {
			const { p, other } = await setup(),
				item = await message(p, state),
				from = heads(p.f),
				before = everything(p.f),
				change = [[item.binding.accountId, canonicalize([item.id])]],
				returned = {
					state: waits ? state : "NEEDS_REAPPROVAL",
					log: [
						...(used ? [] : ["approval.lapsed"]),
						...(waits || used ? [] : ["draft.freeze_released"]),
						...(waits ? [] : ["outbox.revoked"]),
					],
					events: change,
					live: 0,
				};
			for (const [name, how] of [["nothing", () => {}] as const, ...Object.entries(approvals)]) {
				// Nobody looks at an approval again that is used up.
				if (used && !["nothing", "tag", "row"].includes(name)) continue;
				const [reapproval, after] = undone(
					p,
					(tx) => how(tx, item, native.idOf(other)),
					(tx, count) => [count, told(tx, item, from)] as const,
				);
				expect(reapproval, name).toBe(waits ? 0 : 1);
				if (used || name === "nothing") expect(after, name).toEqual(returned);
				else
					expect(after, name).toEqual({
						...returned,
						log: ["approval.damaged", ...returned.log],
						events: waits ? [] : change,
						// A row that the log knows by another id can only be left alone.
						live: name === "id" ? 1 : 0,
					});
			}
			expect(everything(p.f)).toEqual(before);
		});

		it.skipIf(waits)("ends for good if it is damaged itself, with every approval", async () => {
			const { p, other } = await setup(),
				item = await message(p, state),
				from = heads(p.f),
				before = everything(p.f);
			for (const [name, how] of Object.entries(messages)) {
				const [reapproval, after] = undone(
					p,
					(tx) => how(tx, item, native.idOf(other)),
					(tx, count) => [count, told(tx, item, from)] as const,
				);
				expect(reapproval, name).toBe(0);
				expect(after, name).toEqual({
					state: "CANCELLED",
					log: [...(used ? [] : ["approval.lapsed"]), "outbox.damaged", "outbox.cancelled"],
					events: name === "account" ? [] : [[item.binding.accountId, canonicalize([item.id])]],
					live: 0,
				});
			}
			expect(everything(p.f)).toEqual(before);
		});

		it.skipIf(waits)("becomes UNKNOWN if a send of it may have gone out", async () => {
			const { p } = await setup(),
				item = await approved(p, "now", "email"),
				{ attempts } = p.options,
				step = (to: SendAttemptState): void =>
					attempts.write((tx) => {
						const attempt = attempts.find(tx, "outbox_id", item.id);
						attempts.transition(tx, attempt ?? expect.unreachable("DYTEST attempt missing"), to);
					});
			expect(await claimItem(p, item)).toMatchObject({ kind: "claimed" });
			for (const to of ["REDEEMED", "SENDING"] as const) step(to);
			const from = heads(p.f);
			expect(
				undone(
					p,
					(tx) => inMessage(`state='${state}'`)(tx, item, ""),
					(tx, count) => [count, told(tx, item, from)],
				),
			).toMatchObject([0, { state: "UNKNOWN", log: ["outbox.damaged", "outbox.unknown"] }]);
		});
	},
);

const isLive = (row: Row): boolean => row.consumed_at === null && row.voided_at === null;
/** Takes down everything that a claim reads of the message, to put it back byte for byte. */
function remember({ f }: PortFixture, { id, binding }: Item): (tx: SqlTransaction) => void {
	const tables = [
			["outbox", "id", id],
			["native_draft_locks", "outbox_id", id],
			["native_drafts", "id", binding.draftId],
		] as const,
		read = (db: SqlReader, table: string, column: string, value: string): Row =>
			db.get<Row>(`SELECT * FROM main.${table} WHERE ${column}=?`, [value]) ??
			expect.unreachable("DYTEST row missing"),
		{ rows, approval } = f.native.store.read((db) => ({
			rows: tables.map((at) => ({ at, row: read(db, at[0], at[1], at[2]) })),
			approval: read(db, "approvals", "outbox_id", id),
		}));
	return (tx) => {
		for (const {
			at: [table, column, value],
			row,
		} of rows)
			tx.run(
				`UPDATE main.${table} SET ${Object.keys(row)
					.map((name) => `${name}=?`)
					.join(",")} WHERE ${column}=?`,
				[...Object.values(row), value],
			);
		// An approval that has ended can't change any more.
		tx.run("DELETE FROM main.approvals WHERE id=? OR outbox_id=?", [approval.id ?? null, id]);
		insertApproval(tx, approval);
	};
}
/** The same hub with new services, as after a restart. */
function restarted(p: PortFixture): void {
	Object.assign(p.f, restart(p.f));
	const { target, verifier } = p.f;
	Object.assign(p, { port: createSendClaims({ ...p.options, target, verifier }) });
}
const due = ({ f }: PortFixture, id: string): unknown => {
	try {
		return readNativeOutboxDueItem(f.target, id);
	} catch {
		return undefined;
	}
};

it.each([
	["approval", approvals, 1],
	["message", messages, 0],
] as const)(
	"never sends a message with a damaged %s after the revocation, not even if all of it is put back",
	async (_kind, damages, returned) => {
		const { p, other } = await setup(),
			{ store, audit } = p.f.native,
			mine: ApprovedItem[] = [],
			theirs: ApprovedItem[] = [],
			back: ((tx: SqlTransaction) => void)[] = [],
			damaged: ((tx: SqlTransaction) => void)[] = [];
		for (const how of Object.values(damages))
			for (const [device, list] of [
				[p.f.device, mine],
				[other, theirs],
			] as const) {
				const item = await approved(by(p, device), "now", "email"),
					another = device === other ? p.f.device : other;
				list.push(item);
				back.push(remember(p, item));
				damaged.push((tx) => how(tx, item, native.idOf(another)));
			}
		const all = (work: readonly ((tx: SqlTransaction) => void)[]): void =>
			store.write((tx) => {
				for (const each of work) each(tx);
			});
		all(damaged);
		const others = theirs.map(({ id }) => itemRow(p.f, id));
		expect(revoke(p)).toBe(returned * mine.length);
		expect(theirs.map(({ id }) => itemRow(p.f, id))).toEqual(others);
		expect(() => restored(p)).toThrow();
		for (const whole of [false, true]) {
			if (whole) all(back);
			restarted(p);
			for (const [index, item] of mine.entries()) {
				const name = `${Object.keys(damages)[index]}, ${whole ? "put back" : "damaged"}`;
				expect((await claimItem(p, item)).kind, name).toBe("refused");
				expect(due(p, item.id), name).toBeUndefined();
				await expect(approveOnce(by(p, other).f, item.id), name).rejects.toThrow();
			}
		}
		expect(() => restored(p)).toThrow();
		expect(mine.map(({ id }) => attemptOf(p, id))).toEqual(mine.map(() => undefined));
		// The other device kept its right, so the same steps leave its messages ready to go out.
		for (const item of theirs) expect(await claimItem(p, item)).toMatchObject({ kind: "claimed" });
		store.read((db) => audit.verify(db));
	},
	120_000,
);

it("restores a backup once the damaged messages and approvals have ended, and sends none of them", async () => {
	const { p, other } = await setup(),
		{ store, audit } = p.f.native,
		// A row that the log knows by another id can only be left alone.
		cases = [...Object.entries(messages), ...Object.entries(approvals)].filter(
			([, how]) => how !== approvals.id,
		),
		mine: ApprovedItem[] = [],
		back: ((tx: SqlTransaction) => void)[] = [];
	for (const [, how] of cases) {
		const item = await approved(p, "now", "email");
		mine.push(item);
		back.push(remember(p, item));
		store.write((tx) => how(tx, item, native.idOf(other)));
	}
	expect(() => restored(p)).toThrow();
	expect(revoke(p)).toBe(Object.keys(approvals).length - 1);
	const ended = mine.map(({ id }) => [itemRow(p.f, id), approvalRows(p.f, id)]),
		sound = await approved(by(p, other), "now", "email");
	// The restored hub has backups of its own.
	for (let times = 0; times < 2; times++) {
		restored(p);
		expect(mine.map(({ id }) => [itemRow(p.f, id), approvalRows(p.f, id)])).toEqual(ended);
		expect(itemRow(p.f, sound.id).state).toBe("NEEDS_REAPPROVAL");
	}
	expect(store.read((db) => db.all<Row>("SELECT * FROM main.approvals")).filter(isLive)).toEqual(
		[],
	);
	restarted(p);
	for (const [index, item] of mine.entries()) {
		const name = cases[index]?.[0];
		expect((await claimItem(p, item)).kind, name).toBe("refused");
		expect(due(p, item.id), name).toBeUndefined();
		await expect(approveOnce(by(p, other).f, item.id), name).rejects.toThrow();
		expect(attemptOf(p, item.id), name).toBeUndefined();
		let whole = false;
		expect(
			() =>
				restored(p, (tx) => {
					back[index]?.(tx);
					whole = true;
				}),
			name,
		).toThrow();
		expect(whole, name).toBe(true);
	}
	store.read((db) => audit.verify(db));
}, 120_000);

it("lets another device approve what still waits, but not once the old approval is put back", async () => {
	const { p, other } = await setup(),
		{ store } = p.f.native,
		{ f } = by(p, other),
		// A row that the log knows by another id can only be left alone.
		cases = Object.entries(approvals).filter(([name]) => name !== "id"),
		pairs: { name: string; left: Item; whole: Item; putBack: (tx: SqlTransaction) => void }[] = [];
	for (const [name, how] of cases) {
		const left = await message(p, "PENDING_APPROVAL"),
			whole = await message(p, "PENDING_APPROVAL");
		pairs.push({ name, left, whole, putBack: remember(p, whole) });
		store.write((tx) => {
			for (const item of [left, whole]) how(tx, item, native.idOf(other));
		});
	}
	expect(revoke(p)).toBe(0);
	for (const { name, left, whole, putBack } of pairs) {
		await approveOnce(f, left.id);
		expect(approvalRows(f, left.id).filter(isLive), name).toMatchObject([
			{ device_id: native.idOf(other) },
		]);
		store.write(putBack);
		await expect(approveOnce(f, whole.id), name).rejects.toThrow();
		expect(approvalRows(f, whole.id), name).toHaveLength(1);
	}
}, 120_000);

it("doesn't call damaged what could not be read at first", async () => {
	const { p } = await setup(),
		early = await message(p, "APPROVED"),
		late = await message(p, "APPROVED"),
		from = heads(p.f);
	for (const [table, column, how] of [
		["outbox", "id", messages.tag],
		["approvals", "outbox_id", approvals.tag],
	] as const) {
		const mac = p.f.native.store.read((db) =>
			db.get<{ mac: string }>(`SELECT mac FROM main.${table} WHERE ${column}=?`, [early.id]),
		)?.mac;
		// Its row is whole again as soon as the next one ends.
		withFault(
			p.f,
			`UPDATE ON ${table} WHEN NEW.${column}='${late.id}'`,
			() => {
				const [reapproval, log] = undone(
					p,
					(tx) => how?.(tx, early, ""),
					(tx, count) => [count, told(tx, early, from).log] as const,
				);
				expect(reapproval, table).toBe(2);
				expect(log, table).toEqual(["approval.lapsed", "draft.freeze_released", "outbox.revoked"]);
			},
			`UPDATE ${table} SET mac='${mac}' WHERE ${column}='${early.id}'`,
		);
	}
});

it("changes nothing when one step fails, and the device keeps its right", async () => {
	const { p } = await setup(),
		{ store, authorizer } = p.f.native,
		item = await message(p, "APPROVED"),
		sound = await message(p, "SCHEDULED");
	store.write((tx) => {
		messages.text?.(tx, item, "");
		approvals.tag?.(tx, item, "");
	});
	const before = everything(p.f);
	for (const statement of [
		"INSERT ON audit_events WHEN NEW.action='approval.damaged'",
		"INSERT ON audit_events WHEN NEW.action='approval.lapsed'",
		`UPDATE ON approvals WHEN NEW.outbox_id='${item.id}'`,
		`UPDATE ON approvals WHEN NEW.outbox_id='${sound.id}'`,
		"INSERT ON audit_events WHEN NEW.action='outbox.damaged'",
		"INSERT ON audit_events WHEN NEW.action='outbox.cancelled'",
		`UPDATE ON outbox WHEN NEW.id='${item.id}'`,
		`UPDATE ON outbox WHEN NEW.id='${sound.id}'`,
		`INSERT ON events WHEN NEW.ids LIKE '%${item.id}%'`,
	])
		withFault(p.f, statement, () => {
			expect(() => revoke(p), statement).toThrow();
			expect(everything(p.f), statement).toEqual(before);
		});
	store.read((db) => authorizer.requirePeerDevice(db, p.f.device.peer, "approve"));
	expect(revoke(p)).toBe(1);
});
