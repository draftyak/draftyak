import { expect, it } from "vitest";
import { createSlackReadFake, type SlackReadConversation } from "../src/slack.ts";

interface ConversationPage {
	readonly channels: readonly { readonly id: string; readonly name: string }[];
	readonly response_metadata: { readonly next_cursor: string };
}

function channel(id: string, name: string): SlackReadConversation {
	return {
		id,
		name,
		kind: "public_channel",
		member: true,
		archived: false,
		sharing: "none",
		memberCount: 1,
	};
}

it("resumes the original conversation cursor after the synthetic rate window resets", async () => {
	const windowMs = 2_001;
	const second = channel("C00000002", "second");
	const fake = createSlackReadFake({
		conversations: [channel("C00000001", "first"), second, channel("C00000003", "third")],
		nowMs: 1_700_000_000_000,
		readBudget: { calls: 1, windowMs },
	});
	const target = "/api/users.conversations?limit=1";
	const initial = await fake.fetch(target);
	expect(initial.status).toBe(200);
	const first = (await initial.json()) as ConversationPage;
	expect(first.channels.map(({ id }) => id)).toEqual(["C00000001"]);
	const cursor = first.response_metadata.next_cursor;
	expect(cursor).not.toBe("");
	const continuation = `${target}&cursor=${cursor}`;

	const throttled = await fake.fetch(continuation);
	expect(throttled.status).toBe(429);
	expect(throttled.headers.get("retry-after")).toBe("3");
	expect(await throttled.json()).toEqual({ ok: false, error: "ratelimited" });
	fake.changeConversation(second.id, { name: "renamed" });
	expect(fake.conversation(second.id).name).toBe("renamed");

	fake.clock.advance(windowMs - 1);
	const tooEarly = await fake.fetch(continuation);
	expect(tooEarly.status).toBe(429);
	expect(tooEarly.headers.get("retry-after")).toBe("1");

	fake.clock.advance(1);
	const admitted = await fake.fetch(continuation);
	expect(admitted.status).toBe(200);
	const next = (await admitted.json()) as ConversationPage;
	expect(next.channels).toMatchObject([{ id: second.id, name: second.name }]);
	expect(next.response_metadata.next_cursor).not.toBe("");

	fake.clock.advance(windowMs);
	const terminal = await fake.fetch(`${target}&cursor=${next.response_metadata.next_cursor}`);
	expect(terminal.status).toBe(200);
	const last = (await terminal.json()) as ConversationPage;
	expect(last.channels.map(({ id }) => id)).toEqual(["C00000003"]);
	expect(last.response_metadata.next_cursor).toBe("");
});
