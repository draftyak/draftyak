import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import { types } from "node:util";
import { canonicalize } from "@draftyak/protocol/jcs";
import { Ulid, UtcMs } from "@draftyak/protocol/scalars";
import { AuditChain } from "../audit/chain.ts";
import { MAX_WAIT_MS, systemClock, type TimerClock } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import { MasterKey } from "../kernel/master-key.ts";
import {
	assertStoreTransaction,
	HubStore,
	type SqlReader,
	type SqlTransaction,
} from "../store/store.ts";
import {
	type CredentialKindRegistry,
	findCredentialKind,
	findRepeatableKind,
	isBuiltinCredentialKind,
	isCredentialKindRegistry,
	isRegistrableCredentialKind,
	type RegisteredCredentialKind,
} from "./registry.ts";

export type CredentialKind = "gmail-oauth" | "slack-token" | "slack-app-token" | "provider-key";
export { BUILTIN_CREDENTIAL_KINDS } from "./registry.ts";
/** A kind a CredentialKindRegistry holds; such a kind is always owned by a provider. */
export interface RegisteredCredentialBinding {
	readonly ownerKind: "provider";
	readonly ownerId: string;
	readonly kind: string;
}
export type CredentialBinding =
	| {
			readonly ownerKind: "account";
			readonly ownerId: string;
			readonly kind: "gmail-oauth" | "slack-token" | "slack-app-token";
	  }
	| { readonly ownerKind: "provider"; readonly ownerId: string; readonly kind: "provider-key" }
	| RegisteredCredentialBinding;
export interface CredentialOwner {
	readonly ownerKind: "account" | "provider";
	readonly ownerId: string;
}
export type CredentialValue =
	| { readonly kind: "provider-key"; readonly key: string }
	| {
			readonly kind: "slack-token";
			readonly accessToken: string;
			readonly expiresAt: number | null;
	  }
	| { readonly kind: "slack-app-token"; readonly accessToken: string }
	| {
			readonly kind: "gmail-oauth";
			readonly accessToken: string;
			readonly refreshToken: string;
			readonly expiresAt: number;
	  };
/** Who made an already authorized change. Attribution only; it grants nothing. */
export type CredentialActor =
	| { readonly kind: "hub" | "cli"; readonly id: null }
	| { readonly kind: "device"; readonly id: string };
export interface CredentialDescriptor {
	readonly reference: string;
	readonly generation: number;
	readonly binding: CredentialBinding;
}
export interface CredentialUse extends CredentialDescriptor {
	readonly signal: AbortSignal;
}
export type CredentialRefresh = (
	value: CredentialValue,
	context: CredentialUse,
) => Promise<CredentialValue>;
export interface CredentialRequest {
	readonly requestClass: "read" | "send";
	readonly refresh?: CredentialRefresh;
	readonly signal?: AbortSignal;
	/** Read class only: refresh a value that expires within this many milliseconds. */
	readonly refreshAheadMs?: number;
}
export class CredentialError extends Error {
	readonly code = "CREDENTIAL_UNAVAILABLE";
	constructor() {
		super("Credential unavailable");
	}
}
export type CredentialRefreshFailure = "temporary" | "invalid_grant";
let refreshFailure: (error: unknown) => CredentialRefreshFailure | undefined = () => undefined;
let askedWait: (error: unknown) => number = () => 0;
/**
 * A refresh adapter throws this to classify its failure. "temporary" restores the previous value;
 * "invalid_grant" revokes the credential. Any other failure or the refresh time limit keeps the
 * credential unavailable until an authorized replacement, including after the store is reopened. A
 * kind whose exchange may be repeated keeps its value after everything but "invalid_grant".
 */
export class CredentialRefreshError extends Error {
	readonly #failure: CredentialRefreshFailure;
	readonly #waitMs: number;
	static {
		// A brand check reads no caller property and runs no proxy trap.
		refreshFailure = (error) =>
			typeof error === "object" && error !== null && #failure in error ? error.#failure : undefined;
		askedWait = (error) =>
			typeof error === "object" && error !== null && #waitMs in error ? error.#waitMs : 0;
	}
	/** `waitMs` is how long the provider asked to be left alone. */
	constructor(failure: CredentialRefreshFailure, waitMs = 0) {
		super("Credential refresh failed");
		if ((failure !== "temporary" && failure !== "invalid_grant") || !(waitMs >= 0))
			throw new TypeError("Unknown credential refresh failure");
		this.#failure = failure;
		this.#waitMs = waitMs;
	}
	get failure(): CredentialRefreshFailure {
		return this.#failure;
	}
}
/** A refresh exchange that has not settled by then is abandoned and its caller fails. */
export const CREDENTIAL_REFRESH_TIMEOUT_MS = 30_000;
/** Below the shortest access token lifetime, so a fresh value never asks for another refresh. */
export const MAX_REFRESH_AHEAD_MS = 1_800_000;
/** Between two exchanges of a value: doubled after each failure, or as long as the provider asked. */
const FIRST_PAUSE_MS = 5_000;
const MAX_PAUSE_MS = 300_000;
const MAX_ASKED_PAUSE_MS = 3_600_000;
const unavailable = (): CredentialError => new CredentialError();
const readStore = HubStore.prototype.read;
const writeStore = HubStore.prototype.write;
const assertStoreKey = HubStore.prototype.assertMasterKey;
const deriveKey = MasterKey.prototype.derive;
const appendAudit = AuditChain.prototype.append;
const verifyAudit = AuditChain.prototype.verify;
const promiseThen = Promise.prototype.then;
const MAX_VALUE_BYTES = 24576;
// Sealed values: version 1, a 12-byte nonce, a 16-byte tag, then the AES-256-GCM ciphertext.
const SEALED_VERSION = 1;
const SEALED_HEADER_BYTES = 29;
const MAX_SEALED_BYTES = SEALED_HEADER_BYTES + MAX_VALUE_BYTES;
const HUB_ACTOR: CredentialActor = Object.freeze({ kind: "hub", id: null });
/** Runs in the write in which an account loses the credential that its sends use. */
export type SendCredentialLost = (tx: SqlTransaction, accountId: string) => void;
const usable = (status: string): boolean => status === "active" || status === "refreshing";
interface SavedCredential {
	valid: number;
	owner_kind: string;
	owner_id: string;
	kind: string;
	generation: number;
	status: string;
	value: Uint8Array | null;
}
// The kind grammar of isRegistrableCredentialKind, which the built-in kinds also match.
const KIND =
	"typeof(kind)='text' AND length(CAST(kind AS BLOB)) BETWEEN 1 AND 32 AND length(kind)=length(CAST(kind AS BLOB)) AND kind GLOB '[a-z]*' AND kind NOT GLOB '*[^a-z0-9-]*'";
const STATUSES = "'active','refreshing','revoked','disconnected','deleted'";
const SEALED = `typeof(value)='blob' AND length(value) BETWEEN ${SEALED_HEADER_BYTES + 1} AND ${MAX_SEALED_BYTES}`;
const SELECT = `SELECT
	CASE WHEN typeof(owner_kind)='text' AND owner_kind IN ('account','provider') AND
		typeof(owner_id)='text' AND length(CAST(owner_id AS BLOB))=26 AND
		${KIND} AND
		data_class IS (CASE WHEN kind IN ('slack-token','slack-app-token') THEN 'slack.metadata' ELSE 'credentials' END) AND
		typeof(generation)='integer' AND generation BETWEEN 1 AND 9007199254740991 AND
		((status='active' AND ${SEALED}) OR
		(status='refreshing' AND (value IS NULL OR ${SEALED})) OR
		(status IN ('revoked','disconnected','deleted') AND value IS NULL))
	THEN 1 ELSE 0 END AS valid,
	CASE WHEN owner_kind IN ('account','provider') THEN owner_kind ELSE NULL END AS owner_kind,
	CASE WHEN length(CAST(owner_id AS BLOB))=26 THEN owner_id ELSE NULL END AS owner_id,
	CASE WHEN ${KIND} THEN kind ELSE NULL END AS kind,
	CASE WHEN typeof(generation)='integer' THEN generation ELSE NULL END AS generation,
	CASE WHEN status IN (${STATUSES}) THEN status ELSE NULL END AS status,
	CASE WHEN ${SEALED} THEN value ELSE NULL END AS value
	FROM main.credentials WHERE id=?`;

// Shared even when native callers construct separate facades around the same store.
interface CredentialLock {
	readonly waiters: Set<() => void>;
}
/** After a failed exchange of a repeatable kind, for the value of this generation only. */
interface Pause {
	readonly generation: number;
	readonly failures: number;
	readonly until: number;
}
interface Coordination {
	readonly locks: Map<string, CredentialLock>;
	readonly pending: Map<string, Set<AbortController>>;
	readonly using: WeakSet<AbortController>;
	/** Each settles once its exchange is over and the outcome is stored. */
	readonly exchanges: Set<Promise<void>>;
	/** The credentials of repeatable kinds with an exchange under way. */
	readonly renewing: Set<string>;
	readonly pauses: Map<string, Pause>;
}
const coordinators = new WeakMap<HubStore, Coordination>();
const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get;
function captureSignal(input: unknown): AbortSignal {
	if (
		!input ||
		typeof input !== "object" ||
		types.isProxy(input) ||
		Object.getPrototypeOf(input) !== AbortSignal.prototype ||
		["aborted", "reason", "addEventListener", "removeEventListener"].some((name) =>
			Object.hasOwn(input, name),
		)
	)
		throw unavailable();
	// The native getter requires the actual signal brand without consulting caller properties.
	if (typeof signalAborted?.call(input) !== "boolean") throw unavailable();
	return input as AbortSignal;
}
interface PreparedValue {
	readonly value: CredentialValue;
	readonly generation: number;
}
interface VaultClock {
	readonly wall: () => number;
	readonly monotonic: () => number;
	readonly after: (ms: number, signal: AbortSignal) => Promise<void>;
}
function captureClock(input: TimerClock): VaultClock {
	if (!input || typeof input !== "object" || types.isProxy(input)) throw unavailable();
	const { wallMs, monotonicMs, after } = input;
	if (
		[wallMs, monotonicMs, after].some((item) => typeof item !== "function" || types.isProxy(item))
	)
		throw unavailable();
	return Object.freeze({
		wall: () => wallMs.call(input),
		monotonic: () => monotonicMs.call(input),
		after: (ms: number, signal: AbortSignal) => after.call(input, ms, signal),
	});
}
function cancellable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const listener = addAbortListener(signal, () => reject(unavailable()));
		work.then(
			(value) => {
				listener[Symbol.dispose]();
				if (signal.aborted) reject(unavailable());
				else resolve(value);
			},
			(error: unknown) => {
				listener[Symbol.dispose]();
				reject(error);
			},
		);
	});
}
function record(input: unknown, keys: readonly string[]): Record<string, unknown> {
	if (
		!input ||
		typeof input !== "object" ||
		types.isProxy(input) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(input)) ||
		Reflect.ownKeys(input).length !== keys.length
	)
		throw unavailable();
	const result: Record<string, unknown> = Object.create(null);
	for (const key of keys) {
		const descriptor = Object.getOwnPropertyDescriptor(input, key);
		if (!descriptor || !("value" in descriptor)) throw unavailable();
		result[key] = descriptor.value;
	}
	return result;
}
// A built-in kind keeps its owner kind; any other kind needs a provider owner and `accepts`.
function checkedBinding(
	input: CredentialBinding,
	accepts: (kind: unknown) => boolean,
): CredentialBinding {
	const value = record(input, ["ownerKind", "ownerId", "kind"]);
	if (
		!Ulid.safeParse(value.ownerId).success ||
		!(isBuiltinCredentialKind(value.kind)
			? value.ownerKind === (value.kind === "provider-key" ? "provider" : "account")
			: value.ownerKind === "provider" && accepts(value.kind))
	)
		throw unavailable();
	return Object.freeze({
		ownerKind: value.ownerKind,
		ownerId: value.ownerId,
		kind: value.kind,
	}) as CredentialBinding;
}
/** Any kind of the registry grammar, registered or not, for work that reads no value. */
const openBinding = (input: CredentialBinding): CredentialBinding =>
	checkedBinding(input, isRegistrableCredentialKind);
function credentialOwner(input: CredentialOwner): CredentialOwner {
	const value = record(input, ["ownerKind", "ownerId"]);
	if (
		(value.ownerKind !== "account" && value.ownerKind !== "provider") ||
		!Ulid.safeParse(value.ownerId).success
	)
		throw unavailable();
	return Object.freeze({ ownerKind: value.ownerKind, ownerId: value.ownerId as string });
}
function auditActor(input: CredentialActor | undefined): CredentialActor {
	if (input === undefined) return HUB_ACTOR;
	const value = record(input, ["kind", "id"]);
	if ((value.kind === "hub" || value.kind === "cli") && value.id === null)
		return Object.freeze({ kind: value.kind, id: null });
	if (value.kind === "device" && Ulid.safeParse(value.id).success)
		return Object.freeze({ kind: "device", id: value.id as string });
	throw unavailable();
}
function secret(input: unknown): string {
	if (
		typeof input !== "string" ||
		input.length === 0 ||
		Buffer.byteLength(input) > 8192 ||
		/\p{Cc}/u.test(input)
	)
		throw unavailable();
	return input;
}
function credential(input: CredentialValue, expected: string): CredentialValue {
	if (!isBuiltinCredentialKind(expected)) throw unavailable();
	const keys =
		expected === "provider-key"
			? ["kind", "key"]
			: expected === "slack-app-token"
				? ["kind", "accessToken"]
				: expected === "slack-token"
					? ["kind", "accessToken", "expiresAt"]
					: ["kind", "accessToken", "refreshToken", "expiresAt"];
	const value = record(input, keys);
	if (value.kind !== expected) throw unavailable();
	if (expected === "provider-key") return Object.freeze({ kind: expected, key: secret(value.key) });
	const accessToken = secret(value.accessToken);
	if (expected === "slack-app-token") return Object.freeze({ kind: expected, accessToken });
	if (
		!(expected === "slack-token" && value.expiresAt === null) &&
		!UtcMs.safeParse(value.expiresAt).success
	)
		throw unavailable();
	if (expected === "slack-token")
		return Object.freeze({
			kind: expected,
			accessToken,
			expiresAt: value.expiresAt as number | null,
		});
	return Object.freeze({
		kind: expected,
		accessToken,
		refreshToken: secret(value.refreshToken),
		expiresAt: value.expiresAt as number,
	});
}
interface RequestOptions {
	readonly requestClass: "read" | "send";
	readonly refresh: CredentialRefresh | undefined;
	readonly signal: AbortSignal | undefined;
	readonly refreshAheadMs: number;
}
function requestOptions(input: CredentialRequest): RequestOptions {
	if (!input || typeof input !== "object" || types.isProxy(input)) throw unavailable();
	const keys = [
		"requestClass",
		...["refresh", "signal", "refreshAheadMs"].filter((key) => Object.hasOwn(input, key)),
	];
	const value = record(input, keys);
	const ahead = value.refreshAheadMs === undefined ? 0 : value.refreshAheadMs;
	if (
		(value.requestClass !== "read" && value.requestClass !== "send") ||
		(value.refresh !== undefined && typeof value.refresh !== "function") ||
		(value.refreshAheadMs !== undefined && value.requestClass !== "read") ||
		!Number.isSafeInteger(ahead) ||
		(ahead as number) < 0 ||
		(ahead as number) > MAX_REFRESH_AHEAD_MS
	)
		throw unavailable();
	return Object.freeze({
		requestClass: value.requestClass,
		refresh: value.refresh as CredentialRefresh | undefined,
		signal: value.signal === undefined ? undefined : captureSignal(value.signal),
		refreshAheadMs: ahead as number,
	});
}
const expiresWithin = (value: CredentialValue, now: number, ms: number): boolean =>
	(value.kind === "gmail-oauth" || value.kind === "slack-token") &&
	value.expiresAt !== null &&
	value.expiresAt <= now + ms;
// A registration answers synchronously. A promise answer is refused once its rejection is observed,
// so that rejection never goes unhandled.
function answered<T>(answer: T): T {
	if (types.isPromise(answer)) {
		promiseThen.call(
			answer,
			() => undefined,
			() => undefined,
		);
		throw unavailable();
	}
	return answer;
}
// Whether JSON gives a value back whole. Own keys are compared, so a member that JSON drops counts,
// be it undefined, hidden or symbol-keyed. Only -0 may come back changed: 0 is the same number.
function keptByJson(value: unknown, read: unknown): boolean {
	if (typeof value !== "object" || typeof read !== "object" || !value || !read)
		return value === read;
	const keys = Reflect.ownKeys(value),
		prototype = Object.getPrototypeOf(value);
	return (
		(prototype === null || prototype === Object.getPrototypeOf(read)) &&
		keys.length === Reflect.ownKeys(read).length &&
		keys.every(
			(key) =>
				Object.hasOwn(read, key) && keptByJson(Reflect.get(value, key), Reflect.get(read, key)),
		)
	);
}
// A fixed label and the canonical binding keep these tags apart from other uses of the subkey.
const sealingContext = (reference: string, owner: CredentialBinding, generation: number): Buffer =>
	Buffer.from(
		`draftyak/v1/credential-value\n${canonicalize({
			reference,
			ownerKind: owner.ownerKind,
			ownerId: owner.ownerId,
			kind: owner.kind,
			generation,
		})}`,
	);
function saved(db: SqlReader, reference: string, expected: CredentialBinding): SavedCredential {
	if (!Ulid.safeParse(reference).success) throw unavailable();
	const row = db.get<SavedCredential>(SELECT, [reference]);
	if (
		row?.valid !== 1 ||
		row.owner_kind !== expected.ownerKind ||
		row.owner_id !== expected.ownerId ||
		row.kind !== expected.kind
	)
		throw unavailable();
	return row;
}
const nextGeneration = (generation: number): number => {
	if (!Number.isSafeInteger(generation + 1)) throw unavailable();
	return generation + 1;
};

/**
 * Native persistence only. The account/admin owner must authorize lifecycle changes before these
 * calls. An unfinished refresh stays unavailable across store opens until authorized replacement,
 * except for a kind whose exchange may be repeated: its value stays in use until the next is saved.
 */
export class CredentialVault {
	readonly #store: HubStore;
	readonly #audit: AuditChain;
	readonly #clock: VaultClock;
	readonly #coordination: Coordination;
	readonly #controllers = new Set<AbortController>();
	readonly #watchers = new Set<AbortController>();
	readonly #jobs = new Set<Promise<void>>();
	readonly #kinds: CredentialKindRegistry | undefined;
	readonly #sendsLost: SendCredentialLost;
	#masterKey: MasterKey | undefined;
	#draining: Promise<void> | undefined;
	/**
	 * Without credentialKinds, only the built-in kinds are accepted. Whoever can refresh, revoke or
	 * remove an account's credential has to pass sendsLost, or the account's messages could still go
	 * out after a new sign-in. If it throws, the change is undone.
	 */
	constructor(
		store: HubStore,
		audit: AuditChain,
		masterKey: MasterKey,
		clock: TimerClock = systemClock,
		credentialKinds?: CredentialKindRegistry,
		sendsLost: SendCredentialLost = () => {},
	) {
		let captured: VaultClock;
		try {
			if (
				[store, audit, masterKey, clock, credentialKinds, sendsLost].some((item) =>
					types.isProxy(item),
				) ||
				typeof sendsLost !== "function"
			)
				throw unavailable();
			if (credentialKinds !== undefined && !isCredentialKindRegistry(credentialKinds))
				throw unavailable();
			assertStoreKey.call(store, masterKey);
			captured = captureClock(clock);
			readStore.call(store, (db: SqlReader) => {
				db.get("SELECT id,data_class,value FROM main.credentials LIMIT 1");
				verifyAudit.call(audit, db);
			});
			deriveKey.call(masterKey, "secrets").fill(0);
		} catch {
			throw unavailable();
		}
		this.#store = store;
		this.#audit = audit;
		this.#masterKey = masterKey;
		this.#clock = captured;
		this.#kinds = credentialKinds;
		this.#sendsLost = sendsLost;
		const shared = coordinators.get(store);
		this.#coordination = shared ?? {
			locks: new Map(),
			pending: new Map(),
			using: new WeakSet(),
			exchanges: new Set(),
			renewing: new Set(),
			pauses: new Map(),
		};
		if (!shared) coordinators.set(store, this.#coordination);
	}
	// Derived for each use and erased after it, so destroying the master key locks every facade.
	#subkey(): Buffer {
		const masterKey = this.#masterKey;
		if (!masterKey) throw unavailable();
		try {
			return deriveKey.call(masterKey, "secrets");
		} catch {
			throw unavailable();
		}
	}
	#unlocked(): void {
		this.#subkey().fill(0);
	}
	#now(): number {
		const at = this.#clock.wall();
		if (!UtcMs.safeParse(at).success || at > 0xffffffffffff) throw unavailable();
		return at;
	}
	// Looked up on each use, so a kind registered after construction is accepted from then on.
	#registered(kind: unknown): RegisteredCredentialKind | undefined {
		return this.#kinds === undefined || typeof kind !== "string"
			? undefined
			: findCredentialKind(this.#kinds, kind);
	}
	#bind(input: CredentialBinding): CredentialBinding {
		return checkedBinding(input, (kind) => this.#registered(kind) !== undefined);
	}
	#entry(bound: CredentialBinding): RegisteredCredentialKind {
		const entry = this.#registered(bound.kind);
		if (!entry) throw unavailable();
		return entry;
	}
	// A registered kind's value is opaque here: its registration's parse checks it on write and read.
	#value(input: unknown, bound: CredentialBinding): CredentialValue {
		if (isBuiltinCredentialKind(bound.kind))
			return credential(input as CredentialValue, bound.kind);
		return answered(this.#entry(bound).parse(input)) as CredentialValue;
	}
	// A registered value's refresh time plays the part of a built-in value's expiresAt.
	#dueWithin(value: CredentialValue, bound: CredentialBinding, now: number, ms: number): boolean {
		if (isBuiltinCredentialKind(bound.kind)) return expiresWithin(value, now, ms);
		const due = answered(this.#entry(bound).refreshDueAt(value));
		if (due === null) return false;
		if (!UtcMs.safeParse(due).success) throw unavailable();
		return due <= now + ms;
	}
	#seal(
		reference: string,
		owner: CredentialBinding,
		generation: number,
		value: CredentialValue,
	): Buffer {
		const key = this.#subkey();
		let plain: Buffer | undefined;
		try {
			const text = JSON.stringify(value);
			plain = Buffer.from(text, "utf8");
			if (plain.length > MAX_VALUE_BYTES) throw unavailable();
			// A read opens this text, not the value, so refuse now what a read would lose or refuse.
			const read: unknown = JSON.parse(text);
			if (!keptByJson(value, read)) throw unavailable();
			this.#value(read, owner);
			const nonce = randomBytes(12);
			const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
			cipher.setAAD(sealingContext(reference, owner, generation));
			const sealed = Buffer.concat([cipher.update(plain), cipher.final()]);
			return Buffer.concat([Buffer.from([SEALED_VERSION]), nonce, cipher.getAuthTag(), sealed]);
		} finally {
			key.fill(0);
			plain?.fill(0);
		}
	}
	#open(row: SavedCredential, reference: string, owner: CredentialBinding): CredentialValue {
		if (row.status !== "active" || !types.isUint8Array(row.value)) throw unavailable();
		return this.#unseal(row.value, reference, owner, row.generation);
	}
	#unseal(
		value: Uint8Array,
		reference: string,
		owner: CredentialBinding,
		generation: number,
	): CredentialValue {
		const sealed = Buffer.from(value);
		if (
			sealed.length <= SEALED_HEADER_BYTES ||
			sealed.length > MAX_SEALED_BYTES ||
			sealed[0] !== SEALED_VERSION
		)
			throw unavailable();
		const key = this.#subkey();
		let first: Buffer | undefined;
		let last: Buffer | undefined;
		let plain: Buffer | undefined;
		try {
			const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(1, 13), {
				authTagLength: 16,
			});
			decipher.setAAD(sealingContext(reference, owner, generation));
			decipher.setAuthTag(sealed.subarray(13, SEALED_HEADER_BYTES));
			first = decipher.update(sealed.subarray(SEALED_HEADER_BYTES));
			last = decipher.final();
			plain = Buffer.concat([first, last]);
			return this.#value(JSON.parse(plain.toString("utf8")), owner);
		} finally {
			key.fill(0);
			first?.fill(0);
			last?.fill(0);
			plain?.fill(0);
		}
	}
	#auditChange(
		tx: SqlTransaction,
		reference: string,
		owner: CredentialOwner,
		action: string,
		actor: CredentialActor,
	): void {
		const at = this.#now();
		appendAudit.call(this.#audit, tx, {
			id: newId(at),
			at,
			action,
			actor,
			refs: { credential: reference, [owner.ownerKind]: owner.ownerId },
		});
	}
	#abort(reference: string): void {
		for (const controller of this.#coordination.pending.get(reference) ?? []) controller.abort();
	}
	#abortUses(reference: string): void {
		for (const controller of this.#coordination.pending.get(reference) ?? [])
			if (this.#coordination.using.has(controller)) controller.abort();
	}
	#abortWaiters(reference: string): void {
		for (const controller of this.#coordination.pending.get(reference) ?? [])
			if (!this.#coordination.using.has(controller)) controller.abort();
	}
	#track(reference: string): AbortController {
		if (!this.#masterKey) throw unavailable();
		const controller = new AbortController();
		this.#controllers.add(controller);
		let pending = this.#coordination.pending.get(reference);
		if (!pending) {
			pending = new Set();
			this.#coordination.pending.set(reference, pending);
		}
		pending.add(controller);
		return controller;
	}
	#untrack(reference: string, controller: AbortController): void {
		this.#controllers.delete(controller);
		const pending = this.#coordination.pending.get(reference);
		pending?.delete(controller);
		if (pending?.size === 0) this.#coordination.pending.delete(reference);
	}
	// Reserve completion before invoking a producer, including one that throws or re-enters.
	// Only the completion is retained; settled credential values and callback errors are not.
	#own<T>(produce: () => T | PromiseLike<T>): Promise<T> {
		let complete: () => void = () => undefined;
		const completion = new Promise<void>((resolve) => {
			complete = resolve;
		});
		this.#jobs.add(completion);
		const operation = new Promise<T>((resolve) => resolve(produce()));
		const settled = (): void => {
			this.#jobs.delete(completion);
			complete();
		};
		void operation.then(settled, settled);
		return operation;
	}
	#stopOwned(): boolean {
		let stopped = true;
		for (const controller of [...this.#controllers, ...this.#watchers]) {
			try {
				controller.abort();
			} catch {
				if (!controller.signal.aborted) stopped = false;
			}
		}
		return stopped;
	}
	// Puts the value a refresh kept back in use under the next generation. Callers still waiting on
	// that refresh fail with it; uses already running on that value go on.
	#restoreKept(
		tx: SqlTransaction,
		reference: string,
		bound: CredentialBinding,
		row: SavedCredential,
	): void {
		if (row.status !== "refreshing" || !types.isUint8Array(row.value)) throw unavailable();
		const generation = nextGeneration(row.generation),
			sealed = this.#seal(
				reference,
				bound,
				generation,
				this.#unseal(row.value, reference, bound, row.generation),
			);
		if (
			tx.run(
				"UPDATE main.credentials SET generation=?,status='active',value=? WHERE id=? AND generation=? AND status='refreshing'",
				[generation, sealed, reference, row.generation],
			).changes !== 1
		)
			throw unavailable();
		this.#abortWaiters(reference);
		this.#auditChange(tx, reference, bound, "credential.restored", HUB_ACTOR);
	}
	#refreshFailed(
		reference: string,
		bound: CredentialBinding,
		generation: number,
		failure: CredentialRefreshFailure,
	): void {
		try {
			writeStore.call(this.#store, (tx: SqlTransaction) => {
				const row = saved(tx, reference, bound);
				if (row.status !== "refreshing" || row.generation !== generation) throw unavailable();
				if (failure === "temporary") {
					this.#restoreKept(tx, reference, bound, row);
					return;
				}
				if (
					tx.run(
						"UPDATE main.credentials SET generation=?,status='revoked',value=NULL WHERE id=? AND generation=? AND status='refreshing'",
						[nextGeneration(generation), reference, generation],
					).changes !== 1
				)
					throw unavailable();
				this.#abort(reference);
				this.#auditChange(tx, reference, bound, "credential.revoked", HUB_ACTOR);
				this.#lost(tx, bound);
			});
		} catch {
			// A failed recovery commit stays unavailable, including after a later store open.
		}
	}
	/** An app token only keeps a connection open, and no account sends with a provider's key. */
	#lost(tx: SqlTransaction, { ownerId, kind }: CredentialBinding): void {
		if (kind === "gmail-oauth" || kind === "slack-token") this.#sendsLost(tx, ownerId);
	}
	createInTransaction(
		tx: SqlTransaction,
		owner: CredentialBinding,
		value: CredentialValue,
		actor?: CredentialActor,
	): string {
		try {
			this.#unlocked();
			assertStoreTransaction(this.#store, tx);
			const bound = this.#bind(owner),
				checked = this.#value(value, bound),
				by = auditActor(actor),
				reference = newId();
			tx.run(
				"INSERT INTO main.credentials(id,owner_kind,owner_id,kind,generation,status,value) VALUES(?,?,?,?,1,'active',?)",
				[
					reference,
					bound.ownerKind,
					bound.ownerId,
					bound.kind,
					this.#seal(reference, bound, 1, checked),
				],
			);
			this.#auditChange(tx, reference, bound, "credential.created", by);
			return reference;
		} catch {
			throw unavailable();
		}
	}
	replaceInTransaction(
		tx: SqlTransaction,
		reference: string,
		owner: CredentialBinding,
		value: CredentialValue,
		actor?: CredentialActor,
	): void {
		try {
			this.#unlocked();
			assertStoreTransaction(this.#store, tx);
			const bound = this.#bind(owner),
				checked = this.#value(value, bound),
				by = auditActor(actor),
				row = saved(tx, reference, bound);
			if (row.status === "deleted") throw unavailable();
			const generation = nextGeneration(row.generation),
				sealed = this.#seal(reference, bound, generation, checked);
			this.#abort(reference);
			if (
				tx.run(
					"UPDATE main.credentials SET generation=?,status='active',value=? WHERE id=? AND generation=?",
					[generation, sealed, reference, row.generation],
				).changes !== 1
			)
				throw unavailable();
			this.#auditChange(tx, reference, bound, "credential.replaced", by);
		} catch {
			throw unavailable();
		}
	}
	/** Ends every use of the credential and drops its value; its kind needs no registration. */
	invalidateInTransaction(
		tx: SqlTransaction,
		reference: string,
		owner: CredentialBinding,
		reason: "revoke" | "disconnect" | "delete",
		actor?: CredentialActor,
	): void {
		try {
			this.#unlocked();
			assertStoreTransaction(this.#store, tx);
			const status =
				reason === "revoke"
					? "revoked"
					: reason === "disconnect"
						? "disconnected"
						: reason === "delete"
							? "deleted"
							: undefined;
			if (!status) throw unavailable();
			const bound = openBinding(owner);
			if (this.#invalidate(tx, reference, bound, status, auditActor(actor))) this.#lost(tx, bound);
		} catch {
			throw unavailable();
		}
	}
	/** Returns whether the credential could still be used. */
	#invalidate(
		tx: SqlTransaction,
		reference: string,
		bound: CredentialBinding,
		status: "revoked" | "disconnected" | "deleted",
		by: CredentialActor,
	): boolean {
		const row = saved(tx, reference, bound);
		if (row.status === "deleted") throw unavailable();
		const generation = nextGeneration(row.generation);
		this.#abort(reference);
		if (
			tx.run(
				"UPDATE main.credentials SET generation=?,status=?,value=NULL WHERE id=? AND generation=?",
				[generation, status, reference, row.generation],
			).changes !== 1
		)
			throw unavailable();
		this.#auditChange(tx, reference, bound, `credential.${status}`, by);
		return usable(row.status);
	}
	/**
	 * Offline restore only: revokes every credential still in use and returns how many. A kind needs no
	 * registration, since no value is read.
	 */
	revokeForRestoreInTransaction(tx: SqlTransaction): number {
		try {
			this.#unlocked();
			assertStoreTransaction(this.#store, tx);
			const rows = tx.all<{ id: string } & CredentialBinding>(
				"SELECT id,owner_kind AS ownerKind,owner_id AS ownerId,kind FROM main.credentials WHERE status IN ('active','refreshing') ORDER BY id",
			);
			for (const { id, ownerKind, ownerId, kind } of rows)
				this.#invalidate(
					tx,
					id,
					openBinding({ ownerKind, ownerId, kind } as CredentialBinding),
					"revoked",
					HUB_ACTOR,
				);
			return rows.length;
		} catch {
			throw unavailable();
		}
	}
	/** Removes the row in any state, registered or not; pending uses and refreshes of it fail. */
	purgeInTransaction(
		tx: SqlTransaction,
		reference: string,
		owner: CredentialBinding,
		actor?: CredentialActor,
	): void {
		try {
			this.#unlocked();
			assertStoreTransaction(this.#store, tx);
			const bound = openBinding(owner),
				by = auditActor(actor),
				row = saved(tx, reference, bound);
			this.#abort(reference);
			if (
				tx.run("DELETE FROM main.credentials WHERE id=? AND generation=?", [
					reference,
					row.generation,
				]).changes !== 1
			)
				throw unavailable();
			this.#auditChange(tx, reference, bound, "credential.purged", by);
			if (usable(row.status)) this.#lost(tx, bound);
		} catch {
			throw unavailable();
		}
	}
	/** Removes every credential row of one owner, in any state, and returns how many it removed. */
	purgeOwnerInTransaction(
		tx: SqlTransaction,
		owner: CredentialOwner,
		actor?: CredentialActor,
	): number {
		try {
			this.#unlocked();
			assertStoreTransaction(this.#store, tx);
			const bound = credentialOwner(owner),
				by = auditActor(actor);
			const rows = tx.all<{ id: unknown; sends: number }>(
				"SELECT CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))=26 THEN id ELSE NULL END AS id,kind IN ('gmail-oauth','slack-token') AND status IN ('active','refreshing') AS sends FROM main.credentials WHERE owner_kind=? AND owner_id=? ORDER BY id",
				[bound.ownerKind, bound.ownerId],
			);
			let lost = false;
			for (const { id, sends } of rows) {
				if (typeof id !== "string" || !Ulid.safeParse(id).success) throw unavailable();
				lost ||= sends === 1;
				this.#abort(id);
				if (tx.run("DELETE FROM main.credentials WHERE id=?", [id]).changes !== 1)
					throw unavailable();
				this.#auditChange(tx, id, bound, "credential.purged", by);
			}
			if (lost) this.#sendsLost(tx, bound.ownerId);
			return rows.length;
		} catch {
			throw unavailable();
		}
	}
	describe(reference: string, owner: CredentialBinding): CredentialDescriptor {
		try {
			this.#unlocked();
			const bound = this.#bind(owner);
			const row = readStore.call(this.#store, (db: SqlReader) =>
				saved(db, reference, bound),
			) as SavedCredential;
			if (row.status !== "active") throw unavailable();
			return Object.freeze({ reference, generation: row.generation, binding: bound });
		} catch {
			throw unavailable();
		}
	}
	/** Native transaction composition; storage currentness does not grant account authority. */
	describeInTransaction(
		tx: SqlTransaction,
		reference: string,
		owner: CredentialBinding,
	): CredentialDescriptor {
		try {
			this.#unlocked();
			assertStoreTransaction(this.#store, tx);
			const bound = this.#bind(owner),
				row = saved(tx, reference, bound);
			if (row.status !== "active") throw unavailable();
			return Object.freeze({ reference, generation: row.generation, binding: bound });
		} catch {
			throw unavailable();
		}
	}
	/** Current bound metadata only; it grants no account or credential-use authority. */
	describeBindingInTransaction(tx: SqlTransaction, owner: CredentialBinding): CredentialDescriptor {
		try {
			this.#unlocked();
			assertStoreTransaction(this.#store, tx);
			const bound = this.#bind(owner);
			const rows = tx.all<{ id: unknown }>(
				"SELECT CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))=26 THEN id ELSE NULL END AS id FROM main.credentials WHERE owner_kind=? AND owner_id=? AND kind=? AND status='active' ORDER BY id LIMIT 2",
				[bound.ownerKind, bound.ownerId, bound.kind],
			);
			if (rows.length !== 1) throw unavailable();
			const reference = rows[0]?.id;
			if (typeof reference !== "string") throw unavailable();
			const row = saved(tx, reference, bound);
			if (row.status !== "active") throw unavailable();
			return Object.freeze({ reference, generation: row.generation, binding: bound });
		} catch {
			throw unavailable();
		}
	}
	/**
	 * Whether a row with exactly this reference and binding exists, in any status. Its kind needs no
	 * registration; no value is read and nothing is written.
	 */
	hasCredentialInTransaction(
		tx: SqlTransaction,
		reference: string,
		owner: CredentialBinding,
	): boolean {
		try {
			this.#unlocked();
			assertStoreTransaction(this.#store, tx);
			const bound = openBinding(owner);
			if (!Ulid.safeParse(reference).success) throw unavailable();
			return (
				tx.get<{ found: unknown }>(
					"SELECT 1 AS found FROM main.credentials WHERE id=? AND owner_kind=? AND owner_id=? AND kind=?",
					[reference, bound.ownerKind, bound.ownerId, bound.kind],
				)?.found === 1
			);
		} catch {
			throw unavailable();
		}
	}
	/** Throws unless the row is still in the exchange of this context and its signal is live. */
	assertRefreshCurrentInTransaction(tx: SqlTransaction, context: CredentialUse): void {
		try {
			this.#unlocked();
			assertStoreTransaction(this.#store, tx);
			const value = record(context, ["reference", "generation", "binding", "signal"]),
				bound = this.#bind(value.binding as CredentialBinding),
				signal = captureSignal(value.signal);
			if (!Number.isSafeInteger(value.generation)) throw unavailable();
			const row = saved(tx, value.reference as string, bound);
			if (
				row.status !==
					(this.#coordination.renewing.has(value.reference as string) ? "active" : "refreshing") ||
				row.generation !== value.generation ||
				signalAborted?.call(signal) !== false
			)
				throw unavailable();
		} catch {
			throw unavailable();
		}
	}
	/**
	 * Whether a send has to wait for this credential, as a send never refreshes one: "running" during a
	 * refresh, "due" if the value ends within `aheadMs`. A refresh that was cut off is "none", because
	 * waiting doesn't end it.
	 */
	refreshStateInTransaction(
		tx: SqlTransaction,
		owner: CredentialBinding,
		aheadMs: number,
	): "none" | "due" | "running" {
		try {
			this.#unlocked();
			assertStoreTransaction(this.#store, tx);
			const bound = this.#bind(owner),
				rows = tx.all<{ id: string }>(
					"SELECT CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))=26 THEN id ELSE NULL END AS id FROM main.credentials WHERE owner_kind=? AND owner_id=? AND kind=? AND status IN ('active','refreshing') ORDER BY id",
					[bound.ownerKind, bound.ownerId, bound.kind],
				);
			let due = false;
			for (const { id } of rows) {
				const row = saved(tx, id, bound);
				if (this.#coordination.renewing.has(id)) return "running";
				if (row.status === "active")
					due ||= this.#dueWithin(this.#open(row, id, bound), bound, this.#now(), aheadMs);
				// The exchange holds this lock until it is over.
				else if (this.#coordination.locks.has(id)) return "running";
			}
			return due ? "due" : "none";
		} catch {
			throw unavailable();
		}
	}
	async #serialized<T>(reference: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
		signal.throwIfAborted();
		let lock = this.#coordination.locks.get(reference);
		if (!lock) {
			lock = { waiters: new Set() };
			this.#coordination.locks.set(reference, lock);
		} else {
			const waitingOn = lock;
			await new Promise<void>((resolve, reject) => {
				const grant = () => {
					listener[Symbol.dispose]();
					resolve();
				};
				const listener = addAbortListener(signal, () => {
					waitingOn.waiters.delete(grant);
					reject(unavailable());
				});
				waitingOn.waiters.add(grant);
			});
		}
		try {
			signal.throwIfAborted();
			return await work();
		} finally {
			const next = lock.waiters.values().next().value;
			if (next) {
				lock.waiters.delete(next);
				next();
			} else this.#coordination.locks.delete(reference);
		}
	}
	// The exchange settles, is ended by a revoke, replacement or purge, or times out. A timed-out
	// exchange is aborted and no longer holds the credential's mutex; its late result is never
	// installed.
	async #exchange(
		refresh: CredentialRefresh,
		value: CredentialValue,
		context: CredentialUse,
		controller: AbortController,
	): Promise<CredentialValue> {
		const stop = new AbortController();
		this.#watchers.add(stop);
		void this.#own(async () => {
			try {
				try {
					const wall = this.#clock.wall(),
						monotonic = this.#clock.monotonic();
					for (;;) {
						const remaining = Math.min(
							wall + CREDENTIAL_REFRESH_TIMEOUT_MS - this.#clock.wall(),
							monotonic + CREDENTIAL_REFRESH_TIMEOUT_MS - this.#clock.monotonic(),
						);
						if (!Number.isFinite(remaining) || remaining <= 0) break;
						await this.#clock.after(Math.min(MAX_WAIT_MS, Math.ceil(remaining)), stop.signal);
					}
				} catch {
					// A failed clock ends the exchange as well.
				}
				if (!stop.signal.aborted) controller.abort();
			} finally {
				this.#watchers.delete(stop);
			}
		});
		try {
			controller.signal.throwIfAborted();
			return await cancellable(
				this.#own(() => refresh(value, context)),
				controller.signal,
			);
		} finally {
			stop.abort();
		}
	}
	/**
	 * Renews the value of a kind whose exchange may be repeated. It stays in use until the new one is
	 * saved in its place, so nothing that cuts the exchange off costs the credential, a stop of the
	 * hub included. After a failure the next exchange waits, and the value is used while it lasts.
	 */
	async #renew(
		reference: string,
		bound: CredentialBinding,
		current: PreparedValue,
		refresh: CredentialRefresh,
		controller: AbortController,
	): Promise<PreparedValue> {
		const next = nextGeneration(current.generation),
			expired = (): boolean => this.#dueWithin(current.value, bound, this.#now(), 0);
		if (!this.#paused(reference, current.generation)) {
			if (expired()) this.#abortUses(reference);
			// Their abort listeners can abort the caller's signal too.
			if (controller.signal.aborted) throw unavailable();
			const exchange = this.#track(reference),
				{ exchanges, renewing } = this.#coordination,
				{ promise: ended, resolve: end } = Promise.withResolvers<void>();
			exchanges.add(ended);
			renewing.add(reference);
			try {
				const context = Object.freeze({
					reference,
					binding: bound,
					generation: current.generation,
					signal: exchange.signal,
				});
				const returned = await this.#own(() =>
					this.#exchange(refresh, current.value, context, exchange),
				);
				return this.#saveRenewed(context, next, returned);
			} catch (error) {
				// Destroying this facade ends the exchange too, and says nothing about the provider.
				if (this.#masterKey) this.#postpone(reference, current.generation, askedWait(error));
				if (refreshFailure(error) === "invalid_grant" && !exchange.signal.aborted) {
					this.#revokeRefused(reference, bound, current.generation);
					throw unavailable();
				}
			} finally {
				renewing.delete(reference);
				exchanges.delete(ended);
				end();
				this.#untrack(reference, exchange);
				exchange.abort();
			}
		}
		if (expired()) throw unavailable();
		return current;
	}
	#saveRenewed(
		{ reference, binding, generation, signal }: CredentialUse,
		next: number,
		returned: unknown,
	): PreparedValue {
		const value = this.#value(returned, binding),
			sealed = this.#seal(reference, binding, next, value);
		if (this.#dueWithin(value, binding, this.#now(), 0)) throw unavailable();
		writeStore.call(this.#store, (tx: SqlTransaction) => {
			const row = saved(tx, reference, binding);
			if (row.status !== "active" || row.generation !== generation || signal.aborted)
				throw unavailable();
			if (
				tx.run(
					"UPDATE main.credentials SET generation=?,value=? WHERE id=? AND generation=? AND status='active'",
					[next, sealed, reference, generation],
				).changes !== 1
			)
				throw unavailable();
			this.#auditChange(tx, reference, binding, "credential.refreshed", HUB_ACTOR);
		});
		this.#coordination.pauses.delete(reference);
		return { value, generation: next };
	}
	#revokeRefused(reference: string, bound: CredentialBinding, generation: number): void {
		try {
			writeStore.call(this.#store, (tx: SqlTransaction) => {
				if (saved(tx, reference, bound).generation !== generation) throw unavailable();
				if (this.#invalidate(tx, reference, bound, "revoked", HUB_ACTOR)) this.#lost(tx, bound);
			});
		} catch {
			// The value is still stored. The next exchange is refused as well and tries this again.
		}
	}
	#paused(reference: string, generation: number): boolean {
		const pause = this.#coordination.pauses.get(reference);
		return pause?.generation === generation && this.#clock.monotonic() < pause.until;
	}
	#postpone(reference: string, generation: number, askedMs: number): void {
		const last = this.#coordination.pauses.get(reference),
			failures = last?.generation === generation ? last.failures + 1 : 1,
			own = Math.min(FIRST_PAUSE_MS * 2 ** (failures - 1), MAX_PAUSE_MS),
			until = this.#clock.monotonic() + Math.max(own, Math.min(askedMs, MAX_ASKED_PAUSE_MS));
		this.#coordination.pauses.set(reference, { generation, failures, until });
	}
	async #prepare(
		reference: string,
		bound: CredentialBinding,
		request: RequestOptions,
		controller: AbortController,
	): Promise<PreparedValue> {
		controller.signal.throwIfAborted();
		let row = readStore.call(this.#store, (db: SqlReader) =>
			saved(db, reference, bound),
		) as SavedCredential;
		const value = this.#open(row, reference, bound);
		const refresh = request.requestClass === "read" ? request.refresh : undefined;
		const now = this.#now();
		const repeatable = refresh && findRepeatableKind(bound.kind);
		// The clock was wrong when this value was stored: no token of the kind ends that late.
		const misdated = repeatable && !this.#dueWithin(value, bound, now, repeatable.maxTokenLifeMs);
		if (!misdated && !this.#dueWithin(value, bound, now, refresh ? request.refreshAheadMs : 0))
			return { value, generation: row.generation };
		if (typeof refresh !== "function" || controller.signal.aborted) throw unavailable();
		if (repeatable)
			return this.#renew(
				reference,
				bound,
				{ value, generation: row.generation },
				refresh,
				controller,
			);
		const generation = nextGeneration(row.generation),
			kept = this.#seal(reference, bound, generation, value),
			expired = this.#dueWithin(value, bound, now, 0);
		// Registered code can run in the seal and the due check above, and abort the caller's signal.
		// Such a caller must not end other uses in the write below.
		if (controller.signal.aborted) throw unavailable();
		// The stale value moves to the next generation and stays sealed but unusable while the
		// exchange runs. Only a committed adapter-classified temporary failure restores it.
		// An interrupted or unknown result requires authorized replacement, even after reopening.
		// Uses already running on a value that has not expired go on; their own
		// generation check still applies.
		writeStore.call(this.#store, (tx: SqlTransaction) => {
			row = saved(tx, reference, bound);
			if (row.status !== "active" || row.generation + 1 !== generation) throw unavailable();
			if (
				tx.run(
					"UPDATE main.credentials SET generation=?,status='refreshing',value=? WHERE id=? AND generation=? AND status='active'",
					[generation, kept, reference, row.generation],
				).changes !== 1
			)
				throw unavailable();
			if (expired) this.#abortUses(reference);
			// Their abort listeners can abort the caller's signal too; the throw rolls the start back.
			if (controller.signal.aborted) throw unavailable();
			this.#auditChange(tx, reference, bound, "credential.refresh_started", HUB_ACTOR);
		});
		// The exchange has its own signal: a caller that stops waiting leaves the adapter to answer or
		// classify its failure, while the time limit, a revoke, a replacement or a purge ends it.
		// Nothing is awaited between the caller's last signal check above and the refresh call.
		const exchange = this.#track(reference),
			{ exchanges } = this.#coordination,
			{ promise: ended, resolve: end } = Promise.withResolvers<void>();
		exchanges.add(ended);
		try {
			let returned: CredentialValue;
			try {
				returned = await this.#own(() =>
					this.#exchange(
						refresh,
						value,
						Object.freeze({ reference, binding: bound, generation, signal: exchange.signal }),
						exchange,
					),
				);
			} catch (error) {
				const failure = refreshFailure(error);
				if (failure && !exchange.signal.aborted)
					this.#refreshFailed(reference, bound, generation, failure);
				throw unavailable();
			}
			const rotated = this.#value(returned, bound);
			if (exchange.signal.aborted || this.#dueWithin(rotated, bound, this.#now(), 0))
				throw unavailable();
			const sealed = this.#seal(reference, bound, generation, rotated);
			const assertRefreshing = (tx: SqlTransaction): void => {
				const current = saved(tx, reference, bound);
				if (
					current.status !== "refreshing" ||
					current.generation !== generation ||
					exchange.signal.aborted
				)
					throw unavailable();
			};
			// A valid answer drops the kept value first, so a save that fails stays closed across a
			// restart too.
			writeStore.call(this.#store, (tx: SqlTransaction) => {
				assertRefreshing(tx);
				if (
					tx.run(
						"UPDATE main.credentials SET value=NULL WHERE id=? AND generation=? AND status='refreshing'",
						[reference, generation],
					).changes !== 1
				)
					throw unavailable();
			});
			writeStore.call(this.#store, (tx: SqlTransaction) => {
				assertRefreshing(tx);
				if (
					tx.run(
						"UPDATE main.credentials SET status='active',value=? WHERE id=? AND generation=? AND status='refreshing'",
						[sealed, reference, generation],
					).changes !== 1
				)
					throw unavailable();
				this.#auditChange(tx, reference, bound, "credential.refreshed", HUB_ACTOR);
			});
			return { value: rotated, generation };
		} finally {
			exchanges.delete(ended);
			end();
			this.#untrack(reference, exchange);
			// A failed refresh can leave its row refreshing, so its signal is what says that it ended.
			exchange.abort();
		}
	}
	/** Trusted hub callback only; propagate its signal to network I/O and return brokered results. */
	withCredential<T>(
		reference: string,
		owner: CredentialBinding,
		request: CredentialRequest,
		use: (value: CredentialValue, context: CredentialUse) => T | Promise<T>,
	): Promise<T> {
		try {
			if (!this.#masterKey) throw unavailable();
			return this.#own(() => this.#withCredential(reference, owner, request, use));
		} catch {
			return Promise.reject(unavailable());
		}
	}
	async #withCredential<T>(
		reference: string,
		owner: CredentialBinding,
		request: CredentialRequest,
		use: (value: CredentialValue, context: CredentialUse) => T | Promise<T>,
	): Promise<T> {
		let controller: AbortController | undefined;
		let external: Disposable | undefined;
		try {
			this.#unlocked();
			const bound = this.#bind(owner);
			const options = requestOptions(request);
			if (!Ulid.safeParse(reference).success || typeof use !== "function") throw unavailable();
			controller = this.#track(reference);
			const currentController = controller;
			if (options.signal) {
				if (signalAborted?.call(options.signal)) controller.abort();
				external = addAbortListener(options.signal, () => currentController.abort());
			}
			const prepared = await cancellable(
				this.#own(() =>
					this.#serialized(reference, currentController.signal, () =>
						this.#own(() => this.#prepare(reference, bound, options, currentController)),
					),
				),
				controller.signal,
			);
			const context = Object.freeze({
				reference,
				binding: bound,
				generation: prepared.generation,
				signal: controller.signal,
			});
			this.#coordination.using.add(controller);
			const assertCurrent = () => {
				if (
					context.signal.aborted ||
					this.describe(reference, bound).generation !== context.generation
				)
					throw unavailable();
			};
			assertCurrent();
			const result = await cancellable(
				this.#own(() => use(prepared.value, context)),
				controller.signal,
			);
			assertCurrent();
			return result;
		} catch {
			throw unavailable();
		} finally {
			external?.[Symbol.dispose]();
			if (controller) this.#untrack(reference, controller);
		}
	}
	/**
	 * Reads what is stored, under the credential's lock and without refreshing: the current value
	 * ("active"), the value an unfinished refresh kept ("kept"), or null ("none"). The signal in the
	 * options ends only the wait for the lock; the lock is held until the callback settles. The
	 * callback's own signal aborts when this vault is destroyed or drained. The vault sets the
	 * callback no time limit, so it must limit its network calls itself.
	 */
	withRevocableCredential<T>(
		reference: string,
		owner: CredentialBinding,
		options: { readonly signal: AbortSignal },
		use: (
			value: unknown | null,
			state: "active" | "kept" | "none",
			signal: AbortSignal,
		) => Promise<T>,
	): Promise<T> {
		try {
			if (!this.#masterKey) throw unavailable();
			return this.#own(() => this.#withRevocableCredential(reference, owner, options, use));
		} catch {
			return Promise.reject(unavailable());
		}
	}
	async #withRevocableCredential<T>(
		reference: string,
		owner: CredentialBinding,
		options: { readonly signal: AbortSignal },
		use: (
			value: unknown | null,
			state: "active" | "kept" | "none",
			signal: AbortSignal,
		) => Promise<T>,
	): Promise<T> {
		// Never a pending use: a revoke, replacement, purge or restore leaves this read alone, while
		// destroy and drain end its wait and abort its callback's signal.
		const controller = new AbortController();
		let link: Disposable | undefined;
		try {
			this.#unlocked();
			const bound = this.#bind(owner),
				signal = captureSignal(record(options, ["signal"]).signal);
			if (
				!Ulid.safeParse(reference).success ||
				typeof use !== "function" ||
				signalAborted?.call(signal) !== false
			)
				throw unavailable();
			this.#controllers.add(controller);
			link = addAbortListener(signal, () => controller.abort());
			return await this.#serialized(reference, controller.signal, async () => {
				link?.[Symbol.dispose]();
				link = undefined;
				this.#unlocked();
				const row = readStore.call(this.#store, (db: SqlReader) =>
					saved(db, reference, bound),
				) as SavedCredential;
				let value: unknown = null,
					state: "active" | "kept" | "none" = "none";
				if (row.status === "active") {
					value = this.#open(row, reference, bound);
					state = "active";
				} else if (row.status === "refreshing" && types.isUint8Array(row.value)) {
					value = this.#unseal(row.value, reference, bound, row.generation);
					state = "kept";
				}
				return await this.#own(() => use(value, state, controller.signal));
			});
		} catch {
			throw unavailable();
		} finally {
			link?.[Symbol.dispose]();
			this.#controllers.delete(controller);
		}
	}
	/**
	 * Drops this facade's master key and aborts its own uses, refresh exchanges and revocable reads.
	 * Kept values stay sealed and unavailable until authorized replacement; every later call refuses.
	 */
	destroy(): void {
		this.#masterKey = undefined;
		this.#stopOwned();
	}
	/**
	 * Waits until no refresh exchange runs for this store, whichever facade began it, and ends none.
	 * An exchange goes on without its caller, and one that destroy or drain cuts off leaves its
	 * credential unavailable. The wait has no limit of its own.
	 */
	async joinExchanges(): Promise<void> {
		const { exchanges } = this.#coordination;
		while (exchanges.size) await Promise.all([...exchanges]);
	}
	async #joinOwned(): Promise<void> {
		while (this.#jobs.size) await Promise.all([...this.#jobs]);
		if (!this.#stopOwned()) throw unavailable();
	}
	/**
	 * Fences this facade immediately, then joins its original callbacks, refreshes and timer cleanup.
	 * A callback that ignores cancellation must actually settle. This does not join provider processes
	 * or other facades, and never retries a credential change or callback.
	 */
	drain(): Promise<void> {
		try {
			this.destroy();
			if (this.#draining) return this.#draining;
			const draining = this.#joinOwned();
			this.#draining = draining;
			void draining.catch(() => {
				if (this.#draining === draining) this.#draining = undefined;
			});
			return draining;
		} catch {
			return Promise.reject(unavailable());
		}
	}
	toJSON(): string {
		return "[REDACTED]";
	}
}

const originalRestoreRevocation = CredentialVault.prototype.revokeForRestoreInTransaction;

/** Offline restore reduction only; it issues no credential, scope or transaction. */
export function revokeCredentialsForRestoreInTransaction(
	vault: unknown,
	tx: SqlTransaction,
): number {
	try {
		if (typeof vault !== "object" || vault === null || types.isProxy(vault)) throw unavailable();
		return originalRestoreRevocation.call(vault as CredentialVault, tx);
	} catch {
		throw unavailable();
	}
}
