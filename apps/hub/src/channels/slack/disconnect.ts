import { request } from "node:https";
import { parseStrict } from "@draftyak/protocol/jcs";
import type { AccountRecord, NativeAccounts } from "../../accounts/records.ts";
import type { AuditChain } from "../../audit/chain.ts";
import type { CredentialVault } from "../../credentials/vault.ts";
import type { WorkDatabase, WorkScope } from "../../jobs/database.ts";
import type { JobQueue } from "../../jobs/queue.ts";
import { fields, id } from "../../jobs/values.ts";
import { type TimerClock, timeoutSignal } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import type { HubLifecycle } from "../../lifecycle/state.ts";
import {
	captureEgressPolicy,
	createPinnedHttpsConnection,
	type EgressPolicy,
	type PinnedHttpsConnection,
	resolveEgress,
} from "../../plugins/broker/network/index.ts";
import type { SqlTransaction } from "../../store/store.ts";
import { data, integer } from "./validation.ts";

// Shorter than the hub's drain time, so a stopping hub still records Slack's answer.
const REVOKE_TIMEOUT_MS = 8_000;
const MAX_ANSWER_BYTES = 65_536;
const HOST = "slack.com";
const TOKENS = { user: "slack-token", app: "slack-app-token" } as const;
type Token = keyof typeof TOKENS;

/** "failed": the token still works as far as the hub can tell. "unknown": nobody can tell. */
export type SlackRevokeOutcome = "confirmed" | "failed" | "unknown";
// From the worst to the best: the first one found speaks for several tokens.
const OUTCOMES: readonly SlackRevokeOutcome[] = ["failed", "unknown", "confirmed"];
export type SlackDisconnectStep = "account" | "cancel" | "stop" | "revoke" | "forget" | "purge";

export class SlackDisconnectError extends Error {
	readonly code = "SLACK_DISCONNECT_UNAVAILABLE";
	readonly step: SlackDisconnectStep;
	constructor(step: SlackDisconnectStep) {
		super("Slack disconnect unavailable");
		this.name = "SlackDisconnectError";
		this.step = step;
	}
}

export interface SlackDisconnectRequest {
	readonly userId: string;
	readonly accountId: string;
	/** The owner's choice to forget a token although Slack didn't confirm that it is dead. */
	readonly forgetUnconfirmed: boolean;
}
export interface SlackDisconnectReport {
	/** False while the tokens are kept for another try. */
	readonly finished: boolean;
	/** The worst outcome if several tokens of a kind are stored. */
	readonly userToken: SlackRevokeOutcome;
	readonly appToken: SlackRevokeOutcome;
	/** Messages handed to Slack before the disconnect whose result isn't known; 0 once purged. */
	readonly unresolvedSends: number;
	/** Every credential of this account that is gone, over all attempts. */
	readonly deletedCredentials: number;
	/** Rows this run's local purge deleted, by kind; null until the purge has finished. */
	readonly deleted: Readonly<Record<string, number>> | null;
}
export interface SlackDisconnectParts {
	readonly lifecycle: Pick<HubLifecycle, "beginClaim">;
	readonly database: WorkDatabase;
	readonly accounts: NativeAccounts;
	readonly audit: AuditChain;
	readonly jobs: JobQueue;
	readonly vault: CredentialVault;
	readonly clock: TimerClock;
	readonly networkPolicy: EgressPolicy;
	/** The outbox's own cancel. Its answer isn't trusted: the row is read again. */
	readonly cancelSend: (outboxId: string) => unknown;
	/** Ends the account's plugin process and waits for its open sends. Runs on every attempt. */
	readonly stopAccount: (accountId: string) => Promise<void>;
	/** Deletes the account's local data, or the rest of it, and counts the deleted rows by kind. */
	readonly purge: (account: {
		readonly userId: string;
		readonly accountId: string;
	}) => Promise<Readonly<Record<string, number>>>;
}
export interface SlackDisconnect {
	run(request: SlackDisconnectRequest): Promise<SlackDisconnectReport>;
}

const REFUSED = new Set([
	"ekm_access_denied",
	"invalid_arguments",
	"missing_scope",
	"not_allowed_token_type",
	"not_authed",
	"rate_limited",
	"ratelimited",
	"team_access_not_granted",
]);

function answerOutcome(status: number, body: Uint8Array): SlackRevokeOutcome {
	if (status !== 200) return status === 429 ? "failed" : "unknown";
	const answer = data(parseStrict(body));
	if (answer.ok === true)
		return answer.revoked === true ? "confirmed" : answer.revoked === false ? "failed" : "unknown";
	if (answer.ok !== false || typeof answer.error !== "string") return "unknown";
	// invalid_auth can also mean that Slack doesn't allow the hub's address, so the token may work.
	if (answer.error === "token_revoked") return "confirmed";
	return REFUSED.has(answer.error) ? "failed" : "unknown";
}

function post(
	connection: PinnedHttpsConnection,
	token: string,
	signal: AbortSignal,
	writing: () => void,
): Promise<{ readonly status: number; readonly body: Uint8Array }> {
	return new Promise((resolve, reject) => {
		const fail = (): void => reject(new Error("Slack revoke interrupted"));
		const outgoing = request({
			...connection.options,
			method: "POST",
			path: "/api/auth.revoke",
			signal,
			headers: {
				...connection.options.headers,
				"accept-encoding": "identity",
				"content-length": 0,
				connection: "close",
			},
		});
		outgoing.on("error", fail);
		outgoing.once("close", fail);
		outgoing.once("response", (response) => {
			const chunks: Buffer[] = [];
			let size = 0;
			outgoing.off("close", fail);
			response.on("error", fail);
			response.once("close", fail);
			response.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > MAX_ANSWER_BYTES) outgoing.destroy();
				else chunks.push(chunk);
			});
			response.once("end", () => {
				if (!response.complete || size > MAX_ANSWER_BYTES) fail();
				else resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) });
			});
		});
		connection.guard(
			outgoing,
			() => signal.aborted,
			() => {
				outgoing.setHeader("authorization", `Bearer ${token}`);
				writing();
				outgoing.end();
			},
			fail,
		);
	});
}

async function revokeAtSlack(
	token: string,
	policy: EgressPolicy,
	signal: AbortSignal,
): Promise<SlackRevokeOutcome> {
	let written = false;
	let connection: PinnedHttpsConnection | undefined;
	try {
		if (!/^[!-~]{1,8192}$/.test(token)) return "failed";
		const pin = await resolveEgress(HOST, 443, policy, signal);
		connection = createPinnedHttpsConnection(HOST, 443, pin, policy);
		const answer = await post(connection, token, signal, () => {
			written = true;
		});
		return answerOutcome(answer.status, answer.body);
	} catch {
		return written ? "unknown" : "failed";
	} finally {
		connection?.destroy();
	}
}

function waitingSend(sql: SqlTransaction, accountId: string): string | undefined {
	return sql.get<{ id: string }>(
		"SELECT id FROM main.outbox WHERE account_id=? AND state IN ('APPROVED','SCHEDULED','RETRY_WAIT') ORDER BY id LIMIT 1",
		[accountId],
	)?.id;
}

const count = (sql: SqlTransaction, query: string, accountId: string): number =>
	integer(sql.get<{ n: number }>(query, [accountId])?.n);

const revokeAction = (token: Token, outcome: SlackRevokeOutcome): string =>
	`slack.revoke.${token}.${outcome}`;

const storedTokens = (sql: SqlTransaction, accountId: string, token: Token): string[] =>
	sql
		.all<{ id: string }>(
			"SELECT id FROM main.credentials WHERE owner_kind='account' AND owner_id=? AND kind=? AND value IS NOT NULL ORDER BY id",
			[accountId, TOKENS[token]],
		)
		.map((row) => row.id);

interface Entry {
	readonly seq: number;
	readonly action: string;
}
const lastEntry = (sql: SqlTransaction, credential: string): Entry | undefined =>
	sql.get<Entry>(
		"SELECT seq,action FROM main.audit_events WHERE json_extract(refs,'$.credential')=? ORDER BY seq DESC LIMIT 1",
		[credential],
	);

/** The last outcome recorded for this stored token or, once none is stored, the worst for any. */
function recordedOutcome(
	sql: SqlTransaction,
	accountId: string,
	token: Token,
	credential: string | undefined,
): SlackRevokeOutcome | undefined {
	const last = credential
		? // Any later entry about it, such as a replacement, makes the answer one about another token.
			[lastEntry(sql, credential)]
		: sql.all<Entry>(
				"SELECT seq,action FROM main.audit_events WHERE seq IN (SELECT max(seq) FROM main.audit_events WHERE action IN (?,?,?) AND json_extract(refs,'$.account')=? GROUP BY json_extract(refs,'$.credential'))",
				[...OUTCOMES.map((outcome) => revokeAction(token, outcome)), accountId],
			);
	return OUTCOMES.find((outcome) =>
		last.some((entry) => entry?.action === revokeAction(token, outcome)),
	);
}

interface Revoked {
	readonly token: Token;
	readonly answers: ReadonlyMap<string | undefined, SlackRevokeOutcome>;
	readonly outcome: SlackRevokeOutcome;
	readonly held: boolean;
}

const deletionCounts = (value: unknown): Readonly<Record<string, number>> =>
	Object.freeze(
		Object.fromEntries(Object.entries(data(value)).map(([kind, n]) => [kind, integer(n)])),
	);

/**
 * The outbox, the account status, the audit log and the credentials say where a new run goes on.
 * Only the caller starts one, also after a crash.
 */
export function createSlackDisconnect(parts: SlackDisconnectParts): SlackDisconnect {
	const { lifecycle, database, accounts, audit, jobs, vault, clock } = parts;
	const policy = captureEgressPolicy(parts.networkPolicy);
	const running = new Set<string>();

	const write = <T>(work: (sql: SqlTransaction, scope: WorkScope) => T): T =>
		database.write((scope) => work(database.sql(scope), scope));

	// The permit makes a stopping hub wait until the step's outcome is durable.
	async function step<T>(name: SlackDisconnectStep, work: () => T | Promise<T>): Promise<T> {
		const permit = lifecycle.beginClaim();
		try {
			return await work();
		} catch (error) {
			throw error instanceof SlackDisconnectError ? error : new SlackDisconnectError(name);
		} finally {
			permit.release();
		}
	}

	/** Undefined once the purge has retired the account and only the rest of the purge is left. */
	function slackAccount(
		sql: SqlTransaction,
		scope: WorkScope,
		userId: string,
		accountId: string,
	): AccountRecord | undefined {
		const record = accounts.get(scope, userId, accountId);
		if (record?.account.channel === "chat") return record;
		audit.verify(sql);
		const retired = sql.get(
			"SELECT 1 FROM main.accounts WHERE id=? AND user_id=? AND account_json IS NULL",
			[accountId, userId],
		);
		if (!retired || !recordedOutcome(sql, accountId, "app", undefined))
			throw new SlackDisconnectError("account");
		return undefined;
	}

	function cancelSends(accountId: string): void {
		let previous: string | undefined;
		for (;;) {
			const next = write((sql) => waitingSend(sql, accountId));
			if (next === undefined) return;
			if (next === previous) throw new SlackDisconnectError("cancel");
			parts.cancelSend(next);
			previous = next;
		}
	}

	function closeAccount(userId: string, accountId: string): void {
		write((sql, scope) => {
			const record = slackAccount(sql, scope, userId, accountId);
			if (record && record.account.status !== "disconnecting")
				accounts.replace(
					scope,
					{ ...record.account, status: "disconnecting", deletionDeadline: null },
					record.generation,
				);
			for (;;) {
				const rows = sql.all<{ id: string }>(
					"SELECT id FROM main.jobs WHERE account_id=? AND kind<>'retention' AND state IN ('PENDING','RUNNING') ORDER BY id LIMIT 100",
					[accountId],
				);
				if (rows.length === 0) return;
				for (const row of rows)
					if (!jobs.cancel(scope, row.id)) throw new SlackDisconnectError("stop");
			}
		});
	}

	async function revoke(
		accountId: string,
		token: Token,
		credential: string | undefined,
	): Promise<SlackRevokeOutcome> {
		const binding = { ownerKind: "account", ownerId: accountId, kind: TOKENS[token] } as const;
		const { recorded, before } = write((sql) => {
			audit.verify(sql);
			return {
				recorded: recordedOutcome(sql, accountId, token, credential),
				before: credential && lastEntry(sql, credential)?.seq,
			};
		});
		if (recorded === "confirmed" || (recorded && !credential)) return recorded;
		let outcome: SlackRevokeOutcome = "unknown";
		if (credential) {
			const deadline = timeoutSignal(clock, REVOKE_TIMEOUT_MS);
			try {
				await vault.withCredential(
					credential,
					binding,
					{ requestClass: "send", signal: deadline.signal },
					async (value, use) => {
						if (value.kind !== binding.kind) return;
						outcome = await revokeAtSlack(value.accessToken, policy, use.signal);
					},
				);
			} catch {
				// The vault's later refusal doesn't change what Slack answered.
			} finally {
				deadline.cancel();
			}
		}
		write((sql) => {
			const at = clock.wallMs();
			// If the token was changed meanwhile, this isn't an answer about the one stored now.
			const same = credential && lastEntry(sql, credential)?.seq === before;
			audit.append(sql, {
				id: newId(at),
				at,
				action: revokeAction(token, outcome),
				actor: { kind: "hub", id: null },
				refs: { account: accountId, ...(same ? { credential } : {}) },
			});
		});
		return outcome;
	}

	/** Each stored token gets its own request and step, so a stopping hub waits for one answer only. */
	async function revokeAll(accountId: string, token: Token): Promise<Revoked> {
		const stored = await step("revoke", () => write((sql) => storedTokens(sql, accountId, token)));
		const answers = new Map<string | undefined, SlackRevokeOutcome>();
		for (const credential of stored.length > 0 ? stored : [undefined])
			answers.set(credential, await step("revoke", () => revoke(accountId, token, credential)));
		const outcomes = [...answers.values()];
		const outcome = OUTCOMES.find((it) => outcomes.includes(it)) ?? "unknown";
		return { token, answers, outcome, held: stored.length > 0 };
	}

	/** False once a token was stored or changed after Slack's answer, because it can still work. */
	const allAnswered = (sql: SqlTransaction, accountId: string, revoked: Revoked): boolean =>
		storedTokens(sql, accountId, revoked.token).every((credential) => {
			const answer = revoked.answers.get(credential);
			return answer && answer === recordedOutcome(sql, accountId, revoked.token, credential);
		});

	async function disconnect(
		userId: string,
		accountId: string,
		forgetUnconfirmed: boolean,
	): Promise<SlackDisconnectReport> {
		await step("cancel", () => cancelSends(accountId));
		const unresolvedSends = await step("stop", async () => {
			closeAccount(userId, accountId);
			await parts.stopAccount(accountId);
			// A send that was still open can have ended in RETRY_WAIT.
			cancelSends(accountId);
			return write((sql) =>
				count(
					sql,
					"SELECT count(*) AS n FROM main.outbox WHERE account_id=? AND state IN ('SENDING','UNKNOWN')",
					accountId,
				),
			);
		});
		const user = await revokeAll(accountId, "user");
		const app = await revokeAll(accountId, "app");
		const report = { userToken: user.outcome, appToken: app.outcome, unresolvedSends };
		if (!forgetUnconfirmed && [user, app].some((it) => it.held && it.outcome !== "confirmed"))
			return Object.freeze({ finished: false, ...report, deletedCredentials: 0, deleted: null });
		const deletedCredentials = await step("forget", () =>
			write((sql) => {
				audit.verify(sql);
				if (![user, app].every((revoked) => allAnswered(sql, accountId, revoked)))
					throw new SlackDisconnectError("forget");
				vault.purgeOwnerInTransaction(sql, { ownerKind: "account", ownerId: accountId });
				return count(
					sql,
					"SELECT count(*) AS n FROM main.audit_events WHERE action='credential.purged' AND json_extract(refs,'$.account')=?",
					accountId,
				);
			}),
		);
		const deleted = await step("purge", async () =>
			deletionCounts(await parts.purge(Object.freeze({ userId, accountId }))),
		);
		return Object.freeze({ finished: true, ...report, deletedCredentials, deleted });
	}

	return Object.freeze({
		async run(input: SlackDisconnectRequest): Promise<SlackDisconnectReport> {
			const { userId, accountId, forgetUnconfirmed } = await step("account", () => {
				const row = fields(input, ["userId", "accountId", "forgetUnconfirmed"]);
				const account = { userId: id(row.userId), accountId: id(row.accountId) };
				write((sql, scope) => slackAccount(sql, scope, account.userId, account.accountId));
				return { ...account, forgetUnconfirmed: row.forgetUnconfirmed === true };
			});
			if (running.has(accountId)) throw new SlackDisconnectError("account");
			running.add(accountId);
			try {
				return await disconnect(userId, accountId, forgetUnconfirmed);
			} finally {
				running.delete(accountId);
			}
		},
	});
}
