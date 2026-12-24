import { expect, it } from "vitest";
import { createMockHub } from "../src/mock-hub.ts";
import { channelFixture } from "./fixtures/channel/plugin.ts";

it("bounds mock KV values by serialized UTF-8 bytes and preserves a rejected replacement", async () => {
	const hub = createMockHub({ mode: "in-memory", plugin: channelFixture(), upstreams: [] });
	const key = "value";
	const atLimit = "\u00e9".repeat(32_767);
	const overLimit = `${atLimit}x`;
	try {
		expect(Buffer.byteLength(JSON.stringify(atLimit))).toBe(65_536);
		expect(Buffer.byteLength(JSON.stringify(overLimit))).toBe(65_537);
		await expect(hub.host.request("host/kv.set", { key, value: atLimit })).resolves.toBeNull();
		await expect(hub.host.request("host/kv.set", { key, value: overLimit })).rejects.toMatchObject({
			code: "TOO_LARGE",
		});
		const retained = await hub.host.request("host/kv.get", { key });
		expect(retained.value === atLimit).toBe(true);
		await expect(
			hub.host.request("host/kv.set", { key, value: "replacement" }),
		).resolves.toBeNull();
		await expect(hub.host.request("host/kv.get", { key })).resolves.toEqual({
			value: "replacement",
		});
	} finally {
		await hub.close();
	}
});
