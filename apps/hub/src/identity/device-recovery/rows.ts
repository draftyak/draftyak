import { createHmac, timingSafeEqual } from "node:crypto";
import type { AuditActor } from "@draftyak/protocol/entities/audit";
import { canonicalize } from "@draftyak/protocol/jcs";
import { AuditChain } from "../../audit/chain.ts";
import { AuthzError } from "../../authz/errors.ts";
import { newId } from "../../kernel/ids.ts";
import { MasterKey } from "../../kernel/master-key.ts";
import {
	assertStoreTransaction,
	HubStore,
	type SqlReader,
	type SqlTransaction,
} from "../../store/store.ts";

export const RECOVERY_DELAY_MS: number = 24 * 60 * 60_000;
/** A forgotten request would otherwise keep its finished wait for whoever finds the code later. */
export const RECOVERY_LAPSE_MS: number = 30 * RECOVERY_DELAY_MS;

export interface RecoveryRow {
	readonly id: string;
	readonly epoch: number;
	readonly started_at: number;
	/** Time the hub has been running since the start, up to the whole delay. */
	readonly waited_ms: number;
	/** The audit entry of the start. */
	readonly audit_seq: number;
}
export type RecoveryEnd = "recovery.cancelled" | "recovery.completed" | "recovery.lapsed";

const derive = MasterKey.prototype.derive;
const append = AuditChain.prototype.append;
const CLI: AuditActor = { kind: "cli", id: null };
const HUB: AuditActor = { kind: "hub", id: null };
const CURRENT =
	"SELECT id,epoch,started_at,waited_ms,audit_seq,mac FROM main.device_recovery WHERE singleton=1";
const LATEST = `SELECT seq FROM main.audit_events
 WHERE action IN ('recovery.started','recovery.cancelled','recovery.completed','recovery.lapsed') ORDER BY seq DESC LIMIT 1`;
const WINDOW =
	"SELECT seq FROM main.audit_events WHERE action='recovery.window_opened' AND seq>? LIMIT 1";
const HEAD = "SELECT audit_seq FROM main.audit_meta WHERE singleton=1";

export const lapsed = (row: RecoveryRow, at: number): boolean =>
	at - row.started_at > RECOVERY_LAPSE_MS;

/** The one authenticated recovery request of this hub. */
export class RecoveryRows {
	readonly #store: HubStore;
	readonly #audit: AuditChain;
	readonly #key: MasterKey;
	constructor(store: HubStore, audit: AuditChain, key: MasterKey) {
		HubStore.prototype.assertMasterKey.call(store, key);
		this.#store = store;
		this.#audit = audit;
		this.#key = key;
	}
	#mac(row: RecoveryRow): string {
		const key = derive.call(this.#key, "backup");
		try {
			return createHmac("sha256", key)
				.update("draftyak/device-recovery/v1\n")
				.update(canonicalize(row))
				.digest("hex");
		} finally {
			key.fill(0);
		}
	}
	#append(
		tx: SqlTransaction,
		at: number,
		action: "recovery.started" | "recovery.ready" | "recovery.window_opened" | RecoveryEnd,
		actor: AuditActor,
		refs: Readonly<Record<string, string>>,
	): number {
		append.call(this.#audit, tx, { id: newId(at), at, action, actor, refs });
		const head = tx.get<{ audit_seq: number }>(HEAD);
		if (!head) throw new AuthzError("UNAVAILABLE");
		return head.audit_seq;
	}
	/** Undefined unless it is authentic, of this epoch and not ended by a later entry. */
	stored(db: SqlReader, epoch: number): RecoveryRow | undefined {
		const stored = db.get<RecoveryRow & { mac: string }>(CURRENT);
		if (!stored) return undefined;
		const { mac, ...row } = stored;
		if (
			row.epoch !== epoch ||
			!timingSafeEqual(Buffer.from(mac, "hex"), Buffer.from(this.#mac(row), "hex")) ||
			db.get<{ seq: number }>(LATEST)?.seq !== row.audit_seq
		)
			return undefined;
		return Object.freeze(row);
	}
	/** What a decision may rely on: a clock from before the start can't tell how old it is. */
	current(db: SqlReader, epoch: number, at: number): RecoveryRow | undefined {
		const row = this.stored(db, epoch);
		return row && at >= row.started_at && !lapsed(row, at) ? row : undefined;
	}
	start(tx: SqlTransaction, epoch: number, at: number): RecoveryRow {
		assertStoreTransaction(this.#store, tx);
		const id = newId(at);
		const row = Object.freeze({
			id,
			epoch,
			started_at: at,
			waited_ms: 0,
			audit_seq: this.#append(tx, at, "recovery.started", CLI, { recovery: id }),
		});
		tx.run(
			"INSERT OR REPLACE INTO main.device_recovery(singleton,id,epoch,started_at,waited_ms,audit_seq,mac) VALUES(1,?,?,?,?,?,?)",
			[row.id, row.epoch, row.started_at, row.waited_ms, row.audit_seq, this.#mac(row)],
		);
		return row;
	}
	wait(tx: SqlTransaction, row: RecoveryRow, elapsed: number, at: number): RecoveryRow {
		assertStoreTransaction(this.#store, tx);
		const next = Object.freeze({
			...row,
			waited_ms: Math.min(RECOVERY_DELAY_MS, row.waited_ms + elapsed),
		});
		if (
			tx.run(
				"UPDATE main.device_recovery SET waited_ms=?,mac=? WHERE singleton=1 AND id=? AND waited_ms=?",
				[next.waited_ms, this.#mac(next), row.id, row.waited_ms],
			).changes !== 1
		)
			throw new AuthzError("UNAVAILABLE");
		if (next.waited_ms === RECOVERY_DELAY_MS && row.waited_ms < RECOVERY_DELAY_MS)
			this.#append(tx, at, "recovery.ready", HUB, { recovery: row.id });
		return next;
	}
	/** Uses up the one pairing window of a recovery; false when it has had it. */
	openWindow(tx: SqlTransaction, row: RecoveryRow, at: number): boolean {
		assertStoreTransaction(this.#store, tx);
		if (tx.get(WINDOW, [row.audit_seq])) return false;
		this.#append(tx, at, "recovery.window_opened", CLI, { recovery: row.id });
		return true;
	}
	end(
		tx: SqlTransaction,
		row: RecoveryRow,
		at: number,
		action: RecoveryEnd,
		device: { readonly by?: string; readonly confirmed?: string } = {},
	): void {
		assertStoreTransaction(this.#store, tx);
		if (
			tx.run("DELETE FROM main.device_recovery WHERE singleton=1 AND id=?", [row.id]).changes !== 1
		)
			throw new AuthzError("UNAVAILABLE");
		const by: AuditActor = device.by === undefined ? CLI : { kind: "device", id: device.by };
		this.#append(
			tx,
			at,
			action,
			action === "recovery.lapsed" ? HUB : by,
			device.confirmed === undefined
				? { recovery: row.id }
				: { recovery: row.id, device: device.confirmed },
		);
	}
}
