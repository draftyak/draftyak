import { createMockHub } from "@draftyak/plugin-testkit";
import { SyncPage } from "@draftyak/protocol/channel-v1";
import { expect, it } from "vitest";
import { manifest, plugin } from "../src/plugin.ts";
import { fixtures } from "./fixtures.ts";

it("continues from each resync and repeats every message in the next one", async () => {
	const { sync, upstreams } = fixtures();
	const hub = createMockHub({
		mode: "in-memory",
		plugin: { manifest, entry: plugin },
		upstreams,
	});
	const read = async (args: Record<string, unknown>): Promise<SyncPage> =>
		SyncPage.parse((await hub.call("channel_sync", args)).structuredContent);
	try {
		let page = await read({ mode: "initial", since: sync.since });
		expect(page.changes).toEqual(sync.initial);
		for (let round = 0; round < 2; round++) {
			const added = await sync.addDelta();
			page = await read({ mode: "delta", cursor: page.cursor });
			expect(page.changes).toEqual(added);
			await sync.expireCursor();
			expect(await hub.call("channel_sync", { mode: "delta", cursor: page.cursor })).toMatchObject({
				isError: true,
				structuredContent: { code: "CURSOR_EXPIRED" },
			});
			page = await read({ mode: "resync", since: sync.since });
			expect(page.changes).toEqual(await sync.resync?.());
		}
		expect(page.changes).toMatchObject([
			{ ts: "msg_000001", sentAt: 1_000 },
			{ ts: "msg_000002", sentAt: 1_001 },
			{ ts: "msg_000003", sentAt: 1_102 },
		]);
	} finally {
		await hub.close();
	}
});
