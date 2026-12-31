import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CredentialRefusal, readCredentialRefusal } from "../../hub/src/credentials/registry.ts";
import { SIWC_PLAN_SCOPE, SIWC_SCOPES } from "../src/auth-host.ts";
import {
	parseSiwcCredentialValue,
	SIWC_CREDENTIAL_KIND,
	SIWC_DISCONNECT_LINES,
	SIWC_SESSION_CODES,
	type SiwcCredentialValue,
	type SiwcSessionCode,
	siwcRefreshAheadMs,
	siwcRefreshDueAt,
} from "../src/credential.ts";
import { SIWC_BUSY_LINE, SIWC_NOT_SIWC_LINE } from "../src/instance-gate.ts";
import {
	readSiwcEndpoints,
	readSiwcHostId,
	recordSiwcState,
	SIWC_CLIENT_DROPPED,
	type SiwcActor,
	type SiwcAdminOp,
	siwcEnablePlan,
	siwcRegistrationParams,
} from "../src/registration.ts";
import { createSiwcSignIn, type SiwcSignIn, type SiwcSignInStarted } from "../src/signin.ts";
import {
	type AdminOpResult,
	type AdminOpRun,
	API_KEY_AUTH,
	CLI_ACTOR,
	CredentialError,
	CredentialRefreshError,
	canary,
	credentialFixture,
	grant,
	hintCanary,
	holdsAny,
	revokePath,
	SIWC_FIXTURE_START,
	type SiwcCredentialFixture,
	type SiwcFixtureOptions,
	type SiwcGranted,
	type SiwcGrantOptions,
	siwcPlanCredential,
	tokenAnswer,
	tokenPath,
	ulid,
	until,
} from "./credential-fixture.ts";

// The siwc credential kind on the auth fake behind the TLS front, with the hub's vault and registry.

type Fixture = SiwcCredentialFixture;
interface Signed extends SiwcGranted {
	readonly instance: string;
}

const HOUR = 3_600_000;
const CONFIRMED = { ok: true, ownerAction: false, notices: [SIWC_DISCONNECT_LINES.confirmed] };
const UNCONFIRMED = { ok: true, ownerAction: true, notices: [SIWC_DISCONNECT_LINES.unconfirmed] };
const NONE = { ok: true, ownerAction: false, notices: [SIWC_DISCONNECT_LINES.none] };
const NOT_RUN = (code: string) => ({ ok: false, code, notices: [SIWC_DISCONNECT_LINES.notRun] });
const fixtures: Fixture[] = [];
const outputs: string[] = [];

beforeAll(() => {
	for (const method of ["debug", "error", "info", "log", "trace", "warn"] as const)
		vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
			outputs.push(args.map(String).join(" "));
		});
	for (const stream of [process.stdout, process.stderr])
		vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => {
			outputs.push(String(chunk));
			return true;
		});
});

afterAll(() => {
	vi.restoreAllMocks();
	expect(outputs).toEqual([]);
});

afterEach(async () => {
	for (const made of fixtures.splice(0)) await made.close();
});

async function hub(options: SiwcFixtureOptions = {}): Promise<Fixture> {
	const made = await credentialFixture(options);
	fixtures.push(made);
	made.compose();
	return made;
}

const signal = (): AbortSignal => new AbortController().signal;
const bindingOf = (instance: string) =>
	Object.freeze({ ownerKind: "provider" as const, ownerId: instance, kind: "siwc" as const });

async function signedIn(f: Fixture, options: Partial<SiwcGrantOptions> = {}): Promise<Signed> {
	const instance = options.instance ?? f.addInstance();
	return { ...(await grant(f, { ...options, instance })), instance };
}

function useToken(
	f: Fixture,
	s: { readonly instance: string; readonly reference: string },
	use: (bearer: string) => Promise<string> = async (bearer) => bearer,
	caller: AbortSignal = signal(),
): Promise<string> {
	return f.net(() => f.credentials.token(s.reference, bindingOf(s.instance), caller, use));
}

async function failure(work: Promise<unknown>): Promise<unknown> {
	return work.then(
		() => undefined,
		(error: unknown) => error,
	);
}

async function refusal(f: Fixture, work: Promise<unknown>, code: SiwcSessionCode) {
	const error = await failure(work);
	expect(error).toBeInstanceOf(CredentialRefusal);
	expect(f.refusals.has(error as Error)).toBe(true);
	const { status, recovery } = SIWC_SESSION_CODES[code];
	expect(readCredentialRefusal(error)).toEqual({ code, status, recovery });
	expect({ ...(error as CredentialRefusal) }).toEqual({});
	return error as CredentialRefusal;
}

const storedValue = (f: Fixture, reference: string): SiwcCredentialValue =>
	f.vault.peek(reference)?.value as SiwcCredentialValue;
const cleared = (f: Fixture, reference: string): void => {
	expect(f.vault.peek(reference)).toMatchObject({ status: "disconnected", value: null });
};

// The time from which a use refreshes the stored value, before its end.
function earlyAt(f: Fixture, reference: string): number {
	const value = storedValue(f, reference);
	const end = siwcRefreshDueAt(value);
	if (end === null) throw new Error("DYTEST: nothing to refresh");
	return end - siwcRefreshAheadMs(value);
}
function dueNow(f: Fixture, reference: string): void {
	f.clock.advance(Math.max(0, earlyAt(f, reference) - f.clock.wallMs()));
}

const refreshes = (f: Fixture) =>
	f.fake.tokenRequests().filter((entry) => entry.grantType === "refresh_token");
const formsAt = (f: Fixture, path: string, from = 0): URLSearchParams[] =>
	f.front.requests
		.slice(from)
		.filter((entry) => entry.target === path)
		.map((entry) => new URLSearchParams(Buffer.from(entry.body).toString()));
const revokeForms = (f: Fixture, from = 0) => formsAt(f, revokePath, from);
const probeForms = (f: Fixture, from = 0) =>
	formsAt(f, tokenPath, from).filter((form) => form.get("grant_type") === "refresh_token");
const credentialEvents = (f: Fixture) =>
	f.auditEvents().filter((event) => event.action.startsWith("ai.credential."));
const actions = (f: Fixture) => f.auditEvents().map((event) => event.action);
const requested = (f: Fixture, from: number) => until(() => f.front.requests.length > from);
// What `work` settles to within `ms` of real time, or "pending".
const within = <T>(work: Promise<T>, ms: number): Promise<T | "pending"> =>
	Promise.race([work, sleep(ms).then(() => "pending" as const)]);

function op(
	instance: string,
	overrides: Partial<Record<keyof SiwcAdminOp, unknown>> = {},
): SiwcAdminOp {
	return Object.freeze({
		id: ulid(),
		kind: "ai.credential-disconnect",
		ids: Object.freeze([instance]),
		...overrides,
	}) as SiwcAdminOp;
}

function startDisconnect(
	f: Fixture,
	instance: string,
	options: { signal?: AbortSignal; op?: SiwcAdminOp } = {},
): Promise<AdminOpRun> {
	return f.net(() =>
		f.credentials.disconnect(options.op ?? op(instance), { signal: options.signal ?? signal() }),
	);
}

async function disconnect(
	f: Fixture,
	instance: string,
	options: { signal?: AbortSignal; op?: SiwcAdminOp } = {},
): Promise<AdminOpResult> {
	const run = await startDisconnect(f, instance, options);
	expect(run.notices).toEqual([]);
	return run.done;
}

const remove = (f: Fixture, instance: string, actor: SiwcActor = CLI_ACTOR) =>
	f.net(() => f.credentials.revokeThenRemove(instance, actor, signal()));

// A visible-ASCII run of exactly `length` characters that starts with a canary.
const sized = (what: string, length: number): string => canary(what).padEnd(length, "x");
const hintOf = (length: number): string => {
	const head = canary("idt");
	const tail = canary("sig");
	return `${head}.${"x".repeat(length - head.length - tail.length - 2)}.${tail}`;
};
// 32 distinct scope tokens, the plan scope among them, joined in exactly 1,024 bytes.
const capScopes = (): string[] => {
	const scopes = Array.from({ length: 30 }, (_, at) =>
		`s${String(at).padStart(2, "0")}`.padEnd(31, "x"),
	);
	scopes.push("s30".padEnd(38, "x"), SIWC_PLAN_SCOPE);
	return scopes;
};

describe("the stored value", () => {
	const base = (): Record<string, unknown> => ({
		kind: "siwc",
		clientId: "oaiapp_DYTEST000000000000000000001",
		idTokenHint: hintCanary(),
		tokens: {
			accessToken: canary("at"),
			refreshToken: canary("rt"),
			scopes: [...SIWC_SCOPES],
			expiresAt: SIWC_FIXTURE_START + HOUR,
			earliestRefreshAt: null,
			savedAt: SIWC_FIXTURE_START,
		},
	});
	const withTokens = (tokens: Record<string, unknown>) => {
		const value = base();
		return { ...value, tokens: { ...(value.tokens as object), ...tokens } };
	};

	it("accepts full, hint-only, empty-scope and longest values and returns frozen copies", () => {
		const full = base();
		const parsed = parseSiwcCredentialValue(full);
		expect(parsed).toEqual(full);
		expect(parsed).not.toBe(full);
		expect(Object.isFrozen(parsed)).toBe(true);
		expect(Object.isFrozen(parsed.tokens)).toBe(true);
		expect(Object.isFrozen(parsed.tokens?.scopes)).toBe(true);
		expect(parseSiwcCredentialValue({ ...full, tokens: null }).tokens).toBeNull();
		expect(parseSiwcCredentialValue(withTokens({ scopes: [] })).tokens?.scopes).toEqual([]);
		expect(parseSiwcCredentialValue({ ...full, clientId: "c".repeat(200) }).clientId).toHaveLength(
			200,
		);
		const scopes = Array.from({ length: 31 }, (_, at) =>
			`${String(at).padStart(2, "0")}`.padEnd(31, "s"),
		);
		scopes.push("zz".padEnd(32, "s"));
		expect(scopes.join(" ")).toHaveLength(1_024);
		const worst = {
			kind: "siwc",
			clientId: "c".repeat(200),
			idTokenHint: hintOf(7_168),
			tokens: {
				accessToken: sized("at", 7_168),
				refreshToken: sized("rt", 7_168),
				scopes,
				expiresAt: 9_000_000_000_000_000,
				earliestRefreshAt: 8_000_000_000_000_000,
				savedAt: 1_000_000_000_000_000,
			},
		};
		expect(Buffer.byteLength(JSON.stringify(parseSiwcCredentialValue(worst)))).toBe(22_989);
	});

	const planted = canary("planted");
	const refused: [string, () => unknown][] = [
		["an extra key", () => ({ ...base(), extra: planted })],
		[
			"a missing key",
			() => {
				const { idTokenHint: _hint, ...rest } = base();
				return rest;
			},
		],
		["a key left undefined", () => ({ ...base(), idTokenHint: undefined })],
		[
			"a getter",
			() => Object.defineProperty(base(), "clientId", { get: () => planted, enumerable: true }),
		],
		["a proxy", () => new Proxy(base(), {})],
		["a non-plain prototype", () => Object.assign(Object.create({ planted }), base())],
		["another kind", () => ({ ...base(), kind: "gmail-oauth" })],
		["the registration client", () => ({ ...base(), clientId: "dynamic_agent_client" })],
		["a client outside the client rule", () => ({ ...base(), clientId: `${planted} x` })],
		["a token with a quote", () => withTokens({ accessToken: `${planted}"` })],
		[
			"a token with a backslash",
			() => withTokens({ refreshToken: `${planted}${String.fromCharCode(92)}` }),
		],
		["a token with a space", () => withTokens({ accessToken: `${planted} x` })],
		["an empty token", () => withTokens({ accessToken: "" })],
		["a token of 7,169 characters", () => withTokens({ refreshToken: sized("rt", 7_169) })],
		["a hint with a quote", () => ({ ...base(), idTokenHint: `${hintCanary()}"` })],
		[
			"a hint with a backslash",
			() => ({ ...base(), idTokenHint: `${hintCanary()}${String.fromCharCode(92)}` }),
		],
		["a hint with a space", () => ({ ...base(), idTokenHint: `${hintCanary()} x` })],
		["an empty hint", () => ({ ...base(), idTokenHint: "" })],
		["a hint of 7,169 characters", () => ({ ...base(), idTokenHint: hintOf(7_169) })],
		["33 scopes", () => withTokens({ scopes: Array.from({ length: 33 }, (_, at) => `s${at}`) })],
		["a repeated scope", () => withTokens({ scopes: ["openid", "openid"] })],
		["a scope that isn't a token", () => withTokens({ scopes: [`${planted}"`] })],
		["a negative time", () => withTokens({ savedAt: -1 })],
		["a time that isn't whole", () => withTokens({ expiresAt: SIWC_FIXTURE_START + 0.5 })],
		["an expiry not after saving", () => withTokens({ expiresAt: SIWC_FIXTURE_START })],
		["an earliest time below 0", () => withTokens({ earliestRefreshAt: -1 })],
		[
			"an earliest time after expiry",
			() => withTokens({ earliestRefreshAt: SIWC_FIXTURE_START + HOUR + 1 }),
		],
		["neither tokens nor a hint", () => ({ ...base(), tokens: null, idTokenHint: null })],
		["JSON over 24,576 bytes", () => ({ ...base(), idTokenHint: hintOf(24_577) })],
	];
	it.each(refused)("refuses %s with a content-free TypeError", (_name, make) => {
		const input = make();
		const error = (() => {
			try {
				parseSiwcCredentialValue(input);
			} catch (thrown) {
				return thrown;
			}
		})();
		expect(error).toBeInstanceOf(TypeError);
		expect((error as Error).message).toBe("Credential value refused");
		expect(JSON.stringify(error)).toBe("{}");
	});

	it("keeps and refreshes a sign-in at every cap, with nothing refused by size", async () => {
		const f = await hub();
		const instance = f.addInstance();
		const scopes = capScopes();
		const caps = { access: sized("at", 7_168), refresh: sized("rt", 7_168), hint: hintOf(7_168) };
		const kept = await grant(f, {
			instance,
			client: `oaiapp_${"9".repeat(193)}`,
			scopes,
			tokens: { accessToken: caps.access, refreshToken: caps.refresh },
			hint: caps.hint,
		});
		expect(kept.clientId).toHaveLength(200);
		expect(f.row(instance)).toMatchObject({ signIn: "signed-in", planUsage: "on" });
		dueNow(f, kept.reference);
		const next = { access: sized("at2", 7_168), refresh: sized("rt2", 7_168) };
		f.front.answerNext(
			tokenAnswer({
				access_token: next.access,
				refresh_token: next.refresh,
				token_type: "Bearer",
				expires_in: 3_600,
				scope: scopes.join(" "),
			}),
		);
		expect(await useToken(f, { instance, reference: kept.reference })).toBe(next.access);
		const stored = storedValue(f, kept.reference);
		expect(stored.idTokenHint).toBe(caps.hint);
		expect(stored.tokens?.refreshToken).toBe(next.refresh);
		expect(stored.tokens?.scopes).toEqual(scopes);
	});

	it("refreshes from two minutes before expiry, held back to the earliest time, at half a short life", async () => {
		const value = (tokens: Record<string, unknown>) =>
			parseSiwcCredentialValue(withTokens({ savedAt: SIWC_FIXTURE_START, ...tokens }));
		const end = SIWC_FIXTURE_START + HOUR;
		for (const [ahead, tokens] of [
			[120_000, { expiresAt: end }],
			[60_000, { expiresAt: end, earliestRefreshAt: end - 60_000 }],
			[0, { expiresAt: end, earliestRefreshAt: end }],
			[120_000, { expiresAt: end, earliestRefreshAt: 0 }],
			[120_000, { expiresAt: SIWC_FIXTURE_START + 240_000 }],
			[30_000, { expiresAt: SIWC_FIXTURE_START + 60_000 }],
		] as const) {
			expect(siwcRefreshAheadMs(value(tokens))).toBe(ahead);
			// The hub's registry takes this for the expiry, whatever the rule says.
			expect(siwcRefreshDueAt(value(tokens))).toBe(tokens.expiresAt);
		}
		const none = parseSiwcCredentialValue({ ...base(), tokens: null });
		expect([siwcRefreshAheadMs(none), siwcRefreshDueAt(none)]).toEqual([0, null]);
		const f = await hub();
		const s = await signedIn(f);
		f.clock.advance(earlyAt(f, s.reference) - f.clock.wallMs() - 1);
		await useToken(f, s);
		expect(refreshes(f)).toHaveLength(0);
		f.clock.advance(1);
		await useToken(f, s);
		expect(refreshes(f)).toHaveLength(1);
	});

	it("holds a refresh back to the earliest time of the token it would replace", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const minted = f.fake.issueTokens(s.clientId);
		f.front.answerNext(
			tokenAnswer({
				access_token: minted.accessToken,
				refresh_token: minted.refreshToken,
				token_type: "Bearer",
				expires_in: 3_600,
				scope: SIWC_SCOPES.join(" "),
				earliest_refresh_at: f.clock.wallMs() / 1_000 + 3_570,
			}),
		);
		expect(await useToken(f, s)).toBe(minted.accessToken);
		f.clock.advance(HOUR - 30_001);
		expect(await useToken(f, s)).toBe(minted.accessToken);
		expect(refreshes(f)).toHaveLength(0);
		f.clock.advance(1);
		expect(await useToken(f, s)).not.toBe(minted.accessToken);
		expect(refreshes(f)).toHaveLength(1);
	});

	it("pins the session codes and the disconnect lines, and makes each refusal through deps.refusal, with no input in it", async () => {
		expect(SIWC_SESSION_CODES).toEqual({
			REAUTH_REQUIRED: { status: 401, recovery: "reauth" },
			INVALID_CLIENT: { status: 403, recovery: "never" },
			PLAN_USAGE_DISABLED: { status: 403, recovery: "never" },
			UNAVAILABLE: { status: 503, recovery: "backoff" },
		});
		expect(SIWC_DISCONNECT_LINES).toEqual({
			confirmed: "Disconnected. OpenAI confirmed the revocation.",
			unconfirmed:
				"Disconnected on this computer, but OpenAI didn't confirm the revocation. Remove DraftYak in ChatGPT: Settings > Security and login > Sign in with ChatGPT.",
			none: "Nothing to disconnect.",
			notRun: "The disconnect didn't run. Nothing changed. Try again.",
			stale: "The sign-in changed since it was reviewed. Review it again. Nothing changed.",
		});
		const f = await hub();
		const s = await signedIn(f);
		f.state(s.instance, { planUsage: "off" });
		const plan = await refusal(f, useToken(f, s), "PLAN_USAGE_DISABLED");
		f.state(s.instance, { signIn: "signed-out" });
		const reauth = await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		for (const made of [plan, reauth]) {
			expect(made.message).toBe("Credential refused");
			const shown = `${made.message}${JSON.stringify(made)}`;
			for (const input of [s.instance, s.reference, s.accessToken, s.clientId])
				expect(shown).not.toContain(input);
		}
	});
});

describe("refresh inside a brokered request", () => {
	it("makes one refresh grant for eight concurrent calls, and none for eight more right after", async () => {
		const f = await hub({ accessTtlSeconds: 60 });
		const s = await signedIn(f, { expiresIn: 60 });
		f.clock.advance(30_000);
		const use = async (bearer: string): Promise<string> => {
			const row = f.vault.peek(s.reference);
			expect(row?.status).toBe("active");
			expect(storedValue(f, s.reference).tokens?.accessToken).toBe(bearer);
			return bearer;
		};
		const first = await Promise.all(Array.from({ length: 8 }, () => useToken(f, s, use)));
		expect(new Set(first).size).toBe(1);
		expect(first[0]).not.toBe(s.accessToken);
		expect(refreshes(f)).toHaveLength(1);
		const again = await Promise.all(Array.from({ length: 8 }, () => useToken(f, s, use)));
		expect(again).toEqual(first);
		expect(refreshes(f)).toHaveLength(1);
	});

	it("sends one refresh for the uses that wait while the server shortens the lifetime", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const minted = f.fake.issueTokens(s.clientId);
		f.front.answerNext(
			tokenAnswer({
				access_token: minted.accessToken,
				refresh_token: minted.refreshToken,
				token_type: "Bearer",
				expires_in: 100,
				scope: SIWC_SCOPES.join(" "),
			}),
		);
		const from = f.front.requests.length;
		const uses = await Promise.allSettled([useToken(f, s), useToken(f, s)]);
		expect(uses[1]).toEqual({ status: "fulfilled", value: minted.accessToken });
		expect(await useToken(f, s)).toBe(minted.accessToken);
		expect(probeForms(f, from)).toHaveLength(1);
		f.clock.advance(50_000);
		expect(await useToken(f, s)).not.toBe(minted.accessToken);
		expect(probeForms(f, from)).toHaveLength(2);
	});

	it("sends the issued client and the stored refresh token to the stored token endpoint only", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const from = f.front.requests.length;
		await useToken(f, s);
		const sent = f.front.requests.slice(from);
		expect(sent.map((entry) => `${entry.method} ${entry.target}`)).toEqual([`POST ${tokenPath}`]);
		const [form] = formsAt(f, tokenPath, from);
		expect(form?.get("grant_type")).toBe("refresh_token");
		expect(form?.get("client_id")).toBe(s.clientId);
		expect(form?.get("refresh_token")).toBe(s.refreshToken);
		const bodies = f.front.requests.map((entry) => Buffer.from(entry.body).toString());
		expect(bodies.some((body) => body.includes("dynamic_agent_client"))).toBe(false);
		expect(f.front.requests.some((entry) => entry.target.startsWith("/.well-known/"))).toBe(false);
	});

	it("never sends a refresh token twice across three rotations", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const sent: string[] = [];
		for (let round = 0; round < 3; round++) {
			dueNow(f, s.reference);
			const from = f.front.requests.length;
			await useToken(f, s);
			sent.push(formsAt(f, tokenPath, from)[0]?.get("refresh_token") ?? "");
		}
		expect(new Set(sent).size).toBe(3);
		expect(sent[0]).toBe(s.refreshToken);
		for (const token of sent) expect(f.fake.refreshGrant(token)?.state).toBe("used");
		expect(f.fake.tokenRequests().some((entry) => entry.error === "refresh_token_reused")).toBe(
			false,
		);
	});

	it("keeps the new token stored when use fails after the save", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const sentinel = new Error("DYTEST sentinel");
		expect(await failure(useToken(f, s, async () => Promise.reject(sentinel)))).toBe(sentinel);
		const stored = storedValue(f, s.reference).tokens?.accessToken;
		expect(stored).not.toBe(s.accessToken);
		expect(await useToken(f, s)).toBe(stored);
		expect(refreshes(f)).toHaveLength(1);
	});

	const interrupts: [string, (f: Fixture, s: Signed) => Promise<unknown>][] = [
		["a replacing sign-in", (f, s) => grant(f, { instance: s.instance, client: s.clientId })],
		["a disconnect", (f, s) => disconnect(f, s.instance)],
		[
			"another caller's refresh of an expired value",
			(f, s) => {
				f.clock.advance(2 * HOUR);
				return useToken(f, s);
			},
		],
	];
	it.each(interrupts)(
		"rethrows the vault's own refusal when %s ends a use that has begun",
		async (_name, interrupt) => {
			const f = await hub();
			const s = await signedIn(f);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const work = failure(
				useToken(f, s, async (bearer) => {
					entered.resolve();
					await release.promise;
					return bearer;
				}),
			);
			await entered.promise;
			await interrupt(f, s);
			const error = await work;
			release.resolve();
			expect(error).toBeInstanceOf(CredentialError);
			expect(f.refusals.has(error as Error)).toBe(false);
		},
	);

	it("never ends a use of a valid token when another use refreshes it early", async () => {
		const f = await hub();
		const s = await signedIn(f);
		f.clock.advance(HOUR - 180_000);
		const entered = Promise.withResolvers<AbortSignal>();
		const release = Promise.withResolvers<void>();
		const work = f.net(() =>
			f.credentials.token(s.reference, bindingOf(s.instance), signal(), async (bearer, context) => {
				entered.resolve(context.signal);
				await release.promise;
				return bearer;
			}),
		);
		const running = await entered.promise;
		f.clock.advance(120_000);
		expect(await useToken(f, s)).not.toBe(s.accessToken);
		expect(refreshes(f)).toHaveLength(1);
		expect(running.aborted).toBe(false);
		release.resolve();
		expect(await work).toBe(s.accessToken);
	});

	it.each<(typeof interrupts)[number]>([
		...interrupts,
		[
			"an early refresh that the server refuses",
			(f, s) => {
				dueNow(f, s.reference);
				f.front.answerNext(tokenAnswer({ error: "invalid_grant" }, 400));
				return failure(useToken(f, s));
			},
		],
		[
			"an early refresh, with a row that can't be read,",
			async (f, s) => {
				dueNow(f, s.reference);
				await useToken(f, s);
				f.store.failRead = true;
			},
		],
	])(
		"rethrows the vault's own refusal when %s outdates a use that has returned",
		async (_name, interrupt) => {
			const f = await hub();
			const s = await signedIn(f);
			const hold = f.vault.holdNext("used");
			let used = "";
			const work = failure(
				useToken(f, s, async (bearer) => {
					used = bearer;
					return bearer;
				}),
			);
			await hold.reached;
			await interrupt(f, s);
			hold.release();
			const error = await work;
			expect(used).toBe(s.accessToken);
			expect(error).toBeInstanceOf(CredentialError);
			expect(f.refusals.has(error as Error)).toBe(false);
		},
	);

	it("answers REAUTH_REQUIRED and revokes the rotated token when the first save write fails", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		f.vault.failSave = 1;
		let used = false;
		const work = useToken(f, s, async () => {
			used = true;
			return "";
		});
		await refusal(f, work, "REAUTH_REQUIRED");
		expect(used).toBe(false);
		expect(f.vault.peek(s.reference)?.status).toBe("refreshing");
		expect(storedValue(f, s.reference).tokens?.refreshToken).toBe(s.refreshToken);
		expect(f.row(s.instance)).toMatchObject({ signIn: "reauth-required", refreshUnanswered: true });
		expect(credentialEvents(f).map((event) => event.action)).toContain(
			"ai.credential.refresh_interrupted",
		);
		await f.credentials.settled();
		const rotated = f.fake.issued().refreshTokens.at(-1) ?? "";
		expect(revokeForms(f).map((form) => form.get("token"))).toContain(rotated);
		expect(f.fake.refreshGrant(rotated)?.state).toBe("revoked");
		const from = f.front.requests.length;
		await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		expect(f.front.requests.length).toBe(from);
		expect(await disconnect(f, s.instance)).toEqual(UNCONFIRMED);
		expect(revokeForms(f, from)[0]?.get("token")).toBe(s.refreshToken);
		expect(probeForms(f, from)[0]?.get("refresh_token")).toBe(s.refreshToken);
		expect(f.fake.tokenRequests().at(-1)?.error).toBe("invalid_grant");
	});

	it("revokes the rotated token when the first save write fails while a disconnect waits", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const minted = f.fake.issueTokens(s.clientId);
		const late = Promise.withResolvers<void>();
		f.front.answerNext({
			...tokenAnswer({
				access_token: minted.accessToken,
				refresh_token: minted.refreshToken,
				token_type: "Bearer",
				expires_in: 3_600,
				scope: SIWC_SCOPES.join(" "),
			}),
			after: late.promise,
		});
		const from = f.front.requests.length;
		const work = useToken(f, s);
		await requested(f, from);
		const reads = f.vault.calls.get("withRevocableCredential") ?? 0;
		const run = await startDisconnect(f, s.instance);
		await until(() => (f.vault.calls.get("withRevocableCredential") ?? 0) > reads);
		f.vault.failSave = 1;
		late.resolve();
		await refusal(f, work, "REAUTH_REQUIRED");
		expect(await run.done).toEqual(UNCONFIRMED);
		await f.credentials.settled();
		const rotated = minted.refreshToken ?? "";
		expect(revokeForms(f, from).map((form) => form.get("token"))).toContain(rotated);
		expect(f.fake.refreshGrant(rotated)?.state).toBe("revoked");
		cleared(f, s.reference);
	});

	it("answers a refresh's own outcome when it fails while a disconnect waits", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const late = Promise.withResolvers<void>();
		f.front.answerNext({ status: 503, after: late.promise });
		const from = f.front.requests.length;
		const work = useToken(f, s);
		await requested(f, from);
		const reads = f.vault.calls.get("withRevocableCredential") ?? 0;
		const run = await startDisconnect(f, s.instance);
		await until(() => (f.vault.calls.get("withRevocableCredential") ?? 0) > reads);
		late.resolve();
		await refusal(f, work, "UNAVAILABLE");
		expect(await run.done).toEqual(CONFIRMED);
	});

	it("answers REAUTH_REQUIRED and records lost tokens when the second save write fails", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		f.vault.failSave = 2;
		let used = false;
		await refusal(
			f,
			useToken(f, s, async () => {
				used = true;
				return "";
			}),
			"REAUTH_REQUIRED",
		);
		expect(used).toBe(false);
		expect(f.vault.peek(s.reference)).toMatchObject({ status: "refreshing", value: null });
		expect(f.row(s.instance)).toMatchObject({
			signIn: "signed-out",
			notice: "revoke-unconfirmed",
			credential: null,
			refreshUnanswered: false,
		});
		expect(credentialEvents(f).map((event) => event.action)).toContain("ai.credential.tokens_lost");
		await f.credentials.settled();
		const rotated = f.fake.issued().refreshTokens.at(-1) ?? "";
		expect(f.fake.refreshGrant(rotated)?.state).toBe("revoked");
		const from = f.front.requests.length;
		await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		expect(await disconnect(f, s.instance)).toEqual(UNCONFIRMED);
		expect(f.front.requests.length).toBe(from);
		expect(f.row(s.instance)?.notice).toBe("revoke-unconfirmed");
	});

	it.each([
		[
			"the namespace",
			"REAUTH_REQUIRED",
			(f: Fixture) => {
				f.store.failRead = true;
			},
		],
		[
			"the vault",
			"UNAVAILABLE",
			(f: Fixture) => {
				f.vault.failRead = true;
			},
		],
	] as const)(
		"revokes the rotated token of a failed save when classifying it can't read %s",
		async (_name, code, fail) => {
			const f = await hub();
			const s = await signedIn(f);
			dueNow(f, s.reference);
			const held = Promise.withResolvers<void>();
			const minted = f.fake.issueTokens(s.clientId);
			f.front.answerNext({
				...tokenAnswer({
					access_token: minted.accessToken,
					refresh_token: minted.refreshToken,
					token_type: "Bearer",
					expires_in: 3_600,
					scope: SIWC_SCOPES.join(" "),
				}),
				after: held.promise,
			});
			const from = f.front.requests.length;
			const work = useToken(f, s);
			await requested(f, from);
			f.vault.failSave = 1;
			fail(f);
			held.resolve();
			await refusal(f, work, code);
			// The interrupted refresh is recorded at once: by the revocation read, which still finds
			// the kept value, or when that read fails and leaves the save unknown.
			expect(f.row(s.instance)).toMatchObject({
				signIn: "reauth-required",
				refreshUnanswered: true,
			});
			await f.credentials.settled();
			const rotated = minted.refreshToken ?? "";
			expect(revokeForms(f, from).map((form) => form.get("token"))).toEqual([rotated]);
			expect(f.fake.refreshGrant(rotated)?.state).toBe("revoked");
			const sent = f.front.requests.length;
			await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
			expect(f.front.requests.length).toBe(sent);
			expect(credentialEvents(f).map((event) => event.action)).toEqual([
				"ai.credential.refresh_interrupted",
			]);
		},
	);

	it("records nothing when the revocation read fails with no rotated token held", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		f.fake.faults.add({ kind: "server-error", status: 503, path: tokenPath });
		// The call that waited behind the refresh classifies with no exchange of its own.
		f.vault.failRead = true;
		const from = f.front.requests.length;
		const calls = [useToken(f, s), useToken(f, s)];
		await Promise.all(calls.map((work) => refusal(f, work, "UNAVAILABLE")));
		expect(f.vault.failRead).toBe(false);
		await f.credentials.settled();
		expect(f.front.requests.length - from).toBe(1);
		expect(f.vault.peek(s.reference)?.status).toBe("active");
		expect(f.row(s.instance)).toEqual(s.row);
		expect(credentialEvents(f)).toEqual([]);
	});

	it.each([
		["names another credential, whose sign-in it leaves alone", { credential: ulid() }, 0],
		["already needs a new sign-in, and revokes the token", { signIn: "reauth-required" }, 1],
	] as const)(
		"records nothing when the revocation read fails on a row that %s",
		async (_name, change, revocations) => {
			const f = await hub();
			const s = await signedIn(f);
			dueNow(f, s.reference);
			const held = Promise.withResolvers<void>();
			const minted = f.fake.issueTokens(s.clientId);
			f.front.answerNext({
				...tokenAnswer({
					access_token: minted.accessToken,
					refresh_token: minted.refreshToken,
					token_type: "Bearer",
					expires_in: 3_600,
					scope: SIWC_SCOPES.join(" "),
				}),
				after: held.promise,
			});
			const from = f.front.requests.length;
			const work = useToken(f, s);
			await requested(f, from);
			const row = f.state(s.instance, change);
			f.vault.failSave = 1;
			// The namespace read fails too, so the classification goes on to the revocation read.
			f.store.failRead = true;
			f.vault.failRead = true;
			held.resolve();
			await refusal(f, work, "UNAVAILABLE");
			await f.credentials.settled();
			expect(f.store.failRead).toBe(false);
			expect(f.vault.failRead).toBe(false);
			const revoked = [minted.refreshToken].slice(0, revocations);
			expect(revokeForms(f, from).map((form) => form.get("token"))).toEqual(revoked);
			expect(f.row(s.instance)).toEqual(row);
			expect(credentialEvents(f)).toEqual([]);
		},
	);

	it("answers UNAVAILABLE and records nothing until a later use when a failed revocation read's record can't be written", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const held = Promise.withResolvers<void>();
		const minted = f.fake.issueTokens(s.clientId);
		f.front.answerNext({
			...tokenAnswer({
				access_token: minted.accessToken,
				refresh_token: minted.refreshToken,
				token_type: "Bearer",
				expires_in: 3_600,
				scope: SIWC_SCOPES.join(" "),
			}),
			after: held.promise,
		});
		const from = f.front.requests.length;
		const work = useToken(f, s);
		await requested(f, from);
		const row = f.row(s.instance);
		f.vault.failSave = 1;
		f.store.failRead = true;
		f.vault.failRead = true;
		// The first wall-clock read after the revocation read fails is the record's audit entry.
		let failed = false;
		const failRecord = (): void =>
			f.clock.onNextWall(() => {
				if (f.vault.failRead) return failRecord();
				failed = true;
				throw new Error("DYTEST clock");
			});
		failRecord();
		held.resolve();
		await refusal(f, work, "UNAVAILABLE");
		await f.credentials.settled();
		expect(failed).toBe(true);
		expect(f.store.failRead).toBe(false);
		const rotated = minted.refreshToken ?? "";
		expect(revokeForms(f, from).map((form) => form.get("token"))).toEqual([rotated]);
		expect(f.row(s.instance)).toEqual(row);
		expect(credentialEvents(f)).toEqual([]);
		// A later use finds the kept value: it sends nothing and records the interrupted refresh.
		const sent = f.front.requests.length;
		await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		expect(f.front.requests.length).toBe(sent);
		expect(f.row(s.instance)).toMatchObject({ signIn: "reauth-required", refreshUnanswered: true });
		expect(credentialEvents(f).map((event) => event.action)).toEqual([
			"ai.credential.refresh_interrupted",
		]);
	});

	it.each([
		["fails before the server answers", "unsent"],
		["is answered 429", "rate-limit"],
		["is answered 503", "server-error"],
	])(
		"answers UNAVAILABLE with the stored value unchanged when a refresh %s",
		async (_name, kind) => {
			const f = await hub();
			const s = await signedIn(f);
			dueNow(f, s.reference);
			const before = JSON.stringify(f.vault.peek(s.reference)?.value);
			const from = f.front.requests.length;
			if (kind === "rate-limit")
				f.fake.faults.add({ kind: "rate-limit", retryAfter: 1, path: tokenPath });
			if (kind === "server-error")
				f.fake.faults.add({ kind: "server-error", status: 503, path: tokenPath });
			const work =
				kind === "unsent"
					? f.front.net(
							() =>
								f.credentials.token(
									s.reference,
									bindingOf(s.instance),
									signal(),
									async (bearer) => bearer,
								),
							new Error("DYTEST no route"),
						)
					: useToken(f, s);
			await refusal(f, work, "UNAVAILABLE");
			expect(JSON.stringify(f.vault.peek(s.reference)?.value)).toBe(before);
			expect(f.vault.peek(s.reference)?.status).toBe("active");
			expect(f.front.requests.length - from).toBe(kind === "unsent" ? 0 : 1);
			expect(f.row(s.instance)?.refreshUnanswered).toBe(false);
		},
	);

	it.each([false, true])(
		"keeps the tokens and marks a refresh unanswered when its answer is lost (after: %s)",
		async (after) => {
			const f = await hub();
			const s = await signedIn(f);
			dueNow(f, s.reference);
			const before = JSON.stringify(f.vault.peek(s.reference)?.value);
			f.fake.faults.add({ kind: "drop", path: tokenPath, after });
			await refusal(f, useToken(f, s), "UNAVAILABLE");
			expect(JSON.stringify(f.vault.peek(s.reference)?.value)).toBe(before);
			expect(f.row(s.instance)?.refreshUnanswered).toBe(true);
		},
	);

	it("ends a refresh that gets no answer at 15000 ms on the clock, before the vault's own limit", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const before = JSON.stringify(f.vault.peek(s.reference)?.value);
		f.fake.faults.add({ kind: "latency", ms: Infinity, path: tokenPath });
		const from = f.front.requests.length;
		const work = useToken(f, s);
		await requested(f, from);
		const start = f.clock.wallMs();
		f.clock.advance(15_000);
		await refusal(f, work, "UNAVAILABLE");
		expect(f.clock.wallMs() - start).toBe(15_000);
		expect(f.vault.peek(s.reference)?.status).toBe("active");
		expect(JSON.stringify(f.vault.peek(s.reference)?.value)).toBe(before);
		expect(f.row(s.instance)?.refreshUnanswered).toBe(true);
	});

	it("ends a refresh at its deadline on the monotonic count when the wall clock steps back", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		f.fake.faults.add({ kind: "latency", ms: Infinity, path: tokenPath });
		const from = f.front.requests.length;
		const work = failure(useToken(f, s));
		await requested(f, from);
		f.clock.stepWall(-10_000);
		f.clock.advance(15_000);
		let early: unknown;
		try {
			early = await within(work, 3_000);
		} finally {
			f.clock.advance(15_000);
		}
		expect(early).toBeInstanceOf(CredentialRefusal);
		expect((early as CredentialRefusal).code).toBe("UNAVAILABLE");
		expect(f.row(s.instance)?.refreshUnanswered).toBe(true);
	});

	it("lets the deadline end a refresh whose answer comes late, and installs nothing from it", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const before = JSON.stringify(f.vault.peek(s.reference)?.value);
		const late = Promise.withResolvers<void>();
		const lateTokens = { access: canary("late-at"), refresh: canary("late-rt") };
		f.front.answerNext({
			...tokenAnswer({
				access_token: lateTokens.access,
				refresh_token: lateTokens.refresh,
				token_type: "Bearer",
				expires_in: 3_600,
				scope: SIWC_SCOPES.join(" "),
			}),
			after: late.promise,
		});
		const from = f.front.requests.length;
		const work = useToken(f, s);
		await requested(f, from);
		f.clock.advance(15_000);
		await refusal(f, work, "UNAVAILABLE");
		late.resolve();
		await sleep(50);
		await f.credentials.settled();
		expect(JSON.stringify(f.vault.peek(s.reference)?.value)).toBe(before);
		expect(f.row(s.instance)?.refreshUnanswered).toBe(true);
		expect(holdsAny(f, [lateTokens.access, lateTokens.refresh])).toBe(false);
		expect(JSON.stringify(f.vault.rows())).not.toContain(lateTokens.refresh);
		const bodies = f.front.requests.map((entry) => Buffer.from(entry.body).toString());
		expect(bodies.some((body) => body.includes(lateTokens.refresh))).toBe(false);
	});

	it("never follows a redirect from the token endpoint on refresh", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const before = JSON.stringify(f.vault.peek(s.reference)?.value);
		f.fake.enqueueRedirect({
			path: tokenPath,
			status: 307,
			location: "https://elsewhere.draftyak.example/token",
		});
		const from = f.front.requests.length;
		await refusal(f, useToken(f, s), "UNAVAILABLE");
		expect(f.front.requests.slice(from).map((entry) => entry.target)).toEqual([tokenPath]);
		expect(new Set(f.front.resolved)).toEqual(new Set(["auth.openai.com"]));
		expect(JSON.stringify(f.vault.peek(s.reference)?.value)).toBe(before);
		expect(f.row(s.instance)?.refreshUnanswered).toBe(false);
	});

	it("rethrows the caller's reason on an abort during a refresh, and lets the exchange end on its own", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const held = Promise.withResolvers<void>();
		const minted = f.fake.issueTokens(s.clientId);
		f.front.answerNext({
			...tokenAnswer({
				access_token: minted.accessToken,
				refresh_token: minted.refreshToken,
				token_type: "Bearer",
				expires_in: 3_600,
				scope: SIWC_SCOPES.join(" "),
			}),
			after: held.promise,
		});
		const caller = new AbortController();
		const reason = new Error("DYTEST caller");
		const from = f.front.requests.length;
		const work = useToken(f, s, async (bearer) => bearer, caller.signal);
		await requested(f, from);
		const row = f.row(s.instance);
		const reads = f.vault.calls.get("withRevocableCredential") ?? 0;
		caller.abort(reason);
		expect(await failure(work)).toBe(reason);
		expect(f.row(s.instance)).toEqual(row);
		expect(f.vault.calls.get("withRevocableCredential") ?? 0).toBe(reads);
		held.resolve();
		await until(() => storedValue(f, s.reference).tokens?.accessToken === minted.accessToken);
		await f.credentials.settled();
		expect(f.vault.peek(s.reference)?.status).toBe("active");
		expect(f.vault.calls.get("withRevocableCredential") ?? 0).toBe(reads + 1);
		expect(revokeForms(f, from)).toEqual([]);
		expect(f.row(s.instance)).toEqual(row);

		const out = await signedIn(f);
		f.state(out.instance, { signIn: "signed-out" });
		const gone = new AbortController();
		const why = new Error("DYTEST gone");
		gone.abort(why);
		expect(await failure(useToken(f, out, async (bearer) => bearer, gone.signal))).toBe(why);
	});

	it.each([1, 2] as const)(
		"revokes the rotated token when a cancelled call's refresh fails save write %s",
		async (write) => {
			const f = await hub();
			const s = await signedIn(f);
			dueNow(f, s.reference);
			const held = Promise.withResolvers<void>();
			const minted = f.fake.issueTokens(s.clientId);
			f.front.answerNext({
				...tokenAnswer({
					access_token: minted.accessToken,
					refresh_token: minted.refreshToken,
					token_type: "Bearer",
					expires_in: 3_600,
					scope: SIWC_SCOPES.join(" "),
				}),
				after: held.promise,
			});
			const caller = new AbortController();
			const reason = new Error("DYTEST caller");
			const from = f.front.requests.length;
			const work = useToken(f, s, async (bearer) => bearer, caller.signal);
			await requested(f, from);
			caller.abort(reason);
			expect(await failure(work)).toBe(reason);
			f.vault.failSave = write;
			held.resolve();
			await until(() => f.vault.failSave === 0);
			await f.credentials.settled();
			const rotated = minted.refreshToken ?? "";
			expect(revokeForms(f, from).map((form) => form.get("token"))).toEqual([rotated]);
			expect(f.fake.refreshGrant(rotated)?.state).toBe("revoked");
			expect(f.row(s.instance)).toMatchObject(
				write === 1
					? { signIn: "reauth-required", refreshUnanswered: true }
					: { signIn: "signed-out", notice: "revoke-unconfirmed", credential: null },
			);
			expect(credentialEvents(f).map((event) => event.action)).toEqual([
				write === 1 ? "ai.credential.refresh_interrupted" : "ai.credential.tokens_lost",
			]);
		},
	);

	it("revokes a cancelled call's rotated token at once when the row already refuses, though the vault saves it", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const held = Promise.withResolvers<void>();
		const minted = f.fake.issueTokens(s.clientId);
		f.front.answerNext({
			...tokenAnswer({
				access_token: minted.accessToken,
				refresh_token: minted.refreshToken,
				token_type: "Bearer",
				expires_in: 3_600,
				scope: SIWC_SCOPES.join(" "),
			}),
			after: held.promise,
		});
		const caller = new AbortController();
		const reason = new Error("DYTEST caller");
		const from = f.front.requests.length;
		const work = useToken(f, s, async (bearer) => bearer, caller.signal);
		await requested(f, from);
		caller.abort(reason);
		expect(await failure(work)).toBe(reason);
		f.state(s.instance, { planUsage: "off" });
		const reads = f.vault.calls.get("withRevocableCredential") ?? 0;
		held.resolve();
		await until(() => storedValue(f, s.reference).tokens?.accessToken === minted.accessToken);
		await f.credentials.settled();
		const rotated = minted.refreshToken ?? "";
		expect(f.vault.peek(s.reference)?.status).toBe("active");
		expect(storedValue(f, s.reference).tokens?.refreshToken).toBe(rotated);
		expect(f.vault.calls.get("withRevocableCredential") ?? 0).toBe(reads);
		expect(revokeForms(f, from).map((form) => form.get("token"))).toEqual([rotated]);
		expect(f.fake.refreshGrant(rotated)?.state).toBe("revoked");
		// Plan usage stays off until a new sign-in, so the revoked token is never used.
		const sent = f.front.requests.length;
		await refusal(f, useToken(f, s), "PLAN_USAGE_DISABLED");
		expect(f.front.requests.length).toBe(sent);
		expect(credentialEvents(f)).toEqual([]);
	});

	it("leaves a cancelled call's saved rotated token alone when the job can't read the namespace", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const held = Promise.withResolvers<void>();
		const minted = f.fake.issueTokens(s.clientId);
		f.front.answerNext({
			...tokenAnswer({
				access_token: minted.accessToken,
				refresh_token: minted.refreshToken,
				token_type: "Bearer",
				expires_in: 3_600,
				scope: SIWC_SCOPES.join(" "),
			}),
			after: held.promise,
		});
		const caller = new AbortController();
		const reason = new Error("DYTEST caller");
		const from = f.front.requests.length;
		const work = useToken(f, s, async (bearer) => bearer, caller.signal);
		await requested(f, from);
		caller.abort(reason);
		expect(await failure(work)).toBe(reason);
		const row = f.row(s.instance);
		const reads = f.vault.calls.get("withRevocableCredential") ?? 0;
		f.store.failRead = true;
		held.resolve();
		await until(() => storedValue(f, s.reference).tokens?.accessToken === minted.accessToken);
		await f.credentials.settled();
		expect(f.store.failRead).toBe(false);
		// The revocation read still shows that the vault saved the answer.
		expect(f.vault.calls.get("withRevocableCredential") ?? 0).toBe(reads + 1);
		const rotated = minted.refreshToken ?? "";
		expect(storedValue(f, s.reference).tokens?.refreshToken).toBe(rotated);
		expect(revokeForms(f, from)).toEqual([]);
		expect(f.row(s.instance)).toEqual(row);
		expect(credentialEvents(f)).toEqual([]);
		// The sign-in still works: the saved token serves, then makes the next refresh.
		expect(await useToken(f, s)).toBe(minted.accessToken);
		dueNow(f, s.reference);
		expect(await useToken(f, s)).not.toBe(minted.accessToken);
		expect(f.fake.refreshGrant(rotated)?.state).toBe("used");
	});

	it("revokes a cancelled call's saved rotated token and records it at once when the job's revocation read fails", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const held = Promise.withResolvers<void>();
		const minted = f.fake.issueTokens(s.clientId);
		f.front.answerNext({
			...tokenAnswer({
				access_token: minted.accessToken,
				refresh_token: minted.refreshToken,
				token_type: "Bearer",
				expires_in: 3_600,
				scope: SIWC_SCOPES.join(" "),
			}),
			after: held.promise,
		});
		const caller = new AbortController();
		const reason = new Error("DYTEST caller");
		const from = f.front.requests.length;
		const work = useToken(f, s, async (bearer) => bearer, caller.signal);
		await requested(f, from);
		caller.abort(reason);
		expect(await failure(work)).toBe(reason);
		const reads = f.vault.calls.get("withRevocableCredential") ?? 0;
		f.vault.failRead = true;
		held.resolve();
		await until(() => storedValue(f, s.reference).tokens?.accessToken === minted.accessToken);
		await f.credentials.settled();
		expect(f.vault.calls.get("withRevocableCredential") ?? 0).toBe(reads + 1);
		// The vault saved the answer, but the job couldn't see that: the token is revoked once.
		const rotated = minted.refreshToken ?? "";
		expect(f.vault.peek(s.reference)?.status).toBe("active");
		expect(storedValue(f, s.reference).tokens?.refreshToken).toBe(rotated);
		expect(revokeForms(f, from).map((form) => form.get("token"))).toEqual([rotated]);
		expect(f.fake.refreshGrant(rotated)?.state).toBe("revoked");
		// The sign-in is recorded as interrupted at once, so the saved copy is never used.
		expect(f.row(s.instance)).toMatchObject({ signIn: "reauth-required", refreshUnanswered: true });
		expect(credentialEvents(f).map((event) => event.action)).toEqual([
			"ai.credential.refresh_interrupted",
		]);
		const sent = f.front.requests.length;
		await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		expect(f.front.requests.length).toBe(sent);
	});

	it("sends and records nothing when close() cuts the revocation read of a cancelled call's refresh", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const held = Promise.withResolvers<void>();
		const minted = f.fake.issueTokens(s.clientId);
		f.front.answerNext({
			...tokenAnswer({
				access_token: minted.accessToken,
				refresh_token: minted.refreshToken,
				token_type: "Bearer",
				expires_in: 3_600,
				scope: SIWC_SCOPES.join(" "),
			}),
			after: held.promise,
		});
		const caller = new AbortController();
		const reason = new Error("DYTEST caller");
		const from = f.front.requests.length;
		const work = useToken(f, s, async (bearer) => bearer, caller.signal);
		await requested(f, from);
		caller.abort(reason);
		expect(await failure(work)).toBe(reason);
		const row = f.row(s.instance);
		// A reader ahead of the job's holds the lock, so the job's read is still waiting at close().
		const reads = f.vault.calls.get("withRevocableCredential") ?? 0;
		const lock = Promise.withResolvers<void>();
		const ahead = f.vault.withRevocableCredential(
			s.reference,
			bindingOf(s.instance),
			{ signal: signal() },
			() => lock.promise,
		);
		held.resolve();
		await until(() => (f.vault.calls.get("withRevocableCredential") ?? 0) === reads + 2);
		await f.credentials.close();
		lock.resolve();
		await ahead;
		const rotated = minted.refreshToken ?? "";
		expect(storedValue(f, s.reference).tokens?.refreshToken).toBe(rotated);
		expect(revokeForms(f, from)).toEqual([]);
		expect(f.fake.refreshGrant(rotated)?.state).toBe("current");
		expect(f.row(s.instance)).toEqual(row);
		expect(credentialEvents(f)).toEqual([]);
	});

	it("stores narrowed scopes and turns plan usage off once", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		f.fake.enqueueTokenAnswer({ change: "narrow-scopes" });
		let used = false;
		const narrowed = async (): Promise<string> => {
			used = true;
			return "";
		};
		const calls = [useToken(f, s, narrowed), useToken(f, s, narrowed)];
		await Promise.all(calls.map((work) => refusal(f, work, "PLAN_USAGE_DISABLED")));
		expect(used).toBe(false);
		expect(refreshes(f)).toHaveLength(1);
		expect(storedValue(f, s.reference).tokens?.scopes).not.toContain(SIWC_PLAN_SCOPE);
		expect(f.row(s.instance)?.planUsage).toBe("off");
		const from = f.front.requests.length;
		await refusal(f, useToken(f, s), "PLAN_USAGE_DISABLED");
		await refusal(f, useToken(f, s), "PLAN_USAGE_DISABLED");
		expect(f.front.requests.length).toBe(from);
		const off = credentialEvents(f).filter(
			(event) => event.action === "ai.credential.plan_usage_off",
		);
		expect(off).toHaveLength(1);
		expect(off[0]?.refs).toEqual({ provider: s.instance, credential: s.reference });
	});

	it("keeps what a partial answer leaves out, and never takes a hint from a refresh", async () => {
		const f = await hub();
		const noScope = await signedIn(f);
		dueNow(f, noScope.reference);
		f.fake.enqueueTokenAnswer({ change: "no-scope" });
		await useToken(f, noScope);
		expect(storedValue(f, noScope.reference).tokens?.scopes).toEqual(SIWC_SCOPES);
		expect(storedValue(f, noScope.reference).idTokenHint).toBe(noScope.hint);
		const empty = await signedIn(f);
		dueNow(f, empty.reference);
		f.front.answerNext(
			tokenAnswer({
				access_token: canary("at"),
				refresh_token: canary("rt"),
				token_type: "Bearer",
				expires_in: 3_600,
				scope: "",
			}),
		);
		await refusal(f, useToken(f, empty), "PLAN_USAGE_DISABLED");
		expect(storedValue(f, empty.reference).tokens?.scopes).toEqual([]);
		expect(f.row(empty.instance)?.planUsage).toBe("off");
		const kept = await signedIn(f);
		dueNow(f, kept.reference);
		f.fake.enqueueTokenAnswer({ change: "no-refresh-token" });
		await useToken(f, kept);
		expect(storedValue(f, kept.reference).tokens?.refreshToken).toBe(kept.refreshToken);
		dueNow(f, kept.reference);
		const from = f.front.requests.length;
		await useToken(f, kept);
		expect(formsAt(f, tokenPath, from)[0]?.get("refresh_token")).toBe(kept.refreshToken);
		expect(storedValue(f, kept.reference).idTokenHint).toBe(kept.hint);
	});

	it("keeps a value refused as unusable sealed, and records the refusal", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const before = JSON.stringify(storedValue(f, s.reference));
		f.fake.enqueueTokenError({ error: "invalid_grant", grantType: "refresh_token" });
		await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		expect(f.vault.peek(s.reference)?.status).toBe("refreshing");
		expect(JSON.stringify(storedValue(f, s.reference))).toBe(before);
		expect(f.row(s.instance)).toMatchObject({ signIn: "reauth-required", clientId: s.clientId });
		expect(credentialEvents(f)).toEqual([
			{
				...credentialEvents(f)[0],
				action: "ai.credential.refresh_refused",
				actor: { kind: "hub", id: null },
				refs: { provider: s.instance, credential: s.reference },
			},
		]);
		const from = f.front.requests.length;
		await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		expect(f.front.requests.length).toBe(from);
	});

	it.each(["scripted", "removed"])(
		"drops a client the issuer refuses on refresh, for the call that refreshed and one queued behind it (%s)",
		async (how) => {
			const f = await hub();
			const s = await signedIn(f);
			dueNow(f, s.reference);
			const before = f.row(s.instance);
			const hostId = f.store.read((db) => readSiwcHostId(db));
			if (how === "scripted") f.fake.enqueueTokenError({ error: "invalid_client" });
			else expect(f.fake.removeClient(s.clientId)).toBe(true);
			const calls = [useToken(f, s), useToken(f, s)];
			await Promise.all(calls.map((work) => refusal(f, work, "INVALID_CLIENT")));
			expect(refreshes(f)).toHaveLength(1);
			expect(f.vault.peek(s.reference)?.status).toBe("refreshing");
			expect(storedValue(f, s.reference).tokens?.refreshToken).toBe(s.refreshToken);
			expect(f.row(s.instance)).toEqual({ ...before, signIn: "reauth-required", clientId: null });
			expect(credentialEvents(f).map((event) => event.action)).toEqual([
				SIWC_CLIENT_DROPPED,
				"ai.credential.refresh_refused",
			]);
			expect(f.store.read((db) => readSiwcHostId(db))).toBe(hostId);
			const from = f.front.requests.length;
			await refusal(f, useToken(f, s), "INVALID_CLIENT");
			expect(await f.net(() => f.credentials.signInHint(s.instance, signal()))).toBeNull();
			expect(f.front.requests.length).toBe(from);
			expect(siwcRegistrationParams(hostId ?? "", f.row(s.instance))).toEqual([
				["client_id", "dynamic_agent_client"],
				["agent_name_hint", "DraftYak"],
				["ext_agent_host_id", hostId],
			]);
		},
	);

	it("appends no client drop when the client a refresh is refused for is already dropped", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const late = Promise.withResolvers<void>();
		f.front.answerNext({ ...tokenAnswer({ error: "invalid_client" }, 401), after: late.promise });
		const from = f.front.requests.length;
		const work = useToken(f, s);
		await requested(f, from);
		expect(f.dropClient(s.instance, s.clientId)).toBe(true);
		late.resolve();
		await refusal(f, work, "INVALID_CLIENT");
		expect(credentialEvents(f).map((event) => event.action)).toEqual([
			"ai.credential.refresh_refused",
		]);
		expect(f.row(s.instance)).toMatchObject({ signIn: "reauth-required", clientId: null });
	});

	it("keeps the tokens unused after an incomplete answer, and revokes its stray token at once", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		f.fake.enqueueTokenAnswer({ change: "no-access-token" });
		await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		expect(f.vault.peek(s.reference)?.status).toBe("refreshing");
		expect(storedValue(f, s.reference).tokens?.refreshToken).toBe(s.refreshToken);
		await f.credentials.settled();
		const stray = f.fake.issued().refreshTokens.at(-1) ?? "";
		expect(stray).not.toBe(s.refreshToken);
		expect(revokeForms(f).map((form) => form.get("token"))).toEqual([stray]);
		expect(JSON.stringify(f.vault.rows())).not.toContain(stray);
		const from = f.front.requests.length;
		await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		expect(f.front.requests.length).toBe(from);
		await disconnect(f, s.instance);
		for (const token of f.fake.issued().refreshTokens)
			expect(f.fake.refreshGrant(token)?.state).toBe("revoked");
	});

	it("sends nothing without stored endpoints", async () => {
		const f = await hub();
		const s = await signedIn(f);
		f.store.write((tx) =>
			tx.run("UPDATE main.siwc_endpoints SET token_endpoint = ? WHERE singleton = 1", [
				"https://auth.openai.com/a/../token",
			]),
		);
		expect(f.store.read((db) => readSiwcEndpoints(db))).toBeUndefined();
		dueNow(f, s.reference);
		const from = f.front.requests.length;
		await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		expect(f.row(s.instance)?.signIn).toBe("reauth-required");
		expect(await disconnect(f, s.instance)).toEqual(UNCONFIRMED);
		expect(f.front.requests.length).toBe(from);
		expect(f.vault.peek(s.reference)).toMatchObject({ status: "disconnected", value: null });
		expect(f.row(s.instance)).toMatchObject({ notice: "revoke-unconfirmed", credential: null });
	});

	it("sends nothing and asks for a new sign-in when the stored token endpoint is the authorization endpoint", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const refused = f.endpoints.authorization;
		f.store.write((tx) =>
			tx.run("UPDATE main.siwc_endpoints SET token_endpoint = ? WHERE singleton = 1", [refused]),
		);
		expect(f.store.read((db) => readSiwcEndpoints(db))).toBeUndefined();
		dueNow(f, s.reference);
		const before = JSON.stringify(storedValue(f, s.reference));
		const from = f.front.requests.length;
		await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		expect(f.front.requests.length).toBe(from);
		expect(f.vault.peek(s.reference)?.status).toBe("refreshing");
		expect(JSON.stringify(storedValue(f, s.reference))).toBe(before);
		expect(f.row(s.instance)?.signIn).toBe("reauth-required");
		expect(credentialEvents(f).map((event) => event.action)).toEqual([
			"ai.credential.refresh_refused",
		]);
	});

	it.each([
		["refused as unusable", tokenAnswer({ error: "invalid_grant" }, 400)],
		["refused for its client", tokenAnswer({ error: "invalid_client" }, 401)],
		["a drop after send", { hold: true }],
	])(
		"changes nothing when a sign-in replaces the credential before a held answer comes (%s)",
		async (_name, answer) => {
			const f = await hub();
			const s = await signedIn(f);
			dueNow(f, s.reference);
			const held = Promise.withResolvers<void>();
			f.front.answerNext({ ...answer, after: held.promise });
			const from = f.front.requests.length;
			const work = useToken(f, s);
			await requested(f, from);
			const again = await grant(f, { instance: s.instance, client: s.clientId });
			await failure(work);
			await until(() => f.front.open() === 0);
			held.resolve();
			await sleep(50);
			await f.credentials.settled();
			expect(again.reference).toBe(s.reference);
			expect(f.row(s.instance)).toMatchObject({
				signIn: "signed-in",
				clientId: s.clientId,
				refreshUnanswered: false,
			});
			expect(storedValue(f, s.reference).tokens?.accessToken).toBe(again.accessToken);
			expect(credentialEvents(f)).toEqual([]);
		},
	);

	// The answer's arrival reads the wall clock, then the vault's check right before its save.
	const arriving = (f: Fixture, replace: () => void): void => f.clock.onNextWall(replace);
	const saving = (f: Fixture, replace: () => void): void =>
		f.clock.onNextWall(() => f.clock.onNextWall(replace));
	const other = { client: "oaiapp_DYTEST_other", subject: "user-DYTEST-other" };
	it.each([
		["the same client and account", "arrives", arriving, "complete", {}, 0],
		["the same client and account", "is saved", saving, "complete", {}, 0],
		["the same client and account", "arrives incomplete", arriving, "incomplete", {}, 0],
		["another client", "arrives", arriving, "complete", { client: other.client }, 1],
		["another client", "is saved", saving, "complete", { client: other.client }, 1],
		["another client", "arrives incomplete", arriving, "incomplete", { client: other.client }, 1],
		["another account", "arrives", arriving, "complete", { subject: other.subject }, 1],
		["another account", "is saved", saving, "complete", { subject: other.subject }, 1],
		[
			"another account",
			"arrives incomplete",
			arriving,
			"incomplete",
			{ subject: other.subject },
			1,
		],
	] as const)(
		"keeps a sign-in of %s that replaces the credential as a refresh's answer %s, and revokes the unsaved token only when it can't end that sign-in",
		async (_whose, _when, hook, body, change, revocations) => {
			const f = await hub();
			const s = await signedIn(f);
			dueNow(f, s.reference);
			const minted = f.fake.issueTokens(s.clientId);
			const late = Promise.withResolvers<void>();
			f.front.answerNext({
				...tokenAnswer({
					...(body === "complete" && { access_token: minted.accessToken }),
					refresh_token: minted.refreshToken,
					token_type: "Bearer",
					expires_in: 3_600,
					scope: SIWC_SCOPES.join(" "),
				}),
				after: late.promise,
			});
			const from = f.front.requests.length;
			const work = useToken(f, s);
			await requested(f, from);
			const now = f.clock.wallMs();
			const replacing = { accessToken: canary("at"), refreshToken: canary("rt") };
			const { client = s.clientId, subject = s.row.subject }: Partial<typeof other> = change;
			hook(f, () =>
				f.store.write((tx) => {
					f.credentials.tokenSink.keep(tx, {
						instance: s.instance,
						clientId: client,
						credential: s.reference,
						idTokenHint: s.hint,
						actor: CLI_ACTOR,
						tokens: {
							...replacing,
							scopes: [...SIWC_SCOPES],
							expiresAt: now + HOUR,
							earliestRefreshAt: null,
							savedAt: now,
						},
					});
					tx.run(
						"UPDATE main.siwc_registrations SET client_id = ?, subject = ? WHERE instance_id = ?",
						[client, subject, s.instance],
					);
				}),
			);
			late.resolve();
			await refusal(f, work, body === "complete" ? "UNAVAILABLE" : "REAUTH_REQUIRED");
			await f.credentials.settled();
			const rotated = minted.refreshToken ?? "";
			expect(revokeForms(f, from).map((form) => form.get("token"))).toEqual(
				[rotated].slice(0, revocations),
			);
			expect(f.fake.refreshGrant(rotated)?.state).toBe(revocations === 0 ? "current" : "revoked");
			expect(f.row(s.instance)).toEqual({ ...s.row, clientId: client, subject });
			expect(await useToken(f, s)).toBe(replacing.accessToken);
			expect(credentialEvents(f)).toEqual([]);
		},
	);

	it("leaves an unsaved rotated token alone while another instance keeps a sign-in of its client and account", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const kept = await signedIn(f, { client: s.clientId });
		const from = f.front.requests.length;
		f.vault.failSave = 1;
		await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		await f.credentials.settled();
		expect(revokeForms(f, from)).toEqual([]);
		expect(f.row(s.instance)).toMatchObject({ signIn: "reauth-required", refreshUnanswered: true });
		expect(f.row(kept.instance)).toEqual(kept.row);
		expect(await useToken(f, kept)).toBe(kept.accessToken);
	});

	it("skips a late refusal after a disconnect, and a plan-usage write after a replacing sign-in", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const late = Promise.withResolvers<void>();
		f.front.answerNext({ ...tokenAnswer({ error: "invalid_client" }, 401), after: late.promise });
		const from = f.front.requests.length;
		const work = useToken(f, s);
		await requested(f, from);
		const run = await startDisconnect(f, s.instance);
		f.clock.advance(15_000);
		await failure(work);
		expect(await run.done).toEqual(UNCONFIRMED);
		late.resolve();
		await sleep(50);
		expect(f.row(s.instance)).toMatchObject({ signIn: "signed-out", clientId: s.clientId });
		expect(credentialEvents(f).map((event) => event.action)).not.toContain(SIWC_CLIENT_DROPPED);

		const p = await signedIn(f);
		dueNow(f, p.reference);
		f.fake.enqueueTokenAnswer({ change: "narrow-scopes" });
		const hold = f.vault.holdNext("use");
		const narrowed = useToken(f, p);
		await hold.reached;
		// The replacement ends the held use, whose late write is still to come.
		await grant(f, { instance: p.instance, client: p.clientId });
		await refusal(f, narrowed, "UNAVAILABLE");
		hold.release();
		await sleep(5);
		expect(f.row(p.instance)?.planUsage).toBe("on");
		expect(credentialEvents(f).map((event) => event.action)).not.toContain(
			"ai.credential.plan_usage_off",
		);
	});

	it("skips the plan-usage write when the caller cancels before a narrowed use (the guard's signal check)", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		f.fake.enqueueTokenAnswer({ change: "narrow-scopes" });
		const hold = f.vault.holdNext("use");
		const caller = new AbortController();
		const work = failure(useToken(f, s, async (bearer) => bearer, caller.signal));
		await hold.reached;
		caller.abort(new Error("DYTEST caller"));
		hold.release();
		await work;
		await f.credentials.settled();
		expect(storedValue(f, s.reference).tokens?.scopes).not.toContain(SIWC_PLAN_SCOPE);
		expect(f.row(s.instance)?.planUsage).toBe("on");
		expect(credentialEvents(f)).toEqual([]);
	});

	it.each([
		[
			"the namespace stops naming the credential (the guard's namespace check)",
			(f: Fixture, s: Signed) => {
				f.state(s.instance, { signIn: "signed-out", credential: null });
				return { signIn: "signed-out", clientId: s.clientId };
			},
		],
		[
			"the vault row goes (the guard's currency check)",
			(f: Fixture, s: Signed) => {
				expect(f.vault.dropNonBuiltinRows()).toBe(1);
				return { signIn: "signed-in", clientId: s.clientId };
			},
		],
	])("skips the client drop when %s while the refusal is held", async (_name, change) => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const late = Promise.withResolvers<void>();
		f.front.answerNext({ ...tokenAnswer({ error: "invalid_client" }, 401), after: late.promise });
		const from = f.front.requests.length;
		const work = failure(useToken(f, s));
		await requested(f, from);
		const expected = change(f, s);
		late.resolve();
		await work;
		await f.credentials.settled();
		expect(f.row(s.instance)).toMatchObject(expected);
		expect(credentialEvents(f)).toEqual([]);
	});
});

describe("restart and restore", () => {
	it("sends nothing at a restart, then one refresh to the stored token endpoint", async () => {
		const f = await hub();
		const s = await signedIn(f);
		f.clock.advance(2 * HOUR);
		const rows = f.store.read((db) => db.all("SELECT * FROM main.siwc_registrations"));
		const tokenRequests = f.fake.tokenRequests().length;
		const from = f.front.requests.length;
		await f.restart();
		expect(f.fake.tokenRequests()).toHaveLength(tokenRequests);
		expect(f.fake.revocations()).toEqual([]);
		expect(f.front.requests.length).toBe(from);
		expect(f.store.read((db) => db.all("SELECT * FROM main.siwc_registrations"))).toEqual(rows);
		await useToken(f, s);
		expect(f.front.requests.slice(from).map((entry) => entry.target)).toEqual([tokenPath]);
	});

	it("refuses before any request in each state, with its status and recovery", async () => {
		const f = await hub();
		let used = 0;
		const use = async (): Promise<string> => {
			used += 1;
			return "";
		};
		const from = f.front.requests.length;
		const none = f.addInstance();
		await refusal(f, useToken(f, { instance: none, reference: ulid() }, use), "REAUTH_REQUIRED");
		const signedOut = await signedIn(f);
		f.state(signedOut.instance, { signIn: "signed-out" });
		await refusal(f, useToken(f, signedOut, use), "REAUTH_REQUIRED");
		f.state(signedOut.instance, { notice: "restored" });
		await refusal(f, useToken(f, signedOut, use), "REAUTH_REQUIRED");
		const declined = await signedIn(f, { tokens: false });
		expect(f.row(declined.instance)?.signIn).toBe("declined");
		await refusal(f, useToken(f, declined, use), "PLAN_USAGE_DISABLED");
		const planOff = await signedIn(f);
		f.state(planOff.instance, { planUsage: "off" });
		await refusal(f, useToken(f, planOff, use), "PLAN_USAGE_DISABLED");
		const reauth = await signedIn(f);
		f.state(reauth.instance, { signIn: "reauth-required" });
		await refusal(f, useToken(f, reauth, use), "REAUTH_REQUIRED");
		const dropped = await signedIn(f);
		f.dropClient(dropped.instance, dropped.clientId);
		await refusal(f, useToken(f, dropped, use), "INVALID_CLIENT");
		const stale = await signedIn(f);
		await refusal(
			f,
			useToken(f, { instance: stale.instance, reference: ulid() }, use),
			"REAUTH_REQUIRED",
		);
		const owned = await signedIn(f);
		const malformed: unknown[] = [
			{ ownerKind: "account", ownerId: owned.instance, kind: "siwc" },
			{ ownerKind: "provider", ownerId: owned.instance, kind: "gmail-oauth" },
			{ ...bindingOf(owned.instance), extra: true },
			new Proxy(bindingOf(owned.instance), {}),
			Object.defineProperty({ ownerKind: "provider", kind: "siwc" }, "ownerId", {
				get: () => owned.instance,
				enumerable: true,
			}),
		];
		for (const binding of malformed)
			await refusal(
				f,
				f.net(() => f.credentials.token(owned.reference, binding as never, signal(), use)),
				"REAUTH_REQUIRED",
			);
		const sent = f.front.requests.length;
		expect(sent - from).toBe(7);
		const temporary = await signedIn(f);
		dueNow(f, temporary.reference);
		const unsent = f.front.net(
			() => f.credentials.token(temporary.reference, bindingOf(temporary.instance), signal(), use),
			new Error("DYTEST no route"),
		);
		await refusal(f, unsent, "UNAVAILABLE");
		const racing = await signedIn(f);
		dueNow(f, racing.reference);
		const hold = f.vault.holdNext("exchange");
		const raced = useToken(f, racing, use);
		await hold.reached;
		const reads = f.vault.calls.get("withRevocableCredential") ?? 0;
		const run = await startDisconnect(f, racing.instance);
		await until(() => (f.vault.calls.get("withRevocableCredential") ?? 0) > reads);
		await refusal(f, useToken(f, racing, use), "REAUTH_REQUIRED");
		hold.release();
		await refusal(f, raced, "REAUTH_REQUIRED");
		expect(await run.done).toEqual(CONFIRMED);
		expect(refreshes(f).map((entry) => entry.status)).toEqual([400]);
		expect(used).toBe(0);
	});

	it("records an interrupted refresh after a restart, and keeps a refused one as it is", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const quiet = await signedIn(f);
		dueNow(f, s.reference);
		f.front.answerNext({ hold: true }, { hold: true });
		const from = f.front.requests.length;
		const work = failure(useToken(f, s));
		const unused = failure(useToken(f, quiet));
		await until(() => f.front.requests.length >= from + 2);
		await f.reopen();
		f.compose();
		await Promise.all([work, unused]);
		for (const kept of [s, quiet]) {
			expect(f.vault.peek(kept.reference)?.status).toBe("refreshing");
			expect(f.row(kept.instance)?.signIn).toBe("signed-in");
		}
		const sent = f.front.requests.length;
		await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		expect(f.front.requests.length).toBe(sent);
		expect(f.row(s.instance)).toMatchObject({ signIn: "reauth-required", refreshUnanswered: true });
		expect(credentialEvents(f).map((event) => event.action)).toEqual([
			"ai.credential.refresh_interrupted",
		]);
		expect(await disconnect(f, s.instance)).toEqual(UNCONFIRMED);
		expect(revokeForms(f, sent)[0]?.get("token")).toBe(s.refreshToken);
		const next = f.front.requests.length;
		expect(await disconnect(f, quiet.instance)).toEqual(UNCONFIRMED);
		expect(revokeForms(f, next)[0]?.get("token")).toBe(quiet.refreshToken);
		cleared(f, quiet.reference);

		const refused = await signedIn(f);
		dueNow(f, refused.reference);
		f.fake.enqueueTokenError({ error: "invalid_grant", grantType: "refresh_token" });
		await refusal(f, useToken(f, refused), "REAUTH_REQUIRED");
		const row = f.row(refused.instance);
		await f.restart();
		expect(f.row(refused.instance)).toEqual(row);
		expect(f.vault.peek(refused.reference)?.status).toBe("refreshing");
	});

	it("applies the restore rule when a vault row goes while the store stays open", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const other = await signedIn(f);
		const third = await signedIn(f);
		const hinted = await signedIn(f);
		const removed = await signedIn(f);
		const gmail = {
			ownerKind: "account" as const,
			ownerId: ulid(),
			kind: "gmail-oauth" as const,
		};
		const kept = f.store.write((tx) =>
			f.vault.createInTransaction(tx, gmail, {
				kind: "gmail-oauth",
				accessToken: canary("gat"),
				refreshToken: canary("grt"),
				expiresAt: SIWC_FIXTURE_START + HOUR,
			}),
		);
		expect(f.vault.dropNonBuiltinRows()).toBe(5);
		expect(f.vault.peek(kept)?.status).toBe("active");
		const from = f.front.requests.length;
		await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		const restored = {
			signIn: "signed-out",
			notice: "restored",
			credential: null,
			refreshUnanswered: false,
		};
		expect(f.row(s.instance)).toMatchObject(restored);
		await f.net(() => f.credentials.reconcile(other.instance, signal()));
		expect(f.row(other.instance)).toMatchObject(restored);
		expect(await disconnect(f, third.instance)).toEqual(NONE);
		expect(f.row(third.instance)).toMatchObject(restored);
		expect(await f.net(() => f.credentials.signInHint(hinted.instance, signal()))).toBeNull();
		expect(await remove(f, removed.instance)).toBeNull();
		expect(f.row(removed.instance)).toBeUndefined();
		expect(f.front.requests.length).toBe(from);
		const again = await grant(f, { instance: s.instance, client: s.clientId });
		expect(again.reference).not.toBe(s.reference);
		expect(f.row(s.instance)).toMatchObject({ signIn: "signed-in", notice: null });
	});

	it("reconciles only an instance whose vault row holds nothing", async () => {
		const f = await hub();
		const live = await signedIn(f);
		const kept = await signedIn(f);
		dueNow(f, kept.reference);
		f.fake.enqueueTokenError({ error: "invalid_grant", grantType: "refresh_token" });
		await refusal(f, useToken(f, kept), "REAUTH_REQUIRED");
		const emptied = await signedIn(f);
		f.store.write((tx) =>
			f.vault.invalidateInTransaction(tx, emptied.reference, bindingOf(emptied.instance), "revoke"),
		);
		const events = credentialEvents(f).length;
		const from = f.front.requests.length;
		for (const held of [live, kept]) {
			const row = f.row(held.instance);
			const stored = f.vault.peek(held.reference);
			await f.net(() => f.credentials.reconcile(held.instance, signal()));
			expect(f.row(held.instance)).toEqual(row);
			expect(f.vault.peek(held.reference)).toEqual(stored);
		}
		expect(credentialEvents(f)).toHaveLength(events);
		await f.net(() => f.credentials.reconcile(emptied.instance, signal()));
		expect(f.row(emptied.instance)).toMatchObject({
			signIn: "signed-out",
			notice: "revoke-unconfirmed",
			credential: null,
			refreshUnanswered: false,
		});
		const added = credentialEvents(f).slice(events);
		expect(added.map((event) => [event.action, event.actor, event.refs])).toEqual([
			[
				"ai.credential.tokens_lost",
				{ kind: "hub", id: null },
				{ provider: emptied.instance, credential: emptied.reference },
			],
		]);
		expect(f.front.requests.length).toBe(from);
	});
});

describe("revocation", () => {
	it.each(["invalid_grant", "invalid_refresh_token", "refresh_token_invalidated"] as const)(
		"confirms a revocation the probe sees refused with %s",
		async (code) => {
			const f = await hub({ revokedRefreshError: code });
			const s = await signedIn(f);
			const hostId = f.store.read((db) => readSiwcHostId(db));
			const endpoints = f.store.read((db) => readSiwcEndpoints(db));
			const before = f.row(s.instance);
			const from = f.front.requests.length;
			const asked = op(s.instance);
			expect(await disconnect(f, s.instance, { op: asked })).toEqual(CONFIRMED);
			const revokes = revokeForms(f, from);
			expect(revokes).toHaveLength(1);
			expect([...(revokes[0]?.entries() ?? [])]).toEqual([
				["token", s.refreshToken],
				["token_type_hint", "refresh_token"],
				["client_id", s.clientId],
			]);
			expect(probeForms(f, from).map((form) => form.get("refresh_token"))).toEqual([
				s.refreshToken,
			]);
			expect(f.fake.tokenRequests().at(-1)?.error).toBe(code);
			const done = actions(f);
			const confirmed = done.indexOf("ai.credential.revocation_confirmed");
			expect(confirmed).toBeGreaterThan(-1);
			expect(confirmed).toBeLessThan(done.indexOf("credential.disconnected"));
			expect(credentialEvents(f)[0]).toMatchObject({
				actor: { kind: "cli", id: null },
				refs: { provider: s.instance, credential: s.reference, op: asked.id },
			});
			expect(f.vault.peek(s.reference)).toMatchObject({ status: "disconnected", value: null });
			expect(f.row(s.instance)).toEqual({
				...before,
				signIn: "signed-out",
				planUsage: "off",
				notice: null,
				credential: null,
				refreshUnanswered: false,
			});
			expect(f.store.read((db) => readSiwcHostId(db))).toBe(hostId);
			expect(f.store.read((db) => readSiwcEndpoints(db))).toEqual(endpoints);
		},
	);

	const refusedRevokes: [string, (f: Fixture) => void][] = [
		["429", (f) => f.fake.faults.add({ kind: "rate-limit", retryAfter: 1, path: revokePath })],
		["204", (f) => f.front.answerNext({ status: 204 })],
	];
	it.each(refusedRevokes)(
		"gives a revoke answered %s one attempt and no probe",
		async (_name, answer) => {
			const f = await hub();
			const s = await signedIn(f);
			answer(f);
			const from = f.front.requests.length;
			expect(await disconnect(f, s.instance)).toEqual(UNCONFIRMED);
			expect(f.front.requests.slice(from).map((entry) => entry.target)).toEqual([revokePath]);
		},
	);

	async function retried(f: Fixture, from: number, done: Promise<AdminOpResult>) {
		await until(() => revokeForms(f, from).length === 1 && f.clock.waits.includes(1_000));
		f.clock.advance(1_000);
		await until(() => revokeForms(f, from).length === 2 && f.clock.waits.includes(2_000));
		f.clock.advance(2_000);
		return done;
	}

	it.each([
		["503", { kind: "server-error", status: 503 }],
		["500", { kind: "server-error", status: 500 }],
		["with no answer", { kind: "drop" }],
	] as const)(
		"gives a revoke answered %s three attempts, a second and two apart, and no probe",
		async (_name, fault) => {
			const f = await hub();
			const s = await signedIn(f);
			f.fake.faults.add({ ...fault, path: revokePath, times: 3 });
			const from = f.front.requests.length;
			const run = await startDisconnect(f, s.instance);
			expect(await retried(f, from, run.done)).toEqual(UNCONFIRMED);
			cleared(f, s.reference);
			expect(f.front.requests.slice(from).map((entry) => entry.target)).toEqual([
				revokePath,
				revokePath,
				revokePath,
			]);
			const waits = f.clock.waits.filter((ms) => ms < 15_000);
			expect(waits).toEqual([1_000, 2_000]);
		},
	);

	it.each([
		["gzip-encoded", { "content-encoding": "gzip" }, "DYTEST"],
		["over the size cap", {}, "x".repeat(65_537)],
	] as const)(
		"gives a revoke answered 503 with a body the transport refuses (%s) three attempts, and no probe",
		async (_name, headers, body) => {
			const f = await hub();
			const s = await signedIn(f);
			const answer = { status: 503, headers, body };
			f.front.answerNext(answer, answer, answer);
			const from = f.front.requests.length;
			const run = await startDisconnect(f, s.instance);
			let ended = false;
			void run.done.then(() => {
				ended = true;
			});
			await until(() => ended || f.clock.waits.includes(1_000));
			expect(f.clock.waits).toContain(1_000);
			expect(await retried(f, from, run.done)).toEqual(UNCONFIRMED);
			cleared(f, s.reference);
			expect(revokeForms(f, from)).toHaveLength(3);
			expect(probeForms(f, from)).toHaveLength(0);
		},
	);

	it("retries a redirecting revocation endpoint as no answer and never follows it", async () => {
		const f = await hub();
		const s = await signedIn(f);
		f.fake.enqueueRedirect({
			path: revokePath,
			status: 307,
			location: "https://elsewhere.draftyak.example/revoke",
			times: 3,
		});
		const from = f.front.requests.length;
		const run = await startDisconnect(f, s.instance);
		expect(await retried(f, from, run.done)).toEqual(UNCONFIRMED);
		cleared(f, s.reference);
		expect(f.front.requests.slice(from).map((entry) => entry.target)).toEqual([
			revokePath,
			revokePath,
			revokePath,
		]);
		expect(new Set(f.front.resolved)).toEqual(new Set(["auth.openai.com"]));
	});

	it("revokes what a working probe returns at once, and the presented token again", async () => {
		const f = await hub();
		const s = await signedIn(f);
		f.fake.enqueueRevocation({ kind: "ok-without-revoking" });
		const from = f.front.requests.length;
		expect(await disconnect(f, s.instance)).toEqual(UNCONFIRMED);
		cleared(f, s.reference);
		await f.credentials.settled();
		const returned = f.fake.issued().refreshTokens.at(-1) ?? "";
		const access = f.fake.issued().accessTokens.at(-1) ?? "";
		expect(revokeForms(f, from).map((form) => form.get("token"))).toContain(returned);
		expect(f.fake.refreshGrant(returned)?.state).toBe("revoked");
		const later = f.front.requests.slice(from).map((entry) => Buffer.from(entry.body).toString());
		expect(later.filter((body) => body.includes(returned))).toHaveLength(1);
		expect(later.some((body) => body.includes(access))).toBe(false);
		expect(JSON.stringify(f.vault.rows())).not.toContain(returned);

		const t = await signedIn(f);
		f.fake.enqueueRevocation({ kind: "ok-without-revoking" });
		f.fake.enqueueTokenAnswer({ change: "no-refresh-token" });
		const next = f.front.requests.length;
		expect(await disconnect(f, t.instance)).toEqual(UNCONFIRMED);
		cleared(f, t.reference);
		expect(revokeForms(f, next).map((form) => form.get("token"))).toEqual([
			t.refreshToken,
			t.refreshToken,
		]);
		expect(f.fake.refreshGrant(t.refreshToken ?? "")?.state).toBe("revoked");
	});

	it("revokes an incomplete probe's stray token at once, and the presented token again", async () => {
		const f = await hub();
		const s = await signedIn(f);
		f.fake.enqueueRevocation({ kind: "ok-without-revoking" });
		f.fake.enqueueTokenAnswer({ change: "no-access-token" });
		const from = f.front.requests.length;
		expect(await disconnect(f, s.instance)).toEqual(UNCONFIRMED);
		cleared(f, s.reference);
		await f.credentials.settled();
		const stray = f.fake.issued().refreshTokens.at(-1) ?? "";
		const tokens = revokeForms(f, from).map((form) => form.get("token"));
		expect(tokens).toContain(stray);
		expect(tokens.filter((token) => token === s.refreshToken)).toHaveLength(2);
		for (const token of f.fake.issued().refreshTokens)
			expect(f.fake.refreshGrant(token)?.state).toBe("revoked");
	});

	it.each([
		["429", { kind: "rate-limit", retryAfter: 1 }],
		["503", { kind: "server-error", status: 503 }],
		["nothing", { kind: "drop" }],
	] as const)(
		"probes once with no retry when the probe gets %s, then revokes again",
		async (_name, fault) => {
			const f = await hub();
			const s = await signedIn(f);
			f.fake.enqueueRevocation({ kind: "ok-without-revoking" });
			f.fake.faults.add({ ...fault, path: tokenPath });
			const from = f.front.requests.length;
			expect(await disconnect(f, s.instance)).toEqual(UNCONFIRMED);
			cleared(f, s.reference);
			expect(probeForms(f, from)).toHaveLength(1);
			expect(revokeForms(f, from).map((form) => form.get("token"))).toEqual([
				s.refreshToken,
				s.refreshToken,
			]);
		},
	);

	it.each(["refresh_token_reused", "refresh_token_expired"] as const)(
		"leaves a revocation unconfirmed when the probe is refused with %s",
		async (error) => {
			const f = await hub();
			const s = await signedIn(f);
			f.fake.enqueueRevocation({ kind: "ok-without-revoking" });
			f.fake.enqueueTokenError({ error, grantType: "refresh_token" });
			const from = f.front.requests.length;
			expect(await disconnect(f, s.instance)).toEqual(UNCONFIRMED);
			cleared(f, s.reference);
			expect(probeForms(f, from)).toHaveLength(1);
			expect(revokeForms(f, from)).toHaveLength(1);
		},
	);

	it("clears the tokens and records the notice on unconfirmed paths, until a sign-in clears it", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const hostId = f.store.read((db) => readSiwcHostId(db));
		f.fake.faults.add({ kind: "rate-limit", retryAfter: 1, path: revokePath });
		const result = await disconnect(f, s.instance);
		expect(result).toEqual(UNCONFIRMED);
		expect(result.notices[0]).toContain("Settings > Security and login > Sign in with ChatGPT");
		expect(f.vault.peek(s.reference)).toMatchObject({ status: "disconnected", value: null });
		expect(f.row(s.instance)).toMatchObject({
			signIn: "signed-out",
			notice: "revoke-unconfirmed",
			clientId: s.clientId,
		});
		expect(f.store.read((db) => readSiwcHostId(db))).toBe(hostId);
		expect(await disconnect(f, s.instance)).toEqual(UNCONFIRMED);
		expect(f.row(s.instance)?.notice).toBe("revoke-unconfirmed");
		await grant(f, { instance: s.instance, client: s.clientId });
		expect(f.row(s.instance)?.notice).toBeNull();
		const kept = await signedIn(f);
		f.vault.failDeletion = true;
		f.fake.faults.add({ kind: "rate-limit", retryAfter: 1, path: revokePath });
		expect(await disconnect(f, kept.instance)).toEqual(UNCONFIRMED);
		expect(f.row(kept.instance)).toMatchObject({
			notice: "revoke-unconfirmed",
			credential: kept.reference,
		});
		f.vault.failDeletion = false;
		expect(await disconnect(f, kept.instance)).toEqual(CONFIRMED);
		expect(f.row(kept.instance)).toMatchObject({ notice: null, credential: null });
	});

	it("revokes kept tokens after a refused refresh, and drops a client the revoke or the probe refuses", async () => {
		const f = await hub();
		const unusable = await signedIn(f);
		dueNow(f, unusable.reference);
		f.fake.enqueueTokenError({ error: "invalid_grant", grantType: "refresh_token" });
		await refusal(f, useToken(f, unusable), "REAUTH_REQUIRED");
		let from = f.front.requests.length;
		expect(await disconnect(f, unusable.instance)).toEqual(UNCONFIRMED);
		cleared(f, unusable.reference);
		expect(revokeForms(f, from)[0]?.get("token")).toBe(unusable.refreshToken);
		expect(f.fake.tokenRequests().at(-1)?.error).toBe("invalid_grant");

		const refused = await signedIn(f);
		const hostId = f.store.read((db) => readSiwcHostId(db));
		dueNow(f, refused.reference);
		f.fake.enqueueTokenError({ error: "invalid_client" });
		await refusal(f, useToken(f, refused), "INVALID_CLIENT");
		from = f.front.requests.length;
		expect(await disconnect(f, refused.instance)).toEqual(UNCONFIRMED);
		cleared(f, refused.reference);
		expect(revokeForms(f, from)[0]?.get("client_id")).toBe(refused.clientId);
		expect(f.row(refused.instance)).toMatchObject({ clientId: null, signIn: "signed-out" });
		expect(f.store.read((db) => readSiwcHostId(db))).toBe(hostId);

		const drops = (instance: string) =>
			credentialEvents(f).filter(
				(event) => event.action === SIWC_CLIENT_DROPPED && event.refs.provider === instance,
			);
		const probed = await signedIn(f);
		f.fake.enqueueTokenError({ error: "invalid_client", grantType: "refresh_token" });
		const asked = op(probed.instance);
		expect(await disconnect(f, probed.instance, { op: asked })).toEqual(UNCONFIRMED);
		cleared(f, probed.reference);
		expect(drops(probed.instance).map((event) => event.refs)).toEqual([
			{ provider: probed.instance, credential: probed.reference, op: asked.id },
		]);
		expect(f.row(probed.instance)?.clientId).toBeNull();

		const revoked = await signedIn(f);
		f.front.answerNext(tokenAnswer({ error: "invalid_client" }, 401));
		const byRevoke = op(revoked.instance);
		from = f.front.requests.length;
		expect(await disconnect(f, revoked.instance, { op: byRevoke })).toEqual(UNCONFIRMED);
		cleared(f, revoked.reference);
		expect(f.front.requests.slice(from).map((entry) => entry.target)).toEqual([revokePath]);
		expect(drops(revoked.instance).map((event) => event.refs)).toEqual([
			{ provider: revoked.instance, credential: revoked.reference, op: byRevoke.id },
		]);
		expect(f.row(revoked.instance)?.clientId).toBeNull();
		expect(f.store.read((db) => readSiwcHostId(db))).toBe(hostId);

		const unused = await signedIn(f);
		expect(f.dropClient(unused.instance, unused.clientId)).toBe(true);
		expect(f.vault.peek(unused.reference)?.status).toBe("active");
		from = f.front.requests.length;
		expect(await disconnect(f, unused.instance)).toEqual(UNCONFIRMED);
		expect(probeForms(f, from)).toHaveLength(1);
		expect(f.fake.tokenRequests().at(-1)?.error).toBe("invalid_grant");
	});

	it("leaves a revocation unconfirmed after a refresh answer lost or cut off by close, until a refresh clears the mark", async () => {
		const f = await hub();
		const lost = await signedIn(f);
		dueNow(f, lost.reference);
		f.fake.faults.add({ kind: "drop", path: tokenPath });
		await refusal(f, useToken(f, lost), "UNAVAILABLE");
		expect(f.row(lost.instance)?.refreshUnanswered).toBe(true);
		const from = f.front.requests.length;
		expect(await disconnect(f, lost.instance)).toEqual(UNCONFIRMED);
		cleared(f, lost.reference);
		expect(f.row(lost.instance)?.refreshUnanswered).toBe(false);
		expect(revokeForms(f, from)).toHaveLength(1);
		expect(probeForms(f, from)).toHaveLength(1);

		const refreshed = await signedIn(f);
		dueNow(f, refreshed.reference);
		f.fake.faults.add({ kind: "drop", path: tokenPath });
		await refusal(f, useToken(f, refreshed), "UNAVAILABLE");
		expect(f.row(refreshed.instance)?.refreshUnanswered).toBe(true);
		await useToken(f, refreshed);
		expect(f.row(refreshed.instance)?.refreshUnanswered).toBe(false);
		expect(await disconnect(f, refreshed.instance)).toEqual(CONFIRMED);

		const cut = await signedIn(f);
		dueNow(f, cut.reference);
		f.front.answerNext({ hold: true });
		const sent = f.front.requests.length;
		const work = failure(useToken(f, cut));
		await requested(f, sent);
		await f.credentials.close();
		const error = await work;
		expect(f.refusals.has(error as Error)).toBe(true);
		expect((error as CredentialRefusal).code).toBe("UNAVAILABLE");
		expect(f.row(cut.instance)?.refreshUnanswered).toBe(true);
		await f.restart();
		const next = f.front.requests.length;
		expect(await disconnect(f, cut.instance)).toEqual(UNCONFIRMED);
		cleared(f, cut.reference);
		expect(revokeForms(f, next)).toHaveLength(1);
		expect(probeForms(f, next)).toHaveLength(1);
	});

	it("keeps the unanswered mark through a use after the wall clock steps back to the value's save", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		f.fake.faults.add({ kind: "drop", path: tokenPath });
		await refusal(f, useToken(f, s), "UNAVAILABLE");
		expect(f.row(s.instance)?.refreshUnanswered).toBe(true);
		// Back by the token's lifetime less 120 s, so the clock reads the kept value's own save time.
		f.clock.stepWall((storedValue(f, s.reference).tokens?.savedAt ?? 0) - f.clock.wallMs());
		const from = f.front.requests.length;
		expect(await useToken(f, s)).toBe(s.accessToken);
		expect(f.front.requests.length).toBe(from);
		expect(f.row(s.instance)?.refreshUnanswered).toBe(true);
		expect(await disconnect(f, s.instance)).toEqual(UNCONFIRMED);
		expect(revokeForms(f, from)).toHaveLength(1);
		expect(probeForms(f, from)).toHaveLength(1);
	});

	it("keeps the unanswered mark through a use of a value that isn't due", async () => {
		const f = await hub();
		const s = await signedIn(f);
		f.state(s.instance, { refreshUnanswered: true });
		const from = f.front.requests.length;
		expect(await useToken(f, s)).toBe(s.accessToken);
		expect(f.front.requests.length).toBe(from);
		expect(f.row(s.instance)?.refreshUnanswered).toBe(true);
		expect(await disconnect(f, s.instance)).toEqual(UNCONFIRMED);
		expect(revokeForms(f, from)).toHaveLength(1);
		expect(probeForms(f, from)).toHaveLength(1);
	});

	it("reports what is held when nothing is, and sends nothing for it", async () => {
		const f = await hub();
		const quiet = async (instance: string, expected: unknown): Promise<void> => {
			const from = f.front.requests.length;
			const rows = f.vault.rows();
			const row = f.row(instance);
			expect(await disconnect(f, instance)).toEqual(expected);
			expect(f.front.requests.length).toBe(from);
			if (expected === NONE) {
				expect(f.vault.rows()).toEqual(rows);
				expect(f.row(instance)).toEqual(row);
			}
		};
		await quiet(f.addInstance(), NONE);
		expect(f.row(f.addInstance())).toBeUndefined();
		const confirmed = await signedIn(f);
		expect(await disconnect(f, confirmed.instance)).toEqual(CONFIRMED);
		await quiet(confirmed.instance, NONE);
		expect(f.row(confirmed.instance)?.notice).toBeNull();
		const restored = await signedIn(f);
		f.vault.dropNonBuiltinRows();
		await f.reopen();
		f.compose();
		expect(f.row(restored.instance)?.notice).toBe("restored");
		await quiet(restored.instance, NONE);
		expect(f.row(restored.instance)?.notice).toBe("restored");
		const earlier = await signedIn(f);
		f.fake.faults.add({ kind: "rate-limit", retryAfter: 1, path: revokePath });
		expect(await disconnect(f, earlier.instance)).toEqual(UNCONFIRMED);
		await quiet(earlier.instance, UNCONFIRMED);
		expect(f.row(earlier.instance)?.notice).toBe("revoke-unconfirmed");
		const lost = await signedIn(f);
		f.store.write((tx) =>
			f.vault.invalidateInTransaction(tx, lost.reference, bindingOf(lost.instance), "revoke"),
		);
		expect(f.row(lost.instance)?.signIn).toBe("signed-in");
		await quiet(lost.instance, UNCONFIRMED);
		cleared(f, lost.reference);
		expect(f.row(lost.instance)).toMatchObject({
			signIn: "signed-out",
			notice: "revoke-unconfirmed",
			credential: null,
		});
		const declined = await signedIn(f, { tokens: false });
		await quiet(declined.instance, UNCONFIRMED);
		expect(f.vault.peek(declined.reference)).toMatchObject({ status: "disconnected", value: null });
		expect(f.row(declined.instance)).toMatchObject({
			signIn: "signed-out",
			notice: "revoke-unconfirmed",
			clientId: declined.clientId,
		});
		const emptied = await signedIn(f, { tokens: false });
		f.vault.dropNonBuiltinRows();
		await quiet(emptied.instance, UNCONFIRMED);
		expect(f.row(emptied.instance)).toMatchObject({
			signIn: "signed-out",
			notice: "revoke-unconfirmed",
			credential: null,
			clientId: emptied.clientId,
		});
	});

	it("records the outcome before the deletion, and a later disconnect completes it", async () => {
		const f = await hub();
		const s = await signedIn(f);
		f.vault.failDeletion = true;
		expect(await disconnect(f, s.instance)).toEqual(CONFIRMED);
		const done = actions(f);
		expect(done).toContain("ai.credential.revocation_confirmed");
		expect(done).not.toContain("credential.disconnected");
		expect(f.row(s.instance)).toMatchObject({
			signIn: "signed-out",
			notice: null,
			credential: s.reference,
		});
		expect(f.vault.peek(s.reference)?.status).toBe("active");
		const from = f.front.requests.length;
		await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		expect(f.front.requests.length).toBe(from);
		expect(f.row(s.instance)?.refreshUnanswered).toBe(false);
		f.vault.failDeletion = false;
		expect(await disconnect(f, s.instance)).toEqual(CONFIRMED);
		expect(revokeForms(f, from)).toHaveLength(1);
		expect(probeForms(f, from)).toHaveLength(1);
		expect(f.vault.peek(s.reference)).toMatchObject({ status: "disconnected", value: null });
		expect(f.row(s.instance)?.credential).toBeNull();
		const order = actions(f);
		expect(order.lastIndexOf("ai.credential.revocation_confirmed")).toBeLessThan(
			order.indexOf("credential.disconnected"),
		);

		const u = await signedIn(f);
		f.fake.faults.add({ kind: "rate-limit", retryAfter: 1, path: revokePath });
		expect(await disconnect(f, u.instance)).toEqual(UNCONFIRMED);
		const unconfirmed = actions(f);
		expect(unconfirmed.lastIndexOf("ai.credential.revocation_unconfirmed")).toBeLessThan(
			unconfirmed.lastIndexOf("credential.disconnected"),
		);

		const lost = await signedIn(f);
		dueNow(f, lost.reference);
		f.fake.faults.add({ kind: "drop", path: tokenPath });
		await refusal(f, useToken(f, lost), "UNAVAILABLE");
		expect(f.row(lost.instance)?.refreshUnanswered).toBe(true);
		f.vault.failDeletion = true;
		expect(await disconnect(f, lost.instance)).toEqual(UNCONFIRMED);
		expect(f.row(lost.instance)).toMatchObject({
			signIn: "signed-out",
			notice: "revoke-unconfirmed",
			credential: lost.reference,
			refreshUnanswered: true,
		});
		f.vault.failDeletion = false;
		const again = f.front.requests.length;
		expect(await disconnect(f, lost.instance)).toEqual(UNCONFIRMED);
		expect(revokeForms(f, again)).toHaveLength(1);
		expect(probeForms(f, again)).toHaveLength(1);
		cleared(f, lost.reference);
		expect(f.row(lost.instance)).toMatchObject({ credential: null, refreshUnanswered: false });
	});

	it.each([
		["confirmed", null, CONFIRMED],
		["unconfirmed", "revoke-unconfirmed", UNCONFIRMED],
	] as const)(
		"finishes at the next start, in one write, the deletion that failed after a %s disconnect",
		async (_name, notice, answer) => {
			const f = await hub();
			const s = await signedIn(f);
			const other = await signedIn(f);
			if (notice !== null)
				f.fake.faults.add({ kind: "rate-limit", retryAfter: 1, path: revokePath });
			f.vault.failDeletion = true;
			expect(await disconnect(f, s.instance)).toEqual(answer);
			f.vault.failDeletion = false;
			const row = f.row(s.instance);
			expect(row).toMatchObject({ signIn: "signed-out", notice, credential: s.reference });
			expect(storedValue(f, s.reference).tokens?.refreshToken).toBe(s.refreshToken);
			const recorded = f.auditEvents().length;
			const from = f.front.requests.length;
			await f.credentials.close();
			await f.reopen();
			f.events.length = 0;
			f.compose();
			expect(f.events).toEqual([
				"hasCredentialInTransaction",
				"invalidateInTransaction",
				"hasCredentialInTransaction",
				"write",
				"registerCredentialKind",
				"registerAdminOp",
			]);
			cleared(f, s.reference);
			expect(f.row(s.instance)).toEqual({ ...row, credential: null });
			expect(f.auditEvents().slice(recorded)).toMatchObject([
				{
					action: "credential.disconnected",
					actor: { kind: "hub", id: null },
					refs: { provider: s.instance, credential: s.reference },
				},
			]);
			expect(f.vault.peek(other.reference)?.status).toBe("active");
			expect(f.row(other.instance)).toEqual(other.row);
			expect(f.front.requests.length).toBe(from);
			const again = await grant(f, { instance: s.instance, client: s.clientId });
			expect(again.reference).not.toBe(s.reference);
			expect(await useToken(f, { ...s, reference: again.reference })).toBe(again.accessToken);
		},
	);

	it("refuses a use that waited behind a disconnect whose deletion fails", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const reads = (): number => f.vault.calls.get("withRevocableCredential") ?? 0;
		const before = reads();
		const lock = Promise.withResolvers<void>();
		const ahead = f.vault.withRevocableCredential(
			s.reference,
			bindingOf(s.instance),
			{ signal: signal() },
			() => lock.promise,
		);
		let used = false;
		// The use reads the value's times first. Its turn to use it comes after the disconnect's.
		const work = refusal(
			f,
			useToken(f, s, async () => {
				used = true;
				return "";
			}),
			"REAUTH_REQUIRED",
		);
		const run = await startDisconnect(f, s.instance);
		await until(() => reads() === before + 3);
		f.vault.failDeletion = true;
		lock.resolve();
		await ahead;
		expect(await run.done).toEqual(CONFIRMED);
		await work;
		expect(used).toBe(false);
		expect(f.vault.peek(s.reference)?.status).toBe("active");
	});

	it.each([
		[
			"a disconnect runs",
			"REAUTH_REQUIRED",
			async (f: Fixture, s: Signed) => {
				const answer = Promise.withResolvers<void>();
				f.front.answerNext({ status: 200, after: answer.promise });
				const from = f.front.requests.length;
				const run = await startDisconnect(f, s.instance);
				await requested(f, from);
				expect(f.row(s.instance)).toEqual(s.row);
				return async () => {
					answer.resolve();
					expect(await run.done).toEqual(UNCONFIRMED);
				};
			},
		],
		[
			"its row can't be read",
			"UNAVAILABLE",
			async (f: Fixture) => {
				f.store.failRead = true;
				return async () => expect(f.store.failRead).toBe(false);
			},
		],
	] as const)(
		"refuses a use that has the value but hasn't begun when %s",
		async (_name, code, begin) => {
			const f = await hub();
			const s = await signedIn(f);
			const hold = f.vault.holdNext("use");
			let used = false;
			const work = refusal(
				f,
				useToken(f, s, async () => {
					used = true;
					return "";
				}),
				code,
			);
			await hold.reached;
			const end = await begin(f, s);
			hold.release();
			await work;
			expect(used).toBe(false);
			await end();
		},
	);

	it("stops new uses before the revoke, and revokes at once what a refresh gets after a deletion", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const held = Promise.withResolvers<void>();
		f.front.answerNext({ status: 200, after: held.promise });
		const from = f.front.requests.length;
		const run = await startDisconnect(f, s.instance);
		await requested(f, from);
		const sent = f.front.requests.length;
		const refreshed = f.fake.tokenRequests().length;
		await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		expect(f.fake.tokenRequests()).toHaveLength(refreshed);
		const row = f.row(s.instance);
		const rows = f.vault.rows();
		await expect(grant(f, { instance: s.instance, client: s.clientId })).rejects.toThrow();
		expect(f.row(s.instance)).toEqual(row);
		expect(f.vault.rows()).toEqual(rows);
		await expect(f.net(() => f.credentials.signInHint(s.instance, signal()))).rejects.toThrow();
		// The refused keep's code exchange only: the keep sends nothing.
		await f.credentials.settled();
		expect(f.front.requests.slice(sent).map((entry) => entry.target)).toEqual([tokenPath]);
		expect(revokeForms(f, sent)).toEqual([]);
		held.resolve();
		expect(await run.done).toEqual(UNCONFIRMED);
		// What the probe returned is revoked beside the flow, and would take the next answer.
		await f.credentials.settled();

		const r = await signedIn(f);
		dueNow(f, r.reference);
		const minted = f.fake.issueTokens(r.clientId);
		const answer = Promise.withResolvers<void>();
		f.front.answerNext({
			...tokenAnswer({
				access_token: minted.accessToken,
				refresh_token: minted.refreshToken,
				token_type: "Bearer",
				expires_in: 3_600,
				scope: SIWC_SCOPES.join(" "),
			}),
			after: answer.promise,
		});
		const next = f.front.requests.length;
		const work = useToken(f, r);
		await requested(f, next);
		f.clock.onNextWall(() => {
			f.state(r.instance, { signIn: "signed-out", notice: null });
			f.store.write((tx) => {
				f.vault.invalidateInTransaction(
					tx,
					r.reference,
					bindingOf(r.instance),
					"disconnect",
					CLI_ACTOR,
				);
				recordSiwcState(tx, r.instance, { credential: null, refreshUnanswered: false });
			});
		});
		answer.resolve();
		await refusal(f, work, "REAUTH_REQUIRED");
		await f.credentials.settled();
		expect(f.vault.peek(r.reference)).toMatchObject({ status: "disconnected", value: null });
		expect(revokeForms(f, next).map((form) => form.get("token"))).toEqual([minted.refreshToken]);
		expect(f.fake.refreshGrant(minted.refreshToken ?? "")?.state).toBe("revoked");
	});

	it("leaves a running use of the held credential alone when a keep is refused", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const work = useToken(f, s, async (bearer) => {
			entered.resolve();
			await release.promise;
			return bearer;
		});
		await entered.promise;
		const held = Promise.withResolvers<void>();
		f.front.answerNext({ status: 200, after: held.promise });
		const from = f.front.requests.length;
		const run = await startDisconnect(f, s.instance);
		await requested(f, from);
		// The vault's replace ends running uses before it writes, which a rollback doesn't undo.
		await expect(grant(f, { instance: s.instance, client: s.clientId })).rejects.toThrow();
		const early = await within(failure(work), 50);
		release.resolve();
		expect(early).toBe("pending");
		expect(await work).toBe(s.accessToken);
		held.resolve();
		expect(await run.done).toEqual(UNCONFIRMED);
	});

	it("runs one flow for two disconnects, and refuses while a sign-in holds the instance", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const held = Promise.withResolvers<void>();
		f.front.answerNext({ status: 200, after: held.promise });
		const from = f.front.requests.length;
		const sameTick = Promise.all([startDisconnect(f, s.instance), startDisconnect(f, s.instance)]);
		const removal = remove(f, s.instance).catch((error: unknown) => error);
		const [first, second] = await sameTick;
		await requested(f, from);
		const third = await startDisconnect(f, s.instance);
		expect(f.gate.enter(s.instance, "sign-in")).toBeUndefined();
		held.resolve();
		const [one, two, three] = await Promise.all([first.done, second.done, third.done]);
		expect(two).toBe(one);
		expect(three).toBe(one);
		expect(one).toEqual(UNCONFIRMED);
		expect(await removal).toBe("revoke-unconfirmed");
		expect(f.row(s.instance)).toBeUndefined();
		expect(probeForms(f, from)).toHaveLength(1);
		await f.credentials.settled();

		const busy = await signedIn(f);
		const release = f.gate.enter(busy.instance, "sign-in");
		const sent = f.front.requests.length;
		expect(await disconnect(f, busy.instance)).toEqual({
			ok: false,
			code: "SIGN_IN_BUSY",
			notices: [SIWC_BUSY_LINE],
		});
		const removed = await failure(remove(f, busy.instance));
		expect((removed as { code?: unknown }).code).toBe("SIGN_IN_BUSY");
		expect(f.front.requests.length).toBe(sent);
		release?.();
	});

	it("answers each malformed or foreign request, and changes nothing", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const apiKey = f.addInstance(API_KEY_AUTH);
		const key = f.vault.addProviderKey(apiKey);
		const notFound = { ok: false, code: "NOT_FOUND", notices: [SIWC_NOT_SIWC_LINE] };
		const from = f.front.requests.length;
		const row = f.row(s.instance);
		const cases: SiwcAdminOp[] = [
			op(s.instance, { ids: Object.freeze([]) }),
			op(s.instance, { ids: Object.freeze([s.instance, apiKey]) }),
			op(s.instance, { ids: Object.freeze(["not-an-instance"]) }),
			op(ulid()),
			op(apiKey),
			op(s.instance, { id: "not-an-op" }),
			op(s.instance, { kind: "ai.credential-connect" }),
		];
		for (const asked of cases)
			expect(await disconnect(f, s.instance, { op: asked })).toEqual(notFound);
		const unnamed = op(s.instance, { approval: { kind: "hub" } });
		expect(await disconnect(f, s.instance, { op: unnamed })).toEqual(NOT_RUN("ACTOR_MISMATCH"));
		expect(f.front.requests.length).toBe(from);
		expect(f.row(s.instance)).toEqual(row);
		expect(f.vault.peek(key)?.status).toBe("active");
		await f.credentials.close();
		expect(await disconnect(f, s.instance)).toEqual(NOT_RUN("DISCONNECT_FAILED"));
		expect(f.front.requests.length).toBe(from);
	});

	it("leaves no stop, gate or timer behind when a disconnect or a removal can't start", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const row = f.row(s.instance);
		const rows = f.vault.rows();
		const waits = f.clock.pending();
		const from = f.front.requests.length;
		const released = async (): Promise<void> => {
			expect(f.gate.holder(s.instance)).toBeUndefined();
			expect(f.clock.pending()).toBe(waits);
			expect(await useToken(f, s)).toBe(s.accessToken);
		};
		f.clock.onNextWall(() => {
			throw new Error("DYTEST clock");
		});
		expect(await disconnect(f, s.instance)).toEqual(NOT_RUN("DISCONNECT_FAILED"));
		await released();
		const odd = {} as AbortSignal;
		expect(await disconnect(f, s.instance, { signal: odd })).toEqual(NOT_RUN("DISCONNECT_FAILED"));
		await released();
		const removal = await failure(
			f.net(() => f.credentials.revokeThenRemove(s.instance, CLI_ACTOR, odd)),
		);
		expect((removal as { code?: unknown }).code).toBe("UNAVAILABLE");
		await released();
		expect(f.row(s.instance)).toEqual(row);
		expect(f.vault.rows()).toEqual(rows);
		expect(f.front.requests.length).toBe(from);
		expect(await disconnect(f, s.instance)).toEqual(CONFIRMED);
	});

	// The wall-clock read `skip` reads from now throws.
	const failWallAfter = (f: Fixture, skip: number): void =>
		f.clock.onNextWall(
			skip === 0
				? () => {
						throw new Error("DYTEST clock");
					}
				: () => failWallAfter(f, skip - 1),
		);

	it.each([
		// The exchange's own limit has read the wall clock by then; the deadline reads it next.
		["its deadline", 0],
		// The deadline reads it twice; the request reads it next, before anything is sent.
		["its request", 2],
	] as const)(
		"answers a refresh UNAVAILABLE and keeps the value usable when %s can't read the clock",
		async (_name, skip) => {
			const f = await hub();
			const s = await signedIn(f);
			dueNow(f, s.reference);
			const hold = f.vault.holdNext("exchange");
			const from = f.front.requests.length;
			const work = useToken(f, s);
			await hold.reached;
			failWallAfter(f, skip);
			hold.release();
			await refusal(f, work, "UNAVAILABLE");
			expect(f.front.requests.length).toBe(from);
			expect(f.vault.peek(s.reference)?.status).toBe("active");
			expect(f.row(s.instance)).toMatchObject({ signIn: "signed-in", refreshUnanswered: false });
			expect(actions(f)).toContain("credential.restored");
			expect(credentialEvents(f)).toEqual([]);
			expect(await useToken(f, s)).not.toBe(s.accessToken);
			expect(refreshes(f)).toHaveLength(1);
		},
	);

	it("records the disconnect unconfirmed when the probe's deadline can't read the clock after a 200 revoke", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const held = Promise.withResolvers<void>();
		f.front.answerNext({ status: 200, after: held.promise });
		const from = f.front.requests.length;
		const run = await startDisconnect(f, s.instance);
		await requested(f, from);
		// The revoke's answer reads the wall clock as it arrives; the probe's deadline reads it next.
		failWallAfter(f, 1);
		held.resolve();
		expect(await run.done).toEqual(UNCONFIRMED);
		cleared(f, s.reference);
		expect(f.row(s.instance)).toMatchObject({ notice: "revoke-unconfirmed", credential: null });
		expect(probeForms(f, from)).toHaveLength(0);
		expect(revokeForms(f, from)).toHaveLength(2);
	});

	it("records the disconnect unconfirmed when a revoke retry's deadline can't read the clock", async () => {
		const f = await hub();
		const s = await signedIn(f);
		f.fake.faults.add({ kind: "server-error", status: 503, path: revokePath });
		const from = f.front.requests.length;
		const run = await startDisconnect(f, s.instance);
		await until(() => revokeForms(f, from).length === 1 && f.clock.waits.includes(1_000));
		failWallAfter(f, 0);
		f.clock.advance(1_000);
		expect(await run.done).toEqual(UNCONFIRMED);
		cleared(f, s.reference);
		expect(f.row(s.instance)).toMatchObject({ notice: "revoke-unconfirmed", credential: null });
		expect(revokeForms(f, from)).toHaveLength(1);
		expect(probeForms(f, from)).toHaveLength(0);
	});

	it.each(["revoke", "probe"] as const)(
		"ends the flow at the caller's cancel during the %s, as unconfirmed with the tokens deleted",
		async (step) => {
			const f = await hub();
			const s = await signedIn(f);
			const held = Promise.withResolvers<void>();
			if (step === "revoke") f.front.answerNext({ status: 200, after: held.promise });
			else f.front.answerNext({ status: 200 }, { hold: true });
			const caller = new AbortController();
			const from = f.front.requests.length;
			const run = await startDisconnect(f, s.instance, { signal: caller.signal });
			await until(() => f.front.requests.length >= from + (step === "revoke" ? 1 : 2));
			caller.abort(new Error("DYTEST cancel"));
			try {
				expect(await within(run.done, 3_000)).toEqual(UNCONFIRMED);
			} finally {
				held.resolve();
				f.clock.advance(15_000);
			}
			cleared(f, s.reference);
			expect(f.row(s.instance)).toMatchObject({ notice: "revoke-unconfirmed", credential: null });
			expect(probeForms(f, from)).toHaveLength(step === "revoke" ? 0 : 1);
			expect(revokeForms(f, from)).toHaveLength(1);
		},
	);

	it("ends the flow at the caller's cancel during a wait between revoke attempts", async () => {
		const f = await hub();
		const s = await signedIn(f);
		f.fake.faults.add({ kind: "server-error", status: 503, path: revokePath, times: 3 });
		const caller = new AbortController();
		const from = f.front.requests.length;
		const run = await startDisconnect(f, s.instance, { signal: caller.signal });
		await until(() => revokeForms(f, from).length === 1 && f.clock.waits.includes(1_000));
		caller.abort(new Error("DYTEST cancel"));
		try {
			expect(await within(run.done, 3_000)).toEqual(UNCONFIRMED);
		} finally {
			f.clock.advance(1_000);
		}
		expect(revokeForms(f, from)).toHaveLength(1);
		cleared(f, s.reference);
	});

	it("ends its requests when the vault closes, and keeps the value for a later disconnect", async () => {
		const f = await hub();
		const s = await signedIn(f);
		f.fake.faults.add({ kind: "server-error", status: 503, path: revokePath, times: 3 });
		const from = f.front.requests.length;
		const run = await startDisconnect(f, s.instance);
		await until(() => revokeForms(f, from).length === 1 && f.clock.waits.includes(1_000));
		f.vault.close();
		try {
			expect(await within(run.done, 3_000)).toEqual(UNCONFIRMED);
		} finally {
			f.clock.advance(1_000);
		}
		expect(revokeForms(f, from)).toHaveLength(1);
		expect(f.row(s.instance)).toMatchObject({
			signIn: "signed-out",
			notice: "revoke-unconfirmed",
			credential: s.reference,
		});
	});

	it("keeps waiting for a refresh's lock after the caller's cancel, then records the flow", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const minted = f.fake.issueTokens(s.clientId);
		const late = Promise.withResolvers<void>();
		f.front.answerNext({
			...tokenAnswer({
				access_token: minted.accessToken,
				refresh_token: minted.refreshToken,
				token_type: "Bearer",
				expires_in: 3_600,
				scope: SIWC_SCOPES.join(" "),
			}),
			after: late.promise,
		});
		const from = f.front.requests.length;
		const work = useToken(f, s);
		await requested(f, from);
		const reads = f.vault.calls.get("withRevocableCredential") ?? 0;
		const caller = new AbortController();
		const run = await startDisconnect(f, s.instance, { signal: caller.signal });
		await until(() => (f.vault.calls.get("withRevocableCredential") ?? 0) > reads);
		caller.abort(new Error("DYTEST cancel"));
		expect(await within(run.done, 300)).toBe("pending");
		late.resolve();
		await refusal(f, work, "REAUTH_REQUIRED");
		expect(await run.done).toEqual(UNCONFIRMED);
		cleared(f, s.reference);
		expect(f.row(s.instance)).toMatchObject({ notice: "revoke-unconfirmed", credential: null });
		expect(revokeForms(f, from)).toEqual([]);
	});

	it("ends the whole flow at its limit as unconfirmed, waiting no more than 15000 ms at a time", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const third = Promise.withResolvers<void>();
		f.front.answerNext(
			{ hold: true },
			{ hold: true },
			{ hold: true },
			{ status: 200, after: third.promise },
			{ hold: true },
			{ hold: true },
			{ hold: true },
			{ hold: true },
		);
		const step = async (count: number, ms: number) => {
			await until(() => f.front.requests.length >= count);
			await sleep(5);
			f.clock.advance(ms);
		};
		const base = f.front.requests.length;
		const refresh = useToken(f, s);
		await until(() => f.front.requests.length > base);
		const start = f.clock.wallMs();
		const run = await startDisconnect(f, s.instance);
		await sleep(5);
		await step(base + 1, 15_000);
		await failure(refresh);
		await step(base + 2, 15_000);
		await until(() => f.clock.waits.includes(1_000));
		f.clock.advance(1_000);
		await step(base + 3, 15_000);
		await until(() => f.clock.waits.includes(2_000));
		f.clock.advance(2_000);
		await step(base + 4, 14_999);
		third.resolve();
		await step(base + 5, 15_000);
		await step(base + 6, 15_000);
		await until(() => f.clock.waits.filter((ms) => ms === 1_000).length === 2);
		f.clock.advance(1_000);
		await step(base + 7, 15_000);
		await until(() => f.clock.waits.filter((ms) => ms === 2_000).length === 2);
		f.clock.advance(2_000);
		await until(() => f.front.requests.length >= base + 8);
		await sleep(5);
		expect(f.clock.wallMs() + 15_000).toBeGreaterThan(start + 120_000);
		let ended = false;
		void run.done.then(() => {
			ended = true;
		});
		f.clock.advance(start + 120_000 - f.clock.wallMs());
		await until(() => ended);
		expect(await run.done).toEqual(UNCONFIRMED);
		expect(f.clock.waits.every((ms) => ms <= 15_000)).toBe(true);
		expect(credentialEvents(f).map((event) => event.action)).toContain(
			"ai.credential.revocation_unconfirmed",
		);
		expect(f.vault.peek(s.reference)).toMatchObject({ status: "disconnected", value: null });
		expect(f.row(s.instance)).toMatchObject({ notice: "revoke-unconfirmed", credential: null });
	});

	it("ends the flow at its next count once the wall clock jumps past its limit", async () => {
		const f = await hub();
		const s = await signedIn(f);
		f.fake.faults.add({ kind: "latency", ms: Infinity, path: revokePath });
		const from = f.front.requests.length;
		const run = await startDisconnect(f, s.instance);
		await requested(f, from);
		f.clock.stepWall(120_000);
		f.clock.advance(15_000);
		expect(await within(run.done, 3_000)).toEqual(UNCONFIRMED);
		expect(revokeForms(f, from)).toHaveLength(1);
		cleared(f, s.reference);
		expect(f.row(s.instance)).toMatchObject({ notice: "revoke-unconfirmed", credential: null });
	});

	it("records who ran it by the approval that came with the op, and refuses a malformed one", async () => {
		const f = await hub();
		const device = { kind: "device", id: ulid() } as const;
		const viaDevice = await signedIn(f);
		const subject = { account: viaDevice.row.account };
		const approval = { device: device.id, approvedAt: SIWC_FIXTURE_START, subject };
		expect(
			await disconnect(f, viaDevice.instance, { op: op(viaDevice.instance, { approval }) }),
		).toEqual(CONFIRMED);
		const events = f.auditEvents();
		const disconnected = events.find((event) => event.action === "credential.disconnected");
		expect(disconnected?.actor).toEqual(device);
		expect(credentialEvents(f)[0]?.actor).toEqual(device);
		const viaCli = await signedIn(f);
		expect(await disconnect(f, viaCli.instance)).toEqual(CONFIRMED);
		expect(credentialEvents(f).at(-1)?.actor).toEqual({ kind: "cli", id: null });
		const removed = await signedIn(f);
		expect(await remove(f, removed.instance, device)).toBeNull();
		const purged = f.auditEvents().filter((event) => event.action === "credential.purged");
		expect(purged.at(-1)?.actor).toEqual(device);
		const kept = await signedIn(f);
		const from = f.front.requests.length;
		const row = f.row(kept.instance);
		for (const wrong of [null, {}, { ...approval, device: "DYTEST-device" }])
			expect(
				await disconnect(f, kept.instance, { op: op(kept.instance, { approval: wrong }) }),
			).toEqual(NOT_RUN("ACTOR_MISMATCH"));
		expect(f.front.requests.length).toBe(from);
		expect(f.row(kept.instance)).toEqual(row);
		expect(f.vault.peek(kept.reference)?.status).toBe("active");
	});

	it("ends an approved disconnect as stale when the account isn't the one its review showed", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const { account } = s.row;
		const asked = (subject: Readonly<Record<string, unknown>>) =>
			op(s.instance, {
				approval: { device: ulid(), approvedAt: SIWC_FIXTURE_START, subject },
			});
		const from = f.front.requests.length;
		for (const subject of [{ account: null }, { account: "dytest@other.example" }, {}])
			expect(await disconnect(f, s.instance, { op: asked(subject) })).toEqual({
				ok: false,
				code: "SIGN_IN_STALE",
				notices: [SIWC_DISCONNECT_LINES.stale],
			});
		expect(f.front.requests.length).toBe(from);
		expect(f.row(s.instance)).toEqual(s.row);
		expect(f.vault.peek(s.reference)?.status).toBe("active");
		expect(credentialEvents(f)).toEqual([]);
		expect(f.gate.holder(s.instance)).toBeUndefined();
		expect(await useToken(f, s)).toBe(s.accessToken);
		expect(await disconnect(f, s.instance, { op: asked({ account }) })).toEqual(CONFIRMED);
	});
});

describe("removal", () => {
	it("records the outcome, then purges every vault row of the instance and forgets it", async () => {
		const f = await hub();
		const s = await signedIn(f);
		expect(await disconnect(f, s.instance)).toEqual(CONFIRMED);
		const again = await grant(f, { instance: s.instance, client: s.clientId });
		expect(again.reference).not.toBe(s.reference);
		const hostId = f.store.read((db) => readSiwcHostId(db));
		const endpoints = f.store.read((db) => readSiwcEndpoints(db));
		expect(await remove(f, s.instance)).toBeNull();
		const done = actions(f);
		expect(done.lastIndexOf("ai.credential.revocation_confirmed")).toBeLessThan(
			done.lastIndexOf("credential.purged"),
		);
		expect(f.vault.rows().filter((row) => row.ownerId === s.instance)).toEqual([]);
		expect(f.row(s.instance)).toBeUndefined();
		expect(f.store.read((db) => readSiwcHostId(db))).toBe(hostId);
		expect(f.store.read((db) => readSiwcEndpoints(db))).toEqual(endpoints);

		const u = await signedIn(f);
		f.fake.faults.add({ kind: "rate-limit", retryAfter: 1, path: revokePath });
		expect(await remove(f, u.instance)).toBe("revoke-unconfirmed");
		expect(f.vault.rows().filter((row) => row.ownerId === u.instance)).toEqual([]);
		expect(f.row(u.instance)).toBeUndefined();
		const hidden = await signedIn(f);
		f.instances.lookup.delete(hidden.instance);
		const from = f.front.requests.length;
		expect(await remove(f, hidden.instance)).toBeNull();
		expect(revokeForms(f, from)).toHaveLength(1);

		const out = await signedIn(f);
		expect(await disconnect(f, out.instance)).toEqual(CONFIRMED);
		expect(f.vault.peek(out.reference)?.status).toBe("disconnected");
		const sent = f.front.requests.length;
		expect(await remove(f, out.instance)).toBeNull();
		expect(f.front.requests.length).toBe(sent);
		expect(f.vault.rows().filter((row) => row.ownerId === out.instance)).toEqual([]);
		expect(f.row(out.instance)).toBeUndefined();
	});

	it("refuses uses, keeps and hints for the instance while its removal runs", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const held = Promise.withResolvers<void>();
		f.front.answerNext({ status: 200, after: held.promise });
		const from = f.front.requests.length;
		const removal = remove(f, s.instance);
		await requested(f, from);
		try {
			const sent = f.front.requests.length;
			let used = false;
			const early = await within(
				failure(
					useToken(f, s, async (bearer) => {
						used = true;
						return bearer;
					}),
				),
				1_000,
			);
			expect(early).toBeInstanceOf(CredentialRefusal);
			expect((early as CredentialRefusal).code).toBe("REAUTH_REQUIRED");
			expect(used).toBe(false);
			expect(f.front.requests.length).toBe(sent);
			const row = f.row(s.instance);
			const rows = f.vault.rows();
			await expect(grant(f, { instance: s.instance, client: s.clientId })).rejects.toThrow();
			expect(f.row(s.instance)).toEqual(row);
			expect(f.vault.rows()).toEqual(rows);
			const hint = await within(
				failure(f.net(() => f.credentials.signInHint(s.instance, signal()))),
				1_000,
			);
			expect(hint).toBeInstanceOf(Error);
		} finally {
			held.resolve();
		}
		expect(await removal).toBe("revoke-unconfirmed");
		expect(f.vault.rows().filter((row) => row.ownerId === s.instance)).toEqual([]);
		expect(f.row(s.instance)).toBeUndefined();
	});

	it.each(["confirmed", "unconfirmed"] as const)(
		"records the instance signed out before its purge, so a purge that fails leaves the tokens unused (%s)",
		async (outcome) => {
			const f = await hub();
			const s = await signedIn(f);
			if (outcome === "unconfirmed")
				f.fake.faults.add({ kind: "rate-limit", retryAfter: 1, path: revokePath });
			f.vault.failDeletion = true;
			const refused = await failure(remove(f, s.instance));
			expect((refused as { code?: unknown }).code).toBe("UNAVAILABLE");
			expect(f.row(s.instance)).toMatchObject({
				signIn: "signed-out",
				notice: outcome === "unconfirmed" ? "revoke-unconfirmed" : null,
				credential: s.reference,
			});
			expect(credentialEvents(f).map((event) => event.action)).toEqual([
				`ai.credential.revocation_${outcome}`,
			]);
			expect(f.vault.peek(s.reference)?.status).toBe("active");
			const from = f.front.requests.length;
			await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
			expect(f.front.requests.length).toBe(from);
			f.vault.failDeletion = false;
			expect(await remove(f, s.instance)).toBeNull();
			expect(revokeForms(f, from)).toHaveLength(1);
			expect(f.vault.rows().filter((row) => row.ownerId === s.instance)).toEqual([]);
			expect(f.row(s.instance)).toBeUndefined();
		},
	);

	it("keeps a removed instance stopped until restart, so no sign-in keeps tokens for it", async () => {
		const f = await hub();
		const s = await signedIn(f);
		expect(await remove(f, s.instance)).toBeNull();
		const never = f.addInstance();
		expect(await remove(f, never)).toBeNull();
		for (const instance of [s.instance, never]) {
			expect(f.gate.holder(instance)).toBeUndefined();
			const rows = f.vault.rows();
			const from = f.front.requests.length;
			await expect(grant(f, { instance, client: s.clientId })).rejects.toThrow();
			expect(f.vault.rows()).toEqual(rows);
			expect(f.row(instance)).toBeUndefined();
			// The keep sends nothing: the sign-in that obtained the grant revokes it.
			await f.credentials.settled();
			const refused = f.fake.issued().refreshTokens.at(-1) ?? "";
			expect(revokeForms(f, from)).toEqual([]);
			expect(f.fake.refreshGrant(refused)?.state).toBe("current");
			const hint = await failure(f.net(() => f.credentials.signInHint(instance, signal())));
			expect(hint).toBeInstanceOf(Error);
		}
		await f.restart();
		const again = await grant(f, { instance: s.instance, client: s.clientId });
		expect(f.row(s.instance)).toMatchObject({ signIn: "signed-in", credential: again.reference });
	});

	it("sends nothing for a refused keep, with or without stored endpoints", async () => {
		const f = await hub();
		const never = f.addInstance();
		expect(await remove(f, never)).toBeNull();
		const refusedKeep = async (): Promise<void> => {
			const from = f.front.requests.length;
			await expect(grant(f, { instance: never })).rejects.toThrow();
			await f.credentials.settled();
			expect(f.front.requests.slice(from).map((entry) => entry.target)).toEqual([tokenPath]);
			expect(f.row(never)).toBeUndefined();
		};
		expect(f.store.read((db) => readSiwcEndpoints(db))).toBeUndefined();
		await refusedKeep();
		await signedIn(f);
		expect(f.store.read((db) => readSiwcEndpoints(db))).toBeDefined();
		await refusedKeep();
	});

	it.each(["signed-in", "declined", "unconfirmed"] as const)(
		"removes a signed-out row with no vault row after a restore (%s)",
		async (state) => {
			const f = await hub();
			const s = await signedIn(f, state === "declined" ? { tokens: false } : {});
			if (state === "unconfirmed") {
				f.fake.faults.add({ kind: "rate-limit", retryAfter: 1, path: revokePath });
				expect(await disconnect(f, s.instance)).toEqual(UNCONFIRMED);
			}
			f.vault.dropNonBuiltinRows();
			await f.restart();
			expect(f.row(s.instance)?.signIn).toBe("signed-out");
			expect(f.vault.rows().filter((row) => row.ownerId === s.instance)).toEqual([]);
			const hostId = f.store.read((db) => readSiwcHostId(db));
			const endpoints = f.store.read((db) => readSiwcEndpoints(db));
			expect(endpoints).toBeDefined();
			const events = credentialEvents(f).length;
			const from = f.front.requests.length;
			const revocations = f.fake.revocations().length;
			const notice = await remove(f, s.instance);
			expect(notice).toBe(state === "unconfirmed" ? "revoke-unconfirmed" : null);
			const added = credentialEvents(f)
				.slice(events)
				.map((event) => event.action);
			expect(added).toEqual(
				state === "unconfirmed" ? ["ai.credential.revocation_unconfirmed"] : [],
			);
			expect(f.row(s.instance)).toBeUndefined();
			expect(f.store.read((db) => readSiwcHostId(db))).toBe(hostId);
			expect(f.store.read((db) => readSiwcEndpoints(db))).toEqual(endpoints);
			expect(f.front.requests.length).toBe(from);
			expect(f.fake.revocations()).toHaveLength(revocations);
			expect(f.vault.rows().filter((row) => row.ownerId === s.instance)).toEqual([]);
		},
	);

	it("changes nothing for an instance it has no record of, and waits for a running sign-in", async () => {
		const f = await hub();
		const apiKey = f.addInstance(API_KEY_AUTH);
		const key = f.vault.addProviderKey(apiKey);
		const never = ulid();
		const events = f.auditEvents().length;
		const rows = f.vault.rows();
		const from = f.front.requests.length;
		expect(await remove(f, apiKey)).toBeNull();
		expect(await remove(f, never)).toBeNull();
		expect(f.vault.peek(key)?.status).toBe("active");
		expect(f.vault.rows()).toEqual(rows);
		expect(f.auditEvents()).toHaveLength(events);
		expect(f.front.requests.length).toBe(from);
		expect(f.store.read((db) => db.all("SELECT * FROM main.siwc_registrations"))).toEqual([]);
		const first = f.addInstance();
		const release = f.gate.enter(first, "sign-in");
		expect(((await failure(remove(f, first))) as { code?: unknown }).code).toBe("SIGN_IN_BUSY");
		release?.();
		expect(f.auditEvents()).toHaveLength(events);
	});

	it("resolves null for a malformed instance id, and changes nothing", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const events = f.auditEvents().length;
		const rows = f.vault.rows();
		const row = f.row(s.instance);
		const from = f.front.requests.length;
		for (const instance of ["not-an-instance", "", s.instance.toLowerCase()])
			expect(await remove(f, instance)).toBeNull();
		expect(f.vault.rows()).toEqual(rows);
		expect(f.row(s.instance)).toEqual(row);
		expect(f.auditEvents()).toHaveLength(events);
		expect(f.front.requests.length).toBe(from);
	});
});

describe("the sign-in's sink and hint", () => {
	it("keeps each grant in the vault and returns the reference the namespace records", async () => {
		const f = await hub();
		const device = { kind: "device", id: ulid() } as const;
		const plan = await signedIn(f, { actor: device });
		expect(plan.row).toMatchObject({
			signIn: "signed-in",
			planUsage: "on",
			credential: plan.reference,
		});
		const created = f.auditEvents().find((event) => event.action === "credential.created");
		expect(created?.actor).toEqual(device);
		const stored = storedValue(f, plan.reference);
		expect(stored).toEqual({
			kind: SIWC_CREDENTIAL_KIND,
			clientId: plan.clientId,
			idTokenHint: plan.hint,
			tokens: {
				accessToken: plan.accessToken,
				refreshToken: plan.refreshToken,
				scopes: SIWC_SCOPES,
				expiresAt: plan.answer.expiresAt,
				earliestRefreshAt: plan.answer.earliestRefreshAt,
				savedAt: plan.answer.receivedAt,
			},
		});
		const noPlan = await signedIn(f, {
			scopes: SIWC_SCOPES.filter((scope) => scope !== SIWC_PLAN_SCOPE),
		});
		expect(noPlan.row).toMatchObject({ signIn: "signed-in", planUsage: "off" });
		const hintOnly = await signedIn(f, { tokens: false });
		expect(hintOnly.row.signIn).toBe("declined");
		expect(storedValue(f, hintOnly.reference)).toMatchObject({
			tokens: null,
			idTokenHint: hintOnly.hint,
		});

		const row = f.row(noPlan.instance);
		const from = f.front.requests.length;
		const kept = f.store.write((tx) =>
			f.credentials.tokenSink.keep(tx, {
				instance: noPlan.instance,
				clientId: noPlan.clientId,
				credential: noPlan.reference,
				idTokenHint: noPlan.hint,
				actor: CLI_ACTOR,
				tokens: {
					accessToken: canary("at"),
					refreshToken: canary("rt"),
					scopes: [],
					expiresAt: f.clock.wallMs() + HOUR,
					earliestRefreshAt: f.clock.wallMs() + 1_000,
					savedAt: f.clock.wallMs() - 5,
				},
			}),
		);
		expect(kept).toBe(noPlan.reference);
		expect(storedValue(f, noPlan.reference).tokens).toMatchObject({
			earliestRefreshAt: f.clock.wallMs() + 1_000,
			savedAt: f.clock.wallMs() - 5,
		});
		expect(f.row(noPlan.instance)).toEqual(row);
		expect(f.front.requests.length).toBe(from);

		dueNow(f, plan.reference);
		f.fake.enqueueTokenError({ error: "invalid_grant", grantType: "refresh_token" });
		await refusal(f, useToken(f, plan), "REAUTH_REQUIRED");
		const replaced = await grant(f, { instance: plan.instance, client: plan.clientId });
		expect(replaced.reference).toBe(plan.reference);
		expect(f.vault.peek(plan.reference)?.status).toBe("active");

		f.store.write((tx) =>
			f.vault.invalidateInTransaction(tx, plan.reference, bindingOf(plan.instance), "delete"),
		);
		const recreated = await grant(f, { instance: plan.instance, client: plan.clientId });
		expect(recreated.reference).not.toBe(plan.reference);
		expect(f.vault.peek(plan.reference)).toBeUndefined();
		f.vault.dropNonBuiltinRows();
		const fresh = await grant(f, { instance: plan.instance, client: plan.clientId });
		expect(fresh.reference).not.toBe(recreated.reference);

		const closing = await signedIn(f);
		const before = f.vault.rows();
		const rowBefore = f.row(closing.instance);
		await f.credentials.close();
		await expect(
			grant(f, { instance: closing.instance, client: closing.clientId }),
		).rejects.toThrow();
		expect(f.vault.rows()).toEqual(before);
		expect(f.row(closing.instance)).toEqual(rowBefore);
	});

	it("gives the hint only for a saved client that matches the value's", async () => {
		const f = await hub();
		const asked: number[] = [];
		const hint = async (instance: string) => {
			const from = f.front.requests.length;
			try {
				return await f.net(() => f.credentials.signInHint(instance, signal()));
			} finally {
				asked.push(f.front.requests.length - from);
			}
		};
		const declined = await signedIn(f, { tokens: false });
		expect(await hint(declined.instance)).toEqual({
			clientId: declined.clientId,
			idTokenHint: declined.hint,
		});
		const signed = await signedIn(f);
		expect(await hint(signed.instance)).toEqual({
			clientId: signed.clientId,
			idTokenHint: signed.hint,
		});
		const reauth = await signedIn(f);
		dueNow(f, reauth.reference);
		f.fake.enqueueTokenError({ error: "invalid_grant", grantType: "refresh_token" });
		await refusal(f, useToken(f, reauth), "REAUTH_REQUIRED");
		expect(await hint(reauth.instance)).toEqual({
			clientId: reauth.clientId,
			idTokenHint: reauth.hint,
		});
		const dropped = await signedIn(f);
		f.dropClient(dropped.instance, dropped.clientId);
		expect(await hint(dropped.instance)).toBeNull();
		expect(await hint(f.addInstance())).toBeNull();
		const out = await signedIn(f);
		f.state(out.instance, { signIn: "signed-out" });
		expect(await hint(out.instance)).toBeNull();
		const gone = await signedIn(f);
		await disconnect(f, gone.instance);
		expect(await hint(gone.instance)).toBeNull();
		const restored = await signedIn(f);
		f.vault.dropNonBuiltinRows();
		await f.reopen();
		f.compose();
		expect(await hint(restored.instance)).toBeNull();
		const busy = await signedIn(f);
		const held = Promise.withResolvers<void>();
		f.front.answerNext({ status: 200, after: held.promise });
		const sent = f.front.requests.length;
		const run = await startDisconnect(f, busy.instance);
		await requested(f, sent);
		const during = await failure(hint(busy.instance));
		expect(during).toBeInstanceOf(Error);
		held.resolve();
		await run.done;
		await f.credentials.close();
		const closed = await failure(hint(signed.instance));
		expect(closed).toBeInstanceOf(Error);
		expect(asked.every((count) => count === 0)).toBe(true);
		const shown = [
			`${String(during)} ${JSON.stringify(during)}`,
			`${String(closed)} ${JSON.stringify(closed)}`,
			JSON.stringify(f.auditEvents()),
			JSON.stringify(await run.done),
		].join(" ");
		for (const value of [declined.hint, signed.hint, reauth.hint, busy.hint])
			expect(shown).not.toContain(value);
	});
});

describe("composition and the start pass", () => {
	it("writes each restored sign-in signed out, reading the vault only through its row check", async () => {
		const g = await hub();
		const active = await signedIn(g);
		const kept = await signedIn(g);
		dueNow(g, kept.reference);
		g.fake.enqueueTokenError({ error: "invalid_grant", grantType: "refresh_token" });
		await refusal(g, useToken(g, kept), "REAUTH_REQUIRED");
		const emptied = await signedIn(g);
		g.store.write((tx) =>
			g.vault.invalidateInTransaction(tx, emptied.reference, bindingOf(emptied.instance), "revoke"),
		);
		const cleared = await signedIn(g);
		expect(await disconnect(g, cleared.instance)).toEqual(CONFIRMED);
		const present = [active, kept, emptied, cleared].map((s) => ({ s, row: g.row(s.instance) }));
		await g.restart();
		for (const { s, row } of present) expect(g.row(s.instance)).toEqual(row);

		const f = await hub();
		const signed = await signedIn(f);
		f.state(signed.instance, { refreshUnanswered: true });
		const reauth = await signedIn(f);
		f.state(reauth.instance, { signIn: "reauth-required", refreshUnanswered: true });
		const declined = await signedIn(f, { tokens: false });
		const out = await signedIn(f);
		f.state(out.instance, { signIn: "signed-out" });
		const none = await signedIn(f);
		expect(await disconnect(f, none.instance)).toEqual(CONFIRMED);
		const gmail = {
			ownerKind: "account" as const,
			ownerId: ulid(),
			kind: "gmail-oauth" as const,
		};
		const mail = f.store.write((tx) =>
			f.vault.createInTransaction(tx, gmail, {
				kind: "gmail-oauth",
				accessToken: canary("gat"),
				refreshToken: canary("grt"),
				expiresAt: SIWC_FIXTURE_START + HOUR,
			}),
		);
		const hostId = f.store.read((db) => readSiwcHostId(db));
		const endpoints = f.store.read((db) => readSiwcEndpoints(db));
		const before = new Map(
			[signed, reauth, declined, out, none].map((s) => [s.instance, f.row(s.instance)]),
		);
		for (const s of [signed, reauth]) expect(before.get(s.instance)?.refreshUnanswered).toBe(true);
		await f.credentials.close();
		f.vault.dropNonBuiltinRows();
		await f.reopen();
		f.events.length = 0;
		const from = f.front.requests.length;
		f.compose();
		const has = Array.from({ length: 4 }, () => "hasCredentialInTransaction");
		expect(f.events).toEqual([...has, "write", "registerCredentialKind", "registerAdminOp"]);
		expect(f.front.requests.length).toBe(from);
		const restored = {
			signIn: "signed-out",
			notice: "restored",
			credential: null,
			refreshUnanswered: false,
		};
		expect(f.row(signed.instance)).toEqual({
			...before.get(signed.instance),
			...restored,
			planUsage: "off",
		});
		expect(f.row(reauth.instance)).toEqual({
			...before.get(reauth.instance),
			...restored,
			planUsage: "off",
		});
		expect(f.row(declined.instance)).toEqual({
			...before.get(declined.instance),
			signIn: "signed-out",
			credential: null,
		});
		expect(f.row(out.instance)).toEqual({ ...before.get(out.instance), credential: null });
		expect(f.row(none.instance)).toEqual(before.get(none.instance));
		expect(f.store.read((db) => readSiwcHostId(db))).toBe(hostId);
		expect(f.store.read((db) => readSiwcEndpoints(db))).toEqual(endpoints);
		expect(f.vault.peek(mail)?.status).toBe("active");
		expect(f.vault.rows().filter((row) => row.kind === "siwc")).toEqual([]);
		expect(siwcEnablePlan(f.row(signed.instance))).toBe(false);
		expect(await f.net(() => f.credentials.signInHint(signed.instance, signal()))).toBeNull();
		await refusal(f, useToken(f, signed), "REAUTH_REQUIRED");
		expect(await disconnect(f, signed.instance)).toEqual(NONE);
		expect(f.row(signed.instance)?.notice).toBe("restored");
		expect(f.front.requests.length).toBe(from);
		const rows = f.store.read((db) => db.all("SELECT * FROM main.siwc_registrations"));
		f.store.write((tx) => f.credentials.reconcileRestored(tx));
		expect(f.store.read((db) => db.all("SELECT * FROM main.siwc_registrations"))).toEqual(rows);
		const again = await grant(f, { instance: signed.instance, client: signed.clientId });
		expect(again.reference).not.toBe(signed.reference);
		expect(f.row(signed.instance)).toMatchObject({ signIn: "signed-in", notice: null });
	});

	it("runs the start pass first, then registers the kind and the handler on the hooks it is given", async () => {
		const f = await credentialFixture();
		fixtures.push(f);
		const instance = f.addInstance();
		const binding = bindingOf(instance);
		const reference = ulid();
		expect(f.store.write((tx) => f.vault.hasCredentialInTransaction(tx, reference, binding))).toBe(
			false,
		);
		expect(() =>
			f.store.write((tx) => f.vault.describeInTransaction(tx, reference, binding)),
		).toThrow(CredentialError);
		await expect(
			f.vault.withRevocableCredential(reference, binding, { signal: signal() }, async () => null),
		).rejects.toBeInstanceOf(CredentialError);
		f.events.length = 0;
		const from = f.front.requests.length;
		const credentials = f.compose();
		expect(f.events).toEqual(["write", "registerCredentialKind", "registerAdminOp"]);
		expect(f.hooks.calls).toEqual([
			"registerCredentialKind siwc",
			"registerAdminOp ai.credential-disconnect",
		]);
		const registration = f.hooks.kinds.get("siwc");
		expect(Object.keys(registration ?? {}).toSorted()).toEqual([
			"ownerKind",
			"parse",
			"profiles",
			"refreshDueAt",
			"token",
		]);
		expect(registration?.ownerKind).toBe("provider");
		expect(registration?.profiles).toEqual(["responses-plan-v1"]);
		expect(registration?.parse).toBe(parseSiwcCredentialValue);
		expect(registration?.refreshDueAt).toBe(siwcRefreshDueAt);
		expect(registration?.token).toBe(credentials.token);
		const handler = f.hooks.adminOps.get("ai.credential-disconnect");
		expect(handler).toBe(credentials.disconnect);
		const run = handler?.(op(instance), { signal: signal() });
		expect(run).toBeInstanceOf(Promise);
		expect(await (await run)?.done).toEqual(NONE);
		expect(f.front.requests.length).toBe(from);
	});

	it("keeps every token, the hint and a planted canary off every hub surface", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const planted = canary("planted");
		const r = await signedIn(f);
		dueNow(f, r.reference);
		const minted = f.fake.issueTokens(r.clientId);
		f.front.answerNext(
			tokenAnswer({
				access_token: minted.accessToken,
				refresh_token: planted,
				token_type: "Bearer",
				expires_in: 3_600,
				scope: SIWC_SCOPES.join(" "),
			}),
		);
		expect(await useToken(f, r)).toBe(minted.accessToken);
		expect(storedValue(f, r.reference).tokens?.refreshToken).toBe(planted);
		const errors: unknown[] = [];
		const p = await signedIn(f);
		dueNow(f, p.reference);
		f.front.answerNext(tokenAnswer({ error: "invalid_grant", error_description: planted }, 400));
		errors.push(await failure(useToken(f, p)));
		f.fake.enqueueRevocation({ kind: "ok-without-revoking" });
		const results: unknown[] = [await disconnect(f, s.instance)];
		await f.credentials.settled();
		const removal = await signedIn(f);
		f.front.answerNext(tokenAnswer({ error: "invalid_request", error_description: planted }, 400));
		results.push(await remove(f, removal.instance));
		expect(results.at(-1)).toBe("revoke-unconfirmed");
		await f.credentials.settled();
		const issued = f.fake.issued();
		const needles = [
			...issued.accessTokens,
			...issued.refreshTokens,
			s.hint,
			r.hint,
			p.hint,
			removal.hint,
			planted,
		];
		expect(holdsAny(f, needles)).toBe(false);
		const shown = [
			...f.front.requests.map((entry) => entry.target),
			...errors.map((error) => `${String(error)} ${JSON.stringify(error)}`),
			JSON.stringify(results),
			JSON.stringify(f.credentials),
			JSON.stringify(f.vault),
			...outputs,
		].join("\n");
		for (const needle of needles) expect(shown).not.toContain(needle);
		expect(JSON.stringify(f.credentials)).toBe('"[REDACTED]"');
	});

	it("aborts what is in flight at close, and refuses every later call", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const t = await signedIn(f);
		dueNow(f, s.reference);
		const fresh = await signedIn(f);
		const stray = canary("stray-rt");
		f.front.answerNext(
			tokenAnswer({ refresh_token: stray, token_type: "Bearer", expires_in: 3_600 }),
			{ hold: true },
			{ hold: true },
		);
		const from = f.front.requests.length;
		await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
		await until(() => revokeForms(f, from).length === 1);
		expect(revokeForms(f, from)[0]?.get("token")).toBe(stray);
		const sent = f.front.requests.length;
		const inFlight = useToken(f, t);
		await requested(f, sent);
		let settled = false;
		void f.credentials.settled().then(() => {
			settled = true;
		});
		await sleep(20);
		expect(settled).toBe(false);
		const closing = f.credentials.close();
		await failure(inFlight);
		await closing;
		await f.credentials.settled();
		await until(() => f.front.open() === 0);
		await refusal(f, useToken(f, t), "UNAVAILABLE");
		let used = false;
		const after = useToken(f, fresh, async (bearer) => {
			used = true;
			return bearer;
		});
		await refusal(f, after, "UNAVAILABLE");
		expect(used).toBe(false);
		expect(await disconnect(f, t.instance)).toEqual(NOT_RUN("DISCONNECT_FAILED"));
		expect(((await failure(remove(f, t.instance))) as { code?: unknown }).code).toBe("UNAVAILABLE");
		expect(
			await failure(f.net(() => f.credentials.signInHint(t.instance, signal()))),
		).toBeInstanceOf(Error);
		expect(() =>
			f.store.write((tx) =>
				f.credentials.tokenSink.keep(tx, {
					instance: t.instance,
					clientId: t.clientId,
					credential: t.reference,
					idTokenHint: t.hint,
					actor: CLI_ACTOR,
					tokens: null,
				}),
			),
		).toThrow();
		expect(f.front.requests.length).toBeGreaterThan(from);
	});

	it.each(["sent", "sent, its caller gone", "not sent yet"] as const)(
		"ends a refresh that close() cuts before it resolves, so the next start refreshes once (%s)",
		async (point) => {
			const f = await hub();
			const s = await signedIn(f);
			dueNow(f, s.reference);
			const unsent = point === "not sent yet";
			const hold = unsent ? f.vault.holdNext("exchange") : undefined;
			if (!unsent) f.front.answerNext({ hold: true });
			const from = f.front.requests.length;
			const caller = new AbortController();
			const refreshing = failure(useToken(f, s, async (bearer) => bearer, caller.signal));
			await (hold?.reached ?? requested(f, from));
			const behind = failure(useToken(f, s));
			let running = 2;
			for (const use of [refreshing, behind])
				void use.then(() => {
					running--;
				});
			if (point === "sent, its caller gone") caller.abort();
			const closing = f.credentials.close();
			hold?.release();
			await closing;
			expect(running).toBe(0);
			// As the hub's session goes on: the vault loses its key, then the store closes.
			await f.reopen();
			expect(f.vault.peek(s.reference)?.status).toBe("active");
			f.compose();
			expect(await useToken(f, s)).not.toBe(s.accessToken);
			expect(refreshes(f)).toHaveLength(1);
			expect(f.row(s.instance)).toMatchObject({ signIn: "signed-in", refreshUnanswered: false });
		},
	);

	it("never waits at close() for a callback that runs, though its own call refreshed first", async () => {
		const f = await hub();
		const s = await signedIn(f);
		dueNow(f, s.reference);
		const entered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<string>();
		const work = useToken(f, s, () => {
			entered.resolve();
			return held.promise;
		});
		await entered.promise;
		expect(refreshes(f)).toHaveLength(1);
		expect(await within(f.credentials.close(), 5_000)).toBeUndefined();
		held.resolve("DYTEST ran");
		expect(await work).toBe("DYTEST ran");
	});

	it.each(["a removal behind a disconnect", "a disconnect behind a removal"] as const)(
		"refuses %s that waited for the gate through close(), and writes nothing",
		async (order) => {
			const f = await hub();
			const s = await signedIn(f);
			const held = Promise.withResolvers<void>();
			f.front.answerNext({ status: 200, after: held.promise });
			const from = f.front.requests.length;
			const removing = order === "a disconnect behind a removal";
			const first = removing
				? remove(f, s.instance)
				: startDisconnect(f, s.instance).then((run) => run.done);
			await requested(f, from);
			const queued = removing
				? startDisconnect(f, s.instance).then((run) => run.done)
				: failure(remove(f, s.instance));
			try {
				await f.credentials.close();
				expect(await first).toEqual(removing ? "revoke-unconfirmed" : UNCONFIRMED);
				const refused = await queued;
				if (removing) expect(refused).toEqual(NOT_RUN("DISCONNECT_FAILED"));
				else expect((refused as { code?: unknown } | undefined)?.code).toBe("UNAVAILABLE");
				// The first flow's own writes, and nothing after them.
				const owned = f.vault.rows().filter((row) => row.ownerId === s.instance);
				if (removing) {
					expect(f.row(s.instance)).toBeUndefined();
					expect(owned).toEqual([]);
				} else {
					expect(f.row(s.instance)).toEqual({
						...s.row,
						signIn: "signed-out",
						planUsage: "off",
						notice: "revoke-unconfirmed",
						credential: null,
					});
					expect(owned).toHaveLength(1);
					cleared(f, s.reference);
				}
				expect(actions(f)).toEqual([
					"credential.created",
					"ai.credential.revocation_unconfirmed",
					removing ? "credential.purged" : "credential.disconnected",
				]);
				expect(f.gate.holder(s.instance)).toBeUndefined();
			} finally {
				held.resolve();
			}
		},
	);

	it.each([
		"usable",
		"REAUTH_REQUIRED",
		"INVALID_CLIENT",
		"PLAN_USAGE_DISABLED",
		"UNAVAILABLE",
	] as const)("builds a plan credential in the %s state on its own holder", async (state) => {
		const host = await hub();
		const plan = await siwcPlanCredential({ clock: host.clock, siwcAuth: host.front, state });
		const second = await siwcPlanCredential({
			clock: host.clock,
			siwcAuth: host.front,
			state: "usable",
		});
		try {
			expect(plan.binding).toEqual({ ownerKind: "provider", ownerId: plan.instance, kind: "siwc" });
			expect(plan.kinds).not.toBe(second.kinds);
			const token = plan.kinds.kinds.get("siwc")?.token;
			const other = second.kinds.kinds.get("siwc")?.token;
			expect(typeof token).toBe("function");
			expect(other).not.toBe(token);
			let used = "";
			const from = host.front.requests.length;
			const run = host.net(() =>
				(token as NonNullable<typeof token>)(
					plan.reference,
					plan.binding,
					signal(),
					async (bearer) => {
						used = bearer;
						return bearer;
					},
				),
			);
			if (state === "usable") {
				expect(await run).toBe(plan.canaries.accessToken);
				expect(used).toBe(plan.canaries.accessToken);
			} else {
				const error = (await failure(run)) as CredentialRefusal;
				expect(error.code).toBe(state);
				expect(error.status).toBe(SIWC_SESSION_CODES[state].status);
				expect(used).toBe("");
				expect(host.front.requests.length - from).toBe(state === "UNAVAILABLE" ? 1 : 0);
			}
			expect(
				await host.net(() =>
					(other as NonNullable<typeof other>)(
						second.reference,
						second.binding,
						signal(),
						async (b) => b,
					),
				),
			).toBe(second.canaries.accessToken);
		} finally {
			await plan.close();
			await second.close();
		}
		expect(() => plan.store.read(() => 0)).toThrow();
		expect(() => second.store.read(() => 0)).toThrow();
	});
});

describe("the vault rules the service relies on", () => {
	const vault = {
		create: (f: Fixture, owner: object, value: object): string =>
			f.store.write((tx) => f.vault.createInTransaction(tx, owner as never, value as never)),
		replace: (f: Fixture, reference: string, owner: object, value: object): void =>
			f.store.write((tx) =>
				f.vault.replaceInTransaction(tx, reference, owner as never, value as never),
			),
		invalidate: (f: Fixture, reference: string, owner: object): void =>
			f.store.write((tx) =>
				f.vault.invalidateInTransaction(tx, reference, owner as never, "revoke"),
			),
		purgeOwner: (f: Fixture, owner: object): number =>
			f.store.write((tx) => f.vault.purgeOwnerInTransaction(tx, owner as never)),
		use: <T>(
			f: Fixture,
			reference: string,
			owner: object,
			request: object,
			use: (value: { accessToken: string }) => Promise<T>,
		): Promise<T> =>
			f.vault.withCredential(reference, owner as never, request as never, use as never),
		active(f: Fixture, reference: string, owner: object): boolean {
			try {
				f.vault.describe(reference, owner as never);
				return true;
			} catch {
				return false;
			}
		},
	};
	const gmail = () => ({ ownerKind: "account", ownerId: ulid(), kind: "gmail-oauth" });
	const token = (expiresAt: number) => ({
		kind: "gmail-oauth",
		accessToken: canary("gat"),
		refreshToken: canary("grt"),
		expiresAt,
	});
	const read = (refresh: (value: never, context: never) => Promise<unknown>) => ({
		requestClass: "read",
		refresh,
	});
	const usable = (f: Fixture, reference: string, owner: object) =>
		vault.use(f, reference, owner, { requestClass: "read" }, async (value) => value.accessToken);

	it("makes one refresh under one lock for concurrent calls", async () => {
		const f = await hub();
		const owner = gmail();
		const reference = vault.create(f, owner, token(f.clock.wallMs() - 1));
		const fresh = token(f.clock.wallMs() + HOUR);
		let calls = 0;
		const gate = Promise.withResolvers<void>();
		const refresh = async () => {
			calls += 1;
			await gate.promise;
			return fresh;
		};
		const all = Array.from({ length: 3 }, () =>
			vault.use(f, reference, owner, read(refresh), async (value) => value.accessToken),
		);
		await until(() => calls === 1);
		gate.resolve();
		expect(await Promise.all(all)).toEqual([
			fresh.accessToken,
			fresh.accessToken,
			fresh.accessToken,
		]);
		expect(calls).toBe(1);
	});

	it("restores the kept value on a temporary failure and fails the waiters", async () => {
		const f = await hub();
		const owner = gmail();
		const reference = vault.create(f, owner, token(f.clock.wallMs() - 1));
		const gate = Promise.withResolvers<void>();
		let calls = 0;
		const refresh = async () => {
			calls += 1;
			await gate.promise;
			throw new CredentialRefreshError("temporary");
		};
		const first = vault.use(f, reference, owner, read(refresh), async () => "used");
		await until(() => calls === 1);
		const waiter = vault.use(f, reference, owner, read(refresh), async () => "used");
		await sleep(5);
		gate.resolve();
		expect(await failure(first)).toBeInstanceOf(CredentialError);
		expect(await failure(waiter)).toBeInstanceOf(CredentialError);
		expect(calls).toBe(1);
		expect(vault.active(f, reference, owner)).toBe(true);
		expect(actions(f)).toContain("credential.restored");
	});

	it("keeps the value unusable after an unclassified failure, across a reopen, until a replacement", async () => {
		const f = await hub();
		const owner = gmail();
		const reference = vault.create(f, owner, token(f.clock.wallMs() - 1));
		const refuse = async () => {
			throw new Error("DYTEST unclassified");
		};
		expect(
			await failure(vault.use(f, reference, owner, read(refuse), async () => "")),
		).toBeInstanceOf(CredentialError);
		expect(vault.active(f, reference, owner)).toBe(false);
		await f.reopen();
		const works = async () => token(f.clock.wallMs() + HOUR);
		expect(
			await failure(vault.use(f, reference, owner, read(works), async () => "")),
		).toBeInstanceOf(CredentialError);
		const replaced = token(f.clock.wallMs() + HOUR);
		vault.replace(f, reference, owner, replaced);
		expect(await usable(f, reference, owner)).toBe(replaced.accessToken);
	});

	it("wraps a use's own failure", async () => {
		const f = await hub();
		const owner = gmail();
		const reference = vault.create(f, owner, token(f.clock.wallMs() + HOUR));
		const sentinel = new Error("DYTEST use");
		const error = await failure(
			vault.use(f, reference, owner, { requestClass: "read" }, async () =>
				Promise.reject(sentinel),
			),
		);
		expect(error).toBeInstanceOf(CredentialError);
		expect(error).not.toBe(sentinel);
	});

	it("refuses a use that a concurrent refresh outdated", async () => {
		const f = await hub();
		const owner = gmail();
		const reference = vault.create(f, owner, token(f.clock.wallMs() + 10 * 60_000));
		const using = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		const first = vault.use(f, reference, owner, { requestClass: "read" }, async () => {
			using.resolve();
			await held.promise;
			return "old";
		});
		await using.promise;
		const fresh = token(f.clock.wallMs() + HOUR);
		const ahead = {
			requestClass: "read",
			refresh: async () => fresh,
			refreshAheadMs: 15 * 60_000,
		};
		expect(await vault.use(f, reference, owner, ahead, async (value) => value.accessToken)).toBe(
			fresh.accessToken,
		);
		held.resolve();
		expect(await failure(first)).toBeInstanceOf(CredentialError);
	});

	it("keeps a codec-failing answer sealed", async () => {
		const f = await hub();
		const owner = gmail();
		const reference = vault.create(f, owner, token(f.clock.wallMs() - 1));
		const broken = async () => ({
			kind: "gmail-oauth",
			accessToken: "",
			refreshToken: "",
			expiresAt: 0,
		});
		expect(
			await failure(vault.use(f, reference, owner, read(broken), async () => "")),
		).toBeInstanceOf(CredentialError);
		expect(vault.active(f, reference, owner)).toBe(false);
	});

	it("abandons an exchange at 30 s when the adapter ignores its signal", async () => {
		const f = await hub();
		const owner = gmail();
		const reference = vault.create(f, owner, token(f.clock.wallMs() - 1));
		let called = false;
		const stuck = () => {
			called = true;
			return new Promise<never>(() => {});
		};
		const work = vault.use(f, reference, owner, read(stuck), async () => "");
		await until(() => called && f.clock.pending() > 0);
		f.clock.advance(15_000);
		await sleep(5);
		f.clock.advance(15_000);
		expect(await failure(work)).toBeInstanceOf(CredentialError);
		expect(vault.active(f, reference, owner)).toBe(false);
		expect(f.clock.waits.every((ms) => ms <= 15_000)).toBe(true);
	});

	it("purges every row of one owner, in any status and kind, and leaves another owner's", async () => {
		const f = await hub();
		const account = ulid();
		const mail = { ownerKind: "account", ownerId: account, kind: "gmail-oauth" };
		const chat = { ownerKind: "account", ownerId: account, kind: "slack-token" };
		const other = gmail();
		const a = vault.create(f, mail, token(f.clock.wallMs() + HOUR));
		const b = vault.create(f, chat, {
			kind: "slack-token",
			accessToken: canary("sat"),
			expiresAt: null,
		});
		vault.invalidate(f, b, chat);
		const c = vault.create(f, other, token(f.clock.wallMs() + HOUR));
		expect(vault.purgeOwner(f, { ownerKind: "account", ownerId: account })).toBe(2);
		expect(vault.active(f, a, mail)).toBe(false);
		expect(vault.active(f, c, other)).toBe(true);
		expect(vault.purgeOwner(f, { ownerKind: "account", ownerId: account })).toBe(0);
	});
});

describe("with the sign-in flow", () => {
	const flowOf = (f: Fixture): SiwcSignIn =>
		createSiwcSignIn({
			clock: f.clock,
			store: f.store,
			audit: f.audit,
			auth: f.auth,
			sink: f.credentials.tokenSink,
			hints: f.credentials,
			instances: f.instances,
			gate: f.gate,
			callbackPort: 0,
		});

	// A sign-in once the browser has followed its authorization URL to the callback.
	async function browsed(
		f: Fixture,
		signIn: SiwcSignIn,
		instance: string,
	): Promise<SiwcSignInStarted> {
		const started = await f.net(() =>
			signIn.start({
				op: ulid(),
				instance,
				actor: CLI_ACTOR,
			}),
		);
		const answer = await f.fake.fetch(started.authorizationUrl, { redirect: "manual" });
		const location = new URL(answer.headers.get("location") ?? "");
		await new Promise<void>((resolve, reject) => {
			const sent = request(
				{
					host: "127.0.0.1",
					port: Number(location.port),
					path: `${location.pathname}${location.search}`,
					headers: { host: `127.0.0.1:${location.port}` },
				},
				(reply) => {
					reply.resume();
					reply.once("end", () => resolve());
				},
			);
			sent.once("error", reject);
			sent.end();
		});
		return started;
	}
	const signInThrough = async (f: Fixture, signIn: SiwcSignIn, instance: string) =>
		(await browsed(f, signIn, instance)).outcome;

	it.each(["signed-in", "cancelled"] as const)(
		"exchanges no code while a revocation for the saved sign-in is open (then %s)",
		async (kind) => {
			const f = await hub();
			const s = await signedIn(f);
			dueNow(f, s.reference);
			const stray = f.fake.issueTokens(s.clientId).refreshToken ?? "";
			const open = Promise.withResolvers<void>();
			const from = f.front.requests.length;
			// An incomplete refresh answer that holds a refresh token, whose revocation stays open.
			f.front.answerNext(tokenAnswer({ refresh_token: stray, token_type: "Bearer" }), {
				status: 200,
				after: open.promise,
			});
			await refusal(f, useToken(f, s), "REAUTH_REQUIRED");
			await until(() => revokeForms(f, from).length === 1);
			expect(revokeForms(f, from)[0]?.get("token")).toBe(stray);
			const exchanges = (): number =>
				formsAt(f, tokenPath, from).filter(
					(form) => form.get("grant_type") === "authorization_code",
				).length;
			const signIn = flowOf(f);
			try {
				const started = await browsed(f, signIn, s.instance);
				await until(() => signIn.flow(started.op)?.state === "exchanging");
				await sleep(50);
				expect(exchanges()).toBe(0);
				if (kind === "cancelled") started.cancel();
				else open.resolve();
				expect((await started.outcome).kind).toBe(kind);
				expect(exchanges()).toBe(kind === "cancelled" ? 0 : 1);
				expect(f.row(s.instance)?.signIn).toBe(
					kind === "cancelled" ? "reauth-required" : "signed-in",
				);
			} finally {
				open.resolve();
				signIn.close();
			}
		},
	);

	it("serves a sign-in the flow kept, then refreshes it once", async () => {
		const f = await hub();
		const instance = f.addInstance();
		const signIn = flowOf(f);
		try {
			const from = f.front.requests.length;
			expect(await signInThrough(f, signIn, instance)).toEqual({
				kind: "signed-in",
				planUsage: "on",
			});
			await signIn.settled();
			expect(revokeForms(f, from)).toEqual([]);
			const row = f.row(instance);
			const reference = row?.credential ?? "";
			expect(f.vault.rows().filter((entry) => entry.kind === "siwc")).toHaveLength(1);
			const first = await useToken(f, { instance, reference });
			expect(f.fake.accessGrant(first)?.state).toBe("active");
			dueNow(f, reference);
			const second = await useToken(f, { instance, reference });
			expect(second).not.toBe(first);
			expect(f.fake.accessGrant(second)?.state).toBe("active");
			expect(refreshes(f)).toHaveLength(1);
			expect(f.vault.rows().filter((entry) => entry.kind === "siwc")).toHaveLength(1);
		} finally {
			signIn.close();
		}
	});

	it.each([
		["endpoints stored by an earlier sign-in", true],
		["no endpoints ever stored", false],
	] as const)(
		"revokes once, through the sign-in, the grant a removed instance's keep refuses (%s)",
		async (_name, stored) => {
			const f = await hub();
			const instance = stored ? (await signedIn(f)).instance : f.addInstance();
			expect(await remove(f, instance)).toBeNull();
			await f.credentials.settled();
			expect(f.store.read((db) => readSiwcEndpoints(db)) !== undefined).toBe(stored);
			const signIn = flowOf(f);
			try {
				const from = f.front.requests.length;
				expect(await signInThrough(f, signIn, instance)).toEqual({
					kind: "refused",
					code: "SIGN_IN_FAILED",
				});
				await signIn.settled();
				await f.credentials.settled();
				const exchanges = formsAt(f, tokenPath, from).filter(
					(form) => form.get("grant_type") === "authorization_code",
				);
				expect(exchanges).toHaveLength(1);
				const token = f.fake.issued().refreshTokens.at(-1) ?? "";
				expect(
					revokeForms(f, from).map((form) => [form.get("token"), form.get("client_id")]),
				).toEqual([[token, exchanges[0]?.get("client_id")]]);
				expect(f.fake.refreshGrant(token)?.state).toBe("revoked");
				expect(f.vault.rows().filter((row) => row.ownerId === instance)).toEqual([]);
				expect(f.row(instance)).toBeUndefined();
			} finally {
				signIn.close();
			}
		},
	);
});
