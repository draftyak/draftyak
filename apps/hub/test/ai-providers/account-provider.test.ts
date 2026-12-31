import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountProviderResult, AccountRouting } from "../../src/ai/account-provider.ts";
import type { EgressPolicy } from "../../src/plugins/broker/network/index.ts";
import type { ProviderInstance } from "../../src/policy/instances.ts";
import type { ProviderConsentTarget } from "../../src/policy/provider-values.ts";
import { dropPages } from "../../src/store/store.ts";
import { changedFile, overwritten, watchRenewed } from "../audit/segment-fixture.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { PolicyFixture } from "../m4-policy-approvals/policy-fixture.ts";

requireLoopbackNetworkGuard();
/** Endpoints that a test moves to another place, as a changed name record would, or to none. */
const moved = vi.hoisted(() => new Map<string, "local" | "local-network" | "cloud" | null>());
/** What the store sees of its files once this is set: how they were before a change. */
const times = vi.hoisted(() => ({ kept: undefined as Map<unknown, unknown> | undefined }));
vi.mock("node:fs", async (load) => {
	const actual = await load<typeof import("node:fs")>();
	const statSync = (...args: Parameters<typeof actual.statSync>): unknown =>
		times.kept?.get(args[0]) ?? actual.statSync(...args);
	return { ...actual, statSync };
});
/** Called while an endpoint is looked up, for what happens in the middle of a request. */
const duringLookup = vi.hoisted(() => vi.fn<() => unknown>());
vi.mock("../../src/policy/classification.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/policy/classification.ts")>();
	const { withStandInNames } = await import("../m4-policy-approvals/names.ts");
	return {
		...actual,
		async classifyEndpoint(...input: Parameters<typeof actual.classifyEndpoint>) {
			const found = await withStandInNames(() => actual.classifyEndpoint(...input));
			await duringLookup();
			const place = moved.get(found.endpoint);
			if (place === null) throw new actual.EndpointClassificationError();
			const destination = place ?? found.resolution.destination;
			return { ...found, resolution: { ...found.resolution, destination } };
		},
	};
});
const { tamper } = await import("../m4-pending-admin/fixture.ts");
const { native } = await import("../m4-pending-admin/service-fixture.ts");
const { ENDPOINTS, PROVIDER_NAME, policyFixture, serverAt } = await import(
	"../m4-policy-approvals/policy-fixture.ts"
);
const { advanceEpochForRestore } = await import("../../src/identity/devices.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { ProviderPolicyError } = await import("../../src/policy/provider-values.ts");

const LOOSEN = "policy.routing-loosen";
const AUTO = "policy.auto-draft-enable";
const HERE = serverAt("local");
const NEARBY = serverAt("network");
/** A server that only the owner vouches for: the hub doesn't know its address. */
const SERVER = serverAt("cloud");
const HOSTED = { profile: "messages-api-v1", endpoint: ENDPOINTS.own } as const;
let p: PolicyFixture | undefined;
afterEach(async () => {
	vi.restoreAllMocks();
	moved.clear();
	duringLookup.mockReset();
	await p?.close();
	p = undefined;
	times.kept = undefined;
});
async function setup(): Promise<PolicyFixture> {
	p = await policyFixture();
	return p;
}
const ownerOf = (t: PolicyFixture): string => native.owner(t.f.native);
/** What a service that drafts is told, inside its own transaction. */
const lookup = (t: PolicyFixture, account: string, owner = ownerOf(t)) =>
	t.f.session.store.write((tx) => t.choices().chosen(tx, owner, account));
const show = (t: PolicyFixture, account: string, device: TestDevice = t.f.device) =>
	t.choices().routing(device.peer, account);
const ask = async (
	t: PolicyFixture,
	accountId: string,
	instanceId: string | null,
	{ device = t.f.device, revision }: { device?: TestDevice; revision?: number } = {},
): Promise<AccountProviderResult> =>
	t.choices().choose(device.peer, {
		accountId,
		instanceId,
		revision: revision ?? (await show(t, accountId)).revision,
	});
/** A choice that has to count. */
const choose = async (...of: Parameters<typeof ask>): Promise<AccountRouting> => {
	const { outcome, routing } = await ask(...of);
	expect(outcome).toBe("chosen");
	return routing;
};
/** The lookup's answer for a choice that counts. */
const using = (instanceId: string) => ({ refusal: null, target: { instanceId } });
const denied = (work: Promise<unknown>, code: string): Promise<void> =>
	expect(work).rejects.toMatchObject({ code });
const NETWORK: EgressPolicy = { deniedAddresses: [], deniedPorts: [], allowLocal: true };
/** The check that every sender has to pass right before content leaves. */
const authorize = ({ consent, f }: PolicyFixture, target: ProviderConsentTarget) =>
	consent.authorize(f.device.peer, target, NETWORK, new AbortController().signal);
const rows = (t: PolicyFixture) =>
	t.f.session.store.read((db) =>
		db.all<Record<string, string | number>>("SELECT * FROM main.ai_account_providers"),
	);
/** The cells of a row, for a statement that puts it back. */
const cells = (row: Record<string, string | number> = {}): string =>
	Object.entries(row)
		.map(([column, value]) => `${column}='${value}'`)
		.join(",");
const events = (t: PolicyFixture) =>
	t.f.session.store
		.read((db) =>
			db.all<{ action: string; refs: string; actor: string }>(
				"SELECT action,refs,actor_id AS actor FROM main.audit_events WHERE action LIKE 'ai_account_provider.%' ORDER BY seq",
			),
		)
		.map(({ refs, ...event }) => ({ ...event, refs: JSON.parse(refs) }));

describe("the provider an account uses", () => {
	it("is the chosen one, as it is configured now, for this account only", async () => {
		const t = await setup();
		const [account, other] = [t.f.createAccount(), t.chatAccount()];
		const instance = t.providers.put({ ...HERE, revision: 7 });
		expect(lookup(t, account)).toEqual({ refusal: "not-chosen" });
		const shown = await choose(t, account, instance);
		expect(shown).toEqual({
			accountId: account,
			revision: expect.any(Number),
			providerId: instance,
			refusal: null,
			automatic: false,
			permissions: [],
		});
		expect(lookup(t, account)).toEqual({
			refusal: null,
			target: {
				accountId: account,
				instanceId: instance,
				profileId: HERE.profile,
				provider: "gmail",
				providerName: PROVIDER_NAME,
				endpoint: HERE.endpoint,
				destination: "local",
				training: "no-train",
			},
			configurationRevision: 7,
			revision: shown.revision,
		});
		// A new model or setting leaves what the owner chose as it was.
		t.providers.change(instance, {});
		expect(lookup(t, account)).toMatchObject({ refusal: null, configurationRevision: 8 });
		expect(lookup(t, other)).toEqual({ refusal: "not-chosen" });
		expect(events(t)).toEqual([
			{
				action: "ai_account_provider.chosen",
				refs: { account, instance },
				actor: native.idOf(t.f.device),
			},
		]);
	});

	it("needs a permission that counts, unless it runs on this computer", async () => {
		const t = await setup();
		for (const account of [t.f.createAccount(), t.chatAccount()])
			for (const changes of [SERVER, HOSTED, NEARBY]) {
				const instance = t.providers.put(changes);
				expect(await ask(t, account, instance)).toEqual({
					outcome: "refused",
					routing: await show(t, account),
				});
				await t.approve(LOOSEN, [account, instance]);
				expect(await choose(t, account, instance)).toMatchObject({ providerId: instance });
				expect(lookup(t, account)).toMatchObject(using(instance));
				t.policy().withdraw(t.f.device.peer, account, instance);
				expect(lookup(t, account)).toEqual({ refusal: "not-allowed" });
				expect(await show(t, account)).toMatchObject({ providerId: null, refusal: "not-allowed" });
			}
	});

	it("drafts by itself only if the owner allowed that to exactly this one", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const [first, second] = [t.providers.put(HERE), t.providers.put(HOSTED)];
		await t.approve(AUTO, [account, first]);
		expect(await choose(t, account, first)).toMatchObject({ automatic: true });
		await t.approve(LOOSEN, [account, second]);
		const chosen = await choose(t, account, second);
		expect(chosen).toMatchObject({ providerId: second, automatic: false });
		await t.approve(AUTO, [account, second]);
		expect(await show(t, account)).toEqual({ ...chosen, automatic: true });
		t.policy().stopAutoDraft(t.f.device.peer, account);
		expect(await show(t, account)).toEqual(chosen);
	});

	it("can't be one that may train, or one without an address its profile allows", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		for (const changes of [
			{ ...HERE, training: "may-train" },
			{ ...HERE, profile: HOSTED.profile },
			{ ...SERVER, profile: "responses-plan-v1" },
			{ ...SERVER, endpoint: "http://8.8.8.8/v1/chat" },
		] as const)
			expect(await ask(t, account, t.providers.put(changes))).toMatchObject({
				outcome: "refused",
			});
		expect(rows(t)).toEqual([]);
	});

	it.each<[string, Partial<ProviderInstance> | undefined]>([
		["is removed or put out of use", undefined],
		["has another name", { name: "DYTEST renamed" }],
		["has another address", { endpoint: "http://127.0.0.1:9090/v1/chat" }],
		["has another profile", HOSTED],
		["may train", { training: "may-train" }],
	])("is no other one when the instance %s", async (_what, changes) => {
		const t = await setup();
		const account = t.f.createAccount();
		const [instance, spare] = [t.providers.put(HERE), t.providers.put(HERE)];
		await choose(t, account, instance);
		if (changes) t.providers.change(instance, changes);
		else t.providers.remove(instance);
		expect(lookup(t, account)).toEqual({ refusal: "provider" });
		expect(await show(t, account)).toMatchObject({ providerId: null, refusal: "provider" });
		expect(rows(t)).toMatchObject([{ account_id: account, instance_id: instance }]);
		// Only the owner names another one.
		expect(await choose(t, account, spare)).toMatchObject({ providerId: spare });
		t.providers.put({ ...HERE, id: instance });
		expect(await show(t, account)).toMatchObject({ providerId: spare });
	});

	it("counts again when the instance is again what the owner chose", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const instance = t.providers.put(HERE);
		const shown = await choose(t, account, instance);
		for (const change of [
			() => t.providers.change(instance, { name: "DYTEST renamed" }),
			() => t.providers.remove(instance),
		]) {
			change();
			expect(lookup(t, account)).toEqual({ refusal: "provider" });
			t.providers.put({ ...HERE, id: instance });
			expect(lookup(t, account)).toMatchObject(using(instance));
			expect(await show(t, account)).toEqual(shown);
		}
	});

	it("isn't shown as chosen while its address leads elsewhere", async () => {
		const t = await setup();
		for (const [provider, place] of [
			[HERE, "local-network"],
			[SERVER, "local-network"],
			[HOSTED, "local"],
		] as const) {
			const account = t.f.createAccount();
			const instance = t.providers.put(provider);
			if (provider !== HERE) await t.approve(LOOSEN, [account, instance]);
			const shown = await choose(t, account, instance);
			moved.set(provider.endpoint, place);
			expect(await show(t, account)).toMatchObject({ providerId: null, refusal: "provider" });
			// Without an answer nobody knows better than the owner's choice.
			moved.set(provider.endpoint, null);
			expect(await show(t, account)).toMatchObject({ providerId: instance, refusal: null });
			moved.clear();
			expect(await show(t, account)).toEqual(shown);
		}
	});

	it("needs a new choice after its address moved, even if the owner allowed the new place", async () => {
		const t = await setup();
		const elsewhere = { providerId: null, refusal: "provider" };
		for (const provider of [SERVER, HERE]) {
			const account = t.f.createAccount();
			const instance = t.providers.put(provider);
			if (provider !== HERE) await t.approve(LOOSEN, [account, instance]);
			await choose(t, account, instance);
			moved.set(provider.endpoint, "local-network");
			t.policy().withdraw(t.f.device.peer, account, instance);
			expect(await show(t, account)).toMatchObject({ ...elsewhere, permissions: [] });
			await t.approve(LOOSEN, [account, instance]);
			expect(await show(t, account)).toMatchObject({
				...elsewhere,
				permissions: [{ providerId: instance, lapsed: null }],
			});
			await choose(t, account, instance);
			expect(await show(t, account)).toMatchObject({ providerId: instance, refusal: null });
			// Back at the first place it's again another one than chosen, and that place isn't allowed.
			moved.clear();
			expect(await show(t, account)).toMatchObject({
				...elsewhere,
				permissions: [{ providerId: instance, lapsed: "provider" }],
			});
		}
	});

	it("says where the provider was when it was chosen, so none that moved gets content", async () => {
		const t = await setup();
		for (const [provider, place] of [
			[HERE, "local-network"],
			[SERVER, "local"],
		] as const) {
			const account = t.f.createAccount();
			const instance = t.providers.put(provider);
			if (provider === SERVER) await t.approve(LOOSEN, [account, instance]);
			await choose(t, account, instance);
			moved.set(provider.endpoint, place);
			if (provider === HERE) await t.approve(LOOSEN, [account, instance]);
			// The lookup asks no network, so it still names the choice, with the place it was made for.
			const found = lookup(t, account);
			if (found.refusal !== null) throw new Error("DYTEST choice missing");
			await expect(authorize(t, found.target)).rejects.toThrow(ProviderPolicyError);
			// A sender that filled in the place it finds itself would get through.
			await expect(authorize(t, { ...found.target, destination: place })).resolves.toBeDefined();
			moved.clear();
			await expect(authorize(t, found.target)).resolves.toBeDefined();
		}
	});

	it("is judged by what holds when it is stored, not when its address was looked up", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const instance = t.providers.put(SERVER);
		await t.approve(LOOSEN, [account, instance]);
		const second = await t.desktop();
		const { revision } = await show(t, account);
		const meanwhile = (change: () => unknown): ReturnType<typeof ask> => {
			duringLookup.mockImplementationOnce(change);
			return ask(t, account, instance, { revision });
		};
		// Nobody has looked up where the new address leads.
		const elsewhere = { endpoint: "https://8.8.4.4/v1/chat" };
		await denied(
			meanwhile(() => t.providers.change(instance, elsewhere)),
			"UNAVAILABLE",
		);
		t.providers.change(instance, SERVER);
		const withdraw = () => t.policy().withdraw(t.f.device.peer, account, instance);
		expect(await meanwhile(withdraw)).toMatchObject({ outcome: "refused" });
		await t.approve(LOOSEN, [account, instance], second);
		await denied(
			meanwhile(() => t.revoke(t.f.device, second)),
			"DEVICE_REVOKED",
		);
		expect(duringLookup).toHaveBeenCalled();
		expect(rows(t)).toEqual([]);
	});

	it("isn't waited for once the hub closes", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const instance = t.providers.put(SERVER);
		await t.approve(LOOSEN, [account, instance]);
		const { revision } = await show(t, account);
		duringLookup.mockReset().mockReturnValue(new Promise(() => {}));
		const asked = [ask(t, account, instance, { revision }), show(t, account)];
		const refusals = asked.map((one) => denied(one, "UNAVAILABLE"));
		await vi.waitFor(() => expect(duringLookup).toHaveBeenCalledTimes(asked.length));
		await t.service.close();
		await Promise.all(refusals);
		expect(rows(t)).toEqual([]);
	});

	it("isn't waited for longer than four seconds when nobody answers for its address", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const instance = t.providers.put(SERVER);
		await t.approve(LOOSEN, [account, instance]);
		const { revision } = await show(t, account);
		duringLookup.mockReset().mockReturnValue(new Promise(() => {}));
		const { after } = t.f.clock;
		// Four seconds are over at once; every other wait takes its time.
		const waits = vi
			.spyOn(t.f.clock, "after")
			.mockImplementation(async (ms, signal) => (ms === 4_000 ? undefined : after(ms, signal)));
		expect(await show(t, account)).toMatchObject({
			permissions: [{ providerId: instance, lapsed: "other" }],
		});
		await denied(ask(t, account, instance, { revision }), "UNAVAILABLE");
		expect(waits.mock.calls.filter(([ms]) => ms === 4_000)).toHaveLength(2);
		expect(rows(t)).toEqual([]);
	});

	it("belongs to the owner: nobody else's account or instance is known", async () => {
		const t = await setup();
		const [account, stranger] = [t.f.createAccount(), newId()];
		const foreign = t.providers.put(HERE, stranger);
		const instance = t.providers.put(HERE);
		await denied(choose(t, account, foreign), "NOT_FOUND");
		await denied(choose(t, newId(), instance, { revision: 0 }), "NOT_FOUND");
		await denied(show(t, newId()), "NOT_FOUND");
		await choose(t, account, instance);
		expect(lookup(t, account, stranger)).toEqual({ refusal: "account" });
		expect(lookup(t, newId())).toEqual({ refusal: "account" });
	});

	it("goes to the first of two devices that choose at once", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const second = await t.desktop();
		const [one, two] = [t.providers.put(HERE), t.providers.put(HERE)];
		const { revision } = await show(t, account);
		const results = await Promise.all([
			ask(t, account, one, { revision }),
			ask(t, account, two, { device: second, revision }),
		]);
		expect(results.map(({ outcome }) => outcome).sort()).toEqual(["chosen", "stale"]);
		const won = results[0].outcome === "chosen" ? one : two;
		// The one that came too late is told what holds.
		for (const { routing } of results) expect(routing).toMatchObject({ providerId: won });
		expect(lookup(t, account)).toMatchObject(using(won));
		expect(events(t)).toHaveLength(1);
		// Having seen that, the other device may still change it, and take the choice back.
		expect(await choose(t, account, two, { device: second })).toMatchObject({ providerId: two });
		const cleared = await choose(t, account, null);
		expect(cleared).toMatchObject({ providerId: null, refusal: "not-chosen" });
		expect(await ask(t, account, one, { revision })).toEqual({
			outcome: "stale",
			routing: cleared,
		});
		expect(events(t).map(({ action }) => action)).toEqual([
			"ai_account_provider.chosen",
			"ai_account_provider.chosen",
			"ai_account_provider.cleared",
		]);
	});

	it("can be taken back while the account isn't active, but not chosen", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const instance = t.providers.put(HERE);
		await choose(t, account, instance);
		t.setStatus(account, "paused");
		const { revision } = await show(t, account);
		await denied(choose(t, account, instance), "NOT_FOUND");
		expect(await ask(t, account, null, { revision: revision - 1 })).toMatchObject({
			outcome: "stale",
		});
		await denied(choose(t, newId(), null, { revision: 0 }), "NOT_FOUND");
		expect(rows(t)).toMatchObject([{ account_id: account, instance_id: instance }]);
		expect(await choose(t, account, null)).toMatchObject({ providerId: null, refusal: "account" });
		expect(rows(t)).toEqual([]);
		t.setStatus(account, "active");
		expect(await show(t, account)).toMatchObject({ providerId: null, refusal: "not-chosen" });
	});

	it("is chosen by a device that may administer the hub, and seen by any that may read", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const instance = t.providers.put(HERE);
		const phone = await t.phone();
		await expect(choose(t, account, instance, { device: phone })).rejects.toMatchObject({
			code: "CAPABILITY_MISSING",
		});
		expect(rows(t)).toEqual([]);
		await choose(t, account, instance);
		expect(await show(t, account, phone)).toEqual(await show(t, account));
		await expect(choose(t, account, null, { device: phone })).rejects.toMatchObject({
			code: "CAPABILITY_MISSING",
		});
		expect(rows(t)).toHaveLength(1);
	});

	it("is never read from a row that isn't the hub's last word", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const [one, two] = [t.providers.put(HERE), t.providers.put(HERE)];
		await choose(t, account, one);
		const [first] = rows(t);
		await choose(t, account, two);
		// The earlier genuine row, as a copy of the database from before would bring it back.
		tamper(t.f, `UPDATE main.ai_account_providers SET ${cells(first)}`);
		expect(rows(t)).toEqual([first]);
		expect(lookup(t, account)).toEqual({ refusal: "unavailable" });
		expect(await show(t, account)).toMatchObject({ providerId: null, refusal: "unavailable" });
		// The owner can still choose again.
		await choose(t, account, two);
		tamper(t.f, `UPDATE main.ai_account_providers SET instance_id='${one}'`);
		expect(lookup(t, account)).toEqual({ refusal: "unavailable" });
	});

	it("isn't an earlier one once the entry about the last is gone, even if nothing shows it", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const [one, two] = [t.providers.put(HERE), t.providers.put(HERE)];
		await choose(t, account, one);
		const [first] = rows(t);
		await choose(t, account, two);
		const [last] = rows(t);
		// Every check reads the log's last entry again, so that must be another one.
		t.f.createAccount();
		const { audit, store } = t.f.session;
		const { filename, key } = t.f.native;
		const bytes = changedFile({ store, filename, key }, (run) => {
			run("DELETE FROM audit_events WHERE seq=?", [last?.audit_seq ?? null]);
			run(`UPDATE ai_account_providers SET ${cells(first)}`);
		});
		const check = (): void => store.read((db) => audit.verify(db));
		check();
		times.kept = overwritten(filename, bytes);
		// SQLite reads the file again once other pages have taken the place of its own in the memory.
		store.read(dropPages);
		expect(rows(t)).toEqual([first]);
		check();
		expect(lookup(t, account)).toEqual({ refusal: "unavailable" });
		await denied(ask(t, account, two, { revision: 0 }), "UNAVAILABLE");
	});

	it("can be taken back while its row is gone, and doesn't count when that comes back", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const instance = t.providers.put(HERE);
		await choose(t, account, instance);
		const [row] = rows(t);
		const { revision } = await show(t, account);
		tamper(t.f, "DELETE FROM main.ai_account_providers");
		const cleared = await choose(t, account, null, { revision });
		expect(cleared).toMatchObject({ providerId: null, refusal: "not-chosen" });
		const ended = { action: "ai_account_provider.cleared", refs: { account, instance } };
		expect(events(t).slice(1)).toMatchObject([ended]);
		const values = Object.values(row ?? {}).map((value) => `'${value}'`);
		tamper(t.f, `INSERT INTO main.ai_account_providers VALUES(${values.join(",")})`);
		expect(rows(t)).toEqual([row]);
		expect(lookup(t, account)).toEqual({ refusal: "unavailable" });
		// Nothing is left to take back, so this only removes the row.
		expect(await choose(t, account, null)).toEqual(cleared);
		expect(rows(t)).toEqual([]);
		expect(events(t).slice(1)).toMatchObject([ended]);
	});

	it("can be taken back even if its row names no provider at all", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const instance = t.providers.put(HERE);
		await choose(t, account, instance);
		tamper(t.f, `UPDATE main.ai_account_providers SET instance_id='${"!".repeat(26)}'`);
		expect(await show(t, account)).toMatchObject({ providerId: null, refusal: "unavailable" });
		expect(await choose(t, account, null)).toMatchObject({ refusal: "not-chosen" });
		expect(rows(t)).toEqual([]);
		expect(events(t).at(-1)).toMatchObject({
			action: "ai_account_provider.cleared",
			refs: { account, instance },
		});
	});

	it("is told to the owner's devices with every change, and only then", async () => {
		const t = await setup();
		const [account, other] = [t.f.createAccount(), t.f.createAccount()];
		const [instance, server] = [t.providers.put(HERE), t.providers.put(SERVER)];
		expect(await t.toldBy(() => choose(t, account, instance))).toEqual([account]);
		expect(await t.toldBy(() => choose(t, other, instance))).toEqual([other]);
		const nothing = async () => {
			expect(await ask(t, account, server)).toMatchObject({ outcome: "refused" });
			const late = await ask(t, account, null, { revision: 0 });
			expect(late).toMatchObject({ outcome: "stale" });
		};
		expect(await t.toldBy(nothing)).toEqual([]);
		expect(await t.toldBy(() => choose(t, account, null))).toEqual([account]);
		// There is nothing more to take back.
		expect(await t.toldBy(() => choose(t, account, null))).toEqual([]);
		const forget = () => t.f.session.store.write((tx) => t.choices().forget(tx, instance));
		expect(await t.toldBy(forget)).toEqual([other]);
		expect(t.told()).toEqual(events(t).map(({ refs }) => refs.account));
	});

	it("comes back from a backup, but not what a device of the time before had allowed", async () => {
		const t = await setup();
		const [account, other] = [t.f.createAccount(), t.f.createAccount()];
		const [cloud, local] = [t.providers.put(HOSTED), t.providers.put(HERE)];
		await t.approve(LOOSEN, [account, cloud]);
		await choose(t, account, cloud);
		await choose(t, other, local);
		// What restoring a backup does to the devices.
		const { registry, store } = t.f.native;
		store.write((tx) => advanceEpochForRestore(registry, tx));
		expect(lookup(t, account)).toEqual({ refusal: "not-allowed" });
		expect(lookup(t, other)).toMatchObject(using(local));
	});

	it("goes with its provider, and so does every permission of that one", async () => {
		const t = await setup();
		const [account, other] = [t.f.createAccount(), t.chatAccount()];
		const [gone, kept] = [t.providers.put(HOSTED), t.providers.put(HOSTED)];
		for (const id of [account, other])
			for (const instance of [gone, kept]) await t.approve(LOOSEN, [id, instance]);
		await t.approve(AUTO, [account, gone]);
		await choose(t, account, gone);
		const stays = await choose(t, other, kept);
		const [row] = rows(t).filter(({ instance_id }) => instance_id === gone);
		const earlier = t.events().length;

		const actor = { kind: "device", id: native.idOf(t.f.device) } as const;
		const forget = (): void => t.f.session.store.write((tx) => t.choices().forget(tx, gone, actor));
		forget();
		expect(await show(t, account)).toMatchObject({
			providerId: null,
			refusal: "not-chosen",
			automatic: false,
			permissions: [{ providerId: kept, lapsed: null }],
		});
		expect(t.draftRow()).toBeUndefined();
		expect(await show(t, other)).toEqual({
			...stays,
			permissions: stays.permissions.filter(({ providerId }) => providerId === kept),
		});
		const ended = (action: string, id: string) => ({
			action,
			refs: { account: id, instance: gone },
			actor: actor.id,
		});
		expect(t.events().slice(earlier)).toEqual([
			...[account, other].map((id) => ended("provider_consent.revoke", id)),
			ended("auto_draft.disable", account),
		]);
		expect(events(t).at(-1)).toEqual(ended("ai_account_provider.cleared", account));

		// The genuine row of before, put back, is not the hub's last word any more.
		const columns = Object.values(row ?? {}).map((value) => `'${value}'`);
		tamper(t.f, `INSERT INTO main.ai_account_providers VALUES(${columns.join(",")})`);
		expect(lookup(t, account)).toEqual({ refusal: "unavailable" });
		forget();
		const recorded = [t.events().length, events(t).length];
		forget();
		expect([t.events().length, events(t).length]).toEqual(recorded);
		expect(lookup(t, account)).toEqual({ refusal: "not-chosen" });
	});

	it("goes with its provider for good, even if its rows weren't there at that moment", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const instance = t.providers.put(HOSTED);
		await t.approve(LOOSEN, [account, instance]);
		await t.approve(AUTO, [account, instance]);
		expect(await choose(t, account, instance)).toMatchObject({ automatic: true });
		const { store } = t.f.session;
		const taken = ["native_provider_consents", "native_auto_drafts", "ai_account_providers"].map(
			(table) => {
				const row = store.read((db) =>
					db.get<Record<string, string | number>>(`SELECT * FROM main.${table}`),
				);
				tamper(t.f, `DELETE FROM main.${table}`);
				return { table, cells: Object.values(row ?? {}).map((value) => `'${value}'`) };
			},
		);
		store.write((tx) => t.choices().forget(tx, instance));
		for (const { table, cells } of taken)
			tamper(t.f, `INSERT INTO main.${table} VALUES(${cells.join(",")})`);
		expect(lookup(t, account)).toEqual({ refusal: "unavailable" });
		expect(t.drafting(account)).toBeUndefined();
		expect(await show(t, account)).toMatchObject({
			providerId: null,
			automatic: false,
			permissions: [],
		});
	});

	it("stays when the provider before it goes", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const [before, now] = [t.providers.put(HOSTED), t.providers.put(HOSTED)];
		for (const instance of [before, now]) {
			await t.approve(LOOSEN, [account, instance]);
			await t.approve(AUTO, [account, instance]);
			await choose(t, account, instance);
		}
		const chosen = await show(t, account);
		expect(chosen).toMatchObject({ providerId: now, automatic: true });
		const [earlier, recorded] = [t.events().length, events(t).length];
		t.f.session.store.write((tx) => t.choices().forget(tx, before));
		expect(await show(t, account)).toEqual({
			...chosen,
			permissions: chosen.permissions.filter(({ providerId }) => providerId === now),
		});
		const revoked = { action: "provider_consent.revoke", refs: { account, instance: before } };
		expect(t.events().slice(earlier)).toEqual([{ ...revoked, actor: null }]);
		expect(events(t)).toHaveLength(recorded);
	});

	it("goes by the audit entries that name its provider or account, and by no others", async () => {
		const t = await setup();
		const [account, other] = [t.f.createAccount(), t.f.createAccount()];
		const [instance, later] = [t.providers.put(HOSTED), t.providers.put(HOSTED)];
		for (const id of [account, other]) await t.approve(LOOSEN, [id, instance]);
		await t.approve(AUTO, [account, instance]);
		await t.approve(LOOSEN, [other, later]);
		for (const id of [account, other]) await choose(t, id, instance);
		await choose(t, other, later);
		const { session } = t.f;
		// Only a look-up authenticates the entries again. It reads neither the whole log nor renewals.
		const { scans, renewals } = watchRenewed(session, { account, provider: instance });
		session.store.write((tx) => t.choices().forget(tx, instance));
		expect(scans).toEqual([]);
		expect(renewals()).toEqual([]);
		vi.restoreAllMocks();
		expect(t.events().slice(-3)).toMatchObject([
			...[account, other].map((id) => ({
				action: "provider_consent.revoke",
				refs: { account: id, instance },
			})),
			{ action: "auto_draft.disable", refs: { account, instance } },
		]);
		expect(events(t).at(-1)).toMatchObject({
			action: "ai_account_provider.cleared",
			refs: { account, instance },
		});
		expect(await show(t, other)).toMatchObject({ providerId: later, refusal: null });
	});

	it("goes with the account", async () => {
		const t = await setup();
		const [account, other] = [t.f.createAccount(), t.f.createAccount()];
		const instance = t.providers.put(HERE);
		await choose(t, account, instance);
		await choose(t, other, instance);
		t.setStatus(account, "paused");
		expect(lookup(t, account)).toEqual({ refusal: "account" });
		t.f.session.store.write((tx) =>
			tx.run("UPDATE main.accounts SET account_json=NULL WHERE id=?", [account]),
		);
		expect(rows(t)).toMatchObject([{ account_id: other }]);
		expect(lookup(t, other)).toMatchObject(using(instance));
	});
});

it("takes neither the whole audit log nor an account's renewed sign-ins to find its choice", async () => {
	const t = await setup();
	const account = t.f.createAccount();
	const instances = [HOSTED, SERVER, NEARBY].map((provider) => t.providers.put(provider));
	for (const instance of instances) await t.approve(LOOSEN, [account, instance]);
	const [first = "", second = ""] = instances;
	await t.approve(AUTO, [account, first]);
	const { revision } = await choose(t, account, first);
	const seen = watchRenewed(t.f.session, { account });
	expect(lookup(t, account)).toMatchObject(using(first));
	expect(await show(t, account)).toMatchObject({ providerId: first, automatic: true });
	await choose(t, account, second, { revision });
	expect(await choose(t, account, null)).toMatchObject({ providerId: null });
	expect(seen.scans).toEqual([]);
	expect(seen.renewals()).toEqual([]);
});

describe("a permission", () => {
	it("names what no longer fits it", async () => {
		const t = await setup();
		const permitted = async (endpoint = SERVER.endpoint, chat = false) => {
			const account = chat ? t.chatAccount() : t.f.createAccount();
			const instance = t.providers.put({ ...SERVER, endpoint });
			await t.approve(LOOSEN, [account, instance]);
			return { account, instance };
		};
		const lapsed = async ({ account }: { account: string }) =>
			(await show(t, account)).permissions.map(({ lapsed: reason }) => reason);
		const cases = {
			counts: await permitted(undefined, true),
			renamed: await permitted(),
			gone: await permitted(),
			elsewhere: await permitted("https://8.8.4.4/v1/chat"),
			unknown: await permitted("https://1.1.1.1/v1/chat"),
			account: await permitted(),
		};
		expect(await show(t, cases.counts.account)).toEqual({
			accountId: cases.counts.account,
			revision: 0,
			providerId: null,
			refusal: "not-chosen",
			automatic: false,
			permissions: [{ providerId: cases.counts.instance, since: t.f.time.wall, lapsed: null }],
		});
		t.providers.change(cases.renamed.instance, { name: "DYTEST renamed" });
		t.providers.remove(cases.gone.instance);
		moved.set("https://8.8.4.4/v1/chat", "local-network");
		moved.set("https://1.1.1.1/v1/chat", null);
		t.f.rename(cases.account.account, "dytest-renamed");
		expect(await lapsed(cases.renamed)).toEqual(["provider"]);
		expect(await lapsed(cases.gone)).toEqual(["provider"]);
		expect(await lapsed(cases.elsewhere)).toEqual(["provider"]);
		expect(await lapsed(cases.unknown)).toEqual(["other"]);
		expect(await lapsed(cases.account)).toEqual(["account"]);
		expect(await lapsed(cases.counts)).toEqual([null]);
		// What fits again counts again.
		moved.clear();
		expect(await lapsed(cases.elsewhere)).toEqual([null]);
		expect(await lapsed(cases.unknown)).toEqual([null]);

		// A clock behind the moment it was given.
		const { wall } = t.f.time;
		t.f.time.wall = wall - 1;
		expect(await lapsed(cases.counts)).toEqual(["other"]);
		t.f.time.wall = wall;

		t.policy().withdraw(t.f.device.peer, cases.gone.account, cases.gone.instance);
		expect(await lapsed(cases.gone)).toEqual([]);
	});

	it("isn't listed, and allows nothing, once its row isn't the hub's last word", async () => {
		const t = await setup();
		const [account, other] = [t.f.createAccount(), t.f.createAccount()];
		const instance = t.providers.put(HOSTED);
		await t.approve(LOOSEN, [account, instance]);
		await choose(t, account, instance);
		const held = t.f.session.store.read((db) =>
			db.get<{ payload: string; mac: string }>(
				"SELECT payload,mac FROM main.native_provider_consents",
			),
		);
		const put = (of: string): void =>
			tamper(
				t.f,
				`INSERT INTO main.native_provider_consents VALUES('${of}','${instance}','${held?.payload}','${held?.mac}')`,
			);
		// The genuine row under another account, and then put back after it was withdrawn.
		put(other);
		expect(await show(t, other)).toMatchObject({ refusal: "not-chosen", permissions: [] });
		expect(await ask(t, other, instance)).toMatchObject({ outcome: "refused" });
		t.policy().withdraw(t.f.device.peer, account, instance);
		put(account);
		expect(lookup(t, account)).toEqual({ refusal: "not-allowed" });
		expect(await ask(t, account, instance)).toMatchObject({
			outcome: "refused",
			routing: { providerId: null, refusal: "not-allowed", permissions: [] },
		});
	});

	it("ends with the device that gave it", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const instance = t.providers.put(HOSTED);
		await t.approve(LOOSEN, [account, instance]);
		await t.approve(AUTO, [account, instance]);
		expect(await choose(t, account, instance)).toMatchObject({
			providerId: instance,
			automatic: true,
		});
		const second = await t.desktop();
		await t.revoke(t.f.device);
		expect(await show(t, account, second)).toMatchObject({
			providerId: null,
			refusal: "not-allowed",
			automatic: false,
			permissions: [{ providerId: instance, lapsed: "device" }],
		});
		expect(lookup(t, account)).toEqual({ refusal: "not-allowed" });
	});

	it("doesn't come back with its device's right to administer the hub", async () => {
		const t = await setup();
		const account = t.f.createAccount();
		const instance = t.providers.put(HOSTED);
		// One more, because no right is taken that only the asking device would keep.
		await t.desktop();
		const second = await t.desktop();
		const allow = async (device: TestDevice) => {
			for (const kind of [LOOSEN, AUTO] as const)
				await t.approve(kind, [account, instance], device);
		};
		await allow(second);
		const counts = {
			providerId: instance,
			refusal: null,
			automatic: true,
			permissions: [{ providerId: instance, lapsed: null }],
		};
		expect(await choose(t, account, instance, { device: second })).toMatchObject(counts);

		const again = await t.narrow(second, ["read", "approve"]);
		await t.restoreRights(second);
		expect(await show(t, account)).toMatchObject({
			providerId: null,
			refusal: "not-allowed",
			automatic: false,
			permissions: [],
		});
		expect(lookup(t, account)).toEqual({ refusal: "not-allowed" });
		// The choice itself stays: it needs no more than what the owner allows anew.
		await allow(again);
		expect(await show(t, account)).toMatchObject(counts);
		expect(lookup(t, account)).toMatchObject(using(instance));
	});
});
