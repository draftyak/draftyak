import { createHash, randomBytes, randomUUID } from "node:crypto";
import dns from "node:dns";
import { Resolver } from "node:dns/promises";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { AuditActor, AuditEvent } from "@draftyak/protocol/entities/audit";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
	type Clock,
	captureEgressPolicy,
	createPinnedHttpsConnection,
	type EgressPolicy,
	HubStore,
	MasterKey,
	resolveEgressAnswers,
	validateEgressAnswers,
} from "../../hub/src/index.ts";
import { requireLoopbackNetworkGuard } from "../../hub/test/helpers/loopback-network.ts";
import {
	isSiwcScopeList,
	SIWC_ISSUER,
	SIWC_PLAN_SCOPE,
	SIWC_RESOURCE,
	SIWC_SCOPE_MAX_BYTES,
	SIWC_SCOPES,
	SIWC_SCOPES_MAX,
	type SiwcAuthBase,
	SiwcAuthError,
	type SiwcNetwork,
	type SiwcTokenAnswer,
	type SiwcTokenForm,
	siwcTokenRequest,
	takeSiwcStrayRefreshToken,
} from "../src/auth-host.ts";
import { discoverSiwc, SIWC_AUTHORIZATION_ENDPOINT, type SiwcEndpoints } from "../src/discovery.ts";
import {
	dropRefusedSiwcClient,
	ensureSiwcHostId,
	forgetSiwcInstance,
	isSiwcHostId,
	keepSiwcGrant,
	listSiwcRegistrations,
	normalizeSiwcAccount,
	readSiwcEndpoints,
	readSiwcHostId,
	readSiwcRegistration,
	recordSiwcState,
	SIWC_CLIENT_DROPPED,
	SIWC_MIGRATIONS,
	SIWC_NAMESPACE,
	type SiwcActor,
	type SiwcApproval,
	type SiwcGrant,
	type SiwcHints,
	type SiwcIdentity,
	type SiwcKept,
	type SiwcRegistration,
	type SiwcStateChange,
	type SiwcTokenSink,
	siwcActor,
	siwcCallbackClient,
	siwcEnablePlan,
	siwcNamespace,
	siwcPlanUsage,
	siwcRegistrationParams,
} from "../src/registration.ts";
import {
	createSiwcAuthFake,
	SIWC_AUTH_ACCOUNT,
	SIWC_AUTH_ENDPOINTS,
	SIWC_AUTH_IDENTITY_ONLY,
	SIWC_AUTH_NO_PLAN,
	SIWC_AUTH_PATHS,
	type SiwcAuthAccount,
	type SiwcAuthFake,
	type SiwcAuthFront,
	type SiwcAuthFrontAnswer,
	startSiwcAuthFront,
} from "./support/siwc-auth-front.ts";

const START = Date.UTC(2026, 10, 9, 12);
const ORIGIN = "https://auth.openai.com";
const CALLBACK = "http://127.0.0.1:1455/auth/callback";
const MAX = 65_536;
const HOUR_MS = 3_600_000;
const CLI: SiwcActor = { kind: "cli", id: null };
const PIN = { address: "8.8.8.8", family: 4, port: 443 };
const OTHER: SiwcAuthAccount = {
	subject: "DYTEST-user-000002",
	email: "dytest-other@auth.draftyak.example",
};
const REGISTERING = [
	["client_id", "dynamic_agent_client"],
	["agent_name_hint", "DraftYak"],
];
const UNUSABLE = [
	"invalid_grant",
	"invalid_refresh_token",
	"refresh_token_invalidated",
	"refresh_token_reused",
	"token_expired",
	"refresh_token_expired",
] as const;
const FACTS = ["status", "apiCode", "requestId", "detail", "sent"];
const TABLES = ["siwc_host", "siwc_endpoints", "siwc_registrations"];
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const REQUEST_ID = /^DYTEST_req_\d+$/;
const BACKSLASH = String.fromCharCode(92);
const NUL = String.fromCharCode(0);
const DEL = String.fromCharCode(0x7f);
const CRLF = String.fromCharCode(13, 10);
const U_UMLAUT = String.fromCharCode(0xfc);
const E_DIAERESIS = String.fromCharCode(0xeb);

// Ported from apps/hub/test/store/helpers.ts: the native binding of the hub's own SQLite build.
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

interface Hub {
	readonly dir: string;
	readonly filename: string;
	readonly key: MasterKey;
	store: HubStore;
}

interface Sink extends SiwcTokenSink {
	readonly kept: SiwcKept[];
	readonly references: string[];
}

interface Called {
	readonly hostId: string;
	readonly clientId: string;
	readonly code: string;
	readonly attempt: Attempt;
}

interface Exchange extends Called {
	readonly endpoints: SiwcEndpoints;
	readonly answer: SiwcTokenAnswer;
	readonly identity: SiwcIdentity;
}

interface Attempt {
	readonly url: string;
	readonly verifier: string;
	readonly state: string;
	readonly pairs: readonly (readonly [string, string])[];
}

interface Asked {
	readonly enablePlan?: boolean;
	readonly hints?: SiwcHints;
}

const network: SiwcNetwork = {
	captureEgressPolicy,
	resolveEgressAnswers,
	validateEgressAnswers,
	createPinnedHttpsConnection,
};
const policy: EgressPolicy = { deniedAddresses: [], deniedPorts: [] };

let now = START;
let serial = 0;
let raised = 0;
let front: SiwcAuthFront;
let fake: SiwcAuthFake;
let problems: string[];
const hubs: Hub[] = [];
const tripped: string[] = [];
const consoles = ["debug", "error", "info", "log", "trace", "warn"] as const;
const streams = [
	["stdout", process.stdout],
	["stderr", process.stderr],
] as const;
const clock: Clock = { wallMs: () => now, monotonicMs: () => 0 };
const base = (): SiwcAuthBase => ({ network, policy, clock });

function ulid(): string {
	serial += 1;
	let tail = "";
	for (let value = serial, at = 0; at < 8; at++, value = Math.floor(value / 32))
		tail = `${CROCKFORD[value % 32]}${tail}`;
	return `01DYTEST${"0".repeat(10)}${tail}`;
}

const json = (value: unknown, status = 200): SiwcAuthFrontAnswer => ({
	status,
	headers: { "content-type": "application/json" },
	body: JSON.stringify(value),
});
const form = (pairs: readonly (readonly [string, string])[]): string =>
	new URLSearchParams(pairs.map(([name, value]) => [name, value])).toString();
const names = (pairs: readonly (readonly [string, string])[]): string[] =>
	pairs.map(([name]) => name);
const proxied = <T extends object>(value: T): T => new Proxy(value, {});
const accessor = <T extends object>(value: T, name: keyof T & string): T =>
	Object.defineProperty({ ...value }, name, { get: () => value[name], enumerable: true });
// A text value bound as it is, and as bytes that CAST makes text without reading them.
const bound = (value: string) =>
	[
		["?", value],
		["CAST(? AS TEXT)", Buffer.from(value)],
	] as const;

function migrations(): Record<string, string> {
	const entry = siwcNamespace();
	return { [entry.namespace]: entry.migrations };
}

async function openHub(): Promise<Hub> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "draftyak-siwc-"));
	const filename = path.join(dir, "draftyak.db");
	const key = new MasterKey(randomBytes(32));
	const store = new HubStore({
		filename,
		nativeBinding,
		masterKey: key,
		create: true,
		migrations: migrations(),
	});
	const hub = { dir, filename, key, store };
	hubs.push(hub);
	expect(await store.migrate(SIWC_NAMESPACE)).toEqual(["0001_registrations"]);
	return hub;
}

// A hub restart: the same file, key and migrations map.
async function reopen(hub: Hub): Promise<void> {
	hub.store.close();
	hub.store = new HubStore({
		filename: hub.filename,
		nativeBinding,
		masterKey: hub.key,
		migrations: migrations(),
	});
	expect(await hub.store.migrate(SIWC_NAMESPACE)).toEqual([]);
}

function memorySink(): Sink {
	const kept: SiwcKept[] = [];
	const references: string[] = [];
	return {
		kept,
		references,
		keep(_tx, entry) {
			kept.push(entry);
			references.push(entry.credential ?? ulid());
			return references.at(-1) ?? "";
		},
	};
}

const hostIdOf = (hub: Hub): string => hub.store.write((tx) => ensureSiwcHostId(tx));
const rowOf = (hub: Hub, instance: string): SiwcRegistration | undefined =>
	hub.store.read((db) => readSiwcRegistration(db, instance));
const rowsOf = (hub: Hub): readonly SiwcRegistration[] =>
	hub.store.read((db) => listSiwcRegistrations(db));
const endpointsOf = (hub: Hub): SiwcEndpoints | undefined =>
	hub.store.read((db) => readSiwcEndpoints(db));
const set = (hub: Hub, instance: string, change: SiwcStateChange): SiwcRegistration =>
	hub.store.write((tx) => recordSiwcState(tx, instance, change));
const drop = (hub: Hub, instance: string, clientId: string): boolean =>
	hub.store.write((tx) => dropRefusedSiwcClient(tx, instance, clientId));
const forget = (hub: Hub, instance: string): boolean =>
	hub.store.write((tx) => forgetSiwcInstance(tx, instance));
const tables = (hub: Hub): unknown =>
	hub.store.read((db) => TABLES.map((name) => db.all(`SELECT * FROM main.${name} ORDER BY 1`)));

// Every value of every table the file holds, the migrator's own included.
function everyValue(hub: Hub): string {
	return hub.store.read((db) => {
		const found = db.all<{ name: string }>(
			"SELECT name FROM main.sqlite_schema WHERE type = 'table'",
		);
		return JSON.stringify(found.map(({ name }) => db.all(`SELECT * FROM main."${name}"`)));
	});
}

// The authorization URL a sign-in would open: the registration pairs first, the prompt last.
function authorize(
	hostId: string,
	saved: SiwcRegistration | undefined,
	asked: Asked = {},
): Attempt {
	const verifier = randomBytes(32).toString("base64url");
	const state = randomBytes(32).toString("base64url");
	const pairs: (readonly [string, string])[] = [
		...siwcRegistrationParams(hostId, saved, asked.hints),
		["response_type", "code"],
		["redirect_uri", CALLBACK],
		["scope", SIWC_SCOPES.join(" ")],
		["resource", SIWC_RESOURCE],
		["state", state],
		["nonce", randomBytes(32).toString("base64url")],
		["code_challenge_method", "S256"],
		["code_challenge", createHash("sha256").update(verifier).digest("base64url")],
	];
	if (asked.enablePlan === true && siwcEnablePlan(saved)) pairs.push(["prompt", "consent"]);
	return { url: `${SIWC_AUTHORIZATION_ENDPOINT}?${form(pairs)}`, verifier, state, pairs };
}

// The owner's browser: one request to the authorization endpoint, and where it is sent back.
async function browse(attempt: Attempt): Promise<URLSearchParams> {
	const response = await fake.fetch(attempt.url, { redirect: "manual" });
	expect(response.status).toBe(302);
	const location = new URL(response.headers.get("location") ?? "");
	expect(`${location.origin}${location.pathname}`).toBe(CALLBACK);
	expect(location.searchParams.get("state")).toBe(attempt.state);
	return location.searchParams;
}

async function callbackOf(
	hub: Hub,
	saved: SiwcRegistration | undefined,
	asked: Asked = {},
): Promise<Called> {
	const hostId = hostIdOf(hub);
	const attempt = authorize(hostId, saved, asked);
	const callback = await browse(attempt);
	const clientId = siwcCallbackClient(saved, callback.get("client_id") ?? undefined);
	return { hostId, clientId, code: callback.get("code") ?? "", attempt };
}

const redeem = (called: Called, tokenEndpoint: string = SIWC_AUTH_ENDPOINTS.token) =>
	front.net(() =>
		siwcTokenRequest(
			tokenEndpoint,
			{
				grantType: "authorization_code",
				clientId: called.clientId,
				code: called.code,
				codeVerifier: called.attempt.verifier,
				redirectUri: CALLBACK,
			},
			base(),
		),
	);
const refresh = (clientId: string, refreshToken: string) =>
	front.net(() =>
		siwcTokenRequest(
			SIWC_AUTH_ENDPOINTS.token,
			{ grantType: "refresh_token", clientId, refreshToken },
			base(),
		),
	);

// The identity as the ID token states it; only decoded here, since its checks belong to the flow.
function identityOf(answer: SiwcTokenAnswer): SiwcIdentity {
	const part = (answer.idToken ?? "").split(".")[1] ?? "";
	const payload = JSON.parse(Buffer.from(part, "base64url").toString()) as {
		readonly sub: string;
		readonly email?: string;
	};
	expect(payload.sub).toBe(fake.authorizations().at(-1)?.subject);
	return payload.email === undefined
		? { subject: payload.sub }
		: { subject: payload.sub, email: payload.email };
}

async function exchange(
	hub: Hub,
	saved: SiwcRegistration | undefined,
	asked: Asked = {},
): Promise<Exchange> {
	const called = await callbackOf(hub, saved, asked);
	const endpoints = await front.net(() => discoverSiwc(base()));
	const answer = await redeem(called, endpoints.token);
	return { ...called, endpoints, answer, identity: identityOf(answer) };
}

function grantOf(instance: string, made: Exchange, overrides: Partial<SiwcGrant> = {}): SiwcGrant {
	return {
		instance,
		hostId: made.hostId,
		clientId: made.clientId,
		identity: made.identity,
		idTokenHint: made.answer.idToken ?? "",
		actor: CLI,
		endpoints: made.endpoints,
		answer: made.answer,
		...overrides,
	};
}

const keep = (hub: Hub, sink: SiwcTokenSink, grant: unknown): SiwcRegistration =>
	hub.store.write((tx) => keepSiwcGrant(tx, sink, grant as SiwcGrant));

async function signIn(
	hub: Hub,
	instance: string,
	sink: SiwcTokenSink,
	asked: Asked = {},
): Promise<{ readonly made: Exchange; readonly row: SiwcRegistration }> {
	const made = await exchange(hub, rowOf(hub, instance), asked);
	return { made, row: keep(hub, sink, grantOf(instance, made)) };
}

// A signed-in instance whose client the issuer then refused: removed, refused, dropped.
async function afterDrop(hub: Hub, instance: string, sink: Sink) {
	const first = await signIn(hub, instance, sink);
	expect(fake.removeClient(first.made.clientId)).toBe(true);
	const called = await callbackOf(hub, first.row);
	const error = await refusal(redeem(called));
	problems.push("token: client_id");
	expect(drop(hub, instance, first.made.clientId)).toBe(true);
	return { first, error, dropped: rowOf(hub, instance) };
}

// Every refusal in this file passes here: no token, code, client, account or URL in the error.
function checked(outcome: unknown): SiwcAuthError {
	if (!(outcome instanceof SiwcAuthError)) throw new Error("DYTEST: expected a refusal");
	const issued = fake.issued();
	const kept = [
		...issued.codes,
		...issued.accessTokens,
		...issued.refreshTokens,
		...issued.idTokens,
		...fake.clients().map((client) => client.clientId),
		...[SIWC_AUTH_ACCOUNT, OTHER].flatMap(({ subject, email }) => [subject, email ?? subject]),
		"http",
		"@",
	];
	const said = outcome.facts.detail === undefined ? "" : ` (${outcome.facts.detail})`;
	const shown = [outcome.message, JSON.stringify(outcome), JSON.stringify(Object.values(outcome))];
	expect(outcome.message).toBe(`siwc auth: ${outcome.code}${said}`);
	expect(Object.keys(outcome.facts).filter((key) => !FACTS.includes(key))).toEqual([]);
	expect(Object.keys(outcome).toSorted()).toEqual(["code", "facts", "name"]);
	expect(outcome.cause).toBeUndefined();
	expect(kept.filter((value) => shown.some((text) => text.includes(value)))).toEqual([]);
	raised += 1;
	return outcome;
}

function thrown(work: () => unknown): SiwcAuthError {
	try {
		work();
	} catch (error) {
		return checked(error);
	}
	return checked(undefined);
}

async function refusal(work: Promise<unknown>): Promise<SiwcAuthError> {
	return checked(
		await work.then(
			() => undefined,
			(error: unknown) => error,
		),
	);
}

function tripwire(name: string): () => never {
	return () => {
		tripped.push(name);
		throw new Error(`DYTEST tripwire: ${name}`);
	};
}

// A process warning reaches stderr like a log, so it trips the same way.
const warned = (): void => {
	tripped.push("process warning");
};

beforeAll(() => {
	requireLoopbackNetworkGuard();
	const lookup = dns.lookup;
	vi.spyOn(globalThis, "fetch").mockImplementation(tripwire("fetch"));
	vi.spyOn(Resolver.prototype, "resolve4").mockImplementation(tripwire("resolve4"));
	vi.spyOn(Resolver.prototype, "resolve6").mockImplementation(tripwire("resolve6"));
	vi.spyOn(dns.promises, "lookup").mockImplementation(tripwire("dns.promises.lookup"));
	// Binding the front to 127.0.0.1 looks up that literal, which asks no resolver.
	vi.spyOn(dns, "lookup").mockImplementation(((...args: unknown[]) =>
		typeof args[0] === "string" && isIP(args[0]) !== 0
			? Reflect.apply(lookup, dns, args)
			: tripwire("dns.lookup")()) as never);
	// Vitest clears every spy's calls before each case, so a log is noted where afterAll sees it.
	for (const method of consoles)
		vi.spyOn(console, method).mockImplementation(() => {
			tripped.push(`console.${method}`);
		});
	// A write to the hub's own output streams trips too, under whatever name the code holds them.
	for (const [name, stream] of streams)
		vi.spyOn(stream, "write").mockImplementation(() => {
			tripped.push(`process.${name}.write`);
			return true;
		});
	process.on("warning", warned);
});

afterAll(() => {
	process.off("warning", warned);
	vi.restoreAllMocks();
	expect(tripped).toEqual([]);
});

beforeEach(async () => {
	now = START;
	problems = [];
	fake = createSiwcAuthFake({ clock: { now: () => now } });
	front = await startSiwcAuthFront({ fake });
});

afterEach(async () => {
	try {
		expect(fake.problems()).toEqual(problems);
		// Every request went to the front through one resolve and one dial of the pin.
		const sent = front.requests.length;
		expect(front.resolved).toEqual(Array.from({ length: sent }, () => "auth.openai.com"));
		expect(front.dialed).toEqual(Array.from({ length: sent }, () => PIN));
		expect(front.connections()).toBe(sent);
	} finally {
		await front.close();
		for (const hub of hubs.splice(0)) {
			hub.store.close();
			hub.key.destroy();
			rmSync(hub.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}
});

it("The host ID is made once", async () => {
	const hub = await openHub();
	expect(tables(hub)).toEqual([[], [], []]);
	expect(hub.store.read((db) => readSiwcHostId(db))).toBeUndefined();
	const first = hostIdOf(hub);
	expect(hostIdOf(hub)).toBe(first);
	expect(hub.store.read((db) => readSiwcHostId(db))).toBe(first);
	expect(first).toHaveLength(45);
	expect(first).toMatch(
		/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
	);
	expect(isSiwcHostId(first)).toBe(true);
	expect(tables(hub)).toEqual([[{ singleton: 1, host_id: first }], [], []]);
});

it("Acceptance: the first authorization request carries the host ID", async () => {
	const hub = await openHub();
	const hostId = hostIdOf(hub);
	const attempt = authorize(hostId, undefined, { enablePlan: true });
	const first = [...REGISTERING, ["ext_agent_host_id", hostId]];
	expect(attempt.pairs.slice(0, 3)).toEqual(first);
	for (const name of ["id_token_hint", "login_hint", "prompt"])
		expect(names(attempt.pairs)).not.toContain(name);
	const callback = await browse(attempt);
	expect(fake.authorizations()).toHaveLength(1);
	expect(fake.authorizations()[0]?.query.startsWith(`${new URLSearchParams(first)}&`)).toBe(true);
	expect(fake.clients()).toEqual([
		expect.objectContaining({ clientId: callback.get("client_id"), hostId, nameHint: "DraftYak" }),
	]);
	expect(front.requests).toEqual([]);
});

it("Acceptance: the ID survives a hub restart", async () => {
	const hub = await openHub();
	const hostId = hostIdOf(hub);
	await reopen(hub);
	expect(hub.store.read((db) => readSiwcHostId(db))).toBe(hostId);
	expect(hostIdOf(hub)).toBe(hostId);
	const attempt = authorize(hostId, undefined);
	expect(attempt.pairs[2]).toEqual(["ext_agent_host_id", hostId]);
	await browse(attempt);
	expect(fake.clients().map((client) => client.hostId)).toEqual([hostId]);
});

it("Acceptance: a second hub gets a different ID", async () => {
	const [first, second, third] = [await openHub(), await openHub(), await openHub()];
	const [firstId, secondId] = [hostIdOf(first), hostIdOf(second)];
	expect(isSiwcHostId(secondId)).toBe(true);
	expect(secondId).not.toBe(firstId);
	// The random digits differ at both ends, so no counter or clock makes the IDs.
	const ids = [firstId, secondId, hostIdOf(third)];
	for (const digits of [(id: string) => id.slice(9, 17), (id: string) => id.slice(-8)])
		expect(new Set(ids.map(digits)).size).toBe(ids.length);
	// The 16-bit second group may repeat by chance, but not on every hub.
	expect(new Set(ids.map((id) => id.slice(18, 22))).size).toBeGreaterThan(1);
	const { row } = await signIn(second, ulid(), memorySink());
	expect(row.hostId).toBe(secondId);
	expect(fake.clients().map((client) => client.hostId)).toEqual([secondId]);
	expect(fake.authorizations()[0]?.query).toContain(encodeURIComponent(secondId));
	expect(rowsOf(first)).toEqual([]);
	expect(hostIdOf(first)).toBe(firstId);
});

it("The schema keeps the host ID fixed", async () => {
	const hub = await openHub();
	const hostId = hostIdOf(hub);
	const other = `urn:uuid:${randomUUID()}`;
	const changes: readonly (readonly [string, readonly string[]])[] = [
		["UPDATE main.siwc_host SET host_id = ?", [other]],
		["DELETE FROM main.siwc_host", []],
		["INSERT OR REPLACE INTO main.siwc_host(singleton, host_id) VALUES(1, ?)", [other]],
	];
	for (const [sql, bindings] of changes) {
		expect(() => hub.store.write((tx) => tx.run(sql, bindings))).toThrow("The host ID is fixed");
		expect(hub.store.read((db) => readSiwcHostId(db))).toBe(hostId);
	}
	const second = "INSERT INTO main.siwc_host(singleton, host_id) VALUES(2, ?)";
	expect(() => hub.store.write((tx) => tx.run(second, [other]))).toThrow();
	expect(tables(hub)).toEqual([[{ singleton: 1, host_id: hostId }], [], []]);
	const fresh = await openHub();
	const valid = "urn:uuid:5f0c6f9e-1d2b-4c3a-8e4f-0a1b2c3d4e5f";
	const insert = (mark: string): string =>
		`INSERT INTO main.siwc_host(singleton, host_id) VALUES(1, ${mark})`;
	const refused = [
		valid.toUpperCase().replace("URN:UUID:", "urn:uuid:"),
		valid.replace("-4c3a-", "-1c3a-"),
		valid.replace("-8e4f-", "-ce4f-"),
		`urn:ietf:params:oauth:jwk-thumbprint:sha-256:${"A".repeat(43)}`,
		`did:key:z${"6Mk".padEnd(36, "a")}`,
		valid.slice(0, -1),
		`${valid}0`,
		"",
	];
	expect(isSiwcHostId(valid)).toBe(true);
	for (const value of refused) {
		expect(() => fresh.store.write((tx) => tx.run(insert("?"), [value]))).toThrow();
		expect(isSiwcHostId(value)).toBe(false);
	}
	// A NUL ends what length() and GLOB read, so a valid ID before one passes both, as text or as
	// bytes that CAST makes text. Only the CHECK keeps such an ID from the host-ID read.
	for (const value of [`${valid}${NUL}`, `${valid}${NUL}0`]) {
		for (const [mark, binding] of bound(value))
			expect(() => fresh.store.write((tx) => tx.run(insert(mark), [binding]))).toThrow(
				"CHECK constraint failed",
			);
		expect(isSiwcHostId(value)).toBe(false);
	}
	expect(tables(fresh)).toEqual([[], [], []]);
	expect(fresh.store.read((db) => readSiwcHostId(db))).toBeUndefined();
	fresh.store.write((tx) => tx.run(insert("CAST(? AS TEXT)"), [Buffer.from(valid)]));
	expect(fresh.store.read((db) => readSiwcHostId(db))).toBe(valid);
	for (const value of [7, null, undefined, [valid], { hostId: valid }])
		expect(isSiwcHostId(value)).toBe(false);
});

it("An outright decline", async () => {
	const hub = await openHub();
	fake.enqueueConsent({ kind: "decline" });
	const callback = await browse(authorize(hostIdOf(hub), undefined));
	expect([...callback.keys()].toSorted()).toEqual(["error", "state"]);
	expect(callback.get("error")).toBe("access_denied");
	expect(fake.clients()).toEqual([]);
	expect(rowsOf(hub)).toEqual([]);
	expect(endpointsOf(hub)).toBeUndefined();
	expect(front.requests).toEqual([]);
});

it("Acceptance: a decline with no refresh token", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_IDENTITY_ONLY });
	const made = await exchange(hub, undefined);
	expect(made.answer.scopes).toEqual(["openid", "profile", "email"]);
	expect("refreshToken" in made.answer).toBe(false);
	const row = keep(hub, sink, grantOf(instance, made));
	expect(row).toEqual({
		instance,
		issuer: SIWC_ISSUER,
		hostId: made.hostId,
		clientId: made.clientId,
		subject: SIWC_AUTH_ACCOUNT.subject,
		account: SIWC_AUTH_ACCOUNT.email,
		planUsage: "off",
		signIn: "declined",
		notice: null,
		credential: sink.references[0],
		refreshUnanswered: false,
	});
	expect(Object.isFrozen(row)).toBe(true);
	expect(rowOf(hub, instance)).toEqual(row);
	expect(sink.kept).toEqual([
		{
			instance,
			clientId: made.clientId,
			credential: null,
			idTokenHint: made.answer.idToken,
			actor: CLI,
			tokens: null,
		},
	]);
	expect(fake.clients().map((client) => client.clientId)).toEqual([made.clientId]);
	expect(everyValue(hub)).toContain(made.clientId);
	expect(everyValue(hub)).not.toContain(made.answer.accessToken);
});

it("The plan scope without a refresh token", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	fake.enqueueConsent({ kind: "withhold", scopes: ["offline_access"] });
	const made = await exchange(hub, undefined);
	const row = keep(hub, sink, grantOf(instance, made, { actor: { kind: "hub", id: null } }));
	expect(made.answer.scopes).toContain(SIWC_PLAN_SCOPE);
	expect("refreshToken" in made.answer).toBe(false);
	expect(row).toMatchObject({ signIn: "declined", planUsage: "off", clientId: made.clientId });
	expect(sink.kept.map((entry) => [entry.tokens, entry.actor])).toEqual([
		[null, { kind: "hub", id: null }],
	]);
	expect(everyValue(hub)).not.toContain(made.answer.accessToken);
});

it("Acceptance: a no-plan grant with a refresh token", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
	const { made, row } = await signIn(hub, instance, sink);
	expect(sink.kept[0]?.tokens).toMatchObject({
		accessToken: made.answer.accessToken,
		refreshToken: made.answer.refreshToken,
		scopes: SIWC_SCOPES.filter((scope) => scope !== SIWC_PLAN_SCOPE),
	});
	expect(made.answer.refreshToken).toMatch(/^DYTEST-auth-refresh-\d{6}$/);
	expect(row).toMatchObject({ signIn: "signed-in", planUsage: "off" });
	expect(rowOf(hub, instance)).toEqual(row);
});

it("A grant whose answer names no scope keeps plan usage off", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	fake.enqueueTokenAnswer({ change: "no-scope" });
	const { made, row } = await signIn(hub, instance, sink);
	expect("scopes" in made.answer).toBe(false);
	expect(made.answer.refreshToken).toMatch(/^DYTEST-auth-refresh-\d{6}$/);
	expect(row).toMatchObject({ signIn: "signed-in", planUsage: "off" });
	expect(sink.kept[0]?.tokens).toMatchObject({
		accessToken: made.answer.accessToken,
		refreshToken: made.answer.refreshToken,
		scopes: [],
	});
	expect(rowOf(hub, instance)).toEqual(row);
});

it("The full grant", async () => {
	const [hub, sink, instance, device] = [await openHub(), memorySink(), ulid(), ulid()];
	const made = await exchange(hub, undefined);
	const actor = siwcActor({ device, approvedAt: START, subject: {} }) ?? CLI;
	const row = keep(hub, sink, grantOf(instance, made, { actor }));
	expect(sink.kept[0]?.actor).toEqual({ kind: "device", id: device });
	expect(row).toMatchObject({
		signIn: "signed-in",
		planUsage: "on",
		account: SIWC_AUTH_ACCOUNT.email,
		credential: sink.references[0],
	});
	const { answer } = made;
	expect(sink.kept[0]?.tokens).toEqual({
		accessToken: answer.accessToken,
		refreshToken: answer.refreshToken,
		scopes: SIWC_SCOPES,
		expiresAt: START + HOUR_MS,
		earliestRefreshAt: START + HOUR_MS - 360_000,
		savedAt: START,
	});
	expect([answer.receivedAt, answer.expiresIn]).toEqual([START, 3_600]);
	expect(Object.isFrozen(sink.kept[0]) && Object.isFrozen(sink.kept[0]?.tokens)).toBe(true);
});

it("One account rule", async () => {
	const mixed = "DYTEST-Owner@Auth.Draftyak.Example";
	const lowered = "DYTEST-Owner@auth.draftyak.example";
	expect(normalizeSiwcAccount(mixed)).toBe(lowered);
	expect(normalizeSiwcAccount(lowered)).toBe(lowered);
	const refused = [
		`${"a".repeat(278)}@auth.draftyak.example`,
		"dytest owner@auth.draftyak.example",
		`dytest@b${U_UMLAUT}cher.example`,
		// An address whose local part isn't ASCII, which the table's account form leaves out.
		`dyt${E_DIAERESIS}st@auth.draftyak.example`,
		"dytest.auth.draftyak.example",
		"dytest@localhost",
		"",
		7,
		null,
		undefined,
		[lowered],
	];
	expect(String(refused[0])).toHaveLength(300);
	for (const value of refused) expect(normalizeSiwcAccount(value)).toBeNull();
	const [hub, sink, kept, bare] = [await openHub(), memorySink(), ulid(), ulid()];
	const first = await exchange(hub, undefined);
	const identity = { subject: first.identity.subject, email: mixed };
	const row = keep(hub, sink, grantOf(kept, first, { identity }));
	expect(row.account).toBe(lowered);
	expect(siwcRegistrationParams(first.hostId, row).at(-1)).toEqual(["login_hint", lowered]);
	const second = await exchange(hub, undefined);
	const without = keep(hub, sink, grantOf(bare, second, { identity: { subject: "DYTEST-bare" } }));
	expect(without.account).toBeNull();
	expect(names(siwcRegistrationParams(second.hostId, without))).toEqual([
		"client_id",
		"ext_agent_host_id",
	]);
	const odd = { subject: "DYTEST-odd", email: "DYTEST not an address" };
	expect(
		keep(hub, sink, grantOf(ulid(), await exchange(hub, undefined), { identity: odd })),
	).toMatchObject({
		subject: "DYTEST-odd",
		account: null,
	});
	// Such an address is kept as no account, so the next sign-in sends no login hint.
	const wide = { subject: "DYTEST-wide", email: `dyt${E_DIAERESIS}st@Auth.Draftyak.Example` };
	const third = await exchange(hub, undefined);
	const unhinted = keep(hub, sink, grantOf(ulid(), third, { identity: wide }));
	expect(unhinted.account).toBeNull();
	const attempt = authorize(third.hostId, unhinted);
	expect(names(attempt.pairs)).not.toContain("login_hint");
	expect((await browse(attempt)).has("code")).toBe(true);
});

it("A returning sign-in reuses the client", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	const first = await signIn(hub, instance, sink);
	const { hostId, clientId } = first.made;
	const hint = first.made.answer.idToken ?? "";
	const saved = set(hub, instance, {
		notice: "revoke-unconfirmed",
		refreshUnanswered: true,
		planUsage: "off",
	});
	expect(saved).toEqual({
		...first.row,
		notice: "revoke-unconfirmed",
		refreshUnanswered: true,
		planUsage: "off",
	});
	const pairs = siwcRegistrationParams(hostId, saved, { idTokenHint: hint });
	expect(pairs).toEqual([
		["client_id", clientId],
		["ext_agent_host_id", hostId],
		["id_token_hint", hint],
		["login_hint", SIWC_AUTH_ACCOUNT.email],
	]);
	expect(Object.isFrozen(pairs) && pairs.every((pair) => Object.isFrozen(pair))).toBe(true);
	const again = await exchange(hub, saved, { hints: { idTokenHint: hint } });
	expect(again.clientId).toBe(clientId);
	expect(fake.clients()).toHaveLength(1);
	expect(fake.authorizations().at(-1)).toMatchObject({
		outcome: "code",
		registered: false,
		consentShown: false,
		clientId,
	});
	const row = keep(hub, sink, grantOf(instance, again));
	expect(sink.kept[1]).toMatchObject({ credential: saved.credential, clientId });
	expect(row).toEqual(first.row);
	expect(rowsOf(hub)).toEqual([row]);
	const bare = { ...saved, account: null };
	expect(siwcRegistrationParams(hostId, bare)).toEqual(pairs.slice(0, 2));
	expect(siwcRegistrationParams(hostId, bare, {})).toEqual(pairs.slice(0, 2));
});

it("The prompt rule (siwcEnablePlan)", async () => {
	const [hub, sink] = [await openHub(), memorySink()];
	const hostId = hostIdOf(hub);
	const last = (saved: SiwcRegistration | undefined) =>
		authorize(hostId, saved, { enablePlan: true }).pairs.at(-1);
	const prompted = (saved: SiwcRegistration | undefined): boolean => {
		const enable = siwcEnablePlan(saved);
		expect(last(saved)?.[0]).toBe(enable ? "prompt" : "code_challenge");
		expect(names(authorize(hostId, saved).pairs)).not.toContain("prompt");
		return enable;
	};
	const [unplanned, declined, full, waiting] = [ulid(), ulid(), ulid(), ulid()];
	expect(prompted(undefined)).toBe(false);
	fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
	expect(prompted((await signIn(hub, unplanned, sink)).row)).toBe(true);
	expect(last(rowOf(hub, unplanned))).toEqual(["prompt", "consent"]);
	fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_IDENTITY_ONLY });
	const refusing = await signIn(hub, declined, sink);
	expect(prompted(refusing.row)).toBe(true);
	expect(prompted((await signIn(hub, full, sink)).row)).toBe(false);
	expect(drop(hub, declined, refusing.made.clientId)).toBe(true);
	expect(prompted(rowOf(hub, declined))).toBe(false);
	expect(prompted(set(hub, unplanned, { signIn: "signed-out" }))).toBe(false);
	const restore = {
		signIn: "signed-out",
		notice: "restored",
		credential: null,
		refreshUnanswered: false,
	} as const;
	expect(prompted(set(hub, full, restore))).toBe(false);
	fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
	expect(prompted((await signIn(hub, waiting, sink)).row)).toBe(true);
	expect(prompted(set(hub, waiting, { signIn: "reauth-required" }))).toBe(false);
});

it("A declined row whose client was dropped registers again", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_IDENTITY_ONLY });
	const first = await signIn(hub, instance, sink);
	const { hostId } = first.made;
	expect(drop(hub, instance, first.made.clientId)).toBe(true);
	const dropped = rowOf(hub, instance);
	expect(dropped).toEqual({ ...first.row, clientId: null });
	expect(siwcEnablePlan(dropped)).toBe(false);
	const hints = { idTokenHint: first.made.answer.idToken ?? "" };
	const registering = [...REGISTERING, ["ext_agent_host_id", hostId]];
	expect(siwcRegistrationParams(hostId, dropped, hints)).toEqual(registering);
	expect(names(authorize(hostId, dropped, { enablePlan: true, hints }).pairs)).not.toContain(
		"prompt",
	);
	const again = await exchange(hub, dropped, { enablePlan: true, hints });
	expect(again.attempt.pairs.slice(0, 3)).toEqual(registering);
	expect(fake.clients().map((client) => client.hostId)).toEqual([hostId, hostId]);
	expect(again.clientId).not.toBe(first.made.clientId);
	const row = keep(hub, sink, grantOf(instance, again));
	expect(row).toEqual({
		...first.row,
		clientId: again.clientId,
		signIn: "signed-in",
		planUsage: "on",
	});
});

it("A long hint is left out", () => {
	const hostId = `urn:uuid:${randomUUID()}`;
	const saved: SiwcRegistration = {
		instance: ulid(),
		issuer: SIWC_ISSUER,
		hostId,
		clientId: "oaiapp_DYTEST_saved",
		subject: SIWC_AUTH_ACCOUNT.subject,
		account: "dytest-owner@auth.draftyak.example",
		planUsage: "on",
		signIn: "signed-in",
		notice: null,
		credential: ulid(),
		refreshUnanswered: false,
	};
	const jws = (length: number): string => `${"a".repeat(length - 4)}.b.c`;
	const hinted = (idTokenHint: unknown): string[] =>
		names(siwcRegistrationParams(hostId, saved, { idTokenHint } as SiwcHints));
	expect(jws(4_096)).toHaveLength(4_096);
	expect(siwcRegistrationParams(hostId, saved, { idTokenHint: jws(4_096) })[2]).toEqual([
		"id_token_hint",
		jws(4_096),
	]);
	const left = [
		jws(4_097),
		`a"a.b.c`,
		`a${BACKSLASH}a.b.c`,
		"a.b",
		"a..c",
		"a.b.c.d",
		"a b.c.d",
		"",
		7,
	];
	for (const hint of left)
		expect(hinted(hint)).toEqual(["client_id", "ext_agent_host_id", "login_hint"]);
	expect(hinted(undefined)).toEqual(["client_id", "ext_agent_host_id", "login_hint"]);
	const hostile = [
		proxied({ idTokenHint: jws(40) }),
		accessor({ idTokenHint: jws(40) }, "idTokenHint"),
	];
	for (const hints of hostile)
		expect(names(siwcRegistrationParams(hostId, saved, hints))).not.toContain("id_token_hint");
	expect(front.requests).toEqual([]);
});

it("A saved registration is read once, in its forms", () => {
	const hostId = `urn:uuid:${randomUUID()}`;
	const saved: SiwcRegistration = {
		instance: ulid(),
		issuer: SIWC_ISSUER,
		hostId,
		clientId: "oaiapp_DYTEST_saved",
		subject: SIWC_AUTH_ACCOUNT.subject,
		account: "dytest-owner@auth.draftyak.example",
		planUsage: "off",
		signIn: "signed-in",
		notice: null,
		credential: ulid(),
		refreshUnanswered: false,
	};
	expect(names(siwcRegistrationParams(hostId, saved))).toEqual([
		"client_id",
		"ext_agent_host_id",
		"login_hint",
	]);
	expect(siwcEnablePlan(saved)).toBe(true);
	expect(siwcCallbackClient(saved, undefined)).toBe(saved.clientId);
	// A copy, a Proxy or an accessor that names the registration client would register again
	// without agent_name_hint; a value outside its form would reach the request.
	const refused: readonly unknown[] = [
		proxied(saved),
		accessor(saved, "clientId"),
		accessor(saved, "account"),
		{ ...saved, clientId: "dynamic_agent_client" },
		{ ...saved, clientId: "DYTEST client&a=b" },
		{ ...saved, account: 7 },
		{ ...saved, account: "" },
		{ ...saved, account: "x" },
		{ ...saved, account: "abc" },
		{ ...saved, account: "@ab" },
		{ ...saved, account: "@a@b" },
		{ ...saved, refreshUnanswered: 1 },
		{ ...saved, instance: undefined },
		{ ...saved, extra: 1 },
		Object.create(saved),
		[saved],
	];
	const unavailable = { detail: "registration unavailable" };
	for (const value of refused) {
		const row = value as SiwcRegistration;
		expect(thrown(() => siwcRegistrationParams(hostId, row)).facts).toEqual(unavailable);
		expect(thrown(() => siwcEnablePlan(row)).facts).toEqual(unavailable);
		expect(thrown(() => siwcCallbackClient(row, undefined)).facts).toEqual(unavailable);
	}
	expect(front.requests).toEqual([]);
});

it("A saved account is held to the table's form", async () => {
	const hub = await openHub();
	const hostId = hostIdOf(hub);
	const saved: SiwcRegistration = {
		instance: ulid(),
		issuer: SIWC_ISSUER,
		hostId,
		clientId: "oaiapp_DYTEST_account",
		subject: SIWC_AUTH_ACCOUNT.subject,
		account: null,
		planUsage: "off",
		signIn: "signed-in",
		notice: null,
		credential: ulid(),
		refreshUnanswered: false,
	};
	const columns =
		"instance_id issuer host_id client_id subject account plan_usage sign_in credential_id refresh_unanswered".split(
			" ",
		);
	// Bytes go in through CAST, which makes them text without checking that they are UTF-8.
	const placeholder = (account: string | Uint8Array): string =>
		typeof account === "string" ? "?" : "CAST(? AS TEXT)";
	const insert = (account: string | Uint8Array): string => {
		const marks = columns.map((column) => (column === "account" ? placeholder(account) : "?"));
		return `INSERT INTO main.siwc_registrations(${columns}) VALUES(${marks})`;
	};
	const values = (account: string | Uint8Array) => [
		ulid(),
		SIWC_ISSUER,
		hostId,
		saved.clientId,
		saved.subject,
		account,
		"off",
		"signed-in",
		saved.credential,
		0,
	];
	// Whether the table takes the account; the row is rolled back at once. Only the CHECK refuses.
	const stored = (account: string | Uint8Array): boolean => {
		try {
			return hub.store.write((tx) => {
				tx.run(insert(account), values(account));
				throw new Error("DYTEST taken");
			});
		} catch (error) {
			if (error instanceof Error && error.message === "DYTEST taken") return true;
			expect(String(error)).toContain("CHECK constraint failed");
			return false;
		}
	};
	// Whether a saved row that holds the account sends it as the login hint.
	const hinted = (account: string): boolean => {
		try {
			return siwcRegistrationParams(hostId, { ...saved, account }).at(-1)?.[1] === account;
		} catch (error) {
			expect(checked(error).facts).toEqual({ detail: "registration unavailable" });
			return false;
		}
	};
	// One form that SQLite and a decoded string read alike: 3 to 254 visible ASCII characters with a
	// first '@' after the first, so no NUL, space, control or character past ASCII anywhere.
	const astral = String.fromCodePoint(0x1d400);
	const accounts: readonly (readonly [string, boolean])[] = [
		["", false],
		["x", false],
		["@a", false],
		["a@", false],
		["abc", false],
		["@ab", false],
		// The first '@' counts, so a later one doesn't make up for a leading one.
		["@a@b", false],
		["a@b", true],
		["!@~", true],
		[`a@${"b".repeat(252)}`, true],
		[`a@${"b".repeat(253)}`, false],
		["a@b c", false],
		[`a@b${DEL}`, false],
		[`a@b${CRLF}X: y`, false],
		[`dyt${E_DIAERESIS}st@b`, false],
		[`a@${astral.repeat(252)}`, false],
		[`a@b${NUL}`, false],
		[`a@b${NUL}${"x".repeat(300)}`, false],
		[`abc${NUL}@`, false],
		[`ab${NUL}@cd`, false],
	];
	const outcomes = accounts.map(([account]) => [stored(account), hinted(account)]);
	expect(outcomes).toEqual(accounts.map(([, taken]) => [taken, taken]));
	// Text that isn't UTF-8, which only SQL writes: SQLite and the decoded string count it apart.
	const ascii = Buffer.from("a@b");
	const malformed = [
		"c080",
		"c080".repeat(126),
		"f0808080".repeat(63),
		"c3a980".repeat(126),
		"eda080".repeat(100),
		"80".repeat(252),
	].map((hex) => Buffer.concat([ascii, Buffer.from(hex, "hex")]));
	expect(stored(ascii)).toBe(true);
	const decoded = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
	expect(malformed.map((bytes) => [stored(bytes), hinted(decoded(bytes))])).toEqual(
		malformed.map(() => [false, false]),
	);
	// The reader takes back every account the table took, and no SQL write stores one it refuses.
	const taken = accounts.filter(([, take]) => take).map(([account]) => account);
	for (const account of taken) hub.store.write((tx) => tx.run(insert(account), values(account)));
	const left = accounts.filter(([, take]) => !take).map(([account]) => account);
	for (const account of [...left, ...malformed]) {
		const update = `UPDATE main.siwc_registrations SET account = ${placeholder(account)}`;
		expect(() => hub.store.write((tx) => tx.run(update, [account]))).toThrow(
			"CHECK constraint failed",
		);
	}
	expect(rowsOf(hub).map((row) => row.account)).toEqual(taken);
	expect(front.requests).toEqual([]);
});

it("A saved registration under another host ID", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	const made = await exchange(hub, undefined);
	const row = keep(hub, memorySink(), grantOf(ulid(), made));
	const [sent, before] = [front.requests.length, tables(hub)];
	const elsewhere = `urn:uuid:${randomUUID()}`;
	const differs = { detail: "host ID differs from the saved one" };
	const moved = { ...row, hostId: elsewhere };
	expect(thrown(() => siwcRegistrationParams(made.hostId, moved)).facts).toEqual(differs);
	expect(thrown(() => siwcRegistrationParams(elsewhere, row)).facts).toEqual(differs);
	const unavailable = thrown(() => siwcRegistrationParams("DYTEST-host", undefined));
	expect([unavailable.code, unavailable.facts]).toEqual([
		"SIGN_IN_FAILED",
		{ detail: "host ID unavailable" },
	]);
	const again = await exchange(hub, undefined);
	const refused = thrown(() => keep(hub, sink, grantOf(instance, again, { hostId: elsewhere })));
	expect([refused.code, refused.facts]).toEqual(["SIGN_IN_FAILED", differs]);
	expect(sink.kept).toEqual([]);
	expect(tables(hub)).toEqual(before);
	expect(front.requests).toHaveLength(sent + 2);
});

it("The callback-client rule", async () => {
	const incomplete = { detail: "registration incomplete" };
	for (const value of [undefined, "", "c".repeat(201), "DYTEST client", "dynamic_agent_client"])
		expect(thrown(() => siwcCallbackClient(undefined, value)).facts).toEqual(incomplete);
	expect(siwcCallbackClient(undefined, "c".repeat(200))).toBe("c".repeat(200));
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	const { made, row } = await signIn(hub, instance, sink);
	const { clientId } = made;
	expect(siwcCallbackClient(row, undefined)).toBe(clientId);
	expect(siwcCallbackClient(row, clientId)).toBe(clientId);
	fake.enqueueCallback({ kind: "name-client", clientId: "oaiapp_DYTEST_other" });
	const callback = await browse(authorize(made.hostId, row));
	const named = callback.get("client_id") ?? undefined;
	expect(named).toBe("oaiapp_DYTEST_other");
	const another = { detail: "the callback named another client" };
	expect(thrown(() => siwcCallbackClient(row, named)).facts).toEqual(another);
	expect(thrown(() => siwcCallbackClient(row, "")).facts).toEqual(another);
	const dropped = { ...row, clientId: null };
	expect(siwcCallbackClient(dropped, "oaiapp_DYTEST_other")).toBe("oaiapp_DYTEST_other");
	expect(thrown(() => siwcCallbackClient(dropped, undefined)).facts).toEqual(incomplete);
});

it("Another account on a returning sign-in", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	const { row } = await signIn(hub, instance, sink);
	fake.useAccount(OTHER);
	const again = await exchange(hub, row);
	expect(again.identity.subject).toBe(OTHER.subject);
	const refused = thrown(() => keep(hub, sink, grantOf(instance, again)));
	expect(refused.code).toBe("SIGN_IN_FAILED");
	expect(refused.facts).toEqual({ detail: "another ChatGPT account signed in" });
	expect(rowsOf(hub)).toEqual([row]);
	expect(sink.kept).toHaveLength(1);
});

it("A new client while one is saved", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	const { made, row } = await signIn(hub, instance, sink);
	const before = tables(hub);
	const registered = await exchange(hub, undefined);
	expect(registered.clientId).not.toBe(made.clientId);
	const refused = thrown(() => keep(hub, sink, grantOf(instance, registered)));
	expect(refused.code).toBe("SIGN_IN_FAILED");
	expect(refused.facts).toEqual({ detail: "the callback named another client" });
	expect(tables(hub)).toEqual(before);
	expect(rowsOf(hub)).toEqual([row]);
	expect(sink.kept).toHaveLength(1);
});

it("Keeping refuses hostile input and writes nothing first", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	const made = await exchange(hub, undefined);
	const grant = grantOf(instance, made);
	const hint = grant.idTokenHint;
	const before = tables(hub);
	const sinks: readonly (() => unknown)[] = [
		() => {
			throw new Error("DYTEST sink");
		},
		() => Promise.resolve(ulid()),
		() => "DYTEST-reference",
		() => undefined,
	];
	// Each sink reads the tables through the open transaction, so it sees what was written before it.
	const seen: unknown[] = [];
	for (const [at, answer] of sinks.entries()) {
		const failing: SiwcTokenSink = {
			keep(tx) {
				seen.push(TABLES.map((name) => tx.all(`SELECT * FROM main.${name} ORDER BY 1`)));
				return answer() as string;
			},
		};
		expect(() => keep(hub, failing, grant)).toThrow(at === 0 ? "DYTEST sink" : "credential");
		expect(tables(hub)).toEqual(before);
	}
	expect(seen).toEqual(sinks.map(() => before));
	const { subject } = made.identity;
	const refused: readonly unknown[] = [
		proxied(grant),
		accessor(grant, "clientId"),
		{ ...grant, tokens: null },
		{ ...grant, actor: undefined },
		{ ...grant, instance: "DYTEST-instance" },
		{ ...grant, hostId: "urn:uuid:DYTEST" },
		{ ...grant, clientId: "dynamic_agent_client" },
		{ ...grant, identity: { subject: "DYTEST user" } },
		{ ...grant, identity: { subject: "s".repeat(256) } },
		{ ...grant, identity: { subject, email: 7 } },
		{ ...grant, identity: { subject, name: "DYTEST" } },
		{ ...grant, identity: proxied({ subject }) },
		{ ...grant, idTokenHint: "DYTEST-hint" },
		{ ...grant, idTokenHint: `a"a.b.c` },
		{ ...grant, idTokenHint: `${"a".repeat(7_165)}.b.c` },
		{ ...grant, idTokenHint: `${hint}a` },
		{ ...grant, actor: { kind: "browser", id: ulid() } },
		{ ...grant, actor: { kind: "cli" } },
		{ ...grant, actor: { kind: "device", id: null } },
		{ ...grant, actor: { kind: "cli", id: null, approvedAt: START } },
		{ ...grant, endpoints: { ...made.endpoints, token: "https://elsewhere.draftyak.example/t" } },
		{ ...grant, endpoints: { ...made.endpoints, discovery: SIWC_AUTH_ENDPOINTS.discovery } },
		...["token", "revocation", "jwks"].map((name) => ({
			...grant,
			endpoints: { ...made.endpoints, [name]: `${ORIGIN}/` },
		})),
		{ ...grant, answer: { ...made.answer } },
		{ ...grant, answer: { ...made.answer, extra: 1 } },
		{ ...grant, answer: { ...made.answer, expiresIn: 0 } },
		{ ...grant, answer: { ...made.answer, scopes: ["openid", "openid"] } },
	];
	for (const value of refused) {
		const error = thrown(() => keep(hub, sink, value));
		expect([error.code, error.facts]).toEqual(["SIGN_IN_FAILED", { detail: "grant refused" }]);
		expect(tables(hub)).toEqual(before);
	}
	expect(sink.kept).toEqual([]);
	const other = await signIn(hub, ulid(), sink);
	const renewed = await refresh(other.made.clientId, other.made.answer.refreshToken ?? "");
	expect(renewed.idToken).toMatch(JWS);
	const reused = { ...grantOf(ulid(), other.made), answer: renewed, idTokenHint: renewed.idToken };
	const error = thrown(() => keep(hub, sink, reused));
	expect([error.code, error.facts]).toEqual(["SIGN_IN_FAILED", { detail: "grant refused" }]);
	expect(sink.kept).toHaveLength(1);
	expect(rowsOf(hub)).toEqual([other.row]);
	expect(keep(hub, sink, grant)).toMatchObject({ instance, signIn: "signed-in" });
});

it("Stored endpoints", async () => {
	const [hub, sink] = [await openHub(), memorySink()];
	expect(endpointsOf(hub)).toBeUndefined();
	const first = await signIn(hub, ulid(), sink);
	expect(endpointsOf(hub)).toEqual(first.made.endpoints);
	expect(Object.isFrozen(endpointsOf(hub))).toBe(true);
	const revocation = `${ORIGIN}/DYTEST-revoke`;
	fake.enqueueDiscovery({ kind: "endpoint", field: "revocation_endpoint", url: revocation });
	const second = await signIn(hub, ulid(), sink);
	expect(second.made.endpoints).toEqual({ ...first.made.endpoints, revocation });
	expect(endpointsOf(hub)).toEqual(second.made.endpoints);
	const jwks = `${ORIGIN}/DYTEST-jwks`;
	fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_IDENTITY_ONLY });
	fake.enqueueDiscovery({ kind: "endpoint", field: "jwks_uri", url: jwks });
	const third = await signIn(hub, ulid(), sink);
	expect(third.row.signIn).toBe("declined");
	expect(endpointsOf(hub)).toEqual({ ...first.made.endpoints, jwks });
	const dotted = `${ORIGIN}/api/../token`;
	const update = "UPDATE main.siwc_endpoints SET token_endpoint = ?";
	expect(hub.store.write((tx) => tx.run(update, [dotted])).changes).toBe(1);
	expect(endpointsOf(hub)).toBeUndefined();
});

it("Stored endpoints serve refresh after a restart", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	const { made } = await signIn(hub, instance, sink);
	const held = sink.kept[0]?.tokens?.refreshToken ?? "";
	await reopen(hub);
	expect(fake.recorder.takeRequests().length).toBeGreaterThan(0);
	const endpoints = endpointsOf(hub);
	expect(endpoints).toEqual(made.endpoints);
	const answer = await front.net(() =>
		siwcTokenRequest(
			endpoints?.token ?? "",
			{ grantType: "refresh_token", clientId: made.clientId, refreshToken: held },
			base(),
		),
	);
	expect(answer.grantType).toBe("refresh_token");
	expect(answer.refreshToken).not.toBe(held);
	expect(fake.refreshGrant(held)?.state).toBe("used");
	expect(fake.refreshGrant(answer.refreshToken ?? "")?.state).toBe("current");
	expect(fake.recorder.takeRequests().map((entry) => entry.path)).toEqual([SIWC_AUTH_PATHS.token]);
});

it("The token request on a code exchange", async () => {
	const hub = await openHub();
	const made = await exchange(hub, undefined);
	expect(made.answer).toEqual({
		grantType: "authorization_code",
		accessToken: expect.stringMatching(/^DYTEST-auth-access-\d{6}$/),
		refreshToken: expect.stringMatching(/^DYTEST-auth-refresh-\d{6}$/),
		idToken: expect.stringMatching(JWS),
		scopes: SIWC_SCOPES,
		expiresIn: 3_600,
		expiresAt: START + HOUR_MS,
		earliestRefreshAt: START + HOUR_MS - 360_000,
		receivedAt: START,
		requestId: expect.stringMatching(REQUEST_ID),
	});
	expect(Object.isFrozen(made.answer) && Object.isFrozen(made.answer.scopes)).toBe(true);
	expect(fake.tokenRequests()).toHaveLength(1);
	expect(fake.tokenRequests()[0]?.form).toBe(
		form([
			["grant_type", "authorization_code"],
			["client_id", made.clientId],
			["code", made.code],
			["code_verifier", made.attempt.verifier],
			["redirect_uri", CALLBACK],
			["resource", SIWC_RESOURCE],
		]),
	);
	for (const change of [
		"no-access-token",
		"wrong-token-type",
		"no-expires-in",
		"no-tokens",
	] as const) {
		fake.enqueueTokenAnswer({ change });
		const error = await refusal(redeem(await callbackOf(hub, undefined)));
		expect(error.code).toBe("SIGN_IN_FAILED");
		expect(error.facts).toMatchObject({
			status: 200,
			detail: "token: answer incomplete",
			sent: true,
		});
		expect(takeSiwcStrayRefreshToken(error)).toBe(
			change === "no-tokens" ? undefined : fake.issued().refreshTokens.at(-1),
		);
	}
	fake.enqueueTokenAnswer({ change: "no-id-token" }, { change: "no-scope" });
	const bare = await redeem(await callbackOf(hub, undefined));
	expect(["idToken" in bare, "scopes" in bare]).toEqual([false, true]);
	const unscoped = await redeem(await callbackOf(hub, undefined));
	expect(["idToken" in unscoped, "scopes" in unscoped]).toEqual([true, false]);
	const pending = await callbackOf(hub, undefined);
	fake.enqueueTokenError({ error: "invalid_grant" });
	fake.faults.add({ kind: "rate-limit", retryAfter: 1, path: SIWC_AUTH_PATHS.token });
	fake.faults.add({ kind: "server-error", status: 503, path: SIWC_AUTH_PATHS.token });
	for (const status of [429, 503]) {
		const error = await refusal(redeem(pending));
		expect(error.code).toBe("UNAVAILABLE");
		expect(error.facts).toMatchObject({ status, detail: "status", sent: true });
	}
	const refused = await refusal(redeem(pending));
	expect(refused.code).toBe("SIGN_IN_FAILED");
	expect(refused.facts).toEqual({
		status: 400,
		apiCode: "invalid_grant",
		requestId: expect.stringMatching(REQUEST_ID),
		detail: "token: refused",
		sent: true,
	});
	const sent = front.requests.length;
	const malformed: readonly Partial<Called>[] = [
		{ clientId: "DYTEST client" },
		{ clientId: "dynamic_agent_client" },
		{ attempt: { ...pending.attempt, verifier: "v".repeat(42) } },
		{ attempt: { ...pending.attempt, verifier: "v".repeat(129) } },
		{ attempt: { ...pending.attempt, verifier: `${"v".repeat(42)}+` } },
		{ code: "" },
		{ code: "c".repeat(2_049) },
		{ code: "DYTEST code" },
	];
	for (const change of malformed) {
		const error = await refusal(redeem({ ...pending, ...change }));
		expect([error.code, error.facts]).toEqual(["SIGN_IN_FAILED", { detail: "call" }]);
	}
	// Another grant's member is refused, even with a value that grant would take.
	const exchanged = {
		grantType: "authorization_code",
		clientId: pending.clientId,
		code: pending.code,
		codeVerifier: pending.attempt.verifier,
		redirectUri: CALLBACK,
	};
	const renewing = {
		grantType: "refresh_token",
		clientId: pending.clientId,
		refreshToken: "DYTEST",
	};
	const crossed = [
		{ ...exchanged, refreshToken: "DYTEST" },
		{ ...renewing, code: pending.code },
		{ ...renewing, codeVerifier: pending.attempt.verifier },
		{ ...renewing, redirectUri: CALLBACK },
	];
	for (const call of crossed) {
		const error = await refusal(
			front.net(() => siwcTokenRequest(SIWC_AUTH_ENDPOINTS.token, call as SiwcTokenForm, base())),
		);
		expect([error.code, error.facts]).toEqual(["SIGN_IN_FAILED", { detail: "call" }]);
	}
	const redirects = [
		"http://localhost:1455/auth/callback",
		"http://127.0.0.1:0/auth/callback",
		"http://127.0.0.1:65536/auth/callback",
		"http://127.0.0.1:01455/auth/callback",
		"https://127.0.0.1:1455/auth/callback",
		"http://127.0.0.1:1455/auth/callback/",
	];
	for (const redirectUri of redirects) {
		const asked = { grantType: "authorization_code", clientId: pending.clientId, redirectUri };
		const call = { ...asked, code: pending.code, codeVerifier: pending.attempt.verifier };
		const error = await refusal(
			front.net(() => siwcTokenRequest(SIWC_AUTH_ENDPOINTS.token, call as SiwcTokenForm, base())),
		);
		expect([error.code, error.facts]).toEqual(["SIGN_IN_FAILED", { detail: "call" }]);
	}
	expect(front.requests).toHaveLength(sent);
	const longest: readonly Partial<Called>[] = [
		{ code: "c".repeat(2_048) },
		{ attempt: { ...pending.attempt, verifier: "v".repeat(128) } },
	];
	for (const change of longest) {
		front.answerNext(
			json({ access_token: "DYTEST-access", token_type: "Bearer", expires_in: 3_600 }),
		);
		expect((await redeem({ ...pending, ...change })).accessToken).toBe("DYTEST-access");
	}
	expect(front.requests).toHaveLength(sent + 2);
	// The callback may name any loopback port, the range's first and last included.
	for (const port of [1, 65_535]) {
		const redirectUri = `http://127.0.0.1:${port}/auth/callback`;
		const { clientId, code } = pending;
		const call: SiwcTokenForm = {
			grantType: "authorization_code",
			clientId,
			code,
			codeVerifier: pending.attempt.verifier,
			redirectUri,
		};
		front.answerNext(
			json({ access_token: "DYTEST-access", token_type: "Bearer", expires_in: 3_600 }),
		);
		const answer = await front.net(() => siwcTokenRequest(SIWC_AUTH_ENDPOINTS.token, call, base()));
		expect(answer.accessToken).toBe("DYTEST-access");
		expect(Buffer.from(front.requests.at(-1)?.body ?? []).toString()).toBe(
			form([
				["grant_type", "authorization_code"],
				["client_id", clientId],
				["code", code],
				["code_verifier", pending.attempt.verifier],
				["redirect_uri", redirectUri],
				["resource", SIWC_RESOURCE],
			]),
		);
	}
	expect(front.requests).toHaveLength(sent + 4);
	expect((await redeem(pending)).grantType).toBe("authorization_code");
});

it("The token request on a refresh", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	const { made } = await signIn(hub, instance, sink);
	const { clientId } = made;
	const old = sink.kept[0]?.tokens?.refreshToken ?? "";
	const rotated = await refresh(clientId, old);
	expect(rotated).toMatchObject({
		grantType: "refresh_token",
		scopes: SIWC_SCOPES,
		expiresIn: 3_600,
	});
	expect(rotated.accessToken).not.toBe(made.answer.accessToken);
	expect(rotated.refreshToken).toMatch(/^DYTEST-auth-refresh-\d{6}$/);
	expect(rotated.refreshToken).not.toBe(old);
	expect(fake.tokenRequests().at(-1)).toMatchObject({
		grantType: "refresh_token",
		status: 200,
		form: form([
			["grant_type", "refresh_token"],
			["client_id", clientId],
			["refresh_token", old],
			["resource", SIWC_RESOURCE],
		]),
	});
	const current = rotated.refreshToken ?? "";
	for (const error of UNUSABLE) {
		fake.enqueueTokenError({ error });
		const refused = await refusal(refresh(clientId, current));
		expect(refused.code).toBe("REAUTH_REQUIRED");
		expect(refused.facts).toMatchObject({ status: 400, apiCode: error, detail: "token: refused" });
		expect(refused.facts.sent).toBe(true);
		expect(takeSiwcStrayRefreshToken(refused)).toBeUndefined();
	}
	front.answerNext({ status: 400 });
	const bodiless = await refusal(refresh(clientId, current));
	expect([bodiless.code, bodiless.facts]).toEqual([
		"REAUTH_REQUIRED",
		{ status: 400, detail: "token: refused", sent: true },
	]);
	fake.faults.add({ kind: "rate-limit", retryAfter: 1, path: SIWC_AUTH_PATHS.token });
	fake.faults.add({ kind: "server-error", status: 503, path: SIWC_AUTH_PATHS.token });
	for (const status of [429, 503]) {
		const error = await refusal(refresh(clientId, current));
		expect(error.code).toBe("UNAVAILABLE");
		expect(error.facts).toMatchObject({ status, detail: "status", sent: true });
	}
	fake.enqueueTokenAnswer({ change: "no-refresh-token" });
	const unrotated = await refresh(clientId, current);
	expect("refreshToken" in unrotated).toBe(false);
	expect(siwcPlanUsage(unrotated.scopes)).toBe("on");
	fake.enqueueTokenAnswer({ change: "narrow-scopes" });
	const narrowed = await refresh(clientId, current);
	expect(narrowed.scopes).toEqual(SIWC_SCOPES.filter((scope) => scope !== SIWC_PLAN_SCOPE));
	expect(siwcPlanUsage(narrowed.scopes)).toBe("off");
	expect([siwcPlanUsage(undefined), siwcPlanUsage([])]).toEqual(["off", "off"]);
	const sent = front.requests.length;
	for (const token of ["", `DYTEST"refresh`, `DYTEST${BACKSLASH}refresh`, "r".repeat(7_169)]) {
		const error = await refusal(refresh(clientId, token));
		expect([error.code, error.facts]).toEqual(["SIGN_IN_FAILED", { detail: "call" }]);
	}
	expect(front.requests).toHaveLength(sent);
	const reused = await refusal(refresh(clientId, old));
	problems.push("token: refresh_token");
	expect(reused.code).toBe("REAUTH_REQUIRED");
	expect(reused.facts).toMatchObject({
		status: 400,
		apiCode: "refresh_token_reused",
		detail: "token: refused",
		sent: true,
	});
});

it.each(["authorization_code", "refresh_token"] as const)(
	"Token answer shapes, on each grant: %s",
	async (grantType) => {
		const ended = grantType === "refresh_token" ? "REAUTH_REQUIRED" : "SIGN_IN_FAILED";
		const clientId = "oaiapp_DYTEST_shapes";
		const asked: SiwcTokenForm =
			grantType === "refresh_token"
				? { grantType, clientId, refreshToken: "DYTEST-held" }
				: {
						grantType,
						clientId,
						code: "DYTEST-code",
						codeVerifier: "v".repeat(43),
						redirectUri: CALLBACK,
					};
		const body = { access_token: "DYTEST-access", token_type: "Bearer", expires_in: 3_600 };
		const ask = (answer: SiwcAuthFrontAnswer): Promise<SiwcTokenAnswer> => {
			front.answerNext(answer);
			return front.net(() => siwcTokenRequest(SIWC_AUTH_ENDPOINTS.token, asked, base()));
		};
		const failing = async (
			answer: SiwcAuthFrontAnswer,
			code: string,
			facts: object,
		): Promise<void> => {
			const error = await refusal(ask(answer));
			const status = answer.status ?? 200;
			expect([error.code, error.facts]).toEqual([code, { status, ...facts, sent: true }]);
		};
		const incomplete = (answer: SiwcAuthFrontAnswer): Promise<void> =>
			failing(answer, ended, { detail: "token: answer incomplete" });
		const gzip = { "content-encoding": "gzip" };
		const longest = "t".repeat(7_168);
		const expiresAt = START + HOUR_MS;

		expect(await ask(json(body))).toEqual({
			grantType,
			accessToken: "DYTEST-access",
			expiresIn: 3_600,
			expiresAt,
			earliestRefreshAt: null,
			receivedAt: START,
		});
		for (const name of ["access_token", "refresh_token", "id_token"]) {
			const kept = await ask(json({ ...body, [name]: longest }));
			expect([kept.accessToken, kept.refreshToken, kept.idToken]).toContain(longest);
			await incomplete(json({ ...body, [name]: `${longest}t` }));
			await incomplete(json({ ...body, [name]: `DYTEST"token` }));
			await incomplete(json({ ...body, [name]: `DYTEST${BACKSLASH}token` }));
			await incomplete(json({ ...body, [name]: "DYTEST token" }));
			await incomplete(json({ ...body, [name]: "" }));
			await incomplete(json({ ...body, [name]: null }));
		}

		const scopes = Array.from({ length: 32 }, (_, at) => `s${at}`.padEnd(at === 0 ? 32 : 31, "x"));
		expect(scopes.join(" ")).toHaveLength(1_024);
		expect((await ask(json({ ...body, scope: scopes.join(" ") }))).scopes).toEqual(scopes);
		expect((await ask(json({ ...body, scope: "" }))).scopes).toEqual([]);
		expect("scopes" in (await ask(json(body)))).toBe(false);
		const refusedScopes = [
			Array.from({ length: 33 }, (_, at) => `s${at}`).join(" "),
			"openid openid",
			`${scopes.join(" ")}x`,
			" openid",
			"openid ",
			"openid  profile",
			`openid "profile"`,
			7,
			["openid"],
			null,
		];
		for (const scope of refusedScopes) await incomplete(json({ ...body, scope }));

		expect((await ask(json({ ...body, expires_in: 86_400 }))).expiresAt).toBe(START + 24 * HOUR_MS);
		for (const expires_in of [0, 86_401, 1.5, -1, "3600", null])
			await incomplete(json({ ...body, expires_in }));
		await incomplete(json({ access_token: "DYTEST-access", token_type: "Bearer" }));

		const seconds = expiresAt / 1_000;
		for (const earliest_refresh_at of [-1, 1.5, "1", seconds + 1, null, [0]])
			expect(await ask(json({ ...body, earliest_refresh_at }))).toMatchObject({
				earliestRefreshAt: null,
			});
		for (const earliest_refresh_at of [0, seconds])
			expect((await ask(json({ ...body, earliest_refresh_at }))).earliestRefreshAt).toBe(
				earliest_refresh_at * 1_000,
			);

		expect((await ask(json({ ...body, token_type: "BEARER" }))).accessToken).toBe("DYTEST-access");
		await incomplete(json({ ...body, token_type: "mac" }));
		await incomplete(json({ access_token: "DYTEST-access", expires_in: 3_600 }));
		await incomplete(json(body, 201));
		await incomplete(json([body]));
		await incomplete({
			status: 200,
			body: `{"access_token":"DYTEST-first",${JSON.stringify(body).slice(1)}`,
		});
		await incomplete({ status: 200, headers: gzip, body: JSON.stringify(body) });
		await incomplete({ status: 200, body: JSON.stringify({ ...body, padding: "p".repeat(MAX) }) });

		const refused = { detail: "token: refused" };
		await failing(json({ error: "DYTEST_unknown" }, 400), ended, {
			apiCode: "DYTEST_unknown",
			...refused,
		});
		await failing(json({ error: "DYTEST unknown" }, 400), ended, refused);
		await failing({ status: 400, headers: gzip, body: "{}" }, ended, refused);
		await failing({ status: 404, body: "DYTEST not found" }, ended, refused);
		for (const status of [400, 401]) {
			const named = { apiCode: "invalid_client", ...refused };
			await failing(json({ error: "invalid_client" }, status), "INVALID_CLIENT", named);
			await failing(json({ error: { code: "invalid_client" } }, status), "INVALID_CLIENT", named);
		}
		// The status decides the class: a 200 that names invalid_client is only incomplete.
		const unnamed = { apiCode: "invalid_client", detail: "token: answer incomplete" };
		await failing(json({ error: "invalid_client" }), ended, unnamed);
		await failing(json({ error: { code: "invalid_client" } }), ended, unnamed);
		await failing({ status: 503, headers: gzip, body: "{}" }, "UNAVAILABLE", { detail: "status" });
		await failing(json({ error: "invalid_client" }, 429), "UNAVAILABLE", {
			apiCode: "invalid_client",
			detail: "status",
		});
		// A 408 says the request never arrived whole, so nothing was used and it can be sent again.
		await failing({ status: 408 }, "UNAVAILABLE", { detail: "status" });
		await failing(json({ error: "invalid_client" }, 408), "UNAVAILABLE", {
			apiCode: "invalid_client",
			detail: "status",
		});
		expect(fake.tokenRequests()).toEqual([]);
	},
);

it.each([
	["authorization_code", "whole"],
	["authorization_code", "cut"],
	["refresh_token", "whole"],
	["refresh_token", "cut"],
] as const)(
	"A token answer that declares no length is a network failure: %s, %s",
	async (grantType, part) => {
		const clientId = "oaiapp_DYTEST_framing";
		const asked: SiwcTokenForm =
			grantType === "refresh_token"
				? { grantType, clientId, refreshToken: "DYTEST-held" }
				: {
						grantType,
						clientId,
						code: "DYTEST-code",
						codeVerifier: "v".repeat(43),
						redirectUri: CALLBACK,
					};
		const body = JSON.stringify({
			access_token: "DYTEST-access",
			refresh_token: "DYTEST-rotated",
			token_type: "Bearer",
			expires_in: 3_600,
		});
		// Only the connection's close ends this body, so a cut one reads like the whole one, and a
		// refresh keeps its tokens either way.
		const head = ["HTTP/1.1 200 OK", "content-type: application/json", "connection: close", CRLF];
		front.answerNext({ raw: `${head.join(CRLF)}${part === "whole" ? body : body.slice(0, 40)}` });
		const error = await refusal(
			front.net(() => siwcTokenRequest(SIWC_AUTH_ENDPOINTS.token, asked, base())),
		);
		expect([error.code, error.facts]).toEqual([
			"UNAVAILABLE",
			{ status: 200, detail: "network", sent: true },
		]);
		expect(takeSiwcStrayRefreshToken(error)).toBeUndefined();
		expect(fake.tokenRequests()).toEqual([]);
	},
);

it("The scope-list rule", () => {
	expect([SIWC_SCOPES_MAX, SIWC_SCOPE_MAX_BYTES]).toEqual([32, 1_024]);
	const scopes = Array.from({ length: 32 }, (_, at) => `s${at}`.padEnd(at === 0 ? 32 : 31, "x"));
	expect(scopes.join(" ")).toHaveLength(1_024);
	expect(isSiwcScopeList(scopes)).toBe(true);
	expect(isSiwcScopeList([])).toBe(true);
	// 32 distinct tokens again, now one byte over the limit once joined.
	const over = scopes.map((scope, at) => (at === 0 ? `${scope}x` : scope));
	expect(over.join(" ")).toHaveLength(1_025);
	const hidden = Object.defineProperty(["openid"], 0, { get: () => "openid", enumerable: true });
	const refused: readonly unknown[] = [
		over,
		Array.from({ length: 33 }, (_, at) => `s${at}`),
		["openid", "openid"],
		["open id"],
		[`"openid"`],
		[`openid${BACKSLASH}`],
		[""],
		[7],
		proxied(["openid"]),
		new Array<string>(1),
		hidden,
		"openid",
		null,
	];
	for (const value of refused) expect(isSiwcScopeList(value)).toBe(false);
	expect(front.requests).toEqual([]);
});

it("A stray refresh token is handed over once", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	const { made } = await signIn(hub, instance, sink);
	const { clientId } = made;
	const old = made.answer.refreshToken ?? "";
	fake.enqueueTokenAnswer({ change: "no-access-token", grantType: "refresh_token" });
	const error = await refusal(refresh(clientId, old));
	expect(error.code).toBe("REAUTH_REQUIRED");
	expect(error.facts).toMatchObject({
		status: 200,
		detail: "token: answer incomplete",
		sent: true,
	});
	const stray = fake.issued().refreshTokens.at(-1) ?? "";
	expect(stray).not.toBe(old);
	expect(fake.refreshGrant(stray)?.state).toBe("current");
	const shown = [
		error.message,
		error.stack,
		JSON.stringify(error),
		JSON.stringify(error.facts),
		JSON.stringify(Object.values(error)),
		inspect(error, { depth: 8, showHidden: true }),
	];
	expect(shown.filter((text) => text?.includes(stray))).toEqual([]);
	expect(takeSiwcStrayRefreshToken({ ...error })).toBeUndefined();
	expect(takeSiwcStrayRefreshToken(error)).toBe(stray);
	expect(takeSiwcStrayRefreshToken(error)).toBeUndefined();
	expect((await refresh(clientId, stray)).refreshToken).toMatch(/^DYTEST-auth-refresh-\d{6}$/);
	const carried = { refresh_token: "DYTEST-stray", token_type: "Bearer", expires_in: 3_600 };
	const exchanged: SiwcTokenForm = {
		grantType: "authorization_code",
		clientId,
		code: "DYTEST-code",
		codeVerifier: "v".repeat(43),
		redirectUri: CALLBACK,
	};
	front.answerNext(json(carried), json({ ...carried, error: "invalid_grant" }, 400));
	const incomplete = await refusal(
		front.net(() => siwcTokenRequest(SIWC_AUTH_ENDPOINTS.token, exchanged, base())),
	);
	expect(incomplete.facts.detail).toBe("token: answer incomplete");
	expect(takeSiwcStrayRefreshToken(incomplete)).toBe("DYTEST-stray");
	expect(takeSiwcStrayRefreshToken(incomplete)).toBeUndefined();
	const refused = await refusal(refresh(clientId, "DYTEST-held"));
	expect([refused.code, refused.facts.detail]).toEqual(["REAUTH_REQUIRED", "token: refused"]);
	expect(takeSiwcStrayRefreshToken(refused)).toBeUndefined();
	front.answerNext(json(carried));
	const second = await refusal(refresh(clientId, "DYTEST-held"));
	expect(takeSiwcStrayRefreshToken(second)).toBe("DYTEST-stray");
	for (const value of [new Error("DYTEST"), null, undefined, "DYTEST", 7, {}])
		expect(takeSiwcStrayRefreshToken(value)).toBeUndefined();
});

it("Acceptance: a refused client is never reused", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	const marks = () => [fake.authorizations().length, fake.tokenRequests().length] as const;
	const { first, error, dropped } = await afterDrop(hub, instance, sink);
	const { hostId, clientId: refusedClient } = first.made;
	expect(error.code).toBe("INVALID_CLIENT");
	expect(error.facts).toMatchObject({
		status: 401,
		apiCode: "invalid_client",
		detail: "token: refused",
		sent: true,
	});
	expect(fake.problems()).toEqual(["token: client_id"]);
	expect(dropped).toEqual({ ...first.row, clientId: null, signIn: "reauth-required" });
	expect(dropped?.credential).toBe(sink.references[0]);
	const [authorized, redeemed] = marks();
	const hints = { idTokenHint: first.made.answer.idToken ?? "" };
	// Asked to turn plan usage on, the dropped row still sends no prompt.
	const again = await exchange(hub, dropped, { enablePlan: true, hints });
	expect(again.attempt.pairs.slice(0, 3)).toEqual([...REGISTERING, ["ext_agent_host_id", hostId]]);
	for (const name of ["id_token_hint", "login_hint", "prompt"])
		expect(names(again.attempt.pairs)).not.toContain(name);
	expect(fake.clients().map((client) => [client.hostId, client.removed])).toEqual([
		[hostId, true],
		[hostId, false],
	]);
	keep(hub, sink, grantOf(instance, again));
	await exchange(hub, rowOf(hub, instance), { hints });
	expect(marks()).toEqual([authorized + 2, redeemed + 2]);
	for (const entry of fake.authorizations().slice(authorized))
		expect(entry.query).not.toContain(refusedClient);
	for (const entry of fake.tokenRequests().slice(redeemed))
		expect(entry.form ?? "").not.toContain(refusedClient);
});

it("The client issued after the drop is taken for the saved subject", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	const { first, dropped } = await afterDrop(hub, instance, sink);
	const again = await exchange(hub, dropped);
	const row = keep(hub, sink, grantOf(instance, again));
	expect(again.clientId).not.toBe(first.made.clientId);
	expect(row).toEqual({ ...first.row, clientId: again.clientId });
	expect(rowOf(hub, instance)).toEqual(row);
	expect(sink.kept[1]).toMatchObject({
		clientId: again.clientId,
		credential: first.row.credential,
	});
});

it("Another subject with the newly issued client", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	const { first, dropped } = await afterDrop(hub, instance, sink);
	fake.useAccount(OTHER);
	const again = await exchange(hub, dropped);
	expect(again.identity.subject).toBe(OTHER.subject);
	const refused = thrown(() => keep(hub, sink, grantOf(instance, again)));
	expect(refused.facts).toEqual({ detail: "another ChatGPT account signed in" });
	expect(rowOf(hub, instance)).toEqual(dropped);
	expect(dropped).toMatchObject({ clientId: null, subject: first.row.subject });
	expect(sink.kept).toHaveLength(1);
});

it("The drop changes only its own client", async () => {
	const [hub, sink] = [await openHub(), memorySink()];
	const [kept, declined, out] = [ulid(), ulid(), ulid()];
	const first = await signIn(hub, kept, sink);
	const before = tables(hub);
	expect(drop(hub, kept, "oaiapp_DYTEST_other")).toBe(false);
	expect(drop(hub, ulid(), first.made.clientId)).toBe(false);
	expect(drop(hub, 7 as never, first.made.clientId)).toBe(false);
	expect(drop(hub, kept, null as never)).toBe(false);
	expect(tables(hub)).toEqual(before);
	expect(drop(hub, kept, first.made.clientId)).toBe(true);
	const dropped = tables(hub);
	expect(drop(hub, kept, first.made.clientId)).toBe(false);
	expect(tables(hub)).toEqual(dropped);
	fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_IDENTITY_ONLY });
	const second = await signIn(hub, declined, sink);
	expect(drop(hub, declined, second.made.clientId)).toBe(true);
	expect(rowOf(hub, declined)).toEqual({ ...second.row, clientId: null });
	const third = await signIn(hub, out, sink);
	const signedOut = set(hub, out, { signIn: "signed-out" });
	expect(drop(hub, out, third.made.clientId)).toBe(true);
	expect(rowOf(hub, out)).toEqual({ ...signedOut, clientId: null });
	expect(rowOf(hub, kept)).toEqual({ ...first.row, clientId: null, signIn: "reauth-required" });
});

it("A refresh refused with invalid_client", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	const { made } = await signIn(hub, instance, sink);
	expect(fake.removeClient(made.clientId)).toBe(true);
	const error = await refusal(refresh(made.clientId, sink.kept[0]?.tokens?.refreshToken ?? ""));
	problems.push("token: client_id");
	expect(error.code).toBe("INVALID_CLIENT");
	expect(error.facts).toEqual({
		status: 401,
		apiCode: "invalid_client",
		requestId: expect.stringMatching(REQUEST_ID),
		detail: "token: refused",
		sent: true,
	});
	expect(takeSiwcStrayRefreshToken(error)).toBeUndefined();
});

it("State updates", async () => {
	const [hub, sink] = [await openHub(), memorySink()];
	expect(rowsOf(hub)).toEqual([]);
	// The first to sign in has the highest ID, so the list's order is the IDs', not the rows'.
	const [second, third, fourth, fifth, first] = [ulid(), ulid(), ulid(), ulid(), ulid()];
	const refused = (instance: string, change: unknown): void => {
		const [before, kept] = [tables(hub), sink.kept.length];
		const error = thrown(() => set(hub, instance, change as SiwcStateChange));
		expect([error.code, error.facts]).toEqual([
			"SIGN_IN_FAILED",
			{ detail: "state change refused" },
		]);
		expect([tables(hub), sink.kept.length]).toEqual([before, kept]);
	};

	const { row } = await signIn(hub, first, sink);
	expect(set(hub, first, { refreshUnanswered: true })).toEqual({ ...row, refreshUnanswered: true });
	const out = { ...row, signIn: "signed-out", planUsage: "off", refreshUnanswered: true };
	expect(set(hub, first, { signIn: "signed-out" })).toEqual(out);
	expect(set(hub, first, { refreshUnanswered: false })).toEqual({
		...out,
		refreshUnanswered: false,
	});
	refused(first, { signIn: "reauth-required" });

	const held = (await signIn(hub, second, sink)).row;
	refused(second, { credential: null });
	refused(second, { credential: null, signIn: "reauth-required" });
	const moved = ulid();
	expect(set(hub, second, { credential: moved })).toEqual({ ...held, credential: moved });
	const disconnecting = set(hub, second, { signIn: "signed-out", notice: "revoke-unconfirmed" });
	expect(disconnecting).toEqual({
		...held,
		credential: moved,
		signIn: "signed-out",
		planUsage: "off",
		notice: "revoke-unconfirmed",
	});
	expect(set(hub, second, { credential: null, refreshUnanswered: false })).toEqual({
		...disconnecting,
		credential: null,
	});
	const together = (await signIn(hub, third, sink)).row;
	expect(set(hub, third, { signIn: "signed-out", credential: null })).toEqual({
		...together,
		signIn: "signed-out",
		planUsage: "off",
		credential: null,
	});

	const noted = (await signIn(hub, fourth, sink)).row;
	for (const notice of ["revoke-unconfirmed", "restored", null, "restored"] as const)
		expect(set(hub, fourth, { notice })).toEqual({ ...noted, notice });
	expect((await signIn(hub, fourth, sink)).row).toEqual(noted);
	expect(set(hub, fourth, { planUsage: "off" })).toEqual({ ...noted, planUsage: "off" });
	const waiting = { ...noted, planUsage: "off", signIn: "reauth-required" };
	expect(set(hub, fourth, { signIn: "reauth-required" })).toEqual(waiting);
	expect(set(hub, fourth, { signIn: "reauth-required", notice: "restored" })).toEqual({
		...waiting,
		notice: "restored",
	});
	expect((await signIn(hub, fourth, sink)).row).toEqual(noted);

	fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_IDENTITY_ONLY });
	const declined = (await signIn(hub, fifth, sink)).row;
	refused(fifth, { signIn: "reauth-required" });
	refused(fifth, { credential: null });
	expect(rowOf(hub, fifth)).toEqual(declined);

	const changes: readonly unknown[] = [
		{ notice: "transfer-expired" },
		{},
		{ signIn: undefined },
		{ signIn: "signed-in" },
		{ signIn: "declined" },
		{ planUsage: "on" },
		{ notice: "DYTEST" },
		{ credential: "DYTEST-reference" },
		{ refreshUnanswered: 1 },
		{ notice: null, transfer: true },
		proxied({ notice: null }),
		accessor({ notice: null }, "notice"),
		[{ notice: null }],
		null,
		undefined,
	];
	for (const change of changes) refused(fourth, change);
	refused(ulid(), { notice: null });
	refused("DYTEST-instance", { notice: null });
	const expired =
		"UPDATE main.siwc_registrations SET notice = 'transfer-expired' WHERE instance_id = ?";
	expect(hub.store.write((tx) => tx.run(expired, [fourth])).changes).toBe(1);
	expect(rowOf(hub, fourth)).toEqual({ ...noted, notice: "transfer-expired" });
	expect(set(hub, fourth, { refreshUnanswered: true }).notice).toBe("transfer-expired");

	const rows = rowsOf(hub);
	expect(rows.map((entry) => entry.instance)).toEqual([second, third, fourth, fifth, first]);
	expect(Object.isFrozen(rows) && rows.every((entry) => Object.isFrozen(entry))).toBe(true);
	for (const entry of rows) expect(rowOf(hub, entry.instance)).toEqual(entry);
	const unavailable = thrown(() => rowOf(hub, "DYTEST-instance"));
	expect(unavailable.facts).toEqual({ detail: "registration unavailable" });
});

it("Removal: forgetSiwcInstance on every instance removal", async () => {
	const [hub, sink] = [await openHub(), memorySink()];
	const [signedIn, signedOut, staying] = [ulid(), ulid(), ulid()];
	const first = await signIn(hub, signedIn, sink);
	await signIn(hub, signedOut, sink);
	const kept = (await signIn(hub, staying, sink)).row;
	const [hostId, endpoints] = [first.made.hostId, endpointsOf(hub)];
	expect(forget(hub, signedIn)).toBe(true);
	expect(rowOf(hub, signedIn)).toBeUndefined();
	const restore = {
		signIn: "signed-out",
		notice: "restored",
		credential: null,
		refreshUnanswered: false,
	} as const;
	expect(set(hub, signedOut, restore)).toMatchObject({ signIn: "signed-out", credential: null });
	expect(forget(hub, signedOut)).toBe(true);
	const before = tables(hub);
	expect(forget(hub, signedIn)).toBe(false);
	expect(forget(hub, ulid())).toBe(false);
	expect(forget(hub, 7 as never)).toBe(false);
	expect(tables(hub)).toEqual(before);
	expect(rowsOf(hub)).toEqual([kept]);
	expect(hub.store.read((db) => readSiwcHostId(db))).toBe(hostId);
	expect(endpointsOf(hub)).toEqual(endpoints);
	expect(endpoints).toEqual(first.made.endpoints);
});

it("The restore write, per row", async () => {
	const [hub, sink] = [await openHub(), memorySink()];
	const [signedIn, waiting, declined, signedOut] = [ulid(), ulid(), ulid(), ulid()];
	const restore = {
		signIn: "signed-out",
		notice: "restored",
		credential: null,
		refreshUnanswered: false,
	} as const;
	const restored = { ...restore, planUsage: "off" };

	const first = await signIn(hub, signedIn, sink);
	const { hostId } = first.made;
	expect(set(hub, signedIn, { refreshUnanswered: true })).toMatchObject({
		planUsage: "on",
		refreshUnanswered: true,
	});
	const afterRestore = set(hub, signedIn, restore);
	expect(afterRestore).toEqual({ ...first.row, ...restored });
	expect(siwcEnablePlan(afterRestore)).toBe(false);
	const ordinary = siwcRegistrationParams(hostId, afterRestore);
	expect(ordinary).toEqual([
		["client_id", first.made.clientId],
		["ext_agent_host_id", hostId],
		["login_hint", SIWC_AUTH_ACCOUNT.email],
	]);
	expect(authorize(hostId, afterRestore, { enablePlan: true }).pairs.slice(0, 3)).toEqual(ordinary);
	expect(names(authorize(hostId, afterRestore, { enablePlan: true }).pairs)).not.toContain(
		"prompt",
	);
	expect(hub.store.read((db) => readSiwcHostId(db))).toBe(hostId);
	expect(endpointsOf(hub)).toEqual(first.made.endpoints);

	const second = await signIn(hub, waiting, sink);
	set(hub, waiting, { signIn: "reauth-required" });
	expect(set(hub, waiting, restore)).toEqual({ ...second.row, ...restored });

	fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_IDENTITY_ONLY });
	const third = await signIn(hub, declined, sink);
	set(hub, declined, { notice: "revoke-unconfirmed" });
	expect(set(hub, declined, { signIn: "signed-out", credential: null })).toEqual({
		...third.row,
		signIn: "signed-out",
		notice: "revoke-unconfirmed",
		credential: null,
	});

	const fourth = await signIn(hub, signedOut, sink);
	const out = set(hub, signedOut, { signIn: "signed-out", refreshUnanswered: true });
	expect(out.credential).toBe(fourth.row.credential);
	expect(set(hub, signedOut, { credential: null })).toEqual({ ...out, credential: null });

	const again = await signIn(hub, signedIn, sink);
	expect(again.made.clientId).toBe(first.made.clientId);
	expect(again.row).toEqual({ ...first.row, credential: sink.references.at(-1) });
	expect(again.row.notice).toBeNull();
	expect(sink.kept.at(-1)?.credential).toBeNull();
});

it("siwcActor names the device of an approval, and the command line only without one", () => {
	const id = ulid();
	const approval = { device: id, approvedAt: START, subject: {} };
	const cli = siwcActor(undefined);
	const device = siwcActor(approval);
	expect(cli).toEqual({ kind: "cli", id: null });
	expect(device).toEqual({ kind: "device", id });
	expect(Object.isFrozen(cli) && Object.isFrozen(device)).toBe(true);
	expect(AuditActor.parse(cli)).toEqual(cli);
	expect(AuditActor.parse(device)).toEqual(device);
	expect(siwcActor({ ...approval, approvedAt: 0 })).toEqual(device);
	const refused: readonly unknown[] = [
		{},
		{ kind: "cli" },
		{ device: id, approvedAt: START },
		{ device: id, subject: {} },
		{ approvedAt: START, subject: {} },
		{ ...approval, kind: "cli" },
		proxied(approval),
		accessor(approval, "device"),
		{ ...approval, device: "DYTEST-device" },
		{ ...approval, device: id.toLowerCase() },
		{ ...approval, device: undefined },
		{ ...approval, approvedAt: -1 },
		{ ...approval, approvedAt: 1.5 },
		{ ...approval, approvedAt: String(START) },
		{ ...approval, approvedAt: undefined },
		{ ...approval, subject: null },
		{ ...approval, subject: "DYTEST" },
		Object.create(approval),
		null,
		"cli",
		[approval],
	];
	for (const given of refused) expect(siwcActor(given as SiwcApproval)).toBeUndefined();
	expect(SIWC_CLIENT_DROPPED).toBe("ai.credential.client_dropped");
	const event = { id: ulid(), at: START, action: SIWC_CLIENT_DROPPED, refs: { provider: ulid() } };
	expect(AuditEvent.parse({ ...event, actor: cli })).toEqual({ ...event, actor: cli });
	expect(AuditEvent.parse({ ...event, actor: device })).toEqual({ ...event, actor: device });
	expect(front.requests).toEqual([]);
});

it("Rows refuse values outside their forms", async () => {
	const hub = await openHub();
	const hostId = hostIdOf(hub);
	type Row = Readonly<Record<string, string | number | Uint8Array | null>>;
	const statement = (table: string, row: Row): string => {
		const columns = Object.keys(row);
		return `INSERT INTO main.${table}(${columns}) VALUES(${columns.map(() => "?")})`;
	};
	const insert = (table: string, row: Row): number =>
		hub.store.write((tx) => tx.run(statement(table, row), Object.values(row)).changes);
	// Whether the table takes the row; it is rolled back at once, so it can't hide the next one.
	const takes = (table: string, row: Row): boolean => {
		try {
			return hub.store.write((tx) => {
				tx.run(statement(table, row), Object.values(row));
				throw new Error("DYTEST taken");
			});
		} catch (error) {
			return error instanceof Error && error.message === "DYTEST taken";
		}
	};
	const row = {
		issuer: SIWC_ISSUER,
		host_id: hostId,
		client_id: "oaiapp_DYTEST_rows",
		subject: SIWC_AUTH_ACCOUNT.subject,
		account: null,
		plan_usage: "off",
		sign_in: "signed-in",
		notice: null,
		credential_id: ulid(),
		refresh_unanswered: 0,
	};
	const refusedRows: readonly Row[] = [
		{ issuer: "https://elsewhere.draftyak.example" },
		{ client_id: "dynamic_agent_client" },
		{ client_id: "c".repeat(201) },
		{ client_id: "" },
		{ plan_usage: "on", sign_in: "declined" },
		{ plan_usage: "on", sign_in: "signed-out" },
		{ plan_usage: "DYTEST" },
		{ sign_in: "DYTEST" },
		{ credential_id: "0".repeat(25) },
		// A strict table refuses a reference stored as bytes, though its bytes read as a ULID.
		{ credential_id: Buffer.from(ulid()) },
		{ credential_id: null },
		{ credential_id: null, sign_in: "declined" },
		{ refresh_unanswered: 2 },
		{ subject: "s".repeat(256) },
		{ subject: "DYTEST user" },
		{ instance_id: "DYTEST-instance" },
		{ instance_id: ulid().toLowerCase() },
		{ credential_id: ulid().toLowerCase() },
		// 26 Crockford characters that no ULID reader takes: a first one past 7, or a NUL after them.
		{ instance_id: `8${ulid().slice(1)}` },
		{ instance_id: "Z".repeat(26) },
		{ instance_id: `${ulid()}${NUL}` },
		{ credential_id: `8${ulid().slice(1)}` },
		{ credential_id: `${ulid()}${NUL}` },
		// 25 characters and a NUL: 26 bytes only length() refuses, as it and GLOB stop at the NUL.
		{ instance_id: `${ulid().slice(0, 25)}${NUL}` },
		{ credential_id: `${ulid().slice(0, 25)}${NUL}` },
		// The four upper-case letters Crockford's set leaves out.
		...[..."ILOU"].flatMap((letter): Row[] => [
			{ instance_id: `${ulid().slice(0, 25)}${letter}` },
			{ credential_id: `${ulid().slice(0, 25)}${letter}` },
		]),
		{ notice: "DYTEST" },
		{ account: "@a" },
		{ host_id: `urn:uuid:${randomUUID()}` },
		{ host_id: null },
		{ client_id: "oaiapp_DYTEST rows" },
	];
	expect(insert("siwc_registrations", { instance_id: ulid(), ...row })).toBe(1);
	const control = { instance_id: ulid(), ...row, plan_usage: "on", notice: "transfer-expired" };
	expect(insert("siwc_registrations", control)).toBe(1);
	const signedOut = { instance_id: ulid(), ...row, sign_in: "signed-out", credential_id: null };
	expect(insert("siwc_registrations", signedOut)).toBe(1);
	const largest = `7${"Z".repeat(25)}`;
	expect(
		insert("siwc_registrations", { ...row, instance_id: largest, credential_id: largest }),
	).toBe(1);
	const rows = refusedRows.map((change) => ({ instance_id: ulid(), ...row, ...change }));
	expect(rows.filter((entry) => takes("siwc_registrations", entry))).toEqual([]);
	expect(rowsOf(hub)).toHaveLength(4);
	expect(rowOf(hub, largest)).toMatchObject({ instance: largest, credential: largest });
	// A NUL ends what length() and GLOB read, so every text column refuses one wherever it stands, as
	// text or as bytes that CAST makes text. A value the table took would stay and fail the listing.
	const nul: readonly (readonly [string, string])[] = [
		["instance_id", `${largest}${NUL}`],
		["issuer", `${SIWC_ISSUER}${NUL}`],
		["client_id", `${row.client_id}${NUL}`],
		["client_id", `dynamic_agent_client${NUL}`],
		["subject", `${row.subject}${NUL}`],
		["subject", `DYTEST${NUL}user`],
		["account", `a@b${NUL}`],
		["plan_usage", `off${NUL}`],
		["sign_in", `signed-in${NUL}`],
		["notice", `restored${NUL}`],
		["credential_id", `${largest}${NUL}`],
	];
	for (const [column, value] of nul)
		for (const [mark, binding] of bound(value)) {
			const update = `UPDATE main.siwc_registrations SET ${column} = ${mark}`;
			expect(() => hub.store.write((tx) => tx.run(update, [binding]))).toThrow(
				"CHECK constraint failed",
			);
		}
	expect(rowsOf(hub)).toHaveLength(4);

	const endpoints = {
		singleton: 1,
		issuer: SIWC_ISSUER,
		authorization_endpoint: SIWC_AUTH_ENDPOINTS.authorization,
		token_endpoint: SIWC_AUTH_ENDPOINTS.token,
		revocation_endpoint: SIWC_AUTH_ENDPOINTS.revocation,
		jwks_uri: SIWC_AUTH_ENDPOINTS.jwks,
	};
	// Each endpoint column keeps every rule: the issuer's origin, visible ASCII, no query, fragment
	// or escape, a path, and at most 2,048 characters.
	const columns = ["token_endpoint", "revocation_endpoint", "jwks_uri"] as const;
	const longest = `${ORIGIN}/${"e".repeat(2_048 - ORIGIN.length - 1)}`;
	const outside = [
		"https://elsewhere.draftyak.example/DYTEST",
		`${ORIGIN}.evil.example/DYTEST`,
		"https://user@auth.openai.com/DYTEST",
		`${ORIGIN}/DYTEST?a=1`,
		`${ORIGIN}/DYTEST#a`,
		`${ORIGIN}/api/accounts/oauth/tok%65n`,
		`${ORIGIN}/DYTEST endpoint`,
		`${ORIGIN}/`,
		`${longest}e`,
	];
	const refusedEndpoints: readonly Row[] = [
		...columns.flatMap((column) => outside.map((url) => ({ [column]: url }))),
		{ authorization_endpoint: `${ORIGIN}/oauth/authorize` },
		{ issuer: `${ORIGIN}/` },
		{ singleton: 2 },
	];
	const taken = refusedEndpoints.filter((change) =>
		takes("siwc_endpoints", { ...endpoints, ...change }),
	);
	expect(taken).toEqual([]);
	expect(endpointsOf(hub)).toBeUndefined();
	expect(insert("siwc_endpoints", endpoints)).toBe(1);
	expect(endpointsOf(hub)).toMatchObject({ token: SIWC_AUTH_ENDPOINTS.token });
	for (const column of columns) {
		const update = `UPDATE main.siwc_endpoints SET ${column} = ?`;
		expect(hub.store.write((tx) => tx.run(update, [longest]).changes)).toBe(1);
	}
	expect(endpointsOf(hub)).toMatchObject({ token: longest, revocation: longest, jwks: longest });
	// A NUL ends what length() and GLOB read, so each text column refuses one after a valid value, as
	// text or as bytes that CAST makes text. A row the table took would read as no stored endpoints.
	const nulEndpoints: readonly (readonly [string, string])[] = [
		["issuer", `${SIWC_ISSUER}${NUL}`],
		["authorization_endpoint", `${SIWC_AUTH_ENDPOINTS.authorization}${NUL}`],
		...columns.flatMap((column): (readonly [string, string])[] => [
			[column, `${endpoints[column]}${NUL}`],
			[column, `${endpoints[column]}${NUL}/DYTEST`],
		]),
	];
	for (const [column, value] of nulEndpoints)
		for (const [mark, binding] of bound(value)) {
			const update = `UPDATE main.siwc_endpoints SET ${column} = ${mark}`;
			expect(() => hub.store.write((tx) => tx.run(update, [binding]))).toThrow(
				"CHECK constraint failed",
			);
		}
	for (const column of columns) {
		const update = `UPDATE main.siwc_endpoints SET ${column} = CAST(? AS TEXT)`;
		const valid = Buffer.from(endpoints[column]);
		expect(hub.store.write((tx) => tx.run(update, [valid]).changes)).toBe(1);
	}
	expect(endpointsOf(hub)).toMatchObject({
		token: SIWC_AUTH_ENDPOINTS.token,
		revocation: SIWC_AUTH_ENDPOINTS.revocation,
		jwks: SIWC_AUTH_ENDPOINTS.jwks,
	});
	expect(rowsOf(hub)).toHaveLength(4);
});

it("Acceptance: no token is stored in the namespace", async () => {
	const [hub, sink] = [await openHub(), memorySink()];
	const [granted, identityOnly, online] = [ulid(), ulid(), ulid()];
	const { first, dropped } = await afterDrop(hub, granted, sink);
	fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_IDENTITY_ONLY });
	await signIn(hub, identityOnly, sink);
	fake.enqueueConsent({ kind: "withhold", scopes: ["offline_access"] });
	await signIn(hub, online, sink);
	const again = await exchange(hub, dropped);
	keep(hub, sink, grantOf(granted, again));
	const renewed = await refresh(again.clientId, again.answer.refreshToken ?? "");
	fake.enqueueTokenAnswer({ change: "no-access-token", grantType: "refresh_token" });
	const error = await refusal(refresh(again.clientId, renewed.refreshToken ?? ""));
	const stray = takeSiwcStrayRefreshToken(error) ?? "";
	const issued = fake.issued();
	const tokens = [
		...issued.codes,
		...issued.accessTokens,
		...issued.refreshTokens,
		...issued.idTokens,
	];
	expect(issued.refreshTokens).toContain(stray);
	expect(tokens.length).toBeGreaterThan(15);
	const stored = everyValue(hub);
	expect(tokens.filter((token) => stored.includes(token))).toEqual([]);
	for (const value of [
		first.made.hostId,
		again.clientId,
		SIWC_AUTH_ACCOUNT.subject,
		"0001_registrations",
	])
		expect(stored).toContain(value);
	expect(rowsOf(hub).map((row) => row.signIn)).toEqual(["signed-in", "declined", "declined"]);
	expect(sink.kept.filter((entry) => entry.tokens !== null)).toHaveLength(2);
});

it("Errors are content-free", async () => {
	const [hub, sink, instance] = [await openHub(), memorySink(), ulid()];
	const before = raised;
	const { made, row } = await signIn(hub, instance, sink);
	const hint = made.answer.idToken ?? "";
	const elsewhere = `urn:uuid:${randomUUID()}`;
	fake.useAccount(OTHER);
	const other = await exchange(hub, row);
	const errors = [
		thrown(() => keep(hub, sink, grantOf(instance, other))),
		thrown(() => keep(hub, sink, grantOf(instance, made, { clientId: other.answer.accessToken }))),
		thrown(() => keep(hub, sink, grantOf(instance, made, { idTokenHint: `${hint}a` }))),
		thrown(() => keep(hub, sink, grantOf(instance, made, { hostId: elsewhere }))),
		thrown(() => siwcCallbackClient(row, made.answer.refreshToken)),
		thrown(() => siwcCallbackClient(undefined, hint)),
		thrown(() => siwcRegistrationParams(elsewhere, row, { idTokenHint: hint })),
		thrown(() => set(hub, instance, { credential: made.answer.accessToken })),
		thrown(() => rowOf(hub, made.clientId)),
		await refusal(redeem({ ...made, code: `${made.code} ` })),
		await refusal(redeem(made)),
		await refusal(redeem(made, `${ORIGIN}/${hint}?a`)),
	];
	problems.push("token: code");
	expect(raised - before).toBe(errors.length);
	expect(new Set(errors.map((error) => error.facts.detail)).size).toBeGreaterThan(8);
	const issued = fake.issued();
	const secrets = [
		...issued.codes,
		...issued.accessTokens,
		...issued.refreshTokens,
		...issued.idTokens,
		made.clientId,
		elsewhere,
		OTHER.subject,
		SIWC_AUTH_ACCOUNT.subject,
	];
	for (const error of errors) {
		const shown = [
			error.message,
			error.stack ?? "",
			inspect(error, { depth: 8, showHidden: true }),
		];
		expect(secrets.filter((secret) => shown.some((text) => text.includes(secret)))).toEqual([]);
		expect(error.code).toMatch(/^(?:SIGN_IN_FAILED|INVALID_CLIENT|UNAVAILABLE|REAUTH_REQUIRED)$/);
	}
});

it("Errors are content-free: an answer that echoes the request's own values", async () => {
	const clientId = "oaiapp_DYTEST_echo";
	const code = "DYTEST-echo-code";
	const codeVerifier = `DYTEST-echo-verifier-${"v".repeat(22)}`;
	const refreshToken = "DYTEST-echo-refresh";
	const exchanged: SiwcTokenForm = {
		grantType: "authorization_code",
		clientId,
		code,
		codeVerifier,
		redirectUri: CALLBACK,
	};
	const renewing: SiwcTokenForm = { grantType: "refresh_token", clientId, refreshToken };
	const ask = (asked: SiwcTokenForm, answer: SiwcAuthFrontAnswer): Promise<SiwcTokenAnswer> => {
		front.answerNext(answer);
		return front.net(() => siwcTokenRequest(SIWC_AUTH_ENDPOINTS.token, asked, base()));
	};
	const echoed = (status: number, error: unknown, requestId: string): SiwcAuthFrontAnswer => ({
		...json({ error }, status),
		headers: { "x-request-id": requestId },
	});
	const echoes: readonly (readonly [SiwcTokenForm, SiwcAuthFrontAnswer, object])[] = [
		[exchanged, echoed(400, code, codeVerifier), { status: 400, detail: "token: refused" }],
		[exchanged, echoed(401, { code: clientId }, code), { status: 401, detail: "token: refused" }],
		[renewing, echoed(400, refreshToken, clientId), { status: 400, detail: "token: refused" }],
		[renewing, echoed(503, clientId, refreshToken), { status: 503, detail: "status" }],
		[
			exchanged,
			echoed(200, codeVerifier, code),
			{ status: 200, detail: "token: answer incomplete" },
		],
	];
	for (const [asked, answer, facts] of echoes) {
		const error = await refusal(ask(asked, answer));
		expect(error.facts).toEqual({ ...facts, sent: true });
	}
	const body = { access_token: "DYTEST-access", token_type: "Bearer", expires_in: 3_600 };
	const kept = await ask(exchanged, { ...json(body), headers: { "x-request-id": code } });
	expect("requestId" in kept).toBe(false);
	// Identifiers the request didn't send are still kept.
	const named = await refusal(ask(renewing, echoed(400, "invalid_grant", "DYTEST-request-1")));
	expect(named.facts).toEqual({
		status: 400,
		apiCode: "invalid_grant",
		requestId: "DYTEST-request-1",
		detail: "token: refused",
		sent: true,
	});
	expect(fake.tokenRequests()).toEqual([]);
});

it("Errors are content-free: an answer that echoes part of a sent value", async () => {
	const clientId = "oaiapp_DYTEST_cut";
	const code = `DYTEST-cut-code-${"c".repeat(65)}`;
	const codeVerifier = `DYTEST-cut-verifier-${"v".repeat(23)}`;
	const refreshToken = "DYTEST-cut-refresh";
	const exchanged: SiwcTokenForm = {
		grantType: "authorization_code",
		clientId,
		code,
		codeVerifier,
		redirectUri: CALLBACK,
	};
	const renewing: SiwcTokenForm = { grantType: "refresh_token", clientId, refreshToken };
	const ask = (asked: SiwcTokenForm, answer: SiwcAuthFrontAnswer): Promise<SiwcTokenAnswer> => {
		front.answerNext(answer);
		return front.net(() => siwcTokenRequest(SIWC_AUTH_ENDPOINTS.token, asked, base()));
	};
	const echoed = (error: unknown, requestId: string): SiwcAuthFrontAnswer => ({
		...json({ error }, 400),
		headers: { "x-request-id": requestId },
	});
	expect(code).toHaveLength(81);
	// A cut of a sent value, a value that holds one, or one that shares a run of 8 characters with
	// one, whichever the code or the request id is.
	const echoes: readonly (readonly [SiwcTokenForm, SiwcAuthFrontAnswer])[] = [
		[exchanged, echoed(code.slice(0, 40), code.slice(0, 60))],
		[exchanged, echoed(`E-${clientId}`, codeVerifier.slice(8))],
		[renewing, echoed(refreshToken.slice(3), `${refreshToken}-1`)],
		[renewing, echoed({ code: clientId.slice(2) }, clientId.slice(0, 9))],
		[exchanged, echoed(`E${code.slice(0, 79)}`, `${code.slice(2)}x`)],
		[exchanged, echoed(`E-${code.slice(0, 40)}`, `x${code.slice(20, 60)}x`)],
		[renewing, echoed(`E${refreshToken.slice(0, 12)}`, `${clientId.slice(0, 12)}_x`)],
	];
	const refused = { status: 400, detail: "token: refused", sent: true };
	for (const [asked, answer] of echoes)
		expect((await refusal(ask(asked, answer))).facts).toEqual(refused);
	// A shared run of 8 characters is an echo and one of 7 isn't; a short value counts when repeated.
	const seven = `Q${refreshToken.slice(0, 7)}Q`;
	const eight = `Q${refreshToken.slice(0, 8)}Q`;
	const runs = [
		[echoed(seven, eight), { apiCode: seven }],
		[echoed(eight, seven), { requestId: seven }],
	] as const;
	for (const [answer, kept] of runs)
		expect((await refusal(ask(renewing, answer))).facts).toEqual({ ...refused, ...kept });
	// The run counts wherever it falls: an identifier of just 8 characters, or its first or last 8.
	const ends = [
		refreshToken.slice(3, 11),
		`${refreshToken.slice(0, 8)}Q`,
		`Q${refreshToken.slice(-8)}`,
	];
	expect(ends.map((end) => end.length)).toEqual([8, 9, 9]);
	for (const end of ends)
		expect((await refusal(ask(renewing, echoed(end, end)))).facts).toEqual(refused);
	const short: SiwcTokenForm = { grantType: "refresh_token", clientId, refreshToken: "DYT-r1" };
	expect((await refusal(ask(short, echoed("DYT-r1", "DYT-r1")))).facts).toEqual(refused);
	// The form's fixed words aren't secret, so a code that names the grant type is kept.
	const named = await refusal(ask(renewing, echoed("invalid_refresh_token", "DYTEST-request-2")));
	expect(named.facts).toEqual({
		...refused,
		apiCode: "invalid_refresh_token",
		requestId: "DYTEST-request-2",
	});
	expect(fake.tokenRequests()).toEqual([]);
});

it("A complete answer drops a request id that shares 8 characters with a sent secret", async () => {
	const clientId = "oaiapp_DYTEST_head";
	const code = "DYTEST-head-code";
	const codeVerifier = `DYTEST-head-verifier-${"v".repeat(22)}`;
	const refreshToken = "DYTEST-head-refresh";
	const exchanged: SiwcTokenForm = {
		grantType: "authorization_code",
		clientId,
		code,
		codeVerifier,
		redirectUri: CALLBACK,
	};
	const renewing: SiwcTokenForm = { grantType: "refresh_token", clientId, refreshToken };
	const body = { access_token: "DYTEST-access", token_type: "Bearer", expires_in: 3_600 };
	// Only the check made as the head came in compares a complete answer's request id with the form.
	const answered = (asked: SiwcTokenForm, requestId: string): Promise<SiwcTokenAnswer> => {
		front.answerNext({ ...json(body), headers: { "x-request-id": requestId } });
		return front.net(() => siwcTokenRequest(SIWC_AUTH_ENDPOINTS.token, asked, base()));
	};
	const eight = `Q${refreshToken.slice(0, 8)}Q`;
	const seven = `Q${refreshToken.slice(0, 7)}Q`;
	const shared: readonly (readonly [SiwcTokenForm, string])[] = [
		[renewing, eight],
		[exchanged, `x${code.slice(5, 13)}x`],
		[exchanged, `x${codeVerifier.slice(12, 20)}x`],
	];
	for (const [asked, requestId] of shared)
		expect("requestId" in (await answered(asked, requestId))).toBe(false);
	expect((await answered(renewing, seven)).requestId).toBe(seven);
	expect(fake.tokenRequests()).toEqual([]);
});

it("Errors are content-free: an answer that echoes its own tokens", async () => {
	const clientId = "oaiapp_DYTEST_own";
	const access = "DYTEST-own-access";
	const refreshed = "DYTEST-own-refresh";
	const idToken = "DYTEST.own.id";
	const exchanged: SiwcTokenForm = {
		grantType: "authorization_code",
		clientId,
		code: "DYTEST-code",
		codeVerifier: "v".repeat(43),
		redirectUri: CALLBACK,
	};
	const renewing: SiwcTokenForm = {
		grantType: "refresh_token",
		clientId,
		refreshToken: "DYTEST-held",
	};
	const ask = (asked: SiwcTokenForm, answer: SiwcAuthFrontAnswer): Promise<SiwcTokenAnswer> => {
		front.answerNext(answer);
		return front.net(() => siwcTokenRequest(SIWC_AUTH_ENDPOINTS.token, asked, base()));
	};
	const echoed = (status: number, body: object, error: unknown, requestId: string) => ({
		...json({ ...body, error }, status),
		headers: { "x-request-id": requestId },
	});
	const carried = { refresh_token: refreshed, token_type: "Bearer", expires_in: 3_600 };
	// The refresh token of an incomplete answer is handed over, and never shown.
	const strays = [
		echoed(200, carried, refreshed, refreshed),
		echoed(200, carried, { code: `${refreshed.slice(0, 9)}_x` }, `x${refreshed.slice(4)}`),
	];
	for (const [asked, code] of [
		[renewing, "REAUTH_REQUIRED"],
		[exchanged, "SIGN_IN_FAILED"],
	] as const)
		for (const answer of strays) {
			const error = await refusal(ask(asked, answer));
			expect([error.code, error.facts]).toEqual([
				code,
				{ status: 200, detail: "token: answer incomplete", sent: true },
			]);
			expect(takeSiwcStrayRefreshToken(error)).toBe(refreshed);
		}
	const incomplete = { status: 200, detail: "token: answer incomplete", sent: true };
	// A token the hub refuses counts too: one holding a space, or one over 7,168 characters.
	const spaced = "DYTEST-own access";
	const long = "DYTEST-own-long-".padEnd(7_169, "l");
	const owned: readonly (readonly [SiwcTokenForm, SiwcAuthFrontAnswer, object])[] = [
		[
			renewing,
			echoed(400, carried, refreshed, `${refreshed}-1`),
			{ status: 400, detail: "token: refused", sent: true },
		],
		[
			exchanged,
			echoed(
				200,
				{ access_token: access, token_type: "mac", expires_in: 3_600 },
				access,
				`E-${access.slice(2)}`,
			),
			incomplete,
		],
		[exchanged, echoed(200, { id_token: idToken }, { code: idToken }, idToken), incomplete],
		[exchanged, echoed(200, { access_token: spaced }, "x-DYTEST-own", "x-DYTEST-own"), incomplete],
		[exchanged, echoed(200, { id_token: long }, long.slice(0, 80), long.slice(0, 80)), incomplete],
	];
	for (const [asked, answer, facts] of owned) {
		const error = await refusal(ask(asked, answer));
		expect(error.facts).toEqual(facts);
		expect(takeSiwcStrayRefreshToken(error)).toBeUndefined();
	}
	// A complete answer keeps a request id only when it isn't one of its own tokens.
	const body = { ...carried, access_token: access, id_token: idToken };
	for (const requestId of [access, `${idToken}.x`, `x${refreshed.slice(3)}`]) {
		const answer = await ask(renewing, { ...json(body), headers: { "x-request-id": requestId } });
		expect(answer.accessToken).toBe(access);
		expect("requestId" in answer).toBe(false);
	}
	const named = { ...json(body), headers: { "x-request-id": "DYTEST-request-3" } };
	expect((await ask(exchanged, named)).requestId).toBe("DYTEST-request-3");
	expect(fake.tokenRequests()).toEqual([]);
});

it("The schema snapshot", async () => {
	const hub = await openHub();
	const catalog = () =>
		hub.store.read((db) =>
			db.all<{ type: string; name: string; tbl_name: string }>(
				"SELECT type, name, tbl_name FROM main.sqlite_schema ORDER BY type, name",
			),
		);
	const objects = catalog();
	const listed = (types: readonly string[]): string[] =>
		objects.filter(({ type }) => types.includes(type)).map(({ type, name }) => `${type} ${name}`);
	expect(listed(["table", "trigger"])).toEqual([
		"table _migrations_siwc",
		"table _migrations_siwc_lock",
		"table siwc_endpoints",
		"table siwc_host",
		"table siwc_registrations",
		"trigger siwc_host_no_delete",
		"trigger siwc_host_no_update",
	]);
	const indexes = objects.filter(
		(entry) => entry.type === "index" && /^siwc_/.test(entry.tbl_name),
	);
	expect(indexes.map(({ name }) => name)).toEqual([
		"sqlite_autoindex_siwc_host_1",
		"sqlite_autoindex_siwc_registrations_1",
	]);
	expect(objects.map(({ type }) => type).filter((type) => type === "view")).toEqual([]);
	// 0001's exact text, which every store that applied it replays.
	const sql = readFileSync(path.join(SIWC_MIGRATIONS, "0001_registrations.sql"));
	expect(createHash("sha256").update(sql).digest("hex")).toBe(
		"6219b34c0c3c91e0b8853c86c4a415df66f7dd4d1036abf6880824ab8d56bc8b",
	);
	expect(siwcNamespace()).toEqual({ namespace: "siwc", migrations: SIWC_MIGRATIONS });
	expect(Object.isFrozen(siwcNamespace())).toBe(true);
	expect(siwcNamespace()).toBe(siwcNamespace());
	expect(SIWC_NAMESPACE).toBe("siwc");
	expect(await hub.store.migrate(SIWC_NAMESPACE)).toEqual([]);
	expect(catalog()).toEqual(objects);
	await reopen(hub);
	expect(catalog()).toEqual(objects);
});

it("A table another namespace made under the same name is refused, and nothing is applied", async () => {
	const made = [
		[
			"siwc_host",
			"CREATE TABLE siwc_host (singleton INTEGER PRIMARY KEY, host_id TEXT UNIQUE) STRICT;",
		],
		[
			"siwc_registrations",
			"CREATE TABLE siwc_registrations (instance_id TEXT PRIMARY KEY) STRICT;",
		],
	] as const;
	for (const [table, sql] of made) {
		const dir = mkdtempSync(path.join(os.tmpdir(), "draftyak-siwc-"));
		const folder = path.join(dir, "migrations");
		mkdirSync(folder);
		writeFileSync(path.join(folder, "0001_other.sql"), sql);
		const filename = path.join(dir, "draftyak.db");
		const key = new MasterKey(randomBytes(32));
		// The other namespace is registered first, so the schema check replays its table first too.
		const store = new HubStore({
			filename,
			nativeBinding,
			masterKey: key,
			create: true,
			migrations: { dytest: folder, ...migrations() },
		});
		const hub = { dir, filename, key, store };
		hubs.push(hub);
		expect(await store.migrate("dytest")).toEqual(["0001_other"]);
		const schema = () =>
			store.read((db) =>
				db.all(
					"SELECT type, name, sql FROM main.sqlite_schema WHERE name NOT LIKE '%migrations%' ORDER BY name",
				),
			);
		const before = schema();
		await expect(store.migrate(SIWC_NAMESPACE)).rejects.toThrow(`table ${table} already exists`);
		expect(schema()).toEqual(before);
		expect(everyValue(hub)).not.toContain("0001_registrations");
	}
});
