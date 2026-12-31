import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type RoutePermission, routeRefusal } from "../../src/ai/consent.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { EgressPolicy } from "../../src/plugins/broker/network/index.ts";
import { withNetworkTestHooks } from "../../src/plugins/broker/network/test-context.ts";
import type { EndpointClassification } from "../../src/policy/classification.ts";
import {
	type ProviderConsentAcknowledgement,
	type ProviderConsentTarget,
	ProviderPolicyError,
	providerConsentPinScope,
} from "../../src/policy/consent.ts";
import type { ProviderDestination } from "../../src/policy/provider-values.ts";
import {
	type ProviderConsentFixture,
	providerConsentFixture,
} from "../policy/provider-consent-fixture.ts";

// The classifier refuses this computer's own addresses, so the test decides which those are.
vi.mock("node:os", async (original) => ({
	...(await original<typeof import("node:os")>()),
	networkInterfaces: () => ({ DYTEST: [{ address: "10.23.45.1" }] }),
}));

const PROVIDERS = ["gmail", "slack"] as const;
const ELSEWHERE = ["local-network", "cloud-no-train", "cloud", "cloud-consumer-plan"] as const;
const EVERYWHERE: readonly ProviderDestination[] = ["local", ...ELSEWHERE];
const HERE = "127.0.0.1";
const LAN = "10.23.45.2";
const PUBLIC = "8.8.8.8";
const LOCAL_SERVER = "http://127.0.0.1:11434/v1/chat/completions";
const MESSAGES = {
	profileId: "messages-api-v1",
	endpoint: "https://api.anthropic.com/v1/messages",
	destination: "cloud-no-train",
} as const;
const NETWORK: EgressPolicy = { deniedAddresses: [], deniedPorts: [], allowLocal: true };
const ALL: ProviderConsentAcknowledgement = { providerNamed: true, trainingOffAcknowledged: true };

describe("the rule for one route", () => {
	const allow = (
		destination: ProviderDestination,
		change: Partial<RoutePermission> = {},
	): RoutePermission => ({ ...ALL, destination, ...change });
	const safe = (provider: (typeof PROVIDERS)[number]) =>
		({ provider, training: "no-train" }) as const;

	it("lets content stay on this computer without asking", () => {
		for (const provider of PROVIDERS)
			expect(routeRefusal(safe(provider), "local", null)).toBeNull();
	});

	it("lets nothing go to a provider that may train on it", () => {
		for (const provider of PROVIDERS)
			for (const destination of EVERYWHERE)
				expect(
					routeRefusal({ provider, training: "may-train" }, destination, allow(destination)),
				).toBe("may-train");
	});

	it("lets nothing leave this computer that the owner didn't allow", () => {
		for (const provider of PROVIDERS)
			for (const destination of ELSEWHERE)
				expect(routeRefusal(safe(provider), destination, null)).toBe("no-opt-in");
	});

	it("takes a permission for the place it was given for only", () => {
		for (const provider of PROVIDERS)
			for (const destination of ELSEWHERE)
				for (const given of EVERYWHERE)
					expect(routeRefusal(safe(provider), destination, allow(given))).toBe(
						given === destination ? null : "destination-changed",
					);
	});

	it("asks for both channels whether training is off", () => {
		const given = { trainingOffAcknowledged: false };
		for (const provider of PROVIDERS)
			for (const destination of ELSEWHERE)
				expect(routeRefusal(safe(provider), destination, allow(destination, given))).toBe(
					"training-off-missing",
				);
	});

	it("asks for Slack whether the owner saw the provider's name", () => {
		for (const destination of ELSEWHERE) {
			const given = allow(destination, { providerNamed: false });
			expect(routeRefusal(safe("slack"), destination, given)).toBe("provider-not-named");
			expect(routeRefusal(safe("gmail"), destination, given)).toBeNull();
		}
	});
});

describe("a stored permission", () => {
	let f: ProviderConsentFixture;
	beforeAll(async () => {
		f = await providerConsentFixture();
	});
	afterAll(async () => {
		await f?.close();
	});

	const lookups: string[] = [];
	const chosen = (change: Partial<ProviderConsentTarget> = {}): ProviderConsentTarget => ({
		accountId: f.account.account.id,
		instanceId: newId(),
		profileId: "chat-completions-v1",
		provider: "slack",
		providerName: "DYTEST Server",
		endpoint: "https://model.example.com/v1/chat/completions",
		destination: "cloud",
		training: "no-train",
		...change,
	});
	const set = async (of: ProviderConsentTarget, given = ALL): Promise<void> =>
		f.consent.set(
			f.peer,
			of,
			given,
			await f.pins.verify(
				f.account.account.userId,
				f.pin,
				providerConsentPinScope("set", of, given),
			),
		);
	/** Asks for the route while every name leads to this address. */
	const route = (of: ProviderConsentTarget, address: string): Promise<EndpointClassification> =>
		withNetworkTestHooks(
			{
				resolve: async (host) => {
					lookups.push(host);
					return [{ address, family: 4 }];
				},
			},
			() => f.consent.authorize(f.peer, of, NETWORK, new AbortController().signal),
		);
	const refused = (work: Promise<unknown>): Promise<void> =>
		expect(work).rejects.toThrow(ProviderPolicyError);
	const stored = ({ accountId, instanceId }: ProviderConsentTarget) =>
		f.store.read((sql) =>
			sql.get(
				"SELECT payload FROM main.native_provider_consents WHERE account_id=? AND instance_id=?",
				[accountId, instanceId],
			),
		);

	it("isn't needed for a server on this computer", async () => {
		const of = chosen({ endpoint: LOCAL_SERVER, destination: "local" });
		expect((await route(of, HERE)).resolution.destination).toBe("local");
		expect(stored(of)).toBeUndefined();
	});

	it("opens a provider's own address, and only there", async () => {
		const of = chosen(MESSAGES);
		await refused(route(of, PUBLIC));
		await set(of);
		// The broker compares this with its own lookup, so it stays the address's own class.
		expect((await route(of, PUBLIC)).resolution.destination).toBe("cloud");
		await refused(route(of, LAN));
		await refused(route({ ...of, profileId: "responses-api-v1" }, PUBLIC));
	});

	it("counts only while the server's name leads where the owner allowed it", async () => {
		for (const [destination, address, elsewhere] of [
			["local-network", LAN, PUBLIC],
			["cloud", PUBLIC, LAN],
		] as const) {
			const of = chosen({ destination });
			await set(of);
			expect((await route(of, address)).resolution.destination).toBe(destination);
			await refused(route(of, elsewhere));
			expect((await route(of, address)).resolution.destination).toBe(destination);
		}
	});

	it("never calls a server the owner named a provider that is known not to train", async () => {
		const of = chosen({ destination: "cloud-no-train" });
		await refused(set(of));
		await refused(route(of, PUBLIC));
	});

	it("leaves no trace when the rule forbids it", async () => {
		for (const [change, given] of [
			[{ training: "may-train" }, ALL],
			[{ destination: "local" }, ALL],
			[{ endpoint: LOCAL_SERVER, destination: "local" }, ALL],
			[{}, { ...ALL, trainingOffAcknowledged: false }],
			[{}, { ...ALL, providerNamed: false }],
		] as const) {
			const of = chosen(change);
			await refused(set(of, given));
			expect(stored(of)).toBeUndefined();
		}
	});

	it("never covers a provider that may train on the content, not even with a lookup", async () => {
		const of = chosen();
		await set(of);
		const before = lookups.length;
		await refused(route({ ...of, training: "may-train" }, PUBLIC));
		expect(lookups).toHaveLength(before);
		await route(of, PUBLIC);
	});
});
