import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { it } from "vitest";
import { createInstanceLifecycleRegistry } from "../../src/ai/instances/lifecycle.ts";

type Instance = { readonly id: string; readonly generation: number };

it("joins the retired request while a same-ID replacement remains live", async () => {
	const first: Instance = Object.freeze({ id: "provider", generation: 1 });
	const replacement: Instance = Object.freeze({ id: "provider", generation: 2 });
	const original = { stop: new AbortController(), done: Promise.withResolvers<void>() };
	const current = { stop: new AbortController(), done: Promise.withResolvers<void>() };
	const active = new Map([
		[first, original],
		[replacement, current],
	]);
	const registry = createInstanceLifecycleRegistry<Instance>();
	registry.registerBeforeRemove("test-instance-request", async (instance) => {
		const request = active.get(instance);
		assert.ok(request);
		request.stop.abort();
		await request.done.promise;
		return "request joined";
	});

	let settled = false;
	const retirement = registry.beforeRemove(first).finally(() => {
		settled = true;
	});
	const observed = retirement.catch(() => undefined);
	try {
		await setImmediate();
		assert.equal(original.stop.signal.aborted, true);
		assert.equal(current.stop.signal.aborted, false);
		assert.equal(settled, false);

		original.done.resolve();
		assert.deepEqual(await retirement, ["request joined"]);
		assert.equal(current.stop.signal.aborted, false);
	} finally {
		original.done.resolve();
		current.done.resolve();
		await observed;
	}
});
