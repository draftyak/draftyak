import { types } from "node:util";
import { AI_HTTP_PROFILES, type AiProfile } from "@draftyak/protocol/manifest/ai-http";
// Types only: vault.ts imports this module at run time, so this one never imports it back.
import type { CredentialKind, CredentialUse, RegisteredCredentialBinding } from "./vault.ts";

/** The kinds the vault handles itself. Every other kind needs a registration. */
export const BUILTIN_CREDENTIAL_KINDS: readonly CredentialKind[] = Object.freeze([
	"gmail-oauth",
	"slack-token",
	"slack-app-token",
	"provider-key",
] as const);
/** A kind whose refresh token outlives an exchange, so one without a clear end may be repeated. */
export interface RepeatableCredentialKind {
	/** No access token of the kind lives longer. */
	readonly maxTokenLifeMs: number;
}
export const GMAIL_TOKEN_LIFE_MS = 3_600_000;
// Every other kind may change its refresh token with each exchange, which then happens only once.
const REPEATABLE_KINDS: ReadonlyMap<string, RepeatableCredentialKind> = new Map([
	["gmail-oauth", Object.freeze({ maxTokenLifeMs: GMAIL_TOKEN_LIFE_MS })],
]);
export function findRepeatableKind(kind: string): RepeatableCredentialKind | undefined {
	return REPEATABLE_KINDS.get(kind);
}
const KIND = /^[a-z][a-z0-9-]{0,31}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const apply = Reflect.apply;
const isProxy = types.isProxy;

export function isBuiltinCredentialKind(kind: unknown): kind is CredentialKind {
	return BUILTIN_CREDENTIAL_KINDS.some((builtin) => builtin === kind);
}
export function isRegistrableCredentialKind(kind: unknown): kind is string {
	return typeof kind === "string" && KIND.test(kind) && !isBuiltinCredentialKind(kind);
}

export type CredentialRecovery = "reauth" | "never" | "backoff";
export interface CredentialRefusalFacts {
	readonly code: string;
	readonly recovery: CredentialRecovery;
	readonly status: 401 | 403 | 503;
}
const statusOf = (recovery: CredentialRecovery): 401 | 403 | 503 =>
	recovery === "reauth" ? 401 : recovery === "never" ? 403 : 503;
let refusalFacts: (error: unknown) => CredentialRefusalFacts | undefined = () => undefined;
/** A registration's token() throws this to refuse a credential with a fixed code and recovery. */
export class CredentialRefusal extends Error {
	readonly #code: string;
	readonly #recovery: CredentialRecovery;
	static {
		// A brand check reads no caller property and runs no proxy trap.
		refusalFacts = (error) =>
			typeof error === "object" && error !== null && #code in error
				? Object.freeze({
						code: error.#code,
						recovery: error.#recovery,
						status: statusOf(error.#recovery),
					})
				: undefined;
	}
	constructor(code: string, recovery: CredentialRecovery) {
		// Checked before the error exists, so a refused call never brands any object.
		if (
			typeof code !== "string" ||
			!CODE.test(code) ||
			(recovery !== "reauth" && recovery !== "never" && recovery !== "backoff")
		)
			throw new TypeError("Unknown credential refusal");
		super("Credential refused");
		this.#code = code;
		this.#recovery = recovery;
	}
	get code(): string {
		return this.#code;
	}
	get recovery(): CredentialRecovery {
		return this.#recovery;
	}
	get status(): 401 | 403 | 503 {
		return statusOf(this.#recovery);
	}
}
// Frozen, so no one can swap its parent constructor or its getters.
Object.freeze(CredentialRefusal.prototype);
Object.freeze(CredentialRefusal);
/** The facts of a real refusal, read from its private fields; undefined for anything else. */
export function readCredentialRefusal(error: unknown): CredentialRefusalFacts | undefined {
	return refusalFacts(error);
}

export interface CredentialKindRegistration {
	readonly ownerKind: "provider";
	readonly profiles: readonly AiProfile[];
	/**
	 * Checks a value on write and on read and returns what the vault keeps; throws to refuse it. The
	 * vault keeps the answer as JSON and refuses one that JSON does not give back whole, such as one
	 * with a Date, NaN or an undefined member. parse must also accept what JSON.parse makes of it.
	 */
	parse(value: unknown): unknown;
	/**
	 * UTC milliseconds at which the value expires, or null for never. From then on a use needs a
	 * refresh first or is refused. To refresh earlier, a read passes refreshAheadMs.
	 */
	refreshDueAt(value: unknown): number | null;
	token<T>(
		reference: string,
		binding: RegisteredCredentialBinding,
		signal: AbortSignal,
		use: (bearer: string, context: CredentialUse) => Promise<T>,
	): Promise<T>;
}
export interface RegisteredCredentialKind extends CredentialKindRegistration {
	readonly kind: string;
}

const refused = (): TypeError => new TypeError("Credential kind registration refused");
const required = (): TypeError => new TypeError("Credential kind registry required");
const MEMBERS = ["ownerKind", "profiles", "parse", "refreshDueAt", "token"];
function members(input: unknown): Record<string, unknown> {
	if (
		!input ||
		typeof input !== "object" ||
		isProxy(input) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(input)) ||
		Reflect.ownKeys(input).length !== MEMBERS.length
	)
		throw refused();
	const result: Record<string, unknown> = Object.create(null);
	for (const key of MEMBERS) {
		const descriptor = Object.getOwnPropertyDescriptor(input, key);
		if (!descriptor || !("value" in descriptor)) throw refused();
		result[key] = descriptor.value;
	}
	return result;
}
function profileList(input: unknown): readonly AiProfile[] {
	if (
		!input ||
		typeof input !== "object" ||
		isProxy(input) ||
		!Array.isArray(input) ||
		Object.getPrototypeOf(input) !== Array.prototype
	)
		throw refused();
	const keys = Reflect.ownKeys(input),
		count = keys.length - 1;
	if (
		count < 1 ||
		count > AI_HTTP_PROFILES.length ||
		keys[count] !== "length" ||
		Object.getOwnPropertyDescriptor(input, "length")?.value !== count
	)
		throw refused();
	const list: AiProfile[] = [];
	for (let index = 0; index < count; index++) {
		const descriptor =
			keys[index] === String(index) ? Object.getOwnPropertyDescriptor(input, index) : undefined;
		if (!descriptor || !("value" in descriptor)) throw refused();
		const profile = AI_HTTP_PROFILES.find((known) => known === descriptor.value);
		if (profile === undefined || list.includes(profile)) throw refused();
		list.push(profile);
	}
	return Object.freeze(list);
}
function capture(kind: string, registration: unknown): RegisteredCredentialKind {
	const value = members(registration),
		parse = value.parse,
		refreshDueAt = value.refreshDueAt,
		token = value.token;
	if (
		value.ownerKind !== "provider" ||
		typeof parse !== "function" ||
		typeof refreshDueAt !== "function" ||
		typeof token !== "function" ||
		[parse, refreshDueAt, token].some((item) => isProxy(item)) ||
		// parse and refreshDueAt answer synchronously; only token returns a promise.
		[parse, refreshDueAt].some((item) => types.isAsyncFunction(item))
	)
		throw refused();
	const profiles = profileList(value.profiles);
	// The functions captured now run later with the registration object as receiver, so
	// object-literal methods keep working and a later change to that object redirects nothing.
	return Object.freeze({
		kind,
		ownerKind: "provider",
		profiles,
		parse: (input: unknown): unknown => apply(parse, registration, [input]),
		refreshDueAt: (input: unknown): number | null => apply(refreshDueAt, registration, [input]),
		token: <T>(
			reference: string,
			binding: RegisteredCredentialBinding,
			signal: AbortSignal,
			use: (bearer: string, context: CredentialUse) => Promise<T>,
		): Promise<T> => apply(token, registration, [reference, binding, signal, use]),
	});
}

let holds: (value: unknown) => boolean = () => false;
let byKind: (registry: unknown, kind: unknown) => RegisteredCredentialKind | undefined = () => {
	throw required();
};
let byProfile: (registry: unknown, profile: unknown) => RegisteredCredentialKind | undefined =
	() => {
		throw required();
	};
/** One composition's registered kinds. State lives in each instance, never in the module. */
export class CredentialKindRegistry {
	readonly #kinds = new Map<string, RegisteredCredentialKind>();
	readonly #profiles = new Map<AiProfile, RegisteredCredentialKind>();
	#closed = false;
	static {
		// A brand check reads no caller property and runs no proxy trap.
		const holder = (value: unknown): CredentialKindRegistry => {
			if (typeof value !== "object" || value === null || !(#kinds in value)) throw required();
			return value;
		};
		holds = (value) => typeof value === "object" && value !== null && #kinds in value;
		byKind = (registry, kind) => {
			const kinds = holder(registry).#kinds;
			return typeof kind === "string" ? kinds.get(kind) : undefined;
		};
		byProfile = (registry, profile) => {
			const profiles = holder(registry).#profiles;
			return typeof profile === "string" ? profiles.get(profile as AiProfile) : undefined;
		};
	}
	registerCredentialKind(kind: string, registration: CredentialKindRegistration): void {
		try {
			if (this.#closed || !isRegistrableCredentialKind(kind) || this.#kinds.has(kind))
				throw refused();
			const entry = capture(kind, registration);
			if (entry.profiles.some((profile) => this.#profiles.has(profile))) throw refused();
			this.#kinds.set(kind, entry);
			for (const profile of entry.profiles) this.#profiles.set(profile, entry);
		} catch {
			throw refused();
		}
	}
	/** Ends registration only: the kinds registered so far keep answering. */
	close(): void {
		this.#closed = true;
	}
}
export function isCredentialKindRegistry(value: unknown): value is CredentialKindRegistry {
	return holds(value);
}
export function findCredentialKind(
	registry: CredentialKindRegistry,
	kind: string,
): RegisteredCredentialKind | undefined {
	return byKind(registry, kind);
}
export function findProfileCredentialKind(
	registry: CredentialKindRegistry,
	profile: AiProfile,
): RegisteredCredentialKind | undefined {
	return byProfile(registry, profile);
}
