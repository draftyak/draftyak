import { createHmac, timingSafeEqual } from "node:crypto";
import { DataClass } from "@draftyak/protocol/data-class";
import type { StateReason } from "@draftyak/protocol/entities/outbox";
import { canonicalize } from "@draftyak/protocol/jcs";
import { Sha256Hex, Ulid } from "@draftyak/protocol/scalars";
import { AuditChain } from "../audit/chain.ts";
import { refuse } from "../identity/challenges-support.ts";
import { newId } from "../kernel/ids.ts";
import { MasterKey } from "../kernel/master-key.ts";
import {
	assertStoreTransaction,
	HubStore,
	type SqlReader,
	type SqlTransaction,
} from "../store/store.ts";
import type {
	SealedSendApprovals,
	StoredSendApproval,
	VerifiedSendApprovalFacts,
} from "./verifier-types.ts";

/** Where an approval was lost, as the ids-only event names it. */
export interface VoidedApproval {
	readonly outboxId: string;
	readonly userId: string;
	readonly accountId: string;
	readonly dataClass: DataClass;
}

interface Row {
	id: string;
	outbox_id: string;
	account_id: string;
	data_class: string;
	challenge_id: string;
	device_id: string;
	user_id: string;
	content_hash: string;
	flags_hash: string;
	epoch: number;
	target_version: number;
	iat: number;
	not_before: number | null;
	deliver_by: number;
	accepted_at: number;
	consumed_at: number | null;
	voided_at: number | null;
	void_reason: string | null;
	audit_seq: number;
	audit_mac: string;
	mac: string;
}
type OpenApproval = Pick<Row, "id" | "outbox_id">;
const columns = {
	id: 26,
	outbox_id: 26,
	account_id: 26,
	data_class: 64,
	challenge_id: 26,
	device_id: 26,
	user_id: 26,
	content_hash: 64,
	flags_hash: 64,
	void_reason: 32,
	audit_mac: 64,
	mac: 64,
} as const;
const numbers = [
	"epoch",
	"target_version",
	"iat",
	"not_before",
	"deliver_by",
	"accepted_at",
	"consumed_at",
	"voided_at",
	"audit_seq",
];
const projection = [
	...Object.entries(columns).map(
		([name, max]) =>
			`CASE WHEN ${name} IS NULL OR (typeof(${name})='text' AND length(CAST(${name} AS BLOB))<=${max}) THEN ${name} ELSE '!' END AS ${name}`,
	),
	...numbers.map(
		(name) =>
			`CASE WHEN ${name} IS NULL OR (typeof(${name})='integer' AND ${name} BETWEEN 0 AND 9007199254740991) THEN ${name} ELSE -1 END AS ${name}`,
	),
].join(",");
/** By the log, the approvals that neither ended nor were used and that a device gave or an item got. */
const OPEN = `SELECT json_extract(refs,'$.approval') AS id,json_extract(refs,'$.outbox') AS outbox_id
   FROM main.audit_events NOT INDEXED WHERE action IN ('approval.accepted','approval.lapsed','approval.consumed')
   GROUP BY 1 HAVING count(*)=1 AND max(action='approval.accepted'
    AND (actor_id=? OR json_extract(refs,'$.outbox') IN (SELECT value FROM json_each(?)))) ORDER BY min(seq)`;
const derive = MasterKey.prototype.derive,
	verifyScope = AuditChain.prototype.verifyScope,
	append = AuditChain.prototype.append,
	lookup = AuditChain.prototype.lookup;
const sameMac = (left: string, right: string): boolean =>
	Sha256Hex.safeParse(left).success &&
	timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
const signed = (
	row: Row,
	facts: Pick<SealedSendApprovals, "contentHash" | "flagsHash" | "epoch" | "targetVersion">,
): boolean =>
	row.content_hash === facts.contentHash &&
	row.flags_hash === facts.flagsHash &&
	row.epoch === facts.epoch &&
	row.target_version === facts.targetVersion;
const stored = (row: Row): StoredSendApproval =>
	Object.freeze({
		approvalId: row.id,
		userId: row.user_id,
		deviceId: row.device_id,
		iat: row.iat,
		notBefore: row.not_before,
		deliverBy: row.deliver_by,
		approvedAt: row.accepted_at,
	});

/** Authenticated approval data. Only the verifier's private proof can turn rows into a tally. */
export class ApprovalRows {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly key: MasterKey;
	constructor(store: HubStore, audit: AuditChain, key: MasterKey) {
		HubStore.prototype.assertMasterKey.call(store, key);
		this.store = store;
		this.audit = audit;
		this.key = key;
	}
	#mac(row: Omit<Row, "mac">): string {
		const key = derive.call(this.key, "approvals");
		try {
			return createHmac("sha256", key)
				.update("draftyak/native-approval/v1\n")
				.update(canonicalize(row))
				.digest("hex");
		} finally {
			key.fill(0);
		}
	}
	#check(db: SqlReader, row: Row): void {
		const { mac, ...facts } = row;
		if (
			![row.id, row.outbox_id, row.account_id, row.challenge_id, row.device_id, row.user_id].every(
				(id) => Ulid.safeParse(id).success,
			) ||
			!Sha256Hex.safeParse(row.content_hash).success ||
			!Sha256Hex.safeParse(row.flags_hash).success ||
			typeof row.data_class !== "string" ||
			row.data_class.length < 1 ||
			![
				row.epoch,
				row.iat,
				row.deliver_by,
				row.accepted_at,
				row.audit_seq,
				row.target_version,
			].every((n) => Number.isSafeInteger(n) && n >= 0) ||
			![row.not_before, row.consumed_at, row.voided_at].every(
				(n) => n === null || (Number.isSafeInteger(n) && n >= 0),
			) ||
			!sameMac(mac, this.#mac(facts))
		)
			refuse("UNAVAILABLE");
		const event =
			row.consumed_at === null
				? ["approval.accepted", row.accepted_at, "device", row.device_id]
				: ["approval.consumed", row.consumed_at, "hub", null];
		const log = lookup.call(this.audit, db, row.id);
		const latest = log.get<{ seq: number; mac: string; fits: number }>(
			`SELECT seq,CASE WHEN typeof(mac)='text' AND length(CAST(mac AS BLOB))=64 THEN mac END AS mac,
   action=? AND at=? AND actor_kind=? AND actor_id IS ? AND refs=? AS fits
   FROM main.audit_events WHERE action IN ('approval.accepted','approval.lapsed','approval.consumed') AND json_extract(refs,'$.approval')=? ORDER BY seq DESC LIMIT 1`,
			[...event, canonicalize({ approval: row.id, outbox: row.outbox_id }), row.id],
		);
		if (latest?.seq !== row.audit_seq || latest.mac !== row.audit_mac || latest.fits !== 1)
			refuse("UNAVAILABLE");
	}
	#audit(
		tx: SqlTransaction,
		at: number,
		action: string,
		device: string | null,
		approval: string,
		outbox: string,
	): { audit_seq: number; audit_mac: string } {
		append.call(this.audit, tx, {
			id: newId(at),
			at,
			action,
			actor: device === null ? { kind: "hub", id: null } : { kind: "device", id: device },
			refs: { approval, outbox },
		});
		const head = tx.get<{ audit_seq: number; audit_mac: string }>(
			"SELECT audit_seq,audit_head AS audit_mac FROM main.audit_meta WHERE singleton=1",
		);
		return head ?? refuse("UNAVAILABLE");
	}
	#live(db: SqlReader, outbox: string): Row[] {
		assertStoreTransaction(this.store, db as SqlTransaction);
		verifyScope.call(this.audit, db);
		const rows = db.all<Row>(
			`SELECT ${projection} FROM main.approvals WHERE outbox_id=? AND consumed_at IS NULL AND voided_at IS NULL ORDER BY accepted_at,id LIMIT 65`,
			[outbox],
		);
		if (rows.length > 64) refuse("UNAVAILABLE");
		for (const row of rows) this.#check(db, row);
		return rows;
	}
	#void(
		tx: SqlTransaction,
		{ mac, ...old }: Row,
		at: number,
		reason: StateReason,
		device: string | null,
	): void {
		const facts = {
			...old,
			voided_at: at,
			void_reason: reason,
			...this.#audit(tx, at, "approval.lapsed", device, old.id, old.outbox_id),
		};
		if (
			tx.run(
				"UPDATE main.approvals SET voided_at=?,void_reason=?,audit_seq=?,audit_mac=?,mac=? WHERE id=? AND mac=? AND consumed_at IS NULL AND voided_at IS NULL",
				[at, reason, facts.audit_seq, facts.audit_mac, this.#mac(facts), old.id, mac],
			).changes !== 1
		)
			refuse("STALE");
	}
	lapse(tx: SqlTransaction, outbox: string, at: number, undo: number, actor: string): void {
		assertStoreTransaction(this.store, tx);
		for (const old of this.#live(tx, outbox))
			if (old.not_before === null && old.deliver_by < at + undo)
				this.#void(tx, old, at, "missed", actor);
	}
	/** Refuses if an unused approval of the item is damaged, as ending or spending it would. */
	assertIntact(db: SqlReader, outbox: string): void {
		this.#live(db, outbox);
	}
	/** Ends every approval of an item that is still unused. None of them can count again. */
	end(tx: SqlTransaction, outbox: string, at: number, reason: StateReason): void {
		assertStoreTransaction(this.store, tx);
		for (const old of this.#live(tx, outbox))
			this.#void(tx, old, Math.max(at, old.accepted_at), reason, null);
	}
	/**
	 * Every approval the device gave and nobody used, and any other one on an item it takes down. The
	 * log says which, because a damaged row may say something else or be gone. A damaged one ends too,
	 * but isn't among those returned.
	 */
	voidRevoked(
		tx: SqlTransaction,
		device: string,
		items: readonly string[],
		at: number,
	): readonly VoidedApproval[] {
		assertStoreTransaction(this.store, tx);
		verifyScope.call(this.audit, tx);
		const open = tx.all<OpenApproval>(OPEN, [device, JSON.stringify(items)]),
			voided: VoidedApproval[] = [],
			stays = ({ id }: OpenApproval): boolean => {
				let row: Row, dataClass: DataClass;
				try {
					row =
						tx.get<Row>(`SELECT ${projection} FROM main.approvals WHERE id=?`, [id]) ??
						refuse("UNAVAILABLE");
					this.#check(tx, row);
					dataClass = DataClass.parse(row.data_class);
				} catch {
					return true;
				}
				this.#void(tx, row, Math.max(at, row.accepted_at), "approver_revoked", null);
				const { outbox_id: outboxId, user_id: userId, account_id: accountId } = row;
				voided.push(Object.freeze({ outboxId, userId, accountId, dataClass }));
				return false;
			};
		// Asked twice, because a read that failed only once looks like damage.
		for (const damaged of open.filter(stays).filter(stays)) this.#voidDamaged(tx, damaged, at);
		return Object.freeze(voided);
	}
	/** Ends an approval that can't be verified, by its id alone. Its row stays unsigned. */
	#voidDamaged(tx: SqlTransaction, { id, outbox_id: outbox }: OpenApproval, at: number): void {
		this.#audit(tx, at, "approval.damaged", null, id, outbox);
		// This entry also outdates every earlier copy of the row, for good.
		this.#audit(tx, at, "approval.lapsed", null, id, outbox);
		tx.run(
			`UPDATE main.approvals SET voided_at=max(?,accepted_at),void_reason='approver_revoked'
   WHERE id=? AND accepted_at<=9007199254740991 AND consumed_at IS NULL AND voided_at IS NULL`,
			[at, id],
		);
	}
	insert(
		tx: SqlTransaction,
		approval: VerifiedSendApprovalFacts,
		account: string,
		dataClass: string,
	): void {
		assertStoreTransaction(this.store, tx);
		const facts: Omit<Row, "mac"> = {
			id: approval.approvalId,
			outbox_id: approval.outboxId,
			account_id: account,
			data_class: dataClass,
			challenge_id: approval.challengeId,
			device_id: approval.deviceId,
			user_id: approval.userId,
			content_hash: approval.contentHash,
			flags_hash: approval.flagsHash,
			epoch: approval.epoch,
			target_version: approval.targetVersion,
			iat: approval.iat,
			not_before: approval.notBefore,
			deliver_by: approval.deliverBy,
			accepted_at: approval.approvedAt,
			consumed_at: null,
			voided_at: null,
			void_reason: null,
			...this.#audit(
				tx,
				approval.approvedAt,
				"approval.accepted",
				approval.deviceId,
				approval.approvalId,
				approval.outboxId,
			),
		};
		const names = Object.keys(facts);
		tx.run(
			`INSERT INTO main.approvals(${names.join(",")},mac) VALUES(${names.map(() => "?").join(",")},?)`,
			[...Object.values(facts), this.#mac(facts)],
		);
	}
	current(db: SqlReader, approval: VerifiedSendApprovalFacts): readonly StoredSendApproval[] {
		return Object.freeze(
			this.#live(db, approval.outboxId).map((row) => {
				if (!signed(row, approval)) refuse("STALE");
				return stored(row);
			}),
		);
	}
	#assertSealed(rows: readonly Row[], sealed: SealedSendApprovals): void {
		if (
			rows.length !== sealed.approvalIds.length ||
			!rows.every(
				(row) =>
					sealed.approvalIds.includes(row.id) &&
					row.outbox_id === sealed.outboxId &&
					row.account_id === sealed.accountId &&
					row.data_class === sealed.dataClass &&
					signed(row, sealed),
			)
		)
			refuse("STALE");
	}
	/** Spends exactly the sealed approvals: one that is missing, settled or added later refuses. */
	consume(tx: SqlTransaction, sealed: SealedSendApprovals, at: number): void {
		assertStoreTransaction(this.store, tx);
		const rows = this.#live(tx, sealed.outboxId);
		this.#assertSealed(rows, sealed);
		for (const { mac, ...old } of rows) {
			const facts = {
				...old,
				consumed_at: at,
				...this.#audit(tx, at, "approval.consumed", null, old.id, old.outbox_id),
			};
			if (
				tx.run(
					"UPDATE main.approvals SET consumed_at=?,audit_seq=?,audit_mac=?,mac=? WHERE id=? AND mac=? AND consumed_at IS NULL AND voided_at IS NULL",
					[at, facts.audit_seq, facts.audit_mac, this.#mac(facts), old.id, mac],
				).changes !== 1
			)
				refuse("STALE");
		}
	}
	/** Reads the sealed approvals as spent at this time, with no live approval left beside them. */
	consumed(
		tx: SqlTransaction,
		sealed: SealedSendApprovals,
		at: number,
	): readonly StoredSendApproval[] {
		if (this.#live(tx, sealed.outboxId).length !== 0) refuse("STALE");
		const rows = sealed.approvalIds.map(
			(id) =>
				tx.get<Row>(`SELECT ${projection} FROM main.approvals WHERE id=?`, [id]) ?? refuse("STALE"),
		);
		for (const row of rows) {
			this.#check(tx, row);
			if (row.consumed_at !== at) refuse("STALE");
		}
		this.#assertSealed(rows, sealed);
		return Object.freeze(rows.map(stored));
	}
}
