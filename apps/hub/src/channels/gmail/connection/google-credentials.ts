import { addAbortListener } from "node:events";
import { request } from "node:https";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import { parseStrict } from "@draftyak/protocol/jcs";
import { parseGmailRetryAfter } from "@draftyak/protocol/retry-after";
import { Ulid } from "@draftyak/protocol/scalars";
import { NativeAccounts } from "../../../accounts/records.ts";
import type { AuditChain } from "../../../audit/chain.ts";
import { GMAIL_TOKEN_LIFE_MS } from "../../../credentials/registry.ts";
import {
	CredentialError,
	type CredentialRefresh,
	CredentialRefreshError,
	type CredentialUse,
	type CredentialValue,
	type CredentialVault,
} from "../../../credentials/vault.ts";
import type { EventLog } from "../../../events/log.ts";
import type { WorkDatabase, WorkScope } from "../../../jobs/database.ts";
import { withdrawNativeOutboxAccountInTransaction } from "../../../outbox/propose.ts";
import { readNativeOutboxOpenPage } from "../../../outbox/void.ts";
import {
	captureEgressPolicy,
	createPinnedHttpsConnection,
	type EgressPolicy,
	resolveEgress,
} from "../../../plugins/broker/network/index.ts";
import type { HubStore } from "../../../store/store.ts";
import { member } from "./google-oauth.ts";

export const GMAIL_CREDENTIAL_MIGRATIONS: string = fileURLToPath(
	new URL("./credential-migrations/", import.meta.url),
);
export const GMAIL_DELETION_DELAY_MS: number = 30 * 24 * 60 * 60_000;
const HOST = "oauth2.googleapis.com";
const MAX_RESPONSE_BYTES = 24_576;
const LOST_MAILBOXES = `SELECT id FROM main.accounts JOIN main.gmail_credentials ON account_id=id
 WHERE CASE WHEN json_valid(account_json) THEN json_extract(account_json,'$.status') END='credential_lost'`;
const unavailable = (): CredentialError => new CredentialError();
interface ExchangeAnswer {
	readonly status: number;
	readonly retryAfter: string | undefined;
	/** Undefined when it isn't readable JSON. */
	readonly body: unknown;
}
type GoogleTokens = Extract<CredentialValue, { kind: "gmail-oauth" }>;
export interface GoogleDesktopClient {
	readonly clientId: string;
	readonly clientSecret?: string;
}
/** Lends the hub's outbox to `work`. It can't be opened inside a write. */
export type OutboxLoan = <T>(work: (outbox: unknown) => T) => T;
export interface GmailCredentialOptions {
	readonly store: HubStore;
	readonly vault: CredentialVault;
	readonly database: WorkDatabase;
	readonly events: EventLog;
	readonly audit: AuditChain;
	/** For the messages that still wait to be sent from a mailbox whose sign-in has ended. */
	readonly withOutbox: OutboxLoan;
	/** Native BYO-client lookup. Never supplied by a plugin or WebView. */
	readonly clientFor: (accountId: string) => GoogleDesktopClient;
	readonly egressPolicy: EgressPolicy;
	readonly now?: () => number;
	readonly deletionDelayMs?: number;
	readonly timeoutMs?: number;
}
/** "unavailable": no token left here can end the grant or confirm its end. "failed": ask again. */
export type GmailRevocation = "revoked" | "unavailable" | "failed";
export interface GmailCredentialDeadline {
	readonly invalidAt: number;
	readonly deleteAt: number;
}
interface Binding {
	account_id: string;
	user_id: string;
	credential_ref: string;
	invalid_at: number | null;
	delete_at: number | null;
}
function id(value: string): string {
	if (!Ulid.safeParse(value).success) throw unavailable();
	return value;
}
function integer(value: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
	if (!Number.isSafeInteger(value) || value < min || value > max) throw unavailable();
	return value;
}
function text(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		Buffer.byteLength(value) > 8192 ||
		/\p{Cc}/u.test(value)
	)
		throw unavailable();
	return value;
}
function client(raw: GoogleDesktopClient): GoogleDesktopClient {
	if (!raw || typeof raw !== "object" || types.isProxy(raw)) throw unavailable();
	if (![Object.prototype, null].includes(Object.getPrototypeOf(raw))) throw unavailable();
	const keys = Reflect.ownKeys(raw);
	if (keys.some((key) => key !== "clientId" && key !== "clientSecret")) throw unavailable();
	const read = (key: string): unknown => {
		const d = Object.getOwnPropertyDescriptor(raw, key);
		if (d && (!d.enumerable || !("value" in d))) throw unavailable();
		return d?.value;
	};
	const clientId = text(read("clientId")),
		secret = read("clientSecret");
	return Object.freeze({
		clientId,
		...(secret === undefined ? {} : { clientSecret: text(secret) }),
	});
}

/** Google's clear word that the stored permission has ended. No other answer ends a sign-in. */
const isRefusal = ({ status, body }: ExchangeAnswer): boolean =>
	status === 400 &&
	member(body, "error") === "invalid_grant" &&
	member(body, "access_token") === undefined;

/** Fixed native token exchange: DNS pinning, TLS, cancellation, bounded body and no redirects. */
async function exchange(
	path: "/token" | "/revoke",
	form: Buffer,
	policy: EgressPolicy,
	signal: AbortSignal,
): Promise<ExchangeAnswer> {
	const pin = await resolveEgress(HOST, 443, policy, signal);
	signal.throwIfAborted();
	const connection = createPinnedHttpsConnection(HOST, 443, pin, policy);
	return new Promise((resolve, reject) => {
		let settled = false,
			length = 0;
		const chunks: Buffer[] = [];
		const finish = (result?: ExchangeAnswer): void => {
			if (settled) return;
			settled = true;
			abort[Symbol.dispose]();
			req.destroy();
			connection.destroy();
			for (const chunk of chunks) chunk.fill(0);
			if (result && !signal.aborted) resolve(result);
			else reject(unavailable());
		};
		const req = request({
			...connection.options,
			method: "POST",
			path,
			headers: {
				...connection.options.headers,
				"content-type": "application/x-www-form-urlencoded",
				"content-length": form.length,
			},
		});
		const abort = addAbortListener(signal, () => finish());
		req.once("error", () => finish());
		connection.guard(
			req,
			() => settled || signal.aborted,
			() => req.end(form),
			() => finish(),
		);
		req.once("response", (response) => {
			if (settled || signal.aborted) {
				response.destroy();
				return finish();
			}
			const { statusCode: status = 0, headers } = response;
			const answered = (body: unknown): void =>
				finish({ status, retryAfter: headers["retry-after"], body });
			const unreadable = (): void => {
				response.destroy();
				answered(undefined);
			};
			if (
				(headers["content-encoding"] ?? "identity") !== "identity" ||
				!/^application\/json(?:;|$)/i.test(headers["content-type"] ?? "")
			)
				return unreadable();
			response.on("data", (chunk: Buffer) => {
				if (!Buffer.isBuffer(chunk) || chunk.length > MAX_RESPONSE_BYTES - length)
					return unreadable();
				length += chunk.length;
				chunks.push(Buffer.from(chunk));
			});
			response.once("error", () => finish());
			response.once("aborted", () => finish());
			response.once("end", () => {
				const bytes = Buffer.concat(chunks);
				try {
					answered(response.complete ? parseStrict(bytes) : undefined);
				} catch {
					answered(undefined);
				} finally {
					bytes.fill(0);
				}
			});
		});
	});
}

/** Hub-only Gmail adapter. Native account/admin authorization precedes every lifecycle call. */
export class GmailCredentials {
	readonly #options: GmailCredentialOptions;
	readonly #accounts: NativeAccounts;
	readonly #policy: EgressPolicy;
	readonly #now: () => number;
	readonly #delay: number;
	readonly #timeout: number;
	readonly refresh: CredentialRefresh;
	constructor(options: GmailCredentialOptions) {
		this.#options = Object.freeze({ ...options });
		this.#policy = captureEgressPolicy({
			...captureEgressPolicy(options.egressPolicy),
			allowLocal: false,
		});
		this.#now = options.now ?? Date.now;
		const { database, events, audit } = options;
		this.#accounts = new NativeAccounts(database, events, audit, this.#now);
		this.#delay = integer(options.deletionDelayMs ?? GMAIL_DELETION_DELAY_MS, 1);
		this.#timeout = integer(options.timeoutMs ?? 15_000, 1, 60_000);
		this.refresh = (value, context) => this.#refresh(value, context);
	}
	#notify(scope: WorkScope, row: Pick<Binding, "user_id" | "account_id">): void {
		this.#options.events.append(scope, {
			userId: row.user_id,
			accountId: row.account_id,
			dataClass: "gmail.metadata",
			kind: "accounts.changed",
			ids: [row.account_id],
		});
	}
	createInTransaction(
		scope: WorkScope,
		accountId: string,
		userId: string,
		value: GoogleTokens,
	): string {
		try {
			return this.#create(scope, accountId, userId, value);
		} catch {
			this.#options.database.abort(scope);
			throw unavailable();
		}
	}
	#create(scope: WorkScope, accountId: string, userId: string, value: GoogleTokens): string {
		const sql = this.#options.database.sql(scope);
		accountId = id(accountId);
		userId = id(userId);
		const reference = this.#options.vault.createInTransaction(
			sql,
			{ ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" },
			value,
		);
		sql.run("INSERT INTO main.gmail_credentials(account_id,user_id,credential_ref) VALUES(?,?,?)", [
			accountId,
			userId,
			reference,
		]);
		this.#notify(scope, { account_id: accountId, user_id: userId });
		return reference;
	}
	replaceInTransaction(scope: WorkScope, accountId: string, value: GoogleTokens): void {
		try {
			this.#replace(scope, accountId, value);
		} catch {
			this.#options.database.abort(scope);
			throw unavailable();
		}
	}
	#replace(scope: WorkScope, accountId: string, value: GoogleTokens): void {
		const sql = this.#options.database.sql(scope);
		const row = sql.get<Binding>("SELECT * FROM main.gmail_credentials WHERE account_id=?", [
			id(accountId),
		]);
		if (!row) throw unavailable();
		sql.run("UPDATE main.gmail_credentials SET invalid_at=NULL,delete_at=NULL WHERE account_id=?", [
			accountId,
		]);
		this.#notify(scope, row);
		// Last: it stops a refresh that is running, and a rollback doesn't bring that back.
		this.#options.vault.replaceInTransaction(
			sql,
			row.credential_ref,
			{ ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" },
			value,
		);
	}
	deadline(accountId: string): GmailCredentialDeadline | null {
		const row = this.#options.store.read((db) =>
			db.get<Binding>("SELECT * FROM main.gmail_credentials WHERE account_id=?", [id(accountId)]),
		);
		if (!row) throw unavailable();
		if (row.invalid_at === null && row.delete_at === null) return null;
		return Object.freeze({
			invalidAt: integer(row.invalid_at as number),
			deleteAt: integer(row.delete_at as number),
		});
	}
	/**
	 * Ends the whole grant at Google, for an account whose disconnect is already on record. Google
	 * answers a repeated request the same way, so after a lost reply the caller simply asks again.
	 */
	async revoke(accountId: string, signal: AbortSignal): Promise<GmailRevocation> {
		try {
			const row = this.#options.store.read((db) =>
				db.get<Binding>("SELECT * FROM main.gmail_credentials WHERE account_id=?", [id(accountId)]),
			);
			if (!row) return "unavailable";
			// Google already refused this grant.
			if (row.invalid_at !== null) return "revoked";
			const stop = AbortSignal.any([signal, AbortSignal.timeout(this.#timeout)]);
			return await this.#options.vault.withRevocableCredential(
				row.credential_ref,
				{ ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" },
				{ signal: stop },
				async (held, state, closing): Promise<GmailRevocation> => {
					if (held === null) return "unavailable";
					const value = held as CredentialValue;
					if (value.kind !== "gmail-oauth") throw unavailable();
					const body = Buffer.from(
						new URLSearchParams({ token: text(value.refreshToken) }).toString(),
					);
					try {
						const signals = AbortSignal.any([closing, stop]),
							response = await exchange("/revoke", body, this.#policy, signals);
						// A web page in between can answer with 200 as well.
						if (response.status === 200) return response.body === undefined ? "failed" : "revoked";
						if (response.status !== 400 || member(response.body, "error") !== "invalid_token")
							return "failed";
						// A refresh that was cut off may have replaced this token, so Google not knowing
						// it says nothing about the grant.
						return state === "active" ? "revoked" : "unavailable";
					} finally {
						body.fill(0);
					}
				},
			);
		} catch {
			return "failed";
		}
	}
	/**
	 * Records Google's refusal, if the sign-in that it refused is still the stored one. In the same
	 * write the account says so, and what waits to be sent from it needs a new approval.
	 */
	#end(context: CredentialUse, row: Binding): void {
		try {
			this.#options.withOutbox((outbox) => this.#record(context, row, outbox));
		} catch {
			// One damaged message refuses all of that, but the sign-in has ended nevertheless.
			this.#record(context, row);
			try {
				this.#endSends(row.account_id);
			} catch {
				/* A lost account sends nothing, and `endLeftSends` runs before it can be used again. */
			}
		}
	}
	#record(context: CredentialUse, row: Binding, outbox?: unknown): void {
		const { database, vault } = this.#options;
		database.write((scope) => {
			const sql = database.sql(scope);
			vault.assertRefreshCurrentInTransaction(sql, context);
			const at = integer(this.#now()),
				until = integer(at + this.#delay);
			if (
				sql.run(
					"UPDATE main.gmail_credentials SET invalid_at=?,delete_at=? WHERE account_id=? AND credential_ref=? AND invalid_at IS NULL",
					[at, until, row.account_id, context.reference],
				).changes !== 1
			)
				throw unavailable();
			if (this.#lose(scope, row, until) && outbox !== undefined) {
				let after: string | null = null;
				do {
					after = withdrawNativeOutboxAccountInTransaction(
						outbox,
						sql,
						row.account_id,
						after,
					).afterId;
				} while (after !== null);
			}
			// Last: it ends this exchange and every use of the value, and a rollback doesn't undo that.
			vault.invalidateInTransaction(sql, context.reference, context.binding, "revoke");
		});
	}
	/** False for an account that is being disconnected, which ends its mail as well, or is gone. */
	#lose(scope: WorkScope, row: Binding, until: number): boolean {
		const status = this.#accounts.get(scope, row.user_id, row.account_id)?.account.status;
		if (status !== "active" && status !== "paused") {
			this.#notify(scope, row);
			return false;
		}
		this.#accounts.loseCredentials(scope, row.user_id, row.account_id, until);
		return true;
	}
	/** Each message in a write of its own, so that a damaged one protects no other. */
	#endSends(accountId: string): void {
		const { database, withOutbox } = this.#options;
		withOutbox((outbox) => {
			let cursor: string | null = null,
				last: string | null = null;
			do {
				const page = readNativeOutboxOpenPage(outbox, { accountId }, cursor);
				for (const next of page.ids) {
					const after = last;
					try {
						database.write((scope) =>
							withdrawNativeOutboxAccountInTransaction(
								outbox,
								database.sql(scope),
								accountId,
								after,
								true,
							),
						);
					} catch {
						/* No claim accepts a damaged message either. */
					}
					last = next;
				}
				cursor = page.nextCursor;
			} while (cursor !== null);
		});
	}
	/**
	 * Ends what a damaged message or a stop of the hub left waiting for a mailbox whose sign-in has
	 * ended. It has to run before the mailbox is signed in again: then its approvals would count again.
	 */
	endLeftSends(): void {
		const lost = this.#options.store.read((sql) => sql.all<{ id: string }>(LOST_MAILBOXES));
		for (const { id } of lost) this.#endSends(id);
	}
	#tokens({ status, body }: ExchangeAnswer, refreshToken: string): GoogleTokens {
		if (
			status !== 200 ||
			member(body, "error") !== undefined ||
			member(body, "token_type") !== "Bearer"
		)
			throw unavailable();
		const seconds = integer(member(body, "expires_in") as number, 1);
		// The vault renews a token that seems to live longer, and would do so at every use.
		return Object.freeze({
			kind: "gmail-oauth",
			accessToken: text(member(body, "access_token")),
			refreshToken: text(member(body, "refresh_token") ?? refreshToken),
			expiresAt: integer(this.#now()) + Math.min(seconds * 1000, GMAIL_TOKEN_LIFE_MS),
		});
	}
	async #refresh(value: CredentialValue, context: CredentialUse): Promise<GoogleTokens> {
		let form: Buffer | undefined,
			waitMs = 0,
			ended = false;
		try {
			if (
				value.kind !== "gmail-oauth" ||
				context.binding.kind !== "gmail-oauth" ||
				context.binding.ownerKind !== "account"
			)
				throw unavailable();
			const row = this.#options.store.read((db) =>
				db.get<Binding>(
					"SELECT * FROM main.gmail_credentials WHERE account_id=? AND credential_ref=?",
					[context.binding.ownerId, context.reference],
				),
			);
			if (!row || row.invalid_at !== null) throw unavailable();
			const selected = client(this.#options.clientFor(row.account_id));
			form = Buffer.from(
				new URLSearchParams({
					grant_type: "refresh_token",
					client_id: selected.clientId,
					...(selected.clientSecret === undefined ? {} : { client_secret: selected.clientSecret }),
					refresh_token: text(value.refreshToken),
				}).toString(),
			);
			const signal = AbortSignal.any([context.signal, AbortSignal.timeout(this.#timeout)]);
			const answer = await exchange("/token", form, this.#policy, signal);
			signal.throwIfAborted();
			waitMs = parseGmailRetryAfter(answer.retryAfter, this.#now) ?? 0;
			if (!isRefusal(answer)) return this.#tokens(answer, value.refreshToken);
			this.#end(context, row);
			ended = true;
			throw unavailable();
		} catch {
			// The refresh token outlives an exchange, so whatever else went wrong may be tried again.
			throw new CredentialRefreshError(ended ? "invalid_grant" : "temporary", waitMs);
		} finally {
			form?.fill(0);
		}
	}
	toJSON(): string {
		return "[REDACTED]";
	}
}
