import { afterEach, expect, it, vi } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import { closeRunning, runHub } from "./running.ts";
import { answer, http } from "./standings.ts";

requireLoopbackNetworkGuard();
const { hosted } = await import("../ai-providers/instances-fixture.ts");
const { native, serviceFixture } = await import("../m4-pending-admin/service-fixture.ts");
const { nativeAiInstances } = await import("../../src/lifecycle/session.ts");

const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await closeRunning();
	for (const close of closing.splice(0)) await close();
});

it.each<[string, () => unknown, string]>([
	["with what it found", () => undefined, "200"],
	[
		"as failed after the time for it",
		() => {
			const late = performance.now() + 60_000;
			vi.spyOn(performance, "now").mockReturnValue(late);
		},
		"503 UNAVAILABLE",
	],
	[
		"as failed when the hub has begun to close",
		() => {
			const closed = closeRunning();
			closing.unshift(() => closed);
		},
		"503 UNAVAILABLE",
	],
])("answers a request that had to wait %s", async (_, meanwhile, expected) => {
	const f = await serviceFixture();
	closing.push(f.close);
	const owner = native.owner(f.native);
	await f.retire();
	const { port, session } = await runHub(f.files);
	const instances = nativeAiInstances(session);
	const id = session.store.write((tx) => instances.records.create(tx, owner, hosted()).id);
	// Runs between the end of the removal and its answer.
	const between = vi.fn(meanwhile);
	instances.registerRemoval(() => queueMicrotask(between));
	const request = http(port, "POST", `/api/v1/ai/instances/${id}/remove`);
	expect(await answer(port, f.device, request)).toBe(expected);
	expect(between).toHaveBeenCalledOnce();
});
