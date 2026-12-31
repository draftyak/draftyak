import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { format, inspect } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { checkSiwcAuthorizationUrl } from "../../../packages/protocol-siwc/src/siwc-l2.ts";
import type { AdminOpResult } from "../../hub/src/index.ts";
import { SIWC_ANSWER_MAX_BYTES, SIWC_WINDOW_MS, SiwcAuthError } from "../src/auth-host.ts";
import * as gateModule from "../src/instance-gate.ts";
import { SIWC_CALLBACK_PAGES } from "../src/listener.ts";
import {
	dropRefusedSiwcClient,
	listSiwcRegistrations,
	readSiwcEndpoints,
	readSiwcRegistration,
	recordSiwcState,
	SIWC_CLIENT_DROPPED,
	type SiwcActor,
	type SiwcAdminOp,
	type SiwcRegistration,
} from "../src/registration.ts";
import { SiwcSignInError } from "../src/sign-in-error.ts";
import {
	createSiwcSignIn,
	fetchSiwcJwks,
	SIWC_BUSY_LINE,
	SIWC_CONNECT_DECLINED,
	SIWC_CONNECT_ENDED,
	SIWC_CONNECTED,
	SIWC_CONNECTED_PLAN_OFF,
	SIWC_NOT_SIWC_LINE,
	SIWC_SIGN_IN_TIMEOUT_MS,
	type SiwcSignInOutcome,
	type SiwcSignInStarted,
	siwcAnswerFacts,
	siwcSignInLines,
} from "../src/signin.ts";
import {
	API_KEY_AUTH,
	browse,
	cliSignIn,
	closeSharedFront,
	type Harness,
	harness,
	openUrl,
	PIN,
	type Ran,
	run,
	SIGN_IN_AUTH,
	siwcBase,
	ulid,
} from "./support/sign-in-harness.ts";
import {
	SIWC_AUTH_ACCOUNT,
	SIWC_AUTH_ENDPOINTS,
	SIWC_AUTH_HOST,
	SIWC_AUTH_IDENTITY_ONLY,
	SIWC_AUTH_ISSUER,
	SIWC_AUTH_NO_PLAN,
	SIWC_AUTH_PATHS,
	type SiwcAuthAccount,
	type SiwcAuthFrontAnswer,
} from "./support/siwc-auth-front.ts";

// Every attempt the hub makes here, whether or not it reached the auth fake: each one's values are
// secrets that no case's output may hold.
const attempts = vi.hoisted(
	() => [] as Readonly<Record<"state" | "nonce" | "verifier" | "challenge", string>>[],
);
vi.mock("../src/authorize-url.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/authorize-url.ts")>();
	return {
		...actual,
		newSiwcAttempt: () => {
			const attempt = actual.newSiwcAttempt();
			attempts.push(attempt);
			return attempt;
		},
	};
});

const KIND = "ai.credential-connect";
const CLI: SiwcActor = { kind: "cli", id: null };
const OTHER = { subject: "DYTEST-user-000002", email: "dytest-other@auth.draftyak.example" };
const THIRD = { subject: "DYTEST-user-000003", email: "dytest-third@auth.draftyak.example" };
const FAILED_LINE = "The sign-in failed. Nothing was kept.";
const DECLINED_LINE =
	"ChatGPT gave no access, so the sign-in was declined. Sign in again to use ChatGPT.";
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const LINE = /^[\x20-\x7e]{1,8192}$/;
const ACTION = /^[a-z][a-z0-9_]*(?:[.][a-z][a-z0-9_]*)*$/;

// Everything written while a case runs: both output streams, the console and process warnings.
// Each case's output is checked for secrets when it ends.
const written: string[] = [];
const CONSOLE = [
	"assert",
	"count",
	"debug",
	"dir",
	"dirxml",
	"error",
	"group",
	"groupCollapsed",
	"info",
	"log",
	"table",
	"timeEnd",
	"timeLog",
	"trace",
	"warn",
] as const;
const warned = (warning: Error): void => {
	written.push(inspect(warning));
};

let h: Harness;
beforeAll(() => {
	for (const method of CONSOLE)
		vi.spyOn(console, method).mockImplementation((...data: unknown[]) => {
			written.push(format(...data));
		});
	for (const stream of [process.stdout, process.stderr])
		vi.spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => {
			written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			return true;
		});
	process.on("warning", warned);
});
beforeEach(async () => {
	h = await harness();
});
afterEach(async () => {
	const queued = h.fake.queued();
	await h.close();
	canaries(written.splice(0));
	expect(Object.values(queued).every((count) => count === 0)).toBe(true);
});
afterAll(async () => {
	process.off("warning", warned);
	vi.restoreAllMocks();
	await closeSharedFront();
});

const rowOf = (instance = h.instance): SiwcRegistration | undefined =>
	h.f.store.read((db) => readSiwcRegistration(db, instance));
const actions = (): string[] => h.audits.map((entry) => entry.event.action);
const queryOf = (url: string | undefined): URLSearchParams => new URL(url ?? "").searchParams;
const discoveries = (): number =>
	h.front.requests.filter((request) => request.target === SIWC_AUTH_PATHS.discovery).length;
const tokenForms = (): URLSearchParams[] =>
	h.front.requests
		.filter((request) => request.target === SIWC_AUTH_PATHS.token)
		.map((request) => new URLSearchParams(Buffer.from(request.body).toString()));
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const late = (ms: number): Promise<"late"> => delay(ms).then(() => "late" as const);

// The forms the front received on `path` after its first `from` requests.
const revocationForms = (from = 0, path = SIWC_AUTH_PATHS.revocation): URLSearchParams[] =>
	h.front.requests
		.slice(from)
		.filter((request) => request.target === path)
		.map((request) => new URLSearchParams(Buffer.from(request.body).toString()));

// The rows only a kept grant writes.
const keptRows = (): unknown[][] =>
	h.f.store.read((db) =>
		["siwc_endpoints", "siwc_registrations"].map((table) => db.all(`SELECT * FROM main.${table}`)),
	);

// Waits until the front has received a request on `path`, walking past earlier ones.
async function requestTo(path: string): Promise<void> {
	for (;;) if ((await h.front.nextRequest()).target === path) return;
}

// Waits until the front has received a request on `path` after its first `from` requests.
async function requestAfter(from: number, path: string): Promise<void> {
	while (!h.front.requests.slice(from).some((request) => request.target === path))
		await h.front.nextRequest();
}

// One revocation after the front's first `from` requests: the last code exchange's refresh token,
// with the client that exchange named, which the fake now reads as revoked.
function expectRevokedOnce(from: number): void {
	const token = h.fake.issued().refreshTokens.at(-1) ?? "";
	expect(revocationForms(from).map((form) => [...form])).toEqual([
		[
			["token", token],
			["token_type_hint", "refresh_token"],
			["client_id", tokenForms().at(-1)?.get("client_id")],
		],
	]);
	expect(h.fake.refreshGrant(token)?.state).toBe("revoked");
}

async function refusal(work: Promise<unknown>): Promise<SiwcSignInError> {
	const thrown = await work.then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(thrown).toBeInstanceOf(SiwcSignInError);
	return thrown as SiwcSignInError;
}

function start(
	options: {
		instance?: string;
		actor?: SiwcActor;
		expect?: { enablePlan: boolean; account: string | null };
		op?: string;
		signal?: AbortSignal;
	} = {},
): Promise<SiwcSignInStarted> {
	return h.front.net(() =>
		h.signIn.start(
			{
				op: options.op ?? ulid(),
				instance: options.instance ?? h.instance,
				actor: options.actor ?? CLI,
				...(options.expect && { expect: options.expect }),
			},
			options.signal ? { signal: options.signal } : {},
		),
	);
}

// Every listener waits on the clock as it opens, so no new wait means no listener opened.
function expectNothingOpened(sent = 0, waits = 0): void {
	expect(h.front.requests).toHaveLength(sent);
	expect(h.clock.waits).toHaveLength(waits);
	expect(h.gate.holder(h.instance)).toBeUndefined();
}

async function signedIn(instance = h.instance): Promise<SiwcRegistration> {
	const ran = await cliSignIn(h, { instance });
	expect(ran.result).toMatchObject({ ok: true });
	const row = rowOf(instance);
	if (row === undefined) throw new Error("no row");
	return row;
}

async function deviceSignIn(instance = h.instance): Promise<{ ran: Ran; url: string | undefined }> {
	let url: string | undefined;
	const ran = await run(
		h,
		{ kind: "device", device: h.approverId },
		{
			instance,
			browse: async () => {
				url = openUrl(h);
				await browse(h, url ?? "");
			},
		},
	);
	return { ran, url };
}

function addInstance(): string {
	const instance = ulid();
	h.instances.lookup.set(instance, { name: "ChatGPT plan 2", auth: SIGN_IN_AUTH });
	return instance;
}

function secrets(planted: readonly string[] = []): string[] {
	const issued = h.fake.issued();
	const found = [
		...issued.codes,
		...issued.accessTokens,
		...issued.refreshTokens,
		...issued.idTokens,
		...planted,
	];
	for (const record of h.fake.authorizations()) {
		const query = new URLSearchParams(record.query);
		for (const name of ["state", "nonce", "code_challenge"]) {
			const value = query.get(name);
			if (value) found.push(value);
		}
	}
	for (const form of tokenForms()) {
		const verifier = form.get("code_verifier");
		if (verifier) found.push(verifier);
	}
	for (const { state, nonce, verifier, challenge } of attempts)
		found.push(state, nonce, verifier, challenge);
	return found.filter((value) => value.length >= 16);
}

function canaries(values: unknown, planted: readonly string[] = []): void {
	const text = JSON.stringify(values) ?? "";
	for (const secret of secrets(planted)) expect(text).not.toContain(secret);
	expect(text).not.toContain(`${SIWC_AUTH_ENDPOINTS.authorization}?`);
}

function columns(): unknown {
	return h.f.store.read((db) =>
		["siwc_host", "siwc_endpoints", "siwc_registrations", "audit_events"].map((table) => {
			try {
				return db.all(`SELECT * FROM main.${table}`);
			} catch {
				return [];
			}
		}),
	);
}

// Each table's row count, to see which tables a sign-in wrote to.
function rowCounts(): Record<string, number> {
	return h.f.store.read((db) =>
		Object.fromEntries(
			db
				.all<{ name: string }>(
					"SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%'",
				)
				.map(({ name }) => [
					name,
					db.get<{ total: number }>(`SELECT count(*) AS total FROM main."${name}"`)?.total ?? 0,
				]),
		),
	);
}

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
	const address = server.address();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	if (address === null || typeof address === "string") throw new Error("no port");
	return address.port;
}

function rebinds(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const server = createServer();
		server.once("error", () => resolve(false));
		server.listen({ host: "127.0.0.1", port, exclusive: true }, () =>
			server.close(() => resolve(true)),
		);
	});
}

it("The CLI path needs the PIN", async () => {
	for (const [pin, code] of [
		[undefined, "PIN_REQUIRED"],
		["", "PIN_INVALID"],
		["000000", "PIN_INVALID"],
	] as const) {
		const ran = await run(h, { kind: "cli", ...(pin !== undefined && { pin }) });
		expect(ran.result).toEqual({ ok: false, code, notices: [] });
		expect(ran.notices).toEqual([]);
	}
	expect(h.opIds).toEqual([]);
	expect(h.instances.calls).toEqual([]);
	expectNothingOpened();
});

it("The CLI path with the PIN is admitted", async () => {
	const ran = await cliSignIn(h);
	expect(ran.notices).toEqual([
		"Open this address in a browser on this computer to sign in with ChatGPT:",
		ran.url,
		"The sign-in closes in 5 minutes.",
		"Signed in with ChatGPT. ChatGPT plan usage is on.",
	]);
	expect(ran.result).toEqual({
		ok: true,
		ownerAction: false,
		notices: ["Signed in with ChatGPT. ChatGPT plan usage is on."],
	});
	const row = rowOf();
	const [connected] = h.audits.map((entry) => entry.event);
	expect(connected).toMatchObject({
		action: SIWC_CONNECTED,
		actor: { kind: "cli", id: null },
		refs: { provider: h.instance, op: h.opIds[0], credential: row?.credential },
	});
	expect(Object.keys(connected?.refs ?? {}).sort()).toEqual(["credential", "op", "provider"]);
});

// The admin-op service has no entry for these callers, which hold no device's native peer, and the
// hub's own rules refuse each of them the sign-in's kind.
function expectOnlyDevicesAndCli(): void {
	for (const kind of ["browser", "agent", "plugin"] as const)
		expect(
			() => h.f.store.read((db) => h.f.authorizer.requirePrincipal(db, { kind, id: ulid() }, KIND)),
			kind,
		).toThrow("PRINCIPAL_REFUSED");
}

it("A device's approval runs the sign-in as that device", async () => {
	expectOnlyDevicesAndCli();
	expect(h.opIds).toEqual([]);
	expectNothingOpened();
	const admitted = await run(
		h,
		{ kind: "device", device: h.approverId },
		{
			browse: async () => {
				const url = openUrl(h);
				if (url) await browse(h, url);
			},
		},
	);
	expect(admitted.notices[0]).toBe("The sign-in is open in the DraftYak app.");
	expect(admitted.result).toMatchObject({ ok: true, ownerAction: false });
	expect(h.audits.at(-1)?.event.actor).toEqual({ kind: "device", id: h.approverId });
});

it("The plan-enable path is refused in the same cases", async () => {
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
	await signedIn();
	expect(h.signIn.facts(h.instance)?.enablePlan).toBe(true);
	const before = [rowOf(), h.opIds.length, h.front.requests.length, h.clock.waits.length];
	const refused: [Parameters<typeof run>[1], string][] = [
		[{ kind: "cli" }, "PIN_REQUIRED"],
		[{ kind: "cli", pin: "" }, "PIN_INVALID"],
		[{ kind: "cli", pin: "000000" }, "PIN_INVALID"],
	];
	for (const [entry, code] of refused) {
		// A run that got through would print its first line; the abort then ends it at once.
		const controller = new AbortController();
		const ran = await run(h, entry, {
			signal: controller.signal,
			browse: async () => controller.abort(),
		});
		expect(ran.result).toEqual({ ok: false, code, notices: [] });
		expect(ran.notices).toEqual([]);
	}
	expect([rowOf(), h.opIds.length, h.front.requests.length, h.clock.waits.length]).toEqual(before);
	expect(h.gate.holder(h.instance)).toBeUndefined();
});

it("Malformed ops", async () => {
	const handler = h.handler();
	const id = ulid();
	const signal = new AbortController().signal;
	const cases: SiwcAdminOp[] = [
		{ id, kind: "ai.credential-disconnect", ids: [h.instance] },
		{ id, kind: KIND, ids: [] },
		{ id, kind: KIND, ids: [h.instance, h.instance] },
		{ id, kind: KIND, ids: ["not-a-ulid"] },
		{ id, kind: KIND, ids: [h.instance.toLowerCase()] },
	];
	for (const op of cases) {
		const ran = await h.front.net(() => handler(op, { signal }));
		expect(ran.notices).toEqual([]);
		expect(await ran.done).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
	}
	for (const ids of [[], ["not-a-ulid"], [h.instance, h.instance]]) {
		const ran = await run(h, { kind: "cli", pin: PIN }, { ids });
		expect(ran.result).toMatchObject({ ok: false });
	}
	expect(h.instances.calls).toEqual([]);
	expectNothingOpened();
	const request = { op: ulid(), instance: h.instance, actor: CLI };
	for (const options of [null, { signal: {} }, { signal: "aborted" }]) {
		const error = await refusal(h.signIn.start(request as never, options as never));
		expect([error.code, error.facts]).toEqual(["SIGN_IN_FAILED", { detail: "malformed" }]);
	}
	for (const ids of [
		{ op: "not-a-ulid" },
		{ op: ulid().toLowerCase() },
		{ instance: "not-a-ulid" },
	]) {
		const error = await refusal(start(ids));
		expect([error.code, error.facts]).toEqual(["SIGN_IN_FAILED", { detail: "malformed" }]);
	}
	expect(h.instances.calls).toEqual([]);
	expectNothingOpened();
	const later = await start({ instance: addInstance() });
	later.cancel();
	expect(await later.outcome).toEqual({ kind: "cancelled" });
});

it("A start signal is read once and not touched after the gate", async () => {
	const throwing = (): never => {
		throw new Error("DYTEST-hostile");
	};
	// A native signal whose own members throw: it is followed, never read after the gate.
	const hostile = (signal: AbortSignal): AbortSignal => {
		Object.defineProperty(signal, "aborted", { get: throwing });
		for (const name of ["addEventListener", "removeEventListener"])
			Object.defineProperty(signal, name, { value: throwing });
		return signal;
	};
	let reads = 0;
	const changing = {
		get signal() {
			reads++;
			return reads === 1 ? new AbortController().signal : {};
		},
	};
	const inherited = {
		get signal() {
			return new AbortController().signal;
		},
	};
	const request = { op: ulid(), instance: h.instance, actor: CLI };
	for (const options of [
		{ signal: Object.create(AbortSignal.prototype) },
		Object.create({ signal: new AbortController().signal }),
		Object.create(inherited),
		changing,
	]) {
		const error = await refusal(h.signIn.start(request as never, options as never));
		expect([error.code, error.facts]).toEqual(["SIGN_IN_FAILED", { detail: "malformed" }]);
		expect(h.gate.holder(h.instance)).toBeUndefined();
	}
	const kept = await start({ signal: hostile(new AbortController().signal) });
	await browse(h, kept.authorizationUrl);
	expect(await kept.outcome).toEqual({ kind: "signed-in", planUsage: "on" });
	expect(h.gate.holder(h.instance)).toBeUndefined();
	const controller = new AbortController();
	const followed = await start({ signal: hostile(controller.signal) });
	controller.abort();
	expect(await followed.outcome).toEqual({ kind: "cancelled" });
	expect(h.gate.holder(h.instance)).toBeUndefined();
	const next = await start();
	next.cancel();
	expect(await next.outcome).toEqual({ kind: "cancelled" });
});

it("A throw from the followed signal after the gate releases it", async () => {
	// The native follower reads its source's own aborted slot on each read, after the gate too.
	const signal = new AbortController().signal;
	const slot = Object.getOwnPropertySymbols(signal).find((key) => key.description === "kAborted");
	if (slot === undefined) throw new Error("no aborted slot");
	let thrown = 0;
	Object.defineProperty(signal, slot, {
		configurable: true,
		get() {
			if (h.gate.holder(h.instance) === undefined) return false;
			thrown++;
			throw new Error("DYTEST-hostile");
		},
	});
	const error = await refusal(start({ signal }));
	expect([error.code, error.facts]).toEqual(["SIGN_IN_FAILED", {}]);
	expect(thrown).toBeGreaterThan(0);
	expectNothingOpened();
	const next = await start();
	next.cancel();
	expect(await next.outcome).toEqual({ kind: "cancelled" });
});

it("A close() while the start signal is read ends that sign-in", async () => {
	// A service of its own on the harness's gate, closed from its start signal's aborted slot.
	const own = createSiwcSignIn({
		clock: h.clock,
		store: h.store,
		audit: { append: () => {} },
		auth: siwcBase(h.clock),
		sink: h.sink,
		hints: h.hints,
		instances: h.instances,
		gate: h.gate,
		callbackPort: 0,
	});
	const signal = new AbortController().signal;
	const slot = Object.getOwnPropertySymbols(signal).find((key) => key.description === "kAborted");
	if (slot === undefined) throw new Error("no aborted slot");
	let closes = 0;
	Object.defineProperty(signal, slot, {
		configurable: true,
		get() {
			if (h.gate.holder(h.instance) !== undefined) {
				closes++;
				own.close();
			}
			return false;
		},
	});
	const error = await refusal(
		h.front.net(() => own.start({ op: ulid(), instance: h.instance, actor: CLI }, { signal })),
	);
	expect([error.code, error.facts]).toEqual(["SIGN_IN_FAILED", { detail: "aborted" }]);
	expect(closes).toBeGreaterThan(0);
	expectNothingOpened();
	const next = await start();
	next.cancel();
	expect(await next.outcome).toEqual({ kind: "cancelled" });
});

it("An approval that names no device never passes for the command line", async () => {
	const handler = h.handler();
	const signal = new AbortController().signal;
	const approval = { device: h.approverId, approvedAt: 1, subject: {} };
	for (const wrong of [null, {}, { kind: "cli" }, { ...approval, device: "not-a-ulid" }]) {
		const op = { id: ulid(), kind: KIND, ids: [h.instance], approval: wrong } as SiwcAdminOp;
		const ran = await h.front.net(() => handler(op, { signal }));
		expect(ran.notices).toEqual([]);
		expect(await ran.done).toEqual({
			ok: false,
			code: "ACTOR_MISMATCH",
			notices: ["Only the device that asked can run this sign-in. Nothing changed."],
		});
	}
	expectNothingOpened();
});

it("Instances", async () => {
	const apiKey = ulid();
	h.instances.lookup.set(apiKey, { name: "API key", auth: API_KEY_AUTH });
	expect(h.instances.describe(apiKey)).toBeUndefined();
	expect(h.instances.describe(h.instance)).toMatchObject({ auth: SIGN_IN_AUTH });
	for (const instance of [apiKey, ulid()]) {
		const ran = await run(h, { kind: "cli", pin: PIN }, { instance });
		expect(ran.result).toEqual({
			ok: false,
			code: "INSTANCE_UNKNOWN",
			notices: [SIWC_NOT_SIWC_LINE],
		});
		expect((await refusal(start({ instance }))).code).toBe("INSTANCE_UNKNOWN");
	}
	const odd = ulid();
	h.instances.lookup.set(odd, {
		name: "Odd",
		auth: { ...SIGN_IN_AUTH, resource: "https://api.openai.com/v2" },
	});
	const error = await refusal(start({ instance: odd }));
	expect([error.code, error.facts]).toEqual(["SIGN_IN_FAILED", { detail: "descriptor differs" }]);
	expectNothingOpened();
});

it("One sign-in at a time", async () => {
	const first = await start();
	const sent = h.front.requests.length;
	const waits = h.clock.waits.length;
	const second = addInstance();
	expect((await refusal(start({ instance: second }))).code).toBe("SIGN_IN_BUSY");
	expect((await refusal(start())).code).toBe("SIGN_IN_BUSY");
	expect(h.front.requests).toHaveLength(sent);
	expect(h.clock.waits).toHaveLength(waits);
	expect(h.gate.holder(second)).toBeUndefined();
	expect(h.signIn.flow(first.op)?.state).toBe("open");
	await browse(h, first.authorizationUrl);
	expect(await first.outcome).toEqual({ kind: "signed-in", planUsage: "on" });
	const again = await start({ instance: second });
	again.cancel();
	await again.outcome;
});

it("The gate is shared with the disconnect", async () => {
	const release = h.gate.enter(h.instance, "disconnect");
	const waits = h.clock.waits.length;
	const ran = await run(h, { kind: "cli", pin: PIN });
	expect(ran.result).toEqual({ ok: false, code: "SIGN_IN_BUSY", notices: [SIWC_BUSY_LINE] });
	expect(h.front.requests).toEqual([]);
	expect(h.clock.waits).toHaveLength(waits);
	expect(h.gate.holder(h.instance)).toBe("disconnect");
	release?.();
	const started = await start();
	expect(h.gate.holder(h.instance)).toBe("sign-in");
	expect(h.gate.enter(h.instance, "disconnect")).toBeUndefined();
	started.cancel();
	await started.outcome;
	expect(h.gate.holder(h.instance)).toBeUndefined();
	const ended = await cliSignIn(h);
	expect(ended.result.ok).toBe(true);
	expect(h.gate.holder(h.instance)).toBeUndefined();
});

it("The printed URL", async () => {
	const ran = await cliSignIn(h);
	const url = ran.url ?? "";
	expect(url.startsWith(`${SIWC_AUTH_ENDPOINTS.authorization}?`)).toBe(true);
	expect(checkSiwcAuthorizationUrl(url)).toBe(true);
	expect(url.length).toBeLessThanOrEqual(8_192);
	expect(h.fake.authorizations().at(-1)?.query).toBe(new URL(url).search.slice(1));
	expect(ran.notices.filter((line) => line === url)).toHaveLength(1);
});

it("One discovery per attempt", async () => {
	const fresh = createSiwcSignIn({
		clock: h.clock,
		store: h.store,
		audit: { append: () => {} },
		auth: siwcBase(h.clock),
		sink: h.sink,
		hints: h.hints,
		instances: h.instances,
		gate: h.gate,
		callbackPort: 0,
	});
	fresh.facts(h.instance);
	fresh.flow(ulid());
	fresh.close();
	expect(discoveries()).toBe(0);
	await cliSignIn(h);
	expect(discoveries()).toBe(1);
	h.signIn.facts(h.instance);
	expect(discoveries()).toBe(1);
	await cliSignIn(h);
	expect(discoveries()).toBe(2);
});

it("Reauthorization hints", async () => {
	const first = await run(
		h,
		{ kind: "device", device: h.approverId },
		{ browse: async () => void (await browse(h, openUrl(h) ?? "")) },
	);
	expect(first.result.ok).toBe(true);
	const saved = rowOf();
	const planted = h.fake.issued().idTokens.at(-1) ?? "";
	h.hints.saved.set(h.instance, { clientId: saved?.clientId ?? "", idTokenHint: planted });
	const cli = await cliSignIn(h);
	const cliQuery = queryOf(cli.url);
	expect(cliQuery.get("client_id")).toBe(saved?.clientId);
	expect(cliQuery.get("login_hint")).toBe(saved?.account);
	expect(cliQuery.has("id_token_hint")).toBe(false);
	expect(h.hints.calls).toEqual([]);
	let deviceUrl = "";
	const device = await run(
		h,
		{ kind: "device", device: h.approverId },
		{
			browse: async () => {
				deviceUrl = openUrl(h) ?? "";
				await browse(h, deviceUrl);
			},
		},
	);
	expect(device.result.ok).toBe(true);
	expect(queryOf(deviceUrl).get("id_token_hint")).toBe(planted);
	expect(device.notices.join("\n")).not.toContain(planted);
	expect(h.hints.calls).toHaveLength(1);
	expect(h.hints.calls[0]?.instance).toBe(h.instance);
	expect(h.hints.calls[0]?.signal).toBeInstanceOf(AbortSignal);
	expect(JSON.stringify(h.audits.map((entry) => entry.event))).not.toContain(planted);
	const actor = { kind: "device" as const, id: h.approverId };
	const watched = await start({ actor });
	watched.cancel();
	await watched.outcome;
	expect(h.hints.calls.at(-1)?.signal.aborted).toBe(true);
	h.hints.saved.set(h.instance, { clientId: "oaiapp_DYTEST_foreign", idTokenHint: planted });
	const foreign = await start({ actor });
	expect(queryOf(foreign.authorizationUrl).has("id_token_hint")).toBe(false);
	foreign.cancel();
	await foreign.outcome;
	h.hints.saved.set(h.instance, new Error("locked"));
	const sent = h.front.requests.length;
	const waits = h.clock.waits.length;
	expect((await refusal(start({ actor }))).code).toBe("SIGN_IN_FAILED");
	expectNothingOpened(sent, waits);
});

it("Two sign-ins carry the host ID", async () => {
	const first = await cliSignIn(h);
	const second = await cliSignIn(h, { instance: addInstance() });
	const hostId = h.f.store.read(
		(db) => db.get<{ host_id: string }>("SELECT host_id FROM main.siwc_host")?.host_id,
	);
	expect(queryOf(first.url).get("ext_agent_host_id")).toBe(hostId);
	expect(queryOf(second.url).get("ext_agent_host_id")).toBe(hostId);
	expect(h.f.store.read((db) => listSiwcRegistrations(db)).map((row) => row.hostId)).toEqual([
		hostId,
		hostId,
	]);
});

// The owner's browser reloading an earlier callback tab.
function reload(location: URL): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const sent = request(
			{
				host: "127.0.0.1",
				port: Number(location.port),
				path: `${location.pathname}${location.search}`,
				headers: { host: location.host },
			},
			(answer) => {
				const chunks: Buffer[] = [];
				answer.on("data", (chunk: Buffer) => chunks.push(chunk));
				answer.once("end", () =>
					resolve({ status: answer.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
				);
			},
		);
		sent.once("error", reject);
		sent.end();
	});
}

it("Each sign-in has its own state, nonce and verifier", async () => {
	await h.close();
	h = await harness({ callbackPort: await freePort() });
	let earlier: URL | undefined;
	const first = await cliSignIn(h, {
		tamper: (location) => {
			earlier = new URL(location.href);
		},
	});
	expect(first.result.ok).toBe(true);
	if (earlier === undefined) throw new Error("no callback");
	const op = ulid();
	const second = await start({ op });
	const [a, b] = [queryOf(first.url), queryOf(second.authorizationUrl)];
	for (const name of ["state", "nonce", "code_challenge"]) {
		expect(a.get(name)).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(b.get(name)).not.toBe(a.get(name));
	}
	expect(earlier.port).toBe(new URL(b.get("redirect_uri") ?? "").port);
	const forms = tokenForms().length;
	expect(await reload(earlier)).toEqual(SIWC_CALLBACK_PAGES.foreign);
	expect(h.signIn.flow(op)?.state).toBe("open");
	expect(tokenForms()).toHaveLength(forms);
	await browse(h, second.authorizationUrl);
	expect(await second.outcome).toEqual({ kind: "signed-in", planUsage: "on" });
	const [before, after] = tokenForms().map((form) => form.get("code_verifier"));
	expect(before).toMatch(/^[A-Za-z0-9_-]{43}$/);
	expect(after).toMatch(/^[A-Za-z0-9_-]{43}$/);
	expect(after).not.toBe(before);
});

it("An unfinished sign-in's values are never used again", async () => {
	await h.close();
	h = await harness({ callbackPort: await freePort() });
	type End = (started: SiwcSignInStarted, callback: URL) => unknown;
	const endings: [SiwcSignInOutcome, End][] = [
		[{ kind: "cancelled" }, (started) => started.cancel()],
		[
			{ kind: "timeout" },
			() => {
				h.clock.advance(SIWC_SIGN_IN_TIMEOUT_MS);
				h.clock.fire();
			},
		],
		[
			{ kind: "refused", code: "SIGN_IN_FAILED" },
			(_, callback) => {
				const failing = new URL(callback.href);
				failing.searchParams.delete("code");
				failing.searchParams.set("error", "server_error");
				return reload(failing);
			},
		],
	];
	for (const [ended, end] of endings) {
		const earlier = await start();
		// The issuer's callback for it, held back from its listener.
		const issued = await h.fake.fetch(earlier.authorizationUrl, { redirect: "manual" });
		const callback = new URL(issued.headers.get("location") ?? "");
		await end(earlier, callback);
		expect(await earlier.outcome).toEqual(ended);
		const op = ulid();
		const next = await start({ op });
		const [a, b] = [queryOf(earlier.authorizationUrl), queryOf(next.authorizationUrl)];
		for (const name of ["state", "nonce", "code_challenge"])
			expect(b.get(name)).not.toBe(a.get(name));
		expect(callback.port).toBe(new URL(b.get("redirect_uri") ?? "").port);
		expect(await reload(callback)).toEqual(SIWC_CALLBACK_PAGES.foreign);
		expect(h.signIn.flow(op)?.state).toBe("open");
		next.cancel();
		expect(await next.outcome).toEqual({ kind: "cancelled" });
	}
	expect(tokenForms()).toEqual([]);
});

it("Another host ID's registration is refused", async () => {
	const row = await signedIn();
	h.front.reset();
	const waits = h.clock.waits.length;
	h.store.tamper = (sql, found) =>
		sql.includes("siwc_registrations")
			? { ...found, host_id: "urn:uuid:00000000-0000-4000-8000-0000000000aa" }
			: found;
	const error = await refusal(start());
	expect([error.code, error.facts]).toEqual(["SIGN_IN_FAILED", { detail: "host ID differs" }]);
	expectNothingOpened(0, waits);
	h.store.tamper = undefined;
	expect(rowOf()).toEqual(row);
	const instance = addInstance();
	const foreign = h.fake.registerClient({
		hostId: "urn:uuid:00000000-0000-4000-8000-0000000000bb",
	});
	h.fake.enqueueCallback({ kind: "name-client", clientId: foreign });
	const ran = await cliSignIn(h, { instance });
	expect(ran.result).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
	expect(h.fake.tokenRequests().at(-1)).toMatchObject({ status: 400, error: "invalid_grant" });
	expect(rowOf(instance)).toBeUndefined();
	expect(h.sink.kept).toHaveLength(1);
});

it("access_denied exchanges nothing", async () => {
	h.fake.enqueueConsent({ kind: "decline" });
	const ran = await cliSignIn(h);
	expect(ran.result).toEqual({
		ok: false,
		code: "SIGN_IN_CANCELLED",
		notices: ["The sign-in was cancelled. Nothing changed."],
	});
	expect(tokenForms()).toEqual([]);
	expect(rowOf()).toBeUndefined();
	const row = await signedIn();
	h.fake.enqueueConsent({ kind: "decline" });
	await recordPlanOff();
	const declined = await cliSignIn(h);
	expect(declined.result).toMatchObject({ ok: false, code: "SIGN_IN_CANCELLED" });
	expect(rowOf()).toEqual({ ...row, planUsage: "off" });
	expect(actions().filter((action) => action === SIWC_CONNECT_ENDED)).toHaveLength(2);
	const forms = tokenForms().length;
	for (const tamper of [
		(location: URL) => {
			location.searchParams.delete("code");
			location.searchParams.set("error", "server_error");
		},
		(location: URL) => location.searchParams.delete("code"),
	]) {
		const ran = await cliSignIn(h, { tamper });
		expect(ran.result).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
		expect(tokenForms()).toHaveLength(forms);
		expect(rowOf()).toEqual({ ...row, planUsage: "off" });
		expect(actions().at(-1)).toBe(SIWC_CONNECT_ENDED);
	}
	expect(actions().filter((action) => action === SIWC_CONNECT_ENDED)).toHaveLength(4);
	expect(h.sink.kept).toHaveLength(1);
});

async function recordPlanOff(): Promise<void> {
	h.f.store.write((tx) => recordSiwcState(tx, h.instance, { planUsage: "off" }));
}

it("One redirect_uri", async () => {
	const ran = await cliSignIn(h);
	const sent = queryOf(ran.url).get("redirect_uri");
	expect(sent).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
	expect(tokenForms().map((form) => form.get("redirect_uri"))).toEqual([sent]);
});

it("The verifier and the code go only to the token endpoint", async () => {
	const row = await signedIn();
	const planted = h.fake.issued().idTokens.at(-1) ?? "";
	h.hints.saved.set(h.instance, { clientId: row.clientId ?? "", idTokenHint: planted });
	const signIns = [
		async () => {
			const ran = await cliSignIn(h);
			return { ok: ran.result.ok, url: ran.url };
		},
		async () => {
			const { ran, url } = await deviceSignIn();
			return { ok: ran.result.ok, url };
		},
	];
	for (const [index, signIn] of signIns.entries()) {
		const before = h.front.requests.length;
		const { ok, url } = await signIn();
		expect(ok).toBe(true);
		const sent = h.front.requests.slice(before);
		expect(sent.map((request) => `${request.method} ${request.target}`)).toEqual([
			`GET ${SIWC_AUTH_PATHS.discovery}`,
			`POST ${SIWC_AUTH_PATHS.token}`,
			`GET ${SIWC_AUTH_PATHS.jwks}`,
		]);
		const query = queryOf(url);
		expect(query.get("id_token_hint")).toBe(index === 1 ? planted : null);
		const form = new URLSearchParams(Buffer.from(sent[1]?.body ?? []).toString());
		const code = h.fake.issued().codes.at(-1) ?? "";
		const verifier = form.get("code_verifier") ?? "";
		expect(form.get("code")).toBe(code);
		expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
		const hidden = [
			query.get("state"),
			query.get("nonce"),
			query.get("code_challenge"),
			planted,
		].map((value) => value ?? "");
		for (const value of hidden) expect(value.length).toBeGreaterThanOrEqual(16);
		for (const [at, request] of sent.entries()) {
			const text = [
				request.method,
				request.target,
				JSON.stringify(request.headers),
				Buffer.from(request.body).toString(),
			].join("\n");
			for (const value of [code, verifier]) expect(text.includes(value)).toBe(at === 1);
			for (const value of hidden) expect(text).not.toContain(value);
		}
	}
});

it("A token endpoint redirect is not followed", async () => {
	h.fake.enqueueRedirect({
		path: SIWC_AUTH_PATHS.token,
		status: 302,
		location: "https://auth.openai.com/elsewhere",
	});
	const ran = await cliSignIn(h);
	expect(ran.result).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
	expect(h.front.requests.map((request) => request.target)).not.toContain("/elsewhere");
	expect(rowOf()).toBeUndefined();
	expect(h.sink.kept).toEqual([]);
});

it("Incomplete token answers end SIGN_IN_FAILED", async () => {
	const row = await signedIn();
	const before = h.front.requests.length;
	const issued = h.fake.issued().refreshTokens.length;
	const steps: (() => void)[] = [
		() => h.fake.enqueueTokenAnswer({ change: "no-id-token" }),
		() => h.fake.enqueueTokenError({ error: "invalid_grant" }),
	];
	for (const step of steps) {
		step();
		const ran = await cliSignIn(h);
		expect(ran.result).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
		expect(rowOf()).toEqual(row);
		expect(actions().at(-1)).toBe(SIWC_CONNECT_ENDED);
	}
	const started = await start();
	h.front.answerNext({ status: 503, body: "" });
	await browse(h, started.authorizationUrl);
	expect(await started.outcome).toEqual({ kind: "refused", code: "SIGN_IN_FAILED" });
	await h.signIn.settled();
	expect(rowOf()).toEqual(row);
	expect(actions().at(-1)).toBe(SIWC_CONNECT_ENDED);
	expect(h.sink.kept).toHaveLength(1);
	// The 200 came on a returning sign-in of the kept client and account; the others held no grant.
	const unread = h.fake.issued().refreshTokens.slice(issued);
	expect(unread).toHaveLength(1);
	expect(h.fake.refreshGrant(unread[0] ?? "")?.state).toBe("current");
	expect(revocationForms(before)).toEqual([]);
	const first = h.front.requests.length;
	const instance = addInstance();
	h.fake.enqueueTokenAnswer({ change: "no-id-token" });
	const registering = await cliSignIn(h, { instance });
	expect(registering.result).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
	expect(rowOf(instance)).toBeUndefined();
	// The fake gives each registration its own client.
	expect(tokenForms().at(-1)?.get("client_id")).not.toBe(row.clientId);
	expectRevokedOnce(first);
});

// Each breaks one of the rules for a 200 to the code exchange.
const BROKEN_ANSWERS: readonly [string, Readonly<Record<string, unknown>>][] = [
	["another token type", { token_type: "mac" }],
	["no lifetime", { expires_in: undefined }],
	["a lifetime over a day", { expires_in: 86_401 }],
	["no access token", { access_token: undefined }],
];

it.each(BROKEN_ANSWERS)(
	"The refresh token of a first sign-in's answer with %s is revoked once",
	async (_name, broken) => {
		const before = h.front.requests.length;
		const ran = await cliSignIn(h, {
			tamper: (location) => {
				// The grant of the client this callback names, in the answer to its code.
				const grant = h.fake.issueTokens(location.searchParams.get("client_id") ?? "");
				h.front.answerNext({
					status: 200,
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						access_token: grant.accessToken,
						refresh_token: grant.refreshToken,
						token_type: "Bearer",
						expires_in: 3_600,
						scope: grant.scopes.join(" "),
						...broken,
					}),
				});
			},
		});
		expect(ran.result).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
		expect(rowOf()).toBeUndefined();
		expect(h.sink.kept).toEqual([]);
		expectRevokedOnce(before);
	},
);

it("invalid_client on a reauthorization drops the client", async () => {
	const row = await signedIn();
	h.fake.removeClient(row.clientId ?? "");
	const ran = await cliSignIn(h);
	expect(ran.result).toEqual({
		ok: false,
		code: "INVALID_CLIENT",
		notices: ["ChatGPT no longer accepts DraftYak's registration. Sign in again to register anew."],
	});
	expect(rowOf()).toEqual({ ...row, clientId: null, signIn: "reauth-required" });
	expect(actions().slice(-2)).toEqual([SIWC_CLIENT_DROPPED, SIWC_CONNECT_ENDED]);
	expect(h.audits.at(-2)?.event.refs).toEqual({
		provider: h.instance,
		op: h.opIds.at(-1),
		credential: row.credential,
	});
	const next = await cliSignIn(h);
	expect(queryOf(next.url).get("client_id")).toBe("dynamic_agent_client");
	expect(queryOf(next.url).get("agent_name_hint")).toBe("DraftYak");
	expect(queryOf(next.url).get("ext_agent_host_id")).toBe(row.hostId);
	expect(queryOf(ran.url).get("ext_agent_host_id")).toBe(row.hostId);
	expect(next.result.ok).toBe(true);
	expect(rowOf()?.clientId).not.toBe(row.clientId);
	expect(rowOf()?.signIn).toBe("signed-in");
});

it.each(["unauthorized_client", "invalid_client"])(
	"An error callback of %s drops the client that the address named",
	async (reason) => {
		const row = await signedIn();
		const refuses = (issuer?: string) => (location: URL) => {
			location.searchParams.delete("code");
			location.searchParams.set("error", reason);
			if (issuer !== undefined) location.searchParams.set("iss", issuer);
		};
		const failed = { ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] };
		const forms = tokenForms().length;
		const elsewhere = await cliSignIn(h, { tamper: refuses("https://auth.openai.example") });
		expect(elsewhere.result).toEqual(failed);
		expect(rowOf()).toEqual(row);
		expect(actions()).not.toContain(SIWC_CLIENT_DROPPED);
		const ran = await cliSignIn(h, { tamper: refuses(SIWC_AUTH_ISSUER) });
		expect(queryOf(ran.url).get("client_id")).toBe(row.clientId);
		expect(ran.result).toEqual({
			ok: false,
			code: "INVALID_CLIENT",
			notices: [
				"ChatGPT no longer accepts DraftYak's registration. Sign in again to register anew.",
			],
		});
		const dropped = { ...row, clientId: null, signIn: "reauth-required" };
		expect(rowOf()).toEqual(dropped);
		expect(actions().slice(-2)).toEqual([SIWC_CLIENT_DROPPED, SIWC_CONNECT_ENDED]);
		// A registration names no saved client, so the same error drops nothing.
		const registering = await cliSignIn(h, { tamper: refuses() });
		expect(queryOf(registering.url).get("client_id")).toBe("dynamic_agent_client");
		expect(registering.result).toEqual(failed);
		expect(rowOf()).toEqual(dropped);
		expect(tokenForms()).toHaveLength(forms);
		expect((await cliSignIn(h)).result.ok).toBe(true);
		expect(rowOf()).toMatchObject({ signIn: "signed-in", subject: row.subject });
		expect(rowOf()?.clientId).not.toBe(row.clientId);
	},
);

it("invalid_client on a registration keeps nothing", async () => {
	h.fake.enqueueTokenError({ error: "invalid_client" });
	const ran = await cliSignIn(h);
	expect(ran.result).toMatchObject({ ok: false, code: "INVALID_CLIENT" });
	expect(rowOf()).toBeUndefined();
	expect(actions()).toEqual([SIWC_CONNECT_ENDED]);
	expect(h.sink.kept).toEqual([]);
});

it("The new client is taken only for the saved account", async () => {
	const row = await signedIn();
	h.f.store.write((tx) => dropRefusedSiwcClient(tx, h.instance, row.clientId ?? ""));
	h.fake.useAccount(OTHER);
	const other = await cliSignIn(h);
	expect(other.result).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
	expect(rowOf()?.clientId).toBeNull();
	h.fake.useAccount(SIWC_AUTH_ACCOUNT);
	const same = await cliSignIn(h);
	expect(same.result.ok).toBe(true);
	expect(rowOf()?.clientId).not.toBeNull();
	expect(rowOf()?.clientId).not.toBe(row.clientId);
	expect(rowOf()?.subject).toBe(row.subject);
});

it("An incomplete registration callback", async () => {
	const ran = await cliSignIn(h, {
		tamper: (location) => location.searchParams.delete("client_id"),
	});
	expect(ran.result).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
	expect(tokenForms()).toEqual([]);
	expect(rowOf()).toBeUndefined();
});

it("A returning callback that names another client", async () => {
	const row = await signedIn();
	const other = h.fake.registerClient({ hostId: row.hostId });
	expect(other).not.toBe(row.clientId);
	const forms = tokenForms().length;
	h.fake.enqueueCallback({ kind: "name-client", clientId: other });
	const ran = await cliSignIn(h);
	expect(queryOf(ran.url).get("client_id")).toBe(row.clientId);
	expect(ran.result).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
	expect(tokenForms()).toHaveLength(forms);
	expect(rowOf()).toEqual(row);
	expect(actions().at(-1)).toBe(SIWC_CONNECT_ENDED);
	expect(h.sink.kept).toHaveLength(1);
});

it("Issuer mix-up", async () => {
	for (const issuer of [
		"https://auth.openai.example",
		"https://auth.openai.com/",
		"https://auth.openai.com.example",
		"https://AUTH.openai.com",
		"https://auth.openai.com:443",
		"http://auth.openai.com",
	]) {
		const mixed = await cliSignIn(h, {
			tamper: (location) => location.searchParams.set("iss", issuer),
		});
		expect(mixed.result, issuer).toEqual({
			ok: false,
			code: "SIGN_IN_FAILED",
			notices: [FAILED_LINE],
		});
	}
	expect(tokenForms()).toEqual([]);
	const matching = await cliSignIn(h, {
		tamper: (location) => location.searchParams.set("iss", "https://auth.openai.com"),
	});
	expect(matching.result.ok).toBe(true);
});

it("Another account on a returning sign-in", async () => {
	const row = await signedIn();
	h.fake.useAccount(OTHER);
	const ran = await cliSignIn(h);
	expect(ran.result).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
	expect(rowOf()).toEqual(row);
	expect(h.sink.kept).toHaveLength(1);
});

const REFUSED_AT_KEEP: readonly [string, boolean, () => void][] = [
	[
		"the token sink throws",
		false,
		() => {
			h.sink.fail = new Error("DYTEST-sink");
		},
	],
	[
		"the host ID differs at the keep",
		false,
		() => {
			h.store.tamper = (sql, row) =>
				sql.includes("siwc_host")
					? { ...row, host_id: "urn:uuid:00000000-0000-4000-8000-0000000000aa" }
					: row;
		},
	],
	[
		"the keep's read-back is refused",
		false,
		() => {
			h.store.tamper = (sql, row) =>
				sql.includes("siwc_registrations") ? { ...row, sign_in: "DYTEST" } : row;
		},
	],
	["another account signs in", true, () => h.fake.useAccount(OTHER)],
];

it.each(REFUSED_AT_KEEP)(
	"A grant refused after the code exchange is revoked once with its own client: %s",
	async (_name, returning, refuse) => {
		const row = returning ? await signedIn() : undefined;
		const rows = keptRows();
		const before = h.front.requests.length;
		const ran = await run(
			h,
			{ kind: "cli", pin: PIN },
			{
				// After start(), which reads the saved row and makes the host ID.
				browse: async (url) => {
					refuse();
					await browse(h, url ?? "");
				},
			},
		);
		h.store.tamper = undefined;
		expect(ran.result).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
		expectRevokedOnce(before);
		expect(rowOf()).toEqual(row);
		expect(keptRows()).toEqual(rows);
	},
);

it("The revocation uses this attempt's endpoint, with or without stored ones", async () => {
	h.sink.fail = new Error("DYTEST-sink");
	const refused = await cliSignIn(h);
	expect(refused.result).toMatchObject({ ok: false, code: "SIGN_IN_FAILED" });
	expect(h.f.store.read((db) => readSiwcEndpoints(db))).toBeUndefined();
	expectRevokedOnce(0);
	h.sink.fail = undefined;
	const row = await signedIn();
	const stored = h.f.store.read((db) => readSiwcEndpoints(db));
	expect(stored?.revocation).toBe(SIWC_AUTH_ENDPOINTS.revocation);
	const moved = "/oauth/revoke-v2";
	h.fake.enqueueDiscovery({
		kind: "endpoint",
		field: "revocation_endpoint",
		url: `${SIWC_AUTH_ISSUER}${moved}`,
	});
	h.fake.useAccount(OTHER);
	const before = h.front.requests.length;
	const other = await cliSignIn(h);
	expect(other.result).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
	expect(h.front.requests.slice(before).map((sent) => `${sent.method} ${sent.target}`)).toEqual([
		`GET ${SIWC_AUTH_PATHS.discovery}`,
		`POST ${SIWC_AUTH_PATHS.token}`,
		`GET ${SIWC_AUTH_PATHS.jwks}`,
		`POST ${moved}`,
	]);
	expect(revocationForms(before, moved).map((form) => [...form])).toEqual([
		[
			["token", h.fake.issued().refreshTokens.at(-1)],
			["token_type_hint", "refresh_token"],
			["client_id", row.clientId],
		],
	]);
	expect(h.f.store.read((db) => readSiwcEndpoints(db))).toEqual(stored);
});

it("A refused decline sends nothing", async () => {
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
	const row = await signedIn();
	expect(row).toMatchObject({ signIn: "signed-in", planUsage: "off" });
	// The plan-enable path shows consent, so the other account keeps identity only.
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_IDENTITY_ONLY });
	h.fake.useAccount(OTHER);
	const issued = h.fake.issued().refreshTokens.length;
	const revoked = h.fake.revocations().length;
	const before = h.front.requests.length;
	const ran = await cliSignIn(h);
	expect(ran.url?.endsWith("&prompt=consent")).toBe(true);
	expect(ran.result).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
	expect(h.fake.issued().refreshTokens).toHaveLength(issued);
	expect(revocationForms(before)).toEqual([]);
	expect(h.fake.revocations()).toHaveLength(revoked);
	expect(rowOf()).toEqual(row);
});

it("One attempt, cut by close()", async () => {
	h.sink.fail = new Error("DYTEST-sink");
	for (const fault of [{ kind: "server-error", status: 503 }, { kind: "drop" }] as const) {
		h.fake.faults.add({ ...fault, path: SIWC_AUTH_PATHS.revocation });
		const before = h.front.requests.length;
		const ran = await cliSignIn(h);
		expect(ran.result, fault.kind).toEqual({
			ok: false,
			code: "SIGN_IN_FAILED",
			notices: [FAILED_LINE],
		});
		expect(revocationForms(before), fault.kind).toHaveLength(1);
		expect(h.fake.faults.pending(), fault.kind).toEqual([]);
	}
	h.fake.faults.add({
		kind: "latency",
		ms: Number.POSITIVE_INFINITY,
		path: SIWC_AUTH_PATHS.revocation,
	});
	const before = h.front.requests.length;
	const held = await start();
	await browse(h, held.authorizationUrl);
	expect(await held.outcome).toEqual({ kind: "refused", code: "SIGN_IN_FAILED" });
	await requestAfter(before, SIWC_AUTH_PATHS.revocation);
	h.signIn.close();
	expect(await Promise.race([h.signIn.settled(), late(1_000)])).toBeUndefined();
	for (let turn = 0; h.front.open() > 0 && turn < 200; turn++) await delay(5);
	expect(h.front.open()).toBe(0);
	await settle();
	expect(revocationForms(before)).toHaveLength(1);
	expect(h.fake.faults.pending()).toEqual([]);
});

const RETURNING_REFUSALS: readonly [string, () => void, SiwcSignInOutcome][] = [
	[
		"a token answer that breaks a rule",
		() => h.fake.enqueueTokenAnswer({ change: "no-access-token" }),
		{ kind: "refused", code: "SIGN_IN_FAILED" },
	],
	[
		"a failed ID-token check",
		() => h.fake.enqueueIdToken({ kind: "expired" }),
		{ kind: "refused", code: "ID_TOKEN_INVALID" },
	],
	[
		"a failed key-set fetch",
		() => h.fake.enqueueRedirect({ path: SIWC_AUTH_PATHS.jwks, status: 302 }),
		{ kind: "refused", code: "ID_TOKEN_INVALID" },
	],
	[
		"the token sink throws",
		() => {
			h.sink.fail = new Error("DYTEST-sink");
		},
		{ kind: "refused", code: "SIGN_IN_FAILED" },
	],
	[
		"a cancel after the token answer",
		() =>
			h.fake.faults.add({
				kind: "latency",
				ms: Number.POSITIVE_INFINITY,
				path: SIWC_AUTH_PATHS.jwks,
			}),
		{ kind: "cancelled" },
	],
];

it.each(RETURNING_REFUSALS)(
	"A refused returning sign-in of the kept client and account sends nothing: %s",
	async (_name, refuse, ending) => {
		const row = await signedIn();
		expect(row).toMatchObject({ signIn: "signed-in", planUsage: "on" });
		const kept = h.sink.kept.length;
		const before = h.front.requests.length;
		refuse();
		const started = await start();
		await browse(h, started.authorizationUrl);
		if (ending.kind === "cancelled") {
			await requestAfter(before, SIWC_AUTH_PATHS.jwks);
			started.cancel();
		}
		expect(await started.outcome).toEqual(ending);
		await h.signIn.settled();
		expect(revocationForms(before)).toEqual([]);
		expect(h.fake.refreshGrant(h.fake.issued().refreshTokens.at(-1) ?? "")?.state).toBe("current");
		expect(rowOf()).toEqual(row);
		expect(h.sink.kept).toHaveLength(kept);
		expect(h.fake.faults.pending()).toEqual([]);
	},
);

it("Another account's unverified ID token on a returning sign-in sends nothing", async () => {
	const row = await signedIn();
	h.fake.useAccount(OTHER);
	h.fake.enqueueIdToken({ kind: "expired" });
	const before = h.front.requests.length;
	const ran = await cliSignIn(h);
	expect(ran.result).toEqual({ ok: false, code: "ID_TOKEN_INVALID", notices: [FAILED_LINE] });
	expect(revocationForms(before)).toEqual([]);
	const token = h.fake.issued().refreshTokens.at(-1) ?? "";
	expect(h.fake.refreshGrant(token)).toMatchObject({ subject: OTHER.subject, state: "current" });
	expect(rowOf()).toEqual(row);
});

it.each(RETURNING_REFUSALS)(
	"A refused first sign-in given the client another instance keeps sends nothing: %s",
	async (_name, refuse, ending) => {
		const row = await signedIn();
		const held = h.fake.issued().refreshTokens.at(-1) ?? "";
		h.oneClientPerHost = true;
		const instance = addInstance();
		const before = h.front.requests.length;
		refuse();
		const started = await start({ instance });
		await browse(h, started.authorizationUrl);
		if (ending.kind === "cancelled") {
			await requestAfter(before, SIWC_AUTH_PATHS.jwks);
			started.cancel();
		}
		expect(await started.outcome).toEqual(ending);
		await h.signIn.settled();
		expect(tokenForms().at(-1)?.get("client_id")).toBe(row.clientId);
		expect(revocationForms(before)).toEqual([]);
		for (const token of [held, h.fake.issued().refreshTokens.at(-1) ?? ""])
			expect(h.fake.refreshGrant(token)?.state).toBe("current");
		expect(rowOf()).toEqual(row);
		expect(rowOf(instance)).toBeUndefined();
		expect(h.fake.faults.pending()).toEqual([]);
	},
);

it("Given that client, another account's refused first sign-in is revoked once", async () => {
	const row = await signedIn();
	const held = h.fake.issued().refreshTokens.at(-1) ?? "";
	h.oneClientPerHost = true;
	const instance = addInstance();
	h.fake.useAccount(OTHER);
	h.sink.fail = new Error("DYTEST-sink");
	const before = h.front.requests.length;
	const ran = await cliSignIn(h, { instance });
	expect(ran.result).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
	expect(tokenForms().at(-1)?.get("client_id")).toBe(row.clientId);
	expectRevokedOnce(before);
	expect(h.fake.refreshGrant(held)?.state).toBe("current");
	expect(rowOf()).toEqual(row);
	expect(rowOf(instance)).toBeUndefined();
});

// The first instance keeps its client as the owner's account and the second its own client as
// `second`; a third, given the first's client, is refused at the sink as `account`.
const TWO_KEPT: readonly [string, SiwcAuthAccount, SiwcAuthAccount, boolean][] = [
	["the account both instances keep, sends nothing", SIWC_AUTH_ACCOUNT, SIWC_AUTH_ACCOUNT, false],
	["the second instance's account, sends nothing", OTHER, OTHER, false],
	["an account neither instance keeps, is revoked once", OTHER, THIRD, true],
];

it.each(TWO_KEPT)(
	"A refused first sign-in given the first of two kept clients, as %s",
	async (_name, second, account, revoked) => {
		const row = await signedIn();
		const first = h.fake.issued().refreshTokens.at(-1) ?? "";
		h.fake.useAccount(second);
		const other = addInstance();
		const otherRow = await signedIn(other);
		const kept = h.fake.issued().refreshTokens.at(-1) ?? "";
		expect(otherRow.clientId).not.toBe(row.clientId);
		h.oneClientPerHost = true;
		const instance = addInstance();
		h.fake.useAccount(account);
		h.sink.fail = new Error("DYTEST-sink");
		const before = h.front.requests.length;
		const ran = await cliSignIn(h, { instance });
		expect(ran.result).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
		expect(tokenForms().at(-1)?.get("client_id")).toBe(row.clientId);
		const unkept = h.fake.issued().refreshTokens.at(-1) ?? "";
		if (revoked) expectRevokedOnce(before);
		else expect(revocationForms(before)).toEqual([]);
		for (const token of revoked ? [first, kept] : [first, kept, unkept])
			expect(h.fake.refreshGrant(token)?.state).toBe("current");
		expect(rowOf()).toEqual(row);
		expect(rowOf(other)).toEqual(otherRow);
		expect(rowOf(instance)).toBeUndefined();
	},
);

const MALFORMED_ROWS: readonly [string, Record<string, string>][] = [
	["the subject outside its form", { subject: "DYTEST subject" }],
	["the client outside its form", { client_id: "DYTEST client" }],
];

it.each(MALFORMED_ROWS)(
	"A malformed signed-in row elsewhere holds back revocations, not the sign-in: %s",
	async (_name, malformed) => {
		const row = await signedIn();
		const instance = addInstance();
		// The other instance's row as the sign-in's store reads it.
		h.store.tamper = (_sql, found) =>
			found.client_id === row.clientId ? { ...found, ...malformed } : found;
		h.fake.enqueueRedirect({ path: SIWC_AUTH_PATHS.jwks, status: 302 });
		const before = h.front.requests.length;
		const refused = await cliSignIn(h, { instance });
		expect(refused.result).toEqual({ ok: false, code: "ID_TOKEN_INVALID", notices: [FAILED_LINE] });
		expect(tokenForms().at(-1)?.get("client_id")).not.toBe(row.clientId);
		expect(revocationForms(before)).toEqual([]);
		expect(h.fake.refreshGrant(h.fake.issued().refreshTokens.at(-1) ?? "")?.state).toBe("current");
		const kept = await cliSignIn(h, { instance });
		h.store.tamper = undefined;
		expect(kept.result).toMatchObject({ ok: true });
		expect(rowOf(instance)).toMatchObject({ signIn: "signed-in" });
		expect(rowOf()).toEqual(row);
	},
);

const UNKEPT_ROWS: readonly [SiwcRegistration["signIn"], () => Promise<SiwcRegistration>][] = [
	[
		"declined",
		() => {
			h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_IDENTITY_ONLY });
			return signedIn();
		},
	],
	[
		"signed-out",
		async () => {
			await signedIn();
			return h.f.store.write((tx) => recordSiwcState(tx, h.instance, { signIn: "signed-out" }));
		},
	],
	[
		"reauth-required",
		async () => {
			await signedIn();
			return h.f.store.write((tx) =>
				recordSiwcState(tx, h.instance, { signIn: "reauth-required" }),
			);
		},
	],
];

it("A code exchange waits for the revocations already started", async () => {
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_IDENTITY_ONLY });
	const row = await signedIn();
	expect(row.signIn).toBe("declined");
	// The refused sign-in's revocation reaches the fake only after 500 ms.
	h.fake.faults.add({ kind: "latency", ms: 500, path: SIWC_AUTH_PATHS.revocation });
	h.fake.enqueueRedirect({ path: SIWC_AUTH_PATHS.jwks, status: 302 });
	const refused = await start();
	await browse(h, refused.authorizationUrl);
	expect(await refused.outcome).toEqual({ kind: "refused", code: "ID_TOKEN_INVALID" });
	const unkept = h.fake.issued().refreshTokens.at(-1) ?? "";
	const revoked = h.fake.revocations().length;
	const before = h.front.requests.length;
	const retry = await start();
	await browse(h, retry.authorizationUrl);
	await requestAfter(before, SIWC_AUTH_PATHS.token);
	expect(h.fake.revocations().slice(revoked)).toMatchObject([{ status: 200, revoked: true }]);
	expect(await retry.outcome).toEqual({ kind: "signed-in", planUsage: "on" });
	expect(h.fake.refreshGrant(unkept)?.state).toBe("revoked");
	expect(h.fake.refreshGrant(h.fake.issued().refreshTokens.at(-1) ?? "")?.state).toBe("current");
	expect(rowOf()).toMatchObject({
		signIn: "signed-in",
		clientId: row.clientId,
		subject: row.subject,
	});
	// A cancel while the exchange waits ends it at once, and its code never goes out.
	const instance = addInstance();
	h.fake.faults.add({
		kind: "latency",
		ms: Number.POSITIVE_INFINITY,
		path: SIWC_AUTH_PATHS.revocation,
	});
	h.fake.enqueueRedirect({ path: SIWC_AUTH_PATHS.jwks, status: 302 });
	const held = h.front.requests.length;
	const first = await start({ instance });
	await browse(h, first.authorizationUrl);
	expect(await first.outcome).toEqual({ kind: "refused", code: "ID_TOKEN_INVALID" });
	await requestAfter(held, SIWC_AUTH_PATHS.revocation);
	const forms = tokenForms().length;
	const op = ulid();
	const waiting = await start({ instance, op });
	await browse(h, waiting.authorizationUrl);
	for (let turn = 0; h.signIn.flow(op)?.state !== "exchanging" && turn < 100; turn++)
		await settle();
	expect(h.signIn.flow(op)).toEqual({ state: "exchanging" });
	waiting.cancel();
	expect(await Promise.race([waiting.outcome, late(1_000)])).toEqual({ kind: "cancelled" });
	expect(tokenForms()).toHaveLength(forms);
	expect(h.fake.faults.pending()).toEqual([]);
});

it.each(UNKEPT_ROWS)(
	"A refused returning sign-in from a %s row revokes its grant once",
	async (state, saved) => {
		const row = await saved();
		expect(row.signIn).toBe(state);
		expect([row.clientId, row.credential]).not.toContain(null);
		h.fake.enqueueIdToken({ kind: "expired" });
		const before = h.front.requests.length;
		const ran = await cliSignIn(h);
		expect(ran.result).toEqual({ ok: false, code: "ID_TOKEN_INVALID", notices: [FAILED_LINE] });
		expect(tokenForms().at(-1)?.get("client_id")).toBe(row.clientId);
		expectRevokedOnce(before);
		expect(rowOf()).toEqual(row);
	},
);

it("Cancellation", async () => {
	const waiting = await start();
	waiting.cancel();
	expect(await waiting.outcome).toEqual({ kind: "cancelled" });
	const op = ulid();
	const exchanging = await start({ op });
	h.front.answerNext({ hold: true });
	await browse(h, exchanging.authorizationUrl);
	await requestTo(SIWC_AUTH_PATHS.token);
	expect(h.signIn.flow(op)).toEqual({ state: "exchanging" });
	exchanging.cancel();
	expect(await exchanging.outcome).toEqual({ kind: "cancelled" });
	expect(rowOf()).toBeUndefined();
	// No answer came, so there is nothing to revoke.
	await h.signIn.settled();
	expect(revocationForms()).toEqual([]);
	const controller = new AbortController();
	const ran = await run(
		h,
		{ kind: "cli", pin: PIN },
		{ signal: controller.signal, browse: async () => controller.abort() },
	);
	expect(ran.result).toEqual({
		ok: false,
		code: "SIGN_IN_CANCELLED",
		notices: ["The sign-in was cancelled. Nothing changed."],
	});
	expect(actions().filter((action) => action === SIWC_CONNECT_ENDED)).toHaveLength(3);
	const early = new AbortController();
	early.abort();
	const sent = h.front.requests.length;
	const waits = h.clock.waits.length;
	const refused = { id: ulid(), kind: KIND, ids: [h.instance] };
	const handled = await h.front.net(() => h.handler()(refused, { signal: early.signal }));
	expect(handled.notices).toEqual([]);
	expect(await handled.done).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
	expect(h.signIn.flow(refused.id)).toEqual({ state: "closed" });
	const error = await refusal(start({ signal: early.signal }));
	expect([error.code, error.facts]).toEqual(["SIGN_IN_FAILED", { detail: "aborted" }]);
	expect(h.front.requests).toHaveLength(sent);
	expect(h.clock.waits).toHaveLength(waits);
	expect(h.gate.holder(h.instance)).toBeUndefined();
	expect(actions().filter((action) => action === SIWC_CONNECT_ENDED)).toHaveLength(5);
	expect(actions().at(-1)).toBe(SIWC_CONNECT_ENDED);
	// After the token answer, while the key set is fetched: a cancel revokes that grant, but
	// close() ends the sign-in and sends nothing more.
	const held = {
		kind: "latency",
		ms: Number.POSITIVE_INFINITY,
		path: SIWC_AUTH_PATHS.jwks,
	} as const;
	h.fake.faults.add(held);
	const answered = h.front.requests.length;
	const verifying = await start();
	await browse(h, verifying.authorizationUrl);
	await requestAfter(answered, SIWC_AUTH_PATHS.jwks);
	verifying.cancel();
	expect(await verifying.outcome).toEqual({ kind: "cancelled" });
	await h.signIn.settled();
	expectRevokedOnce(answered);
	h.fake.faults.add(held);
	const closing = h.front.requests.length;
	const closed = await start();
	await browse(h, closed.authorizationUrl);
	await requestAfter(closing, SIWC_AUTH_PATHS.jwks);
	h.signIn.close();
	expect(await closed.outcome).toEqual({ kind: "cancelled" });
	expect(await Promise.race([h.signIn.settled(), late(1_000)])).toBeUndefined();
	expect(revocationForms(closing)).toEqual([]);
	expect(h.fake.refreshGrant(h.fake.issued().refreshTokens.at(-1) ?? "")?.state).toBe("current");
	expect(h.fake.faults.pending()).toEqual([]);
	expect(rowOf()).toBeUndefined();
});

it("The window ends at 300,000 ms", async () => {
	expect(SIWC_SIGN_IN_TIMEOUT_MS).toBe(300_000);
	expect(SIWC_SIGN_IN_TIMEOUT_MS).toBeLessThanOrEqual(SIWC_WINDOW_MS);
	const ran = await run(
		h,
		{ kind: "cli", pin: PIN },
		{
			browse: async () => {
				h.clock.advance(299_999);
				h.clock.fire();
				await settle();
				expect(h.signIn.flow(h.opIds[0] ?? "")?.state).toBe("open");
				h.clock.advance(1);
				h.clock.fire();
			},
		},
	);
	expect(ran.result).toEqual({
		ok: false,
		code: "TIMEOUT",
		notices: ["The sign-in closed after 5 minutes. Nothing changed."],
	});
	expect(h.clock.pending()).toBe(0);
});

it("A discovery failure closes the listener", async () => {
	await h.close();
	const port = await freePort();
	h = await harness({ callbackPort: port });
	h.front.answerNext({ status: 503, body: "" });
	const op = ulid();
	const error = await refusal(start({ op }));
	expect([error.code, error.facts.detail]).toEqual(["SIGN_IN_FAILED", "unavailable"]);
	expect(await rebinds(port)).toBe(true);
	expect(h.signIn.flow(op)).toEqual({ state: "closed" });
	expect(h.gate.holder(h.instance)).toBeUndefined();
	expect(actions()).toEqual([SIWC_CONNECT_ENDED]);
});

it("Nothing at construction; close() ends the flow", async () => {
	let touched = 0;
	const counting = {
		read: <T>(work: (db: never) => T): T => {
			touched++;
			return work({} as never);
		},
		write: <T>(work: (tx: never) => T): T => {
			touched++;
			return work({} as never);
		},
	};
	const built = createSiwcSignIn({
		clock: h.clock,
		store: counting,
		audit: { append: () => touched++ },
		auth: siwcBase(h.clock),
		sink: h.sink,
		hints: h.hints,
		instances: h.instances,
		gate: h.gate,
	});
	await built.settled();
	expect([touched, h.front.requests.length, h.instances.calls.length]).toEqual([0, 0, 0]);
	const started = await start();
	h.signIn.close();
	expect(await started.outcome).toEqual({ kind: "cancelled" });
	expect(h.gate.holder(h.instance)).toBeUndefined();
	h.signIn.close();
	await h.signIn.settled();
	const error = await refusal(start());
	expect([error.code, error.facts]).toEqual(["SIGN_IN_FAILED", { detail: "closed" }]);
});

it("Flow views", async () => {
	expect(h.signIn.flow("not-a-ulid")).toBeUndefined();
	expect(h.signIn.flow(ulid())).toBeUndefined();
	const op = ulid();
	const started = await start({ op });
	const open = h.signIn.flow(op);
	expect(open).toMatchObject({
		state: "open",
		authorizationUrl: started.authorizationUrl,
		expiresAt: started.expiresAt,
		actor: { kind: "cli", id: null },
		enablePlan: false,
	});
	expect(open?.state === "open" && open.remainingMs()).toBe(300_000);
	h.front.answerNext({ hold: true });
	await browse(h, started.authorizationUrl);
	await requestTo(SIWC_AUTH_PATHS.token);
	expect(h.signIn.flow(op)).toEqual({ state: "exchanging" });
	started.cancel();
	await started.outcome;
	expect(h.signIn.flow(op)).toEqual({ state: "closed" });
	const ops = [op];
	for (let index = 0; index < 8; index++) {
		const next = ulid();
		ops.push(next);
		const flow = await start({ op: next });
		flow.cancel();
		await flow.outcome;
	}
	expect(h.signIn.flow(op)).toBeUndefined();
	expect(ops.slice(1).map((id) => h.signIn.flow(id)?.state)).toEqual(Array(8).fill("closed"));
	h.clock.advance(600_000);
	expect(h.signIn.flow(ops[8] ?? "")).toBeUndefined();
	await h.close();
	const holder = createServer();
	await new Promise<void>((resolve) => holder.listen({ host: "127.0.0.1", port: 0 }, resolve));
	const address = holder.address();
	const port = address !== null && typeof address === "object" ? address.port : 0;
	h = await harness({ callbackPort: port });
	const refused = ulid();
	const error = await refusal(start({ op: refused }));
	expect(error.code).toBe("PORT_IN_USE");
	expect(h.front.requests).toEqual([]);
	expect(h.front.resolved).toEqual([]);
	expect(h.front.dialed).toEqual([]);
	expect(actions()).toEqual([SIWC_CONNECT_ENDED]);
	expect(h.signIn.flow(refused)).toEqual({ state: "port-in-use" });
	expect(siwcSignInLines(error, CLI)).toEqual([
		"Another program is using port 1455 on this computer, so the sign-in can't start. Close it and try again.",
	]);
	await new Promise<void>((resolve) => holder.close(() => resolve()));
});

it("SIGN_IN_STALE", async () => {
	for (const expectation of [
		{ enablePlan: true, account: null },
		{ enablePlan: false, account: "dytest-owner@auth.draftyak.example" },
	]) {
		const error = await refusal(start({ expect: expectation }));
		expect(error.code).toBe("SIGN_IN_STALE");
	}
	expectNothingOpened();
	const fine = await start({ expect: { enablePlan: false, account: null } });
	fine.cancel();
	await fine.outcome;
});

it("ID-token faults through the fake", async () => {
	for (const fault of [
		{ kind: "bad-signature" },
		{ kind: "missing-signature" },
		{ kind: "missing-signature", alg: "none" },
		{ kind: "issuer" },
		{ kind: "audience" },
		{ kind: "expired" },
		{ kind: "nonce" },
		{ kind: "several-audiences", azp: "other" },
		{ kind: "several-audiences", azp: "absent" },
		{ kind: "future-iat" },
	] as const) {
		h.fake.enqueueIdToken(fault);
		const before = h.front.requests.length;
		const ran = await cliSignIn(h);
		expect(ran.result, fault.kind).toEqual({
			ok: false,
			code: "ID_TOKEN_INVALID",
			notices: [FAILED_LINE],
		});
		expect(rowOf()).toBeUndefined();
		expectRevokedOnce(before);
	}
	expect(h.sink.kept).toEqual([]);
});

it("The key-set fetch", async () => {
	h.fake.enqueueRedirect({ path: SIWC_AUTH_PATHS.jwks, status: 302 });
	const ran = await cliSignIn(h);
	expect(ran.result).toMatchObject({ ok: false, code: "ID_TOKEN_INVALID" });
	expect(rowOf()).toBeUndefined();
	expectRevokedOnce(0);
	const context = siwcBase(h.clock);
	const fetched = await h.front.net(() => fetchSiwcJwks(SIWC_AUTH_ENDPOINTS.jwks, context));
	const valid = JSON.stringify({ keys: fetched });
	const many = (count: number): string =>
		JSON.stringify({
			keys: Array.from({ length: count }, (_, at) => ({ ...fetched[0], kid: `k${at}` })),
		});
	expect(Buffer.byteLength(many(65))).toBeLessThan(SIWC_ANSWER_MAX_BYTES);
	const json = { "content-type": "application/json" };
	const answers: SiwcAuthFrontAnswer[] = [
		{ status: 302, headers: { location: SIWC_AUTH_ENDPOINTS.jwks }, body: "" },
		{ status: 503, body: "" },
		{ status: 503, headers: json, body: valid },
		{ status: 404, headers: json, body: valid },
		{ status: 203, headers: json, body: valid },
		{ status: 200, headers: { "content-type": "application/json" }, body: "{}" },
		{ status: 200, headers: { "content-type": "application/json" }, body: '{"keys":[]}' },
		{ status: 200, headers: { "content-type": "application/json" }, body: '{"keys":{}}' },
		{ status: 200, headers: json, body: many(65) },
	];
	for (const answer of answers) {
		h.front.answerNext(answer);
		const error = await refusal(
			h.front.net(() => fetchSiwcJwks(SIWC_AUTH_ENDPOINTS.jwks, context)),
		);
		expect([error.code, error.facts]).toEqual(["ID_TOKEN_INVALID", { detail: "jwks unavailable" }]);
	}
	h.front.answerNext({ status: 200, headers: json, body: many(64) });
	const most = await h.front.net(() => fetchSiwcJwks(SIWC_AUTH_ENDPOINTS.jwks, context));
	expect(most).toHaveLength(64);
	const keys = await h.front.net(() => fetchSiwcJwks(SIWC_AUTH_ENDPOINTS.jwks, context));
	expect(keys.length).toBeGreaterThan(0);
});

it("A first registration sends no prompt", async () => {
	const ran = await cliSignIn(h);
	const query = queryOf(ran.url);
	expect(query.has("prompt")).toBe(false);
	expect(query.get("client_id")).toBe("dynamic_agent_client");
	expect(query.get("agent_name_hint")).toBe("DraftYak");
	const device = await deviceSignIn(addInstance());
	expect(device.ran.result).toMatchObject({ ok: true });
	expect(queryOf(device.url).has("prompt")).toBe(false);
	expect(queryOf(device.url).get("client_id")).toBe("dynamic_agent_client");
});

it("An ordinary reauthorization sends no prompt", async () => {
	const row = await signedIn();
	expect(row.planUsage).toBe("on");
	const ran = await cliSignIn(h);
	expect(queryOf(ran.url).has("prompt")).toBe(false);
	expect(queryOf(ran.url).get("client_id")).toBe(row.clientId);
	const device = await deviceSignIn();
	expect(device.ran.result).toMatchObject({ ok: true });
	expect(queryOf(device.url).has("prompt")).toBe(false);
	expect(queryOf(device.url).get("client_id")).toBe(row.clientId);
});

it("The plan-enable path", async () => {
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
	const row = await signedIn();
	expect(row.planUsage).toBe("off");
	const plan = await cliSignIn(h);
	expect(plan.notices[0]).toBe(
		"Open this address in a browser on this computer to turn on ChatGPT plan usage:",
	);
	expect(plan.url?.endsWith("&prompt=consent")).toBe(true);
	expect(rowOf()?.planUsage).toBe("on");
	expect(actions().at(-1)).toBe(SIWC_CONNECTED);
	const instance = addInstance();
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
	const off = await signedIn(instance);
	h.fake.enqueueConsent({ kind: "decline" });
	const declined = await cliSignIn(h, { instance });
	expect(declined.result).toMatchObject({ ok: false, code: "SIGN_IN_CANCELLED" });
	expect(rowOf(instance)).toEqual(off);
	const kept = h.sink.kept.length;
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
	const withheld = await cliSignIn(h, { instance });
	expect(withheld.url?.endsWith("&prompt=consent")).toBe(true);
	expect(withheld.result).toEqual({
		ok: true,
		ownerAction: false,
		notices: ["Signed in with ChatGPT. ChatGPT plan usage is off."],
	});
	expect(rowOf(instance)).toMatchObject({
		signIn: "signed-in",
		planUsage: "off",
		clientId: off.clientId,
		subject: off.subject,
	});
	expect(actions().at(-1)).toBe(SIWC_CONNECTED_PLAN_OFF);
	expect(h.sink.kept).toHaveLength(kept + 1);
	expect(h.signIn.facts(instance)?.enablePlan).toBe(true);
	const approved = addInstance();
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
	const saved = await signedIn(approved);
	expect(h.signIn.facts(approved)?.enablePlan).toBe(true);
	const device = await deviceSignIn(approved);
	expect(device.ran.result).toMatchObject({ ok: true });
	expect(device.url?.endsWith("&prompt=consent")).toBe(true);
	expect(queryOf(device.url).get("client_id")).toBe(saved.clientId);
	expect(queryOf(device.url).get("ext_agent_host_id")).toBe(saved.hostId);
	expect(rowOf(approved)).toMatchObject({ signIn: "signed-in", planUsage: "on" });
});

it("After a decline", async () => {
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_IDENTITY_ONLY });
	const row = await signedIn();
	expect(row.signIn).toBe("declined");
	const ran = await cliSignIn(h);
	const query = queryOf(ran.url);
	expect(query.get("client_id")).toBe(row.clientId);
	expect(ran.url?.endsWith("&prompt=consent")).toBe(true);
	expect(rowOf()).toMatchObject({ signIn: "signed-in", planUsage: "on", clientId: row.clientId });
});

it("No prompt after a disconnect, a restore or a refused refresh", async () => {
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
	await signedIn();
	const changes = [
		{ signIn: "signed-out", credential: null },
		{ signIn: "signed-out", credential: null, notice: "restored" },
		{ signIn: "reauth-required" },
	] as const;
	for (const change of changes) {
		h.f.store.write((tx) => recordSiwcState(tx, h.instance, change));
		expect(h.signIn.facts(h.instance)?.enablePlan).toBe(false);
		const ran = await cliSignIn(h);
		expect(queryOf(ran.url).has("prompt")).toBe(false);
		expect(ran.result.ok).toBe(true);
		expect(rowOf()?.notice).toBeNull();
		h.f.store.write((tx) => recordSiwcState(tx, h.instance, { planUsage: "off" }));
	}
});

it("No prompt after a drop", async () => {
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
	const row = await signedIn();
	h.f.store.write((tx) => dropRefusedSiwcClient(tx, h.instance, row.clientId ?? ""));
	expect(h.signIn.facts(h.instance)?.enablePlan).toBe(false);
	const ran = await cliSignIn(h);
	expect(queryOf(ran.url).has("prompt")).toBe(false);
	expect(queryOf(ran.url).get("client_id")).toBe("dynamic_agent_client");
});

it("Never force_reconsent", async () => {
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
	const urls = [(await cliSignIn(h)).url, (await cliSignIn(h)).url, (await cliSignIn(h)).url];
	for (const url of urls) expect(url).not.toContain("force_reconsent");
	for (const record of h.fake.authorizations()) expect(record.query).not.toContain("reconsent");
});

it("A full grant", async () => {
	const ran = await cliSignIn(h);
	expect(ran.result).toMatchObject({ ok: true, ownerAction: false });
	expect(rowOf()).toMatchObject({ signIn: "signed-in", planUsage: "on" });
	expect(actions()).toEqual([SIWC_CONNECTED]);
	expect(h.sink.kept).toHaveLength(1);
	expect(h.sink.transactions[0]).toBe(h.audits[0]?.tx);
	expect(revocationForms()).toEqual([]);
});

it("Without the plan scope", async () => {
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
	const before = rowCounts();
	const ran = await cliSignIn(h);
	expect(ran.result).toEqual({
		ok: true,
		ownerAction: false,
		notices: ["Signed in with ChatGPT. ChatGPT plan usage is off."],
	});
	expect(rowOf()).toMatchObject({ signIn: "signed-in", planUsage: "off" });
	expect(actions()).toEqual([SIWC_CONNECTED_PLAN_OFF]);
	expect(new Set(h.front.resolved)).toEqual(new Set([SIWC_AUTH_HOST]));
	// No other AI instance was looked up, kept for or written.
	expect(h.instances.calls).toEqual([h.instance]);
	expect(h.sink.kept.map((kept) => kept.instance)).toEqual([h.instance]);
	const after = rowCounts();
	const changed = Object.keys(after).filter((table) => after[table] !== before[table]);
	expect(changed.length).toBeGreaterThan(0);
	expect(changed.filter((table) => !/^(?:siwc|audit)_/.test(table))).toEqual([]);
});

it("An identity-only grant is declined", async () => {
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_IDENTITY_ONLY });
	const ran = await cliSignIn(h);
	expect(ran.result).toEqual({ ok: true, ownerAction: false, notices: [DECLINED_LINE] });
	expect(rowOf()).toMatchObject({ signIn: "declined", planUsage: "off" });
	expect(actions()).toEqual([SIWC_CONNECT_DECLINED]);
	expect(revocationForms()).toEqual([]);
});

it("A decline replaces a working sign-in, and its line says so", async () => {
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_NO_PLAN });
	const row = await signedIn();
	expect(row).toMatchObject({ signIn: "signed-in", planUsage: "off" });
	h.fake.enqueueConsent({ kind: "withhold", scopes: SIWC_AUTH_IDENTITY_ONLY });
	const ran = await cliSignIn(h);
	expect(ran.url?.endsWith("&prompt=consent")).toBe(true);
	expect(ran.result).toEqual({ ok: true, ownerAction: false, notices: [DECLINED_LINE] });
	expect(rowOf()).toMatchObject({ signIn: "declined", planUsage: "off", clientId: row.clientId });
	expect(h.sink.kept.at(-1)).toMatchObject({ credential: row.credential, tokens: null });
	expect(actions().at(-1)).toBe(SIWC_CONNECT_DECLINED);
	expect(revocationForms()).toEqual([]);
});

it("The stored account is the next login_hint", async () => {
	const row = await signedIn();
	expect(row.account).toBe(SIWC_AUTH_ACCOUNT.email);
	const next = await cliSignIn(h);
	expect(queryOf(next.url).get("login_hint")).toBe(row.account);
	const instance = addInstance();
	h.fake.useAccount({ subject: "DYTEST-user-000003" });
	const odd = await signedIn(instance);
	expect(odd.account).toBeNull();
	const again = await cliSignIn(h, { instance });
	expect(queryOf(again.url).has("login_hint")).toBe(false);
});

it("Hygiene", async () => {
	const ran = await cliSignIn(h);
	const row = rowOf();
	const planted = h.fake.issued().idTokens.at(-1) ?? "";
	h.hints.saved.set(h.instance, { clientId: row?.clientId ?? "", idTokenHint: planted });
	let views: unknown[] = [];
	const device = await run(
		h,
		{ kind: "device", device: h.approverId },
		{
			browse: async () => {
				const op = h.opIds.at(-1) ?? "";
				const view = h.signIn.flow(op);
				views = [{ ...view, authorizationUrl: undefined }];
				await browse(h, openUrl(h) ?? "");
			},
		},
	);
	h.fake.enqueueIdToken({ kind: "nonce" });
	const failed = await cliSignIn(h);
	const error = await refusal(start({ expect: { enablePlan: true, account: "x@y.example" } }));
	const handler = h.handler();
	const signal = new AbortController().signal;
	const notices: string[] = [];
	const done: AdminOpResult[] = [];
	const subject = { ...h.signIn.facts(h.instance) };
	for (const approval of [undefined, { device: h.approverId, approvedAt: 1, subject }]) {
		const op = { id: ulid(), kind: KIND, ids: [h.instance], ...(approval && { approval }) };
		const started = await h.front.net(() => handler(op, { signal }));
		const view = h.signIn.flow(op.id);
		const url = view?.state === "open" ? view.authorizationUrl : "";
		notices.push(...started.notices.filter((line) => line !== url));
		await browse(h, url);
		done.push(await started.done);
	}
	const signedInLine = "Signed in with ChatGPT. ChatGPT plan usage is on.";
	expect(done).toEqual([
		{ ok: true, ownerAction: false, notices: [signedInLine] },
		{ ok: true, ownerAction: false, notices: [signedInLine] },
	]);
	const outcomes: SiwcSignInOutcome[] = [];
	const signed = await start();
	await browse(h, signed.authorizationUrl);
	outcomes.push(await signed.outcome);
	h.fake.enqueueIdToken({ kind: "nonce" });
	const refusedFlow = await start();
	await browse(h, refusedFlow.authorizationUrl);
	outcomes.push(await refusedFlow.outcome);
	const cancelledFlow = await start();
	cancelledFlow.cancel();
	outcomes.push(await cancelledFlow.outcome);
	expect(outcomes).toEqual([
		{ kind: "signed-in", planUsage: "on" },
		{ kind: "refused", code: "ID_TOKEN_INVALID" },
		{ kind: "cancelled" },
	]);
	// A refused grant's revocation, then one that fails: nothing is written, logged or audited.
	const second = addInstance();
	const quiet = written.length;
	const audited = actions().length;
	const before = h.front.requests.length;
	h.sink.fail = new Error("DYTEST-sink");
	const revoked = await cliSignIn(h, { instance: second });
	h.fake.faults.add({ kind: "drop", path: SIWC_AUTH_PATHS.revocation });
	const unrevoked = await cliSignIn(h, { instance: second });
	h.sink.fail = undefined;
	expect(written).toHaveLength(quiet);
	expect(actions().slice(audited)).toEqual([SIWC_CONNECT_ENDED, SIWC_CONNECT_ENDED]);
	expect(revocationForms(before)).toHaveLength(2);
	expect(revocationForms(before).map((form) => form.get("client_id"))).not.toContain(row?.clientId);
	expect(h.fake.faults.pending()).toEqual([]);
	const lines = [ran, device, failed, revoked, unrevoked].flatMap((entry) =>
		entry.notices.filter((line) => line !== entry.url),
	);
	canaries(
		{
			audits: h.audits.map((entry) => entry.event),
			results: [ran.result, device.result, failed.result, revoked.result, unrevoked.result],
			error: [error.message, error.facts, String(error)],
			lines,
			handler: { notices, done },
			outcomes,
			views,
			columns: columns(),
			facts: h.signIn.facts(h.instance),
			output: [...written],
		},
		[planted],
	);
});

it("Error facts keep only listed values", () => {
	const url = `${SIWC_AUTH_ENDPOINTS.authorization}?client_id=app_DYTEST`;
	const token = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl";
	const long = "r".repeat(81);
	const planted = [url, token, "127.0.0.1:1455", "nonce ", "bad code", "req/1", long];
	const refused = [
		new SiwcSignInError("SIGN_IN_FAILED", { detail: url }),
		new SiwcSignInError("ID_TOKEN_INVALID", { detail: token }),
		new SiwcSignInError("SIGN_IN_FAILED", { detail: "127.0.0.1:1455" }),
		new SiwcSignInError("ID_TOKEN_INVALID", { detail: "nonce " }),
		new SiwcSignInError("SIGN_IN_FAILED", { apiCode: "bad code", requestId: "req/1" }),
		new SiwcSignInError("SIGN_IN_FAILED", { apiCode: long, requestId: long }),
	];
	for (const error of refused) {
		expect(error.facts).toEqual({});
		expect(error.message).toBe(`sign-in: ${error.code}`);
		canaries([error.message, error.facts, String(error)], planted);
		for (const value of planted) expect(String(error)).not.toContain(value);
	}
	const kept = new SiwcSignInError("SIGN_IN_FAILED", {
		status: 400,
		apiCode: "invalid_grant",
		requestId: "r".repeat(80),
		detail: "token refused",
	});
	expect(kept.facts).toEqual({
		status: 400,
		apiCode: "invalid_grant",
		requestId: "r".repeat(80),
		detail: "token refused",
	});
	expect(new SiwcSignInError("PORT_IN_USE", { detail: "127.0.0.1:1455" }).facts).toEqual({
		detail: "127.0.0.1:1455",
	});
	expect(
		siwcAnswerFacts(new SiwcAuthError("SIGN_IN_FAILED", { status: 400, detail: "upstream text" })),
	).toEqual({ status: 400 });
	expect(
		siwcAnswerFacts(new SiwcAuthError("SIGN_IN_FAILED", { detail: `descriptor: ${url}` })),
	).toEqual({ detail: "descriptor differs" });
});

it("Audit", async () => {
	const row = await signedIn();
	h.fake.removeClient(row.clientId ?? "");
	await cliSignIn(h);
	h.fake.enqueueConsent({ kind: "decline" });
	await cliSignIn(h);
	const known = new Set([
		SIWC_CONNECTED,
		SIWC_CONNECTED_PLAN_OFF,
		SIWC_CONNECT_DECLINED,
		SIWC_CONNECT_ENDED,
		SIWC_CLIENT_DROPPED,
	]);
	expect(h.audits.length).toBeGreaterThanOrEqual(4);
	for (const { event } of h.audits) {
		expect(event.action).toMatch(ACTION);
		expect(event.action.length).toBeLessThanOrEqual(64);
		expect(known.has(event.action)).toBe(true);
		expect(
			Object.keys(event.refs).every((key) => ["provider", "op", "credential"].includes(key)),
		).toBe(true);
		expect(event.refs.provider).toBe(h.instance);
		expect(event.actor).toEqual({ kind: "cli", id: null });
	}
	const ended = h.audits.filter(({ event }) => event.action === SIWC_CONNECT_ENDED);
	for (const { event } of ended) expect(Object.keys(event.refs).sort()).toEqual(["op", "provider"]);
	h.f.store.read((db) => h.f.audit.verify(db));
});

it("Structure", () => {
	// No way to the hub's output: no process, console or global object under any name, and no eval,
	// Function constructor or Unicode escape that could reach one.
	const output = /\b(?:process|console|globalThis|global|eval|Function)\b|\.constructor\b|\\u/g;
	// No way out but the listed modules: node:crypto in every file, node:http and node:net in the
	// listener alone, the protocol modules in use, the hub's types and the package's own files.
	const shared = [
		/^node:crypto$/,
		/^@draftyak\/protocol\/(?:jcs|scalars)$/,
		/^\.\/[a-z-]+\.ts$/,
		/^\.\.\/\.\.\/\.\.\/packages\/protocol-siwc\/src\/siwc-l2\.ts$/,
	];
	const allowed: Readonly<Record<string, readonly RegExp[]>> = {
		listener: [/^node:(?:http|net)$/],
	};
	const specifiers = /\b(?:from|import)\s*["'`]([^"'`]+)["'`]/g;
	const calls =
		/\b(?:import|require)\s*\(|\b(?:fetch|WebSocket|EventSource|Worker|createRequire)\b/g;
	const hubTypes = /\bimport\s+type\s*\{[^}]*\}\s*from\s*"\.\.\/\.\.\/hub\/src\/index\.ts"/g;
	const found: string[] = [];
	for (const name of [
		"instance-gate",
		"listener",
		"sign-in-error",
		"id-token",
		"authorize-url",
		"signin",
	]) {
		const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8");
		const allow = [...shared, ...(allowed[name] ?? [])];
		for (const [match] of source.matchAll(output)) found.push(`${name}: ${match}`);
		for (const [match] of source.matchAll(calls)) found.push(`${name}: ${match}`);
		let hub = 0;
		for (const [, specifier = ""] of source.matchAll(specifiers)) {
			if (specifier === "../../hub/src/index.ts") hub++;
			else if (!allow.some((pattern) => pattern.test(specifier)))
				found.push(`${name}: ${specifier}`);
		}
		if (hub !== [...source.matchAll(hubTypes)].length) found.push(`${name}: hub values`);
	}
	expect(found).toEqual([]);
});

it("Lines", () => {
	expect(SIWC_NOT_SIWC_LINE).toBe(gateModule.SIWC_NOT_SIWC_LINE);
	expect(SIWC_BUSY_LINE).toBe(gateModule.SIWC_BUSY_LINE);
	const device: SiwcActor = { kind: "device", id: ulid() };
	const started = {
		op: ulid(),
		instance: ulid(),
		enablePlan: false,
		authorizationUrl: `${SIWC_AUTH_ENDPOINTS.authorization}?client_id=dynamic_agent_client`,
		expiresAt: 1,
		remainingMs: () => 1,
		outcome: Promise.resolve({ kind: "cancelled" } as const),
		cancel: () => {},
	} satisfies SiwcSignInStarted;
	const cli = siwcSignInLines(started, CLI);
	expect(cli.filter((line) => line === started.authorizationUrl)).toHaveLength(1);
	expect(siwcSignInLines({ ...started, enablePlan: true }, CLI)[0]).toContain("plan usage");
	expect(siwcSignInLines(started, device)).toEqual(["The sign-in is open in the DraftYak app."]);
	const endpoint = `${SIWC_AUTH_ENDPOINTS.authorization}?`;
	const longest = `${endpoint}${"a".repeat(8_192 - endpoint.length)}`;
	expect(longest).toHaveLength(8_192);
	expect(siwcSignInLines({ ...started, authorizationUrl: longest }, CLI)[1]).toBe(longest);
	for (const authorizationUrl of ["", `${longest}a`, `${endpoint}a=${String.fromCharCode(7)}`])
		expect(siwcSignInLines({ ...started, authorizationUrl }, CLI)).toEqual([FAILED_LINE]);
	const outcomes: SiwcSignInOutcome[] = [
		{ kind: "signed-in", planUsage: "on" },
		{ kind: "signed-in", planUsage: "off" },
		{ kind: "declined" },
		{ kind: "cancelled" },
		{ kind: "timeout" },
		...(
			[
				"INSTANCE_UNKNOWN",
				"ACTOR_MISMATCH",
				"SIGN_IN_BUSY",
				"SIGN_IN_STALE",
				"PORT_IN_USE",
				"SIGN_IN_FAILED",
				"ID_TOKEN_INVALID",
				"INVALID_CLIENT",
			] as const
		).map((code) => ({ kind: "refused" as const, code })),
	];
	const seen = new Set<string>();
	for (const outcome of outcomes) {
		const lines = siwcSignInLines(outcome, device);
		expect(lines).toHaveLength(1);
		for (const line of lines) expect(line).toMatch(LINE);
		seen.add(lines.join());
	}
	expect(seen.size).toBe(outcomes.length - 1);
	for (const lines of [cli, siwcSignInLines(new SiwcSignInError("SIGN_IN_BUSY"), CLI)]) {
		expect(lines.length).toBeLessThanOrEqual(8);
		for (const line of lines) expect(line).toMatch(LINE);
	}
	expect(siwcSignInLines(new SiwcSignInError("SIGN_IN_BUSY"), CLI)).toEqual([SIWC_BUSY_LINE]);
	expect(siwcSignInLines(new SiwcSignInError("INSTANCE_UNKNOWN"), CLI)).toEqual([
		SIWC_NOT_SIWC_LINE,
	]);
	expect(siwcSignInLines(new SiwcSignInError("ID_TOKEN_INVALID"), CLI)).toEqual([FAILED_LINE]);
});

it("The handler", async () => {
	expect(h.registered).toHaveLength(1);
	expect(h.registered[0]?.kind).toBe(KIND);
	expect(h.registered[0]?.self).toBe(h.registry);
	const handler = h.handler();
	const signal = new AbortController().signal;
	for (const op of [null, undefined, {}, { kind: KIND }] as unknown as SiwcAdminOp[]) {
		const started = await h.front.net(() => handler(op, { signal }));
		const done: AdminOpResult = await started.done;
		expect(done).toEqual({ ok: false, code: "SIGN_IN_FAILED", notices: [FAILED_LINE] });
	}
	const ran: Ran = await cliSignIn(h);
	expect(ran.result).toEqual({
		ok: true,
		ownerAction: false,
		notices: ["Signed in with ChatGPT. ChatGPT plan usage is on."],
	});
	h.fake.enqueueConsent({ kind: "decline" });
	const cancelled = await cliSignIn(h, { instance: addInstance() });
	expect(cancelled.result.ok).toBe(false);
	expect(cancelled.result.ok === false ? cancelled.result.code : "").toMatch(CODE);
	expect(cancelled.result.notices).toHaveLength(1);
});
