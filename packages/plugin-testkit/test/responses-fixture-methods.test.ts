import { expect, it } from "vitest";
import { createResponsesContractFixture } from "./fixtures/ai-provider-responses-http/fixture.ts";
import { origin, outcome, request } from "./fixtures/ai-provider-responses-http/plugin.ts";

const modelPath = `/v1/models/${request.model}`;

async function send(method: string, path: string): Promise<Response> {
	const fixture = createResponsesContractFixture();
	const [upstream] = fixture.fixtures().upstreams;
	if (!upstream) throw new Error("DYTEST Responses upstream missing");
	const url = `${origin}${path}`;
	const response = await upstream.fetch(url, { method });
	expect(fixture.calls).toEqual([{ method, url, body: "" }]);
	return response;
}

it.each([
	["GET", "/v1/models", { models: [{ id: request.model }] }],
	["GET", modelPath, { status: "ok" }],
	["POST", "/v1/responses", outcome],
] as const)("serves %s %s", async (method, path, body) => {
	const response = await send(method, path);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual(body);
});

it.each([
	["POST", "/v1/models"],
	["POST", modelPath],
	["GET", "/v1/responses"],
	["GET", "/v1/unknown"],
])("records %s %s and answers 404", async (method, path) => {
	const response = await send(method, path);
	expect(response.status).toBe(404);
	expect(await response.text()).toBe("");
});
