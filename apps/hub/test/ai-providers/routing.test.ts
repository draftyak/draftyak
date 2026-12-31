import { inspect } from "node:util";
import { AI_HTTP_PROFILES } from "@draftyak/protocol/manifest/ai-http";
import { describe, expect, it, vi } from "vitest";
import { PROFILE_DESTINATIONS, providerDestination } from "../../src/ai/routing.ts";
import { withNetworkTestHooks } from "../../src/plugins/broker/network/test-context.ts";
import { classifyEndpoint, type EndpointClassification } from "../../src/policy/classification.ts";
import { ProviderPolicyError } from "../../src/policy/provider-values.ts";

// The classifier refuses this computer's own addresses, so the test decides which those are.
vi.mock("node:os", async (original) => ({
	...(await original<typeof import("node:os")>()),
	networkInterfaces: () => ({ DYTEST: [{ address: "10.23.45.1" }] }),
}));

type Address = EndpointClassification["resolution"]["destination"];
const COMPATIBLE = "chat-completions-v1";
const SERVER = "https://model.example.com/v1/chat/completions";
const ADDRESSES: readonly Address[] = ["local", "local-network", "cloud"];
const lines = Object.entries(PROFILE_DESTINATIONS).map(([profileId, line]) => ({
	profileId,
	...line,
}));

function refused(profileId: string, endpoint: string, address: Address = "cloud"): void {
	let error: unknown;
	try {
		providerDestination({ profileId, endpoint }, address);
	} catch (caught) {
		error = caught;
	}
	expect(error, `${profileId} ${endpoint} ${address}`).toBeInstanceOf(ProviderPolicyError);
	expect((error as Error).message).toBe("Provider policy refused");
	if (endpoint) expect(inspect(error)).not.toContain(endpoint);
}

/** The shared classifier's own answer for a name that leads to this address. */
async function found(address: string, endpoint: string = SERVER): Promise<Address> {
	const { resolution } = await withNetworkTestHooks(
		{ resolve: async () => [{ address, family: 4 }] },
		() =>
			classifyEndpoint(
				endpoint,
				{ deniedAddresses: [], deniedPorts: [], allowLocal: true },
				new AbortController().signal,
			),
	);
	return resolution.destination;
}

describe("a hosted profile", () => {
	it.each([
		["messages-api-v1", "https://api.anthropic.com/v1/messages"],
		["responses-api-v1", "https://api.openai.com/v1/responses"],
	])("leads to a provider that doesn't train on the content: %s", (profileId, endpoint) => {
		expect(providerDestination({ profileId, endpoint }, "cloud")).toBe("cloud-no-train");
	});

	it("has one line with one encrypted address that nobody can change", () => {
		expect(Object.isFrozen(PROFILE_DESTINATIONS)).toBe(true);
		for (const [profileId, line] of Object.entries(PROFILE_DESTINATIONS)) {
			expect(AI_HTTP_PROFILES).toContain(profileId);
			expect(profileId).not.toBe(COMPATIBLE);
			const url = new URL(line.endpoint);
			expect(url.href).toBe(line.endpoint);
			expect(url.protocol).toBe("https:");
			expect(url.search).toBe("");
			expect(Object.isFrozen(line)).toBe(true);
		}
	});

	it("never leads to this computer or the local network", () => {
		for (const { profileId, endpoint } of lines)
			for (const address of ["local", "local-network"] as const)
				refused(profileId, endpoint, address);
	});

	it("leads nowhere but to its own address", () => {
		for (const { profileId, endpoint } of lines) {
			const { host, origin } = new URL(endpoint);
			for (const other of [
				endpoint.replace("https:", "http:"),
				endpoint.replace(host, "api.example.com"),
				endpoint.replace(host, `${host}.example.com`),
				endpoint.replace(host, `${host}:8443`),
				endpoint.toUpperCase(),
				`${origin}/v1/other`,
				`${endpoint}/`,
				`${endpoint}?beta=true`,
				SERVER,
				"",
				...lines.map((line) => line.endpoint).filter((address) => address !== endpoint),
			])
				refused(profileId, other);
		}
	});
});

describe("the compatible profile", () => {
	it("leads where its server's address says", () => {
		for (const address of ADDRESSES)
			expect(providerDestination({ profileId: COMPATIBLE, endpoint: SERVER }, address)).toBe(
				address,
			);
	});

	it("gets no provider's promise at that provider's own address", () => {
		for (const { endpoint } of lines)
			expect(providerDestination({ profileId: COMPATIBLE, endpoint }, "cloud")).toBe("cloud");
	});

	it("never reaches the internet unencrypted", () => {
		const target = { profileId: COMPATIBLE, endpoint: SERVER.replace("https:", "http:") };
		expect(providerDestination(target, "local")).toBe("local");
		expect(providerDestination(target, "local-network")).toBe("local-network");
		refused(target.profileId, target.endpoint);
	});

	it("leads to the internet when a server called local is a public one", async () => {
		const target = {
			profileId: COMPATIBLE,
			providerName: "local",
			endpoint: "https://local.example.com/v1/chat/completions",
		};
		const address = await found("8.8.8.8", target.endpoint);
		expect(providerDestination(target, address)).toBe("cloud");
	});

	it("follows its server's name to another address", async () => {
		const target = { profileId: COMPATIBLE, endpoint: SERVER };
		expect(providerDestination(target, await found("10.23.45.2"))).toBe("local-network");
		expect(providerDestination(target, await found("8.8.8.8"))).toBe("cloud");
	});
});

it("refuses a profile without a line of its own", () => {
	const unlisted = AI_HTTP_PROFILES.filter(
		(id) => id !== COMPATIBLE && !Object.hasOwn(PROFILE_DESTINATIONS, id),
	);
	const known = [COMPATIBLE, ...lines.map(({ profileId }) => profileId)];
	for (const profileId of [
		...unlisted,
		...known.flatMap((id) => [id.toUpperCase(), `${id} `, ` ${id}`]),
		"",
		"DYTEST-profile",
	])
		for (const { endpoint } of [...lines, { endpoint: SERVER }])
			for (const address of ADDRESSES) refused(profileId, endpoint, address);
	// Every object inherits these names, and a missing address must not count as theirs.
	for (const profileId of ["toString", "constructor", "__proto__"])
		for (const endpoint of [SERVER, undefined as never]) refused(profileId, endpoint);
});

it("refuses an address class that the classifier doesn't have", () => {
	const targets = [...lines, { profileId: COMPATIBLE, endpoint: SERVER }];
	for (const address of ["cloud-no-train", "cloud-consumer-plan", "mcp-client", "Local", "", null])
		for (const { profileId, endpoint } of targets) refused(profileId, endpoint, address as Address);
});
