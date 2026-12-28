import { randomBytes } from "node:crypto";
import {
	type Accepted,
	type AdminOperationReview,
	Challenge,
	type OperationRequest,
	OperationReview,
	type SignedEnvelope,
} from "@draftyak/protocol/device-api";
import { jcsSha256 } from "@draftyak/protocol/hash";
import { canonicalize } from "@draftyak/protocol/jcs";
import { toBase64Url } from "@draftyak/protocol/scalars";
import {
	openTypedStatement,
	parseStatement,
	STATEMENT_TTL_MS,
} from "@draftyak/protocol/statements";
import type { AdminStatement } from "@draftyak/protocol/statements/admin";
import { AuditChain } from "../../audit/chain.ts";
import { Authorizer } from "../../authz/authorizer.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import type { WorkScope } from "../../jobs/database.ts";
import type { Clock } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import type { HubSession } from "../../lifecycle/session.ts";
import { HubStore, type SqlReader, type SqlTransaction } from "../../store/store.ts";
import {
	type AdminAcceptContext,
	type AdminAcceptedFacts,
	adminOperationPinScope,
	type DelegatedAdminKind,
	delegateAdminApprovals,
} from "../challenges-admin.ts";
import {
	ChallengeError,
	type ClockSample,
	failure,
	guard,
	refuse,
	sample,
} from "../challenges-support.ts";
import type { DeviceGrant } from "../devices.ts";
import { type PinProof, PinService } from "../pin.ts";
import type { PendingAdminChallenge, PendingAdminRecords } from "./records.ts";

/** Runs `work` in one transaction of whoever makes the change, and passes on what it throws. */
export type Transact = <T>(work: (scope: WorkScope, sql: SqlTransaction) => T) => T;

/** What an operation would change right now, and how. */
export interface ApprovalTarget {
	readonly subject: AdminOperationReview["subject"];
	readonly version: number;
	readonly write: Transact;
	/** What takes time. It runs once the PIN was right; then the target is read once more. */
	prepare?(): Promise<void>;
	/** With a `pinScope` it has to use up `pin` itself. Without one that has happened already. */
	apply(scope: WorkScope, sql: SqlTransaction, facts: AdminAcceptedFacts, pin: PinProof): void;
	committed?(): void;
}
/** One change that a device asked for. */
export interface ApprovalOperation {
	readonly id: string;
	readonly kind: DelegatedAdminKind;
	readonly digest: string;
	readonly version: number;
	readonly expiresAt: number;
	/** Ids for the approval's audit row besides its own. Left out when `apply` writes the one row. */
	readonly refs?: Readonly<Record<string, string>>;
	/** The scope of the PIN when `apply` uses the PIN up itself. */
	readonly pinScope?: string;
	/** Reads again what it would change. */
	target(peer: NativeDevicePeer): ApprovalTarget;
}
/** How the device channel asks for one kind of change, and shows it again. */
export interface AdminExecutor {
	readonly statement: "admin.v1";
	open(peer: NativeDevicePeer, request: OperationRequest): OperationReview;
	review(peer: NativeDevicePeer, id: string): OperationReview;
}
export type AdminExecutors = readonly (readonly [DelegatedAdminKind, AdminExecutor])[];
export interface AdminApprovals {
	/** Keeps the operation until it expires or is approved, and shows it. */
	add(operation: ApprovalOperation, subject: ApprovalTarget["subject"]): OperationReview;
	review(peer: NativeDevicePeer, id: string): OperationReview;
	/** Whether an approval of it is being checked at this moment. */
	checking(id: string): boolean;
	/** Forgets an operation that nobody can approve any more. */
	drop(id: string): void;
	lock(): void;
}
export interface AdminApprovalParts {
	readonly session: Pick<HubSession, "store" | "audit" | "identity" | "pins">;
	readonly authorizer: Authorizer;
	readonly records: PendingAdminRecords;
	readonly clock: Clock;
}

interface OpenChallenge extends PendingAdminChallenge {
	readonly statement: AdminStatement;
	readonly encoded: string;
	readonly approvalKey: string;
	readonly issued: ClockSample;
}
interface Held {
	readonly operation: ApprovalOperation;
	challenge: OpenChallenge | undefined;
	checking: boolean;
}

const STATEMENT = "admin.v1";
const SPENT = "SELECT 1 FROM main.pending_admin_operations WHERE id=? AND consumed_at IS NOT NULL";
const read = HubStore.prototype.read,
	write = HubStore.prototype.write;
const requireRoute = Authorizer.prototype.requirePeerRoute,
	requireKind = Authorizer.prototype.requirePeerKind;
const append = AuditChain.prototype.append;
const verifyPin = PinService.prototype.verify,
	consumePin = PinService.prototype.consume,
	usedPin = PinService.prototype.used,
	discardPin = PinService.prototype.discard;

const sameDevice = (grant: DeviceGrant, held: OpenChallenge): boolean =>
	grant.deviceId === held.device &&
	grant.userId === held.user &&
	grant.epoch === held.epoch &&
	grant.approvalKey === held.approvalKey;

/** What the owner approved, for the one part of the hub that makes the change. */
export interface ApprovalContexts {
	/** Refuses unless `work` uses the approval up. */
	run(
		scope: WorkScope,
		sql: SqlTransaction,
		facts: AdminAcceptedFacts,
		work: (context: AdminAcceptContext) => void,
	): void;
	/** Tells what was approved: once, and only in the transaction that uses it up. */
	consume(context: AdminAcceptContext, sql: SqlTransaction, scope: WorkScope): AdminAcceptedFacts;
}
/** Each caller gets contexts of its own, which nobody else's `consume` takes. */
export function approvalContexts(): ApprovalContexts {
	const open = new WeakMap<
		AdminAcceptContext,
		{
			readonly sql: SqlTransaction;
			readonly scope: WorkScope;
			readonly facts: AdminAcceptedFacts;
			used: boolean;
		}
	>();
	return Object.freeze({
		run(scope, sql, facts, work) {
			const context = Object.freeze(Object.create(null)) as AdminAcceptContext;
			const approval = { sql, scope, facts, used: false };
			open.set(context, approval);
			work(context);
			if (!approval.used) refuse("UNAVAILABLE");
		},
		consume(context, sql, scope) {
			const approval = open.get(context);
			if (!approval || approval.used || approval.sql !== sql || approval.scope !== scope)
				return refuse("UNAVAILABLE");
			approval.used = true;
			return approval.facts;
		},
	} satisfies ApprovalContexts);
}

/**
 * The owner's answer to an administrative change: the challenge, the device's signature and the PIN
 * are checked here, and used up in the very transaction that makes the change.
 */
export function createAdminApprovals(parts: AdminApprovalParts): AdminApprovals {
	const { session, authorizer, records, clock } = parts;
	const { store, audit, identity, pins } = session;
	const wall = (): number => sample(clock).wall;
	const operations = new Map<string, Held>();

	/** Reads the target again; it has to be the one that was opened. */
	const current = (peer: NativeDevicePeer, { operation }: Held): ApprovalTarget => {
		const target = operation.target(peer);
		if (target.version !== operation.version || jcsSha256(target.subject) !== operation.digest)
			refuse("STALE");
		return target;
	};
	const shown = (
		{ operation }: Held,
		{ subject }: Pick<ApprovalTarget, "subject">,
	): OperationReview => {
		const { id, kind, digest, expiresAt } = operation;
		const remainingMs = Math.max(0, expiresAt - wall());
		return OperationReview.parse({ id, kind, digest, subject, expiresAt, remainingMs });
	};

	const issue = (peer: NativeDevicePeer, held: Held): Challenge =>
		guard(() => {
			current(peer, held);
			const { id, kind, digest } = held.operation;
			const issued = sample(clock);
			const challenge = write.call(store, (tx: SqlTransaction): OpenChallenge => {
				requireRoute.call(authorizer, tx, peer, "challenge", { kind: STATEMENT });
				const grant = requireKind.call(authorizer, tx, peer, kind);
				const { deviceId: device, userId: user, epoch, approvalKey } = grant;
				const nonce = toBase64Url(randomBytes(16));
				const time = { iat: issued.wall, exp: issued.wall + STATEMENT_TTL_MS };
				const base = { v: 1, hub: identity.hid, epoch, device, nonce, ...time } as const;
				const bytes = Buffer.from(canonicalize({ ...base, op: id, kind, digest }));
				const statement = parseStatement(STATEMENT, bytes) ?? refuse("UNAVAILABLE");
				const asked = { id: newId(issued.wall), kind: STATEMENT, target: id, device, user, epoch };
				records.bind(tx, { ...asked, bytes });
				return { ...asked, bytes, statement, encoded: toBase64Url(bytes), approvalKey, issued };
			}) as OpenChallenge;
			held.challenge = challenge;
			return Challenge.parse({ kind: STATEMENT, id, statement: challenge.encoded });
		});

	const accept = async (
		peer: NativeDevicePeer,
		held: Held,
		{ statement: encoded, signature, pin }: SignedEnvelope,
		ready: () => void,
	): Promise<Accepted> => {
		const { operation } = held;
		const { id, kind, refs } = operation;
		const challenge = guard(
			() =>
				read.call(store, (db: SqlReader) => {
					const grant = requireKind.call(authorizer, db, peer, kind);
					const open = held.challenge;
					if (!open || !sameDevice(grant, open) || open.encoded !== encoded)
						return refuse("CHALLENGE_INVALID");
					return open;
				}) as OpenChallenge,
		);
		const { statement, bytes, issued } = challenge;
		const pinScope = operation.pinScope ?? adminOperationPinScope(id, statement.nonce, kind);
		/** The device's rights and key, its signature and the time, as they are at this moment. */
		const approver = (db: SqlReader): DeviceGrant => {
			const grant = requireKind.call(authorizer, db, peer, kind);
			const now = sample(clock);
			const passed = [now.wall - issued.wall, now.mono - issued.mono];
			if (!sameDevice(grant, challenge) || passed.some((ms) => ms < 0 || ms > STATEMENT_TTL_MS))
				refuse("CHALLENGE_INVALID");
			if (now.wall > operation.expiresAt) refuse("STALE");
			if (!openTypedStatement(STATEMENT, bytes, signature, grant.approvalKey))
				refuse("SIGNATURE_INVALID");
			return grant;
		};
		/** The target as it is now, while the approval still counts. */
		const standing = (): ApprovalTarget => {
			ready();
			// The device first: the target's own part may have no code for lost rights.
			read.call(store, approver);
			return current(peer, held);
		};
		const record = (tx: SqlTransaction, action: string, refs: Record<string, string>): void => {
			const actor = { kind: "device", id: challenge.device } as const;
			append.call(audit, tx, { id: newId(), at: wall(), action, actor, refs });
		};
		/** Whether the store holds the used-up approval. If it can't say, a deletion looks for itself. */
		const saved = (target: ApprovalTarget): boolean => {
			try {
				return read.call(store, (db: SqlReader) => db.get(SPENT, [id])) !== undefined;
			} catch (error) {
				target.committed?.();
				throw error;
			}
		};
		// Taken out while it is checked, so that a second attempt at the same time finds none.
		held.challenge = undefined;
		held.checking = true;
		let proof: PinProof | undefined;
		try {
			read.call(store, approver);
			const verified = await verifyPin.call(pins, challenge.user, pin, pinScope);
			proof = verified;
			let target = standing();
			if (target.prepare) {
				await target.prepare();
				target = standing();
			}
			let accepted: Accepted | undefined;
			let fault: unknown;
			try {
				target.write((scope, sql) => {
					const grant = approver(sql);
					if (operation.pinScope === undefined)
						consumePin.call(pins, sql, verified, grant.userId, pinScope);
					records.consume(sql, challenge);
					const facts: AdminAcceptedFacts = Object.freeze({
						statement: Object.freeze(statement),
						peer,
						operationVersion: operation.version,
						owner: grant.ownerUserId,
						epoch: grant.epoch,
						deviceId: grant.deviceId,
						approvalKey: grant.approvalKey,
						now: sample(clock),
						challengeId: challenge.id,
					});
					target.apply(scope, sql, facts, verified);
					if (!usedPin.call(pins, verified)) refuse("UNAVAILABLE");
					if (refs)
						record(sql, `admin.${kind.replace(/[.-]/g, "_")}.approved`, { ...refs, operation: id });
					// The change itself may have taken time or changed rights.
					approver(sql);
					accepted = Object.freeze({ kind: STATEMENT, id });
				});
			} catch (error) {
				fault = error;
			}
			// It can still fail after its commit, or not say that it took the change back.
			if (!accepted || !saved(target)) throw fault ?? new ChallengeError("UNAVAILABLE");
			operations.delete(id);
			target.committed?.();
			return accepted;
		} catch (error) {
			const refusal = failure(error);
			// Only a hub that couldn't answer lets the device try the same challenge again.
			if (refusal.wire === "UNAVAILABLE") held.challenge ??= challenge;
			else
				try {
					const action = `challenge.refused.${refusal.code.toLowerCase()}`;
					write.call(store, (tx: SqlTransaction) =>
						record(tx, action, { challenge: challenge.id }),
					);
				} catch {
					/* The refusal stands without its audit record. */
				}
			throw refusal;
		} finally {
			held.checking = false;
			if (proof) discardPin.call(pins, proof);
		}
	};

	delegateAdminApprovals(records, (id) => {
		const held = operations.get(id);
		return (
			held && {
				issue: (peer) => issue(peer, held),
				accept: (peer, envelope, ready) => accept(peer, held, envelope, ready),
			}
		);
	});
	return Object.freeze({
		add(operation: ApprovalOperation, subject: ApprovalTarget["subject"]): OperationReview {
			const at = wall();
			for (const [id, held] of operations) if (held.operation.expiresAt < at) operations.delete(id);
			const held: Held = { operation, challenge: undefined, checking: false };
			operations.set(operation.id, held);
			return shown(held, { subject });
		},
		review(peer: NativeDevicePeer, id: string): OperationReview {
			const held = operations.get(id) ?? refuse("STALE");
			return shown(held, current(peer, held));
		},
		checking: (id: string): boolean => operations.get(id)?.checking ?? false,
		drop: (id: string) => void operations.delete(id),
		lock: () => operations.clear(),
	});
}
