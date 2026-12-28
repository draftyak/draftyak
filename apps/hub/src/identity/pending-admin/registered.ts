import { DataClass } from "@draftyak/protocol/data-class";
import { type OperationRequest, OperationReview } from "@draftyak/protocol/device-api";
import { jcsSha256 } from "@draftyak/protocol/hash";
import type { HubMode } from "@draftyak/protocol/hub-runtime";
import type { AdminKind } from "@draftyak/protocol/statements/admin";
import { type AdminOps, approveDeviceAdminOp, hasAdminOp } from "../../authz/admin-ops.ts";
import { Authorizer } from "../../authz/authorizer.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import { WorkDatabase, type WorkScope } from "../../jobs/database.ts";
import type { Clock } from "../../kernel/clock.ts";
import type { HubApprovalWindow } from "../../kernel/composition.ts";
import { newId } from "../../kernel/ids.ts";
import { assertHubSessionAdmission, type HubSession } from "../../lifecycle/session.ts";
import {
	assertStoreTransaction,
	HubStore,
	type SqlReader,
	type SqlTransaction,
} from "../../store/store.ts";
import { consumeAdminChallengeContext } from "../challenges.ts";
import type { AdminAcceptContext } from "../challenges-admin.ts";
import { type ClockSample, guard, refuse, sample } from "../challenges-support.ts";
import { type DeviceFacts, type DeviceGrant, DeviceRegistry } from "../devices.ts";
import { PENDING_ADMIN_TTL_MS } from "./records.ts";
import { type AdminSubject, createAdminSubjects, moduleData } from "./subjects.ts";

/** What a module answers the device that approved one of its operations. */
export interface ModuleAnswer {
	/** 200, or the status of an error. */
	readonly status: number;
	readonly body: AdminSubject;
}
export interface RegisteredPrepared {
	readonly fields: { readonly op: string; readonly kind: AdminKind; readonly digest: string };
	readonly dataClass: DataClass;
	readonly operationVersion: number;
}
/** The operations of the kinds a composed module reviews and runs. */
export interface RegisteredAdminOperations {
	/** Whether a device may ask for the kind: it needs both a builder and a handler. */
	serves(kind: string): boolean;
	open(peer: NativeDevicePeer, request: OperationRequest): OperationReview;
	review(peer: NativeDevicePeer, id: string): OperationReview;
	/** The module's own answer to a confirmed admin device; NOT_FOUND without a module. */
	authorization(peer: NativeDevicePeer, id: string): ModuleAnswer;
	owns(id: string): boolean;
	/** One store write. What it approved starts once it has committed. */
	write<T>(work: (tx: SqlTransaction, scope: WorkScope) => T): T;
	assertScope(tx: SqlTransaction, scope: WorkScope): void;
	abortScope(scope: WorkScope): void;
	prepare(
		tx: SqlTransaction,
		scope: WorkScope,
		peer: NativeDevicePeer,
		id: string,
	): RegisteredPrepared;
	apply(tx: SqlTransaction, scope: WorkScope, context: AdminAcceptContext): void;
	lock(): void;
}
export interface RegisteredAdminOptions {
	readonly session: HubSession;
	readonly authorizer: Authorizer;
	readonly clock: Clock;
	/** How the hub runs, which a module's reviews may depend on; without it none is served. */
	readonly mode: HubMode | undefined;
}

interface Live {
	readonly id: string;
	readonly kind: AdminKind;
	readonly ids: readonly string[];
	readonly subject: AdminSubject;
	readonly digest: string;
	readonly grant: DeviceGrant;
	readonly wall: number;
	readonly mono: number;
	readonly expires: number;
}

// An operation never changes after its review, so it has one version.
const VERSION = 1;
const MAX_LIVE = 256;
const stores = new WeakMap<object, HubStore>();
const read = HubStore.prototype.read;
const registryFacts = DeviceRegistry.prototype.facts;
const requireKind = Authorizer.prototype.requirePeerKind,
	requireDevice = Authorizer.prototype.requirePeerDevice,
	assertGrant = Authorizer.prototype.assertCurrentGrant;

/** Only operations created for this very store can take its challenges. */
export function assertRegisteredAdminOperations(
	value: unknown,
	store: HubStore,
): asserts value is RegisteredAdminOperations {
	if (value === null || typeof value !== "object" || stores.get(value) !== store)
		refuse("UNAVAILABLE");
}

const samePrincipal = (left: DeviceGrant, right: DeviceGrant): boolean =>
	left.deviceId === right.deviceId &&
	left.userId === right.userId &&
	left.ownerUserId === right.ownerUserId &&
	left.epoch === right.epoch &&
	left.approvalKey === right.approvalKey;

/**
 * Lets a device ask for, review and approve what the session's composed module registered. The
 * module describes and runs an operation; who may approve it, the PIN, the one use and the two
 * minutes stay the hub's. Live operations are in memory only, so none survives a restart.
 */
export function createRegisteredAdminOperations(
	options: RegisteredAdminOptions,
): RegisteredAdminOperations {
	const { session, authorizer, clock, mode } = options;
	const { store, devices, composition } = session;
	const database = new WorkDatabase(store);
	const subjects = createAdminSubjects();
	const live = new Map<string, Live>();
	let starts: Array<() => void> | undefined;
	let locked = false;

	const window: HubApprovalWindow | undefined = guard(() => {
		const opened =
			mode === undefined
				? undefined
				: composition?.approvalWindow(
						Object.freeze({
							mode,
							device: (id: string) =>
								read.call(store, (db: SqlReader) => registryFacts.call(devices, db, id)) as
									| DeviceFacts
									| undefined,
						}),
					);
		for (const [kind, subject] of Object.entries(opened?.subjects ?? {}))
			subjects.registerAdminSubject(kind, subject);
		subjects.seal();
		return opened;
	});
	const adminOps: AdminOps | undefined = window && composition?.adminOps;

	const active = (): void => {
		if (locked) refuse("UNAVAILABLE");
		assertHubSessionAdmission(session);
	};
	const ended = (op: Live, now: ClockSample): boolean =>
		now.wall < op.wall ||
		now.wall > op.expires ||
		now.mono < op.mono ||
		now.mono - op.mono > PENDING_ADMIN_TTL_MS;
	/** The asking device's own operation, while it can be approved. */
	function current(
		db: SqlReader,
		peer: NativeDevicePeer,
		id: string,
	): { readonly op: Live; readonly now: ClockSample } {
		active();
		const op = live.get(id) ?? refuse("STALE");
		const now = sample(clock);
		const grant = requireKind.call(authorizer, db, peer, op.kind);
		if (ended(op, now) || !samePrincipal(op.grant, grant)) refuse("STALE");
		assertGrant.call(authorizer, db, grant);
		return { op, now };
	}
	const show = (op: Live, now: ClockSample): OperationReview => {
		const shown = OperationReview.safeParse({
			id: op.id,
			kind: op.kind,
			digest: op.digest,
			subject: op.subject,
			expiresAt: op.expires,
			remainingMs: Math.max(
				0,
				Math.floor(Math.min(op.expires - now.wall, PENDING_ADMIN_TTL_MS - (now.mono - op.mono))),
			),
		});
		return shown.success ? shown.data : refuse("UNAVAILABLE");
	};
	const serves = (kind: string): boolean =>
		adminOps !== undefined && subjects.has(kind) && hasAdminOp(adminOps, kind);
	function assertScope(tx: SqlTransaction, scope: WorkScope): void {
		active();
		assertStoreTransaction(store, tx);
		if (database.sql(scope) !== tx) refuse("UNAVAILABLE");
	}

	const operations: RegisteredAdminOperations = Object.freeze({
		serves,
		open(peer: NativeDevicePeer, request: OperationRequest): OperationReview {
			return guard(() => {
				active();
				const { kind, ids, ...wanted } = request;
				// A builder gets the ids alone, so it couldn't show whatever else the request wants.
				if (kind === "pair-confirm" || Object.keys(wanted).length > 0 || !serves(kind))
					return refuse("KIND_UNAVAILABLE");
				const now = sample(clock);
				for (const [id, op] of live) if (ended(op, now)) live.delete(id);
				if (live.size >= MAX_LIVE) refuse("UNAVAILABLE");
				const grant = read.call(store, (db: SqlReader) =>
					requireKind.call(authorizer, db, peer, kind),
				) as DeviceGrant;
				const asked = Object.freeze([...ids]);
				const subject = subjects.build(kind, asked, grant.deviceId);
				active();
				const op: Live = Object.freeze({
					id: newId(now.wall),
					kind,
					ids: asked,
					subject,
					digest: jcsSha256(subject),
					grant,
					wall: now.wall,
					mono: now.mono,
					expires: now.wall + PENDING_ADMIN_TTL_MS,
				});
				const shown = show(op, now);
				live.set(op.id, op);
				return shown;
			});
		},
		review(peer: NativeDevicePeer, id: string): OperationReview {
			return guard(
				() =>
					read.call(store, (db: SqlReader) => {
						const { op, now } = current(db, peer, id);
						return show(op, now);
					}) as OperationReview,
			);
		},
		authorization(peer: NativeDevicePeer, id: string): ModuleAnswer {
			return guard(() => {
				active();
				const { deviceId } = read.call(store, (db: SqlReader) =>
					requireDevice.call(authorizer, db, peer, "admin"),
				) as DeviceGrant;
				if (!window) return refuse("NOT_FOUND");
				let answer: unknown;
				try {
					answer = window.authorization(id, deviceId);
				} catch {
					return refuse("UNAVAILABLE");
				}
				const { status, body } = moduleData(answer);
				if (typeof status !== "number" || (status !== 200 && (status < 400 || status > 599)))
					return refuse("UNAVAILABLE");
				return Object.freeze({ status, body: moduleData(body) });
			});
		},
		owns: (id: string): boolean => live.has(id),
		write<T>(work: (tx: SqlTransaction, scope: WorkScope) => T): T {
			active();
			if (starts) refuse("UNAVAILABLE");
			const approved: Array<() => void> = [];
			starts = approved;
			let result: T;
			try {
				result = database.write((scope) => work(database.sql(scope), scope));
			} finally {
				starts = undefined;
			}
			// The approval is on disk now, whatever its operation does next.
			for (const start of approved) start();
			return result;
		},
		assertScope,
		abortScope: (scope: WorkScope): void => database.abort(scope),
		prepare(
			tx: SqlTransaction,
			scope: WorkScope,
			peer: NativeDevicePeer,
			id: string,
		): RegisteredPrepared {
			assertScope(tx, scope);
			const { op } = current(tx, peer, id);
			return Object.freeze({
				fields: Object.freeze({ op: op.id, kind: op.kind, digest: op.digest }),
				dataClass: DataClass.parse("hub.state"),
				operationVersion: VERSION,
			});
		},
		apply(tx: SqlTransaction, scope: WorkScope, context: AdminAcceptContext): void {
			const facts = consumeAdminChallengeContext(context, operations, tx, scope);
			const { statement } = facts;
			const { op } = current(tx, facts.peer, statement.op);
			if (
				!adminOps ||
				!starts ||
				statement.kind !== op.kind ||
				statement.digest !== op.digest ||
				facts.operationVersion !== VERSION ||
				facts.deviceId !== op.grant.deviceId ||
				facts.owner !== op.grant.ownerUserId ||
				facts.epoch !== op.grant.epoch ||
				facts.approvalKey !== op.grant.approvalKey
			)
				refuse("STALE");
			const start = approveDeviceAdminOp(
				adminOps,
				tx,
				Object.freeze({
					id: op.id,
					kind: op.kind,
					ids: op.ids,
					approval: Object.freeze({
						device: op.grant.deviceId,
						approvedAt: facts.now.wall,
						subject: op.subject,
					}),
				}),
			);
			starts.push(() => {
				live.delete(op.id);
				start();
			});
		},
		lock(): void {
			locked = true;
			live.clear();
			stores.delete(operations);
		},
	});
	stores.set(operations, store);
	return operations;
}
