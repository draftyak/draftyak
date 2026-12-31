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
/** Whether a kind takes this value as its secret. It keeps no reference to the bytes. */
export type OperationSecretCheck = (secret: Uint8Array) => boolean;
export interface PendingAdminRecords {
	/** Runs `execute` between two authority checks and records who asked, for what and until when. */
	open(
		peer: NativeDevicePeer,
		request: OperationRequest,
		execute: () => OperationReview,
		takesSecret?: boolean,
	): string;
	/** The caller's own live record; another device's id reads as unknown. */
	find(peer: NativeDevicePeer, id: string): PendingAdminOperation;
	/**
	 * Keeps a copy of the one secret the caller's operation takes, in memory only. `checkOf` names
	 * the check of the operation's kind, or none for a kind that takes no secret.
	 */
	hold(
		peer: NativeDevicePeer,
		id: string,
		secret: Uint8Array,
		checkOf: (kind: OperationRequest["kind"]) => OperationSecretCheck | undefined,
	): void;
	/** Lends the held secret to `use`, which must copy what it needs before it returns. */
	withSecret<T>(id: string, use: (secret: Uint8Array) => T): T;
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
	readonly takesSecret: boolean;
}
interface HeldSecret {
	readonly bytes: Buffer;
	readonly expiry: ReturnType<typeof setTimeout>;
}
const text = (column: string, bytes: number): string =>
	`CASE WHEN typeof(${column})='text' AND length(CAST(${column} AS BLOB))<=${bytes} THEN ${column} END AS ${column}`;
const ROW = `SELECT ${text("id", 26)},${text("operation", 4096)},${text("target_digest", 64)},
 ${text("device_id", 26)},${text("user_id", 26)},epoch,opened_at,expires_at,
 ${text("challenge_id", 26)},${text("statement_digest", 64)},consumed_at,${text("mac", 64)}
 FROM main.pending_admin_operations WHERE id=?`;

const stores = new WeakMap<object, HubStore>();
const forgetters = new WeakMap<HubStore, Set<(device: string) => void>>();
const read = HubStore.prototype.read,
	write = HubStore.prototype.write,
	assertKey = HubStore.prototype.assertMasterKey;
const derive = MasterKey.prototype.derive;
const requireRoute = Authorizer.prototype.requirePeerRoute,
	requireKind = Authorizer.prototype.requirePeerKind,
	requireDevice = Authorizer.prototype.requirePeerDevice,
	assertGrant = Authorizer.prototype.assertCurrentGrant;

/** Only records created for this very store can gate its challenges. */
export function assertPendingAdminRecords(value: unknown, store: HubStore): void {
	if (value === null || typeof value !== "object" || stores.get(value) !== store)
		refuse("UNAVAILABLE");
}

/** Ends what a device asked for before it lost a right, with the secrets it holds. Nothing revives. */
export function forgetDeviceOperations(store: HubStore, device: string): void {
	for (const forget of forgetters.get(store) ?? []) forget(device);
}

const names = (value: unknown, id: string): boolean =>
	value !== null && typeof value === "object"
		? Object.values(value).some((member) => names(member, id))
		: value === id;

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
	// The hub names the PIN itself, and a backup has no target, so neither request names one.
	if (review.kind === "data.backup" || review.kind === "security.pin-change")
		return request.kind === review.kind;
	if (review.kind === "policy.routing-loosen" || review.kind === "policy.auto-draft-enable")
		return (
			request.kind === review.kind &&
			review.subject.account === request.ids[0] &&
			review.subject.instance === request.ids[1]
		);
	if (review.kind === "security.device-capabilities")
		return (
			request.kind === review.kind &&
			review.subject.device === request.ids[0] &&
			canonicalize(review.subject.capabilities) === canonicalize(request.capabilities)
		);
	if (review.kind === "access.bind-address-add")
		return request.kind === review.kind && review.subject.address === request.address;
	if (review.kind === "access.advertised-addresses-set")
		return (
			request.kind === review.kind &&
			canonicalize(review.subject.addresses) === canonicalize(request.addresses)
		);
	if (request.kind !== review.kind) return false;
	if (
		review.kind === "account.connect" ||
		review.kind === "account.disconnect" ||
		review.kind === "account.mode-full"
	)
		return review.subject.account === request.ids[0];
	// A registered kind's subject names every id that was asked for.
	return request.ids.every((id) => names(review.subject, id));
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
	const secrets = new Map<string, HeldSecret>();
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
	const remaining = (held: Live, now: ClockSample): number =>
		Math.max(
			0,
			Math.floor(Math.min(held.expires - now.wall, PENDING_ADMIN_TTL_MS - (now.mono - held.mono))),
		);
	const erase = (id: string): void => {
		const secret = secrets.get(id);
		if (!secret) return;
		clearTimeout(secret.expiry);
		secret.bytes.fill(0);
		secrets.delete(id);
	};
	const forget = (id: string): void => {
		erase(id);
		live.delete(id);
	};
	const forgetDevice = (device: string): void => {
		for (const [id, held] of live) if (held.device === device) forget(id);
	};
	/** The requester's genuine record, whatever became of it. */
	function owned(db: SqlReader, id: string, device: string): Row {
		const row = load(db, id);
		return row?.device_id === device ? row : refuse("NOT_FOUND");
	}
	/** That record while it can still be approved. */
	function pending(
		row: Row,
		requester: { readonly user: string; readonly epoch: number },
		now: ClockSample,
	): Live {
		const held = live.get(row.id);
		if (
			held &&
			row.consumed_at === null &&
			row.user_id === requester.user &&
			row.epoch === requester.epoch &&
			!ended(held, now)
		)
			return held;
		// Its secret goes at once, and a clock that is set back brings neither of them back.
		if (secrets.has(row.id)) forget(row.id);
		return refuse("STALE");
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
		for (const [id, held] of live) if (ended(held, now)) forget(id);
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
		const row = owned(tx, challenge.target, challenge.device);
		const { takesSecret } = pending(row, challenge, now);
		if (!authorizes(challenge, row) || (takesSecret && !secrets.has(row.id))) refuse("STALE");
		return row;
	}

	const records: PendingAdminRecords = Object.freeze({
		open(
			peer: NativeDevicePeer,
			request: OperationRequest,
			execute: () => OperationReview,
			takesSecret = false,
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
					takesSecret,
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
						const row = owned(db, id, grant.deviceId);
						const held = pending(row, { user: grant.userId, epoch: grant.epoch }, now);
						const operation = requested(row);
						requireRoute.call(authorizer, db, peer, "operation-review", { kind: operation.kind });
						assertGrant.call(authorizer, db, grant);
						return Object.freeze({
							id: row.id,
							operation,
							targetDigest: row.target_digest,
							expiresAt: row.expires_at,
							remainingMs: remaining(held, now),
						});
					}) as PendingAdminOperation,
			);
		},
		hold(
			peer: NativeDevicePeer,
			id: string,
			secret: Uint8Array,
			checkOf: (kind: OperationRequest["kind"]) => OperationSecretCheck | undefined,
		): void {
			guard(() => {
				const left = read.call(store, (db: SqlReader) => {
					requireRoute.call(authorizer, db, peer, "operation-secret");
					const grant = requireDevice.call(authorizer, db, peer, "admin");
					const now = sample(clock);
					const row = owned(db, id, grant.deviceId);
					// Asked before the state, so that such a kind never reads as merely too late.
					const check = checkOf(requested(row).kind) ?? refuse("NOT_FOUND");
					const held = pending(row, { user: grant.userId, epoch: grant.epoch }, now);
					if (secrets.has(id)) refuse("STALE");
					if (!check(secret)) refuse("INVALID_REQUEST");
					assertGrant.call(authorizer, db, grant);
					return remaining(held, now);
				}) as number;
				const bytes = Buffer.alloc(secret.byteLength);
				bytes.set(secret);
				// It also goes when nobody asks for the operation again.
				const expiry = setTimeout(forget, left + 1, id);
				expiry.unref();
				secrets.set(id, { bytes, expiry });
			});
		},
		withSecret<T>(id: string, use: (secret: Uint8Array) => T): T {
			return use(secrets.get(id)?.bytes ?? refuse("STALE"));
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
		settle: forget,
		lock(): void {
			key?.fill(0);
			key = undefined;
			for (const id of [...secrets.keys()]) erase(id);
			live.clear();
			stores.delete(records);
			forgetters.get(store)?.delete(forgetDevice);
		},
	});
	stores.set(records, store);
	forgetters.set(store, (forgetters.get(store) ?? new Set()).add(forgetDevice));
	return records;
}
