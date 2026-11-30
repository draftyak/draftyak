import type { PluginContext } from "@draftyak/sdk";
import { describe, expect, it } from "vitest";
import { scan } from "../src/provider.ts";

function page(id: string, cursor: string, more: boolean) {
	return {
		cursor,
		more,
		messages: [
			{ id, conversationId: "DYTEST-room", author: "DYTEST-user", text: "DYTEST", createdAt: 1 },
		],
	};
}

function fixture(pages: ReadonlyMap<string | null, ReturnType<typeof page>>) {
	const requested: (string | null)[] = [];
	async function unused(): Promise<never> {
		throw new Error("Unexpected fixture operation");
	}
	const context: PluginContext = {
		plugin: "channel-hello",
		signal: new AbortController().signal,
		async fetch(input) {
			if (typeof input !== "string") throw new Error("Unexpected request input");
			const cursor = new URL(input).searchParams.get("cursor");
			requested.push(cursor);
			const response = pages.get(cursor);
			if (!response) throw new Error("Unexpected pagination cursor");
			return Response.json(response);
		},
		ws: { open: unused },
		kv: { get: unused, set: unused, delete: unused },
		changed: unused,
		log: unused,
		progress: unused,
	};
	return { context, requested };
}

describe("Hello fixture message scans", () => {
	it("keeps pages already fetched and stops before revisiting a cursor", async () => {
		const { context, requested } = fixture(
			new Map([
				[null, page("one", "first", true)],
				["first", page("two", "second", true)],
				["second", page("three", "first", true)],
			]),
		);
		const result = await scan(context, "DYTEST-room");
		expect(result.complete).toBe(false);
		expect(result.messages.map(({ id }) => id)).toEqual(["one", "two", "three"]);
		expect(requested).toEqual([null, "first", "second"]);
	});

	it("accepts a terminal page even when its cursor matches the requested cursor", async () => {
		const { context, requested } = fixture(
			new Map([
				[null, page("one", "first", true)],
				["first", page("two", "first", false)],
			]),
		);
		const result = await scan(context, "DYTEST-room");
		expect(result.complete).toBe(true);
		expect(result.messages.map(({ id }) => id)).toEqual(["one", "two"]);
		expect(requested).toEqual([null, "first"]);
	});
});
