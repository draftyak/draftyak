import { createHmac } from "node:crypto";
import { canonicalize } from "@draftyak/protocol/jcs";
import type { SendClaim, SendClaimFacts, SendClaimInput } from "../../src/outbox/verifier-types.ts";
import type { SqlReader, SqlTransaction } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { Fixture } from "../identity/challenges-fixture.ts";

requireLoopbackNetworkGuard();
const { envelope, proposal } = await import("../identity/challenges-fixture.ts");
const { claimApprovedSend, readSendClaim, SendApprovalVerifier } = await import(
	"../../src/outbox/verifier.ts"
);
const { ChallengeService } = await import("../../src/identity/challenges.ts");
const { openEncrypted } = await import("../../src/store/open.ts");
const { nativeBinding } = await import("../store/helpers.ts");
const { renderLocalWallTime } = await import("@draftyak/protocol/schedule");

export type Kind = "now" | "at";
type Propose = typeof import("../identity/challenges-fixture.ts")["proposal"];
type Row = Record<string, string | number | null>;
export interface ApprovedItem {
	readonly id: string;
	readonly kind: Kind;
	readonly binding: ReturnType<Propose>["binding"];
	readonly input: SendClaimInput;
	/** The version that the approvals were given for. */
	readonly pendingVersion: number;
	readonly notBefore: number;
	readonly deliverBy: number;
	readonly approvals: readonly string[];
}

/** New services over the same stored state, as after a restart of the hub. */
export function restart(
	f: Fixture,
	providers: Fixture["providers"] = f.providers,
): Pick<Fixture, "verifier" | "challenges"> {
	const { store, audit, registry, authorizer, identity, pins, key } = f.native,
		target = f.replaceTarget(providers ?? null),
		verifier = new SendApprovalVerifier(store, audit, registry, authorizer, {
			identity,
			target,
			masterKey: key,
			clock: f.clock,
		}),
		challenges = new ChallengeService(store, audit, pins, registry, authorizer, {
			identity,
			send: verifier,
			clock: f.clock,
		});
	return { verifier, challenges };
}
/** Alters a table on another connection, without the triggers and checks that protect it. */
export function tamper(f: Fixture, table: "approvals" | "audit_events", change: string): void {
	const db = openEncrypted({ filename: f.native.filename, nativeBinding }, f.native.key);
	try {
		const triggers = db
			.prepare("SELECT name,sql FROM main.sqlite_schema WHERE type='trigger' AND tbl_name=?")
			.all(table) as { name: string; sql: string }[];
		if (!triggers.length) throw new Error("DYTEST table triggers required");
		db.exec(
			[
				"PRAGMA ignore_check_constraints=ON",
				"BEGIN IMMEDIATE",
				...triggers.map(({ name }) => `DROP TRIGGER ${name}`),
				`UPDATE ${table} ${change}`,
				...triggers.map(({ sql }) => sql),
				"COMMIT;",
			].join(";"),
		);
	} finally {
		db.close();
	}
}
/** Makes one statement fail while the work runs, by a trigger from another connection. */
export function withFault(f: Fixture, statement: string, work: () => void): void {
	const db = openEncrypted({ filename: f.native.filename, nativeBinding }, f.native.key);
	try {
		db.exec(
			`CREATE TRIGGER main.dytest_fault BEFORE ${statement} BEGIN SELECT RAISE(ABORT,'DYTEST fault'); END`,
		);
		work();
	} finally {
		db.exec("DROP TRIGGER IF EXISTS main.dytest_fault");
		db.close();
	}
}
export function setWall(f: Fixture, wall: number): void {
	f.time.mono += Math.abs(wall - f.time.wall);
	f.time.wall = wall;
}
/** Proposes an item and approves it with the device's PIN. */
export async function approveEarly(
	f: Fixture,
	kind: Kind,
	options: Parameters<Propose>[1] = {},
	challenges: Fixture["challenges"] = f.challenges,
): Promise<ApprovedItem> {
	const minute = Math.ceil((f.time.wall + 120_000) / 60_000) * 60_000,
		p = proposal(f, {
			...options,
			schedule:
				kind === "now"
					? { kind }
					: {
							kind,
							notBefore: minute,
							zone: "UTC",
							localWallTime: renderLocalWallTime(minute, "UTC"),
							latenessSec: 900,
							holdIfNewInbound: true,
						},
		}),
		flagsAcked = (options.flags ?? []).map((flag) => flag.code),
		challenge = challenges.issue(f.device.peer, {
			kind: "approval.send.v1",
			id: p.id,
			flagsAcked,
		});
	await challenges.accept(f.device.peer, challenge.kind, envelope(f, challenge));
	const record = f.target.write((tx) => f.target.get(tx, p.id));
	if (!record || record.notBefore === null || record.deliverBy === null)
		throw new Error("DYTEST approved item missing");
	return {
		id: p.id,
		kind,
		binding: p.binding,
		input: {
			outboxId: p.id,
			version: version(f, p.id),
			accountGeneration: f.readAccount(p.binding.accountId)?.generation ?? 0,
		},
		pendingVersion: p.record.targetVersion,
		notBefore: record.notBefore,
		deliverBy: record.deliverBy,
		approvals: approvalRows(f, p.id).map((row) => String(row.id)),
	};
}
/** The same, and then moves the clock to the first moment at which the item is due. */
export async function approve(...args: Parameters<typeof approveEarly>): Promise<ApprovedItem> {
	const item = await approveEarly(...args);
	setWall(args[0], item.notBefore);
	return item;
}
export function version(f: Fixture, id: string): number {
	return Number(itemRow(f, id).audit_seq);
}
export function itemRow(f: Fixture, id: string): Row {
	const row = f.native.store.read((db) =>
		db.get<Row>("SELECT * FROM main.outbox WHERE id=?", [id]),
	);
	if (!row) throw new Error("DYTEST outbox row missing");
	return row;
}
export function approvalRows(f: Fixture, id: string): readonly Row[] {
	return f.native.store.read((db) =>
		db.all<Row>("SELECT * FROM main.approvals WHERE outbox_id=? ORDER BY id", [id]),
	);
}
/** Every table of the hub, so that a refusal has to leave all of them as they were. */
export function everything(f: Fixture): Record<string, unknown> {
	const dump = (db: SqlReader) =>
		db
			.all<{ name: string }>(
				"SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
			)
			.map(({ name }) => [name, db.all(`SELECT * FROM main."${name}" ORDER BY 1`)] as const);
	return Object.fromEntries(f.native.store.read(dump));
}
/** Claims in its own write and reads the claim there. */
export function claim(
	f: Fixture,
	input: SendClaimInput,
	verifier: Fixture["verifier"] = f.verifier,
): SendClaimFacts {
	return f.target.write((tx, scope) =>
		readSendClaim(verifier, tx, scope, claimApprovedSend(verifier, tx, scope, input)),
	);
}
/** The code of a claim that the caller catches. Nothing of that write may commit, whatever it did. */
export function refusal(
	f: Fixture,
	input: SendClaimInput,
	verifier: Fixture["verifier"] = f.verifier,
): unknown {
	const before = everything(f);
	let result: SendClaim | undefined, failure: unknown, thrown: unknown;
	try {
		f.target.write((tx, scope) => {
			tx.run("UPDATE main.approval_pins SET failures=failures+1");
			try {
				result = claimApprovedSend(verifier, tx, scope, input);
			} catch (error) {
				failure = error;
			}
		});
	} catch (error) {
		thrown = error;
	}
	if (result || !failure) throw new Error("DYTEST claim did not refuse");
	if (!thrown) throw new Error("DYTEST write committed after a refused claim");
	if (canonicalize(rows(everything(f))) !== canonicalize(rows(before)))
		throw new Error("DYTEST refused claim changed the database");
	return (failure as { code?: unknown }).code;
}
const rows = (value: unknown): unknown =>
	JSON.parse(
		JSON.stringify(value, (_, cell) => (typeof cell === "bigint" ? cell.toString() : cell)),
	);

function signature(
	f: Fixture,
	purpose: "outbox" | "approvals" | "drafts",
	domain: string,
	value: unknown,
) {
	const key = f.native.key.derive(purpose);
	try {
		return createHmac("sha256", key)
			.update(`${domain}\n`)
			.update(canonicalize(value))
			.digest("hex");
	} finally {
		key.fill(0);
	}
}
/** Rewrites an outbox row with a valid signature, which only code with the hub's key can do. */
export function resignItem(
	f: Fixture,
	id: string,
	change: (payload: Record<string, unknown>) => void,
	within?: SqlTransaction,
): void {
	const write = (tx: SqlTransaction) => {
		const old = tx.get<Row>("SELECT * FROM main.outbox WHERE id=?", [id]);
		if (!old) throw new Error("DYTEST outbox row missing");
		const { mac: _, ...row } = old,
			payload = JSON.parse(String(row.payload)) as Record<string, unknown>;
		change(payload);
		const signed = {
			...row,
			user_id: payload.userId as string,
			state: payload.state as string,
			payload: canonicalize(payload),
		};
		tx.run("UPDATE main.outbox SET user_id=?,state=?,payload=?,mac=? WHERE id=?", [
			signed.user_id,
			signed.state,
			signed.payload,
			signature(f, "outbox", "draftyak/outbox-proposal/v1", signed),
			id,
		]);
	};
	if (within) write(within);
	else f.native.store.write(write);
}
/** The same for an approval. Its fixed columns can only change in a new row. */
export function resignApproval(f: Fixture, id: string, change: Row): void {
	f.native.store.write((tx) => {
		const old = tx.get<Row>("SELECT * FROM main.approvals WHERE id=?", [id]);
		if (!old) throw new Error("DYTEST approval missing");
		const { mac: _, ...facts } = { ...old, ...change },
			names = Object.keys(facts);
		tx.run("DELETE FROM main.approvals WHERE id=?", [id]);
		tx.run(
			`INSERT INTO main.approvals(${names.join(",")},mac) VALUES(${names.map(() => "?").join(",")},?)`,
			[...Object.values(facts), signature(f, "approvals", "draftyak/native-approval/v1", facts)],
		);
	});
}
/** The same for the snapshot in the item's draft lock. */
export function resignLock(
	f: Fixture,
	id: string,
	change: (snapshot: Record<string, unknown>) => void,
): void {
	f.native.store.write((tx) => {
		const old = tx.get<Row>("SELECT * FROM main.native_draft_locks WHERE outbox_id=?", [id]);
		if (!old) throw new Error("DYTEST draft lock missing");
		const { mac: _, ...row } = old,
			payload = JSON.parse(String(row.payload)) as { snapshot: Record<string, unknown> };
		change(payload.snapshot);
		const signed = { ...row, payload: canonicalize(payload) };
		tx.run("UPDATE main.native_draft_locks SET payload=?,mac=? WHERE outbox_id=?", [
			signed.payload,
			signature(f, "drafts", "draftyak/draft-freeze/v1", signed),
			id,
		]);
	});
}
