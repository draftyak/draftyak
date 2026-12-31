import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import {
	BUILTIN_CREDENTIAL_KINDS,
	type CredentialKindRegistration,
	CredentialKindRegistry,
	CredentialRefusal,
} from "../../hub/src/credentials/registry.ts";
import {
	type AdminOpHandler,
	AuditChain,
	type CredentialBinding,
	type CredentialDescriptor,
	CredentialError,
	CredentialRefreshError,
	type CredentialRequest,
	type CredentialUse,
	type CredentialValue,
	CredentialVault,
	captureEgressPolicy,
	checkWait,
	createPinnedHttpsConnection,
	HubStore,
	MasterKey,
	resolveEgressAnswers,
	type SqlReader,
	type SqlTransaction,
	type StoreOptions,
	type TimerClock,
	validateEgressAnswers,
} from "../../hub/src/index.ts";
import { HUB_NAMESPACES } from "../../hub/src/kernel/namespaces.ts";
import { unsealWith } from "../../hub/test/credentials/helpers.ts";
import {
	SIWC_ISSUER,
	SIWC_RESOURCE,
	SIWC_SCOPES,
	type SiwcAuthBase,
	type SiwcTokenAnswer,
	siwcTokenRequest,
} from "../src/auth-host.ts";
import {
	composeSiwcCredentials,
	type SiwcCredentialDeps,
	type SiwcCredentialHooks,
	type SiwcCredentials,
	type SiwcKindRegistration,
	type SiwcRecovery,
	type SiwcSessionCode,
} from "../src/credential.ts";
import { checkSiwcEndpoints, type SiwcEndpoints } from "../src/discovery.ts";
import {
	createSiwcInstanceGate,
	type SiwcInstanceGate,
	type SiwcInstanceInfo,
	type SiwcInstances,
} from "../src/instance-gate.ts";
import {
	dropRefusedSiwcClient,
	ensureSiwcHostId,
	keepSiwcGrant,
	readSiwcRegistration,
	recordSiwcState,
	SIWC_MIGRATIONS,
	type SiwcActor,
	type SiwcRegistration,
} from "../src/registration.ts";
import {
	createSiwcAuthFake,
	SIWC_AUTH_ACCOUNT,
	SIWC_AUTH_ENDPOINTS,
	SIWC_AUTH_PATHS,
	type SiwcAuthFake,
	type SiwcAuthFront,
	type SiwcAuthFrontAnswer,
	startSiwcAuthFront,
} from "./support/siwc-auth-front.ts";

// The credential kind's test hub: the hub's store, vault and kind registry over its audit and
// credentials schemas and the siwc namespace, the auth fake behind M7.S1's TLS front, and one
// manual clock. Test support only: the unit tier collects *.test.ts.

export const SIWC_FIXTURE_START: number = Date.UTC(2026, 10, 9, 12);
export const SIWC_CALLBACK_URI = "http://127.0.0.1:1455/auth/callback";
export const SIGN_IN_AUTH: Readonly<Record<string, unknown>> = Object.freeze({
	kind: "oauth2-dynamic-agent",
	scopes: SIWC_SCOPES,
	requiredGrantedScopes: Object.freeze(["openid"]),
	issuer: SIWC_ISSUER,
	resource: SIWC_RESOURCE,
});
export const API_KEY_AUTH: Readonly<Record<string, unknown>> = Object.freeze({
	kind: "api-key",
	header: "authorization",
});
export const CLI_ACTOR: SiwcActor = Object.freeze({ kind: "cli", id: null });

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

let serial = 0;
/** A fresh ULID, unique in this process. */
export function ulid(): string {
	serial += 1;
	let tail = "";
	for (let value = serial, at = 0; at < 8; at++, value = Math.floor(value / 32))
		tail = `${CROCKFORD[value % 32]}${tail}`;
	return `01DYTEST${"0".repeat(10)}${tail}`;
}
/** A canary minted at run time. */
export const canary = (what: string): string => `DYTEST-${what}-${randomBytes(12).toString("hex")}`;
/** An ID-token hint in the compact form the keep checks, minted at run time. */
export const hintCanary = (): string =>
	`${canary("idt")}.${randomBytes(18).toString("base64url")}.${canary("sig")}`;

// The native binding of the hub's own SQLite build, as the hub's store helpers find it.
const hubRequire = createRequire(new URL("../../hub/src/index.ts", import.meta.url));
const { header } = process.report.getReport() as unknown as {
	header: { glibcVersionRuntime?: string };
};
const platform =
	process.platform === "linux" && !header.glibcVersionRuntime ? "linuxmusl" : process.platform;
const nativeBinding = path.join(
	path.dirname(hubRequire.resolve("better-sqlite3-multiple-ciphers/package.json")),
	"prebuilds",
	`${platform}-${process.arch}.node`,
);

/** The hub's TimerClock and the fake's clock in one, moved only by the test. */
export interface SiwcFixtureClock extends TimerClock {
	readonly time: { now(): number };
	/** Every wait's ms, in order. */
	readonly waits: number[];
	/** Moves both clocks on, ending each wait that falls due on the way, in order. */
	advance(ms: number): void;
	/** Moves the wall clock alone, as a change of the system time does; no wait ends. */
	stepWall(ms: number): void;
	/** Waits not yet ended. */
	pending(): number;
	/** Runs `hook` once, inside the next wallMs() call. */
	onNextWall(hook: () => void): void;
}

interface Waiting {
	readonly due: number;
	readonly order: number;
	readonly resolve: () => void;
}

export function fixtureClock(start: number = SIWC_FIXTURE_START): SiwcFixtureClock {
	let wall = start;
	let monotonic = 1_000;
	let order = 0;
	let hook: (() => void) | undefined;
	const waiting = new Set<Waiting>();
	const waits: number[] = [];
	const wallMs = (): number => {
		const run = hook;
		hook = undefined;
		run?.();
		return wall;
	};
	return {
		time: { now: () => wall },
		waits,
		wallMs,
		monotonicMs: () => monotonic,
		after(ms: number, signal?: AbortSignal): Promise<void> {
			checkWait(ms);
			waits.push(ms);
			if (signal?.aborted) return Promise.reject(signal.reason);
			return new Promise<void>((resolve, reject) => {
				const entry: Waiting = {
					due: monotonic + ms,
					order: order++,
					resolve: () => {
						waiting.delete(entry);
						signal?.removeEventListener("abort", abort);
						resolve();
					},
				};
				const abort = (): void => {
					waiting.delete(entry);
					reject(signal?.reason);
				};
				waiting.add(entry);
				signal?.addEventListener("abort", abort, { once: true });
			});
		},
		advance(ms: number): void {
			const target = monotonic + ms;
			for (;;) {
				const next = [...waiting]
					.filter((entry) => entry.due <= target)
					.sort((a, b) => a.due - b.due || a.order - b.order)[0];
				if (next === undefined) break;
				wall += next.due - monotonic;
				monotonic = next.due;
				next.resolve();
			}
			wall += target - monotonic;
			monotonic = target;
		},
		stepWall(ms: number): void {
			wall += ms;
		},
		pending: () => waiting.size,
		onNextWall(next: () => void): void {
			hook = next;
		},
	};
}

/** The hub store, telling the fixture of each write that ran. */
export class SiwcFixtureStore extends HubStore {
	readonly #wrote: () => void;
	/** The next read fails. */
	failRead = false;
	constructor(options: StoreOptions, wrote: () => void) {
		super(options);
		this.#wrote = wrote;
	}
	override read<T>(work: (db: SqlReader) => T): T {
		if (this.failRead) {
			this.failRead = false;
			throw new Error("DYTEST store");
		}
		return super.read(work);
	}
	override write<T>(work: (tx: SqlTransaction) => T): T {
		let ran = false;
		try {
			return super.write((tx) => {
				ran = true;
				return work(tx);
			});
		} finally {
			if (ran) this.#wrote();
		}
	}
}

/** The admin-op registry and the hub's kind registry on one object, each call recorded. */
export interface SiwcHooksRecorder extends SiwcCredentialHooks {
	/** The hub's registry behind registerCredentialKind; a reset starts another. */
	readonly registry: CredentialKindRegistry;
	readonly kinds: ReadonlyMap<string, SiwcKindRegistration>;
	readonly adminOps: ReadonlyMap<string, AdminOpHandler>;
	readonly calls: readonly string[];
	reset(): void;
}

export function hooksRecorder(events: string[]): SiwcHooksRecorder {
	const kinds = new Map<string, SiwcKindRegistration>();
	const adminOps = new Map<string, AdminOpHandler>();
	const calls: string[] = [];
	let registry = new CredentialKindRegistry();
	const recorder: SiwcHooksRecorder = {
		get registry() {
			return registry;
		},
		kinds,
		adminOps,
		calls,
		registerCredentialKind(this: unknown, kind: string, registration: SiwcKindRegistration): void {
			if (this !== recorder) throw new TypeError("Registration holder refused");
			registry.registerCredentialKind(kind, registration as unknown as CredentialKindRegistration);
			kinds.set(kind, registration);
			calls.push(`registerCredentialKind ${kind}`);
			events.push("registerCredentialKind");
		},
		registerAdminOp(this: unknown, kind: string, handler: AdminOpHandler): void {
			if (this !== recorder) throw new TypeError("Admin op registry refused");
			if (typeof handler !== "function" || adminOps.has(kind))
				throw new TypeError("Admin op refused");
			adminOps.set(kind, handler);
			calls.push(`registerAdminOp ${kind}`);
			events.push("registerAdminOp");
		},
		reset(): void {
			kinds.clear();
			adminOps.clear();
			registry = new CredentialKindRegistry();
		},
	};
	return recorder;
}

export interface SiwcVaultRow {
	readonly reference: string;
	readonly ownerKind: string;
	readonly ownerId: string;
	readonly kind: string;
	readonly generation: number;
	readonly status: string;
	readonly value: unknown;
}
interface StoredRow {
	readonly id: string;
	readonly owner_kind: string;
	readonly owner_id: string;
	readonly kind: string;
	readonly generation: number;
	readonly status: string;
	readonly value: Uint8Array | null;
}
type HoldPoint = "use" | "used" | "exchange";

/**
 * The hub's own CredentialVault over the fixture's store and kind registry, each call counted, with
 * the faults and pauses a test sets around it. A restart opens a new vault over the same rows.
 */
export class SiwcFixtureVault {
	readonly #audit: AuditChain;
	readonly #key: MasterKey;
	readonly #events: string[];
	readonly #clock: TimerClock;
	#store: HubStore | undefined;
	#vault: CredentialVault | undefined;
	// Wall-clock reads left until the vault's own save fails.
	#fault = 0;
	/** Calls by method name, every one counted. */
	readonly calls: Map<string, number> = new Map();
	/** The next save write that fails: 1 drops the kept value, 2 stores the answer. */
	failSave: 0 | 1 | 2 = 0;
	/** Every deletion refuses while set. */
	failDeletion = false;
	/** The next revocation read refuses. */
	failRead = false;
	readonly #holds = new Map<HoldPoint, { reached: () => void; released: Promise<void> }>();

	constructor(audit: AuditChain, key: MasterKey, clock: TimerClock, events: string[]) {
		this.#audit = audit;
		this.#key = key;
		this.#events = events;
		// The vault reads the wall clock once after a refresh answers, before the write that drops the
		// kept value, and once more inside the write that stores the answer.
		this.#clock = {
			wallMs: () => {
				if (this.#fault > 0 && --this.#fault === 0) {
					this.failSave = 0;
					throw new Error("DYTEST save");
				}
				return clock.wallMs();
			},
			monotonicMs: () => clock.monotonicMs(),
			after: (ms, signal) => clock.after(ms, signal),
		};
	}

	/** A vault over a migrated store, reading the kinds from the holder they were registered on. */
	open(store: HubStore, kinds: CredentialKindRegistry): void {
		this.close();
		this.#vault = new CredentialVault(store, this.#audit, this.#key, this.#clock, kinds);
		this.#store = store;
	}
	/** As a stopped hub does: uses, exchanges and waits end; the rows stay. */
	close(): void {
		this.#vault?.destroy();
	}
	get #opened(): CredentialVault {
		if (this.#vault === undefined) throw new Error("DYTEST: no vault opened");
		return this.#vault;
	}
	/** The vault itself, for the hub's own provider broker. */
	get own(): CredentialVault {
		return this.#opened;
	}
	#count(method: string): void {
		this.calls.set(method, (this.calls.get(method) ?? 0) + 1);
		this.#events.push(method);
	}
	#deletes(): void {
		if (this.failDeletion) throw new CredentialError();
	}

	createInTransaction(...args: Parameters<CredentialVault["createInTransaction"]>): string {
		this.#count("createInTransaction");
		return this.#opened.createInTransaction(...args);
	}
	replaceInTransaction(...args: Parameters<CredentialVault["replaceInTransaction"]>): void {
		this.#count("replaceInTransaction");
		this.#opened.replaceInTransaction(...args);
	}
	invalidateInTransaction(...args: Parameters<CredentialVault["invalidateInTransaction"]>): void {
		this.#count("invalidateInTransaction");
		this.#deletes();
		this.#opened.invalidateInTransaction(...args);
	}
	purgeInTransaction(...args: Parameters<CredentialVault["purgeInTransaction"]>): void {
		this.#count("purgeInTransaction");
		this.#deletes();
		this.#opened.purgeInTransaction(...args);
	}
	purgeOwnerInTransaction(...args: Parameters<CredentialVault["purgeOwnerInTransaction"]>): number {
		this.#count("purgeOwnerInTransaction");
		this.#deletes();
		return this.#opened.purgeOwnerInTransaction(...args);
	}
	describe(...args: Parameters<CredentialVault["describe"]>): CredentialDescriptor {
		this.#count("describe");
		return this.#opened.describe(...args);
	}
	describeInTransaction(
		...args: Parameters<CredentialVault["describeInTransaction"]>
	): CredentialDescriptor {
		this.#count("describeInTransaction");
		return this.#opened.describeInTransaction(...args);
	}
	hasCredentialInTransaction(
		...args: Parameters<CredentialVault["hasCredentialInTransaction"]>
	): boolean {
		this.#count("hasCredentialInTransaction");
		return this.#opened.hasCredentialInTransaction(...args);
	}
	assertRefreshCurrentInTransaction(
		...args: Parameters<CredentialVault["assertRefreshCurrentInTransaction"]>
	): void {
		this.#count("assertRefreshCurrentInTransaction");
		this.#opened.assertRefreshCurrentInTransaction(...args);
	}
	withCredential<T>(
		reference: string,
		owner: CredentialBinding,
		request: CredentialRequest,
		use: (value: CredentialValue, context: CredentialUse) => T | Promise<T>,
	): Promise<T> {
		this.#count("withCredential");
		const { refresh } = request;
		const paused: CredentialRequest = {
			...request,
			...(refresh !== undefined && {
				refresh: async (value: CredentialValue, context: CredentialUse) => {
					await this.#held("exchange");
					const answer = await refresh(value, context);
					if (!context.signal.aborted) this.#fault = this.failSave;
					return answer;
				},
			}),
		};
		return this.#opened.withCredential(reference, owner, paused, async (value, context) => {
			await this.#held("use");
			const result = await use(value, context);
			await this.#held("used");
			return result;
		});
	}
	async withRevocableCredential<T>(
		reference: string,
		owner: CredentialBinding,
		options: { readonly signal: AbortSignal },
		use: (value: unknown, state: "active" | "kept" | "none", signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		this.#count("withRevocableCredential");
		if (this.failRead) {
			this.failRead = false;
			throw new CredentialError();
		}
		return this.#opened.withRevocableCredential(reference, owner, options, use);
	}

	/**
	 * Holds the next use before its callback runs, the next use whose callback returned, or the next
	 * exchange before its adapter runs.
	 */
	holdNext(point: HoldPoint): { readonly reached: Promise<void>; release(): void } {
		const reached = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		this.#holds.set(point, { reached: reached.resolve, released: released.promise });
		return { reached: reached.promise, release: released.resolve };
	}
	#held(point: HoldPoint): Promise<void> | undefined {
		const hold = this.#holds.get(point);
		this.#holds.delete(point);
		hold?.reached();
		return hold?.released;
	}
	/** A restore that keeps the built-in kinds only: every other row goes. */
	dropNonBuiltinRows(): number {
		const kinds = BUILTIN_CREDENTIAL_KINDS.map(() => "?").join();
		return this.#write(
			(tx) =>
				tx.run(`DELETE FROM main.credentials WHERE kind NOT IN (${kinds})`, [
					...BUILTIN_CREDENTIAL_KINDS,
				]).changes,
		);
	}
	/** A provider-key row owned by the instance, as an API-key instance holds. */
	addProviderKey(ownerId: string): string {
		return this.#write((tx) =>
			this.createInTransaction(
				tx,
				{ ownerKind: "provider", ownerId, kind: "provider-key" },
				{ kind: "provider-key", key: canary("api-key") },
			),
		);
	}
	/** Every row, opened values included, for the test's own checks. */
	rows(): readonly SiwcVaultRow[] {
		return this.#read((db) =>
			db.all<StoredRow>("SELECT * FROM main.credentials ORDER BY rowid"),
		).map(
			({
				id: reference,
				owner_kind: ownerKind,
				owner_id: ownerId,
				kind,
				generation,
				status,
				value,
			}) => {
				const owner = { ownerKind, ownerId, kind } as CredentialBinding;
				return Object.freeze({
					reference,
					ownerKind,
					ownerId,
					kind,
					generation,
					status,
					value: value && unsealWith(this.#key, value, reference, owner, generation),
				});
			},
		);
	}
	peek(reference: string): SiwcVaultRow | undefined {
		return this.rows().find((row) => row.reference === reference);
	}
	// The store's own methods, past the fixture store's fault and event list.
	#read<T>(work: (db: SqlReader) => T): T {
		return HubStore.prototype.read.call(this.#store, work) as T;
	}
	#write<T>(work: (tx: SqlTransaction) => T): T {
		return HubStore.prototype.write.call(this.#store, work) as T;
	}
	toJSON(): string {
		return "[REDACTED]";
	}
}

/** The port composeSiwc gives: only instances whose auth entry is the sign-in kind. */
export interface SiwcInstancesStub extends SiwcInstances {
	readonly lookup: Map<string, SiwcInstanceInfo>;
	readonly calls: string[];
}
export function instancesStub(): SiwcInstancesStub {
	const lookup = new Map<string, SiwcInstanceInfo>();
	const calls: string[] = [];
	return {
		lookup,
		calls,
		describe(instance: string): SiwcInstanceInfo | undefined {
			calls.push(instance);
			const entry = lookup.get(instance);
			const kind = (entry?.auth as { kind?: unknown } | undefined)?.kind;
			return kind === "oauth2-dynamic-agent" ? entry : undefined;
		},
	};
}

export interface SiwcAuditEvent {
	readonly action: string;
	readonly actor: { readonly kind: string; readonly id: string | null };
	readonly refs: Readonly<Record<string, string>>;
}

export interface SiwcCredentialFixture {
	readonly dir: string;
	readonly filename: string;
	readonly key: MasterKey;
	readonly audit: AuditChain;
	readonly store: SiwcFixtureStore;
	readonly clock: SiwcFixtureClock;
	readonly front: SiwcAuthFront;
	readonly fake: SiwcAuthFake;
	readonly auth: SiwcAuthBase;
	readonly endpoints: SiwcEndpoints;
	readonly vault: SiwcFixtureVault;
	readonly hooks: SiwcHooksRecorder;
	readonly instances: SiwcInstancesStub;
	readonly gate: SiwcInstanceGate;
	/** Vault calls, hook registrations and store writes, in order. */
	readonly events: string[];
	/** Every refusal deps.refusal made. */
	readonly refusals: WeakSet<Error>;
	readonly credentials: SiwcCredentials;
	deps(): SiwcCredentialDeps;
	compose(): SiwcCredentials;
	/** Closes the store and opens the same file again, as a restart does; nothing composes. */
	reopen(): Promise<void>;
	/** A restart: the service closes, the store reopens and the service composes again. */
	restart(): Promise<SiwcCredentials>;
	/** A sign-in instance, or one with another auth entry. */
	addInstance(auth?: Readonly<Record<string, unknown>>): string;
	row(instance: string): SiwcRegistration | undefined;
	state(instance: string, change: Parameters<typeof recordSiwcState>[2]): SiwcRegistration;
	dropClient(instance: string, clientId: string): boolean;
	auditEvents(): SiwcAuditEvent[];
	net<T>(work: () => T): T;
	close(): Promise<void>;
}

export interface SiwcFixtureOptions {
	readonly clock?: SiwcFixtureClock;
	readonly front?: SiwcAuthFront;
	readonly accessTtlSeconds?: number;
	readonly revokedRefreshError?:
		| "invalid_grant"
		| "invalid_refresh_token"
		| "refresh_token_invalidated";
}

export async function credentialFixture(
	options: SiwcFixtureOptions = {},
): Promise<SiwcCredentialFixture> {
	const clock = options.clock ?? fixtureClock();
	const front =
		options.front ??
		(await startSiwcAuthFront({
			fake: createSiwcAuthFake({
				clock: clock.time,
				...(options.accessTtlSeconds !== undefined && {
					accessTtlSeconds: options.accessTtlSeconds,
				}),
				...(options.revokedRefreshError !== undefined && {
					revokedRefreshError: options.revokedRefreshError,
				}),
			}),
		}));
	const ownFront = options.front === undefined;
	const dir = mkdtempSync(path.join(os.tmpdir(), "draftyak-siwc-credential-"));
	const filename = path.join(dir, "draftyak.db");
	const key = new MasterKey(randomBytes(32));
	const auditKey = key.derive("audit");
	const audit = new AuditChain(auditKey);
	auditKey.fill(0);
	const events: string[] = [];
	const hooks = hooksRecorder(events);
	let store: SiwcFixtureStore;
	const vault = new SiwcFixtureVault(audit, key, clock, events);
	const migrations = {
		audit: HUB_NAMESPACES.audit,
		credentials: HUB_NAMESPACES.credentials,
		siwc: SIWC_MIGRATIONS,
	};
	const open = (create: boolean): SiwcFixtureStore =>
		new SiwcFixtureStore(
			{ filename, nativeBinding, masterKey: key, migrations, ...(create && { create }) },
			() => events.push("write"),
		);
	store = open(true);
	for (const namespace of ["audit", "credentials", "siwc"]) await store.migrate(namespace);
	vault.open(store, hooks.registry);
	const instances = instancesStub();
	const gate = createSiwcInstanceGate();
	const refusals = new WeakSet<Error>();
	const auth: SiwcAuthBase = Object.freeze({
		network: Object.freeze({
			captureEgressPolicy,
			resolveEgressAnswers,
			validateEgressAnswers,
			createPinnedHttpsConnection,
		}),
		policy: Object.freeze({ deniedAddresses: [], deniedPorts: [] }),
		clock,
	});
	const endpoints = checkSiwcEndpoints({
		issuer: SIWC_ISSUER,
		authorization: SIWC_AUTH_ENDPOINTS.authorization,
		token: SIWC_AUTH_ENDPOINTS.token,
		revocation: SIWC_AUTH_ENDPOINTS.revocation,
		jwks: SIWC_AUTH_ENDPOINTS.jwks,
	});
	if (endpoints === undefined) throw new Error("DYTEST: the fake's endpoints don't pass");
	let credentials: SiwcCredentials | undefined;
	const deps = (): SiwcCredentialDeps =>
		Object.freeze({
			store,
			audit,
			vault: vault as unknown as SiwcCredentialDeps["vault"],
			clock,
			auth,
			instances,
			gate,
			refreshFailure: (failure: "temporary") => new CredentialRefreshError(failure),
			refusal: (code: SiwcSessionCode, status: 401 | 403 | 503, recovery: SiwcRecovery) => {
				const made = new CredentialRefusal(code, recovery);
				if (made.status !== status) throw new Error("DYTEST: another status");
				refusals.add(made);
				return made;
			},
		});
	const fixture: SiwcCredentialFixture = {
		dir,
		filename,
		key,
		audit,
		get store() {
			return store;
		},
		clock,
		front,
		fake: front.fake,
		auth,
		endpoints,
		vault,
		hooks,
		instances,
		gate,
		events,
		refusals,
		get credentials(): SiwcCredentials {
			if (credentials === undefined) throw new Error("DYTEST: nothing composed");
			return credentials;
		},
		deps,
		compose(): SiwcCredentials {
			credentials = composeSiwcCredentials(hooks, deps());
			return credentials;
		},
		async reopen(): Promise<void> {
			vault.close();
			store.close();
			hooks.reset();
			store = open(false);
			for (const namespace of ["audit", "credentials", "siwc"]) await store.migrate(namespace);
			vault.open(store, hooks.registry);
		},
		async restart(): Promise<SiwcCredentials> {
			await credentials?.close();
			await fixture.reopen();
			return fixture.compose();
		},
		addInstance(entry: Readonly<Record<string, unknown>> = SIGN_IN_AUTH): string {
			const instance = ulid();
			instances.lookup.set(instance, { name: "DYTEST plan", auth: entry });
			return instance;
		},
		row: (instance) => store.read((db) => readSiwcRegistration(db, instance)),
		state: (instance, change) => store.write((tx) => recordSiwcState(tx, instance, change)),
		dropClient: (instance, clientId) =>
			store.write((tx) => dropRefusedSiwcClient(tx, instance, clientId)),
		auditEvents(): SiwcAuditEvent[] {
			return store.read((db) => {
				const found: SiwcAuditEvent[] = [];
				let afterSeq = 0;
				for (;;) {
					const page = audit.exportVerifiedJsonl(db, { afterSeq, limit: 1_000 });
					for (const line of page.jsonl.split("\n"))
						if (line !== "") found.push(JSON.parse(line) as SiwcAuditEvent);
					if (page.nextAfterSeq === null) return found;
					afterSeq = page.nextAfterSeq;
				}
			});
		},
		net: <T>(work: () => T): T => front.net(work),
		async close(): Promise<void> {
			try {
				await credentials?.close();
			} finally {
				vault.close();
				store.close();
				audit.destroy();
				key.destroy();
				if (ownFront) await front.close();
				rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
			}
		},
	};
	return fixture;
}

export const tokenAnswer = (
	value: Readonly<Record<string, unknown>>,
	status = 200,
): SiwcAuthFrontAnswer => ({
	status,
	headers: { "content-type": "application/json" },
	body: JSON.stringify(value),
});

export interface SiwcGrantOptions {
	readonly instance: string;
	/** A client the fake knows, or any client when the tokens are given. */
	readonly client?: string;
	readonly scopes?: readonly string[];
	/** false: a declined sign-in, with no refresh token. */
	readonly tokens?: false | { readonly accessToken: string; readonly refreshToken: string };
	readonly hint?: string;
	readonly expiresIn?: number;
	readonly actor?: SiwcActor;
}
export interface SiwcGranted {
	readonly clientId: string;
	readonly hostId: string;
	readonly row: SiwcRegistration;
	readonly reference: string;
	readonly accessToken: string;
	readonly refreshToken: string | undefined;
	readonly hint: string;
	readonly answer: SiwcTokenAnswer;
}

/** A sign-in as M7.S2's flow keeps it: a scripted code answer, then keepSiwcGrant in one write. */
export async function grant(
	fixture: SiwcCredentialFixture,
	options: SiwcGrantOptions,
): Promise<SiwcGranted> {
	const { instance, scopes = SIWC_SCOPES, expiresIn = 3_600, actor = CLI_ACTOR } = options;
	const hostId = fixture.store.write((tx) => ensureSiwcHostId(tx));
	const clientId = options.client ?? fixture.fake.registerClient({ hostId });
	let accessToken: string;
	let refreshToken: string | undefined;
	if (options.tokens !== undefined && options.tokens !== false) {
		({ accessToken, refreshToken } = options.tokens);
	} else {
		const minted = fixture.fake.issueTokens(clientId, scopes);
		accessToken = minted.accessToken;
		refreshToken = options.tokens === false ? undefined : minted.refreshToken;
	}
	const hint = options.hint ?? hintCanary();
	fixture.front.answerNext(
		tokenAnswer({
			access_token: accessToken,
			...(refreshToken !== undefined && { refresh_token: refreshToken }),
			id_token: hint,
			token_type: "Bearer",
			expires_in: expiresIn,
			scope: scopes.join(" "),
		}),
	);
	const answer = await fixture.net(() =>
		siwcTokenRequest(
			fixture.endpoints.token,
			{
				grantType: "authorization_code",
				clientId,
				code: canary("code"),
				codeVerifier: randomBytes(32).toString("base64url"),
				redirectUri: SIWC_CALLBACK_URI,
			},
			fixture.auth,
		),
	);
	// On the front's network, as the flow's keep is.
	const row = fixture.net(() =>
		fixture.store.write((tx) =>
			keepSiwcGrant(tx, fixture.credentials.tokenSink, {
				instance,
				hostId,
				clientId,
				identity: { subject: SIWC_AUTH_ACCOUNT.subject, email: SIWC_AUTH_ACCOUNT.email ?? "" },
				idTokenHint: hint,
				actor,
				endpoints: fixture.endpoints,
				answer,
			}),
		),
	);
	if (row.credential === null) throw new Error("DYTEST: the keep stored no credential");
	return {
		clientId,
		hostId,
		row,
		reference: row.credential,
		accessToken,
		refreshToken,
		hint,
		answer,
	};
}

/** True when any table sqlite_schema lists, or the db, -wal or -shm file, holds a needle. */
export function holdsAny(fixture: SiwcCredentialFixture, needles: readonly string[]): boolean {
	const found = (bytes: Buffer): boolean =>
		needles.some((needle) => bytes.includes(Buffer.from(needle)));
	for (const suffix of ["", "-wal", "-shm"])
		if (existsSync(fixture.filename + suffix) && found(readFileSync(fixture.filename + suffix)))
			return true;
	return fixture.store.read((db) => {
		const tables = db.all<{ name: string }>(
			"SELECT name FROM main.sqlite_schema WHERE type='table' ORDER BY name",
		);
		for (const { name } of tables)
			for (const row of db.all<Record<string, unknown>>(`SELECT * FROM main."${name}"`))
				for (const value of Object.values(row)) {
					if (typeof value === "string" && found(Buffer.from(value))) return true;
					if (value instanceof Uint8Array && found(Buffer.from(value))) return true;
				}
		return false;
	});
}

export type SiwcPlanCredentialState =
	| "usable"
	| "REAUTH_REQUIRED"
	| "INVALID_CLIENT"
	| "PLAN_USAGE_DISABLED"
	| "UNAVAILABLE";
export interface SiwcPlanCredential {
	readonly store: HubStore;
	readonly vault: SiwcFixtureVault;
	/** The registration holder this call registered 'siwc' on; never process-wide. */
	readonly kinds: SiwcHooksRecorder;
	readonly instance: string;
	readonly reference: string;
	readonly binding: {
		readonly ownerKind: "provider";
		readonly ownerId: string;
		readonly kind: "siwc";
	};
	readonly canaries: {
		readonly accessToken: string;
		readonly refreshToken: string;
		readonly idTokenHint: string;
	};
	close(): Promise<void>;
}

/** One plan instance in the asked state, on its own store, vault and registration holder. */
export async function siwcPlanCredential(options: {
	readonly clock: SiwcFixtureClock;
	readonly siwcAuth: SiwcAuthFront;
	readonly state: SiwcPlanCredentialState;
}): Promise<SiwcPlanCredential> {
	const { clock, siwcAuth, state } = options;
	const fixture = await credentialFixture({ clock, front: siwcAuth });
	try {
		fixture.compose();
		const instance = fixture.addInstance();
		const plan = state !== "PLAN_USAGE_DISABLED";
		const scopes = plan
			? SIWC_SCOPES
			: SIWC_SCOPES.filter((scope) => !scope.startsWith("chatgpt."));
		const kept = await grant(fixture, {
			instance,
			scopes,
			...(state === "UNAVAILABLE" && { expiresIn: 60 }),
		});
		if (state === "REAUTH_REQUIRED") fixture.state(instance, { signIn: "reauth-required" });
		if (state === "INVALID_CLIENT") fixture.dropClient(instance, kept.clientId);
		if (state === "UNAVAILABLE") {
			clock.advance(30_000);
			siwcAuth.fake.faults.add({ kind: "server-error", status: 503, path: SIWC_AUTH_PATHS.token });
		}
		return Object.freeze({
			store: fixture.store,
			vault: fixture.vault,
			kinds: fixture.hooks,
			instance,
			reference: kept.reference,
			binding: Object.freeze({ ownerKind: "provider", ownerId: instance, kind: "siwc" }),
			canaries: Object.freeze({
				accessToken: kept.accessToken,
				refreshToken: kept.refreshToken ?? "",
				idTokenHint: kept.hint,
			}),
			close: () => fixture.close(),
		});
	} catch (error) {
		await fixture.close();
		throw error;
	}
}

/** Waits, on real time, until `ready` holds. */
export async function until(ready: () => boolean, ms = 10_000): Promise<void> {
	const end = Date.now() + ms;
	while (!ready()) {
		if (Date.now() > end) throw new Error("DYTEST: timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
}

export const tokenPath: string = SIWC_AUTH_PATHS.token;
export const revokePath: string = SIWC_AUTH_PATHS.revocation;

export type { AdminOpResult, AdminOpRun } from "../../hub/src/index.ts";
export { CredentialError, CredentialRefreshError, CredentialVault } from "../../hub/src/index.ts";
