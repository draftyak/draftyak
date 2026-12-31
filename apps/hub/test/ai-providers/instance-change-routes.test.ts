import { afterEach, describe, expect, it, vi } from "vitest";
import type { AiInstanceAdmin, ProviderRemoved } from "../../src/ai/instances/admin.ts";
import { AiInstanceError } from "../../src/ai/instances/configuration.ts";
import type { AiInstance } from "../../src/ai/instances/store.ts";
import { createNativeAiInstanceChangeApiRoutes } from "../../src/api/ai-instance-change-routes.ts";
import { AuthzError } from "../../src/authz/errors.ts";
import type { NativeDevicePeer } from "../../src/authz/native-peer.ts";
import { MESSAGES } from "./instances-fixture.ts";

const PATH = "/api/v1/ai/instances";
const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const peer = Object.freeze({}) as NativeDevicePeer;
const refused = (status: number, code: string) => ({ status, body: { code } });
const INVALID = refused(400, "INVALID_REQUEST");

const instance: AiInstance = {
	id: ID,
	ownerUserId: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
	pluginId: "ai-messages-api",
	providerName: "Messages",
	profile: "messages-api-v1",
	endpoint: MESSAGES,
	format: null,
	model: "dytest-model",
	settings: { effort: "DYTEST-effort" },
	training: "no-train",
	allowPlaintextLan: false,
	configurationRevision: 2,
	credentialRef: "01ARZ3NDEKTSV4RRFFQ69G5FAX",
	state: "enabled",
	createdAt: 1,
};
const server = {
	endpoint: "https://models.example.com/v1/chat/completions",
	format: "json_schema",
	allowPlaintextLan: false,
};
const provider = {
	name: "Messages",
	pluginId: "ai-messages-api",
	profile: "messages-api-v1",
	model: "dytest-model",
	training: "no-train",
	server: null,
};

const admin = {
	create: vi.fn<AiInstanceAdmin["create"]>(() => ({ outcome: "saved", instance })),
	change: vi.fn<AiInstanceAdmin["change"]>(() => ({ outcome: "saved", instance })),
	remove: vi.fn<AiInstanceAdmin["remove"]>(async () => ({ outcome: "removed", notices: [] })),
};
const routes = createNativeAiInstanceChangeApiRoutes(admin);
afterEach(() => {
	for (const call of Object.values(admin)) call.mockClear();
});
const bytes = (value: unknown): Uint8Array =>
	Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
type Answer = ReturnType<typeof routes.dispatch>;
const read = (answer: Answer) =>
	answer && {
		status: answer.status,
		body: JSON.parse(Buffer.from(answer.body).toString()) as unknown,
	};
const send = (method: string, path: string, value?: unknown, to = routes) =>
	read(to.dispatch(peer, method, path, value === undefined ? undefined : bytes(value)));
const remove = async (path = `${PATH}/${ID}/remove`, value?: unknown, to = routes) =>
	read(await to.dispatchLater(peer, "POST", path, value === undefined ? undefined : bytes(value)));

describe("the routes that change the providers", () => {
	it("hand over what the owner entered, and show the provider as the list does", () => {
		const shown = {
			id: ID,
			name: "Messages",
			pluginId: "ai-messages-api",
			profile: "messages-api-v1",
			endpoint: MESSAGES,
			model: "dytest-model",
			training: "no-train",
			configurationRevision: 2,
			state: "enabled",
			destination: "cloud",
		};
		const saved = { status: 200, body: { outcome: "saved", instance: shown } };
		expect(send("POST", PATH, provider)).toEqual(saved);
		expect(send("POST", PATH, { ...provider, model: null, server })).toEqual(saved);
		expect(admin.create.mock.calls).toEqual([
			[peer, provider],
			[peer, { ...provider, model: null, server }],
		]);
		const changes = [
			{ configurationRevision: 1 },
			{ configurationRevision: 7, model: null },
			{ configurationRevision: 7, model: "other", training: "may-train", server },
		];
		for (const change of changes) expect(send("PUT", `${PATH}/${ID}`, change)).toEqual(saved);
		expect(admin.change.mock.calls).toEqual(changes.map((change) => [peer, ID, change]));
	});

	it.each(["stale", "invalid", "limit"] as const)("answer %s as an outcome", (outcome) => {
		admin.create.mockReturnValueOnce({ outcome });
		expect(send("POST", PATH, provider)).toEqual({ status: 200, body: { outcome } });
	});

	it("refuse a request that isn't one before anything is asked", async () => {
		const { model: _, ...unnamed } = provider;
		for (const body of [
			undefined,
			"",
			"{}",
			"[]",
			"null",
			"{",
			JSON.stringify(provider).replace("{", '{"name":"twice",'),
			unnamed,
			{ ...provider, name: 1 },
			{ ...provider, model: 1 },
			{ ...provider, training: "sometimes" },
			{ ...provider, server: {} },
			{ ...provider, server: { ...server, key: "DYTEST-secret" } },
			{ ...provider, server: { ...server, allowPlaintextLan: "yes" } },
			{ ...provider, key: "DYTEST-secret" },
			{ ...provider, name: "x".repeat(4096) },
		])
			expect(send("POST", PATH, body), JSON.stringify(body)?.slice(0, 60)).toEqual(INVALID);
		for (const body of [
			undefined,
			{},
			{ configurationRevision: 0 },
			{ configurationRevision: 1.5 },
			{ configurationRevision: "1" },
			{ configurationRevision: 1, server: null },
			{ configurationRevision: 1, training: null },
			{ configurationRevision: 1, name: "Another" },
			{ configurationRevision: 1, profile: "responses-api-v1" },
			{ configurationRevision: 1, key: "DYTEST-secret" },
		])
			expect(send("PUT", `${PATH}/${ID}`, body), JSON.stringify(body)).toEqual(INVALID);
		for (const id of ["not-an-id", ID.toLowerCase(), "%2e", `${ID}0`]) {
			expect(send("PUT", `${PATH}/${id}`, { configurationRevision: 1 }), id).toEqual(INVALID);
			expect(await remove(`${PATH}/${id}/remove`), id).toEqual(INVALID);
		}
		for (const body of ["", {}]) expect(await remove(undefined, body)).toEqual(INVALID);
		for (const call of Object.values(admin)) expect(call).not.toHaveBeenCalled();
	});

	it("leave every other request to its own handler", () => {
		for (const [method, path] of [
			["GET", PATH],
			["PUT", PATH],
			["POST", `${PATH}?`],
			["POST", `${PATH}/${ID}`],
			["PUT", `${PATH}/${ID}/`],
			["PUT", `${PATH}/${ID}/remove`],
			["PUT", `${PATH}/${ID}?force=1`],
			["DELETE", `${PATH}/${ID}`],
			["GET", `${PATH}/${ID}/state`],
			["POST", `${PATH}/${ID}/remove`],
			["post", PATH],
		] as const)
			expect(send(method, path, provider), `${method} ${path}`).toBeUndefined();
		for (const [method, path] of [
			["GET", `${PATH}/${ID}/remove`],
			["POST", `${PATH}/${ID}/remove/`],
			["POST", `${PATH}/${ID}/remove?`],
			["POST", PATH],
			["DELETE", `${PATH}/${ID}`],
		] as const)
			expect(
				routes.dispatchLater(peer, method, path, undefined),
				`${method} ${path}`,
			).toBeUndefined();
	});
});

describe("what a removal answers", () => {
	const done = (answer: ProviderRemoved) => admin.remove.mockResolvedValueOnce(answer);

	it("is what the owner still has to know, or that there is none", async () => {
		done({ outcome: "removed", notices: ["revoke-unconfirmed"] });
		expect(await remove()).toEqual({
			status: 200,
			body: { outcome: "removed", notices: ["revoke-unconfirmed"] },
		});
		done({ outcome: "stale" });
		expect(await remove()).toEqual({ status: 200, body: { outcome: "stale" } });
		expect(admin.remove.mock.calls).toEqual([
			[peer, ID],
			[peer, ID],
		]);
	});

	it("fits, however much the kinds have to say", async () => {
		done({ outcome: "removed", notices: Array(40).fill("\u{1F9FE}\u0007".repeat(200)) });
		const answer = (await remove()) ?? expect.unreachable("no answer");
		const { notices } = answer.body as { notices: string[] };
		expect(answer.status).toBe(200);
		expect(notices).toHaveLength(32);
		for (const notice of notices) {
			expect(notice).toHaveLength(256);
			expect(notice.isWellFormed()).toBe(true);
		}
	});
});

describe("a failure", () => {
	it.each<[string, unknown, ReturnType<typeof refused>]>([
		["of the hub", new AiInstanceError("AI_INSTANCE_UNAVAILABLE"), refused(503, "UNAVAILABLE")],
		["nobody expected", new Error("DYTEST-secret"), refused(503, "UNAVAILABLE")],
		["without the right", new AuthzError("CAPABILITY_MISSING"), refused(403, "FORBIDDEN")],
	])("%s says nothing else", async (_name, error, answer) => {
		admin.create.mockImplementationOnce(() => {
			throw error;
		});
		admin.change.mockImplementationOnce(() => {
			throw error;
		});
		admin.remove.mockRejectedValueOnce(error);
		expect(send("POST", PATH, provider)).toEqual(answer);
		expect(send("PUT", `${PATH}/${ID}`, { configurationRevision: 1 })).toEqual(answer);
		expect(await remove()).toEqual(answer);
	});

	it("is the answer of a hub without the providers", async () => {
		const bare = createNativeAiInstanceChangeApiRoutes();
		const unavailable = refused(503, "UNAVAILABLE");
		expect(send("POST", PATH, provider, bare)).toEqual(unavailable);
		expect(send("PUT", `${PATH}/${ID}`, { configurationRevision: 1 }, bare)).toEqual(unavailable);
		expect(await remove(undefined, undefined, bare)).toEqual(unavailable);
	});
});
