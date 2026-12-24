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
type Mode = "initial" | "resync";
type Mutation = "order" | "labels" | "successor" | "end" | "token";

function mailbox(count: number, leadingPages = 0, trailingPage = false) {
	const ids = Array.from({ length: count }, (_, n) => `m${n}`);
	const paths: string[] = [];
	const tokens: (string | null)[] = [];
	let mutation: Mutation | undefined;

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
				expect(url.searchParams.get("maxResults")).toBe("500");
				expect(url.searchParams.has("q")).toBe(false);
				const token = url.searchParams.get("pageToken");
				tokens.push(token);
				const position = token === null ? 0 : Number(token.slice(1));
				if (position < leadingPages) {
					expect(token).toBe(position === 0 ? null : `p${position}`);
					body = { messages: [], nextPageToken: `p${position + 1}` };
				} else if (trailingPage && token?.startsWith("after")) body = { messages: [] };
				else {
					expect(token).toBe(leadingPages ? `p${leadingPages}` : null);
					const order = mutation === "order" ? [...ids].reverse() : ids;
					const refs = ["old-before", ...order, "old-after"].map((id) => ({
						id,
						threadId: `t-${id}`,
					}));
					body = {
						messages: refs,
						...(mutation === "successor"
							? { nextPageToken: "changed" }
							: trailingPage && mutation !== "end"
								? { nextPageToken: mutation === "token" ? `after${tokens.length}` : "after" }
								: {}),
					};
				}
			} else {
				const id = url.pathname.slice(messagesPath.length + 1);
				expect([...ids, "old-before", "old-after"]).toContain(id);
				body = {
					id,
					threadId: `t-${id}`,
					internalDate: String(id.startsWith("old-") ? since - 1 : since),
					labelIds: id.startsWith("old-")
						? []
						: mutation === "labels" && id === ids[0]
							? ["changed"]
							: labels,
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
		ids,
		paths,
		tokens,
		call,
		page,
		change: (value?: Mutation) => {
			mutation = value;
		},
	};
}

describe("initial Gmail pages on the SDK transport", () => {
	it.each(["initial", "resync"] as const)(
		"delivers the 31- and 32-message %s controls in order",
		async (mode) => {
			for (const count of [31, 32]) {
				const fixture = mailbox(count);
				const first = await fixture.page(mode);
				expect(first.more).toBe(count === 32);
				const final = first.more ? await fixture.page(mode, first.cursor) : first;
				const changes = first.more ? [...first.changes, ...final.changes] : final.changes;
				expect(changes.map((row) => row.kind === "email.message" && row.providerId)).toEqual(
					fixture.ids,
				);
				expect(final.more).toBe(false);
				expect(final.cursor).toBe(`gh1.p.${frontier}`);
				expect(fixture.paths.filter((path) => path.endsWith("/profile"))).toHaveLength(1);
			}
		},
	);

	it.each(["order", "labels", "end"] as const)(
		"refuses changed %s and remains resumable on the original page",
		async (mutation) => {
			const fixture = mailbox(32, 1, true);
			const first = await fixture.page("initial");
			expect(first.cursor).toMatch(/^gi1\.c\./);
			const prefix = await fixture.page("initial", first.cursor);
			expect(prefix.cursor).toMatch(/^gi1\.s\./);
			fixture.change(mutation);
			const refused = await fixture.call("initial", prefix.cursor);
			expect(refused.isError).toBe(true);
			expect(refused.structuredContent).toMatchObject({ code: "CURSOR_EXPIRED" });
			fixture.change();
			const suffix = await fixture.page("initial", prefix.cursor);
			expect(
				[...prefix.changes, ...suffix.changes].map(
					(row) => row.kind === "email.message" && row.providerId,
				),
			).toEqual(fixture.ids);
			expect(suffix.cursor).toMatch(/^gi1\.c\./);
			const last = await fixture.page("initial", suffix.cursor);
			expect(last).toEqual({ changes: [], more: false, cursor: `gh1.p.${frontier}` });
			expect(fixture.paths.filter((path) => path.endsWith("/profile"))).toHaveLength(1);
		},
	);

	it("continues with the newest token when the provider issues one on every read", async () => {
		const fixture = mailbox(32, 0, true);
		fixture.change("token");
		const prefix = await fixture.page("initial");
		expect(prefix.cursor).toMatch(/^gi1\.s\./);
		const suffix = await fixture.page("initial", prefix.cursor);
		expect(suffix.cursor).toMatch(/^gi1\.c\./);
		expect(
			[...prefix.changes, ...suffix.changes].map(
				(row) => row.kind === "email.message" && row.providerId,
			),
		).toEqual(fixture.ids);
		const last = await fixture.page("initial", suffix.cursor);
		expect(last).toEqual({ changes: [], more: false, cursor: `gh1.p.${frontier}` });
		expect(fixture.tokens).toEqual([null, null, "after2"]);
	});

	it("signals changed replay before the page-64 successor quota, then finishes the original", async () => {
		const fixture = mailbox(32, 63);
		let first = await fixture.page("resync");
		for (let i = 1; i < 63; i++) first = await fixture.page("resync", first.cursor);
		const prefix = await fixture.page("resync", first.cursor);
		expect(prefix.cursor).toMatch(/^gi1\.s\./);
		fixture.change("successor");
		const refused = await fixture.call("resync", prefix.cursor);
		expect(refused.isError).toBe(true);
		expect(refused.structuredContent).toMatchObject({ code: "CURSOR_EXPIRED" });
		fixture.change();
		const last = await fixture.page("resync", prefix.cursor);
		expect(last.cursor).toBe(`gh1.p.${frontier}`);
		expect(last.more).toBe(false);
		expect(
			[...prefix.changes, ...last.changes].map(
				(row) => row.kind === "email.message" && row.providerId,
			),
		).toEqual(fixture.ids);
	});

	it("advances repeated slices of one provider page without losing or duplicating messages", async () => {
		const fixture = mailbox(96);
		let result = await fixture.page("initial");
		const cursors: string[] = [];
		const ids: string[] = [];
		for (;;) {
			for (const row of result.changes) {
				if (row.kind !== "email.message") throw new Error("Unexpected Gmail change");
				ids.push(row.providerId);
			}
			if (!result.more) break;
			expect(result.cursor).toMatch(/^gi1\.s\./);
			expect(cursors).not.toContain(result.cursor);
			cursors.push(result.cursor);
			expect(cursors.length).toBeLessThan(96);
			result = await fixture.page("initial", result.cursor);
		}
		expect(cursors.length).toBeGreaterThanOrEqual(2);
		expect(ids).toEqual(fixture.ids);
		expect(result.cursor).toBe(`gh1.p.${frontier}`);
		expect(fixture.paths.filter((path) => path.endsWith("/profile"))).toHaveLength(1);
	});

	it("rejects a slice for another mode or cutoff before issuing any read", async () => {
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
