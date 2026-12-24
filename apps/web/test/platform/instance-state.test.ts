// @vitest-environment node
import { expect, it, vi } from "vitest";
import { instanceStateReader } from "../../src/platform/instance-state.ts";

const INSTANCE = "00000000000000000000000011";
const BASE = new URL("http://127.0.0.1:4711/app/");
const STATE = { dytest: "DYTEST state" };

function reader(answer: string, status = 200) {
	const fetch = vi.fn(async (_request: Request) => new Response(answer, { status }));
	return { fetch, read: instanceStateReader({ fetch }, BASE) };
}

it("reads one instance's state from the hub's route, and nothing else", async () => {
	const { fetch, read } = reader(JSON.stringify(STATE));
	const abort = new AbortController();
	await expect(read(INSTANCE, abort.signal)).resolves.toEqual(STATE);
	expect(fetch).toHaveBeenCalledOnce();
	const request = fetch.mock.calls[0]?.[0];
	expect(request?.url).toBe(`http://127.0.0.1:4711/api/v1/ai/instances/${INSTANCE}/state`);
	expect(request?.method).toBe("GET");
	abort.abort();
	expect(request?.signal.aborted).toBe(true);
});

it.each([
	"..",
	".",
	"",
	"../devices?x=#y",
	INSTANCE.slice(1),
	`${INSTANCE}0`,
	`${INSTANCE.slice(1)}\n`,
	`${INSTANCE.slice(1)}a`,
])("asks the hub nothing about %j, which isn't an instance id", async (instanceId) => {
	const { fetch, read } = reader(JSON.stringify(STATE));
	await expect(read(instanceId, new AbortController().signal)).rejects.toThrow("State unavailable");
	expect(fetch).not.toHaveBeenCalled();
});

it.each([
	["a refusal", '{"code":"FORBIDDEN"}', 403],
	["another success", "{}", 201],
	["an empty answer", "", 200],
	["a long answer", `"FORBIDDEN${"x".repeat(4096)}"`, 200],
	["a repeated name", '{"state":"FORBIDDEN","state":"none"}', 200],
])("rejects %s without its text", async (_, answer, status) => {
	const { read } = reader(answer, status);
	const failure = await read(INSTANCE, new AbortController().signal).catch(String);
	expect(failure).toMatch(/Error/);
	expect(failure).not.toContain("FORBIDDEN");
});

it("passes on that the hub didn't answer", async () => {
	const lost = new Error("DYTEST no hub");
	const read = instanceStateReader({ fetch: () => Promise.reject(lost) }, BASE);
	await expect(read(INSTANCE, new AbortController().signal)).rejects.toBe(lost);
});
