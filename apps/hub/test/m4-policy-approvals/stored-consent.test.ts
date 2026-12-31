import { createHmac } from "node:crypto";
import { inspect } from "node:util";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderChoice, ProviderConsentRecord } from "../../src/policy/consent-record.ts";
import type {
	ProviderConsentAcknowledgement,
	ProviderConsentTarget,
	ProviderDestination,
} from "../../src/policy/provider-values.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { PolicyFixture } from "./policy-fixture.ts";

requireLoopbackNetworkGuard();
const { native } = await import("../m4-pending-admin/service-fixture.ts");
const { ENDPOINTS, PROVIDER_NAME, policyFixture, ROUTES, serverAt } = await import(
	"./policy-fixture.ts"
);
const { newId } = await import("../../src/kernel/ids.ts");
const { withNetworkTestHooks } = await import("../../src/plugins/broker/network/test-context.ts");
const { ProviderPolicyError, providerConsentPinScope } = await import(
	"../../src/policy/consent.ts"
);

const HERE = "127.0.0.1";
const NEARBY = "10.254.13.37";
const PUBLIC = "8.8.8.8";
const SERVER = "https://model.example.com/v1/chat/completions";
const NETWORK = { deniedAddresses: [], deniedPorts: [], allowLocal: true };
const GIVEN: ProviderConsentAcknowledgement = Object.freeze({
	providerNamed: true,
	trainingOffAcknowledged: true,
});
type Row = { readonly payload: string; readonly mac: string };

let p: PolicyFixture;
let account: string;
const failures: unknown[] = [];
beforeEach(async () => {
	p = await policyFixture();
	account = p.chatAccount();
	failures.length = 0;
});
afterEach(() => p.close());

const provider = (changes: Partial<ProviderConsentTarget> = {}): ProviderConsentTarget => ({
	accountId: account,
	instanceId: newId(),
	profileId: "chat-completions-v1",
	provider: "slack",
	providerName: PROVIDER_NAME,
	endpoint: SERVER,
	destination: "cloud",
	training: "no-train",
	...changes,
});
const prove = (scope: string) =>
	p.f.session.pins.verify(native.owner(p.f.native), native.PIN, scope);
async function give(target: ProviderConsentTarget, device = p.f.device): Promise<void> {
	const proof = await prove(providerConsentPinScope("set", target, GIVEN));
	p.consent.set(device.peer, target, GIVEN, proof);
}
/** Asks for a route while every name leads to this address. */
const route = (
	target: ProviderConsentTarget,
	address: string | (() => string) = PUBLIC,
	network = NETWORK,
	signal = new AbortController().signal,
) =>
	withNetworkTestHooks(
		{
			resolve: async () => [
				{ address: typeof address === "string" ? address : address(), family: 4 },
			],
		},
		() => p.consent.authorize(p.f.device.peer, target, network, signal),
	);
const check = (target: ProviderConsentTarget, issued: Awaited<ReturnType<typeof route>>): void =>
	p.inScope((scope) => p.consent.revalidate(scope, p.f.device.peer, target, issued));
/** Whether it worked; every refusal is the one fixed error. */
async function works(work: () => unknown): Promise<boolean> {
	try {
		await work();
		return true;
	} catch (error) {
		failures.push(error);
		expect(error).toBeInstanceOf(ProviderPolicyError);
		return false;
	}
}
const consentRow = ({ accountId, instanceId }: ProviderConsentTarget): Row => {
	const row = p.f.session.store.read((db) =>
		db.get<Row>(
			"SELECT payload,mac FROM main.native_provider_consents WHERE account_id=? AND instance_id=?",
			[accountId, instanceId],
		),
	);
	if (!row) throw new Error("DYTEST consent missing");
	return row;
};
const recordOf = (row: Row): ProviderConsentRecord => JSON.parse(row.payload);
/** Signs any text as the hub signs its own rows, whatever it says. */
function signed(payload: string, choice: ProviderChoice = "provider-consent"): Row {
	const key = p.f.key.derive("approvals");
	const mac = createHmac("sha256", key)
		.update(`draftyak/${choice}/v1\n`)
		.update(payload)
		.digest("hex");
	key.fill(0);
	return { payload, mac };
}
/** Writes past the hub, as somebody with the open database could. */
function put({ accountId, instanceId }: ProviderConsentTarget, { payload, mac }: Row): void {
	p.f.session.store.write((db) => {
		db.run("INSERT OR REPLACE INTO main.native_provider_consents VALUES(?,?,?,?)", [
			accountId,
			instanceId,
			payload,
			mac,
		]);
	});
}

describe("a stored consent", () => {
	it("holds only the destination that the routing rule gives, even in a row the hub signed", async () => {
		const every: readonly ProviderDestination[] = [
			"local",
			"local-network",
			"cloud-no-train",
			"cloud",
			"cloud-consumer-plan",
		];
		for (const [what, { profile: profileId, endpoint }, leads] of ROUTES)
			for (const destination of every) {
				const target = provider({ profileId, endpoint, destination });
				// This computer needs no consent, so it gets none.
				const fits = destination !== "local" && Object.values(leads).includes(destination);
				expect(await works(() => give(target)), `${what}: ${destination}`).toBe(fits);
				if (!fits) {
					// The same with a genuine consent's own event and a signature over the wrong name.
					const genuine = provider({ instanceId: target.instanceId });
					await give(genuine);
					put(target, signed(canonicalize({ ...recordOf(consentRow(genuine)), target })));
				}
				for (const [place, address] of [
					["local", HERE],
					["local-network", NEARBY],
					["cloud", PUBLIC],
				] as const)
					expect(
						await works(async () => check(target, await route(target, address))),
						`${what}: ${destination} at ${address}`,
					).toBe(leads[place] === destination);
				expect(p.maySelfDraft(target), `${what}: ${destination}`).toBe(
					destination === "local"
						? leads.local === "local"
						: fits && destination === "cloud-no-train",
				);
			}
	});

	it("is worth nothing with any part changed, signed or not", async () => {
		const target = provider();
		await give(target);
		const row = consentRow(target);
		const record = recordOf(row);
		expect(signed(canonicalize(record))).toEqual(row);
		const other = newId();
		const { version: _version, ...unversioned } = record;
		const changed: readonly unknown[] = [
			...[
				{ version: 2 },
				{ extra: true },
				{ deviceId: other },
				{ ownerId: other },
				{ epoch: record.epoch + 1 },
				{ accountGeneration: record.accountGeneration + 1 },
				{ at: record.at - 1 },
				{ revoked: true },
				{ auditSeq: record.auditSeq + 1 },
				{ auditSeq: record.auditSeq - 1 },
				{ auditMac: "0".repeat(64) },
				{ acknowledgement: { ...GIVEN, trainingOffAcknowledged: false } },
				{ acknowledgement: { ...GIVEN, providerNamed: false } },
				{ acknowledgement: { trainingOffAcknowledged: true } },
				{ target: { ...target, accountId: other } },
				{ target: { ...target, instanceId: other } },
				{ target: { ...target, providerName: "DYTEST other" } },
				{ target: { ...target, endpoint: "https://other.example.com/v1/chat/completions" } },
				{ target: { ...target, training: "may-train" } },
				{ target: { ...target, extra: true } },
			].map((change) => ({ ...record, ...change })),
			unversioned,
			[record],
			null,
		];
		for (const one of changed) {
			put(target, signed(canonicalize(one)));
			expect(await works(() => route(target)), inspect(one)).toBe(false);
		}
		// Neither another order of the same content nor the signature of the other choice will do.
		put(target, signed(JSON.stringify(Object.fromEntries(Object.entries(record).reverse()))));
		expect(await works(() => route(target))).toBe(false);
		put(target, signed(row.payload, "auto-draft"));
		expect(await works(() => route(target))).toBe(false);
		const nearby = { ...target, destination: "local-network" } as const;
		put(target, { ...row, payload: canonicalize({ ...record, target: nearby }) });
		expect(await works(() => route(nearby, NEARBY))).toBe(false);
		put(target, row);
		expect(await works(() => route(target))).toBe(true);
	});

	it("can't be moved to another account or provider", async () => {
		const target = provider();
		await give(target);
		const row = consentRow(target);
		const second = p.chatAccount();
		for (const moved of [
			{ ...target, instanceId: newId() },
			{ ...target, accountId: second },
			{ ...target, accountId: second, instanceId: newId() },
		]) {
			const rows = [row, signed(canonicalize({ ...recordOf(row), target: moved }))];
			for (const one of rows) {
				put(moved, one);
				expect(await works(() => route(moved))).toBe(false);
			}
			// Nor does it take the place of a consent that the other one has itself.
			await give(moved);
			expect(await works(() => route(moved))).toBe(true);
			for (const one of rows) {
				put(moved, one);
				expect(await works(() => route(moved))).toBe(false);
			}
		}
		expect(await works(() => route(target))).toBe(true);
	});

	it("lets nothing draft for another account either", async () => {
		const [mail, other] = [p.f.createAccount(), p.f.createAccount()];
		const instance = p.providers.put(serverAt("local"));
		await p.approve("policy.auto-draft-enable", [mail, instance]);
		const row = p.draftRow();
		if (!row) throw new Error("DYTEST choice missing");
		const record = recordOf(row);
		for (const one of [
			row,
			signed(
				canonicalize({ ...record, target: { ...record.target, accountId: other } }),
				"auto-draft",
			),
		]) {
			p.f.session.store.write((db) => {
				db.run("INSERT OR REPLACE INTO main.native_auto_drafts VALUES(?,?,?,?)", [
					other,
					instance,
					one.payload,
					one.mac,
				]);
			});
			expect(p.drafting(other)).toBeUndefined();
		}
		expect(p.drafting(mail)).toMatchObject({ instanceId: instance });
	});
});

describe("the PIN proof for a consent", () => {
	it("is good for the provider it was made for, once, and spent by any other", async () => {
		const target = provider();
		const { peer } = p.f.device;
		const set = (of: ProviderConsentTarget, proof: Awaited<ReturnType<typeof prove>>) =>
			works(() => p.consent.set(peer, of, GIVEN, proof));
		const own = providerConsentPinScope("set", target, GIVEN);
		for (const changes of [
			{ destination: "local-network" },
			{ endpoint: "https://other.example.com/v1/chat/completions" },
			{ providerName: "DYTEST other" },
			{ instanceId: newId() },
			{ accountId: p.chatAccount() },
			{ profileId: "messages-api-v1", endpoint: ENDPOINTS.own, destination: "cloud-no-train" },
		] as const) {
			const proof = await prove(own);
			expect(await set({ ...target, ...changes }, proof), inspect(changes)).toBe(false);
			expect(await set(target, proof), inspect(changes)).toBe(false);
		}
		for (const scope of [providerConsentPinScope("revoke", target), "provider.consent.other"])
			expect(await set(target, await prove(scope))).toBe(false);
		for (const made of [undefined, Object.freeze(Object.create(null))])
			expect(await set(target, made as never)).toBe(false);
		expect(p.events()).toEqual([]);

		const proof = await prove(own);
		expect(await set(target, proof)).toBe(true);
		expect(await set(target, proof)).toBe(false);
		expect(p.events()).toHaveLength(1);
	});
});

describe("taking a consent back", () => {
	it("works whatever has become of the provider, and ends its routes", async () => {
		for (const changes of [
			{},
			{ profileId: "dytest-unknown" },
			{ profileId: "responses-plan-v1" },
			{ training: "may-train" },
			{ endpoint: "http://other.example.com/" },
			{ providerName: "DYTEST other" },
			{ destination: "local" },
		] as const) {
			const target = provider();
			await give(target);
			const issued = await route(target);
			check(target, issued);
			p.consent.revoke(p.f.device.peer, { ...target, ...changes });
			expect(await works(() => check(target, issued)), inspect(changes)).toBe(false);
			expect(await works(() => route(target)), inspect(changes)).toBe(false);
		}
	});

	it("counts while the name is still being looked up", async () => {
		const target = provider();
		await give(target);
		const withdrawn = () => {
			p.consent.revoke(p.f.device.peer, target);
			return PUBLIC;
		};
		expect(await works(() => route(target, withdrawn))).toBe(false);
	});

	it("isn't undone by another choice for the same provider", async () => {
		const nearby = provider({ destination: "local-network" });
		await give(nearby);
		const issued = await route(nearby, NEARBY);
		await give({ ...nearby, destination: "cloud" });
		expect(await works(() => check(nearby, issued))).toBe(false);
		expect(await works(() => route(nearby, NEARBY))).toBe(false);
		await give(nearby);
		expect(await works(() => check(nearby, issued))).toBe(false);
		expect(await works(() => route(nearby, NEARBY))).toBe(true);
	});

	it("happens by itself while its device may no longer administer the hub", async () => {
		const target = provider();
		await give(target);
		const issued = await route(target);
		const { peer } = p.f.device;
		const rights = (bits: number) =>
			p.f.session.store.write((db) => {
				db.run("UPDATE main.devices SET capabilities=?", [bits]);
			});
		const local = provider({
			endpoint: "http://model.example.com/v1/chat/completions",
			destination: "local",
		});
		rights(15);
		expect(await works(() => route(local, HERE))).toBe(true);
		expect(await works(() => check(target, issued))).toBe(false);
		expect(await works(() => route(target))).toBe(false);
		expect(await works(() => p.consent.revoke(peer, target))).toBe(false);
	});

	it("is for good once its device has lost that right, even if the device gets it back", async () => {
		const target = provider();
		const second = await p.desktop();
		// A third one keeps the right too, or it couldn't be taken from the second.
		await p.desktop();
		await give(target, second);
		const issued = await route(target);
		check(target, issued);
		const again = await p.narrow(second, ["read", "draft", "organize", "approve"]);
		expect(await works(() => check(target, issued))).toBe(false);
		expect(await works(() => route(target))).toBe(false);
		await p.restoreRights(second);
		expect(await works(() => check(target, issued))).toBe(false);
		expect(await works(() => route(target))).toBe(false);
		await give(target, again);
		expect(await works(() => check(target, issued))).toBe(false);
		expect(await works(() => route(target))).toBe(true);
	});
});

describe("what the consent store is given", () => {
	it("must be plain data: nothing else is read, looked up or repeated in an error", async () => {
		let read = 0;
		const target = provider();
		await give(target);
		const issued = await route(target);
		const getter = <T extends object>(plain: T, name: keyof T): T =>
			Object.defineProperty({ ...plain }, name, {
				enumerable: true,
				get: () => {
					read++;
					return plain[name];
				},
			});
		const trap = <T extends object>(plain: T): T =>
			new Proxy(
				plain,
				Object.fromEntries(
					(["get", "ownKeys", "getOwnPropertyDescriptor", "getPrototypeOf"] as const).map(
						(name) => [
							name,
							(...input: unknown[]) => {
								read++;
								return Reflect.apply(Reflect[name], Reflect, input);
							},
						],
					),
				),
			);
		const odd = <T extends object>(plain: T): readonly T[] =>
			[
				...(Object.keys(plain) as (keyof T)[]).map((name) => getter(plain, name)),
				trap(plain),
				{ ...plain, extra: 1 },
				{ ...plain, [Symbol("DYTEST")]: 1 },
				[plain],
				null,
				undefined,
				"DYTEST",
			] as readonly T[];
		const lookup = () => {
			read++;
			return PUBLIC;
		};
		const { peer } = p.f.device;
		const { signal } = new AbortController();
		const scope = providerConsentPinScope("set", target, GIVEN);
		for (const one of odd(target)) {
			const proof = await prove(scope);
			expect(await works(() => p.consent.set(peer, one, GIVEN, proof))).toBe(false);
			p.f.session.pins.discard(proof);
			expect(await works(() => p.consent.revoke(peer, one))).toBe(false);
			expect(await works(() => check(one, issued))).toBe(false);
			expect(await works(() => route(one, lookup))).toBe(false);
			expect(await works(() => providerConsentPinScope("set", one, GIVEN))).toBe(false);
			expect(p.covers(one)).toBe(false);
			expect(p.inScope((held) => p.consent.maySelfDraft(held, newId(), one))).toBe(false);
		}
		for (const one of odd(GIVEN)) {
			const proof = await prove(scope);
			expect(await works(() => p.consent.set(peer, target, one, proof))).toBe(false);
			p.f.session.pins.discard(proof);
		}
		for (const network of [getter(NETWORK, "allowLocal"), trap(NETWORK), null])
			expect(await works(() => route(target, lookup, network as never, signal))).toBe(false);
		for (const stop of [AbortSignal.abort(), {}, null])
			expect(await works(() => route(target, lookup, NETWORK, stop as never))).toBe(false);
		expect(read).toBe(0);
		expect(await works(() => check(target, issued))).toBe(true);

		const said = failures.map((error) => inspect(error, { depth: 9, showHidden: true })).join("\n");
		for (const secret of [account, target.instanceId, "DYTEST", "example.com", native.PIN])
			expect(said).not.toContain(secret);
	});

	it("may change while a name is looked up without changing what is checked", async () => {
		const target = provider();
		await give(target);
		const given = { ...target };
		const issued = await route(given, () => {
			Object.assign(given, { endpoint: "https://other.example.com/", training: "may-train" });
			return PUBLIC;
		});
		expect(issued.endpoint).toBe(target.endpoint);
		expect(await works(() => check(given, issued))).toBe(false);
		expect(await works(() => check(target, issued))).toBe(true);
		expect(Object.isFrozen(issued) && Object.isFrozen(issued.resolution)).toBe(true);
	});
});
