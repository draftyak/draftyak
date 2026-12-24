// @vitest-environment node
import { expect, it, vi } from "vitest";
import { planStateReader } from "../src/index.ts";
import { INSTANCE, planState } from "./support/plan.tsx";

const BASE = new URL("http://127.0.0.1:4711/app/");

function reader(answer: string, status = 200) {
	const fetch = vi.fn(async (_request: Request) => new Response(answer, { status }));
	return { fetch, read: planStateReader({ fetch }, BASE) };
}

it("reads the instance's state from the hub's route, and nothing else", async () => {
	const { fetch, read } = reader(JSON.stringify(planState()));
	const abort = new AbortController();
	await expect(read(INSTANCE, abort.signal)).resolves.toEqual(planState());
	expect(fetch).toHaveBeenCalledOnce();
	const request = fetch.mock.calls[0]?.[0];
	expect(request?.url).toBe(`http://127.0.0.1:4711/api/v1/ai/instances/${INSTANCE}/siwc`);
	expect(request?.method).toBe("GET");
	abort.abort();
	expect(request?.signal.aborted).toBe(true);
});

it("keeps an odd instance id inside its own path segment", async () => {
	const { fetch, read } = reader("{}");
	await read("../devices?x=#y", new AbortController().signal);
	expect(fetch.mock.calls[0]?.[0].url).toBe(
		"http://127.0.0.1:4711/api/v1/ai/instances/..%2Fdevices%3Fx%3D%23y/siwc",
	);
});

it.each([
	["a refusal", '{"code":"FORBIDDEN"}', 403],
	["an empty success", "", 204],
	["a long answer", JSON.stringify("x".repeat(1024)), 200],
	["a repeated name", '{"signIn":"none","signIn":"signed-in"}', 200],
])("rejects %s without its text", async (_, answer, status) => {
	const { read } = reader(answer, status);
	const failure = await read(INSTANCE, new AbortController().signal).catch(String);
	expect(failure).toMatch(/Error/);
	expect(failure).not.toContain("FORBIDDEN");
});
