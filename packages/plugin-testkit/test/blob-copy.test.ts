import { expect, it } from "vitest";
import { createMockHub } from "../src/mock-hub.ts";
import { channelFixture } from "./fixtures/channel/plugin.ts";

it("stores only the supplied view and detaches each blob read from fixture storage", async () => {
	const hub = createMockHub({ mode: "in-memory", plugin: channelFixture(), upstreams: [] });
	try {
		const backing = new Uint8Array([7, 11, 19, 23, 31]);
		const { ref } = hub.host.putBlob(backing.subarray(1, 4));
		const expected = new Uint8Array([11, 19, 23]);
		backing.fill(0);

		const first = hub.host.readBlob(ref);
		expect(first).toEqual(expected);
		first?.fill(0);
		const second = hub.host.readBlob(ref);
		expect(second).toEqual(expected);
		expect(second).not.toBe(first);

		await hub.close();
		expect(hub.host.readBlob(ref)).toBeUndefined();
		expect(second).toEqual(expected);
	} finally {
		await hub.close();
	}
});
