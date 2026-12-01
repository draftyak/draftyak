import { expect, it } from "vitest";
import { createMockHub } from "../src/mock-hub.ts";
import { channelFixture } from "./fixtures/channel/plugin.ts";

it("bounds retained progress without rewriting accepted entries or using log slots", async () => {
	const hub = createMockHub({ mode: "in-memory", plugin: channelFixture(), upstreams: [] });
	const capacity = 1_024;
	const report = (progress: number) => ({
		token: "DYTEST-progress",
		progress,
		total: capacity + 1,
	});
	const expected = Array.from({ length: capacity }, (_entry, index) => report(index + 1));
	try {
		await hub.host.request("host/progress", report(1));
		const initial = hub.host.progress;
		for (let progress = 2; progress <= capacity; progress++) {
			await hub.host.request("host/progress", report(progress));
		}
		expect(hub.host.progress).toEqual(expected);
		expect(initial).toEqual([report(1)]);
		expect(Object.isFrozen(initial)).toBe(true);
		expect(Object.isFrozen(initial[0])).toBe(true);

		await expect(hub.host.request("host/progress", report(capacity + 1))).rejects.toMatchObject({
			code: "TOO_LARGE",
		});
		expect(hub.host.progress).toEqual(expected);

		const log = { level: "info", message: "DYTEST log after progress saturation" } as const;
		await hub.host.request("host/log", log);
		expect(hub.host.logs).toEqual([log]);
		expect(hub.host.progress).toEqual(expected);
	} finally {
		await hub.close();
	}
});
