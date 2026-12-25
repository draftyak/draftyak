import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { types } from "node:util";
import { canonicalize } from "@draftyak/protocol/jcs";
import { type AccountPage, type AccountRecord, NativeAccounts } from "../../accounts/records.ts";
import { AuditChain } from "../../audit/chain.ts";
import { CredentialVault } from "../../credentials/vault.ts";
import { DeviceRegistry } from "../../identity/devices.ts";
import { WorkDatabase, type WorkScope } from "../../jobs/database.ts";
import { type JobLease, JobQueue } from "../../jobs/queue.ts";
import { fields, id, integer } from "../../jobs/values.ts";
import type { Clock } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import {
	type NativeOutboxProposals,
	withdrawNativeOutboxAccountInTransaction,
} from "../../outbox/propose.ts";
import { clearBackupLeftovers } from "../../recovery/backup-leftover.ts";
import { SnapshotError } from "../../store/snapshots.ts";
import { HubStore, type SqlReader, type SqlTransaction } from "../../store/store.ts";
import { type MetadataAccountRef, NativeMetadataStore } from "../../sync/apply.ts";
import { GMAIL_DELETION_DELAY_MS, GmailCredentials } from "./connection/google-credentials.ts";
import {
	CANCELLABLE,
	countGmailAccount,
	type GmailAccountBackups,
	type GmailAccountData,
	type GmailPurgeCounts,
	gmailAccountBackups,
	gmailAccountRemains,
	LISTED,
	purgeGmailRecords,
} from "./local-purge-data.ts";

/** How long after a failed request the hub by itself asks Google again to end the grant. */
export const GMAIL_REVOKE_RETRY_MS = 3_600_000;
const JOB_BATCH = 200;

/** The part of the hub that runs this account's plugin, its syncs and its sends. */
export interface GmailAccountWork {
	/** Resolves once none of it runs, sends in flight have settled and nothing will start again. */
	stop(accountId: string, signal: AbortSignal): Promise<void>;
}
export interface GmailAccountPurgeOptions {
	/** The hub's data folder: an interrupted backup may have left a copy of the store in it. */
	readonly folder: string;
	readonly store: HubStore;
	readonly database: WorkDatabase;
	readonly accounts: NativeAccounts;
	readonly registry: DeviceRegistry;
	readonly jobs: JobQueue;
	readonly metadata: NativeMetadataStore;
	readonly outbox: NativeOutboxProposals;
	readonly vault: CredentialVault;
	readonly credentials: GmailCredentials;
	readonly audit: AuditChain;
	readonly clock: Clock;
	readonly work: GmailAccountWork;
	/** Every component with rows of an account. One left out keeps the purge from finishing. */
	readonly data: readonly GmailAccountData[];
}
export type GmailPurgePhase =
	| "cancel"
	| "stop"
	| "revoke"
	| "content"
	| "records"
	| "credentials"
	| "retire"
	| "compact"
	| "done";
export type GmailPurgeRevocation = "pending" | "revoked" | "unconfirmed";
export interface GmailDisconnect extends GmailAccountBackups {
	readonly accountId: string;
	readonly purgeId: string;
	readonly reason: "owner" | "deadline";
	/**
	 * Only "done" means that the account's data is gone from this hub. If `counts.unreadable` isn't 0,
	 * some of what is left may still be the account's.
	 */
	readonly phase: GmailPurgePhase;
	/** "unconfirmed": Google never confirmed it, so the owner ends the access in the Google account. */
	readonly revocation: GmailPurgeRevocation;
	readonly requestedAt: number;
	/** When the account is due again, while Google's answer is all that is missing. */
	readonly retryAt: number | null;
	readonly completedAt: number | null;
	readonly counts: GmailPurgeCounts;
}
export interface GmailDisconnectPreview extends GmailAccountBackups {
	/** The account state the owner's approval has to name. */
	readonly account: MetadataAccountRef;
	readonly cancels: readonly { readonly outboxId: string; readonly state: string }[];
	readonly moreCancels: boolean;
	readonly counts: Omit<GmailPurgeCounts, "cancelled" | "credentials" | "snapshots">;
}
export type GmailPurgeErrorCode =
	| "GMAIL_DISCONNECT_REFUSED"
	/** Another run has to end first, or in phase "compact" a backup. */
	| "GMAIL_PURGE_BUSY"
	| "GMAIL_PURGE_INCOMPLETE"
	| "GMAIL_PURGE_FAILED";
export class GmailPurgeError extends Error {
	readonly code: GmailPurgeErrorCode;
	/** The step to be repeated; running the purge again continues there. */
	readonly phase: GmailPurgePhase | null;
	constructor(code: GmailPurgeErrorCode, phase: GmailPurgePhase | null = null) {
		super("Gmail account purge unavailable");
		this.name = "GmailPurgeError";
		this.code = code;
		this.phase = phase;
	}
}
interface Row {
	readonly accountId: string;
	readonly userId: string;
	readonly purgeId: string;
	readonly reason: "owner" | "deadline";
	readonly phase: GmailPurgePhase;
	readonly revocation: GmailPurgeRevocation;
	readonly jobId: string | null;
	readonly requestedAt: number;
	readonly retryAt: number | null;
	readonly completedAt: number | null;
	readonly counts: GmailPurgeCounts;
}
interface Step {
	readonly scope: WorkScope;
	readonly sql: SqlTransaction;
	readonly row: Row;
	/** Undefined once the account is retired. */
	readonly ref: MetadataAccountRef | undefined;
}
const ROW = `SELECT account_id AS accountId,user_id AS userId,purge_id AS purgeId,reason,phase,
 revocation,job_id AS jobId,requested_at AS requestedAt,retry_at AS retryAt,completed_at AS completedAt,
 counts FROM main.gmail_disconnects`;
const NO_COUNTS: GmailPurgeCounts = Object.freeze({
	cancelled: 0,
	unsettled: 0,
	messages: 0,
	bodies: 0,
	drafts: 0,
	outbox: 0,
	unreadable: 0,
	credentials: 0,
	snapshots: 0,
});
const read = HubStore.prototype.read;
const reclaim = HubStore.prototype.reclaim;
const checkpoint = HubStore.prototype.checkpoint;
const removeSnapshots = HubStore.prototype.removeSnapshots;
const write = WorkDatabase.prototype.write;
const sqlFor = WorkDatabase.prototype.sql;
const abort = WorkDatabase.prototype.abort;
const getAccount = NativeAccounts.prototype.get;
const pageAccounts = NativeAccounts.prototype.page;
const replaceAccount = NativeAccounts.prototype.replace;
const loseCredentials = NativeAccounts.prototype.loseCredentials;
const retireAccount = NativeAccounts.prototype.retire;
const registryState = DeviceRegistry.prototype.state;
const enqueueJob = JobQueue.prototype.enqueue;
const claimJob = JobQueue.prototype.claim;
const cancelJob = JobQueue.prototype.cancel;
const purgeMetadata = NativeMetadataStore.prototype.purge;
const purgeCredentials = CredentialVault.prototype.purgeOwnerInTransaction;
const revokeGrant = GmailCredentials.prototype.revoke;
const appendAudit = AuditChain.prototype.append;
const verifyAudit = AuditChain.prototype.verify;
const purging = new WeakSet<HubStore>();

function refuse(code: GmailPurgeErrorCode = "GMAIL_PURGE_FAILED"): never {
	throw new GmailPurgeError(code);
}
/** An account that stays, but may not send. */
function silent({ mode, status }: AccountRecord["account"]): boolean {
	return status !== "disconnecting" && (mode === "read_only" || status === "credential_lost");
}
function decoded(raw: Record<string, unknown> | undefined): Row | undefined {
	return raw && ({ ...raw, counts: JSON.parse(raw.counts as string) } as unknown as Row);
}
/** The audit log holds identifiers only, so it names the counts by the digest of what they say. */
function receiptId(row: Row): string {
	const { accountId, userId, purgeId, reason, revocation, requestedAt, completedAt } = row,
		receipt = { accountId, userId, purgeId, reason, revocation, requestedAt, completedAt },
		bytes = createHash("sha256")
			.update(canonicalize({ ...receipt, counts: { ...row.counts }, v: 1 }))
			.digest();
	let value = BigInt(`0x${bytes.subarray(0, 16).toString("hex")}`),
		text = "";
	for (let at = 0; at < 26; at++, value >>= 5n)
		text = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[Number(value & 31n)] + text;
	return text;
}

/**
 * Disconnects a Gmail account and deletes everything this hub holds of it, in small transactions
 * that each save where the purge stands. A purge cut short, by a crash too, goes on from there.
 * From its first transaction on the account can't sync, propose or send, and it never comes back.
 */
export class GmailAccountPurge {
	readonly #o: GmailAccountPurgeOptions;
	readonly #data: readonly GmailAccountData[];
	constructor(options: GmailAccountPurgeOptions) {
		try {
			const row = fields(options, [
				"folder",
				"store",
				"database",
				"accounts",
				"registry",
				"jobs",
				"metadata",
				"outbox",
				"vault",
				"credentials",
				"audit",
				"clock",
				"work",
				"data",
			]);
			const { folder, data } = row;
			if (typeof folder !== "string" || !path.isAbsolute(folder)) refuse();
			if (types.isProxy(data) || !Array.isArray(data)) refuse();
			this.#o = row as unknown as GmailAccountPurgeOptions;
			this.#data = Object.freeze([...data]);
			this.#o.jobs.assertDatabase(this.#o.database);
		} catch {
			throw new GmailPurgeError("GMAIL_PURGE_FAILED");
		}
	}
	#work<T>(scope: WorkScope, work: (sql: SqlTransaction) => T): T {
		try {
			return work(sqlFor.call(this.#o.database, scope));
		} catch (error) {
			try {
				abort.call(this.#o.database, scope);
			} catch {
				/* Foreign or retired scopes stay refused. */
			}
			throw error instanceof GmailPurgeError ? error : new GmailPurgeError("GMAIL_PURGE_FAILED");
		}
	}
	#owner(sql: SqlTransaction): { userId: string; epoch: number } {
		const state = registryState.call(this.#o.registry, sql);
		if (!state.bootstrapDone || state.ownerUserId === null) refuse();
		return { userId: state.ownerUserId, epoch: state.epoch };
	}
	#ref(record: AccountRecord, ownerEpoch: number): MetadataAccountRef {
		const { id: accountId, pluginInstanceId, mode } = record.account;
		return Object.freeze({
			accountId,
			generation: record.generation,
			pluginInstanceId,
			ownerEpoch,
			mode,
		});
	}
	#now(): number {
		return integer(this.#o.clock.wallMs());
	}
	#record(sql: SqlTransaction, row: Row, action: string, refs: Record<string, string> = {}): void {
		appendAudit.call(this.#o.audit, sql, {
			id: newId(),
			at: this.#now(),
			action,
			actor: { kind: "hub", id: null },
			refs: { account: row.accountId, purge: row.purgeId, user: row.userId, ...refs },
		});
	}
	#load(sql: SqlReader, accountId: string): Row | undefined {
		return decoded(sql.get(`${ROW} WHERE account_id=?`, [id(accountId)]));
	}
	#save(sql: SqlTransaction, row: Row, change: Partial<Row>): Row {
		const next = { ...row, ...change };
		if (
			sql.run(
				`UPDATE main.gmail_disconnects SET phase=?,revocation=?,job_id=?,retry_at=?,completed_at=?,counts=?
 WHERE account_id=? AND purge_id=? AND phase=?`,
				[
					next.phase,
					next.revocation,
					next.jobId,
					next.retryAt,
					next.completedAt,
					canonicalize({ ...next.counts }),
					row.accountId,
					row.purgeId,
					row.phase,
				],
			).changes !== 1
		)
			refuse();
		return next;
	}
	#view(sql: SqlReader, row: Row): GmailDisconnect {
		const { accountId, purgeId, reason, phase, revocation, requestedAt, retryAt, completedAt } =
			row;
		return Object.freeze({
			accountId,
			purgeId,
			reason,
			phase,
			revocation,
			requestedAt,
			retryAt,
			completedAt,
			counts: Object.freeze({ ...row.counts }),
			...gmailAccountBackups(sql, accountId),
		});
	}
	#start(
		scope: WorkScope,
		sql: SqlTransaction,
		record: AccountRecord,
		reason: Row["reason"],
	): GmailDisconnect {
		const { account } = record;
		if (account.status !== "disconnecting")
			replaceAccount.call(
				this.#o.accounts,
				scope,
				{ ...account, status: "disconnecting", deletionDeadline: null },
				record.generation,
			);
		sql.run(
			`INSERT INTO main.gmail_disconnects(account_id,user_id,purge_id,reason,phase,revocation,
 requested_at,counts) VALUES(?,?,?,?,'cancel','pending',?,?)`,
			[account.id, account.userId, newId(), reason, this.#now(), canonicalize({ ...NO_COUNTS })],
		);
		const row = this.#load(sql, account.id) ?? refuse();
		this.#record(sql, row, "gmail.disconnect.started");
		return this.#view(sql, row);
	}
	/** What a disconnect ends and deletes, to be shown before the owner approves it. */
	preview(accountId: string): GmailDisconnectPreview {
		return write.call(this.#o.database, (scope: WorkScope) =>
			this.#work(scope, (sql) => {
				verifyAudit.call(this.#o.audit, sql);
				const { userId, epoch } = this.#owner(sql),
					record = getAccount.call(this.#o.accounts, scope, userId, id(accountId));
				if (record?.account.channel !== "email" || record.account.status === "disconnecting")
					refuse("GMAIL_DISCONNECT_REFUSED");
				const cancels = sql.all<{ outboxId: string; state: string }>(
					`SELECT id AS outboxId,state FROM main.outbox WHERE account_id=?
 AND state IN (${CANCELLABLE}) ORDER BY id LIMIT ${LISTED + 1}`,
					[accountId],
				);
				return Object.freeze({
					account: this.#ref(record, epoch),
					cancels: Object.freeze(cancels.slice(0, LISTED).map((item) => Object.freeze(item))),
					moreCancels: cancels.length > LISTED,
					counts: Object.freeze(countGmailAccount(sql, accountId)),
					...gmailAccountBackups(sql, accountId),
				});
			}),
		) as GmailDisconnectPreview;
	}
	/**
	 * Starts the disconnect the owner approved. The caller verifies and uses up that approval in this
	 * same transaction, and passes on the account state it names.
	 */
	beginInTransaction(scope: WorkScope, account: MetadataAccountRef): GmailDisconnect {
		return this.#work(scope, (sql) => {
			const ref = fields(account, [
					"accountId",
					"generation",
					"pluginInstanceId",
					"ownerEpoch",
					"mode",
				]),
				{ userId, epoch } = this.#owner(sql),
				record = getAccount.call(this.#o.accounts, scope, userId, id(ref.accountId));
			if (
				record?.account.channel !== "email" ||
				canonicalize({ ...this.#ref(record, epoch) }) !==
					canonicalize({ ...ref } as Record<string, string | number>) ||
				this.#load(sql, record.account.id)
			)
				refuse("GMAIL_DISCONNECT_REFUSED");
			return this.#start(scope, sql, record, "owner");
		});
	}
	/** Where an account's disconnect stands; undefined if there never was one. */
	state(accountId: string): GmailDisconnect | undefined {
		try {
			return read.call(this.#o.store, (sql: SqlReader) => {
				const row = this.#load(sql, accountId);
				return row && this.#view(sql, row);
			}) as GmailDisconnect | undefined;
		} catch {
			throw new GmailPurgeError("GMAIL_PURGE_FAILED");
		}
	}
	/**
	 * One transaction of the phase it was saved in. A disconnecting account can only be retired, so
	 * its status is the fence; its generation moves when a backup is restored during the purge.
	 */
	#step<T>(accountId: string, phase: GmailPurgePhase, work: (step: Step) => T): T {
		return write.call(this.#o.database, (scope: WorkScope) =>
			this.#work(scope, (sql) => {
				const row = this.#load(sql, accountId),
					{ userId, epoch } = this.#owner(sql);
				if (row?.phase !== phase || row.userId !== userId) refuse();
				const record = getAccount.call(this.#o.accounts, scope, userId, accountId);
				if (phase === "compact" ? record !== undefined : record?.account.status !== "disconnecting")
					refuse();
				return work({ scope, sql, row, ref: record && this.#ref(record, epoch) });
			}),
		) as T;
	}
	/**
	 * Ends the account's unsent items, a page in each write. A damaged item refuses its whole page;
	 * from there on they are ended one by one, so that only the damaged one stays as it is.
	 */
	async #endItems(
		accountId: string,
		signal: AbortSignal,
		end: (after: string | null, single: boolean) => string | null,
	): Promise<"done" | "damaged" | "stopped"> {
		let after: string | null = null,
			single = false,
			result: "done" | "damaged" = "done";
		for (; !signal.aborted; await nextTurn()) {
			const next: string | null = single ? this.#nextItem(accountId, after) : null;
			if (single && next === null) return result;
			try {
				after = end(after, single);
				if (after === null) return result;
			} catch {
				if (single) {
					result = "damaged";
					after = next;
				} else single = true;
			}
		}
		return "stopped";
	}
	#nextItem(accountId: string, after: string | null): string | null {
		const next = read.call(this.#o.store, (sql: SqlReader) =>
			sql.get<{ id: string }>(
				`SELECT id FROM main.outbox WHERE account_id=? AND id>? AND state IN (${CANCELLABLE}) ORDER BY id LIMIT 1`,
				[accountId, after ?? ""],
			),
		) as { id: string } | undefined;
		return next?.id ?? null;
	}
	/** What a send may have delivered stays as it is, and so does an item that is damaged. */
	async #cancel(
		accountId: string,
		phase: "cancel" | "stop",
		signal: AbortSignal,
	): Promise<boolean> {
		const ended = await this.#endItems(accountId, signal, (after, single) =>
			this.#step(accountId, phase, ({ sql, row }): string | null => {
				const { withdrawn, afterId } = withdrawNativeOutboxAccountInTransaction(
					this.#o.outbox,
					sql,
					accountId,
					after,
					single,
				);
				const cancelled = row.counts.cancelled + withdrawn.length;
				this.#save(sql, row, { counts: { ...row.counts, cancelled } });
				return afterId;
			}),
		);
		if (ended === "stopped") return false;
		this.#step(accountId, phase, ({ sql, row }) => {
			this.#save(sql, row, { phase: "stop" });
		});
		return true;
	}
	async #stop(accountId: string, signal: AbortSignal): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			const listener = addAbortListener(signal, () => reject(new Error("Stopped")));
			Promise.resolve()
				.then(() => this.#o.work.stop(accountId, signal))
				.then(resolve, reject)
				.finally(() => listener[Symbol.dispose]());
		});
		// A send that was under way may have failed before Google got it, and would be tried again.
		let more = await this.#cancel(accountId, "stop", signal);
		for (; more && !signal.aborted; await nextTurn())
			more = this.#step(accountId, "stop", ({ scope, sql, row }) => {
				const jobs = sql.all<{ id: string }>(
					`SELECT id FROM main.jobs WHERE account_id=? AND state IN ('PENDING','RUNNING') ORDER BY seq LIMIT ${JOB_BATCH}`,
					[accountId],
				);
				for (const job of jobs) cancelJob.call(this.#o.jobs, scope, job.id);
				if (jobs.length === JOB_BATCH) return true;
				// Nothing writes to the account any more, so this is what the purge will delete.
				this.#save(sql, row, {
					phase: "revoke",
					counts: { ...row.counts, ...countGmailAccount(sql, accountId, true) },
				});
				return false;
			});
	}
	/** Asks Google once. The token is deleted with the answer, or once waiting for one is pointless. */
	async #revoke(
		accountId: string,
		phase: "revoke" | "credentials",
		signal: AbortSignal,
	): Promise<void> {
		const answer = await revokeGrant.call(this.#o.credentials, accountId, signal);
		// Cut short rather than refused: the next run asks again at once.
		if (answer === "failed" && signal.aborted) return;
		this.#step(accountId, phase, ({ sql, row }) => {
			const now = this.#now();
			let { revocation, counts, retryAt } = row;
			if (answer === "revoked") revocation = "revoked";
			else if (answer === "unavailable" || now >= row.requestedAt + GMAIL_DELETION_DELAY_MS)
				revocation = "unconfirmed";
			if (revocation === "pending") retryAt = integer(now + GMAIL_REVOKE_RETRY_MS);
			else {
				retryAt = null;
				const deleted = purgeCredentials.call(this.#o.vault, sql, {
					ownerKind: "account",
					ownerId: accountId,
				});
				counts = { ...counts, credentials: counts.credentials + deleted };
				this.#record(
					sql,
					row,
					revocation === "revoked" ? "gmail.grant.revoked" : "gmail.grant.unconfirmed",
				);
			}
			this.#save(sql, row, {
				phase: phase === "revoke" ? "content" : revocation === "pending" ? "credentials" : "retire",
				revocation,
				retryAt,
				counts,
			});
		});
	}
	async #content(accountId: string, signal: AbortSignal): Promise<void> {
		let lease = this.#step(accountId, "content", ({ scope, sql, row }): JobLease | null => {
			// Nobody can finish the job of a purge that was cut short, so a new one takes its place.
			if (row.jobId !== null) cancelJob.call(this.#o.jobs, scope, row.jobId);
			const jobId = newId();
			enqueueJob.call(this.#o.jobs, scope, {
				id: jobId,
				accountId,
				ownerId: row.userId,
				kind: "retention",
				refId: row.purgeId,
			});
			this.#save(sql, row, { jobId });
			return claimJob.call(this.#o.jobs, scope, accountId, jobId) ?? refuse();
		});
		while (lease && !signal.aborted) {
			const held: JobLease = lease;
			lease = this.#step(accountId, "content", ({ scope, sql, row, ref }) => {
				const progress = purgeMetadata.call(this.#o.metadata, scope, held, ref ?? refuse());
				if (!progress.more) this.#save(sql, row, { phase: "records", jobId: null });
				return progress.lease;
			});
			await nextTurn();
		}
	}
	#records(accountId: string): void {
		this.#step(accountId, "records", ({ sql, row }) => {
			if (!purgeGmailRecords(sql, { accountId, userId: row.userId }, this.#data))
				this.#save(sql, row, { phase: "credentials" });
		});
	}
	#retire(accountId: string): void {
		const remains = this.#step(accountId, "retire", ({ scope, sql, row, ref }) => {
			const left = gmailAccountRemains(sql, accountId);
			if (left) this.#save(sql, row, { phase: "content" });
			else {
				const { generation } = ref ?? refuse();
				retireAccount.call(this.#o.accounts, scope, row.userId, accountId, generation);
				this.#save(sql, row, { phase: "compact" });
			}
			return left;
		});
		if (remains) throw new GmailPurgeError("GMAIL_PURGE_INCOMPLETE", "content");
	}
	/** Takes the deleted rows out of the files too: older copies, free pages and the log. */
	async #compact(
		accountId: string,
		phase: "credentials" | "compact",
		signal: AbortSignal,
	): Promise<void> {
		let snapshots = 0;
		try {
			snapshots = removeSnapshots.call(this.#o.store);
		} catch (error) {
			// This store was opened without snapshots, so there are none.
			if (!(error instanceof SnapshotError) || error.code !== "options") throw error;
		}
		if (snapshots > 0)
			this.#step(accountId, phase, ({ sql, row }) => {
				const counts = { ...row.counts, snapshots: row.counts.snapshots + snapshots };
				this.#save(sql, row, { counts });
			});
		for (;;) {
			const { reclaimed, remaining } = reclaim.call(this.#o.store);
			if (remaining === 0) break;
			if (reclaimed === 0) refuse();
			await nextTurn();
			if (signal.aborted) return;
		}
		checkpoint.call(this.#o.store);
		const cleared = clearBackupLeftovers(this.#o.folder);
		if (phase !== "compact") return;
		// A backup that is still running may have copied the account before it was deleted.
		if (!cleared) throw new GmailPurgeError("GMAIL_PURGE_BUSY", phase);
		this.#step(accountId, phase, ({ sql, row }) => {
			const done = this.#save(sql, row, { phase: "done", completedAt: this.#now() });
			this.#record(sql, done, "gmail.disconnect.completed", { receipt: receiptId(done) });
		});
	}
	/**
	 * Goes on until the purge is done, the signal stops it, or only Google's answer is missing; the
	 * returned state says which. Each call asks Google once at most, so the owner can retry at any
	 * time. After an error the same call repeats the step that failed.
	 */
	async run(accountId: string, signal: AbortSignal): Promise<GmailDisconnect> {
		if (purging.has(this.#o.store)) throw new GmailPurgeError("GMAIL_PURGE_BUSY");
		purging.add(this.#o.store);
		let phase: GmailPurgePhase | null = null,
			asked = false,
			stop: AbortSignal | undefined;
		try {
			stop = AbortSignal.any([signal]);
			while (!stop.aborted) {
				const row = read.call(this.#o.store, (sql: SqlReader) => this.#load(sql, accountId)) as
					| Row
					| undefined;
				if (!row) refuse("GMAIL_DISCONNECT_REFUSED");
				phase = row.phase;
				if (phase === "done") break;
				if (phase === "cancel") await this.#cancel(accountId, phase, stop);
				else if (phase === "stop") await this.#stop(accountId, stop);
				else if (phase === "content") await this.#content(accountId, stop);
				else if (phase === "records") this.#records(accountId);
				else if (phase === "retire") this.#retire(accountId);
				else if (phase === "compact") await this.#compact(accountId, phase, stop);
				else if (row.revocation !== "pending")
					this.#step(accountId, phase, (step) =>
						this.#save(step.sql, step.row, { phase: "retire" }),
					);
				else if (phase === "credentials" && asked) {
					await this.#compact(accountId, phase, stop);
					break;
				} else {
					asked = true;
					await this.#revoke(accountId, phase, stop);
				}
				await nextTurn();
			}
		} catch (error) {
			if (!stop?.aborted)
				throw error instanceof GmailPurgeError && error.code !== "GMAIL_PURGE_FAILED"
					? error
					: new GmailPurgeError("GMAIL_PURGE_FAILED", phase);
		} finally {
			purging.delete(this.#o.store);
		}
		return this.state(accountId) ?? refuse("GMAIL_DISCONNECT_REFUSED");
	}
	#mailboxes(scope: WorkScope, userId: string): readonly AccountRecord[] {
		const found: AccountRecord[] = [];
		for (let after: string | null = null; ; ) {
			const { accounts, nextId }: AccountPage = pageAccounts.call(
				this.#o.accounts,
				scope,
				userId,
				after,
			);
			found.push(...accounts.filter(({ account }) => account.channel === "email"));
			if (nextId === null) return found;
			after = nextId;
		}
	}
	/**
	 * Marks an account whose sign-in Google refused, and ends its unsent mail in the same write, or a
	 * quick new sign-in could still send it. A damaged item can't keep the account unmarked: then
	 * `withdraw` ends the others.
	 */
	#lose(accountId: string, deadline: number): void {
		const mark = (withdraw: boolean): void => {
			write.call(this.#o.database, (scope: WorkScope) =>
				this.#work(scope, (sql) => {
					const { userId } = this.#owner(sql);
					loseCredentials.call(this.#o.accounts, scope, userId, accountId, deadline);
					for (let after: string | null = null, more = withdraw; more; more = after !== null)
						after = withdrawNativeOutboxAccountInTransaction(
							this.#o.outbox,
							sql,
							accountId,
							after,
						).afterId;
				}),
			);
		};
		try {
			mark(true);
		} catch {
			mark(false);
		}
	}
	/**
	 * Gives an account whose sign-in Google refused its deadline, disconnects one that wasn't
	 * connected again by then, and names every account whose purge can go on now. Called when the hub
	 * starts, hourly and after a refused sign-in, it finishes whatever was cut short.
	 */
	due(): readonly string[] {
		const refused = new Map<string, number>();
		const due = write.call(this.#o.database, (scope: WorkScope) =>
			this.#work(scope, (sql) => {
				const { userId } = this.#owner(sql),
					now = this.#now(),
					passed = (at: number | null): boolean => at !== null && at <= now;
				for (const record of this.#mailboxes(scope, userId)) {
					const { id: accountId, status, deletionDeadline } = record.account,
						token = sql.get<{ deleteAt: number | null }>(
							"SELECT delete_at AS deleteAt FROM main.gmail_credentials WHERE account_id=?",
							[accountId],
						);
					if (status === "credential_lost") {
						// A token that Google didn't refuse, or only refused recently, is from a newer sign-in.
						if (passed(deletionDeadline) && (!token || passed(token.deleteAt)))
							this.#start(scope, sql, record, "deadline");
					} else if (status !== "disconnecting" && token && token.deleteAt !== null)
						refused.set(accountId, integer(token.deleteAt));
				}
				// A longer wait than ever set means that the clock went back.
				return Object.freeze(
					sql
						.all<{ accountId: string }>(
							`SELECT account_id AS accountId FROM main.gmail_disconnects WHERE phase<>'done'
 AND (phase<>'credentials' OR retry_at IS NULL OR retry_at<=? OR retry_at>?) ORDER BY requested_at,account_id`,
							[now, now + GMAIL_REVOKE_RETRY_MS],
						)
						.map((row) => row.accountId),
				);
			}),
		) as readonly string[];
		// Even a deadline that passed while the hub was off is shown until the next call.
		for (const [accountId, deadline] of refused) this.#lose(accountId, deadline);
		return due;
	}
	/** The next page of an account's unsent items, unless it may send them again by now. */
	#withdrawPage(accountId: string, after: string | null, single: boolean): string | null {
		return write.call(this.#o.database, (scope: WorkScope) =>
			this.#work(scope, (sql) => {
				const { userId } = this.#owner(sql),
					account = getAccount.call(this.#o.accounts, scope, userId, accountId)?.account;
				return account && silent(account)
					? withdrawNativeOutboxAccountInTransaction(this.#o.outbox, sql, accountId, after, single)
							.afterId
					: null;
			}),
		) as string | null;
	}
	/**
	 * Ends the unsent mail of every account that may not send any more: one that was connected again
	 * as read-only, and one that Google refused if a damaged item kept `due` from it. Nothing sends it
	 * either way; this tells the owner. Called after `due` and after a sign-in.
	 */
	async withdraw(signal: AbortSignal): Promise<void> {
		const accounts = write.call(this.#o.database, (scope: WorkScope) =>
			this.#work(scope, (sql) =>
				this.#mailboxes(scope, this.#owner(sql).userId)
					.filter(({ account }) => silent(account))
					.map(({ account }) => account.id),
			),
		) as readonly string[];
		let failed = false;
		for (const accountId of accounts)
			try {
				const ended = await this.#endItems(accountId, signal, (after, single) =>
					this.#withdrawPage(accountId, after, single),
				);
				if (ended === "damaged") failed = true;
			} catch {
				failed = true;
			}
		if (failed) refuse();
	}
}
