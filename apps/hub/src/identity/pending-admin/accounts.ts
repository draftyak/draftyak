import { randomBytes } from "node:crypto";
import {
	type Accepted,
	type AdminAccountConnectSubject,
	type AdminAccountSubject,
	Challenge,
	type OperationRequest,
	OperationReview,
	type SignedEnvelope,
} from "@draftyak/protocol/device-api";
import type { Account } from "@draftyak/protocol/entities/account";
import { jcsSha256 } from "@draftyak/protocol/hash";
import { canonicalize } from "@draftyak/protocol/jcs";
import { toBase64Url } from "@draftyak/protocol/scalars";
import {
	openTypedStatement,
	parseStatement,
	STATEMENT_TTL_MS,
} from "@draftyak/protocol/statements";
import type { AdminStatement } from "@draftyak/protocol/statements/admin";
import { NativeAccounts } from "../../accounts/records.ts";
import { AuditChain } from "../../audit/chain.ts";
import { Authorizer } from "../../authz/authorizer.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import { EventLog } from "../../events/log.ts";
import { isThenable } from "../../extensions/values.ts";
import { WorkDatabase, type WorkScope } from "../../jobs/database.ts";
import { MAX_WAIT_MS, type TimerClock } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import type { HubSession } from "../../lifecycle/session.ts";
import { HubStore, type SqlReader, type SqlTransaction } from "../../store/store.ts";
import type { MetadataAccountRef } from "../../sync/account-ref.ts";
import {
	type AdminAcceptContext,
	type AdminAcceptedFacts,
	adminOperationPinScope,
	delegateAdminApprovals,
} from "../challenges-admin.ts";
import { type ClockSample, failure, guard, refuse, sample } from "../challenges-support.ts";
import type { DeviceGrant } from "../devices.ts";
import { type PinProof, PinService } from "../pin.ts";
import type { PendingAdminChallenge, PendingAdminRecords } from "./records.ts";

/** Runs `work` in one transaction of the channel's and passes on what it throws. */
type Transact = <T>(work: (scope: WorkScope, sql: SqlTransaction) => T) => T;

/** A channel's finished sign-in for one account, waiting for the owner's approval. */
export interface AccountConnectPort {
	/** What the owner is asked to approve now. `version` differs for every sign-in. */
	review(
		peer: NativeDevicePeer,
		accountId: string,
	): {
		readonly subject: AdminAccountConnectSubject;
		readonly version: number;
		readonly expiresAt: number;
	};
	/** The transaction for `complete`. */
	readonly write: Transact;
	/**
	 * Writes the account and its credential before it returns. It has to call
	 * `consumeAccountApproval` for `context`.
	 */
	complete(scope: WorkScope, context: AdminAcceptContext): void;
}
/** A channel's removal of one account with everything the hub keeps for it. */
export interface AccountDisconnectPort {
	preview(accountId: string): { readonly account: MetadataAccountRef };
	/** The transaction for `beginInTransaction`. */
	readonly write: Transact;
	/**
	 * Marks the account as disconnecting and withdraws every message still waiting to be sent, if
	 * the account is still what `preview` named. All of it before it returns.
	 */
	beginInTransaction(scope: WorkScope, account: MetadataAccountRef): void;
	/**
	 * Deletes step by step until all is gone or `signal` aborts. A later call goes on from there: one
	 * comes some time after a call that failed and one at each start of the hub, also when the account
	 * itself is already gone. Deletions of different accounts run at the same time.
	 */
	run(accountId: string, signal: AbortSignal): Promise<unknown>;
}
/** Given by the channel that keeps, kept or will keep the account; undefined when none does. */
export interface AccountPorts {
	readonly connect?: (accountId: string) => AccountConnectPort | undefined;
	/** Unfinished purges go on once the approvals are composed: with this port, compose at unlock. */
	readonly disconnect?: (accountId: string) => AccountDisconnectPort | undefined;
}

type Kind = "account.connect" | "account.disconnect";
interface AccountExecutor {
	readonly statement: "admin.v1";
	open(peer: NativeDevicePeer, request: OperationRequest): OperationReview;
	review(peer: NativeDevicePeer, id: string): OperationReview;
}
export interface AccountApprovals {
	/** One entry for each kind that has a port. */
	readonly executors: readonly (readonly [Kind, AccountExecutor])[];
	lock(): void;
}
export interface AccountApprovalParts {
	readonly session: Pick<HubSession, "store" | "audit" | "identity" | "pins">;
	readonly authorizer: Authorizer;
	readonly records: PendingAdminRecords;
	readonly clock: TimerClock;
	/** Closing waits for what is in here. */
	readonly running: Set<Promise<unknown>>;
}

/** What an operation would change right now, and how. */
interface Target {
	readonly subject: AdminAccountConnectSubject | AdminAccountSubject;
	readonly version: number;
	readonly expiresAt: number;
	readonly write: Transact;
	apply(scope: WorkScope, sql: SqlTransaction, facts: AdminAcceptedFacts): void;
	committed?(): void;
}
interface OpenChallenge extends PendingAdminChallenge {
	readonly statement: AdminStatement;
	readonly encoded: string;
	readonly approvalKey: string;
	readonly issued: ClockSample;
}
interface Operation {
	readonly id: string;
	readonly kind: Kind;
	readonly account: string;
	readonly digest: string;
	readonly version: number;
	readonly expiresAt: number;
	challenge: OpenChallenge | undefined;
}

const STATEMENT = "admin.v1";
const WAITING_SEND = `SELECT 1 FROM main.outbox WHERE account_id=?
 AND state IN ('PENDING_APPROVAL','APPROVED','SCHEDULED','RETRY_WAIT') LIMIT 1`;
/** The account's own record goes before its purge ends, so an account without one counts too. */
const DISCONNECTED = `SELECT id FROM main.accounts WHERE account_json IS NULL OR
 CASE WHEN json_valid(account_json) THEN json_extract(account_json,'$.status') END='disconnecting' ORDER BY id`;
const SPENT = "SELECT 1 FROM main.pending_admin_operations WHERE id=? AND consumed_at IS NOT NULL";
/** The pause after a deletion that failed doubles from the first to the longest one. */
const FIRST_PAUSE_MS = 15_000,
	LONGEST_PAUSE_MS = 3_600_000;
const read = HubStore.prototype.read,
	write = HubStore.prototype.write;
const requireRoute = Authorizer.prototype.requirePeerRoute,
	requireKind = Authorizer.prototype.requirePeerKind;
const append = AuditChain.prototype.append;
const verifyPin = PinService.prototype.verify,
	consumePin = PinService.prototype.consume,
	discardPin = PinService.prototype.discard;

const approvals = new WeakMap<
	AdminAcceptContext,
	{
		readonly sql: SqlTransaction;
		readonly scope: WorkScope;
		readonly facts: AdminAcceptedFacts;
		used: boolean;
	}
>();
/** Tells a channel what the owner approved: once, and only in the transaction that uses it up. */
export function consumeAccountApproval(
	context: AdminAcceptContext,
	sql: SqlTransaction,
	scope: WorkScope,
): AdminAcceptedFacts {
	const approval = approvals.get(context);
	if (!approval || approval.used || approval.sql !== sql || approval.scope !== scope)
		return refuse("UNAVAILABLE");
	approval.used = true;
	return approval.facts;
}

/** Of a channel's refusal only these two codes go on; its text and any other code stay here. */
function ask<T>(work: () => T): T {
	try {
		return work();
	} catch (error) {
		const code = error instanceof Error && "code" in error ? error.code : undefined;
		return refuse(code === "NOT_FOUND" || code === "STALE" ? code : "UNAVAILABLE");
	}
}
/** The transaction commits when a channel's part returns, so what a promise still did would be lost. */
function askAtOnce(work: () => unknown): void {
	if (isThenable(ask(work))) refuse("UNAVAILABLE");
}
const providerIdentity = (account: Account) =>
	account.channel === "email"
		? { channel: account.channel, address: account.address }
		: { channel: account.channel, teamId: account.teamId, selfUserId: account.selfUserId };
/** What `account.connect` shows, made from the account that was saved. */
function connected(account: Account): AdminAccountConnectSubject {
	const { id, userId, alias, mode, historyLimitDays, disclosureVersion, pluginInstanceId } =
		account;
	const chosen = { alias, mode, historyLimitDays, disclosureVersion, pluginInstanceId };
	return { v: 1, account: id, ownerUserId: userId, ...chosen, ...providerIdentity(account) };
}
function known(account: Account): AdminAccountSubject {
	const { id, alias, createdAt } = account;
	return { account: id, alias, createdAt, ...providerIdentity(account) };
}
const sameDevice = (grant: DeviceGrant, held: OpenChallenge): boolean =>
	grant.deviceId === held.device &&
	grant.userId === held.user &&
	grant.epoch === held.epoch &&
	grant.approvalKey === held.approvalKey;

/**
 * The owner's approval of connecting and disconnecting an account. The channel changes its own
 * data; here the approval is checked, and used up in the very transaction that makes the change.
 */
export function createAccountApprovals(
	parts: AccountApprovalParts,
	ports: AccountPorts,
): AccountApprovals {
	const { session, authorizer, records, clock, running } = parts;
	const { store, audit, identity, pins } = session;
	const wall = (): number => sample(clock).wall;
	const database = new WorkDatabase(store);
	const accounts = new NativeAccounts(database, new EventLog(database, wall), audit, wall);
	const operations = new Map<string, Operation>();
	const stop = new AbortController();

	const reportFailedPurge = (account: string): boolean => {
		try {
			write.call(store, (tx: SqlTransaction) =>
				append.call(audit, tx, {
					id: newId(),
					at: wall(),
					action: "account.purge_failed",
					actor: { kind: "hub", id: null },
					refs: { account },
				}),
			);
			return true;
		} catch {
			return false;
		}
	};
	/** Tries until all is deleted or the hub stops, and goes on when the hub starts again. */
	const purge = (accountId: string): void => {
		const work = Promise.resolve()
			.then(async () => {
				let reported = false;
				for (let pause = FIRST_PAUSE_MS; !stop.signal.aborted; pause *= 2) {
					try {
						await ports.disconnect?.(accountId)?.run(accountId, stop.signal);
						return;
					} catch {
						if (stop.signal.aborted) return;
						if (!reported) reported = reportFailedPurge(accountId);
					}
					pause = Math.min(pause, LONGEST_PAUSE_MS);
					for (let waited = 0; waited < pause; waited += MAX_WAIT_MS)
						await clock.after(MAX_WAIT_MS, stop.signal);
				}
			})
			.catch(() => undefined);
		running.add(work);
		void work.then(() => running.delete(work));
	};
	const targets: Readonly<Record<Kind, (peer: NativeDevicePeer, accountId: string) => Target>> = {
		"account.connect"(peer, accountId) {
			const port = ask(() => ports.connect?.(accountId)) ?? refuse("NOT_FOUND");
			const { subject, version, expiresAt } = ask(() => port.review(peer, accountId));
			return {
				subject,
				version,
				expiresAt,
				write: (work) => port.write(work),
				apply(scope, sql, facts) {
					const context = Object.freeze(Object.create(null)) as AdminAcceptContext;
					const approval = { sql, scope, facts, used: false };
					approvals.set(context, approval);
					askAtOnce(() => port.complete(scope, context));
					if (!approval.used) refuse("UNAVAILABLE");
					const stored = accounts.getInTransaction(sql, facts.owner, accountId)?.account;
					if (
						!stored ||
						stored.status === "disconnecting" ||
						jcsSha256(connected(stored)) !== facts.statement.digest
					)
						refuse("STALE");
				},
			};
		},
		"account.disconnect"(peer, accountId) {
			const port = ask(() => ports.disconnect?.(accountId)) ?? refuse("NOT_FOUND");
			const stored =
				database.write((scope) => {
					const sql = database.sql(scope);
					const grant = requireKind.call(authorizer, sql, peer, "account.disconnect");
					return accounts.get(scope, grant.ownerUserId, accountId);
				}) ?? refuse("NOT_FOUND");
			if (stored.account.status === "disconnecting") refuse("STALE");
			const { account: ref } = ask(() => port.preview(accountId));
			return {
				subject: known(stored.account),
				version: stored.generation,
				expiresAt: Number.MAX_SAFE_INTEGER,
				write: (work) => port.write(work),
				apply(scope, sql, { owner }) {
					askAtOnce(() => port.beginInTransaction(scope, ref));
					const left = accounts.getInTransaction(sql, owner, accountId)?.account.status;
					if (left !== "disconnecting" || sql.get(WAITING_SEND, [accountId])) refuse("UNAVAILABLE");
				},
				committed: () => purge(accountId),
			};
		},
	};
	/** Reads the target again; it has to be the one that was opened. */
	const current = (peer: NativeDevicePeer, operation: Operation): Target => {
		const target = targets[operation.kind](peer, operation.account);
		if (target.version !== operation.version || jcsSha256(target.subject) !== operation.digest)
			refuse("STALE");
		return target;
	};
	const shown = (operation: Operation, { subject }: Target): OperationReview => {
		const { id, kind, digest, expiresAt } = operation;
		const remainingMs = Math.max(0, expiresAt - wall());
		return OperationReview.parse({ id, kind, digest, subject, expiresAt, remainingMs });
	};
	const executor = (kind: Kind): AccountExecutor => ({
		statement: STATEMENT,
		open(peer, request) {
			const account = request.ids[0] ?? refuse("INVALID_REQUEST");
			const target = targets[kind](peer, account);
			const at = wall();
			for (const [id, { expiresAt }] of operations) if (expiresAt < at) operations.delete(id);
			const operation: Operation = {
				id: newId(at),
				kind,
				account,
				digest: jcsSha256(target.subject),
				version: target.version,
				expiresAt: Math.min(target.expiresAt, at + STATEMENT_TTL_MS),
				challenge: undefined,
			};
			operations.set(operation.id, operation);
			return shown(operation, target);
		},
		review(peer, id) {
			const operation = operations.get(id) ?? refuse("STALE");
			return shown(operation, current(peer, operation));
		},
	});

	const issue = (peer: NativeDevicePeer, operation: Operation): Challenge =>
		guard(() => {
			current(peer, operation);
			const { id, kind, digest } = operation;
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
			operation.challenge = challenge;
			return Challenge.parse({ kind: STATEMENT, id, statement: challenge.encoded });
		});

	const accept = async (
		peer: NativeDevicePeer,
		operation: Operation,
		{ statement: encoded, signature, pin }: SignedEnvelope,
		ready: () => void,
	): Promise<Accepted> => {
		const { id, kind, account } = operation;
		const held = guard(
			() =>
				read.call(store, (db: SqlReader) => {
					const grant = requireKind.call(authorizer, db, peer, kind);
					const open = operation.challenge;
					if (!open || !sameDevice(grant, open) || open.encoded !== encoded)
						return refuse("CHALLENGE_INVALID");
					return open;
				}) as OpenChallenge,
		);
		const { statement, bytes, issued } = held;
		const pinScope = adminOperationPinScope(id, statement.nonce, kind);
		/** The device's rights and key, its signature and the time, as they are at this moment. */
		const approver = (db: SqlReader): DeviceGrant => {
			const grant = requireKind.call(authorizer, db, peer, kind);
			const now = sample(clock);
			const passed = [now.wall - issued.wall, now.mono - issued.mono];
			if (!sameDevice(grant, held) || passed.some((ms) => ms < 0 || ms > STATEMENT_TTL_MS))
				refuse("CHALLENGE_INVALID");
			if (now.wall > operation.expiresAt) refuse("STALE");
			if (!openTypedStatement(STATEMENT, bytes, signature, grant.approvalKey))
				refuse("SIGNATURE_INVALID");
			return grant;
		};
		const record = (tx: SqlTransaction, action: string, refs: Record<string, string>): void => {
			const actor = { kind: "device", id: held.device } as const;
			append.call(audit, tx, { id: newId(), at: wall(), action, actor, refs });
		};
		// Taken out while it is checked, so that a second attempt at the same time finds none.
		operation.challenge = undefined;
		let proof: PinProof | undefined;
		try {
			read.call(store, approver);
			const verified = await verifyPin.call(pins, held.user, pin, pinScope);
			proof = verified;
			ready();
			// Before the channel is asked: it has no code for lost rights.
			read.call(store, approver);
			const target = current(peer, operation);
			let accepted: Accepted | undefined;
			try {
				target.write((scope, sql) => {
					const grant = approver(sql);
					consumePin.call(pins, sql, verified, grant.userId, pinScope);
					records.consume(sql, held);
					const facts: AdminAcceptedFacts = Object.freeze({
						statement: Object.freeze(statement),
						peer,
						operationVersion: operation.version,
						owner: grant.ownerUserId,
						epoch: grant.epoch,
						deviceId: grant.deviceId,
						approvalKey: grant.approvalKey,
						now: sample(clock),
						challengeId: held.id,
					});
					target.apply(scope, sql, facts);
					record(sql, `admin.${kind.replace(".", "_")}.approved`, { account, operation: id });
					// The channel's part may have taken time or changed rights.
					approver(sql);
					accepted = Object.freeze({ kind: STATEMENT, id });
				});
			} catch (error) {
				// A channel can still fail after its commit. The change stands then, and so does this.
				const spent = (db: SqlReader) => db.get(SPENT, [id]);
				if (!accepted || !read.call(store, spent)) throw error;
			}
			if (!accepted) return refuse("UNAVAILABLE");
			operations.delete(id);
			target.committed?.();
			return accepted;
		} catch (error) {
			const refusal = failure(error);
			// Only a hub that couldn't answer lets the device try the same challenge again.
			if (refusal.wire === "UNAVAILABLE") operation.challenge ??= held;
			else
				try {
					const action = `challenge.refused.${refusal.code.toLowerCase()}`;
					write.call(store, (tx: SqlTransaction) => record(tx, action, { challenge: held.id }));
				} catch {
					/* The refusal stands without its audit record. */
				}
			throw refusal;
		} finally {
			if (proof) discardPin.call(pins, proof);
		}
	};

	delegateAdminApprovals(records, (id) => {
		const operation = operations.get(id);
		return (
			operation && {
				issue: (peer) => issue(peer, operation),
				accept: (peer, envelope, ready) => accept(peer, operation, envelope, ready),
			}
		);
	});
	if (ports.disconnect)
		for (const { id } of read.call(store, (db: SqlReader) =>
			db.all<{ id: string }>(DISCONNECTED),
		) as { id: string }[])
			purge(id);
	const kinds: Kind[] = [];
	if (ports.connect) kinds.push("account.connect");
	if (ports.disconnect) kinds.push("account.disconnect");
	return Object.freeze({
		executors: kinds.map((kind) => [kind, executor(kind)] as const),
		lock(): void {
			stop.abort();
			operations.clear();
		},
	});
}
