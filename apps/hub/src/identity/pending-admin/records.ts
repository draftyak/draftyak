import { createHmac, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import { OperationRequest, type OperationReview } from "@draftyak/protocol/device-api";
import { sha256Hex } from "@draftyak/protocol/hash";
import { canonicalize } from "@draftyak/protocol/jcs";
import { Sha256Hex } from "@draftyak/protocol/scalars";
import { parseStatement, STATEMENT_TTL_MS } from "@draftyak/protocol/statements";
import { Authorizer, assertAuthorizerStore } from "../../authz/authorizer.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import type { Clock } from "../../kernel/clock.ts";
import { MasterKey } from "../../kernel/master-key.ts";
import {
	assertStoreTransaction,
	HubStore,
	type SqlReader,
	type SqlTransaction,
} from "../../store/store.ts";
import { type ClockSample, guard, refuse, sample } from "../challenges-support.ts";
import type { DeviceGrant } from "../devices.ts";

export const PENDING_ADMIN_MIGRATIONS: string = fileURLToPath(
	new URL(
		import.meta.url.endsWith(".ts") ? "./migrations/" : "./identity/pending-admin/migrations/",
		import.meta.url,
	),
);
export const PENDING_ADMIN_TTL_MS: number = STATEMENT_TTL_MS;
export const MAX_PENDING_ADMIN = 256;
export const MAX_DEVICE_PENDING_ADMIN = 16;
const RETAIN_EXPIRED_MS = 86_400_000;

/** The caller's own unspent operation. It is data: approval still needs a challenge and the PIN. */
export interface PendingAdminOperation {
	readonly id: string;
	readonly operation: OperationRequest;
	readonly targetDigest: string;
	readonly expiresAt: number;
	readonly remainingMs: number;
}
/** The coordinator's own challenge row, handed over inside the transaction that writes it. */
export interface PendingAdminChallenge {
	readonly id: string;
	readonly kind: string;
	readonly target: string;
	readonly device: string;
	readonly user: string;
	readonly epoch: number;
	readonly bytes: Uint8Array;
}
export interface PendingAdminRecords {
	/** Runs `execute` between two authority checks and records who asked, for what and until when. */
	open(peer: NativeDevicePeer, request: OperationRequest, execute: () => OperationReview): string;
	/** The caller's own live record; another device's id reads as unknown. */
	find(peer: NativeDevicePeer, id: string): PendingAdminOperation;
	/** Ties the operation to its newest challenge. */
	bind(tx: SqlTransaction, challenge: PendingAdminChallenge): void;
	/** Spends the operation with the one challenge it is tied to. */
	consume(tx: SqlTransaction, challenge: PendingAdminChallenge): void;
	/** Forgets a spent operation after its transaction committed. */
	settle(id: string): void;
	lock(): void;
}
export interface PendingAdminRecordsOptions {
	readonly store: HubStore;
	readonly masterKey: MasterKey;
	readonly authorizer: Authorizer;
	readonly clock: Clock;
	/** Refuses an approval whose work can't start now, before its challenge is spent. */
	readonly admit?: (operation: OperationRequest, device: string) => void;
}

interface Row {
	readonly id: string;
	readonly operation: string;
	readonly target_digest: string;
	readonly device_id: string;
	readonly user_id: string;
	readonly epoch: number;
	readonly opened_at: number;
	readonly expires_at: number;
	readonly challenge_id: string | null;
	readonly statement_digest: string | null;
	readonly consumed_at: number | null;
}
interface Live {
	readonly device: string;
	readonly wall: number;
	readonly expires: number;
	readonly mono: number;
}
const text = (column: string, bytes: number): string =>
	`CASE WHEN typeof(${column})='text' AND length(CAST(${column} AS BLOB))<=${bytes} THEN ${column} END AS ${column}`;
const ROW = `SELECT ${text("id", 26)},${text("operation", 4096)},${text("target_digest", 64)},
 ${text("device_id", 26)},${text("user_id", 26)},epoch,opened_at,expires_at,
 ${text("challenge_id", 26)},${text("statement_digest", 64)},consumed_at,${text("mac", 64)}
 FROM main.pending_admin_operations WHERE id=?`;

const stores = new WeakMap<object, HubStore>();
const read = HubStore.prototype.read,
	write = HubStore.prototype.write,
	assertKey = HubStore.prototype.assertMasterKey;
const derive = MasterKey.prototype.derive;
const requireRoute = Authorizer.prototype.requirePeerRoute,
	requireKind = Authorizer.prototype.requirePeerKind,
	assertGrant = Authorizer.prototype.assertCurrentGrant;

/** Only records created for this very store can gate its challenges. */
export function assertPendingAdminRecords(value: unknown, store: HubStore): void {
	if (value === null || typeof value !== "object" || stores.get(value) !== store)
		refuse("UNAVAILABLE");
}

/** Whether the reviewed subject is the very target the request named. */
function describes(review: OperationReview, request: OperationRequest): boolean {
	if (review.kind === "pair-confirm")
		return (
			request.kind === "pair-confirm" &&
			review.subject.candidate === request.ids[0] &&
			review.subject.preset === request.preset
		);
	if (review.kind === "plugin.install" || review.kind === "plugin.upgrade")
		return (
			request.kind === review.kind &&
			review.subject.registryId === request.ids[0] &&
			review.subject.to.versionId === request.ids[1]
		);
	if (review.kind === "data.backup") return request.kind === review.kind;
	return (
		(review.kind === "account.connect" ||
			review.kind === "account.disconnect" ||
			review.kind === "account.mode-full") &&
		request.kind === review.kind &&
		review.subject.account === request.ids[0]
	);
}

function requested(row: Row): OperationRequest {
	const parsed = OperationRequest.safeParse(JSON.parse(row.operation));
	return parsed.success ? parsed.data : refuse("UNAVAILABLE");
}

/** Whether the challenged statement authorizes exactly this record's change. */
function authorizes(challenge: PendingAdminChallenge, row: Row): boolean {
	const request = requested(row);
	if (challenge.kind === "pair-confirm.v1")
		return (
			request.kind === "pair-confirm" &&
			parseStatement("pair-confirm.v1", challenge.bytes)?.candidate === request.ids[0]
		);
	if (challenge.kind !== "admin.v1") return false;
	const statement = parseStatement("admin.v1", challenge.bytes);
	return (
		statement !== undefined &&
		statement.op === row.id &&
		statement.kind === request.kind &&
		statement.digest === row.target_digest
	);
}

/**
 * The hub's own record of each requested administrative change. Rows are authenticated, but only
 * an operation opened by this instance is ever usable, so none survives a restart or a restore.
 */
export function createPendingAdminRecords(
	options: PendingAdminRecordsOptions,
): PendingAdminRecords {
	const { store, masterKey, authorizer, clock } = options;
	const live = new Map<string, Live>();
	let key: Buffer | undefined;
	guard(() => {
		if ([store, masterKey, authorizer, clock].some(types.isProxy)) refuse("UNAVAILABLE");
		assertKey.call(store, masterKey);
		assertAuthorizerStore(authorizer, store);
		read.call(store, (db: SqlReader) =>
			db.get("SELECT id FROM main.pending_admin_operations LIMIT 1"),
		);
		sample(clock);
		key = derive.call(masterKey, "approvals");
	});

	function sign(row: Row): string {
		if (!key) return refuse("UNAVAILABLE");
		return createHmac("sha256", key)
			.update("draftyak/pending-admin-operation/v1\n")
			.update(canonicalize(row))
			.digest("hex");
	}
	function load(db: SqlReader, id: string): Row | undefined {
		const stored = db.get<Row & { mac: unknown }>(ROW, [id]);
		if (!stored) return undefined;
		const { mac, ...row } = stored;
		if (
			!Sha256Hex.safeParse(mac).success ||
			!timingSafeEqual(Buffer.from(mac as string, "hex"), Buffer.from(sign(row), "hex"))
		)
			refuse("UNAVAILABLE");
		return row;
	}
	const ended = (held: Live, now: ClockSample): boolean =>
		now.wall < held.wall ||
		now.wall > held.expires ||
		now.mono < held.mono ||
		now.mono - held.mono > PENDING_ADMIN_TTL_MS;
	/** The requester's genuine record while it can still be approved. */
	function pending(
		db: SqlReader,
		id: string,
		requester: { readonly device: string; readonly user: string; readonly epoch: number },
		now: ClockSample,
	): { readonly row: Row; readonly held: Live } {
		const row = load(db, id);
		if (!row || row.device_id !== requester.device) return refuse("NOT_FOUND");
		const held = live.get(id);
		if (
			!held ||
			row.consumed_at !== null ||
			row.user_id !== requester.user ||
			row.epoch !== requester.epoch ||
			ended(held, now)
		)
			return refuse("STALE");
		return { row, held };
	}
	function requester(db: SqlReader, peer: NativeDevicePeer, request: OperationRequest) {
		requireRoute.call(
			authorizer,
			db,
			peer,
			"new-operation",
			request.kind === "pair-confirm"
				? { kind: request.kind, preset: request.preset }
				: { kind: request.kind },
		);
		return requireKind.call(authorizer, db, peer, request.kind);
	}
	function admit(device: string, now: ClockSample): void {
		for (const [id, held] of live) if (ended(held, now)) live.delete(id);
		let own = 0;
		for (const held of live.values()) if (held.device === device) own++;
		if (live.size >= MAX_PENDING_ADMIN || own >= MAX_DEVICE_PENDING_ADMIN) refuse("UNAVAILABLE");
	}
	const samePrincipal = (left: DeviceGrant, right: DeviceGrant): boolean =>
		left.deviceId === right.deviceId &&
		left.userId === right.userId &&
		left.epoch === right.epoch &&
		left.approvalKey === right.approvalKey;
	function change(tx: SqlTransaction, row: Row, next: Row): void {
		if (
			tx.run(
				"UPDATE main.pending_admin_operations SET challenge_id=?,statement_digest=?,consumed_at=?,mac=? WHERE id=? AND consumed_at IS NULL AND challenge_id IS ?",
				[
					next.challenge_id,
					next.statement_digest,
					next.consumed_at,
					sign(next),
					row.id,
					row.challenge_id,
				],
			).changes !== 1
		)
			refuse("STALE");
	}
	function challenged(tx: SqlTransaction, challenge: PendingAdminChallenge, now: ClockSample): Row {
		assertStoreTransaction(store, tx);
		const { row } = pending(tx, challenge.target, challenge, now);
		if (!authorizes(challenge, row)) refuse("STALE");
		return row;
	}

	const records: PendingAdminRecords = Object.freeze({
		open(
			peer: NativeDevicePeer,
			request: OperationRequest,
			execute: () => OperationReview,
		): string {
			return guard(() => {
				// Taken before the executor opens, so the record never outlives its operation.
				const started = sample(clock);
				const asked = read.call(store, (db: SqlReader) => {
					const grant = requester(db, peer, request);
					admit(grant.deviceId, started);
					return grant;
				}) as DeviceGrant;
				const review = execute();
				if (!describes(review, request)) refuse("UNAVAILABLE");
				const row: Row = Object.freeze({
					id: review.id,
					operation: canonicalize(request),
					target_digest: review.digest,
					device_id: asked.deviceId,
					user_id: asked.userId,
					epoch: asked.epoch,
					opened_at: review.expiresAt - PENDING_ADMIN_TTL_MS,
					expires_at: review.expiresAt,
					challenge_id: null,
					statement_digest: null,
					consumed_at: null,
				});
				const held: Live = Object.freeze({
					device: row.device_id,
					wall: row.opened_at,
					expires: row.expires_at,
					mono: started.mono,
				});
				write.call(store, (tx: SqlTransaction) => {
					tx.run(
						"INSERT INTO main.pending_admin_operations(id,operation,target_digest,device_id,user_id,epoch,opened_at,expires_at,challenge_id,statement_digest,consumed_at,mac) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
						[...Object.values(row), sign(row)],
					);
					tx.run(
						"DELETE FROM main.pending_admin_operations WHERE id IN(SELECT id FROM main.pending_admin_operations WHERE consumed_at IS NULL AND expires_at<? ORDER BY expires_at LIMIT 64)",
						[Math.max(0, started.wall - RETAIN_EXPIRED_MS)],
					);
					const current = requester(tx, peer, request);
					if (!samePrincipal(asked, current) || ended(held, sample(clock))) refuse("STALE");
					assertGrant.call(authorizer, tx, current);
				});
				live.set(row.id, held);
				return row.id;
			});
		},
		find(peer: NativeDevicePeer, id: string): PendingAdminOperation {
			return guard(
				() =>
					read.call(store, (db: SqlReader) => {
						// Every operation needs at least this right, so an unknown id says nothing without it.
						const grant = requireKind.call(authorizer, db, peer, "pair-confirm");
						const now = sample(clock);
						const { row, held } = pending(
							db,
							id,
							{ device: grant.deviceId, user: grant.userId, epoch: grant.epoch },
							now,
						);
						const operation = requested(row);
						requireRoute.call(authorizer, db, peer, "operation-review", { kind: operation.kind });
						assertGrant.call(authorizer, db, grant);
						return Object.freeze({
							id: row.id,
							operation,
							targetDigest: row.target_digest,
							expiresAt: row.expires_at,
							remainingMs: Math.max(
								0,
								Math.floor(
									Math.min(
										row.expires_at - now.wall,
										PENDING_ADMIN_TTL_MS - (now.mono - held.mono),
									),
								),
							),
						});
					}) as PendingAdminOperation,
			);
		},
		bind(tx: SqlTransaction, challenge: PendingAdminChallenge): void {
			const row = challenged(tx, challenge, sample(clock));
			change(tx, row, {
				...row,
				challenge_id: challenge.id,
				statement_digest: sha256Hex(challenge.bytes),
			});
		},
		consume(tx: SqlTransaction, challenge: PendingAdminChallenge): void {
			const now = sample(clock);
			const row = challenged(tx, challenge, now);
			if (row.challenge_id !== challenge.id || row.statement_digest !== sha256Hex(challenge.bytes))
				refuse("CHALLENGE_INVALID");
			options.admit?.(requested(row), row.device_id);
			change(tx, row, { ...row, consumed_at: now.wall });
		},
		settle(id: string): void {
			live.delete(id);
		},
		lock(): void {
			key?.fill(0);
			key = undefined;
			live.clear();
			stores.delete(records);
		},
	});
	stores.set(records, store);
	return records;
}
