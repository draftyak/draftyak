import {
	type Challenge,
	DEVICE_API_ROUTES,
	type OperationReview,
} from "@draftyak/protocol/device-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountProviderResult, AccountRouting } from "../../src/ai/account-provider.ts";
import type { NewAiInstance } from "../../src/ai/instances/store.ts";
import type { NativeApprovalsHandle } from "../../src/identity/native-account-approvals.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import type { ProviderInstances } from "../../src/policy/instances.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";
import { closeRunning, runHub } from "../m4-device-routes/running.ts";
import { answer, http, prepareStandings, reply } from "../m4-device-routes/standings.ts";
import type { FakeDeviceIdentity } from "../support/fake-device/client.ts";
import type { PolicyFixture } from "./policy-fixture.ts";

requireLoopbackNetworkGuard();
/** Called with its signal before each lookup, for one that takes too long. */
const lookups = vi.hoisted(() => vi.fn<(signal: AbortSignal) => unknown>());
vi.mock("../../src/policy/classification.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/policy/classification.ts")>();
	const { withStandInNames } = await import("./names.ts");
	return {
		...actual,
		async classifyEndpoint(...input: Parameters<typeof actual.classifyEndpoint>) {
			await lookups(input[2]);
			return withStandInNames(() => actual.classifyEndpoint(...input));
		},
	};
});
const HubSessions = await import("../../src/lifecycle/session.ts");
const { nativeAiInstances, nativeApprovals } = HubSessions;
const { configuration, hosted, local } = await import("../ai-providers/instances-fixture.ts");
const { createNativeApprovalsHandle } = await import(
	"../../src/identity/native-account-approvals.ts"
);
const { nativePairingSas } = await import("../../src/identity/pairing-windows.ts");
const { systemClock } = await import("../../src/kernel/clock.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { sessionFixture } = await import("../lifecycle/session-helpers.ts");
const { envelope, misSigned } = await import("../m4-pending-admin/fixture.ts");
const { native } = await import("../m4-pending-admin/service-fixture.ts");
const { ENDPOINTS, PROVIDER_NAME, policyFixture, serverAt, standInProviders } = await import(
	"./policy-fixture.ts"
);

const LOOSEN = "policy.routing-loosen";
const AUTO = "policy.auto-draft-enable";
type Hub = Awaited<ReturnType<typeof runHub>>;
const closing: Array<() => Promise<void>> = [];
afterEach(async () => {
	await closeRunning();
	for (const close of closing.splice(0)) await close();
	vi.restoreAllMocks();
	lookups.mockReset();
});

/** The product's own listener; only the store of provider instances is a stand-in. */
function serve(files: SessionFixture, providerInstances: ProviderInstances): Promise<Hub> {
	const handles = new WeakMap<object, NativeApprovalsHandle>();
	const handleOf = (raw: unknown): NativeApprovalsHandle => {
		const session = raw as HubSession;
		const pairConfirmSas = nativePairingSas(session);
		const handle =
			handles.get(session) ??
			createNativeApprovalsHandle(session, files.key(), systemClock, {
				pairConfirmSas,
				providerInstances,
			});
		handles.set(session, handle);
		return handle;
	};
	vi.spyOn(HubSessions, "startNativeApprovals").mockImplementation(handleOf);
	vi.spyOn(HubSessions, "nativeApprovals").mockImplementation(handleOf);
	return runHub(files);
}
async function start() {
	const p: PolicyFixture = await policyFixture();
	closing.push(() => p.f.files.remove());
	const accounts = { email: p.f.createAccount(), chat: p.chatAccount() };
	await p.retire();
	return { p, accounts, owner: p.f.device, hub: await serve(p.f.files, p.providers.instances) };
}
function bytesFor({ port }: Hub, route: string, body?: unknown, id = ""): string {
	const found = DEVICE_API_ROUTES.find((row) => row.id === route);
	if (!found) throw new Error("DYTEST route missing");
	const text = body === undefined ? "" : canonicalize(body);
	return http(port, found.method, found.path.replace("<id>", id), [], text);
}
type Asked = [route: string, body?: unknown, id?: string];
/** One request on a connection of its own. */
async function ask<T>(hub: Hub, device: FakeDeviceIdentity, ...asked: Asked): Promise<T> {
	const { status, body } = await reply(hub.port, device, bytesFor(hub, ...asked));
	expect([status, body]).toEqual(["200", expect.any(String)]);
	return JSON.parse(Buffer.from(body, "latin1").toString("utf8")) as T;
}
const statusOf = (hub: Hub, device: FakeDeviceIdentity, ...asked: Asked): Promise<string> =>
	answer(hub.port, device, bytesFor(hub, ...asked));
async function challenged(hub: Hub, owner: FakeDeviceIdentity, kind: string, ids: string[]) {
	const { id } = await ask<{ id: string }>(hub, owner, "new-operation", { kind, ids });
	const review = await ask<OperationReview>(hub, owner, "operation-review", undefined, id);
	const challenge = await ask<Challenge>(hub, owner, "challenge", { kind: "admin.v1", id });
	return { id, review, challenge };
}
async function approve(hub: Hub, owner: FakeDeviceIdentity, kind: string, ids: string[]) {
	const { id, review, challenge } = await challenged(hub, owner, kind, ids);
	const signed = envelope(challenge, owner);
	expect(await ask(hub, owner, "admin", signed)).toEqual({ kind: "admin.v1", id });
	return review;
}
const withdrawPath = (account: string, instance: string): string =>
	`/api/v1/policy/providers/${account}/${instance}/withdraw`;
const stopPath = (account: string): string => `/api/v1/policy/auto-draft/${account}/stop`;
async function takeBack({ port }: Hub, owner: FakeDeviceIdentity, path: string): Promise<unknown> {
	const { status, body } = await reply(port, owner, http(port, "POST", path));
	expect(status).toBe("200");
	return JSON.parse(body);
}
const rows = ({ session }: Hub, table: string): number =>
	session.store.read((db) => db.get<{ n: number }>(`SELECT count(*) AS n FROM main.${table}`))?.n ??
	-1;
const actions = ({ session }: Hub): string[] =>
	session.store
		.read((db) =>
			db.all<{ action: string }>(
				"SELECT action FROM main.audit_events WHERE action LIKE 'provider_consent.%' OR action LIKE 'auto_draft.%' ORDER BY seq",
			),
		)
		.map(({ action }) => action);

it("allows a provider and its drafting with the PIN, and takes both back at once", async () => {
	const { p, accounts, owner, hub } = await start();
	const instance = p.providers.put();
	for (const [channel, account] of Object.entries(accounts)) {
		const shown = { account, channel, instance, providerName: PROVIDER_NAME };
		expect(await approve(hub, owner, LOOSEN, [account, instance])).toMatchObject({
			kind: LOOSEN,
			subject: { ...shown, endpoint: ENDPOINTS.own, destination: "cloud-no-train" },
		});
		expect(await approve(hub, owner, AUTO, [account, instance])).toMatchObject({
			kind: AUTO,
			subject: { ...shown, endpoint: ENDPOINTS.own, destination: "cloud-no-train" },
		});
	}
	const { email, chat } = accounts;
	expect(await takeBack(hub, owner, stopPath(email))).toEqual({
		consentWithdrawn: false,
		autoDraftStopped: true,
	});
	expect([rows(hub, "native_auto_drafts"), rows(hub, "native_provider_consents")]).toEqual([1, 2]);
	expect(await takeBack(hub, owner, withdrawPath(chat, instance))).toEqual({
		consentWithdrawn: true,
		autoDraftStopped: true,
	});
	expect(await takeBack(hub, owner, withdrawPath(email, instance))).toEqual({
		consentWithdrawn: true,
		autoDraftStopped: false,
	});
	// Nothing is left, so taking it back again changes nothing.
	for (const path of [stopPath(chat), withdrawPath(chat, instance)])
		expect(await takeBack(hub, owner, path)).toEqual({
			consentWithdrawn: false,
			autoDraftStopped: false,
		});
	const allowed = ["provider_consent.set", "auto_draft.enable"];
	expect(actions(hub)).toEqual([
		...allowed,
		...allowed,
		"auto_draft.disable",
		"provider_consent.revoke",
		"auto_draft.disable",
		"provider_consent.revoke",
	]);
});

it("answers each refusal with its fixed code, and says nothing about the account or provider", async () => {
	const printed: string[] = [];
	for (const stream of [process.stdout, process.stderr])
		vi.spyOn(stream, "write").mockImplementation((chunk) => {
			printed.push(String(chunk));
			return true;
		});
	for (const method of ["log", "info", "warn", "error", "debug"] as const)
		vi.spyOn(console, method).mockImplementation((...parts) => {
			printed.push(parts.map(String).join(" "));
		});
	const { p, accounts, owner, hub } = await start();
	const { email } = accounts;
	const provider = p.providers.put();
	const open = (kind: string, ids: string[]) =>
		statusOf(hub, owner, "new-operation", { kind, ids });

	expect(await open(LOOSEN, [email])).toBe("400 INVALID_REQUEST");
	expect(await open(LOOSEN, [email, email])).toBe("400 INVALID_REQUEST");
	expect(await open("policy.routing-tighten", [email, provider])).toBe("400 INVALID_REQUEST");
	expect(await open(LOOSEN, [email, newId()])).toBe("404 NOT_FOUND");
	expect(await open(LOOSEN, [provider, email])).toBe("404 NOT_FOUND");
	const local = p.providers.put(serverAt("local"));
	expect(await open(LOOSEN, [email, local])).toBe("409 STALE");
	expect(await open(AUTO, [email, provider])).toBe("409 STALE");
	const hidden = p.providers.put({ name: "DYTEST\u202ehidden" });
	expect(await open(LOOSEN, [email, hidden])).toBe("503 UNAVAILABLE");

	const first = await challenged(hub, owner, LOOSEN, [email, provider]);
	const signed = envelope(first.challenge, owner, "000000");
	expect(await statusOf(hub, owner, "admin", signed)).toBe("403 PIN_INVALID");
	const second = await challenged(hub, owner, LOOSEN, [email, provider]);
	expect(await statusOf(hub, owner, "admin", misSigned(envelope(second.challenge, owner)))).toBe(
		"403 SIGNATURE_INVALID",
	);
	const third = await challenged(hub, owner, LOOSEN, [email, provider]);
	p.providers.change(provider, { name: "DYTEST renamed" });
	expect(await statusOf(hub, owner, "admin", envelope(third.challenge, owner))).toBe("409 STALE");
	// Taking the provider back counts for an approval that waits, although there is nothing to end.
	const fourth = await challenged(hub, owner, LOOSEN, [email, provider]);
	expect(await takeBack(hub, owner, withdrawPath(email, provider))).toEqual({
		consentWithdrawn: false,
		autoDraftStopped: false,
	});
	expect(await statusOf(hub, owner, "admin", envelope(fourth.challenge, owner))).toBe("409 STALE");
	expect(rows(hub, "native_provider_consents")).toBe(0);
	await approve(hub, owner, LOOSEN, [email, provider]);
	expect(await open(LOOSEN, [email, provider])).toBe("409 STALE");

	// The routes that take something back have no body, no query and no other method.
	const path = withdrawPath(email, provider);
	const raw = (...parts: Parameters<typeof http> extends [number, ...infer Rest] ? Rest : never) =>
		answer(hub.port, owner, http(hub.port, ...parts));
	expect(await raw("GET", path)).toBe("400 INVALID_REQUEST");
	expect(await raw("POST", `${path}?now=1`)).toBe("404 NOT_FOUND");
	expect(await raw("POST", withdrawPath(email, "x".repeat(26)))).toBe("400 INVALID_REQUEST");
	expect(await raw("POST", path, [], "{}")).toBe("400 INVALID_REQUEST");
	expect(rows(hub, "native_provider_consents")).toBe(1);
	expect(await raw("POST", path, ["Content-Length: 0"])).toBe("200");

	const audit = hub.session.store.read((db) =>
		db.all("SELECT action,actor_kind,actor_id,refs FROM main.audit_events"),
	);
	expect(audit.length).toBeGreaterThan(5);
	for (const text of [printed.join("\n"), JSON.stringify(audit)])
		for (const secret of [
			"dytest-owner@",
			new URL(ENDPOINTS.own).hostname,
			"DYTEST renamed",
			PROVIDER_NAME,
			native.PIN,
		])
			expect(text).not.toContain(secret);
});

it("takes both only from a confirmed device that may administer the hub", async () => {
	const files = sessionFixture("draftyak-policy-standings-");
	closing.push(() => files.remove());
	const { identities } = await prepareStandings(files);
	const providers = standInProviders();
	const ids = [newId(), providers.put()] as [string, string];
	const network = vi.fn(providers.instances.network);
	const hub = await serve(files, { ...providers.instances, network });
	for (const [standing, identity] of Object.entries(identities)) {
		const allowed = standing === "desktop";
		for (const kind of [LOOSEN, AUTO])
			expect(await statusOf(hub, identity, "new-operation", { kind, ids }), standing).toBe(
				allowed ? "404 NOT_FOUND" : "403 FORBIDDEN",
			);
		for (const path of [withdrawPath(...ids), stopPath(ids[0])])
			expect(await answer(hub.port, identity, http(hub.port, "POST", path)), standing).toBe(
				allowed ? "200" : "403 FORBIDDEN",
			);
	}
	// Only the desktop's requests ever caused a lookup.
	expect(network).toHaveBeenCalledTimes(2);
	expect(actions(hub)).toEqual([]);
});

/** A hub over its own store of provider instances. */
async function real() {
	const p = await policyFixture();
	closing.push(() => p.f.files.remove());
	const userId = native.owner(p.f.native);
	const [account, chat] = [p.f.createAccount(), p.chatAccount()];
	const phone = await p.phone();
	await p.retire();
	const hub = await runHub(p.f.files);
	const { records } = nativeAiInstances(hub.session);
	return {
		...{ hub, files: p.f.files, owner: p.f.device, phone, account, chat, userId, records },
		create: (input: NewAiInstance): string =>
			hub.session.store.write((tx) => records.create(tx, userId, input).id),
	};
}

it("approves the owner's own provider instances as they are stored", async () => {
	const { hub, owner, account, userId, records, create } = await real();
	const instance = create(hosted({ training: "no-train" }));
	const setState = (state: "enabled" | "disabled"): unknown =>
		hub.session.store.write((tx) => records.setState(tx, userId, instance, state));
	const opened = (kind: string, id = instance): Promise<string> =>
		statusOf(hub, owner, "new-operation", { kind, ids: [account, id] });
	for (const kind of [LOOSEN, AUTO]) {
		expect(await opened(kind, newId())).toBe("404 NOT_FOUND");
		setState("disabled");
		expect(await opened(kind)).toBe("404 NOT_FOUND");
		setState("enabled");
		expect(await approve(hub, owner, kind, [account, instance])).toMatchObject({
			kind,
			subject: { account, instance, providerName: "Messages", endpoint: ENDPOINTS.own },
		});
	}
	expect(await opened(LOOSEN, create(hosted()))).toBe("409 STALE");
	// Taking it back doesn't ask whether the provider is still in use.
	setState("disabled");
	expect(await takeBack(hub, owner, withdrawPath(account, instance))).toEqual({
		consentWithdrawn: true,
		autoDraftStopped: true,
	});
});

describe("the provider an account uses", () => {
	const routingPath = (account: string): string => `/api/v1/ai/accounts/${account}/routing`;
	const providerPath = (account: string): string => `/api/v1/ai/accounts/${account}/provider`;
	const choice = ({ port }: Hub, account: string, instanceId: string | null, revision: number) =>
		http(port, "PUT", providerPath(account), [], canonicalize({ instanceId, revision }));
	async function sent<T>({ port }: Hub, device: FakeDeviceIdentity, request: string): Promise<T> {
		const { status, body } = await reply(port, device, request);
		expect(status).toBe("200");
		return JSON.parse(body) as T;
	}
	const show = (hub: Hub, device: FakeDeviceIdentity, account: string) =>
		sent<AccountRouting>(hub, device, http(hub.port, "GET", routingPath(account)));
	const choose = (hub: Hub, owner: FakeDeviceIdentity, ...of: [string, string | null, number]) =>
		sent<AccountProviderResult>(hub, owner, choice(hub, ...of));

	it("is the one that its owner allowed and chose, until that provider changes", async () => {
		const { hub, owner, phone, account, userId, records, create } = await real();
		const instance = create(hosted({ training: "no-train" }));
		const nothing = { accountId: account, providerId: null, automatic: false };
		expect(await choose(hub, owner, account, instance, 0)).toEqual({
			outcome: "refused",
			routing: { ...nothing, revision: 0, refusal: "not-chosen", permissions: [] },
		});
		await approve(hub, owner, LOOSEN, [account, instance]);
		await approve(hub, owner, AUTO, [account, instance]);
		const permission = { providerId: instance, since: expect.any(Number), lapsed: null };
		const { outcome, routing } = await choose(hub, owner, account, instance, 0);
		expect(outcome).toBe("chosen");
		expect(routing).toEqual({
			accountId: account,
			revision: expect.any(Number),
			providerId: instance,
			refusal: null,
			automatic: true,
			permissions: [permission],
		});
		expect(await show(hub, phone, account)).toEqual(routing);
		expect(await choose(hub, owner, account, null, 0)).toEqual({ outcome: "stale", routing });

		// A model is a setting: the revision a draft is made for moves, the choice stays.
		const chosen = () =>
			hub.session.store.write((tx) =>
				nativeApprovals(hub.session).get().providers?.chosen(tx, userId, account),
			);
		const configure = (revision: number, changes: Partial<NewAiInstance>) =>
			hub.session.store.write((tx) =>
				records.configure(
					tx,
					userId,
					instance,
					revision,
					configuration(hosted({ training: "no-train", ...changes })),
				),
			);
		const seen = { refusal: null, target: { instanceId: instance, destination: "cloud-no-train" } };
		expect(chosen()).toMatchObject({ ...seen, configurationRevision: 1 });
		configure(1, { model: "dytest-model" });
		expect(chosen()).toMatchObject({ ...seen, configurationRevision: 2 });
		expect(await show(hub, owner, account)).toEqual(routing);

		const gone = {
			...routing,
			...nothing,
			refusal: "provider",
			permissions: [{ ...permission, lapsed: "provider" }],
		};
		const setState = (state: "enabled" | "disabled"): unknown =>
			hub.session.store.write((tx) => records.setState(tx, userId, instance, state));
		setState("disabled");
		expect(await show(hub, owner, account)).toEqual(gone);
		expect(chosen()).toEqual({ refusal: "provider" });
		setState("enabled");
		expect(await show(hub, owner, account)).toEqual(routing);
		await nativeAiInstances(hub.session).remove(userId, instance, () => {});
		const left = await show(hub, owner, account);
		expect(left).toEqual({
			...{ ...nothing, refusal: "not-chosen", permissions: [] },
			revision: expect.any(Number),
		});
		expect(await choose(hub, owner, account, null, routing.revision)).toEqual({
			outcome: "stale",
			routing: left,
		});
	});

	const NO = { training: "no-train" } as const;
	const server = (address: string, format: "json_schema" | "json_object" = "json_schema") => ({
		endpoint: `${address}/v1/chat/completions`,
		format,
		allowPlaintextLan: false,
	});
	const [HERE, THERE, AWAY] = ["http://127.0.0.1:8080", "http://127.0.0.1:9090", "https://8.8.8.8"];
	const change = ({ port }: Hub, instance: string, seen: number, changes: object): string => {
		const body = canonicalize({ configurationRevision: seen, ...changes });
		return http(port, "PUT", `/api/v1/ai/instances/${instance}`, [], body);
	};
	const unused = (account: string) => ({
		accountId: account,
		revision: expect.any(Number),
		providerId: null,
		refusal: "not-chosen",
		automatic: false,
		permissions: [],
	});

	it.each<
		[string, NewAiInstance, setting: object, other: object, kinds: (typeof LOOSEN | typeof AUTO)[]]
	>([
		[
			"answer about training",
			hosted(NO),
			{ model: "dytest-model" },
			{ training: "may-train" },
			[LOOSEN, AUTO],
		],
		[
			"address on this computer",
			local({ ...server(HERE), ...NO }),
			{ server: server(HERE, "json_object") },
			{ server: server(THERE), ...NO },
			[AUTO],
		],
		[
			"address on the internet",
			local({ ...server(AWAY), ...NO }),
			{ server: server(AWAY, "json_object") },
			{ server: server(HERE), ...NO },
			[LOOSEN],
		],
	])("ends with its %s, and doesn't come back with it", async (_, input, setting, other, kinds) => {
		const { hub, owner, account, chat, userId, records, create } = await real();
		const kept = await choose(hub, owner, chat, create(local(NO)), 0);
		expect(kept.outcome).toBe("chosen");
		const instance = create(input);
		for (const kind of kinds) await approve(hub, owner, kind, [account, instance]);
		const { outcome, routing } = await choose(hub, owner, account, instance, 0);
		expect([outcome, routing.automatic]).toEqual(["chosen", kinds.includes(AUTO)]);

		let revision = 1;
		const save = async (changes: object): Promise<void> => {
			const saved = await sent(hub, owner, change(hub, instance, revision++, changes));
			expect(saved).toMatchObject({
				outcome: "saved",
				instance: { configurationRevision: revision },
			});
		};
		// Nobody was asked about the model or the format.
		await save(setting);
		expect(await show(hub, owner, account)).toEqual(routing);
		await save(other);
		expect(await show(hub, owner, account)).toEqual(unused(account));
		const { endpoint, format, allowPlaintextLan } = input;
		await save({ ...NO, ...(format && { server: { endpoint, format, allowPlaintextLan } }) });
		expect(hub.session.store.read((db) => records.get(db, userId, instance))).toMatchObject({
			endpoint,
			...NO,
		});
		expect(await show(hub, owner, account)).toEqual(unused(account));
		expect(await show(hub, owner, chat)).toEqual(kept.routing);

		const end = { [LOOSEN]: "provider_consent.revoke", [AUTO]: "auto_draft.disable" };
		expect(
			hub.session.store.read((db) =>
				db.all(
					"SELECT action,actor_id AS actor,refs FROM main.audit_events WHERE action IN('provider_consent.revoke','auto_draft.disable','ai_account_provider.cleared') ORDER BY seq",
				),
			),
		).toEqual(
			[...kinds.map((kind) => end[kind]), "ai_account_provider.cleared"].map((action) => ({
				action,
				actor: native.idOf(owner),
				refs: canonicalize({ account, instance }),
			})),
		);
	});

	it("ends with such a change or keeps all as it was, from a hub's first request on", async () => {
		const { hub: first, files, owner, account, create } = await real();
		const instance = create(hosted(NO));
		const allow = async (hub: Hub): Promise<AccountRouting> => {
			for (const kind of [LOOSEN, AUTO]) await approve(hub, owner, kind, [account, instance]);
			const { revision } = await show(hub, owner, account);
			const { routing } = await choose(hub, owner, account, instance, revision);
			expect(routing).toMatchObject({ providerId: instance, automatic: true });
			return routing;
		};
		const allowed = await allow(first);
		const providers = nativeApprovals(first.session).get().providers ?? expect.unreachable();
		vi.spyOn(providers, "forget").mockImplementationOnce(() => {
			throw new Error("DYTEST-PRIVATE");
		});
		const trains = (hub: Hub): string => change(hub, instance, 1, { training: "may-train" });
		expect(await answer(first.port, owner, trains(first))).toBe("503 UNAVAILABLE");
		expect(await show(first, owner, account)).toEqual(allowed);
		await closeRunning();

		const next = await runHub(files);
		// The revision is still the first one, so nothing of the refused change was kept.
		expect(await sent(next, owner, trains(next))).toMatchObject({ outcome: "saved" });
		expect(await show(next, owner, account)).toEqual(unused(account));
		await sent(next, owner, change(next, instance, 2, NO));
		// The owner can allow all of it again, with the PIN.
		await allow(next);
	});

	it("doesn't hold up a hub that closes while an address is looked up", async () => {
		const { hub, files, owner, account, create } = await real();
		const here = create(local({ training: "no-train" }));
		const { promise: begun, resolve } = Promise.withResolvers<AbortSignal>();
		lookups.mockImplementationOnce((signal) => {
			resolve(signal);
			return new Promise(() => {});
		});
		const asked = answer(hub.port, owner, choice(hub, account, here, 0));
		const signal = await begun;
		await closeRunning();
		// Not its time limit, but the hub ended the lookup.
		expect(signal.reason).toMatchObject({ name: "AbortError" });
		expect(await asked).not.toBe("200");
		const nothing = { revision: 0, providerId: null, refusal: "not-chosen" };
		expect(await show(await runHub(files), owner, account)).toMatchObject(nothing);
	});

	it("answers each refusal with its fixed code", async () => {
		const { hub, owner, phone, account, chat, create } = await real();
		const { port } = hub;
		const here = create(local({ training: "no-train" }));
		const asked = (device: FakeDeviceIdentity, request: string) => answer(port, device, request);
		expect(await asked(phone, choice(hub, account, here, 0))).toBe("403 FORBIDDEN");
		expect(await asked(owner, choice(hub, account, newId(), 0))).toBe("404 NOT_FOUND");
		expect(await asked(owner, choice(hub, newId(), here, 0))).toBe("404 NOT_FOUND");
		expect(await asked(owner, http(port, "GET", routingPath(newId())))).toBe("404 NOT_FOUND");
		for (const body of ["{}", "[]", `{"instanceId":"${here}"}`, `{"instanceId":1,"revision":0}`])
			expect(await asked(owner, http(port, "PUT", providerPath(account), [], body))).toBe(
				"400 INVALID_REQUEST",
			);
		for (const request of [
			http(port, "PUT", providerPath(account)),
			http(port, "GET", providerPath(account)),
			http(port, "POST", routingPath(account)),
			http(port, "GET", routingPath("x".repeat(26))),
		])
			expect(await asked(owner, request)).toBe("400 INVALID_REQUEST");
		expect(await asked(owner, http(port, "GET", `${routingPath(account)}?now=1`))).toBe(
			"404 NOT_FOUND",
		);
		// None of these chose anything.
		expect(await show(hub, owner, account)).toMatchObject({ revision: 0, refusal: "not-chosen" });
		expect(await choose(hub, owner, chat, here, 0)).toMatchObject({ outcome: "chosen" });
	});
});
