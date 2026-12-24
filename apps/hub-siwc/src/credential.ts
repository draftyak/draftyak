import { randomBytes } from "node:crypto";
import { isProxy } from "node:util/types";
import type {
	AdminOpHandler,
	AdminOpRegistry,
	AdminOpResult,
	AdminOpRun,
	AuditChain,
	HubStore,
	SqlReader,
	SqlTransaction,
	TimerClock,
} from "../../hub/src/index.ts";
import {
	isSiwcClientId,
	isSiwcScopeList,
	isSiwcToken,
	type SiwcAuthBase,
	SiwcAuthError,
	siwcAuthRequest,
	siwcIdentifier,
	siwcTokenRequest,
	takeSiwcStrayRefreshToken,
} from "./auth-host.ts";
import {
	SIWC_BUSY_LINE,
	SIWC_NOT_SIWC_LINE,
	type SiwcInstanceGate,
	type SiwcInstances,
	type SiwcSignInHint,
} from "./instance-gate.ts";
import {
	dropRefusedSiwcClient,
	forgetSiwcInstance,
	listSiwcRegistrations,
	readSiwcEndpoints,
	readSiwcRegistration,
	recordSiwcState,
	SIWC_CLIENT_DROPPED,
	type SiwcActor,
	type SiwcAdminOp,
	type SiwcKept,
	type SiwcRegistration,
	type SiwcTokenSink,
	siwcActor,
	siwcPlanUsage,
} from "./registration.ts";

// The siwc credential kind: the sealed value, refresh inside brokered requests, revoke-then-delete
// on disconnect and removal, and the start-time restore pass. Ported from spike S7 (src/session.ts).

export const SIWC_CREDENTIAL_KIND = "siwc";
export const SIWC_EARLY_REFRESH_MS = 120_000;
export const SIWC_AUTH_REQUEST_MS = 15_000;
export const SIWC_DISCONNECT_LIMIT_MS = 120_000;
const REVOKE_WAITS_MS: readonly number[] = [1_000, 2_000];
const CONFIRMING: readonly string[] = [
	"invalid_grant",
	"invalid_refresh_token",
	"refresh_token_invalidated",
];
const DISCONNECT_KIND = "ai.credential-disconnect";
const PLAN_PROFILE = "responses-plan-v1";
// Ported from clock.ts (MAX_WAIT_MS): the hub's longest single wait.
const MAX_WAIT_MS = 15_000;
const VALUE_MAX_BYTES = 24_576;
const ANSWER_MAX_BYTES = 65_536;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const HUB: SiwcActor = Object.freeze({ kind: "hub", id: null });
const VALUE = ["kind", "clientId", "idTokenHint", "tokens"];
const TOKENS = [
	"accessToken",
	"refreshToken",
	"scopes",
	"expiresAt",
	"earliestRefreshAt",
	"savedAt",
];

export type SiwcSessionCode =
	| "REAUTH_REQUIRED"
	| "INVALID_CLIENT"
	| "PLAN_USAGE_DISABLED"
	| "UNAVAILABLE";
export type SiwcRecovery = "reauth" | "never" | "backoff";
export interface SiwcSessionAnswer {
	readonly status: 401 | 403 | 503;
	readonly recovery: SiwcRecovery;
}
export const SIWC_SESSION_CODES: Readonly<Record<SiwcSessionCode, SiwcSessionAnswer>> =
	Object.freeze({
		REAUTH_REQUIRED: Object.freeze({ status: 401, recovery: "reauth" }),
		INVALID_CLIENT: Object.freeze({ status: 403, recovery: "never" }),
		PLAN_USAGE_DISABLED: Object.freeze({ status: 403, recovery: "never" }),
		UNAVAILABLE: Object.freeze({ status: 503, recovery: "backoff" }),
	});

export interface SiwcDisconnectLines {
	readonly confirmed: string;
	readonly unconfirmed: string;
	readonly none: string;
	readonly notRun: string;
	readonly stale: string;
}
export const SIWC_DISCONNECT_LINES: SiwcDisconnectLines = Object.freeze({
	confirmed: "Disconnected. OpenAI confirmed the revocation.",
	unconfirmed:
		"Disconnected on this computer, but OpenAI didn't confirm the revocation. Remove DraftYak in ChatGPT: Settings > Security and login > Sign in with ChatGPT.",
	none: "Nothing to disconnect.",
	notRun: "The disconnect didn't run. Nothing changed. Try again.",
	stale: "The sign-in changed since it was reviewed. Review it again. Nothing changed.",
});

export interface SiwcTokens {
	readonly accessToken: string;
	readonly refreshToken: string;
	readonly scopes: readonly string[];
	readonly expiresAt: number;
	readonly earliestRefreshAt: number | null;
	readonly savedAt: number;
}
/** The issued client sits in the value, so a revoke after invalid_client still has it. */
export interface SiwcCredentialValue {
	readonly kind: "siwc";
	readonly clientId: string;
	readonly idTokenHint: string | null;
	readonly tokens: SiwcTokens | null;
}
export interface SiwcCredentialBinding {
	readonly ownerKind: "provider";
	readonly ownerId: string;
	readonly kind: "siwc";
}
export interface SiwcCredentialUse {
	readonly reference: string;
	readonly generation: number;
	readonly binding: SiwcCredentialBinding;
	readonly signal: AbortSignal;
}
export interface SiwcCredentialDescriptor {
	readonly reference: string;
	readonly generation: number;
	readonly binding: SiwcCredentialBinding;
}
export type SiwcCredentialRefresh = (
	value: SiwcCredentialValue,
	context: SiwcCredentialUse,
) => Promise<SiwcCredentialValue>;
export interface SiwcCredentialRequest {
	readonly requestClass: "read";
	readonly refresh?: SiwcCredentialRefresh;
	readonly refreshAheadMs?: number;
	readonly signal?: AbortSignal;
}
export type SiwcVaultState = "active" | "kept" | "none";

/** The hub's CredentialVault methods, typed for the siwc binding. */
export interface SiwcVaultPort {
	createInTransaction(
		tx: SqlTransaction,
		owner: SiwcCredentialBinding,
		value: SiwcCredentialValue,
		actor?: SiwcActor,
	): string;
	replaceInTransaction(
		tx: SqlTransaction,
		reference: string,
		owner: SiwcCredentialBinding,
		value: SiwcCredentialValue,
		actor?: SiwcActor,
	): void;
	invalidateInTransaction(
		tx: SqlTransaction,
		reference: string,
		owner: SiwcCredentialBinding,
		reason: "revoke" | "disconnect" | "delete",
		actor?: SiwcActor,
	): void;
	purgeInTransaction(
		tx: SqlTransaction,
		reference: string,
		owner: SiwcCredentialBinding,
		actor?: SiwcActor,
	): void;
	purgeOwnerInTransaction(
		tx: SqlTransaction,
		owner: { readonly ownerKind: "provider"; readonly ownerId: string },
		actor?: SiwcActor,
	): number;
	describeInTransaction(
		tx: SqlTransaction,
		reference: string,
		owner: SiwcCredentialBinding,
	): SiwcCredentialDescriptor;
	withCredential<T>(
		reference: string,
		owner: SiwcCredentialBinding,
		request: SiwcCredentialRequest,
		use: (value: SiwcCredentialValue, context: SiwcCredentialUse) => T | Promise<T>,
	): Promise<T>;
	withRevocableCredential<T>(
		reference: string,
		owner: SiwcCredentialBinding,
		options: { readonly signal: AbortSignal },
		use: (
			value: SiwcCredentialValue | null,
			state: SiwcVaultState,
			signal: AbortSignal,
		) => Promise<T>,
	): Promise<T>;
	assertRefreshCurrentInTransaction(tx: SqlTransaction, context: SiwcCredentialUse): void;
	hasCredentialInTransaction(
		tx: SqlTransaction,
		reference: string,
		owner: SiwcCredentialBinding,
	): boolean;
}

export interface SiwcKindRegistration {
	readonly ownerKind: "provider";
	readonly profiles: readonly ["responses-plan-v1"];
	parse(value: unknown): SiwcCredentialValue;
	refreshDueAt(value: SiwcCredentialValue): number | null;
	token<T>(
		reference: string,
		binding: SiwcCredentialBinding,
		signal: AbortSignal,
		use: (bearer: string, context: SiwcCredentialUse) => Promise<T>,
	): Promise<T>;
}
export type SiwcCredentialHooks = AdminOpRegistry & {
	registerCredentialKind(kind: string, registration: SiwcKindRegistration): void;
};

export interface SiwcCredentialDeps {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly vault: SiwcVaultPort;
	readonly clock: TimerClock;
	readonly auth: SiwcAuthBase;
	readonly instances: SiwcInstances;
	readonly gate: SiwcInstanceGate;
	readonly refreshFailure: (failure: "temporary") => Error;
	readonly refusal: (
		code: SiwcSessionCode,
		status: 401 | 403 | 503,
		recovery: SiwcRecovery,
	) => Error;
}

export interface SiwcCredentials {
	readonly tokenSink: SiwcTokenSink;
	token<T>(
		reference: string,
		binding: SiwcCredentialBinding,
		signal: AbortSignal,
		use: (bearer: string, context: SiwcCredentialUse) => Promise<T>,
	): Promise<T>;
	signInHint(instance: string, signal: AbortSignal): Promise<SiwcSignInHint | null>;
	reconcileRestored(tx: SqlTransaction): void;
	reconcile(instance: string, signal: AbortSignal): Promise<void>;
	/** A null actor is the hub's removal hook, which isn't told who asked. */
	revokeThenRemove(
		instance: string,
		actor: SiwcActor | null,
		signal: AbortSignal,
	): Promise<"revoke-unconfirmed" | null>;
	readonly disconnect: AdminOpHandler;
	close(): Promise<void>;
	settled(): Promise<void>;
	toJSON(): string;
}

type Reason =
	| "revoke-refused"
	| "revoke-unanswered"
	| "probe-works"
	| "probe-incomplete"
	| "probe-unanswered"
	| "probe-refused"
	| "kept-tokens"
	| "refresh-unanswered"
	| "no-refresh-token"
	| "earlier-unconfirmed"
	| "tokens-lost"
	| "no-endpoints";
/** Internal: the outcome the disconnect's line and revokeThenRemove's notice come from. */
interface SiwcDisconnectReport {
	readonly outcome: "confirmed" | "unconfirmed" | "none";
	readonly reason: Reason | null;
	readonly notice: "revoke-unconfirmed" | null;
}
interface Decided extends SiwcDisconnectReport {
	readonly credential: string | null;
	readonly clientId: string | null;
	readonly invalidClient: boolean;
}
type Endpoints = NonNullable<ReturnType<typeof readSiwcEndpoints>>;
type Members = Readonly<Record<string, unknown>>;
/** A refresh token that a refresh's answer gave, and the sign-in and use it was for. */
interface Rotated {
	readonly token: string;
	readonly client: string;
	readonly subject: string | undefined;
	readonly endpoints: Endpoints;
	readonly context: SiwcCredentialUse;
}
interface Exchange {
	outcome?: "UNAVAILABLE" | "REAUTH_REQUIRED" | "INVALID_CLIENT" | "answered";
	rotated?: Rotated;
	running?: Promise<unknown>;
	/** Resolves after the vault's last write for this refresh, when it ends the refresh's signal. */
	over?: Promise<void>;
}
type Ran<T> =
	| { readonly kind: "refused"; readonly code: SiwcSessionCode }
	| { readonly kind: "returned"; readonly value: T; readonly signal: AbortSignal }
	| { readonly kind: "threw"; readonly error: unknown };
interface Flow {
	readonly kind: "disconnect" | "remove";
	readonly done: Promise<unknown>;
}

const isUlid = (value: unknown): value is string => typeof value === "string" && ULID.test(value);
const isTime = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const refusedValue = (): TypeError => new TypeError("Credential value refused");
const unclassified = (): Error => new Error("Credential refresh refused");
const aborted = (signal: AbortSignal): Promise<void> =>
	new Promise((resolve) => {
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
	});

// A plain object's own data members, exactly `names`; undefined for anything else.
function exact(value: unknown, names: readonly string[]): Members | undefined {
	if (typeof value !== "object" || value === null || isProxy(value)) return undefined;
	const proto: unknown = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return undefined;
	if (Reflect.ownKeys(value).length !== names.length) return undefined;
	const read: Record<string, unknown> = {};
	for (const name of names) {
		const descriptor = Object.getOwnPropertyDescriptor(value, name);
		if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) return undefined;
		read[name] = descriptor.value;
	}
	return read;
}

// Ported from kernel/ids.ts (newId): a ULID for an audit event.
function newId(now: number): string {
	const bytes = randomBytes(16);
	bytes.writeUIntBE(Math.max(0, Math.min(Math.floor(now), 0xffff_ffff_ffff)), 0, 6);
	let value = BigInt(`0x${bytes.toString("hex")}`);
	let id = "";
	for (let at = 0; at < 26; at++) {
		id = `${CROCKFORD[Number(value & 31n)]}${id}`;
		value >>= 5n;
	}
	return id;
}

/** The only codec for the stored value; anything else is a content-free TypeError. */
export function parseSiwcCredentialValue(input: unknown): SiwcCredentialValue {
	const value = exact(input, VALUE);
	const clientId = value?.clientId;
	const hint = value?.idTokenHint;
	if (value === undefined || value.kind !== "siwc" || !isSiwcClientId(clientId))
		throw refusedValue();
	if (hint !== null && !isSiwcToken(hint)) throw refusedValue();
	let tokens: SiwcTokens | null = null;
	if (value.tokens !== null) {
		const given = exact(value.tokens, TOKENS);
		const { accessToken, refreshToken, scopes, expiresAt, earliestRefreshAt, savedAt } =
			given ?? {};
		if (!isSiwcToken(accessToken) || !isSiwcToken(refreshToken) || !isSiwcScopeList(scopes))
			throw refusedValue();
		if (!isTime(expiresAt) || !isTime(savedAt) || expiresAt <= savedAt) throw refusedValue();
		if (earliestRefreshAt !== null && (!isTime(earliestRefreshAt) || earliestRefreshAt > expiresAt))
			throw refusedValue();
		tokens = Object.freeze({
			accessToken,
			refreshToken,
			scopes: Object.freeze([...scopes]),
			expiresAt,
			earliestRefreshAt,
			savedAt,
		});
	}
	if (tokens === null && hint === null) throw refusedValue();
	const parsed: SiwcCredentialValue = Object.freeze({
		kind: "siwc",
		clientId,
		idTokenHint: hint,
		tokens,
	});
	// The vault's own limit, kept as defence in depth: no value the checks above accept reaches it.
	if (Buffer.byteLength(JSON.stringify(parsed)) > VALUE_MAX_BYTES) throw refusedValue();
	return parsed;
}

/** The expiry, as the hub's registry asks; a use refreshes siwcRefreshAheadMs before it. */
export function siwcRefreshDueAt({ tokens }: SiwcCredentialValue): number | null {
	return tokens === null ? null : tokens.expiresAt;
}

/**
 * How long before its expiry a use refreshes the value: the spike's rule (src/session.ts,
 * refreshDue). A short lifetime refreshes at half its life, and none before its earliest time.
 */
export function siwcRefreshAheadMs({ tokens }: SiwcCredentialValue): number {
	if (tokens === null) return 0;
	const { expiresAt, savedAt, earliestRefreshAt } = tokens;
	const early = Math.min(SIWC_EARLY_REFRESH_MS, Math.floor((expiresAt - savedAt) / 2));
	return Math.min(early, expiresAt - (earliestRefreshAt ?? 0));
}

// The identifier-checked code of an answer's error member.
function apiCodeOf(json: unknown): string | undefined {
	if (typeof json !== "object" || json === null || Array.isArray(json)) return undefined;
	const error: unknown = Object.hasOwn(json, "error") ? (json as Members).error : undefined;
	if (typeof error === "string") return siwcIdentifier(error);
	if (typeof error !== "object" || error === null || !Object.hasOwn(error, "code"))
		return undefined;
	return siwcIdentifier((error as Members).code);
}

function createSiwcCredentials(deps: SiwcCredentialDeps): SiwcCredentials {
	const { store, vault, clock, gate } = deps;
	const stops = new Set<string>();
	// Instances whose removal resolved: stopped until restart, so no sign-in keeps tokens for them.
	const removed = new Set<string>();
	const flows = new Map<string, Flow>();
	const jobs = new Set<Promise<void>>();
	// Uses on their way to their callback, each until the vault has written its last for their refresh.
	const starting = new Set<Promise<void>>();
	const shutdown = new AbortController();
	let closed = false;

	const bindingOf = (instance: string): SiwcCredentialBinding =>
		Object.freeze({ ownerKind: "provider", ownerId: instance, kind: "siwc" });
	const refuse = (code: SiwcSessionCode): Error => {
		const { status, recovery } = SIWC_SESSION_CODES[code];
		return deps.refusal(code, status, recovery);
	};
	const rowOf = (instance: string): SiwcRegistration | undefined =>
		store.read((db) => readSiwcRegistration(db, instance));
	const endpointsOf = (db: SqlReader): Endpoints | undefined => readSiwcEndpoints(db);
	const append = (
		tx: SqlTransaction,
		action: string,
		actor: SiwcActor,
		refs: Readonly<Record<string, string>>,
	): void => {
		const at = clock.wallMs();
		deps.audit.append(tx, { id: newId(at), at, action, actor, refs });
	};
	const refsOf = (instance: string, credential: string | null, op?: string) =>
		Object.freeze({
			provider: instance,
			...(credential !== null && { credential }),
			...(op !== undefined && { op }),
		});

	// A signal the clock aborts after `ms`, counted in waits of at most 15000 ms.
	function timer(ms: number): { readonly signal: AbortSignal; cancel(): void } {
		const fired = new AbortController();
		const stop = new AbortController();
		const wall = clock.wallMs();
		const monotonic = clock.monotonicMs();
		void (async () => {
			try {
				for (;;) {
					const remaining = Math.min(
						wall + ms - clock.wallMs(),
						monotonic + ms - clock.monotonicMs(),
					);
					if (!Number.isFinite(remaining) || remaining <= 0) break;
					await clock.after(Math.min(MAX_WAIT_MS, Math.ceil(remaining)), stop.signal);
				}
			} catch {
				// A failed clock ends the wait as well.
			}
			if (!stop.signal.aborted) fired.abort();
		})();
		return { signal: fired.signal, cancel: () => stop.abort() };
	}
	// A request's deadline, or undefined when the clock can't be read: that request is never sent.
	function deadlineOf(): ReturnType<typeof timer> | undefined {
		try {
			return timer(SIWC_AUTH_REQUEST_MS);
		} catch {
			return undefined;
		}
	}

	function detach(work: () => Promise<unknown>): void {
		const job: Promise<void> = Promise.resolve()
			.then(work)
			.then(
				() => undefined,
				() => undefined,
			)
			.finally(() => jobs.delete(job));
		jobs.add(job);
	}

	// One revocation: up to three attempts, retried only after a 5xx or no answer.
	async function revoke(
		endpoints: Endpoints,
		token: string,
		clientId: string,
		signal: AbortSignal,
	): Promise<"answered" | "refused" | "unanswered" | "invalid-client"> {
		for (let attempt = 0; attempt <= REVOKE_WAITS_MS.length; attempt++) {
			if (attempt > 0) {
				try {
					await clock.after(REVOKE_WAITS_MS[attempt - 1] ?? MAX_WAIT_MS, signal);
				} catch {
					return "unanswered";
				}
			}
			const deadline = deadlineOf();
			if (deadline === undefined) return "unanswered";
			try {
				const form: readonly (readonly [string, string])[] = [
					["token", token],
					["token_type_hint", "refresh_token"],
					["client_id", clientId],
				];
				const { status, json } = await siwcAuthRequest(
					{ method: "POST", url: endpoints.revocation, form, maxBytes: ANSWER_MAX_BYTES },
					{ ...deps.auth, signal, deadline: deadline.signal },
				);
				if (status === 200) return "answered";
				if (status >= 400 && status < 500 && apiCodeOf(json) === "invalid_client")
					return "invalid-client";
				if (status < 500) return "refused";
			} catch (error) {
				if (!(error instanceof SiwcAuthError) || error.code !== "UNAVAILABLE") return "unanswered";
				const { status = 0, detail } = error.facts;
				// A 500-599 answer is retried whatever its body; an abort ends the attempts.
				const server = status >= 500 && status <= 599 && detail !== "aborted";
				if (!server && detail !== "network" && detail !== "timeout" && detail !== "redirect")
					return "unanswered";
			} finally {
				deadline.cancel();
			}
		}
		return "unanswered";
	}

	function revokeDetached(endpoints: Endpoints, token: string, clientId: string): void {
		detach(() => revoke(endpoints, token, clientId, shutdown.signal));
	}
	// One revocation may end every grant of a client and account, so, as for a refused sign-in
	// (signin.ts), a token isn't revoked while another signed-in grant of the two is kept or a row
	// can't be read. It then stays valid at OpenAI until it expires there.
	function heldBack({ client, subject, context }: Rotated): boolean {
		const { reference, binding, generation } = context;
		const replaced = (tx: SqlTransaction): boolean => {
			try {
				return vault.describeInTransaction(tx, reference, binding).generation !== generation;
			} catch {
				return false;
			}
		};
		try {
			return store.write((tx) =>
				listSiwcRegistrations(tx).some(
					(row) =>
						row.signIn === "signed-in" &&
						row.clientId === client &&
						(subject === undefined || row.subject === subject) &&
						(row.credential !== reference || replaced(tx)),
				),
			);
		} catch {
			return true;
		}
	}
	// True when this starts a revoke of the token.
	function revokeUnsaved(rotated: Rotated): boolean {
		if (heldBack(rotated)) return false;
		revokeDetached(rotated.endpoints, rotated.token, rotated.client);
		return true;
	}
	// True when the exchange held a rotated token, whose revoke this starts.
	function revokeRotated(exchange: Exchange): boolean {
		const rotated = exchange.rotated;
		exchange.rotated = undefined;
		return rotated !== undefined && revokeUnsaved(rotated);
	}

	// One refresh grant with the revoked token: no retry.
	async function probe(endpoints: Endpoints, token: string, clientId: string, signal: AbortSignal) {
		const deadline = deadlineOf();
		if (deadline === undefined) return { kind: "unanswered" as const, returned: undefined };
		try {
			const answer = await siwcTokenRequest(
				endpoints.token,
				{ grantType: "refresh_token", clientId, refreshToken: token },
				{ ...deps.auth, signal, deadline: deadline.signal },
			);
			return { kind: "works" as const, returned: answer.refreshToken };
		} catch (error) {
			const returned = takeSiwcStrayRefreshToken(error);
			if (!(error instanceof SiwcAuthError)) return { kind: "unanswered" as const, returned };
			if (error.code === "INVALID_CLIENT") return { kind: "invalid-client" as const, returned };
			if (error.code !== "REAUTH_REQUIRED") return { kind: "unanswered" as const, returned };
			if (error.facts.detail !== "token: refused") return { kind: "incomplete" as const, returned };
			const confirming = CONFIRMING.includes(error.facts.apiCode ?? "");
			return { kind: confirming ? ("confirming" as const) : ("refused" as const), returned };
		} finally {
			deadline.cancel();
		}
	}

	// Revoke, then probe once with the revoked token; confirming needs the rest of the rule too.
	async function revocation(
		endpoints: Endpoints,
		token: string,
		client: string,
		signal: AbortSignal,
	) {
		const revoked = await revoke(endpoints, token, client, signal);
		if (revoked !== "answered") {
			const reason: Reason = revoked === "unanswered" ? "revoke-unanswered" : "revoke-refused";
			return { confirmed: false, reason, invalidClient: revoked === "invalid-client" };
		}
		const probed = await probe(endpoints, token, client, signal);
		if (probed.returned !== undefined) revokeDetached(endpoints, probed.returned, client);
		const kind = probed.kind;
		if (kind === "works" || kind === "incomplete" || kind === "unanswered")
			await revoke(endpoints, token, client, signal);
		const reasons = {
			works: "probe-works",
			incomplete: "probe-incomplete",
			unanswered: "probe-unanswered",
			refused: "probe-refused",
			"invalid-client": "probe-refused",
			confirming: null,
		} as const;
		return {
			confirmed: kind === "confirming",
			reason: reasons[kind],
			invalidClient: kind === "invalid-client",
		};
	}

	// The vault refuses to read a row that is gone. No later row takes its reference, so it holds
	// nothing, and the work needs no lock. The vault's signal ends the work's requests with the vault.
	async function revocable<T>(
		reference: string,
		binding: SiwcCredentialBinding,
		signal: AbortSignal,
		use: (
			value: SiwcCredentialValue | null,
			state: SiwcVaultState,
			held: AbortSignal,
		) => Promise<T>,
	): Promise<T> {
		let read = false;
		try {
			return await vault.withRevocableCredential(
				reference,
				binding,
				{ signal },
				(value, state, held) => {
					read = true;
					return use(value, state, held);
				},
			);
		} catch (error) {
			if (read || signal.aborted) throw error;
			if (store.write((tx) => vault.hasCredentialInTransaction(tx, reference, binding)))
				throw error;
			return use(null, "none", signal);
		}
	}

	// The restore rule for one row whose credential names no vault row.
	function restoreRule(tx: SqlTransaction, row: SiwcRegistration): void {
		if (row.signIn === "signed-in" || row.signIn === "reauth-required")
			recordSiwcState(tx, row.instance, {
				signIn: "signed-out",
				notice: "restored",
				credential: null,
				refreshUnanswered: false,
			});
		else if (row.signIn === "declined")
			recordSiwcState(tx, row.instance, { signIn: "signed-out", credential: null });
		else recordSiwcState(tx, row.instance, { credential: null });
	}
	function tokensLost(tx: SqlTransaction, row: SiwcRegistration, credential: string): void {
		recordSiwcState(tx, row.instance, {
			signIn: "signed-out",
			notice: "revoke-unconfirmed",
			credential: null,
			refreshUnanswered: false,
		});
		append(tx, "ai.credential.tokens_lost", HUB, refsOf(row.instance, credential));
	}
	// A refresh cut off once the server may have rotated: the sign-in needs a new one.
	function interrupted(tx: SqlTransaction, row: SiwcRegistration, credential: string): void {
		if (row.signIn !== "signed-in") return;
		recordSiwcState(tx, row.instance, { signIn: "reauth-required", refreshUnanswered: true });
		append(tx, "ai.credential.refresh_interrupted", HUB, refsOf(row.instance, credential));
	}

	// A write that happens only while the exchange is current and the row still names it.
	function guarded(
		context: SiwcCredentialUse,
		current: (tx: SqlTransaction) => boolean,
		write: (tx: SqlTransaction, row: SiwcRegistration) => void,
	): void {
		try {
			store.write((tx) => {
				if (context.signal.aborted) return;
				const row = readSiwcRegistration(tx, context.binding.ownerId);
				if (row?.credential !== context.reference || !current(tx)) return;
				write(tx, row);
			});
		} catch {
			// Nothing was written: a replacing sign-in, a disconnect or the vault's limit won.
		}
	}
	const refreshing = (context: SiwcCredentialUse) => (tx: SqlTransaction) => {
		vault.assertRefreshCurrentInTransaction(tx, context);
		return true;
	};
	const using = (context: SiwcCredentialUse) => (tx: SqlTransaction) =>
		vault.describeInTransaction(tx, context.reference, context.binding).generation ===
		context.generation;

	function refused(context: SiwcCredentialUse, exchange: Exchange): never {
		const instance = context.binding.ownerId;
		guarded(context, refreshing(context), (tx) => {
			recordSiwcState(tx, instance, { signIn: "reauth-required" });
			append(tx, "ai.credential.refresh_refused", HUB, refsOf(instance, context.reference));
		});
		exchange.outcome = "REAUTH_REQUIRED";
		throw unclassified();
	}

	// The CredentialRefresh the vault calls under its lock.
	async function refresh(
		value: SiwcCredentialValue,
		context: SiwcCredentialUse,
		exchange: Exchange,
	): Promise<SiwcCredentialValue> {
		const instance = context.binding.ownerId;
		if (closed || stops.has(instance)) {
			exchange.outcome = closed ? "UNAVAILABLE" : "REAUTH_REQUIRED";
			throw deps.refreshFailure("temporary");
		}
		let endpoints: Endpoints | undefined;
		let subject: string | undefined;
		let now: number;
		try {
			now = clock.wallMs();
			[endpoints, subject] = store.read(
				(db) => [endpointsOf(db), readSiwcRegistration(db, instance)?.subject] as const,
			);
		} catch {
			exchange.outcome = "UNAVAILABLE";
			throw deps.refreshFailure("temporary");
		}
		const { tokens, clientId } = value;
		if (tokens === null || endpoints === undefined) return refused(context, exchange);
		const origin = { client: clientId, subject, endpoints, context };
		// While this use waited, another one's refresh saved a value that isn't due by its own times.
		if (now < tokens.expiresAt - siwcRefreshAheadMs(value)) {
			exchange.outcome = "answered";
			return value;
		}
		const deadline = deadlineOf();
		if (deadline === undefined) {
			exchange.outcome = "UNAVAILABLE";
			throw deps.refreshFailure("temporary");
		}
		let answer: Awaited<ReturnType<typeof siwcTokenRequest>>;
		try {
			answer = await siwcTokenRequest(
				endpoints.token,
				{ grantType: "refresh_token", clientId, refreshToken: tokens.refreshToken },
				{
					...deps.auth,
					signal: AbortSignal.any([context.signal, shutdown.signal]),
					deadline: deadline.signal,
				},
			);
		} catch (error) {
			const stray = takeSiwcStrayRefreshToken(error);
			if (stray !== undefined) revokeUnsaved({ ...origin, token: stray });
			const code = error instanceof SiwcAuthError ? error.code : undefined;
			if (code === "UNAVAILABLE") {
				const { sent, detail } = (error as SiwcAuthError).facts;
				if (sent === true && (detail === "network" || detail === "timeout" || detail === "aborted"))
					guarded(context, refreshing(context), (tx) =>
						recordSiwcState(tx, instance, { refreshUnanswered: true }),
					);
				exchange.outcome = "UNAVAILABLE";
				throw deps.refreshFailure("temporary");
			}
			// A call the transport refuses before it sends anything, as when it can't read the clock.
			if (code === "SIGN_IN_FAILED" && (error as SiwcAuthError).facts.detail === "call") {
				exchange.outcome = "UNAVAILABLE";
				throw deps.refreshFailure("temporary");
			}
			if (code !== "INVALID_CLIENT") return refused(context, exchange);
			guarded(context, refreshing(context), (tx) => {
				const refs = refsOf(instance, context.reference);
				if (dropRefusedSiwcClient(tx, instance, clientId))
					append(tx, SIWC_CLIENT_DROPPED, HUB, refs);
				append(tx, "ai.credential.refresh_refused", HUB, refs);
			});
			exchange.outcome = "INVALID_CLIENT";
			throw unclassified();
		} finally {
			deadline.cancel();
		}
		const rotated = answer.refreshToken;
		if (context.signal.aborted) {
			if (rotated !== undefined) revokeUnsaved({ ...origin, token: rotated });
			throw deps.refreshFailure("temporary");
		}
		if (rotated !== undefined) exchange.rotated = { ...origin, token: rotated };
		exchange.outcome = "answered";
		const next = parseSiwcCredentialValue({
			kind: "siwc",
			clientId,
			idTokenHint: value.idTokenHint,
			tokens: {
				accessToken: answer.accessToken,
				refreshToken: rotated ?? tokens.refreshToken,
				scopes: answer.scopes ?? tokens.scopes,
				expiresAt: answer.expiresAt,
				earliestRefreshAt: answer.earliestRefreshAt,
				savedAt: answer.receivedAt,
			},
		});
		// Only this exchange's own complete answer shows the stored refresh token still worked.
		guarded(context, refreshing(context), (tx, row) => {
			if (row.refreshUnanswered) recordSiwcState(tx, instance, { refreshUnanswered: false });
		});
		return next;
	}

	function refusalOf(row: SiwcRegistration | undefined, reference: string): SiwcSessionCode | null {
		if (row === undefined || row.signIn === "signed-out" || row.credential !== reference)
			return "REAUTH_REQUIRED";
		if (row.signIn === "declined") return "PLAN_USAGE_DISABLED";
		if (row.signIn === "reauth-required")
			return row.clientId === null ? "INVALID_CLIENT" : "REAUTH_REQUIRED";
		return row.planUsage === "off" ? "PLAN_USAGE_DISABLED" : null;
	}

	// Why the credential can't serve now: a disconnect or a removal that runs, then the row.
	function refusalNow(reference: string, instance: string): SiwcSessionCode | null {
		if (stops.has(instance)) return "REAUTH_REQUIRED";
		try {
			return refusalOf(rowOf(instance), reference);
		} catch {
			return "UNAVAILABLE";
		}
	}

	// Whether the row still lets the credential serve; a row that can't be read doesn't show it.
	function serves(reference: string, instance: string): boolean {
		try {
			return refusalOf(rowOf(instance), reference) === null;
		} catch {
			return false;
		}
	}

	// A failure before use: by this call's exchange, then the namespace, then the revocation read.
	async function classify(
		reference: string,
		instance: string,
		exchange: Exchange,
	): Promise<SiwcSessionCode> {
		const outcome = exchange.outcome;
		if (outcome !== undefined && outcome !== "answered") return outcome;
		const binding = bindingOf(instance);
		let code: SiwcSessionCode | null = null;
		try {
			code = stops.has(instance) ? "REAUTH_REQUIRED" : refusalOf(rowOf(instance), reference);
		} catch {
			// Unread: the revocation read still shows whether the vault saved the rotated token.
		}
		if (code !== null) {
			revokeRotated(exchange);
			return code;
		}
		try {
			return await revocable(reference, binding, shutdown.signal, async (value, state) => {
				if (state === "active") {
					// A value that replaced this exchange's answer leaves its rotated token held by no one.
					if (value?.tokens?.refreshToken !== exchange.rotated?.token) revokeRotated(exchange);
					return "UNAVAILABLE";
				}
				revokeRotated(exchange);
				store.write((tx) => {
					const current = readSiwcRegistration(tx, instance);
					if (current?.credential !== reference) return;
					if (state === "kept") interrupted(tx, current, reference);
					else if (!vault.hasCredentialInTransaction(tx, reference, binding))
						restoreRule(tx, current);
					else if (current.signIn === "signed-in" || current.signIn === "reauth-required")
						tokensLost(tx, current, reference);
				});
				return "REAUTH_REQUIRED";
			});
		} catch {
			// A failed revocation read leaves the save unknown: the rotated token is revoked as an
			// unsaved one is, and recorded as a kept value is, so a copy the vault saved is never used.
			if (revokeRotated(exchange) && !closed) {
				try {
					store.write((tx) => {
						const current = readSiwcRegistration(tx, instance);
						if (current?.credential === reference) interrupted(tx, current, reference);
					});
				} catch {
					// Nothing is recorded until a later use.
				}
			}
			return "UNAVAILABLE";
		}
	}

	async function run<T>(
		value: SiwcCredentialValue,
		context: SiwcCredentialUse,
		use: (bearer: string, context: SiwcCredentialUse) => Promise<T>,
	): Promise<Ran<T>> {
		const instance = context.binding.ownerId;
		// The use may have waited behind a disconnect, whose deletion can fail and leave the value.
		const code = refusalNow(context.reference, instance);
		if (code !== null) return { kind: "refused", code };
		const { tokens } = value;
		if (tokens === null) return { kind: "refused", code: "REAUTH_REQUIRED" };
		if (siwcPlanUsage(tokens.scopes) === "off") {
			guarded(context, using(context), (tx, row) => {
				if (row.planUsage === "off") return;
				recordSiwcState(tx, instance, { planUsage: "off" });
				append(tx, "ai.credential.plan_usage_off", HUB, refsOf(instance, context.reference));
			});
			return { kind: "refused", code: "PLAN_USAGE_DISABLED" };
		}
		try {
			const answer = await use(tokens.accessToken, context);
			return { kind: "returned", value: answer, signal: context.signal };
		} catch (error) {
			return { kind: "threw", error };
		}
	}

	async function token<T>(
		reference: string,
		binding: SiwcCredentialBinding,
		signal: AbortSignal,
		use: (bearer: string, context: SiwcCredentialUse) => Promise<T>,
	): Promise<T> {
		if (signal.aborted) throw signal.reason;
		if (closed) throw refuse("UNAVAILABLE");
		const given = exact(binding, ["ownerKind", "ownerId", "kind"]);
		const instance = given?.ownerId;
		if (given?.ownerKind !== "provider" || given.kind !== "siwc" || !isUlid(instance))
			throw refuse("REAUTH_REQUIRED");
		const code = refusalNow(reference, instance);
		if (code !== null) throw refuse(code);
		const exchange: Exchange = {};
		const start = Promise.withResolvers<void>();
		starting.add(start.promise);
		void start.promise.then(() => starting.delete(start.promise));
		try {
			return await leased(reference, instance, signal, exchange, (bearer, context) => {
				start.resolve();
				return use(bearer, context);
			});
		} finally {
			// A caller that gives up ends here while the refresh runs on.
			start.resolve(exchange.over);
		}
	}

	// The times sit in the sealed value, so a read comes first. One that fails leaves it to the use,
	// which the same thing refuses.
	const aheadOf = (
		reference: string,
		binding: SiwcCredentialBinding,
		signal: AbortSignal,
	): Promise<number> =>
		vault
			.withRevocableCredential(reference, binding, { signal }, async (value) =>
				value === null ? 0 : siwcRefreshAheadMs(value),
			)
			.catch(() => 0);

	async function leased<T>(
		reference: string,
		instance: string,
		signal: AbortSignal,
		exchange: Exchange,
		use: (bearer: string, context: SiwcCredentialUse) => Promise<T>,
	): Promise<T> {
		let ran: Ran<T> | undefined;
		let used = false as boolean;
		let failure: { readonly error: unknown } | undefined;
		const binding = bindingOf(instance);
		const refreshAheadMs = await aheadOf(reference, binding, signal);
		try {
			await vault.withCredential(
				reference,
				binding,
				{
					requestClass: "read",
					refresh: (value, context) => {
						const running = refresh(value, context, exchange);
						exchange.running = running;
						exchange.over = aborted(context.signal);
						return running;
					},
					refreshAheadMs,
					signal,
				},
				async (value, context) => {
					ran = await run(value, context, (bearer, current) => {
						used = true;
						return use(bearer, current);
					});
				},
			);
		} catch (error) {
			failure = { error };
		}
		const result = ran as Ran<T> | undefined;
		if (result?.kind === "threw") throw result.error;
		if (result?.kind === "returned") {
			// The vault refuses a use whose generation has moved. Without an abort only another use's
			// early refresh moves it, and this use's token was still valid.
			if (failure !== undefined && (result.signal.aborted || !serves(reference, instance)))
				throw failure.error;
			return result.value;
		}
		if (result?.kind === "refused") throw refuse(result.code);
		if (signal.aborted) {
			// The refresh runs on and is classified once it ends, as any other failure is. Its
			// revocation read waits for the vault's save, so a saved rotated token is left alone.
			// A read that fails revokes the token, saved or not, and records the sign-in
			// reauth-required at once. With no read, for a stopping instance or a row that already
			// refuses, the token is revoked at once, saved or not: each such state needs a new
			// sign-in, but a stop that ends without running leaves a saved token revoked.
			const running = exchange.running;
			if (running !== undefined && !used)
				detach(async () => {
					await running.catch(() => undefined);
					await classify(reference, instance, exchange);
				});
			throw signal.reason;
		}
		// Use has begun, so the request may have gone out: only the vault's own refusal goes back.
		if (used && failure !== undefined) throw failure.error;
		throw refuse(await classify(reference, instance, exchange));
	}

	const tokenSink: SiwcTokenSink = Object.freeze({
		keep(tx: SqlTransaction, kept: SiwcKept): string {
			if (closed || stops.has(kept.instance) || removed.has(kept.instance))
				throw new Error("Credential keep refused");
			const value = parseSiwcCredentialValue({
				kind: "siwc",
				clientId: kept.clientId,
				idTokenHint: kept.idTokenHint,
				tokens: kept.tokens,
			});
			const binding = bindingOf(kept.instance);
			const held = kept.credential;
			if (held === null || !vault.hasCredentialInTransaction(tx, held, binding))
				return vault.createInTransaction(tx, binding, value, kept.actor);
			try {
				vault.replaceInTransaction(tx, held, binding, value, kept.actor);
				return held;
			} catch {
				// Replace refuses a deleted row: that row goes, and a new one takes its place.
				vault.purgeInTransaction(tx, held, binding, kept.actor);
				return vault.createInTransaction(tx, binding, value, kept.actor);
			}
		},
	});

	async function signInHint(instance: string, signal: AbortSignal): Promise<SiwcSignInHint | null> {
		if (closed || stops.has(instance) || removed.has(instance))
			throw new Error("Sign-in hint refused");
		const row = rowOf(instance);
		const credential = row?.credential ?? null;
		if (row === undefined || row.signIn === "signed-out" || row.clientId === null) return null;
		if (credential === null) return null;
		return revocable(credential, bindingOf(instance), signal, async (value) => {
			const current = rowOf(instance);
			const hint = value?.idTokenHint ?? null;
			if (value === null || hint === null || current?.credential !== credential) return null;
			if (current.signIn === "signed-out" || current.clientId !== value.clientId) return null;
			return Object.freeze({ clientId: value.clientId, idTokenHint: hint });
		});
	}

	// The last write of a disconnect: the value goes, and the row stops naming it.
	function clear(
		tx: SqlTransaction,
		instance: string,
		reference: string | null,
		by: SiwcActor,
	): void {
		const binding = bindingOf(instance);
		if (reference !== null && vault.hasCredentialInTransaction(tx, reference, binding))
			vault.invalidateInTransaction(tx, reference, binding, "disconnect", by);
		recordSiwcState(tx, instance, { credential: null, refreshUnanswered: false });
	}

	function reconcileRestored(tx: SqlTransaction): void {
		for (const row of listSiwcRegistrations(tx)) {
			const credential = row.credential;
			if (credential === null) continue;
			// Signed out with a credential: the outcome was written, and the deletion failed or never ran.
			if (row.signIn === "signed-out") clear(tx, row.instance, credential, HUB);
			else if (!vault.hasCredentialInTransaction(tx, credential, bindingOf(row.instance)))
				restoreRule(tx, row);
		}
	}

	async function reconcile(instance: string, signal: AbortSignal): Promise<void> {
		if (closed) throw refuse("UNAVAILABLE");
		const credential = rowOf(instance)?.credential ?? null;
		if (credential === null) return;
		const binding = bindingOf(instance);
		await revocable(credential, binding, signal, async (_value, state) => {
			if (state !== "none") return;
			store.write((tx) => {
				const current = readSiwcRegistration(tx, instance);
				if (current?.credential !== credential) return;
				if (!vault.hasCredentialInTransaction(tx, credential, binding)) restoreRule(tx, current);
				else if (current.signIn === "signed-in" || current.signIn === "reauth-required")
					tokensLost(tx, current, credential);
			});
		});
	}

	const report = (
		outcome: SiwcDisconnectReport["outcome"],
		reason: Reason | null,
		row: SiwcRegistration | undefined,
		extra: { readonly clientId?: string | null; readonly invalidClient?: boolean } = {},
	): Decided =>
		Object.freeze({
			outcome,
			reason,
			notice: outcome === "unconfirmed" ? "revoke-unconfirmed" : null,
			credential: row?.credential ?? null,
			clientId: extra.clientId ?? null,
			invalidClient: extra.invalidClient ?? false,
		});

	// The disconnect's outcome, read and decided under the lock; `restore` writes the restore rule.
	async function decide(
		instance: string,
		signal: AbortSignal,
		lock: AbortSignal,
		restore: boolean,
	): Promise<Decided> {
		const outer = rowOf(instance);
		if (outer === undefined) return report("none", null, undefined);
		const binding = bindingOf(instance);
		const read = async (
			value: SiwcCredentialValue | null,
			state: SiwcVaultState,
			reference: string | null,
			held: AbortSignal,
		): Promise<Decided> => {
			const row = rowOf(instance);
			if (row === undefined) return report("none", null, undefined);
			if (value === null) {
				if (row.signIn === "signed-out")
					return row.notice === null || row.notice === "restored"
						? report("none", null, row)
						: report("unconfirmed", "earlier-unconfirmed", row);
				if (row.signIn === "declined") return report("unconfirmed", "no-refresh-token", row);
				const present = store.write(
					(tx) => reference !== null && vault.hasCredentialInTransaction(tx, reference, binding),
				);
				if (present) return report("unconfirmed", "tokens-lost", row);
				if (restore) store.write((tx) => restoreRule(tx, row));
				return report("none", null, row);
			}
			const { tokens, clientId } = value;
			if (tokens === null) return report("unconfirmed", "no-refresh-token", row, { clientId });
			const endpoints = store.read(endpointsOf);
			if (endpoints === undefined) return report("unconfirmed", "no-endpoints", row, { clientId });
			const requests = AbortSignal.any([signal, held]);
			const core = await revocation(endpoints, tokens.refreshToken, clientId, requests);
			const kept = state === "kept" || row.signIn === "reauth-required";
			const reason: Reason | null =
				core.reason ?? (kept ? "kept-tokens" : row.refreshUnanswered ? "refresh-unanswered" : null);
			return report(reason === null ? "confirmed" : "unconfirmed", reason, row, {
				clientId,
				invalidClient: core.invalidClient,
			});
		};
		const reference = outer.credential;
		if (reference === null) return read(null, "none", null, lock);
		return revocable(reference, binding, lock, (value, state, held) =>
			read(value, state, reference, held),
		);
	}

	// Enters the gate for a disconnect or a removal, listing its flow in the same step; a running
	// removal is awaited first.
	async function enter(
		instance: string,
		kind: Flow["kind"],
	): Promise<
		| { release: () => void; track: (done: Promise<unknown>) => void }
		| { joined: Promise<unknown> }
		| "busy"
	> {
		for (;;) {
			const release = gate.enter(instance, "disconnect");
			if (release !== undefined) {
				const listed = Promise.withResolvers<unknown>();
				void listed.promise.catch(() => undefined);
				flows.set(instance, { kind, done: listed.promise });
				const leave = (): void => {
					if (flows.get(instance)?.done === listed.promise) flows.delete(instance);
					release();
				};
				return { release: leave, track: listed.resolve };
			}
			const running = flows.get(instance);
			if (gate.holder(instance) !== "disconnect" || running === undefined) return "busy";
			if (kind === "disconnect" && running.kind === "disconnect") return { joined: running.done };
			await running.done.catch(() => undefined);
		}
	}

	// The flow's limit and the caller's signal end its requests; the lock wait ends only at the
	// limit or on close. The caller's signal is read first, so a bad one starts no timer.
	function flowSignals(signal: AbortSignal) {
		const caller = AbortSignal.any([signal, shutdown.signal]);
		const limit = timer(SIWC_DISCONNECT_LIMIT_MS);
		const lock = AbortSignal.any([limit.signal, shutdown.signal]);
		return { lock, requests: AbortSignal.any([limit.signal, caller]), cancel: limit.cancel };
	}

	// The runner refuses with codes of its own, UNAVAILABLE among them, before a handler runs.
	const notRun = (code: string, line: string = SIWC_DISCONNECT_LINES.notRun): AdminOpResult =>
		Object.freeze({ ok: false, code, notices: Object.freeze([line]) });

	async function disconnectFlow(op: SiwcAdminOp, signal: AbortSignal) {
		if (closed) return notRun("DISCONNECT_FAILED");
		const given: Partial<SiwcAdminOp> = typeof op === "object" && op !== null ? op : {};
		const { kind, id: opId, ids, approval } = given;
		const instance: unknown = Array.isArray(ids) && ids.length === 1 ? ids[0] : undefined;
		if (kind !== DISCONNECT_KIND || !isUlid(opId) || !isUlid(instance))
			return notRun("NOT_FOUND", SIWC_NOT_SIWC_LINE);
		let known: unknown;
		try {
			known = deps.instances.describe(instance);
		} catch {
			known = undefined;
		}
		if (known === undefined) return notRun("NOT_FOUND", SIWC_NOT_SIWC_LINE);
		const by = siwcActor(approval);
		if (by === undefined) return notRun("ACTOR_MISMATCH");
		const entered = await enter(instance, "disconnect");
		if (entered === "busy") return notRun("SIGN_IN_BUSY", SIWC_BUSY_LINE);
		if ("joined" in entered) return entered.joined as Promise<AdminOpResult>;
		const done = (async (): Promise<AdminOpResult> => {
			let signals: ReturnType<typeof flowSignals> | undefined;
			try {
				// A flow that waited for the gate through close() runs nothing.
				if (closed) return notRun("DISCONNECT_FAILED");
				let decided: Decided;
				try {
					// An approval is for the account its review showed. No sign-in changes it from here on.
					if (
						approval !== undefined &&
						approval.subject.account !== (rowOf(instance)?.account ?? null)
					)
						return notRun("SIGN_IN_STALE", SIWC_DISCONNECT_LINES.stale);
					signals = flowSignals(signal);
					stops.add(instance);
					decided = await decide(instance, signals.requests, signals.lock, true);
					if (decided.outcome === "none") return lineOf(decided);
					store.write((tx) => {
						const refs = refsOf(instance, decided.credential, opId);
						append(tx, `ai.credential.revocation_${decided.outcome}`, by, refs);
						const client = decided.clientId;
						if (
							decided.invalidClient &&
							client !== null &&
							dropRefusedSiwcClient(tx, instance, client)
						)
							append(tx, SIWC_CLIENT_DROPPED, by, refs);
						recordSiwcState(tx, instance, { signIn: "signed-out", notice: decided.notice });
					});
				} catch {
					return notRun("DISCONNECT_FAILED");
				}
				try {
					store.write((tx) => clear(tx, instance, decided.credential, by));
				} catch {
					// The outcome stays and every use is refused; the next start or disconnect deletes.
				}
				return lineOf(decided);
			} finally {
				signals?.cancel();
				stops.delete(instance);
				entered.release();
			}
		})();
		entered.track(done);
		return done;
	}
	const lineOf = (decided: SiwcDisconnectReport): AdminOpResult =>
		Object.freeze({
			ok: true,
			ownerAction: decided.outcome === "unconfirmed",
			notices: Object.freeze([SIWC_DISCONNECT_LINES[decided.outcome]]),
		});

	const disconnect: AdminOpHandler = async (op, { signal }) => {
		const done = disconnectFlow(op, signal).catch(() => notRun("DISCONNECT_FAILED"));
		return Object.freeze({ notices: Object.freeze([]), done }) as AdminOpRun;
	};

	class RemovalRefused extends Error {
		readonly code: string;
		constructor(code: string) {
			super("Removal refused");
			this.code = code;
		}
	}

	async function revokeThenRemove(
		instance: string,
		actor: SiwcActor | null,
		signal: AbortSignal,
	): Promise<"revoke-unconfirmed" | null> {
		if (closed) throw new RemovalRefused("UNAVAILABLE");
		const by = actor ?? HUB;
		// No record can exist for an id the sign-in never takes.
		if (!isUlid(instance)) return null;
		const entered = await enter(instance, "remove");
		if (entered === "busy" || "joined" in entered) throw new RemovalRefused("SIGN_IN_BUSY");
		const done = (async (): Promise<"revoke-unconfirmed" | null> => {
			let signals: ReturnType<typeof flowSignals> | undefined;
			try {
				if (closed) throw new RemovalRefused("UNAVAILABLE");
				signals = flowSignals(signal);
				stops.add(instance);
				if (rowOf(instance) === undefined) {
					removed.add(instance);
					return null;
				}
				const decided = await decide(instance, signals.requests, signals.lock, false);
				if (decided.outcome !== "none")
					store.write((tx) => {
						const refs = refsOf(instance, decided.credential);
						append(tx, `ai.credential.revocation_${decided.outcome}`, by, refs);
						recordSiwcState(tx, instance, { signIn: "signed-out", notice: decided.notice });
					});
				store.write((tx) => {
					vault.purgeOwnerInTransaction(tx, { ownerKind: "provider", ownerId: instance }, by);
					forgetSiwcInstance(tx, instance);
				});
				removed.add(instance);
				return decided.notice;
			} catch {
				throw new RemovalRefused("UNAVAILABLE");
			} finally {
				signals?.cancel();
				stops.delete(instance);
				entered.release();
			}
		})();
		entered.track(done);
		return done;
	}

	async function settled(): Promise<void> {
		while (jobs.size > 0) await Promise.all([...jobs]);
	}

	return Object.freeze({
		tokenSink,
		token,
		signInHint,
		reconcileRestored,
		reconcile,
		revokeThenRemove,
		disconnect,
		async close(): Promise<void> {
			closed = true;
			shutdown.abort();
			await Promise.all([...flows.values()].map((flow) => flow.done.catch(() => undefined)));
			await Promise.all(starting);
			await settled();
		},
		settled,
		toJSON: () => "[REDACTED]",
	});
}

/** Runs the start pass, then registers the kind and the disconnect handler on the hooks given. */
export function composeSiwcCredentials(
	hooks: SiwcCredentialHooks,
	deps: SiwcCredentialDeps,
): SiwcCredentials {
	const credentials = createSiwcCredentials(deps);
	deps.store.write((tx) => credentials.reconcileRestored(tx));
	hooks.registerCredentialKind(
		SIWC_CREDENTIAL_KIND,
		Object.freeze({
			ownerKind: "provider",
			profiles: Object.freeze([PLAN_PROFILE]) as readonly ["responses-plan-v1"],
			parse: parseSiwcCredentialValue,
			refreshDueAt: siwcRefreshDueAt,
			token: credentials.token,
		}),
	);
	hooks.registerAdminOp(DISCONNECT_KIND, credentials.disconnect);
	return credentials;
}
