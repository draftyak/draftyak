import type { PluginContext } from "@draftyak/sdk";
import { expect, it, vi } from "vitest";
import { sync } from "../src/sync.ts";

it("keeps a sync cursor usable after conversations are replaced", async () => {
	const saved = [
		["retained", "saved-retained"],
		...Array.from({ length: 9 }, (_, index) => [`retired-${index}`, `saved-${index}`]),
	];
	const cursor = Buffer.from(JSON.stringify({ index: 0, cursors: saved })).toString("base64url");
	const messageRequests: [string, string | null][] = [];
	const context: PluginContext = {
		plugin: "channel-hello",
		signal: new AbortController().signal,
		async fetch(input) {
			const url = new URL(String(input));
			if (url.pathname === "/v1/conversations") {
				return Response.json({
					conversations: [
						{ id: "added", name: "DYTEST new conversation" },
						{ id: "retained", name: "DYTEST retained conversation" },
					],
				});
			}
			messageRequests.push([url.pathname, url.searchParams.get("cursor")]);
			return Response.json({ messages: [], cursor: "updated", more: false });
		},
		ws: { open: vi.fn() },
		kv: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
		changed: vi.fn(),
		log: vi.fn(),
		progress: vi.fn(),
	};

	const first = await sync({ mode: "delta", cursor }, context);
	expect(first.more).toBe(true);
	const second = await sync({ mode: "delta", cursor: first.cursor }, context);
	expect(second.more).toBe(false);
	expect(messageRequests).toEqual([
		["/v1/conversations/added/messages", null],
		["/v1/conversations/retained/messages", "saved-retained"],
	]);
});
