import { types } from "node:util";
import type { DataClass } from "@draftyak/protocol/data-class";
import {
	AdminPinChangeSubject,
	OperationRequest,
	OperationReview,
} from "@draftyak/protocol/device-api";
import { jcsSha256 } from "@draftyak/protocol/hash";
import { AuditChain } from "../../audit/chain.ts";
import { Authorizer, assertAuthorizerStore } from "../../authz/authorizer.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import { WorkDatabase, type WorkScope } from "../../jobs/database.ts";
import type { Clock } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import { HubStore, type SqlReader, type SqlTransaction } from "../../store/store.ts";
import { NativeAdminError, refuseAdminOperation as refuse } from "../admin-errors.ts";
import { consumeAdminChallengeContext } from "../challenges.ts";
import { type AdminAcceptContext, pinChangePinScope } from "../challenges-admin.ts";
import { type ClockSample, dataCopy, sample } from "../challenges-support.ts";
import { type DeviceGrant, DeviceRegistry } from "../devices.ts";
import type { HubIdentity } from "../hub-key.ts";
import { currentPinVersion, type PinReplacement, PinService, validPinBytes } from "../pin.ts";
import {
	assertPendingAdminRecords,
	MAX_PENDING_ADMIN,
	type OperationSecretCheck,
	PENDING_ADMIN_TTL_MS,
	type PendingAdminRecords,
} from "./records.ts";

const KIND = "security.pin-change";
/** The new PIN is the operation's secret: 6 to 64 ASCII digits. */
export const pinChangeSecret: OperationSecretCheck = validPinBytes;

export interface PinChangePrepared {
	readonly fields: { readonly op: string; readonly kind: typeof KIND; readonly digest: string };
	readonly dataClass: DataClass;
	/** The version of the PIN that the change replaces. */
	readonly operationVersion: number;
}
/** The issuer of PIN changes for one store, as the challenge service drives it. */
export interface PinChangeOperations {
	open(peer: NativeDevicePeer, request: OperationRequest): OperationReview;
	review(peer: NativeDevicePeer, id: string): OperationReview;
	owns(id: string): boolean;
	write<T>(work: (tx: SqlTransaction, scope: WorkScope) => T): T;
	assertScope(tx: SqlTransaction, scope: WorkScope): void;
	abortScope(scope: WorkScope): void;
	prepare(
		tx: SqlTransaction,
		scope: WorkScope,
		peer: NativeDevicePeer,
		id: string,
	): PinChangePrepared;
	/** Argon2id is slow, so the new PIN is hashed before the accepting transaction starts. */
	hash(id: string): Promise<PinReplacement>;
	apply(
		tx: SqlTransaction,
		scope: WorkScope,
		context: AdminAcceptContext,
		hashed: PinReplacement | undefined,
	): void;
	lock(): void;
}
export interface PinChangeOperationsOptions {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly pins: PinService;
	readonly devices: DeviceRegistry;
	readonly authorizer: Authorizer;
	readonly identity: HubIdentity;
	readonly records: PendingAdminRecords;
	readonly clock: Clock;
}

interface Change {
	readonly id: string;
	readonly owner: string;
	readonly epoch: number;
	readonly subject: AdminPinChangeSubject;
	readonly digest: string;
	readonly wall: number;
	readonly mono: number;
	readonly expires: number;
}

const issuers = new WeakMap<object, HubStore>();
const read = HubStore.prototype.read;
const workWrite = WorkDatabase.prototype.write,
	workSql = WorkDatabase.prototype.sql,
	workAbort = WorkDatabase.prototype.abort;
const appendAudit = AuditChain.prototype.append;
const registryStore = DeviceRegistry.prototype.assertStore,
	registryIdentity = DeviceRegistry.prototype.assertIdentity,
	registryState = DeviceRegistry.prototype.state;
const requirePeer = Authorizer.prototype.requirePeerDevice,
	assertGrant = Authorizer.prototype.assertCurrentGrant;
const prepareReplacement = PinService.prototype.prepareReplacement,
	replacePin = PinService.prototype.replace,
	discardPin = PinService.prototype.discard;

function guard<T>(work: () => T): T {
	try {
		return work();
	} catch (error) {
		throw error instanceof NativeAdminError ? error : new NativeAdminError();
	}
}

/** Only an issuer created for this very store can gate its challenges. */
export function assertPinChangeOperations(value: unknown, store: HubStore): void {
	if (value === null || typeof value !== "object" || issuers.get(value) !== store) refuse();
}
export function pinChangeOperations(value: unknown): PinChangeOperations {
	if (value === null || typeof value !== "object" || !issuers.has(value)) refuse();
	return value as PinChangeOperations;
}

/**
 * An open change lives in memory beside its pending record. What it may replace is read from the
 * hub's own rows again at every step, so a change of the PIN in between makes it stale.
 */
export function createPinChangeOperations(
	options: PinChangeOperationsOptions,
): PinChangeOperations {
	const { store, audit, pins, devices, authorizer, identity, records, clock } = options;
	const live = new Map<string, Change>();
	const database = guard(() => {
		if ([store, audit, pins, devices, authorizer, identity, clock].some(types.isProxy)) refuse();
		registryStore.call(devices, store);
		registryIdentity.call(devices, identity);
		assertAuthorizerStore(authorizer, store);
		assertPendingAdminRecords(records, store);
		discardPin.call(pins, Object.freeze(Object.create(null)));
		sample(clock);
		return new WorkDatabase(store);
	});

	const ended = (change: Change, now: ClockSample): boolean =>
		now.wall < change.wall ||
		now.wall > change.expires ||
		now.mono < change.mono ||
		now.mono - change.mono > PENDING_ADMIN_TTL_MS;
	/** Whose PIN is in force and which one, from the hub's own rows. */
	function current(
		db: SqlReader,
	): Pick<Change, "owner" | "epoch" | "subject" | "digest"> | undefined {
		const { bootstrapDone, ownerUserId: owner, epoch } = registryState.call(devices, db);
		const pinVersion = owner === null ? undefined : currentPinVersion(db, owner);
		if (!bootstrapDone || owner === null || pinVersion === undefined) return undefined;
		const subject = AdminPinChangeSubject.parse({ scope: "pin", ownerUserId: owner, pinVersion });
		return { owner, epoch, subject, digest: jcsSha256(subject) };
	}
	function grant(
		db: SqlReader,
		peer: NativeDevicePeer,
		{ owner, epoch }: Pick<Change, "owner" | "epoch">,
	): DeviceGrant {
		const held = requirePeer.call(authorizer, db, peer, "admin");
		if (held.userId !== owner || held.ownerUserId !== owner || held.epoch !== epoch)
			refuse("STALE");
		assertGrant.call(authorizer, db, held);
		return held;
	}
	/** The change while its time runs and the PIN it was opened for is still the one in force. */
	function due(
		db: SqlReader,
		peer: NativeDevicePeer,
		id: string,
	): { readonly change: Change; readonly device: DeviceGrant; readonly now: ClockSample } {
		const change = live.get(id) ?? refuse("STALE");
		const now = sample(clock);
		const today = current(db);
		if (ended(change, now) || today?.digest !== change.digest || today.epoch !== change.epoch)
			refuse("STALE");
		return { change, device: grant(db, peer, change), now };
	}
	function describe(change: Change, now: ClockSample): OperationReview {
		return OperationReview.parse({
			id: change.id,
			kind: KIND,
			digest: change.digest,
			subject: change.subject,
			expiresAt: change.expires,
			remainingMs: Math.max(
				0,
				Math.floor(
					Math.min(change.expires - now.wall, PENDING_ADMIN_TTL_MS - (now.mono - change.mono)),
				),
			),
		});
	}
	const write = <T>(work: (tx: SqlTransaction, scope: WorkScope) => T): T =>
		guard(
			() =>
				workWrite.call(database, (scope: WorkScope) =>
					work(workSql.call(database, scope), scope),
				) as T,
		);
	/** Part of a larger transaction: what fails here can't be committed by catching the error. */
	const within = <T>(tx: SqlTransaction, scope: WorkScope, work: () => T): T =>
		guard(() => {
			try {
				if (workSql.call(database, scope) !== tx) refuse();
				return work();
			} catch (error) {
				workAbort.call(database, scope);
				throw error;
			}
		});

	const operations: PinChangeOperations = Object.freeze({
		open(peer: NativeDevicePeer, raw: OperationRequest): OperationReview {
			const request = guard(() => OperationRequest.safeParse(dataCopy(raw)));
			if (!request.success || request.data.kind !== KIND) return refuse("INVALID_REQUEST");
			const opened = write((tx) => {
				const now = sample(clock);
				// Without a PIN there is nothing to replace and nothing to approve it with.
				const today = current(tx) ?? refuse();
				const { deviceId } = grant(tx, peer, today);
				for (const [id, old] of live) if (ended(old, now)) live.delete(id);
				if (live.size >= MAX_PENDING_ADMIN) refuse();
				const change: Change = Object.freeze({
					...today,
					id: newId(now.wall),
					wall: now.wall,
					mono: now.mono,
					expires: now.wall + PENDING_ADMIN_TTL_MS,
				});
				appendAudit.call(audit, tx, {
					id: newId(now.wall),
					at: now.wall,
					action: "admin.pin_change.opened",
					actor: { kind: "device", id: deviceId },
					refs: { user: change.owner, operation: change.id },
				});
				grant(tx, peer, change);
				return change;
			});
			live.set(opened.id, opened);
			return guard(() => describe(opened, sample(clock)));
		},
		review: (peer: NativeDevicePeer, id: string): OperationReview =>
			guard(
				() =>
					read.call(store, (db: SqlReader) => {
						const { change, now } = due(db, peer, id);
						return describe(change, now);
					}) as OperationReview,
			),
		owns: (id: string): boolean => live.has(id),
		write,
		assertScope: (tx: SqlTransaction, scope: WorkScope): void => within(tx, scope, () => undefined),
		abortScope: (scope: WorkScope): void => workAbort.call(database, scope),
		prepare: (
			tx: SqlTransaction,
			scope: WorkScope,
			peer: NativeDevicePeer,
			id: string,
		): PinChangePrepared =>
			within(tx, scope, () => {
				const { change } = due(tx, peer, id);
				return Object.freeze({
					fields: Object.freeze({ op: change.id, kind: KIND, digest: change.digest }),
					dataClass: "hub.state",
					operationVersion: change.subject.pinVersion,
				});
			}),
		async hash(id: string): Promise<PinReplacement> {
			const { owner, subject } = live.get(id) ?? refuse("STALE");
			return records.withSecret(id, (secret) =>
				prepareReplacement.call(pins, owner, secret, subject.pinVersion),
			);
		},
		apply: (
			tx: SqlTransaction,
			scope: WorkScope,
			context: AdminAcceptContext,
			hashed: PinReplacement | undefined,
		): void =>
			within(tx, scope, () => {
				const facts = consumeAdminChallengeContext(context, operations, tx, scope);
				const { statement } = facts;
				const { change, device, now } = due(tx, facts.peer, statement.op);
				if (
					!hashed ||
					statement.kind !== KIND ||
					statement.digest !== change.digest ||
					statement.hub !== identity.hid ||
					statement.epoch !== change.epoch ||
					statement.device !== device.deviceId ||
					facts.owner !== change.owner ||
					facts.epoch !== change.epoch ||
					facts.deviceId !== device.deviceId ||
					facts.approvalKey !== device.approvalKey ||
					facts.operationVersion !== change.subject.pinVersion ||
					now.wall < facts.now.wall ||
					now.mono < facts.now.mono
				)
					return refuse("STALE");
				replacePin.call(
					pins,
					tx,
					hashed,
					change.owner,
					pinChangePinScope(change.id, statement.nonce),
					{ device: device.deviceId, operation: change.id },
				);
			}),
		lock(): void {
			live.clear();
			issuers.delete(operations);
		},
	});
	issuers.set(operations, store);
	return operations;
}
