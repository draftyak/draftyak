import type { PluginContext } from "@draftyak/sdk";
import { expect, it, vi } from "vitest";
import { gmailHistoryCursor, syncGmailHistory } from "../src/sync-history.ts";

const HISTORY = "/gmail/v1/users/me/history";
const MESSAGES = "/gmail/v1/users/me/messages/";
const START = "1000";
const NEXT = "1001";

function added(id: string, historyId: string) {
	return { id: historyId, messagesAdded: [{ message: { id, threadId: `thread-${id}` } }] };
}

it("retries the same continuation after a late hydration failure", async () => {
	const historyRequests: [string | null, string | null][] = [];
	const hydrationRequests: string[] = [];
	let secondMessageAttempts = 0;
	const unexpected = vi.fn(async () => {
		throw new Error("Unexpected host operation");
	});
	const context: PluginContext = {
		plugin: "@example/gmail-continuation-retry",
		signal: new AbortController().signal,
		async fetch(input) {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.pathname === HISTORY) {
				const start = url.searchParams.get("startHistoryId");
				historyRequests.push([start, url.searchParams.get("pageToken")]);
				return Response.json(
					start === START
						? { historyId: "1005", nextPageToken: "DYTEST", history: [added("m1", NEXT)] }
						: { historyId: "1020", history: [added("m2", "1004"), added("m3", "1005")] },
				);
			}
			if (!url.pathname.startsWith(MESSAGES)) throw new Error("Unexpected provider request");
			const id = url.pathname.slice(MESSAGES.length);
			hydrationRequests.push(id);
			if (id === "m3" && ++secondMessageAttempts === 1) return new Response(null, { status: 503 });
			return Response.json({
				id,
				threadId: `thread-${id}`,
				internalDate: "1710000000123",
				labelIds: ["INBOX"],
			});
		},
		ws: { open: unexpected },
		kv: { get: unexpected, set: unexpected, delete: unexpected },
		changed: unexpected,
		log: unexpected,
		progress: unexpected,
	};

	const first = await syncGmailHistory(context, {
		mode: "delta",
		cursor: gmailHistoryCursor(START),
	});
	expect(first.more).toBe(true);
	expect(first.changes).toMatchObject([{ kind: "email.message", providerId: "m1" }]);
	const continuation = { mode: "delta", cursor: first.cursor } as const;
	await expect(syncGmailHistory(context, continuation)).rejects.toMatchObject({
		result: { code: "TRANSIENT" },
	});
	expect(hydrationRequests).toEqual(["m1", "m2", "m3"]);
	expect(unexpected).not.toHaveBeenCalled();

	const retried = await syncGmailHistory(context, continuation);
	expect(historyRequests).toEqual([
		[START, null],
		[NEXT, null],
		[NEXT, null],
	]);
	expect(hydrationRequests).toEqual(["m1", "m2", "m3", "m2", "m3"]);
	expect(retried).toMatchObject({ more: false, cursor: gmailHistoryCursor("1020") });
	expect(retried.changes).toMatchObject([
		{ kind: "email.message", providerId: "m2" },
		{ kind: "email.message", providerId: "m3" },
	]);
	expect(unexpected).not.toHaveBeenCalled();
});
