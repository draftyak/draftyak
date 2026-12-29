import type {
	AdminAccountConnectSubject,
	AdminAccountSubject,
	OperationRequest,
	OperationReview,
} from "@draftyak/protocol/device-api";
import type { Account } from "@draftyak/protocol/entities/account";
import { jcsSha256 } from "@draftyak/protocol/hash";
import { STATEMENT_TTL_MS } from "@draftyak/protocol/statements";
import { NativeAccounts } from "../../accounts/records.ts";
import { AuditChain } from "../../audit/chain.ts";
import { Authorizer } from "../../authz/authorizer.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import { EventLog } from "../../events/log.ts";
import { isThenable } from "../../extensions/values.ts";
import { WorkDatabase, type WorkScope } from "../../jobs/database.ts";
import { MAX_WAIT_MS, type TimerClock, withDeadline } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import type { HubSession } from "../../lifecycle/session.ts";
import {
	endNativeOutboxForDisconnectInTransaction,
	type NativeOutboxProposals,
} from "../../outbox/propose.ts";
import { HubStore, type SqlReader, type SqlTransaction } from "../../store/store.ts";
import type { MetadataAccountRef } from "../../sync/account-ref.ts";
import type { AdminAcceptContext, AdminAcceptedFacts } from "../challenges-admin.ts";
import { refuse, sample } from "../challenges-support.ts";
import {
	type AdminApprovals,
	type ApprovalTarget,
	approvalContexts,
	type Transact,
} from "./approvals.ts";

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
	 * Marks the account as disconnecting before it returns, if it is still what `preview` named. Every
	 * message that still waits to be sent after that is ended by the approval, in the same write.
	 */
	beginInTransaction(scope: WorkScope, account: MetadataAccountRef): void;
	/**
	 * Deletes step by step until all is gone or `signal` aborts. A later call goes on from there: one
	 * comes some time after a call that failed and one at each start of the hub, also when the account
	 * itself is already gone. Deletions of different accounts run at the same time, and no account
	 * has two.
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
	readonly session: Pick<HubSession, "store" | "audit">;
	readonly authorizer: Authorizer;
	readonly approvals: AdminApprovals;
	/** The messages that wait to be sent, of every account. */
	readonly proposals: NativeOutboxProposals;
	readonly clock: TimerClock;
	/** Closing waits for what is in here. */
	readonly running: Set<Promise<unknown>>;
}

interface Target extends ApprovalTarget {
	readonly expiresAt: number;
}

const WAITING_SEND = `SELECT 1 FROM main.outbox WHERE account_id=?
 AND state IN ('PENDING_APPROVAL','APPROVED','SCHEDULED','RETRY_WAIT') LIMIT 1`;
/** The account's own record goes before its purge ends, so an account without one counts too. */
const DISCONNECTED = `SELECT id FROM main.accounts WHERE (account_json IS NULL OR
 CASE WHEN json_valid(account_json) THEN json_extract(account_json,'$.status') END='disconnecting')`;
/** The pause after a deletion that failed doubles from the first to the longest one. */
const FIRST_PAUSE_MS = 15_000,
	LONGEST_PAUSE_MS = 3_600_000;
/** How long closing waits for a deletion that goes on after it was told to stop. */
const STOP_MS = 5_000;
const read = HubStore.prototype.read,
	write = HubStore.prototype.write;
const requireKind = Authorizer.prototype.requirePeerKind;
const append = AuditChain.prototype.append;

const contexts = approvalContexts();
/** Tells a channel what the owner approved: once, and only in the transaction that uses it up. */
export function consumeAccountApproval(
	context: AdminAcceptContext,
	sql: SqlTransaction,
	scope: WorkScope,
): AdminAcceptedFacts {
	return contexts.consume(context, sql, scope);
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

/**
 * The owner's approval of connecting and disconnecting an account. The channel changes its own
 * data, in the transaction that uses the approval up.
 */
export function createAccountApprovals(
	parts: AccountApprovalParts,
	ports: AccountPorts,
): AccountApprovals {
	const { session, authorizer, approvals, proposals, clock, running } = parts;
	const { store, audit } = session;
	const wall = (): number => sample(clock).wall;
	const database = new WorkDatabase(store);
	const accounts = new NativeAccounts(database, new EventLog(database, wall), audit, wall);
	const stop = new AbortController();
	const stopped = new Promise<void>((resolve) => {
		stop.signal.addEventListener("abort", () => resolve(), { once: true });
	});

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
	/** The accounts whose deletion is under way, each with what ends its pause. */
	const purges = new Map<string, () => void>();
	/** Waits in steps that the clock takes. Returns whether the deletion was asked for once more. */
	const rest = async (ms: number, asked: AbortSignal): Promise<boolean> => {
		const ended = AbortSignal.any([stop.signal, asked]);
		for (let waited = 0; waited < ms && !asked.aborted; waited += MAX_WAIT_MS)
			await clock.after(MAX_WAIT_MS, ended).catch((error: unknown) => {
				if (!asked.aborted) throw error;
			});
		return asked.aborted;
	};
	/**
	 * Tries until all is deleted or the hub stops, and goes on when the hub starts again. It deletes
	 * only what the store itself says is being disconnected, whatever became of the approval. An
	 * account has one deletion at a time: asking for another one makes it look again at once.
	 */
	const purge = (accountId: string): void => {
		const again = purges.get(accountId);
		if (again) {
			again();
			return;
		}
		let asked = new AbortController();
		purges.set(accountId, () => asked.abort());
		const work = Promise.resolve()
			.then(async () => {
				let reported = false;
				let pause = FIRST_PAUSE_MS;
				try {
					while (!stop.signal.aborted) {
						asked = new AbortController();
						try {
							const marked = (db: SqlReader) => db.get(`${DISCONNECTED} AND id=?`, [accountId]);
							if (read.call(store, marked))
								await ports.disconnect?.(accountId)?.run(accountId, stop.signal);
							return;
						} catch {
							if (stop.signal.aborted) return;
							if (!reported) reported = reportFailedPurge(accountId);
						}
						pause = (await rest(pause, asked.signal))
							? FIRST_PAUSE_MS
							: Math.min(pause * 2, LONGEST_PAUSE_MS);
					}
				} finally {
					// In the same step as its last look, so that no later request relies on this deletion.
					purges.delete(accountId);
				}
			})
			.catch(() => undefined);
		const cut = stopped.then(() => withDeadline(clock, STOP_MS, () => work));
		const ended = Promise.race([work, cut]).catch(() => undefined);
		running.add(ended);
		void ended.then(() => running.delete(ended));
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
					contexts.run(scope, sql, facts, (context) =>
						askAtOnce(() => port.complete(scope, context)),
					);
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
					if (left !== "disconnecting") refuse("UNAVAILABLE");
					ask(() => endNativeOutboxForDisconnectInTransaction(proposals, sql, accountId));
					if (sql.get(WAITING_SEND, [accountId])) refuse("UNAVAILABLE");
				},
				committed: () => purge(accountId),
			};
		},
	};
	const executor = (kind: Kind): AccountExecutor => ({
		statement: "admin.v1",
		open(peer, request) {
			const account = request.ids[0] ?? refuse("INVALID_REQUEST");
			const { subject, version, expiresAt } = targets[kind](peer, account);
			const at = wall();
			return approvals.add(
				{
					id: newId(at),
					kind,
					digest: jcsSha256(subject),
					version,
					expiresAt: Math.min(expiresAt, at + STATEMENT_TTL_MS),
					refs: { account },
					target: (peer) => targets[kind](peer, account),
				},
				subject,
			);
		},
		review: approvals.review,
	});
	if (ports.disconnect)
		for (const { id } of read.call(store, (db: SqlReader) =>
			db.all<{ id: string }>(`${DISCONNECTED} ORDER BY id`),
		) as { id: string }[])
			purge(id);
	const kinds: Kind[] = [];
	if (ports.connect) kinds.push("account.connect");
	if (ports.disconnect) kinds.push("account.disconnect");
	return Object.freeze({
		executors: kinds.map((kind) => [kind, executor(kind)] as const),
		lock: () => stop.abort(),
	});
}
