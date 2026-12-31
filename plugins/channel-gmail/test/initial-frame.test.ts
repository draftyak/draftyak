import { createInMemory } from "@draftyak/plugin-testkit/in-memory";
import { CHANNEL_V1, channelV1, SyncPage, SyncRequest } from "@draftyak/protocol/channel-v1";
import { extensionDeclaration } from "@draftyak/protocol/extension";
import { HostFetchParams } from "@draftyak/protocol/host-channel";
import { memoryHost } from "@draftyak/sdk";
import { checkedTool } from "@draftyak/sdk/definitions";
import { describe, expect, it } from "vitest";
import { syncGmailInitial } from "../src/history/initial.ts";

const since = 1_710_000_000_123;
const frontier = "9007199254740993";
const messagesPath = "/gmail/v1/users/me/messages";
const labels = Array.from(
	{ length: 128 },
	(_, n) => `L${String(n).padStart(3, "0")}_${"x".repeat(251)}`,
);
/** The position of the first page, and what will be looked at again. */
const listed = new RegExp(`^gh1\\.l\\.[\\w-]+\\.gh1\\.p\\.${frontier}$`);
type Mode = "initial" | "resync";

function mailbox(count: number) {
	const ids = Array.from({ length: count }, (_, n) => `m${String(n).padStart(2, "0")}`);
	const paths: string[] = [];
	let changed = false;

	async function call(mode: Mode, cursor?: string, cutoff = since) {
		// Each call uses a fresh SDK and host. The request carries the only continuation state.
		const host = memoryHost((method, params) => {
			expect(method).toBe("host/fetch");
			const request = HostFetchParams.parse(params);
			expect(request.method).toBe("GET");
			const url = new URL(request.url);
			paths.push(url.pathname);
			let body: unknown;
			if (url.pathname === "/gmail/v1/users/me/profile") {
				body = {
					emailAddress: "fixture@draftyak.example",
					messagesTotal: count,
					threadsTotal: count,
					historyId: frontier,
				};
			} else if (url.pathname === messagesPath) {
				expect([...url.searchParams]).toEqual([
					["maxResults", "500"],
					["q", `after:${Math.floor(since / 1_000) - 86_401}`],
				]);
				const listed = ["old", ...(changed ? ids.toReversed() : ids)];
				body = { messages: listed.map((id) => ({ id, threadId: `t-${id}` })) };
			} else {
				const id = url.pathname.slice(messagesPath.length + 1);
				expect([...ids, "old"]).toContain(id);
				body = {
					id,
					threadId: `t-${id}`,
					internalDate: String(id === "old" ? since - 1 : since),
					labelIds: changed ? ["changed"] : labels,
					sizeEstimate: 42,
				};
			}
			return {
				status: 200,
				headers: [["content-type", "application/json"]],
				body: { base64: Buffer.from(JSON.stringify(body)).toString("base64url") },
			};
		});
		try {
			const tool = channelV1.tools.channel_sync;
			const sdk = createInMemory(
				{
					name: "initial-frame-test",
					version: "1.0.0",
					plugin: "@example/gmail-initial-check",
					account: "00000000000000000000000001",
					extensions: { [CHANNEL_V1]: extensionDeclaration(channelV1) },
					tools: [
						checkedTool("channel_sync", tool, (request, context) => {
							const input = SyncRequest.parse(request);
							if (input.mode === "delta") throw new Error("Unexpected delta request");
							return syncGmailInitial(context, input);
						}),
					],
				},
				host,
				false,
			);
			return await sdk.request("tools/call", {
				name: "channel_sync",
				arguments: { mode, since: cutoff, ...(cursor === undefined ? {} : { cursor }) },
			});
		} finally {
			host.close();
		}
	}
	async function page(mode: Mode, cursor?: string) {
		const answer = await call(mode, cursor);
		expect(answer.isError).not.toBe(true);
		return SyncPage.parse(answer.structuredContent);
	}
	return {
		expected: ids.toReversed(),
		paths,
		call,
		page,
		change: () => {
			changed = true;
		},
	};
}
const providerIds = (page: SyncPage) =>
	page.changes.map((row) => row.kind === "email.message" && row.providerId);

describe("initial Gmail pages on the SDK transport", () => {
	it.each(["initial", "resync"] as const)(
		"delivers the 31- and 32-message %s controls in order",
		async (mode) => {
			for (const count of [31, 32]) {
				const fixture = mailbox(count);
				const first = await fixture.page(mode);
				expect(first.more).toBe(count === 32);
				const final = first.more ? await fixture.page(mode, first.cursor) : undefined;
				expect([...providerIds(first), ...(final ? providerIds(final) : [])]).toEqual(
					fixture.expected,
				);
				expect(final?.more ?? first.more).toBe(false);
				expect((final ?? first).cursor).toMatch(listed);
				expect(fixture.paths.filter((path) => path.endsWith("/profile"))).toHaveLength(1);
			}
		},
	);

	it("goes on behind a full frame although the order and the labels have changed", async () => {
		const fixture = mailbox(40);
		const first = await fixture.page("initial");
		expect(first.changes).toHaveLength(31);
		fixture.change();
		const last = await fixture.page("initial", first.cursor);
		expect([...providerIds(first), ...providerIds(last)]).toEqual(fixture.expected);
		expect(last.changes[0]).toMatchObject({ labelIds: ["changed"] });
		// The same page once more, as after a crash before it was stored.
		expect(await fixture.page("initial", first.cursor)).toEqual(last);
		expect(last.more).toBe(false);
	});

	it("advances through many frames without losing or duplicating messages", async () => {
		const fixture = mailbox(96);
		let result = await fixture.page("initial");
		const cursors = new Set<string>();
		const ids = providerIds(result);
		while (result.more) {
			expect(result.cursor).toMatch(/^gi1\.w\./);
			expect(cursors.has(result.cursor)).toBe(false);
			cursors.add(result.cursor);
			result = await fixture.page("initial", result.cursor);
			ids.push(...providerIds(result));
		}
		expect(cursors.size).toBe(3);
		expect(ids).toEqual(fixture.expected);
		expect(result.cursor).toMatch(listed);
		expect(fixture.paths.filter((path) => path.endsWith("/profile"))).toHaveLength(1);
	});

	it("rejects a continuation for another mode or cutoff before issuing any read", async () => {
		const fixture = mailbox(32);
		const first = await fixture.page("resync");
		const existing = fixture.paths.length;
		for (const answer of [
			await fixture.call("initial", first.cursor),
			await fixture.call("resync", first.cursor, since + 1),
		]) {
			expect(answer.isError).toBe(true);
			expect(answer.structuredContent).toMatchObject({ code: "CURSOR_EXPIRED" });
		}
		expect(fixture.paths).toHaveLength(existing);
	});
});
