import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeProviderConsent } from "../../src/policy/consent.ts";
import type { ProviderInstance } from "../../src/policy/instances.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { PolicyFixture } from "./policy-fixture.ts";

requireLoopbackNetworkGuard();
/** Endpoints that a test moves to another place, as a changed name record would. */
const moved = vi.hoisted(() => new Map<string, "local" | "local-network" | "cloud">());
/** Called while an endpoint is looked up, for what happens in the middle of a request. */
const duringLookup = vi.hoisted(() => vi.fn<() => unknown>());
vi.mock("../../src/policy/classification.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/policy/classification.ts")>();
	const { withStandInNames } = await import("./names.ts");
	return {
		...actual,
		async classifyEndpoint(...input: Parameters<typeof actual.classifyEndpoint>) {
			const found = await withStandInNames(() => actual.classifyEndpoint(...input));
			duringLookup();
			const destination = moved.get(found.endpoint);
			return destination ? { ...found, resolution: { ...found.resolution, destination } } : found;
		},
	};
});
const { envelope, misSigned, refusalOf, refused, tamper } = await import(
	"../m4-pending-admin/fixture.ts"
);
const { native } = await import("../m4-pending-admin/service-fixture.ts");
const { ENDPOINTS, PROVIDER_NAME, policyFixture, ROUTES, serverAt } = await import(
	"./policy-fixture.ts"
);
const { newId } = await import("../../src/kernel/ids.ts");
const { ProviderPolicyError } = await import("../../src/policy/provider-values.ts");

const LOOSEN = "policy.routing-loosen";
const AUTO = "policy.auto-draft-enable";
const PLAN = "responses-plan-v1";
/** A server that only the owner vouches for: the hub doesn't know its address. */
const SERVER = serverAt("cloud");
let p: PolicyFixture | undefined;
afterEach(async () => {
	moved.clear();
	duringLookup.mockReset();
	await p?.close();
	p = undefined;
});
async function setup(...ports: Parameters<typeof policyFixture>): Promise<PolicyFixture> {
	p = await policyFixture(...ports);
	return p;
}
const NETWORK = { deniedAddresses: [], deniedPorts: [], allowLocal: true };
const authorize = (
	{ consent, f }: PolicyFixture,
	target: Parameters<NativeProviderConsent["authorize"]>[1],
) => consent.authorize(f.device.peer, target, NETWORK, new AbortController().signal);

describe("policy.routing-loosen", () => {
	it.each([
		["email", "local-network", serverAt("network"), []],
		["email", "cloud-no-train", {}, []],
		["email", "cloud", SERVER, []],
		["chat", "local-network", serverAt("network"), ["training-off", "provider-named"]],
		["chat", "cloud-no-train", {}, ["training-off", "provider-named"]],
		["chat", "cloud", SERVER, ["training-off", "provider-named"]],
	] as const)("lets an account for %s use a %s provider as the owner saw it", async (...row) => {
		const [channel, destination, changes, acknowledgements] = row;
		const t = await setup();
		const account = channel === "email" ? t.f.createAccount() : t.chatAccount();
		const instance = t.providers.put(changes);
		const { profile, endpoint }: Pick<ProviderInstance, "profile" | "endpoint"> = {
			profile: "messages-api-v1",
			endpoint: ENDPOINTS.own,
			...changes,
		};
		const target = {
			accountId: account,
			instanceId: instance,
			profileId: profile,
			provider: channel === "email" ? ("gmail" as const) : ("slack" as const),
			providerName: PROVIDER_NAME,
			endpoint,
			destination,
			training: "no-train" as const,
		};
		await expect(authorize(t, target)).rejects.toBeInstanceOf(ProviderPolicyError);

		const { alias, createdAt } = t.f.account(account);
		expect((await t.approve(LOOSEN, [account, instance])).subject).toEqual({
			channel,
			account,
			alias,
			createdAt,
			...(channel === "email"
				? { address: "dytest-owner@example.invalid" }
				: { teamId: "T_DYTEST", selfUserId: "U_DYTEST" }),
			instance,
			providerName: PROVIDER_NAME,
			profile,
			endpoint,
			destination,
			training: "no-train",
			disclosureVersion: 1,
			acknowledgements,
		});
		expect(t.events()).toEqual([
			{
				action: "provider_consent.set",
				refs: { account, instance },
				actor: native.idOf(t.f.device),
			},
		]);
		// The stored consent is what was signed, and only that was confirmed.
		const stored = t.f.session.store.read((db) =>
			db.get<{ payload: string }>("SELECT payload FROM main.native_provider_consents"),
		);
		expect(JSON.parse(stored?.payload ?? "{}")).toMatchObject({
			target,
			acknowledgement: { providerNamed: channel === "chat", trainingOffAcknowledged: true },
		});
		await expect(authorize(t, target)).resolves.toMatchObject({ endpoint: target.endpoint });
		for (const other of [
			{ ...target, endpoint: "https://8.8.4.4/v1/chat" },
			{ ...target, providerName: "DYTEST other" },
			{ ...target, instanceId: t.providers.put(changes) },
		])
			await expect(authorize(t, other)).rejects.toBeInstanceOf(ProviderPolicyError);
		// The same endpoint leading somewhere else is another provider.
		moved.set(target.endpoint, destination === "local-network" ? "cloud" : "local-network");
		await expect(authorize(t, target)).rejects.toBeInstanceOf(ProviderPolicyError);
		// Nothing was asked for by itself.
		expect(t.drafting(account)).toBeUndefined();
	});

	it("refuses what the owner can't allow, and an allowance that already stands", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const refusal = (instance: string, id = account) => refusalOf(t.open(LOOSEN, [id, instance]));
		const provider = (changes: Partial<ProviderInstance>) => refusal(t.providers.put(changes));

		// The first needs no consent, and the others may never have the content.
		for (const changes of [
			serverAt("local"),
			{ training: "may-train" },
			{ ...SERVER, training: "may-train" },
			{ ...SERVER, endpoint: "http://8.8.8.8/v1/chat" },
			{ endpoint: ENDPOINTS.cloud },
			{ profile: PLAN },
		] as const)
			expect(await provider(changes)).toEqual(refused("STALE"));
		expect(await refusal(newId())).toEqual(refused("NOT_FOUND"));
		expect(await refusal(t.providers.put({}, newId()))).toEqual(refused("NOT_FOUND"));
		const instance = t.providers.put();
		expect(await refusal(instance, newId())).toEqual(refused("NOT_FOUND"));
		expect(await refusalOf(t.open(LOOSEN, [instance, account]))).toEqual(refused("NOT_FOUND"));

		await t.approve(LOOSEN, [account, instance]);
		expect(await refusal(instance)).toEqual(refused("STALE"));
		t.setStatus(account, "paused");
		expect(await refusal(instance)).toEqual(refused("STALE"));
		expect(t.events()).toHaveLength(1);
	});

	it.each([
		["a name past 64 letters", { name: "D".repeat(65) }],
		["a name with a hidden letter", { name: "DYTEST\u202eprovider" }],
		["an endpoint the contract can't show", { endpoint: "https://8.8.8.8/v1?key=DYTEST" }],
		["another provider's row", { id: "01JZZZZZZZZZZZZZZZZZZZZZZZ" }],
	])("refuses %s instead of changing what is shown", async (_what, changes) => {
		const t = await setup();
		const account = t.f.createAccount();
		const instance = t.providers.put();
		t.providers.change(instance, changes);
		expect(await refusalOf(t.open(LOOSEN, [account, instance]))).toEqual(refused("UNAVAILABLE"));
		expect(t.events()).toEqual([]);
	});

	it("needs a connected store of providers and its answer to where the endpoint leads", async () => {
		const t = await setup();
		const ids = [t.f.createAccount(), t.providers.put()] as const;
		const request = { kind: LOOSEN, ids };
		expect(await refusalOf((async () => t.service.open(t.f.device.peer, request))())).toEqual(
			refused("UNAVAILABLE"),
		);
		await t.service.locate(t.f.device.peer, request);
		t.f.time.mono += 5_001;
		expect(await refusalOf((async () => t.service.open(t.f.device.peer, request))())).toEqual(
			refused("UNAVAILABLE"),
		);
		await t.close();
		p = undefined;

		const bare = await setup({});
		const wanted = [bare.f.createAccount(), newId()] as const;
		for (const kind of [LOOSEN, AUTO] as const)
			expect(await refusalOf(bare.open(kind, wanted))).toEqual(
				refused("KIND_UNAVAILABLE", "INVALID_REQUEST"),
			);
	});
});

describe("policy.auto-draft-enable", () => {
	it("lets a provider on this computer draft by itself, for this account only", async () => {
		const t = await setup();
		const [account, other] = [t.f.createAccount(), t.f.createAccount()];
		const instance = t.providers.put(serverAt("local"));
		const { subject } = await t.approve(AUTO, [account, instance]);
		expect(subject).toEqual({
			channel: "email",
			account,
			alias: t.f.account(account).alias,
			createdAt: t.f.account(account).createdAt,
			address: "dytest-owner@example.invalid",
			instance,
			providerName: PROVIDER_NAME,
			profile: "chat-completions-v1",
			endpoint: ENDPOINTS.local,
			destination: "local",
			disclosureVersion: 1,
		});
		expect(t.drafting(account)).toMatchObject({ instanceId: instance, destination: "local" });
		expect(t.drafting(other)).toBeUndefined();
		expect(t.events()).toEqual([
			{ action: "auto_draft.enable", refs: { account, instance }, actor: expect.any(String) },
		]);
		expect(await refusalOf(t.open(AUTO, [account, instance]))).toEqual(refused("STALE"));
	});

	it("never lets a plan, a server on the network or one that may train draft by itself", async () => {
		const t = await setup();
		const account = t.chatAccount();
		const refusal = async (changes: Partial<ProviderInstance>, allowed: boolean) => {
			const instance = t.providers.put(changes);
			if (allowed) await t.approve(LOOSEN, [account, instance]);
			return refusalOf(t.open(AUTO, [account, instance]));
		};
		expect(await refusal(serverAt("network"), true)).toEqual(refused("STALE"));
		for (const changes of [{ profile: PLAN }, { training: "may-train" }] as const)
			expect(await refusal({ ...serverAt("local"), ...changes }, false)).toEqual(refused("STALE"));
		expect(t.drafting(account)).toBeUndefined();

		const instance = t.providers.put();
		await t.approve(LOOSEN, [account, instance]);
		await t.approve(AUTO, [account, instance]);
		expect(t.drafting(account)).toMatchObject({
			instanceId: instance,
			destination: "cloud-no-train",
		});
	});

	it("may use a server on the owner's word, but not draft there by itself", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const server = { ...SERVER, training: "no-train" } as const;
		const instance = t.providers.put(server);
		const { subject } = await t.approve(LOOSEN, [account, instance]);
		expect(subject).toMatchObject({ destination: "cloud", training: "no-train" });
		const target = {
			accountId: account,
			instanceId: instance,
			profileId: server.profile,
			provider: "gmail",
			providerName: PROVIDER_NAME,
			endpoint: server.endpoint,
			destination: "cloud",
			training: "no-train",
		} as const;
		expect(t.covers(target)).toBe(true);
		expect(t.maySelfDraft(target)).toBe(false);
		expect(await refusalOf(t.open(AUTO, [account, instance]))).toEqual(refused("STALE"));
		// Naming it anything else doesn't help.
		const posing = { ...target, destination: "cloud-no-train" } as const;
		expect(t.covers(posing)).toBe(false);
		expect(t.maySelfDraft(posing)).toBe(false);

		const here = t.providers.put(serverAt("local"));
		await t.approve(AUTO, [account, here]);
		expect(t.drafting(account)).toMatchObject({ instanceId: here, destination: "local" });
	});

	it("needs the consent for its account and provider at every step", async () => {
		const t = await setup();
		const [account, other] = [t.f.createAccount(), t.f.createAccount()];
		const instance = t.providers.put();
		const ids = [account, instance] as const;
		const takeBack = () => t.policy().withdraw(t.f.device.peer, ...ids);
		await t.approve(LOOSEN, [other, instance]);
		await t.approve(LOOSEN, [account, t.providers.put()]);
		expect(await refusalOf(t.open(AUTO, ids))).toEqual(refused("STALE"));

		await t.approve(LOOSEN, ids);
		const unchallenged = await t.open(AUTO, ids);
		takeBack();
		expect(await refusalOf(t.challenge(unchallenged))).toEqual(refused("STALE"));

		await t.approve(LOOSEN, ids);
		const unsigned = await t.challenge(await t.open(AUTO, ids));
		takeBack();
		expect(await refusalOf(t.accept(unsigned))).toEqual(refused("STALE"));

		// A consent given again is another one than the owner had when asking.
		await t.approve(LOOSEN, ids);
		const waiting = await t.challenge(await t.open(AUTO, ids));
		takeBack();
		await t.approve(LOOSEN, ids);
		expect(await refusalOf(t.accept(waiting))).toEqual(refused("STALE"));
		expect(t.drafting(account)).toBeUndefined();

		await t.approve(AUTO, ids);
		expect(t.drafting(account)).toMatchObject({ instanceId: instance });
		expect(t.drafting(other)).toBeUndefined();
	});

	it("moves to another provider only with a new approval", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const [first, second] = [
			t.providers.put(serverAt("local")),
			t.providers.put({ ...serverAt("local"), name: "DYTEST second" }),
		];
		await t.approve(AUTO, [account, first]);
		const earlier = t.draftRow();
		await t.approve(AUTO, [account, second]);
		expect(t.drafting(account)).toMatchObject({ instanceId: second });
		// The first provider's genuine row, put back behind the hub's back, is worth nothing.
		tamper(
			t.f,
			`UPDATE main.native_auto_drafts SET instance_id='${first}',payload='${earlier?.payload}',mac='${earlier?.mac}'`,
		);
		expect(t.draftRow()).toEqual(earlier);
		expect(t.drafting(account)).toBeUndefined();
	});

	it("ends with its consent, and a consent given again doesn't bring it back", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const instance = t.providers.put();
		await t.approve(LOOSEN, [account, instance]);
		await t.approve(AUTO, [account, instance]);
		const row = t.draftRow();
		expect(t.policy().withdraw(t.f.device.peer, account, instance)).toEqual({
			consentWithdrawn: true,
			autoDraftStopped: true,
		});
		expect(t.drafting(account)).toBeUndefined();
		await t.approve(LOOSEN, [account, instance]);
		expect(t.drafting(account)).toBeUndefined();
		tamper(
			t.f,
			`INSERT INTO main.native_auto_drafts VALUES('${account}','${instance}','${row?.payload}','${row?.mac}')`,
		);
		expect(t.drafting(account)).toBeUndefined();
	});
});

describe("automatic drafting that was approved", () => {
	it("isn't brought back by another device's consent once the first consent ended with its device", async () => {
		const t = await setup();
		const [account, instance] = [t.f.createAccount(), t.providers.put()];
		const second = await t.desktop();
		await t.approve(LOOSEN, [account, instance]);
		await t.approve(AUTO, [account, instance], second);
		expect(t.drafting(account)).toMatchObject({ instanceId: instance });
		await t.revoke(t.f.device, second);
		expect(t.drafting(account)).toBeUndefined();
		// The second device's own choice still stands, but it was made for the earlier consent.
		await t.approve(LOOSEN, [account, instance], second);
		expect(t.draftRow()).toMatchObject({ instance_id: instance });
		expect(t.drafting(account)).toBeUndefined();
		await t.approve(AUTO, [account, instance], second);
		expect(t.drafting(account)).toMatchObject({ instanceId: instance });
	});

	it("goes on when another provider is withdrawn", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const [drafting, other] = [t.providers.put(), t.providers.put()];
		for (const instance of [drafting, other]) await t.approve(LOOSEN, [account, instance]);
		await t.approve(AUTO, [account, drafting]);
		expect(t.policy().withdraw(t.f.device.peer, account, other)).toEqual({
			consentWithdrawn: true,
			autoDraftStopped: false,
		});
		expect(t.drafting(account)).toMatchObject({ instanceId: drafting });
	});

	it.each([
		["withdrawal", {}, { consentWithdrawn: true, autoDraftStopped: true }],
		["stop", serverAt("local"), { consentWithdrawn: false, autoDraftStopped: true }],
	] as const)("ends with a %s while its rows are gone, even if they come back", async (...row) => {
		const [by, provider, ended] = row;
		const t = await setup();
		const { peer } = t.f.device;
		const [account, instance] = [t.f.createAccount(), t.providers.put(provider)];
		const takeBack = () =>
			by === "stop"
				? t.policy().stopAutoDraft(peer, account)
				: t.policy().withdraw(peer, account, instance);
		if (by === "withdrawal") await t.approve(LOOSEN, [account, instance]);
		await t.approve(AUTO, [account, instance]);
		const target = t.drafting(account);
		if (!target) throw new Error("DYTEST choice missing");
		const given = t.events().map(({ refs }) => refs);

		const putBack = ["native_provider_consents", "native_auto_drafts"].flatMap((table) =>
			t.f.session.store
				.read((db) => db.all<Record<string, string>>(`SELECT * FROM main.${table}`))
				.map((held) => `INSERT INTO main.${table} VALUES('${Object.values(held).join("','")}');`),
		);
		tamper(t.f, "DELETE FROM main.native_provider_consents; DELETE FROM main.native_auto_drafts;");
		expect(takeBack()).toEqual(ended);
		expect(t.events().slice(given.length)).toMatchObject(given.map((refs) => ({ refs })));
		tamper(t.f, putBack.join(""));
		expect(t.draftRow()).toMatchObject({ instance_id: instance });
		expect([t.drafting(account), t.covers(target)]).toEqual([undefined, false]);

		// Nothing is left to end, so this only removes the rows.
		expect(takeBack()).toEqual({ consentWithdrawn: false, autoDraftStopped: false });
		expect(t.draftRow()).toBeUndefined();
		expect(t.events()).toHaveLength(2 * given.length);
	});
});

describe("what the owner's devices are told", () => {
	it("is every permission given or taken back, and nothing while nothing changes", async () => {
		const t = await setup();
		const { peer } = t.f.device;
		const [account, other] = [t.f.createAccount(), t.f.createAccount()];
		const [cloud, local] = [t.providers.put(), t.providers.put(serverAt("local"))];
		const withdraw = (id: string) => () => t.policy().withdraw(peer, id, cloud);
		const stop = (id: string) => () => t.policy().stopAutoDraft(peer, id);
		expect(await t.toldBy(() => t.approve(LOOSEN, [account, cloud]))).toEqual([account]);
		expect(await t.toldBy(() => t.approve(AUTO, [account, cloud]))).toEqual([account]);
		expect(await t.toldBy(() => t.approve(AUTO, [other, local]))).toEqual([other]);
		// The permission and the drafting that it allowed.
		expect(await t.toldBy(withdraw(account))).toEqual([account, account]);
		expect(await t.toldBy(stop(other))).toEqual([other]);
		for (const again of [withdraw(account), withdraw(other), stop(account), stop(other)])
			expect(await t.toldBy(again)).toEqual([]);
		// An approval that something overtook stores nothing.
		const waiting = await t.challenge(await t.open(LOOSEN, [account, cloud]));
		t.providers.change(cloud, { name: "DYTEST renamed" });
		const late = () => expect(t.accept(waiting)).rejects.toMatchObject({ code: "STALE" });
		expect(await t.toldBy(late)).toEqual([]);
		expect(t.told()).toEqual(t.events().map(({ refs }) => refs.account));
	});
});

describe("the routing rule", () => {
	it.each(ROUTES)("decides both approvals of %s", async (_what, kind, leads) => {
		const t = await setup();
		for (const place of ["local", "local-network", "cloud"] as const) {
			moved.set(kind.endpoint, place);
			const ids = [t.f.createAccount(), t.providers.put(kind)] as const;
			const destination = leads[place];
			// This computer needs no consent. Only here and at its own address a provider drafts alone.
			const alone = destination === "local" || destination === "cloud-no-train";
			for (const [approval, allowed] of [
				[LOOSEN, destination !== null && destination !== "local"],
				[AUTO, alone],
			] as const)
				if (allowed)
					expect((await t.approve(approval, ids)).subject).toMatchObject({ ...kind, destination });
				else
					expect(await refusalOf(t.open(approval, ids)), `${approval} ${place}`).toEqual(
						refused("STALE"),
					);
			expect(t.drafting(ids[0])?.destination).toBe(alone ? destination : undefined);
		}
	});
});

describe("between the review and the signature", () => {
	it.each([
		["name", { name: "DYTEST renamed" }],
		["endpoint", { endpoint: "https://8.8.4.4/v1/chat" }],
		["profile", { profile: "messages-api-v1" }],
		["training", { training: "may-train" }],
		["revision", {}],
	] as const)("a changed provider %s makes the approval worthless", async (_what, changes) => {
		const t = await setup();
		// The rule allows this address with either profile, so only the comparison refuses.
		const instance = t.providers.put({ ...SERVER, endpoint: ENDPOINTS.own });
		const waiting = await t.open(LOOSEN, [t.f.createAccount(), instance]);
		const signed = await t.challenge(waiting);
		t.providers.change(instance, changes);
		expect(await refusalOf(t.accept(signed))).toEqual(refused("STALE"));
		expect(t.events()).toEqual([]);
		// The change shows up at the next step too, whichever comes first.
		expect(await refusalOf(t.challenge(waiting))).toEqual(refused("STALE"));
	});

	it("so do an endpoint that leads elsewhere, a removed provider and a changed account", async () => {
		const t = await setup();
		const start = async () => {
			const [account, instance] = [t.f.createAccount(), t.providers.put(SERVER)];
			const id = await t.open(LOOSEN, [account, instance]);
			return { account, instance, id, challenge: await t.challenge(id) };
		};
		const cases = [await start(), await start(), await start(), await start()] as const;
		const [elsewhere, removed, renamed, unreachable] = cases;
		t.f.rename(renamed.account, "dytest-renamed");
		t.providers.remove(removed.instance);
		for (const { challenge } of [removed, renamed])
			expect(await refusalOf(t.accept(challenge))).toEqual(refused("STALE"));
		moved.set(SERVER.endpoint, "local-network");
		expect(await refusalOf(t.accept(elsewhere.challenge))).toEqual(refused("STALE"));
		moved.clear();
		// Without an answer nothing is stored either, but the same signature may be tried again.
		t.providers.change(unreachable.instance, { endpoint: "https://8.8.8.8/v1?DYTEST" });
		expect((await refusalOf(t.accept(unreachable.challenge))).code).toBe("UNAVAILABLE");
		expect(t.events()).toEqual([]);
	});

	it("a withdrawal overtakes an approval that is still waiting", async () => {
		const t = await setup();
		const [account, instance] = [t.f.createAccount(), t.providers.put()];
		const first = await t.open(LOOSEN, [account, instance]);
		const late = await t.open(LOOSEN, [account, instance]);
		const waiting = await t.challenge(late);
		await t.accept(await t.challenge(first));
		t.policy().withdraw(t.f.device.peer, account, instance);
		expect(await refusalOf(t.accept(waiting))).toEqual(refused("STALE"));
		expect(t.events().map(({ action }) => action)).toEqual([
			"provider_consent.set",
			"provider_consent.revoke",
		]);
	});

	it.each([
		[LOOSEN, "withdrawal", {}],
		[AUTO, "withdrawal", serverAt("local")],
		[AUTO, "stop", serverAt("local")],
	] as const)("%s ends with a %s at every step, although nothing is stored yet", async (...row) => {
		const [kind, by, provider] = row;
		const t = await setup();
		const { peer } = t.f.device;
		const ids = [t.f.createAccount(), t.providers.put(provider)] as const;
		const takeBack = vi.fn(() =>
			by === "stop" ? t.policy().stopAutoDraft(peer, ids[0]) : t.policy().withdraw(peer, ...ids),
		);

		const opened = await t.open(kind, ids);
		takeBack();
		expect(await refusalOf(t.challenge(opened))).toEqual(refused("STALE"));
		const challenged = await t.challenge(await t.open(kind, ids));
		takeBack();
		expect(await refusalOf(t.accept(challenged))).toEqual(refused("STALE"));
		// The hub has checked the PIN and looks the endpoint up once more before it stores anything.
		const signed = await t.challenge(await t.open(kind, ids));
		duringLookup.mockImplementationOnce(takeBack);
		expect(await refusalOf(t.accept(signed))).toEqual(refused("STALE"));
		expect(takeBack.mock.results.map(({ value }) => value)).toEqual(
			Array(3).fill({ consentWithdrawn: false, autoDraftStopped: false }),
		);
		expect(t.events()).toEqual([]);

		await t.approve(kind, ids);
		expect(t.events()).toHaveLength(1);
	});

	it("a consent that came meanwhile overtakes one too, even after it has ended", async () => {
		const t = await setup();
		const ids = [t.f.createAccount(), t.providers.put()] as const;
		const second = await t.desktop();
		const late = await t.challenge(await t.open(LOOSEN, ids, second), second);
		await t.approve(LOOSEN, ids);
		const drafting = await t.challenge(await t.open(AUTO, ids, second), second);
		// The consent ends with the device that gave it: only the audit log still tells of it.
		await t.revoke(t.f.device, second);
		expect(await refusalOf(t.accept(late, second))).toEqual(refused("STALE"));
		await t.approve(LOOSEN, ids, second);
		expect(await refusalOf(t.accept(drafting, second))).toEqual(refused("STALE"));
		expect(t.drafting(ids[0])).toBeUndefined();
	});

	it("taking one back leaves the approvals for other accounts and providers alone", async () => {
		const t = await setup();
		const { peer } = t.f.device;
		const [account, other] = [t.f.createAccount(), t.f.createAccount()];
		const [instance, second] = [t.providers.put(), t.providers.put()];
		const waiting = [];
		for (const [kind, ...ids] of [
			[LOOSEN, other, instance],
			[LOOSEN, account, second],
			[AUTO, other, t.providers.put(serverAt("local"))],
		] as const)
			waiting.push(await t.challenge(await t.open(kind, ids)));
		t.policy().withdraw(peer, account, instance);
		t.policy().stopAutoDraft(peer, account);
		// Nor can a device end one that it couldn't have asked for.
		const phone = await t.phone();
		for (const take of [
			() => t.policy().withdraw(phone.peer, other, instance),
			() => t.policy().stopAutoDraft(phone.peer, other),
		])
			expect(take).toThrow(expect.objectContaining({ code: "CAPABILITY_MISSING" }));
		for (const one of waiting) await t.accept(one);
		expect(t.events()).toHaveLength(3);
	});

	it("only one of two racing approvals is stored, with one audit event", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const [cloud, local] = [t.providers.put(), t.providers.put(serverAt("local"))];
		const race = async (kind: typeof LOOSEN | typeof AUTO, ids: readonly string[]) => {
			const waiting = [];
			for (const instance of ids)
				waiting.push(await t.challenge(await t.open(kind, [account, instance])));
			const settled = await Promise.allSettled(waiting.map((one) => t.accept(one)));
			return settled.map(({ status }) => status).sort();
		};
		expect(await race(LOOSEN, [cloud, cloud])).toEqual(["fulfilled", "rejected"]);
		expect(await race(AUTO, [cloud, local])).toEqual(["fulfilled", "rejected"]);
		expect(t.events().map(({ action }) => action)).toEqual([
			"provider_consent.set",
			"auto_draft.enable",
		]);
	});
});

describe("the approval itself", () => {
	it("takes the owner's PIN and the device's signature, once", async () => {
		const t = await setup();
		const [account, instance] = [t.f.createAccount(), t.providers.put()];
		const { peer } = t.f.device;
		const open = async () => t.challenge(await t.open(LOOSEN, [account, instance]));

		expect((await refusalOf(t.accept(await open(), t.f.device, "000000"))).wire).toBe(
			"PIN_INVALID",
		);
		const wrong = misSigned(envelope(await open(), t.f.device));
		expect(await refusalOf(t.service.accept(peer, "admin.v1", wrong))).toEqual(
			refused("SIGNATURE_INVALID"),
		);
		const forged = envelope(await open(), t.f.device, native.PIN, { digest: "0".repeat(64) });
		expect(await refusalOf(t.service.accept(peer, "admin.v1", forged))).toEqual(
			refused("CHALLENGE_INVALID"),
		);
		const other = envelope(await open(), t.f.device, native.PIN, { kind: AUTO });
		expect(await refusalOf(t.service.accept(peer, "admin.v1", other))).toEqual(
			refused("CHALLENGE_INVALID"),
		);
		expect(t.events()).toEqual([]);

		const signed = envelope(await open(), t.f.device);
		const audited = (): string[] =>
			t.f.session.store
				.read((db) =>
					db.all<{ action: string }>("SELECT action FROM main.audit_events ORDER BY seq"),
				)
				.map(({ action }) => action);
		const before = audited().length;
		await t.service.accept(peer, "admin.v1", signed);
		// One event for the choice, beside the PIN's own.
		expect(audited().slice(before)).toEqual(["pin.verified", "provider_consent.set"]);
		expect(await refusalOf(t.service.accept(peer, "admin.v1", signed))).toEqual(
			refused("CHALLENGE_INVALID"),
		);
		expect(t.events()).toHaveLength(1);
	});

	it("and taking it back belong to devices that may administer the hub", async () => {
		const t = await setup();
		const ids = [t.f.createAccount(), t.providers.put()] as const;
		const phone = await t.phone();
		for (const kind of [LOOSEN, AUTO] as const) {
			expect(await refusalOf(t.open(kind, ids, phone))).toEqual(
				refused("DEVICE_REFUSED", "FORBIDDEN"),
			);
			await t.approve(kind, ids);
		}
		for (const take of [
			() => t.policy().withdraw(phone.peer, ...ids),
			() => t.policy().stopAutoDraft(phone.peer, ids[0]),
		])
			expect(take).toThrow(expect.objectContaining({ code: "CAPABILITY_MISSING" }));
		expect(t.drafting(ids[0])).toBeDefined();
		expect(t.events()).toHaveLength(2);
	});

	it("ends with its time, its device and the hub's epoch", async () => {
		const t = await setup();
		const [account, instance] = [t.f.createAccount(), t.providers.put()];
		const id = await t.open(LOOSEN, [account, instance]);
		const late = await t.challenge(id);
		t.f.time.wall += 120_001;
		t.f.time.mono += 120_001;
		expect(await refusalOf(t.accept(late))).toEqual(refused("CHALLENGE_INVALID"));

		await t.approve(LOOSEN, [account, instance]);
		await t.approve(AUTO, [account, instance]);
		expect(t.drafting(account)).toBeDefined();
		const revoked = await t.challenge(await t.open(LOOSEN, [account, t.providers.put()]));
		await t.revoke(t.f.device);
		const events = t.events().length;
		expect((await refusalOf(t.accept(revoked))).code).toBe("DEVICE_REFUSED");
		expect(t.events()).toHaveLength(events);
		// What that device had allowed ends with it.
		expect(t.drafting(account)).toBeUndefined();
	});
});
