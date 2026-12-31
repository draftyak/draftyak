import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { SIWC_FIXED_VALUES } from "../../../packages/protocol-siwc/src/siwc-l2.ts";
import { SiwcState } from "../../../packages/protocol-siwc/src/siwc-state.ts";
import { createInstanceLifecycleRegistry } from "../../hub/src/ai/instances/lifecycle.ts";
import type { HubStore } from "../../hub/src/index.ts";
import { SIWC_PLAN_SCOPE, SIWC_SCOPES } from "../src/auth-host.ts";
import { siwcSignInInstances } from "../src/compose.ts";
import { type SiwcCredentialValue, siwcRefreshDueAt } from "../src/credential.ts";
import {
	readSiwcState,
	type SiwcStateAsk,
	type SiwcStateCaller,
	SiwcStateError,
	siwcHostsFor,
} from "../src/state.ts";
import {
	API_KEY_AUTH,
	canary,
	credentialFixture,
	grant,
	instancesStub,
	revokePath,
	SIGN_IN_AUTH,
	type SiwcCredentialFixture,
	type SiwcGranted,
	type SiwcGrantOptions,
	ulid,
} from "./credential-fixture.ts";
import { SIWC_AUTH_ACCOUNT } from "./support/siwc-auth-front.ts";

// The state read over the rows that M7.S1's keep and M7.S3's refresh, disconnect and restore write.

type Fixture = SiwcCredentialFixture;
interface Signed extends SiwcGranted {
	readonly instance: string;
}

const SESSION: SiwcStateCaller = Object.freeze({ kind: "session" });
const device = (admin: boolean, ownApp: boolean): SiwcStateCaller =>
	Object.freeze({ kind: "device", admin, ownApp });
const OWN_APP = device(true, true);
const CALLERS = [SESSION, OWN_APP, device(true, false), device(false, true), device(false, false)];
const SIGNED_IN: SiwcState = {
	signIn: "signed-in",
	planUsage: "on",
	account: SIWC_AUTH_ACCOUNT.email ?? "",
	notice: null,
	path: "hub",
};
const fixtures: Fixture[] = [];

afterEach(async () => {
	for (const made of fixtures.splice(0)) await made.close();
});

async function hub(): Promise<Fixture> {
	const made = await credentialFixture();
	fixtures.push(made);
	made.compose();
	return made;
}

const asking = (instance: string, change: Partial<SiwcStateAsk> = {}): SiwcStateAsk => ({
	instance,
	caller: OWN_APP,
	mode: "sidecar",
	transfer: false,
	...change,
});

// The answer as a route gives it out, checked against its schema and frozen throughout.
function read(f: Fixture, instance: string, change: Partial<SiwcStateAsk> = {}): SiwcState {
	const answer = readSiwcState(f.store, f.instances, asking(instance, change));
	expect(SiwcState.parse(answer)).toStrictEqual(answer);
	expect(Object.isFrozen(answer)).toBe(true);
	expect(Object.isFrozen(answer.notice)).toBe(true);
	return answer;
}

function refusalOf(work: () => unknown): SiwcStateError {
	try {
		work();
	} catch (error) {
		expect(error).toBeInstanceOf(SiwcStateError);
		return error as SiwcStateError;
	}
	throw new Error("DYTEST: not refused");
}

async function signedIn(f: Fixture, options: Partial<SiwcGrantOptions> = {}): Promise<Signed> {
	const instance = f.addInstance();
	return { ...(await grant(f, { ...options, instance })), instance };
}

// A refresh that falls due and that the issuer refuses.
async function refusedRefresh(f: Fixture, s: Signed, code: string): Promise<void> {
	const due = siwcRefreshDueAt(f.vault.peek(s.reference)?.value as SiwcCredentialValue);
	f.clock.advance((due ?? 0) - f.clock.wallMs());
	const binding = { ownerKind: "provider", ownerId: s.instance, kind: "siwc" } as const;
	const use = f.net(() =>
		f.credentials.token(s.reference, binding, new AbortController().signal, async () => ""),
	);
	await expect(use).rejects.toMatchObject({ code });
}

async function disconnect(f: Fixture, instance: string): Promise<void> {
	const op = { id: ulid(), kind: "ai.credential-disconnect", ids: [instance] };
	const { signal } = new AbortController();
	const run = await f.net(() => f.credentials.disconnect(op, { signal }));
	expect(await run.done).toMatchObject({ ok: true });
}

const setColumn = (f: Fixture, instance: string, column: "account" | "notice", value: string) =>
	f.store.write((tx) => {
		tx.run(`UPDATE main.siwc_registrations SET ${column} = ? WHERE instance_id = ?`, [
			value,
			instance,
		]);
	});

describe("the state read", () => {
	it.each<[string, (f: Fixture) => Promise<string>, Partial<SiwcState>]>([
		[
			"an instance that never signed in",
			async (f) => f.addInstance(),
			{ signIn: "none", planUsage: "off", account: null },
		],
		["a sign-in with plan usage on", async (f) => (await signedIn(f)).instance, {}],
		[
			"a sign-in with plan usage off",
			async (f) => {
				const scopes = SIWC_SCOPES.filter((scope) => scope !== SIWC_PLAN_SCOPE);
				return (await signedIn(f, { scopes })).instance;
			},
			{ planUsage: "off" },
		],
		[
			"a declined sign-in",
			async (f) => (await signedIn(f, { tokens: false })).instance,
			{ signIn: "declined", planUsage: "off" },
		],
		[
			"a confirmed disconnect",
			async (f) => {
				const { instance } = await signedIn(f);
				await disconnect(f, instance);
				return instance;
			},
			{ signIn: "signed-out", planUsage: "off" },
		],
		[
			"a revoke that wasn't confirmed",
			async (f) => {
				const { instance } = await signedIn(f);
				f.fake.faults.add({ kind: "rate-limit", retryAfter: 1, path: revokePath });
				await disconnect(f, instance);
				return instance;
			},
			{ signIn: "signed-out", planUsage: "off", notice: { kind: "revoke-unconfirmed" } },
		],
		[
			"a refresh refused as unusable",
			async (f) => {
				const s = await signedIn(f);
				f.fake.enqueueTokenError({ error: "invalid_grant", grantType: "refresh_token" });
				await refusedRefresh(f, s, "REAUTH_REQUIRED");
				return s.instance;
			},
			{ signIn: "reauth-required" },
		],
		[
			"a refresh refused with invalid_client",
			async (f) => {
				const s = await signedIn(f);
				expect(f.fake.removeClient(s.clientId)).toBe(true);
				await refusedRefresh(f, s, "INVALID_CLIENT");
				return s.instance;
			},
			{ signIn: "reauth-required" },
		],
		[
			"a restore, which keeps no tokens",
			async (f) => {
				const { instance } = await signedIn(f);
				expect(f.vault.dropNonBuiltinRows()).toBe(1);
				await f.restart();
				return instance;
			},
			{ signIn: "signed-out", planUsage: "off", notice: { kind: "restored" } },
		],
		[
			"an expired transfer, whose sign-in may have finished",
			async (f) => {
				const { instance } = await signedIn(f);
				setColumn(f, instance, "notice", "transfer-expired");
				return instance;
			},
			{ notice: { kind: "transfer-expired", signInMayHaveFinished: true } },
		],
	])("answers for %s", async (_name, arrange, expected) => {
		const f = await hub();
		const instance = await arrange(f);
		expect(read(f, instance)).toStrictEqual({ ...SIGNED_IN, ...expected });
		expect(read(f, instance, { caller: SESSION })).toStrictEqual({
			...SIGNED_IN,
			...expected,
			path: null,
		});
	});

	it("gives an admin device the way it would sign in, and no other caller one", async () => {
		const f = await hub();
		const signed = await signedIn(f);
		for (const instance of [signed.instance, f.addInstance()])
			for (const transfer of [false, true]) {
				const path = (mode: SiwcStateAsk["mode"], caller: SiwcStateCaller) =>
					read(f, instance, { caller, mode, transfer }).path;
				expect(path("sidecar", device(true, true))).toBe("hub");
				expect(path("sidecar", device(true, false))).toBe("hub-app");
				expect(path("service", device(true, true))).toBe(transfer ? "transfer" : "cli");
				expect(path("service", device(true, false))).toBe(transfer ? "transfer" : "cli");
				for (const mode of ["sidecar", "service"] as const)
					for (const caller of [SESSION, device(false, true), device(false, false)])
						expect(path(mode, caller)).toBeNull();
			}
	});

	it("refuses an agent and any caller out of form before it looks at the instance or the store", () => {
		const instances = instancesStub();
		const instance = ulid();
		instances.lookup.set(instance, { name: "DYTEST plan", auth: SIGN_IN_AUTH });
		const callers: unknown[] = [
			undefined,
			null,
			"session",
			{},
			{ kind: "agent" },
			{ kind: "agent", admin: true, ownApp: true },
			{ kind: "session", admin: true },
			{ kind: "device" },
			{ kind: "device", admin: true },
			{ kind: "device", admin: 1, ownApp: true },
			{ kind: "device", admin: true, ownApp: "true" },
			{ ...OWN_APP, agent: true },
			[SESSION],
			Object.create(SESSION),
			Object.assign(Object.create({}), SESSION),
			new Proxy({ ...SESSION }, {}),
			Object.defineProperty({}, "kind", { get: () => "session", enumerable: true }),
		];
		const ask = asking(instance);
		const asks: unknown[] = [
			...callers.map((caller) => ({ ...ask, caller })),
			undefined,
			{ ...ask, extra: true },
			new Proxy(ask, {}),
		];
		const refused = asks.map((value) =>
			refusalOf(() =>
				readSiwcState(undefined as unknown as HubStore, instances, value as SiwcStateAsk),
			),
		);
		expect(refused.map(({ code }) => code)).toEqual(asks.map(() => "FORBIDDEN"));
		expect(instances.calls).toEqual([]);
	});

	it("finds no instance but one that signs in with ChatGPT", async () => {
		const f = await hub();
		const removed = await signedIn(f);
		f.instances.lookup.delete(removed.instance);
		const ids: unknown[] = [
			f.addInstance(API_KEY_AUTH),
			removed.instance,
			ulid(),
			"DYTEST",
			"",
			undefined,
			5,
		];
		for (const id of ids)
			expect(refusalOf(() => read(f, ulid(), { instance: id as string })).code).toBe("NOT_FOUND");
	});

	it("answers UNAVAILABLE with nothing else when the hub's mode or the row can't be read", () => {
		const instances = instancesStub();
		const instance = ulid();
		instances.lookup.set(instance, { name: "DYTEST plan", auth: SIGN_IN_AUTH });
		const planted = canary("planted");
		const store = (get: () => unknown) =>
			({ read: (work: (db: unknown) => unknown) => work({ get }) }) as unknown as HubStore;
		const empty = store(() => undefined);
		const failing = (): never => {
			throw new Error(planted);
		};
		const ask = asking(instance);
		const cases: (() => unknown)[] = [
			() => readSiwcState(store(failing), instances, ask),
			() =>
				readSiwcState(
					store(() => ({ instance_id: instance, planted })),
					instances,
					ask,
				),
			() => readSiwcState(empty, { describe: failing }, ask),
			() => readSiwcState(empty, instances, { ...ask, mode: planted as "service" }),
			() => readSiwcState(empty, instances, { ...ask, transfer: planted as unknown as boolean }),
		];
		expect(readSiwcState(empty, instances, ask).signIn).toBe("none");
		for (const work of cases) {
			const error = refusalOf(work);
			expect(error.code).toBe("UNAVAILABLE");
			expect(error.message).toBe("UNAVAILABLE");
			expect(error.cause).toBeUndefined();
			expect(inspect(error, { showHidden: true, depth: null })).not.toContain(planted);
		}
	});

	it("looks the instance up before its own read, since the hub's lookup may read the store", async () => {
		const f = await hub();
		const { instance } = await signedIn(f);
		const instances = siwcSignInInstances((id) => f.store.read(() => f.instances.lookup.get(id)));
		expect(readSiwcState(f.store, instances, asking(instance))).toStrictEqual(SIGNED_IN);
	});

	it("holds no token, code, ID token, client, host ID or subject, and writes and sends nothing", async () => {
		const f = await hub();
		const s = await signedIn(f);
		const form = new URLSearchParams(Buffer.from(f.front.requests.at(-1)?.body ?? []).toString());
		const secrets = [
			s.accessToken,
			s.refreshToken,
			...s.hint.split("."),
			form.get("code"),
			form.get("code_verifier"),
			s.clientId,
			s.hostId,
			s.reference,
			s.row.subject,
		].map((secret) => secret ?? "");
		expect(secrets.filter((secret) => secret.length < 10)).toEqual([]);
		const check = (): void => {
			const before = [f.events.length, f.front.requests.length];
			for (const caller of CALLERS) {
				const answer = read(f, s.instance, { caller });
				const shown = JSON.stringify(answer) + inspect(answer, { showHidden: true, depth: null });
				expect(secrets.filter((secret) => shown.includes(secret))).toEqual([]);
			}
			expect([f.events.length, f.front.requests.length]).toEqual(before);
		};
		check();
		f.fake.enqueueTokenError({ error: "invalid_grant", grantType: "refresh_token" });
		await refusedRefresh(f, s, "REAUTH_REQUIRED");
		check();
		await disconnect(f, s.instance);
		expect(read(f, s.instance).notice).toEqual({ kind: "revoke-unconfirmed" });
		check();
	});

	it("answers in its schema for every account and notice the table takes, and for no other", async () => {
		const f = await hub();
		const { instance } = await signedIn(f);
		const takes = (column: "account" | "notice", value: string): boolean => {
			try {
				setColumn(f, instance, column, value);
				return true;
			} catch {
				return false;
			}
		};
		const accounts = ["a@b", "a@@", `${"a".repeat(253)}@`, "DYTEST+a@b.example"];
		const outside = ["", "a@", "@ab", "abc", "a b@c", `${"a".repeat(254)}@`, "\u00e9@b.example"];
		for (const account of [...accounts, ...outside]) {
			const { success } = SiwcState.safeParse({ ...SIGNED_IN, account });
			expect([account, takes("account", account), success]).toEqual(
				outside.includes(account) ? [account, false, false] : [account, true, true],
			);
			if (success) expect(read(f, instance).account).toBe(account);
		}
		for (const notice of ["revoke-unconfirmed", "transfer-expired", "restored"]) {
			expect(takes("notice", notice)).toBe(true);
			expect(read(f, instance).notice?.kind).toBe(notice);
		}
		expect(takes("notice", "DYTEST")).toBe(false);
	});
});

describe("hostsFor", () => {
	it("gives a sign-in instance the issuer's and the API's host, and any other instance none", async () => {
		const instances = instancesStub();
		const [signIn, apiKey] = [ulid(), ulid()];
		instances.lookup.set(signIn, { name: "DYTEST plan", auth: SIGN_IN_AUTH });
		instances.lookup.set(apiKey, { name: "DYTEST key", auth: API_KEY_AUTH });
		const hostsFor = siwcHostsFor(instances);
		const hosts = [SIWC_FIXED_VALUES.issuerHost, SIWC_FIXED_VALUES.apiHost];
		expect(hosts).toEqual(["auth.openai.com", "api.openai.com"]);
		expect(hostsFor(signIn)).toEqual(hosts);
		expect(Object.isFrozen(hostsFor(signIn))).toBe(true);
		const lifecycle = createInstanceLifecycleRegistry<string>();
		lifecycle.registerInstanceHosts("siwc", hostsFor);
		const egress = ["api.openai.com"];
		expect(await lifecycle.destinationData(signIn, egress)).toEqual({
			pluginEgress: egress,
			instanceHosts: hosts,
		});
		for (const other of [apiKey, ulid()])
			expect(await lifecycle.destinationData(other, egress)).toEqual({
				pluginEgress: egress,
				instanceHosts: [],
			});
	});
});
