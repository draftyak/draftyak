import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isProxy } from "node:util/types";
import { EmailAddress } from "@draftyak/protocol/entities/common";
import { Ulid, UtcMs } from "@draftyak/protocol/scalars";
import type { AdminOp, SqlReader, SqlTransaction } from "../../hub/src/index.ts";
import {
	isSiwcClientId,
	isSiwcToken,
	isSiwcTokenAnswer,
	SIWC_AGENT_NAME_HINT,
	SIWC_ISSUER,
	SIWC_PLAN_SCOPE,
	SIWC_REGISTRATION_CLIENT_ID,
	SiwcAuthError,
	type SiwcTokenAnswer,
} from "./auth-host.ts";
import { checkSiwcEndpoints, type SiwcEndpoints } from "./discovery.ts";

// The siwc namespace: the per-hub host ID, the last sign-in's endpoints and one registration per
// instance. No token, code, ID token or hint is ever stored here, and nothing is logged or audited.

export const SIWC_NAMESPACE = "siwc";
export const SIWC_MIGRATIONS: string = fileURLToPath(new URL("./migrations/", import.meta.url));
export const SIWC_CLIENT_DROPPED = "ai.credential.client_dropped";

export interface SiwcNamespace {
	readonly namespace: "siwc";
	readonly migrations: string;
}
const NAMESPACE: SiwcNamespace = Object.freeze({
	namespace: SIWC_NAMESPACE,
	migrations: SIWC_MIGRATIONS,
});
/** The store entry a composition gives to every store it opens. */
export function siwcNamespace(): SiwcNamespace {
	return NAMESPACE;
}

export interface SiwcRegistration {
	readonly instance: string;
	readonly issuer: string;
	readonly hostId: string;
	readonly clientId: string | null;
	readonly subject: string;
	readonly account: string | null;
	readonly planUsage: "on" | "off";
	readonly signIn: "declined" | "signed-in" | "signed-out" | "reauth-required";
	readonly notice: "revoke-unconfirmed" | "transfer-expired" | "restored" | null;
	readonly credential: string | null;
	readonly refreshUnanswered: boolean;
}

export type SiwcActor =
	| { readonly kind: "hub" | "cli"; readonly id: null }
	| { readonly kind: "device"; readonly id: string };

/** What the hub adds to an op that a device approved. */
export interface SiwcApproval {
	/** The device that asked for the op and then approved it. */
	readonly device: string;
	readonly approvedAt: number;
	/** What its review showed. */
	readonly subject: Readonly<Record<string, unknown>>;
}
/** An op without an approval comes from the hub's own command line. */
export type SiwcAdminOp = AdminOp & { readonly approval?: SiwcApproval };

export interface SiwcHints {
	readonly idTokenHint?: string;
}

export interface SiwcIdentity {
	readonly subject: string;
	readonly email?: string;
}

export interface SiwcGrant {
	readonly instance: string;
	readonly hostId: string;
	readonly clientId: string;
	readonly identity: SiwcIdentity;
	readonly idTokenHint: string;
	readonly actor: SiwcActor;
	readonly endpoints: SiwcEndpoints;
	readonly answer: SiwcTokenAnswer;
}

export interface SiwcKeptTokens {
	readonly accessToken: string;
	readonly refreshToken: string;
	readonly scopes: readonly string[];
	readonly expiresAt: number;
	readonly earliestRefreshAt: number | null;
	readonly savedAt: number;
}

export interface SiwcKept {
	readonly instance: string;
	readonly clientId: string;
	readonly credential: string | null;
	readonly idTokenHint: string;
	readonly actor: SiwcActor;
	readonly tokens: SiwcKeptTokens | null;
}

/** Keeps a sign-in's tokens in the caller's transaction and returns the vault reference. */
export interface SiwcTokenSink {
	keep(tx: SqlTransaction, kept: SiwcKept): string;
}

export interface SiwcStateChange {
	readonly signIn?: "signed-out" | "reauth-required";
	readonly planUsage?: "off";
	readonly notice?: "revoke-unconfirmed" | "restored" | null;
	readonly credential?: string | null;
	readonly refreshUnanswered?: boolean;
}

type Members = Readonly<Record<string, unknown>>;

const HOST_ID = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SUBJECT = /^[!-~]{1,255}$/;
const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const ACCOUNT = /^[!-~]{3,254}$/;
const HINT_MAX = 4_096;
const ACCOUNT_MAX = 254;
const SIGN_IN = ["declined", "signed-in", "signed-out", "reauth-required"] as const;
const NOTICES = ["revoke-unconfirmed", "transfer-expired", "restored"] as const;
const GRANT = "instance hostId clientId identity idTokenHint actor endpoints answer".split(" ");
const SAVED =
	"instance issuer hostId clientId subject account planUsage signIn notice credential refreshUnanswered".split(
		" ",
	);
const CHANGE = ["signIn", "planUsage", "notice", "credential", "refreshUnanswered"];
const ENDPOINT_COLUMNS =
	"issuer authorization_endpoint token_endpoint revocation_endpoint jwks_uri";
const ROW_COLUMNS =
	"issuer host_id client_id subject account plan_usage sign_in notice credential_id refresh_unanswered";

// One row per key: an insert that replaces every other column on a conflict.
function upsert(table: string, key: string, columns: string): string {
	const names = columns.split(" ");
	const replaced = names.map((name) => `${name} = excluded.${name}`).join(", ");
	return `INSERT INTO main.${table}(${key}, ${names.join(", ")}) VALUES(?${", ?".repeat(names.length)}) ON CONFLICT(${key}) DO UPDATE SET ${replaced}`;
}
const selected = (columns: string): string => columns.split(" ").join(", ");

const failed = (detail: string): SiwcAuthError => new SiwcAuthError("SIGN_IN_FAILED", { detail });
const isUlid = (value: unknown): value is string => Ulid.safeParse(value).success;
const isHint = (value: unknown): value is string => isSiwcToken(value) && COMPACT_JWS.test(value);

// The table's account form, which SQLite and a decoded string read alike: 3 to 254 visible ASCII
// characters, with a first '@' after the first character.
function isAccount(value: unknown): value is string {
	return typeof value === "string" && ACCOUNT.test(value) && value.indexOf("@") > 0;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
	return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

// A plain object's own enumerable data members, each read once; a member left undefined counts as
// absent. Undefined for a Proxy, an accessor, a member outside `names` or any other value.
function members(value: unknown, names: readonly string[]): Members | undefined {
	if (typeof value !== "object" || value === null || isProxy(value)) return undefined;
	const proto: unknown = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return undefined;
	const read: Record<string, unknown> = {};
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (typeof key !== "string" || !names.includes(key)) return undefined;
		if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return undefined;
		if (descriptor.value !== undefined) read[key] = descriptor.value;
	}
	return read;
}

/** A UUIDv4 URN, lower-case: the only host-ID form the hub issues. */
export function isSiwcHostId(value: unknown): value is string {
	return typeof value === "string" && HOST_ID.test(value);
}

export function readSiwcHostId(db: SqlReader): string | undefined {
	const row = db.get<Members>("SELECT host_id FROM main.siwc_host WHERE singleton = 1");
	if (row === undefined) return undefined;
	if (!isSiwcHostId(row.host_id)) throw failed("host ID unavailable");
	return row.host_id;
}

/** Makes the host ID at first need; the schema refuses every later change. */
export function ensureSiwcHostId(tx: SqlTransaction): string {
	const stored = readSiwcHostId(tx);
	if (stored !== undefined) return stored;
	tx.run(
		"INSERT INTO main.siwc_host(singleton, host_id) VALUES(1, ?) ON CONFLICT(singleton) DO NOTHING",
		[`urn:uuid:${randomUUID()}`],
	);
	const made = readSiwcHostId(tx);
	if (made === undefined) throw failed("host ID unavailable");
	return made;
}

// A stored row in its forms, with the table's own two rules checked again.
function checkedRow(row: Members): SiwcRegistration {
	const outside = (): SiwcAuthError => failed("registration unavailable");
	const { instance_id: instance, issuer, host_id: hostId, client_id: clientId, subject } = row;
	const { account, plan_usage: planUsage, sign_in: signIn, notice } = row;
	const { credential_id: credential, refresh_unanswered: unanswered } = row;
	if (!isUlid(instance) || issuer !== SIWC_ISSUER || !isSiwcHostId(hostId)) throw outside();
	if (clientId !== null && !isSiwcClientId(clientId)) throw outside();
	if (typeof subject !== "string" || !SUBJECT.test(subject)) throw outside();
	if (account !== null && !isAccount(account)) throw outside();
	if ((planUsage !== "on" && planUsage !== "off") || !oneOf(signIn, SIGN_IN)) throw outside();
	if (notice !== null && !oneOf(notice, NOTICES)) throw outside();
	if (credential !== null && !isUlid(credential)) throw outside();
	if (unanswered !== 0 && unanswered !== 1) throw outside();
	if (planUsage === "on" && signIn !== "signed-in" && signIn !== "reauth-required") throw outside();
	if (credential === null && signIn !== "signed-out") throw outside();
	return Object.freeze({
		instance,
		issuer,
		hostId,
		clientId,
		subject,
		account,
		planUsage,
		signIn,
		notice,
		credential,
		refreshUnanswered: unanswered === 1,
	});
}

/** The instance's stored row, or undefined when it has none; a row outside its forms is refused. */
export function readSiwcRegistration(
	db: SqlReader,
	instance: string,
): SiwcRegistration | undefined {
	if (!isUlid(instance)) throw failed("registration unavailable");
	const row = db.get<Members>(
		`SELECT instance_id, ${selected(ROW_COLUMNS)} FROM main.siwc_registrations WHERE instance_id = ?`,
		[instance],
	);
	return row === undefined ? undefined : checkedRow(row);
}

export function listSiwcRegistrations(db: SqlReader): readonly SiwcRegistration[] {
	const rows = db.all<Members>(
		`SELECT instance_id, ${selected(ROW_COLUMNS)} FROM main.siwc_registrations ORDER BY instance_id`,
	);
	return Object.freeze(rows.map(checkedRow));
}

// A saved registration as the rules below read it: captured once, as every other input is, and
// held to a stored row's forms. Anything else is refused.
function savedOf(saved: unknown): SiwcRegistration | undefined {
	if (saved === undefined) return undefined;
	const read = members(saved, SAVED);
	if (read === undefined) throw failed("registration unavailable");
	const unanswered = read.refreshUnanswered;
	return checkedRow({
		instance_id: read.instance,
		issuer: read.issuer,
		host_id: read.hostId,
		client_id: read.clientId,
		subject: read.subject,
		account: read.account,
		plan_usage: read.planUsage,
		sign_in: read.signIn,
		notice: read.notice,
		credential_id: read.credential,
		refresh_unanswered: typeof unanswered === "boolean" ? Number(unanswered) : undefined,
	});
}

/** The only rule for prompt=consent: a saved client, signed in or declined, with plan usage off. */
export function siwcEnablePlan(saved: SiwcRegistration | undefined): boolean {
	const row = savedOf(saved);
	return (
		row !== undefined &&
		row.clientId !== null &&
		(row.signIn === "signed-in" || row.signIn === "declined") &&
		row.planUsage === "off"
	);
}

/**
 * Lower-cases an ASCII domain and keeps the local part; null unless the result is an address in
 * the account's form, so an address with a non-ASCII local part is kept as no account.
 */
export function normalizeSiwcAccount(email: unknown): string | null {
	if (typeof email !== "string" || email.length > ACCOUNT_MAX) return null;
	const at = email.lastIndexOf("@") + 1;
	const domain = email.slice(at).replace(/[A-Z]/g, (letter) => letter.toLowerCase());
	const account = `${email.slice(0, at)}${domain}`;
	return EmailAddress.safeParse(account).success && isAccount(account) ? account : null;
}

/** The only scope-to-plan rule. */
export function siwcPlanUsage(scopes: readonly string[] | undefined): "on" | "off" {
	return scopes?.includes(SIWC_PLAN_SCOPE) === true ? "on" : "off";
}

// The vault's actor forms: {hub | cli, null} or {device, ULID}.
function vaultActor(actor: unknown): SiwcActor | undefined {
	const { kind, id }: Members = members(actor, ["kind", "id"]) ?? {};
	if ((kind === "hub" || kind === "cli") && id === null) return Object.freeze({ kind, id });
	return kind === "device" && isUlid(id) ? Object.freeze({ kind, id }) : undefined;
}

/** Who runs an op, in the vault's and the audit's form, by the approval that came with it. */
export function siwcActor(approval: SiwcApproval | undefined): SiwcActor | undefined {
	if (approval === undefined) return Object.freeze({ kind: "cli", id: null });
	const { device, approvedAt, subject }: Members =
		members(approval, ["device", "approvedAt", "subject"]) ?? {};
	if (!isUlid(device) || !UtcMs.safeParse(approvedAt).success) return undefined;
	if (typeof subject !== "object" || subject === null) return undefined;
	return Object.freeze({ kind: "device", id: device });
}

/** The authorization query's first pairs, for a registration or for the saved client. */
export function siwcRegistrationParams(
	hostId: string,
	saved: SiwcRegistration | undefined,
	hints?: SiwcHints,
): readonly (readonly [string, string])[] {
	if (!isSiwcHostId(hostId)) throw failed("host ID unavailable");
	const row = savedOf(saved);
	if (row !== undefined && row.hostId !== hostId)
		throw failed("host ID differs from the saved one");
	const pairs: (readonly [string, string])[] = [];
	if (row === undefined || row.clientId === null) {
		pairs.push(["client_id", SIWC_REGISTRATION_CLIENT_ID]);
		pairs.push(["agent_name_hint", SIWC_AGENT_NAME_HINT], ["ext_agent_host_id", hostId]);
	} else {
		const hint = members(hints, ["idTokenHint"])?.idTokenHint;
		pairs.push(["client_id", row.clientId], ["ext_agent_host_id", hostId]);
		if (isHint(hint) && hint.length <= HINT_MAX) pairs.push(["id_token_hint", hint]);
		if (row.account !== null) pairs.push(["login_hint", row.account]);
	}
	return Object.freeze(pairs.map((pair) => Object.freeze(pair)));
}

/** The client a callback stands for: the issued one on a registration, the saved one otherwise. */
export function siwcCallbackClient(
	saved: SiwcRegistration | undefined,
	callbackClientId: string | undefined,
): string {
	const kept = savedOf(saved)?.clientId ?? null;
	if (kept === null) {
		if (!isSiwcClientId(callbackClientId)) throw failed("registration incomplete");
		return callbackClientId;
	}
	if (callbackClientId !== undefined && callbackClientId !== kept)
		throw failed("the callback named another client");
	return kept;
}

/** The single write path for a sign-in: the sink keeps the tokens, then the rows are written. */
export function keepSiwcGrant(
	tx: SqlTransaction,
	sink: SiwcTokenSink,
	grant: SiwcGrant,
): SiwcRegistration {
	const refused = (): SiwcAuthError => failed("grant refused");
	const given = members(grant, GRANT);
	const identity = members(given?.identity, ["subject", "email"]);
	const actor = vaultActor(given?.actor);
	const endpoints = checkSiwcEndpoints(given?.endpoints);
	if (given === undefined || identity === undefined) throw refused();
	const { instance, hostId, clientId, idTokenHint, answer } = given;
	const { subject, email } = identity;
	if (!isUlid(instance) || !isSiwcHostId(hostId) || !isSiwcClientId(clientId)) throw refused();
	if (typeof subject !== "string" || !SUBJECT.test(subject)) throw refused();
	if (email !== undefined && typeof email !== "string") throw refused();
	if (!isSiwcTokenAnswer(answer) || answer.grantType !== "authorization_code") throw refused();
	if (!isHint(idTokenHint) || idTokenHint !== answer.idToken) throw refused();
	if (actor === undefined || endpoints === undefined) throw refused();
	if (readSiwcHostId(tx) !== hostId) throw failed("host ID differs from the saved one");
	const saved = readSiwcRegistration(tx, instance);
	if (saved !== undefined && saved.subject !== subject)
		throw failed("another ChatGPT account signed in");
	if (saved !== undefined && saved.clientId !== null && saved.clientId !== clientId)
		throw failed("the callback named another client");
	// Without a refresh token the grant is a decline: the access token is dropped unused.
	const { accessToken, refreshToken, scopes, expiresAt, earliestRefreshAt } = answer;
	const tokens =
		refreshToken === undefined
			? null
			: Object.freeze({
					accessToken,
					refreshToken,
					scopes: scopes ?? Object.freeze([]),
					expiresAt,
					earliestRefreshAt,
					savedAt: answer.receivedAt,
				});
	const held = saved?.credential ?? null;
	const credential: unknown = sink.keep(
		tx,
		Object.freeze({ instance, clientId, credential: held, idTokenHint, actor, tokens }),
	);
	if (!isUlid(credential)) throw failed("credential unavailable");
	const { issuer, authorization, token, revocation, jwks } = endpoints;
	tx.run(upsert("siwc_endpoints", "singleton", ENDPOINT_COLUMNS), [
		1,
		issuer,
		authorization,
		token,
		revocation,
		jwks,
	]);
	tx.run(upsert("siwc_registrations", "instance_id", ROW_COLUMNS), [
		instance,
		SIWC_ISSUER,
		hostId,
		clientId,
		subject,
		normalizeSiwcAccount(email),
		tokens === null ? "off" : siwcPlanUsage(scopes),
		tokens === null ? "declined" : "signed-in",
		null,
		credential,
		0,
	]);
	const stored = readSiwcRegistration(tx, instance);
	if (stored === undefined) throw failed("registration unavailable");
	return stored;
}

/** The endpoints the last sign-in validated, checked again; undefined when none pass. */
export function readSiwcEndpoints(db: SqlReader): SiwcEndpoints | undefined {
	const row = db.get<Members>(
		`SELECT ${selected(ENDPOINT_COLUMNS)} FROM main.siwc_endpoints WHERE singleton = 1`,
	);
	if (row === undefined) return undefined;
	return checkSiwcEndpoints({
		issuer: row.issuer,
		authorization: row.authorization_endpoint,
		token: row.token_endpoint,
		revocation: row.revocation_endpoint,
		jwks: row.jwks_uri,
	});
}

/** The only drop: clears a client the issuer refused, where the row still names it. */
export function dropRefusedSiwcClient(
	tx: SqlTransaction,
	instance: string,
	clientId: string,
): boolean {
	if (typeof instance !== "string" || typeof clientId !== "string") return false;
	const { changes } = tx.run(
		"UPDATE main.siwc_registrations SET client_id = NULL, sign_in = CASE sign_in WHEN 'signed-in' THEN 'reauth-required' ELSE sign_in END WHERE instance_id = ? AND client_id = ?",
		[instance, clientId],
	);
	return changes === 1;
}

/** The state setter: one UPDATE, so the row's rules hold together. */
export function recordSiwcState(
	tx: SqlTransaction,
	instance: string,
	change: SiwcStateChange,
): SiwcRegistration {
	const refused = (): SiwcAuthError => failed("state change refused");
	const asked = members(change, CHANGE);
	if (asked === undefined || Object.keys(asked).length === 0 || !isUlid(instance)) throw refused();
	const row = readSiwcRegistration(tx, instance);
	if (row === undefined) throw refused();
	const { signIn, planUsage, notice, credential, refreshUnanswered } = asked;
	if (signIn !== undefined && signIn !== "signed-out") {
		// Only a row that is signed in, or already waiting for one, can come to need a new sign-in.
		const signedIn = row.signIn === "signed-in" || row.signIn === "reauth-required";
		if (signIn !== "reauth-required" || !signedIn) throw refused();
	}
	if (planUsage !== undefined && planUsage !== "off") throw refused();
	if (notice !== undefined && notice !== null && notice !== "revoke-unconfirmed")
		if (notice !== "restored") throw refused();
	if (credential !== undefined && credential !== null && !isUlid(credential)) throw refused();
	if (refreshUnanswered !== undefined && typeof refreshUnanswered !== "boolean") throw refused();
	const next = {
		signIn: signIn ?? row.signIn,
		planUsage: signIn === "signed-out" || planUsage === "off" ? "off" : row.planUsage,
		notice: notice === undefined ? row.notice : notice,
		credential: credential === undefined ? row.credential : credential,
		unanswered: (refreshUnanswered ?? row.refreshUnanswered) ? 1 : 0,
	};
	if (next.credential === null && next.signIn !== "signed-out") throw refused();
	const { changes } = tx.run(
		"UPDATE main.siwc_registrations SET sign_in = ?, plan_usage = ?, notice = ?, credential_id = ?, refresh_unanswered = ? WHERE instance_id = ?",
		[next.signIn, next.planUsage, next.notice, next.credential, next.unanswered, instance],
	);
	const stored = changes === 1 ? readSiwcRegistration(tx, instance) : undefined;
	if (stored === undefined) throw refused();
	return stored;
}

/** Deletes the instance's row; the host ID and the stored endpoints stay. */
export function forgetSiwcInstance(tx: SqlTransaction, instance: string): boolean {
	if (typeof instance !== "string") return false;
	const { changes } = tx.run("DELETE FROM main.siwc_registrations WHERE instance_id = ?", [
		instance,
	]);
	return changes === 1;
}
