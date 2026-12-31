import { describe, expect, it } from "vitest";
import {
	AiVerificationError,
	aiRequestEndpoint,
	aiRequestTransport,
	type CompatibleMetadataBindingWithoutNetwork,
	captureAiRequestInputs,
	createAiProfileRegistry,
	createBuiltinAiProfileRegistry,
	snapshotVerifiedAiRequest,
	verifiedAiRequestLifecycle,
	verifyCapturedAiRequest,
} from "../../../../src/plugins/broker/ai/index.ts";
import { builtinRegistrations } from "../../../../src/plugins/broker/ai/verifiers.ts";

const registry = createBuiltinAiProfileRegistry();
const MAIL = "DYTEST mail text";
const PUBLIC = "8.8.8.8";
const LAN = "10.23.45.1";
const local = "http://127.0.0.1:8080";
const named = "://models.example";
const formats = [
	{ format: "json_schema", chat: "/v1/chat/completions", list: "/v1/models" },
	{ format: "json_object", chat: "/v1/chat/completions", list: "/v1/models" },
	{ format: "ollama", chat: "/api/chat", list: "/api/tags" },
] as const;
const reads = formats.flatMap((server) =>
	(["ai_models_list", "ai_probe"] as const).map((operation) => ({ ...server, operation })),
);
const network = (address = "127.0.0.1", allowLocal = true) => ({
	answers: [{ address, family: 4 as const }],
	policy: { deniedAddresses: [], deniedPorts: [], allowLocal },
});

function request(
	{ format, chat, list }: (typeof formats)[number] = formats[0],
	origin = local,
	changes: Partial<CompatibleMetadataBindingWithoutNetwork> = {},
) {
	const endpoint = `${origin}${chat}`;
	const binding: CompatibleMetadataBindingWithoutNetwork = {
		operation: "ai_models_list",
		configuration: { profile: "chat-completions-v1", endpoint, format, allowPlaintextLan: false },
		input: {},
		authentication: "none",
		expectedDestination: "local",
		...changes,
	};
	return { candidate: { method: "GET", url: `${origin}${list}`, headers: [] }, binding };
}
const withKey = { authentication: "provider-key", expectedDestination: "cloud" } as const;

const verify = (candidate: unknown, binding: unknown, route = network()) =>
	verifyCapturedAiRequest(
		registry,
		"chat-completions-v1",
		captureAiRequestInputs(candidate, binding),
		route,
	);
const refuses = (candidate: unknown, binding: unknown, label: string) =>
	expect(() => verify(candidate, binding), label).toThrow(AiVerificationError);

describe("model list and connection test of a compatible server", () => {
	it.each(reads)("passes one bare GET for $operation in $format", ({ operation, ...server }) => {
		const input = operation === "ai_probe" ? { model: "DYTEST-model" } : {};
		const { candidate, binding } = request(server, local, { operation, input });
		for (const sent of [candidate, { ...candidate, body: new Uint8Array(0) }])
			expect(snapshotVerifiedAiRequest(verify(sent, binding))).toEqual({
				profile: "chat-completions-v1",
				method: "GET",
				url: `${local}${server.list}`,
				headers: [],
				body: new Uint8Array(0),
			});
	});

	it.each(reads)(
		"refuses other addresses for $operation in $format",
		({ operation, ...server }) => {
			const { candidate, binding } = request(server, local, { operation });
			const { chat, list } = server;
			for (const url of [
				`${local}${chat}`,
				`${local}${list === "/api/tags" ? "/v1/models" : "/api/tags"}`,
				`${local}${list}/`,
				`${local}${list}/DYTEST-model`,
				`${local}${list}?`,
				`${local}${list}?q=DYTEST`,
				`${local}${list}#DYTEST`,
				`${local}/DYTEST/..${list}`,
				`${local}${list.replace(/s$/, "%73")}`,
				`http://127.0.0.1:8081${list}`,
				`https://127.0.0.1:8080${list}`,
				`http://localhost:8080${list}`,
				`http://127.1:8080${list}`,
				`http://DYTEST@127.0.0.1:8080${list}`,
			])
				refuses({ ...candidate, url }, binding, url);
		},
	);

	it("refuses another method, any header and any body", () => {
		const { candidate, binding } = request();
		for (const method of ["POST", "HEAD", "get", "DELETE"])
			refuses({ ...candidate, method }, binding, method);
		for (const [name, value] of [
			["accept", "application/json"],
			["authorization", "Bearer brokered"],
			["x-api-key", "brokered"],
			["cookie", "DYTEST"],
			["x-note", MAIL],
			["constructor", MAIL],
		])
			refuses({ ...candidate, headers: [[name, value]] }, binding, `${name}`);
		for (const body of [Buffer.from(MAIL), new Uint8Array(1), "", undefined, { base64: "" }])
			refuses({ ...candidate, body }, binding, `body ${typeof body}`);
		refuses({ ...candidate, prompt: MAIL }, binding, "extra field");
	});

	it("refuses a binding that isn't exactly one configured server before any lookup", () => {
		const { candidate, binding } = request();
		const chat = binding.configuration.endpoint;
		const configured = (changes: object) => ({
			...binding,
			configuration: { ...binding.configuration, ...changes },
		});
		for (const native of [
			...Object.keys(binding).map((name) =>
				Object.fromEntries(Object.entries(binding).filter(([key]) => key !== name)),
			),
			{ ...binding, operation: "ai_draft_generate" },
			{ ...binding, draft: MAIL },
			{ ...binding, input: { prompt: MAIL } },
			{ ...binding, input: { model: "DYTEST-model" } },
			{ ...binding, operation: "ai_probe", input: { model: MAIL } },
			{ ...binding, authentication: "brokered" },
			// Without a known destination the broker couldn't tell that a name has moved.
			{ ...binding, ...withKey, expectedDestination: undefined },
			{ ...binding, ...withKey, expectedDestination: "public" },
			// Only a server on this computer may go without a key.
			{ ...binding, expectedDestination: "local-network" },
			{ ...binding, expectedDestination: "cloud" },
			configured({ profile: "responses-api-v1" }),
			configured({ format: "text" }),
			configured({ format: "ollama" }),
			configured({ allowPlaintextLan: undefined }),
			configured({ model: MAIL }),
			configured({ prompt: MAIL }),
			configured({ endpoint: "DYTEST" }),
			configured({ endpoint: local }),
			configured({ endpoint: `${chat}?q=DYTEST` }),
			configured({ endpoint: chat.replace("127", "DYTEST@127") }),
		])
			expect(() => captureAiRequestInputs(candidate, native), JSON.stringify(native)).toThrow(
				AiVerificationError,
			);
	});

	it.each([
		{ origin: local, address: "127.0.0.1", place: "local", lan: false, passes: true },
		{ origin: `http${named}`, address: LAN, place: "local-network", lan: false, passes: false },
		{ origin: `http${named}`, address: LAN, place: "local-network", lan: true, passes: true },
		{ origin: `http${named}`, address: PUBLIC, place: "cloud", lan: true, passes: false },
		{ origin: `https${named}`, address: PUBLIC, place: "cloud", lan: false, passes: true },
	] as const)(
		"for $origin at $address with plain LAN allowed=$lan the check passes=$passes",
		({ origin, address, place, lan, passes }) => {
			const changes = { authentication: "provider-key", expectedDestination: place } as const;
			const { candidate, binding } = request(formats[0], origin, changes);
			const configuration = { ...binding.configuration, allowPlaintextLan: lan };
			const run = () => verify(candidate, { ...binding, configuration }, network(address));
			if (passes) expect(snapshotVerifiedAiRequest(run()).url).toBe(candidate.url);
			else expect(run).toThrow(AiVerificationError);
		},
	);

	it("refuses a local server while the hub allows no local addresses", () => {
		const { candidate, binding } = request();
		expect(() => verify(candidate, binding, network("127.0.0.1", false))).toThrow(
			AiVerificationError,
		);
	});

	it("passes only under the compatible profile and its own list check", () => {
		const { candidate, binding } = request();
		const capture = captureAiRequestInputs(candidate, binding);
		const draftsOnly = createAiProfileRegistry(
			builtinRegistrations.map(({ profile, verify: draft }) => ({ profile, verify: draft })),
		);
		for (const [table, profile] of [
			[registry, "messages-api-v1"],
			[registry, "responses-api-v1"],
			[draftsOnly, "chat-completions-v1"],
		] as const)
			expect(() => verifyCapturedAiRequest(table, profile, capture, network()), profile).toThrow(
				AiVerificationError,
			);
	});

	it("keeps the server, the key mode and the destination as they were when captured", () => {
		const { candidate, binding } = request();
		const { configuration } = structuredClone(binding);
		const native = { ...binding, configuration };
		const capture = captureAiRequestInputs(candidate, native);
		Object.assign(configuration, { endpoint: `https${named}/v1/chat/completions` });
		Object.assign(native, withKey);
		expect(aiRequestEndpoint(capture)).toBe(`${local}/v1/models`);
		expect(aiRequestTransport(capture)).toEqual({
			draft: false,
			authentication: "none",
			expectedDestination: "local",
		});
	});

	it.each(formats)("bounds the answer of a server with a key in $format", (server) => {
		const { candidate, binding } = request(server, `https${named}`, withKey);
		const answer = verifiedAiRequestLifecycle(verify(candidate, binding, network(PUBLIC)));
		const [field, other] = server.format === "ollama" ? ["models", "data"] : ["data", "models"];
		const listing = (name: string | undefined, length: number) =>
			Buffer.from(
				JSON.stringify({ [`${name}`]: Array.from({ length }, () => ({ id: "DYTEST" })) }),
			);
		expect(answer?.maxResponseBytes).toBe(1_048_576);
		expect(() => answer?.complete(200, listing(field, 500))).not.toThrow();
		for (const body of [
			listing(field, 501),
			listing(other, 1),
			Buffer.from("DYTEST"),
			Buffer.concat([listing(field, 1), Buffer.alloc(1_048_577, " ")]),
		])
			expect(() => answer?.complete(200, body)).toThrow(AiVerificationError);
		// A server's own error still reaches the plugin.
		expect(() => answer?.complete(503, Buffer.from("DYTEST loading"))).not.toThrow();
	});
});
