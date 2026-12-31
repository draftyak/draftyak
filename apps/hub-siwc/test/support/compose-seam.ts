import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import type { HostFetchResult } from "@draftyak/protocol/host-channel";
import { vi } from "vitest";
import {
	type CredentialKindRegistration,
	CredentialKindRegistry,
	CredentialRefusal,
} from "../../../hub/src/credentials/registry.ts";
import {
	AuditChain,
	type CredentialBinding,
	CredentialRefreshError,
	CredentialVault,
	captureEgressPolicy,
	createInstanceLifecycleRegistry,
	createPinnedHttpsConnection,
	type EgressPolicy,
	type HubComposition,
	type HubCompositionContext,
	type HubCompositionRuntime,
	type HubStore,
	type InstanceHostsProvider,
	type InstanceLifecycleRegistry,
	MasterKey,
	type PinnedAddress,
	type ProviderHttpBroker,
	ProviderHttpError,
	resolveEgressAnswers,
	type StoreOptions,
	validateEgressAnswers,
} from "../../../hub/src/index.ts";
import { newId } from "../../../hub/src/kernel/ids.ts";
import { HUB_NAMESPACES, migrateHubSchemas } from "../../../hub/src/kernel/namespaces.ts";
import {
	AiVerificationError,
	createAiProfileRegistry,
} from "../../../hub/src/plugins/broker/ai/index.ts";
import { responsesSchema } from "../../../hub/src/plugins/broker/ai/schemas.ts";
import { refuse } from "../../../hub/src/plugins/broker/ai/types.ts";
import { builtinRegistrations } from "../../../hub/src/plugins/broker/ai/verifiers.ts";
import { withNetworkTestHooks } from "../../../hub/src/plugins/broker/network/test-context.ts";
import { SIWC_ISSUER, type SiwcAuthBase } from "../../src/auth-host.ts";
import type { SiwcPlanBroker } from "../../src/broker.ts";
import adapter, {
	type SiwcComposeHooks,
	type SiwcComposePorts,
	type SiwcComposition,
} from "../../src/compose.ts";
import type { SiwcKindRegistration, SiwcVaultPort } from "../../src/credential.ts";
import { checkSiwcEndpoints } from "../../src/discovery.ts";
import type { SiwcInstanceInfo } from "../../src/instance-gate.ts";
import {
	readSiwcRegistration,
	recordSiwcState,
	type SiwcRegistration,
	type SiwcStateChange,
	type SiwcTokenSink,
} from "../../src/registration.ts";
import {
	API_KEY_AUTH,
	canary,
	fixtureClock,
	grant,
	hooksRecorder,
	SIGN_IN_AUTH,
	type SiwcCredentialFixture,
	type SiwcFixtureClock,
	SiwcFixtureStore,
	SiwcFixtureVault,
	type SiwcGranted,
	type SiwcGrantOptions,
	type SiwcHooksRecorder,
	ulid,
} from "../credential-fixture.ts";
import {
	createSiwcAuthFake,
	SIWC_AUTH_ENDPOINTS,
	type SiwcAuthFront,
	startSiwcAuthFront,
} from "./siwc-auth-front.ts";

// The composition's test hub: compose.ts's adapter over the hub's own runtime values, store, vault
// and kind registry, with the recorders the cases read. Test support only.

/** The vault port's ten methods, each of which the seam's vault counts. */
export const VAULT_PORT: readonly (keyof SiwcVaultPort)[] = Object.freeze([
	"createInTransaction",
	"replaceInTransaction",
	"invalidateInTransaction",
	"purgeInTransaction",
	"purgeOwnerInTransaction",
	"describeInTransaction",
	"withCredential",
	"withRevocableCredential",
	"assertRefreshCurrentInTransaction",
	"hasCredentialInTransaction",
]);
/** The context's members, in the order the seam passes them. */
export const CONTEXT_KEYS: readonly (keyof HubCompositionContext)[] = Object.freeze([
	"store",
	"audit",
	"clock",
	"egressPolicy",
	"vault",
	"lookup",
	"adminOps",
	"lifecycle",
]);
/** The issuer's egress policy: allowLocal false or absent, whatever the hub's provider policy. */
export const SEAM_POLICY: EgressPolicy = Object.freeze({
	deniedAddresses: Object.freeze([]),
	deniedPorts: Object.freeze([]),
	allowLocal: false,
});
const RESULT = Object.freeze({ status: 200 }) as unknown as HostFetchResult;
const PUBLIC: PinnedAddress = Object.freeze({ address: "8.8.8.8", family: 4 });
const OUTPUT = ["log", "info", "warn", "error", "debug", "trace", "dir", "table"] as const;

let nativePath: string | undefined;
// The native binding of the hub's own SQLite build, as the credential fixture finds it.
function nativeBinding(): string {
	if (nativePath !== undefined) return nativePath;
	const hubRequire = createRequire(new URL("../../../hub/src/index.ts", import.meta.url));
	const { header } = process.report.getReport() as unknown as {
		header: { glibcVersionRuntime?: string };
	};
	const platform =
		process.platform === "linux" && !header.glibcVersionRuntime ? "linuxmusl" : process.platform;
	nativePath = path.join(
		path.dirname(hubRequire.resolve("better-sqlite3-multiple-ciphers/package.json")),
		"prebuilds",
		`${platform}-${process.arch}.node`,
	);
	return nativePath;
}

/** The fixture store, recording each migration in the seam's event list. */
class SeamStore extends SiwcFixtureStore {
	readonly #events: string[];
	constructor(options: StoreOptions, events: string[]) {
		super(options, () => events.push("write"));
		this.#events = events;
	}
	override async migrate(namespace: string): Promise<string[]> {
		this.#events.push(`migrate ${namespace}`);
		const applied = await super.migrate(namespace);
		this.#events.push(`migrated ${namespace}`);
		return applied;
	}
}

/** The hub's kind registry, each registration also put on the seam's event list. */
export interface SeamKindRegistry extends CredentialKindRegistry {
	readonly kinds: ReadonlyMap<string, SiwcKindRegistration>;
	readonly calls: readonly string[];
}
/** The runtime list's registry class, with every registry it made. */
export interface SeamKindRegistryClass {
	new (): SeamKindRegistry;
	readonly made: readonly SeamKindRegistry[];
}
export function seamKindRegistry(events: string[]): SeamKindRegistryClass {
	const made: SeamKindRegistry[] = [];
	return class extends CredentialKindRegistry {
		static readonly made: readonly SeamKindRegistry[] = made;
		readonly kinds = new Map<string, SiwcKindRegistration>();
		readonly calls: string[] = [];
		constructor() {
			super();
			made.push(this);
		}
		override registerCredentialKind(kind: string, registration: CredentialKindRegistration): void {
			super.registerCredentialKind(kind, registration);
			this.kinds.set(kind, registration as unknown as SiwcKindRegistration);
			this.calls.push(`registerCredentialKind ${kind}`);
			events.push("registerCredentialKind");
		}
	};
}

/** The hub's runtime values as the list the adapter takes, with the recording registry. */
export function seamRuntime(kinds: SeamKindRegistryClass): HubCompositionRuntime {
	return Object.freeze({
		captureEgressPolicy,
		resolveEgressAnswers,
		validateEgressAnswers,
		createPinnedHttpsConnection,
		createAiProfileRegistry,
		builtinRegistrations,
		refuse,
		AiVerificationError,
		ProviderHttpError,
		responsesSchema,
		CredentialRefusal,
		CredentialKindRegistry: kinds,
		CredentialRefreshError,
		newId,
	});
}

/** The instance lookup the hub gives: one sign-in instance, one API-key instance. */
export interface StandInLookup {
	readonly signIn: string;
	readonly apiKey: string;
	readonly asked: readonly string[];
	lookup(instance: string): SiwcInstanceInfo | undefined;
}
export function standInLookup(options: { readonly throws?: boolean } = {}): StandInLookup {
	const signIn = ulid();
	const apiKey = ulid();
	const asked: string[] = [];
	const table = new Map<string, SiwcInstanceInfo>([
		[signIn, Object.freeze({ name: "DYTEST plan", auth: SIGN_IN_AUTH })],
		[apiKey, Object.freeze({ name: "DYTEST key", auth: API_KEY_AUTH })],
	]);
	return Object.freeze({
		signIn,
		apiKey,
		asked,
		lookup(instance: string): SiwcInstanceInfo | undefined {
			asked.push(instance);
			if (options.throws === true) throw new Error("DYTEST lookup unavailable");
			return table.get(instance);
		},
	});
}

type Lifecycle = InstanceLifecycleRegistry<string>;
/** The hub's lifecycle registry, each registration also put on the seam's event list. */
export interface SeamLifecycle extends Lifecycle {
	readonly calls: readonly string[];
	readonly hosts: ReadonlyMap<string, InstanceHostsProvider<string>>;
	registerInstanceHosts: Lifecycle["registerInstanceHosts"];
}
export function seamLifecycle(events: string[]): SeamLifecycle {
	const registry = createInstanceLifecycleRegistry<string>();
	const calls: string[] = [];
	const hosts = new Map<string, InstanceHostsProvider<string>>();
	const note = (method: string, kind: string): void => {
		calls.push(`${method} ${kind}`);
		events.push(method);
	};
	return {
		...registry,
		calls,
		hosts,
		registerBeforeRemove(kind, handler) {
			const unregister = registry.registerBeforeRemove(kind, handler);
			note("registerBeforeRemove", kind);
			return unregister;
		},
		registerInstanceHosts(kind, hostsFor) {
			const unregister = registry.registerInstanceHosts(kind, hostsFor);
			hosts.set(kind, hostsFor);
			note("registerInstanceHosts", kind);
			return unregister;
		},
	};
}

export interface SeamNetwork {
	readonly resolved: readonly string[];
	readonly dialed: readonly (PinnedAddress & { readonly port: number })[];
	run<T>(work: () => T): T;
}
/** The hub's network fixture: every question answered with one public address, every dial refused. */
export function network(): SeamNetwork {
	const resolved: string[] = [];
	const dialed: (PinnedAddress & { readonly port: number })[] = [];
	return Object.freeze({
		resolved,
		dialed,
		run: <T>(work: () => T): T =>
			withNetworkTestHooks(
				{
					resolve: async (host: string) => {
						resolved.push(host);
						return [PUBLIC];
					},
					dial: (pin: PinnedAddress, port: number) => {
						dialed.push({ ...pin, port });
						throw new Error("DYTEST: no connection");
					},
				},
				work,
			),
	});
}

export interface RecordingBroker {
	readonly broker: SiwcPlanBroker;
	readonly sent: readonly (readonly unknown[])[];
	readonly streamed: readonly (readonly unknown[])[];
}
/** A recording inner broker behind the composition's guard. */
export function recordingBroker(composition: SiwcComposition): RecordingBroker {
	const sent: (readonly unknown[])[] = [];
	const streamed: (readonly unknown[])[] = [];
	const inner = Object.freeze({
		execute: async (...args: unknown[]) => {
			sent.push(args);
			return RESULT;
		},
		stream: (...args: unknown[]) => {
			streamed.push(args);
			return Object.freeze({
				response: Promise.resolve(RESULT),
				completion: Promise.resolve(),
				start: () => undefined,
				cancel: () => undefined,
			});
		},
		close: () => undefined,
	}) as unknown as ProviderHttpBroker;
	return Object.freeze({ broker: composition.wrap(inner), sent, streamed });
}

export interface AuditRows {
	readonly count: number;
	readonly last: string | null;
}
/** The audit table's row count and its last row's id. */
export function auditRows(store: HubStore): AuditRows {
	return store.read((db) => {
		const row = db.get<{ count: number | bigint; last: string | null }>(
			"SELECT count(*) AS count, (SELECT id FROM main.audit_events ORDER BY seq DESC LIMIT 1) AS last FROM main.audit_events",
		);
		return Object.freeze({ count: Number(row?.count ?? 0), last: row?.last ?? null });
	});
}

export interface DenialRow {
	readonly at: number;
	readonly actor: { readonly kind: string; readonly id: string | null };
	readonly refs: unknown;
}
/** Each refused plan request in the audit chain, oldest first. */
export function denialRows(store: HubStore): DenialRow[] {
	return store.read((db) =>
		db
			.all<{ at: number | bigint; kind: string; actor: string | null; refs: string }>(
				"SELECT at, actor_kind AS kind, actor_id AS actor, refs FROM main.audit_events WHERE action = 'broker.denied.on_demand' ORDER BY seq",
			)
			.map(({ at, kind, actor, refs }) => ({
				at: Number(at),
				actor: { kind, id: actor },
				refs: JSON.parse(refs) as unknown,
			})),
	);
}

export interface WatchedOutput {
	text(): string[];
	restore(): void;
}
/** Spies on the console and on stdout and stderr, writing nothing through. */
export function watchOutput(): WatchedOutput {
	const spies = [
		...OUTPUT.map((name) => vi.spyOn(console, name).mockImplementation(() => undefined)),
		vi.spyOn(process.stdout, "write").mockImplementation(() => true),
		vi.spyOn(process.stderr, "write").mockImplementation(() => true),
	];
	return {
		text: () =>
			spies.flatMap((spy) => (spy.mock.calls as unknown[][]).map((call) => inspect(call))),
		restore: () => {
			for (const spy of spies) spy.mockRestore();
		},
	};
}

export interface VaultCall {
	readonly method: string;
	readonly receiver: unknown;
	readonly args: readonly unknown[];
}
export interface BrokerVault {
	readonly vault: CredentialVault;
	readonly reference: string;
	readonly binding: CredentialBinding;
}
export interface SeamHooks {
	readonly adminOps?: object;
	readonly lifecycle?: object;
}
export interface ComposedHubOptions {
	/** The data file to create, in a folder the caller keeps; a folder of the seam's own otherwise. */
	readonly file?: string;
	readonly hooks?: SeamHooks;
	readonly lookup?: (instance: string) => unknown;
	readonly policy?: EgressPolicy;
	/** The list the adapter gets, made from the seam's own. */
	readonly runtime?: (list: HubCompositionRuntime) => HubCompositionRuntime;
}
export interface ReopenOptions {
	/** The restore: every row of a kind that isn't built in goes, before anything composes. */
	readonly restore?: boolean;
	readonly hooks?: SeamHooks;
}
export type ContextChange = Readonly<Record<string, PropertyDescriptor | undefined>>;

export interface ComposeSeam {
	readonly dir: string;
	readonly filename: string;
	readonly key: MasterKey;
	readonly clock: SiwcFixtureClock;
	readonly audit: AuditChain;
	readonly policy: EgressPolicy;
	/** The default lookup's instances, whichever lookup the context passes. */
	readonly instances: StandInLookup;
	/** Migrations, vault calls, hook registrations and store writes, from the last compose on. */
	readonly events: string[];
	readonly kinds: SeamKindRegistryClass;
	readonly runtime: HubCompositionRuntime;
	/** The hub's vault, opened again on the adapter's holder at each reopen. */
	readonly vault: SiwcFixtureVault;
	/** Each call a counting wrapper on the vault's port methods saw, from the last compose on. */
	readonly vaultCalls: readonly VaultCall[];
	readonly store: SiwcFixtureStore;
	/** The adapter's answer, called again at each reopen. */
	readonly adapted: HubComposition;
	/** The holder the vault reads: the adapter's credentialKinds. */
	readonly holder: SeamKindRegistry;
	/** The admin-op registry the context passes: a recorder unless the hooks give another. */
	readonly adminOps: SiwcHooksRecorder;
	readonly lifecycle: SeamLifecycle;
	readonly composition: SiwcComposition | undefined;
	/** The counting wrappers call the vault's own methods only while this is on. */
	callVault(on: boolean): void;
	/** The context the seam passes, each change a member's new descriptor, or undefined to drop it. */
	seamContext(change?: ContextChange): HubCompositionContext;
	/** Inputs for composeSiwc itself, made as the adapter makes them. */
	ports(): { ports: SiwcComposePorts; hooks: SiwcComposeHooks };
	compose(context?: HubCompositionContext): Promise<SiwcComposition>;
	/** Closes the composition, then the vault and the store. */
	stop(): Promise<void>;
	/** A store over the same file, the adapter again with its own new holder, and a vault on both. */
	reopen(options?: ReopenOptions): Promise<void>;
	restart(options?: ReopenOptions): Promise<SiwcComposition>;
	/** A store over the seam's file, with or without the composition's entry. */
	openStore(entry: boolean): SiwcFixtureStore;
	tables(): string[];
	row(instance: string): SiwcRegistration | undefined;
	state(instance: string, change: SiwcStateChange): SiwcRegistration;
	authFront(): Promise<SiwcAuthFront>;
	/** A sign-in kept as the fixture keeps one, through the sink the composition gave its sign-in. */
	grant(sink: SiwcTokenSink, options: SiwcGrantOptions): Promise<SiwcGranted>;
	brokerVault(): BrokerVault;
	/** Every row of every table, the auth front's requests and each value given, as text. */
	surfaces(...extra: readonly unknown[]): string[];
	close(): Promise<void>;
}
export interface ComposedHub extends ComposeSeam {
	readonly composition: SiwcComposition;
}

function described(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (value instanceof Error)
		return [
			value.message,
			value.stack ?? "",
			inspect(value, { depth: 8 }),
			...described(value.cause),
		];
	if (value === undefined) return [];
	return [inspect(value, { depth: 8, maxArrayLength: null, maxStringLength: null })];
}

function rowText(value: unknown): string {
	if (value instanceof Uint8Array) return Buffer.from(value).toString("latin1");
	return String(value);
}

/** Opens the hub's store, vault and adapter, and composes nothing. */
export async function openComposeSeam(options: ComposedHubOptions = {}): Promise<ComposeSeam> {
	const events: string[] = [];
	const kinds = seamKindRegistry(events);
	const made = seamRuntime(kinds);
	const runtime = options.runtime === undefined ? made : options.runtime(made);
	let adapted = adapter(runtime);
	const own = options.file === undefined;
	const dir = own ? mkdtempSync(path.join(os.tmpdir(), "draftyak-siwc-compose-")) : "";
	const filename = options.file ?? path.join(dir, "draftyak.db");
	const key = new MasterKey(randomBytes(32));
	const auditKey = key.derive("audit");
	const audit = new AuditChain(auditKey);
	auditKey.fill(0);
	const clock = fixtureClock();
	const policy = options.policy ?? SEAM_POLICY;
	const instances = standInLookup();
	const lookup = options.lookup ?? ((instance: string) => instances.lookup(instance));
	const vaultCalls: VaultCall[] = [];
	const brokerVaults: CredentialVault[] = [];
	let callOn = true;
	let front: Promise<SiwcAuthFront> | undefined;
	let started: SiwcAuthFront | undefined;
	let store: SiwcFixtureStore;
	const vault = new SiwcFixtureVault(audit, key, clock, events);
	for (const method of VAULT_PORT) {
		const original = Reflect.get(vault, method) as (...args: unknown[]) => unknown;
		Object.defineProperty(vault, method, {
			configurable: true,
			writable: true,
			value: function (this: unknown, ...args: unknown[]): unknown {
				vaultCalls.push(Object.freeze({ method, receiver: this, args }));
				return callOn ? Reflect.apply(original, this, args) : undefined;
			},
		});
	}
	const openStore = (entry: boolean, create = false): SiwcFixtureStore => {
		const migrations: Record<string, string> = { ...HUB_NAMESPACES };
		if (entry) migrations[adapted.entry.namespace] = adapted.entry.migrations;
		return new SeamStore(
			{ filename, nativeBinding: nativeBinding(), masterKey: key, migrations, create },
			events,
		);
	};
	let adminOps = (options.hooks?.adminOps ?? hooksRecorder(events)) as SiwcHooksRecorder;
	let lifecycle = (options.hooks?.lifecycle ?? seamLifecycle(events)) as SeamLifecycle;
	let composition: SiwcComposition | undefined;
	store = openStore(true, true);
	const endpoints = checkSiwcEndpoints({
		issuer: SIWC_ISSUER,
		authorization: SIWC_AUTH_ENDPOINTS.authorization,
		token: SIWC_AUTH_ENDPOINTS.token,
		revocation: SIWC_AUTH_ENDPOINTS.revocation,
		jwks: SIWC_AUTH_ENDPOINTS.jwks,
	});
	const fixtureAuth: SiwcAuthBase = Object.freeze({
		network: Object.freeze({
			captureEgressPolicy,
			resolveEgressAnswers,
			validateEgressAnswers,
			createPinnedHttpsConnection,
		}),
		policy: SEAM_POLICY,
		clock,
	});
	const authFront = (): Promise<SiwcAuthFront> => {
		front ??= startSiwcAuthFront({ fake: createSiwcAuthFake({ clock: clock.time }) }).then(
			(opened) => {
				started = opened;
				return opened;
			},
		);
		return front;
	};
	const seamContext = (change: ContextChange = {}): HubCompositionContext => {
		const context: Record<string, unknown> = {
			store,
			audit,
			clock,
			egressPolicy: policy,
			vault,
			lookup,
			adminOps,
			lifecycle,
		};
		for (const [name, descriptor] of Object.entries(change))
			if (descriptor === undefined) Reflect.deleteProperty(context, name);
			else
				Object.defineProperty(context, name, {
					enumerable: true,
					configurable: true,
					...descriptor,
				});
		return Object.freeze(context) as unknown as HubCompositionContext;
	};
	const seam: ComposeSeam = {
		dir,
		filename,
		key,
		clock,
		audit,
		policy,
		instances,
		events,
		kinds,
		runtime,
		vault,
		vaultCalls,
		get store() {
			return store;
		},
		get adapted() {
			return adapted;
		},
		get holder() {
			return adapted.credentialKinds as SeamKindRegistry;
		},
		get adminOps() {
			return adminOps;
		},
		get lifecycle() {
			return lifecycle;
		},
		get composition() {
			return composition;
		},
		callVault(on: boolean): void {
			callOn = on;
		},
		seamContext,
		ports() {
			const reach = Object.freeze({
				captureEgressPolicy: runtime.captureEgressPolicy,
				resolveEgressAnswers: runtime.resolveEgressAnswers,
				validateEgressAnswers: runtime.validateEgressAnswers,
				createPinnedHttpsConnection: runtime.createPinnedHttpsConnection,
			});
			const ports: SiwcComposePorts = {
				store,
				audit,
				clock,
				newId: runtime.newId,
				auth: Object.freeze({ network: reach, policy, clock }),
				vault: vault as unknown as SiwcVaultPort,
				broker: Object.freeze({
					createAiProfileRegistry: runtime.createAiProfileRegistry,
					builtinRegistrations: runtime.builtinRegistrations,
					refuse: runtime.refuse,
					AiVerificationError: runtime.AiVerificationError,
					ProviderHttpError: runtime.ProviderHttpError,
					responsesSchema: runtime.responsesSchema,
				}),
				refusal: (code, _status, recovery) => new CredentialRefusal(code, recovery),
				refreshFailure: (failure) => new CredentialRefreshError(failure),
				instances: Object.freeze({ describe: lookup }),
			};
			return { ports, hooks: { adminOps, credentialKinds: adapted.credentialKinds, lifecycle } };
		},
		async compose(context?: HubCompositionContext): Promise<SiwcComposition> {
			events.length = 0;
			vaultCalls.length = 0;
			composition = (await adapted.compose(context ?? seamContext())) as SiwcComposition;
			return composition;
		},
		async stop(): Promise<void> {
			const closing = composition;
			composition = undefined;
			try {
				await closing?.close();
			} catch {
				// As the hub's session does: the store still closes.
			} finally {
				vault.close();
				store.close();
			}
		},
		async reopen(reopened: ReopenOptions = {}): Promise<void> {
			store = openStore(true);
			await migrateHubSchemas(store);
			adapted = adapter(runtime);
			vault.open(store, adapted.credentialKinds);
			if (reopened.restore === true) vault.dropNonBuiltinRows();
			adminOps = (reopened.hooks?.adminOps ?? hooksRecorder(events)) as SiwcHooksRecorder;
			lifecycle = (reopened.hooks?.lifecycle ?? seamLifecycle(events)) as SeamLifecycle;
		},
		async restart(reopened: ReopenOptions = {}): Promise<SiwcComposition> {
			await seam.stop();
			await seam.reopen(reopened);
			return seam.compose();
		},
		openStore: (entry: boolean) => openStore(entry),
		tables: () =>
			store.read((db) =>
				db
					.all<{ name: string }>(
						"SELECT name FROM main.sqlite_schema WHERE type = 'table' ORDER BY name",
					)
					.map(({ name }) => name),
			),
		row: (instance) => store.read((db) => readSiwcRegistration(db, instance)),
		state: (instance, change) => store.write((tx) => recordSiwcState(tx, instance, change)),
		authFront,
		async grant(sink: SiwcTokenSink, granted: SiwcGrantOptions): Promise<SiwcGranted> {
			const auth = await authFront();
			const fixture = {
				store,
				fake: auth.fake,
				front: auth,
				net: <T>(work: () => T): T => auth.net(work),
				endpoints,
				auth: fixtureAuth,
				credentials: { tokenSink: sink },
			};
			return grant(fixture as unknown as SiwcCredentialFixture, granted);
		},
		brokerVault(): BrokerVault {
			const real = new CredentialVault(store, audit, key, clock);
			brokerVaults.push(real);
			const owner = Object.freeze({
				ownerKind: "provider",
				ownerId: ulid(),
				kind: "provider-key",
			}) as CredentialBinding;
			const reference = store.write((tx) =>
				real.createInTransaction(tx, owner, { kind: "provider-key", key: canary("broker-key") }),
			);
			return Object.freeze({ vault: real, reference, binding: owner });
		},
		surfaces(...extra: readonly unknown[]): string[] {
			const texts: string[] = [];
			store.read((db) => {
				const tables = db.all<{ name: string }>(
					"SELECT name FROM main.sqlite_schema WHERE type = 'table' ORDER BY name",
				);
				for (const { name } of tables)
					for (const row of db.all<Record<string, unknown>>(`SELECT * FROM main."${name}"`))
						for (const value of Object.values(row)) texts.push(rowText(value));
			});
			for (const request of started?.requests ?? [])
				texts.push(
					`${request.method} ${request.target}`,
					inspect(request.headers),
					Buffer.from(request.body).toString("utf8"),
				);
			return [...texts, ...extra.flatMap(described)];
		},
		async close(): Promise<void> {
			try {
				await composition?.close();
			} catch {
				// The store still closes.
			} finally {
				composition = undefined;
				vault.close();
				store.close();
				for (const real of brokerVaults) real.destroy();
				audit.destroy();
				key.destroy();
				await started?.close();
				if (own) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
			}
		},
	};
	try {
		await migrateHubSchemas(store);
		vault.open(store, adapted.credentialKinds);
	} catch (error) {
		await seam.close();
		throw error;
	}
	return seam;
}

/** Opens the seam and composes, as the hub's session open does; a refusal closes what it opened. */
export async function openComposedHub(options: ComposedHubOptions = {}): Promise<ComposedHub> {
	const seam = await openComposeSeam(options);
	try {
		await seam.compose();
	} catch (error) {
		await seam.close();
		throw error;
	}
	return seam as ComposedHub;
}
