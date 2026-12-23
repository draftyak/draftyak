import { HostFetchParams, type HostFetchResult } from "@draftyak/protocol/host-channel";
import { createPluginContext, HostError, memoryHost, type PluginContext } from "@draftyak/sdk";
import { expect, it } from "vitest";
import { syncGmailInitial } from "../src/history/initial.ts";
import { syncGmailHistory } from "../src/sync-history.ts";

const SINCE = 1_710_000_000_123;
const INITIAL_POSITION = "9007199254740993";
const DELTA_POSITION = "9007199254740995";
const PROFILE = "/gmail/v1/users/me/profile";
const MESSAGES = "/gmail/v1/users/me/messages";
const HISTORY = "/gmail/v1/users/me/history";

function json(value: unknown): HostFetchResult {
	return {
		status: 200,
		headers: [["content-type", "application/json"]],
		body: { base64: Buffer.from(JSON.stringify(value)).toString("base64url") },
	};
}

function message(id: string) {
	return { id, threadId: `thread-${id}` };
}

function metadata(id: string) {
	return { ...message(id), internalDate: String(SINCE), labelIds: ["INBOX"] };
}

async function withProvider<T>(
	reply: (url: URL) => unknown,
	run: (context: PluginContext) => Promise<T>,
): Promise<{ result: T; calls: URL[] }> {
	const calls: URL[] = [];
	const host = memoryHost((method, params) => {
		if (method !== "host/fetch") throw new HostError("UNSUPPORTED");
		const request = HostFetchParams.parse(params);
		if (request.method !== "GET") throw new HostError("DENIED");
		const url = new URL(request.url);
		calls.push(url);
		const response = reply(url);
		if (response === undefined) throw new HostError("DENIED");
		return json(response);
	});
	try {
		const context = createPluginContext({ plugin: "@example/gmail-profile-history" }, host);
		return { result: await run(context), calls };
	} finally {
		host.close();
	}
}

it("uses the exact terminal initial position when a new context reads the first delta", async () => {
	const initial = await withProvider(
		(url) => {
			switch (url.pathname) {
				case PROFILE:
					return {
						emailAddress: "synthetic@draftyak.example",
						messagesTotal: 1,
						threadsTotal: 1,
						historyId: INITIAL_POSITION,
					};
				case MESSAGES:
					switch (url.searchParams.get("pageToken")) {
						case null:
							return { messages: [], nextPageToken: "initial-page-two" };
						case "initial-page-two":
							return { messages: [message("initial")] };
					}
					return;
				case `${MESSAGES}/initial`:
					return metadata("initial");
			}
		},
		async (context) => {
			const first = await syncGmailInitial(context, { mode: "initial", since: SINCE });
			expect(first.more).toBe(true);
			return syncGmailInitial(context, { mode: "initial", since: SINCE, cursor: first.cursor });
		},
	);
	expect(initial.calls.map((url) => url.pathname)).toEqual([
		PROFILE,
		MESSAGES,
		MESSAGES,
		`${MESSAGES}/initial`,
	]);
	expect(initial.result).toMatchObject({
		changes: [{ kind: "email.message", providerId: "initial" }],
		cursor: `gh1.p.${INITIAL_POSITION}`,
		more: false,
	});

	const late = message("late");
	const delta = await withProvider(
		(url) => {
			switch (url.pathname) {
				case HISTORY:
					return {
						historyId: DELTA_POSITION,
						history: [{ id: DELTA_POSITION, messagesAdded: [{ message: late }] }],
					};
				case `${MESSAGES}/late`:
					return metadata(late.id);
			}
		},
		(context) => syncGmailHistory(context, { mode: "delta", cursor: initial.result.cursor }),
	);
	expect(delta.calls.map((url) => url.pathname)).toEqual([HISTORY, `${MESSAGES}/late`]);
	expect(delta.calls[0]?.searchParams.get("startHistoryId")).toBe(INITIAL_POSITION);
	expect(delta.calls[0]?.searchParams.has("pageToken")).toBe(false);
	expect(delta.result).toMatchObject({
		changes: [{ kind: "email.message", providerId: late.id }],
		cursor: `gh1.p.${DELTA_POSITION}`,
		more: false,
	});
});
