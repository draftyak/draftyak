import {
	createSlackReadFake,
	SLACK_READ_HOST,
	type SlackReadConversation,
} from "@draftyak/fakes/slack";
import type { SyncPage } from "@draftyak/protocol/channel-v1";
import type { HostMethods } from "@draftyak/protocol/host-channel";
import { createPluginContext } from "@draftyak/sdk/context";
import { PluginError } from "@draftyak/sdk/errors";
import { type MemoryHost, memoryHost } from "@draftyak/sdk/host";
import { afterEach, describe, expect, it } from "vitest";
import { createSlackPlugin } from "../../../../plugins/channel-slack/src/plugin.ts";
import { parseSlackRetryAfter } from "../../src/channels/slack/index.ts";
import type { JobLease } from "../../src/jobs/queue.ts";
import { newId } from "../../src/kernel/ids.ts";
import { createNativeKvMemory } from "../../src/plugins/broker/channel/native-kv-memory.ts";
import { createNativeMetadataDelivery } from "../../src/plugins/broker/channel/native-metadata-delivery.ts";
import { captureNativeMetadataRequest } from "../../src/plugins/broker/channel/native-metadata-request.ts";
import { prepareChatPage } from "../../src/sync/chat-store.ts";
import { checkedSyncPage } from "../../src/sync/pages.ts";
import { chatStoreFixture } from "../sync/chat-store-fixture.ts";

type Mode = { readonly mode: "initial"; readonly since: number } | { readonly mode: "delta" };
interface Answer {
	readonly status: number;
	readonly error: unknown;
	readonly date: string | null;
	readonly retryAfter: string | null;
}

const MINUTE = 60_000;
const INITIAL: Mode = { mode: "initial", since: 1_780_000_000_000 };
const DELTA: Mode = { mode: "delta" };
const BEFORE_SINCE = "1770000000.000100";
const ROOT = "1790000000.000100";
const REPLY = "1790000060.000200";
const [FIRST, SECOND, THIRD] = ["CDYTEST001", "CDYTEST002", "CDYTEST003"] as const;

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
	for (const store of open.splice(0)) await store.close();
});

function conversation(
	id: string,
	change: Partial<SlackReadConversation> = {},
): SlackReadConversation {
	return {
		id,
		name: `dytest-${id.toLowerCase()}`,
		kind: "public_channel",
		member: true,
		archived: false,
		sharing: "none",
		memberCount: 30,
		...change,
	};
}

/**
 * No hub code starts a channel plugin, carries its host calls or schedules its sync yet, so this
 * harness stands in for those three. The plugin's handler and the hub's request rules, response
 * delivery, plugin memory, job queue and chat store are the real ones. The hub's history window
 * check is left out: it still refuses every Slack history read.
 */
async function slackAccount(options: Parameters<typeof createSlackReadFake>[0]) {
	const store = await chatStoreFixture();
	open.push(store);
	const { account, clock, ref } = store;
	const { chat, database, queue } = store.initial;
	const slack = createSlackReadFake({ ...options, nowMs: clock.wall });
	const sync = createSlackPlugin({ scope: ref.accountId, account: ref.accountId }).tools.find(
		({ name }) => name === "channel_sync",
	);
	if (!sync) throw new Error("DYTEST sync handler missing");
	const memory = createNativeKvMemory();
	const partition = {};
	const targets: string[] = [];
	const answers: Answer[] = [];
	const deliveries: Promise<void>[] = [];

	const host: MemoryHost = memoryHost(async (method, params, signal) => {
		if (method === "host/kv.get")
			return { value: memory.get(partition, (params as { key: string }).key) };
		if (method === "host/kv.set") {
			const { key, value } = params as HostMethods["host/kv.set"]["params"];
			memory.set(partition, key, value);
			return null;
		}
		if (method !== "host/fetch") throw new Error(`DYTEST unexpected ${method}`);
		const request = captureNativeMetadataRequest(params, "slack-v1", account.account);
		const url = new URL(request.url);
		url.hostname = SLACK_READ_HOST;
		const response = await slack.fetch(url, {
			method: request.method,
			headers: request.headers.map(([name, value]) => [name, value]),
			signal,
		});
		targets.push(...slack.recorder.takeRequests().map(({ target }) => target));
		const body = Buffer.from(await response.arrayBuffer());
		answers.push({
			status: response.status,
			error: JSON.parse(body.toString("utf8")).error,
			date: response.headers.get("date"),
			retryAfter: response.headers.get("retry-after"),
		});
		const replied = Promise.withResolvers<void>();
		const delivery = createNativeMetadataDelivery(
			{ status: response.status, headers: [...response.headers], body },
			{
				replyWritten: replied.promise,
				writeChunk: async (chunk) =>
					host.notify({ jsonrpc: "2.0", method: "host/stream.chunk", params: chunk }),
			},
			request.stream,
			signal,
		);
		deliveries.push(delivery.complete());
		setImmediate(replied.resolve);
		return delivery.result;
	});

	const read = async (mode: Mode, cursor: string | null): Promise<SyncPage> => {
		const call = new AbortController();
		const context = createPluginContext(
			{ plugin: "channel-slack", account: ref.accountId },
			host,
			call.signal,
		);
		try {
			const args = { ...mode, ...(cursor === null ? {} : { cursor }) };
			return checkedSyncPage(await sync.handler(args, context, {}));
		} finally {
			call.abort();
			await Promise.all(deliveries.splice(0));
		}
	};

	const enqueue = (): string =>
		database.write((scope) =>
			queue.enqueue(scope, {
				id: newId(),
				accountId: ref.accountId,
				ownerId: account.account.userId,
				kind: "sync",
				refId: ref.pluginInstanceId,
			}),
		).id;

	/** Applies page after page; undefined means that the queue doesn't hand the job out yet. */
	async function run(jobId: string, mode: Mode) {
		const claimed = database.write((scope) => queue.claim(scope, ref.accountId, jobId));
		if (!claimed) return undefined;
		let lease: JobLease = claimed;
		let position = database.write((scope) => chat.checkpoint(scope, ref));
		const changedMessages: string[] = [];
		for (;;) {
			let page: SyncPage;
			try {
				page = await read(mode, position.cursor);
			} catch (error) {
				const wait = parseSlackRetryAfter(answers.at(-1)?.retryAfter, clock.wall) ?? undefined;
				database.write((scope) => queue.fail(scope, lease, wait));
				return { error, changedMessages };
			}
			const prepared = prepareChatPage({
				...ref,
				expectedCursor: position.cursor,
				expectedRevision: position.revision,
				cursor: page.cursor,
				changes: page.changes,
			});
			const applied = database.write((scope) => chat.applyPage(scope, lease, prepared));
			changedMessages.push(...applied.changedMessageIds);
			({ lease, checkpoint: position } = applied);
			if (page.more) continue;
			database.write((scope) => queue.complete(scope, lease));
			return { error: undefined, changedMessages };
		}
	}

	return {
		slack,
		answers,
		targets,
		enqueue,
		run,
		async sync(mode: Mode): Promise<readonly string[]> {
			const result = await run(enqueue(), mode);
			if (!result || result.error) throw result?.error ?? new Error("DYTEST job not handed out");
			return result.changedMessages;
		},
		advance(ms: number): void {
			clock.wall += ms;
			clock.monotonic += ms;
			slack.clock.advance(ms);
		},
		thread: (channelId: string, threadTs: string) =>
			database.write((scope) => chat.readThread(scope, ref, { channelId, threadTs })),
		stored: () =>
			database.write((scope) => {
				const sql = database.sql(scope);
				const channels = sql.all<{ id: string; facts: string }>(
					"SELECT channel_id AS id,metadata_json AS facts FROM main.chatcontent_channels ORDER BY channel_id",
				);
				return {
					position: chat.checkpoint(scope, ref),
					channels: Object.fromEntries(channels.map(({ id, facts }) => [id, JSON.parse(facts)])),
					messages: sql.all<{ channelId: string; ts: string; digest: string }>(
						"SELECT channel_id AS channelId,ts,payload_sha256 AS digest FROM main.chatcontent_messages ORDER BY channel_id,ts",
					),
				};
			}),
	};
}

describe("Slack account sync into the chat store", () => {
	it("stores each conversation and message of a first sync once and then nothing new", async () => {
		const hub = await slackAccount({
			conversations: [
				conversation(FIRST),
				conversation(SECOND, { kind: "private_channel", sharing: "external", memberCount: 4 }),
				conversation(THIRD, { kind: "im", memberCount: 2 }),
			],
		});
		const say = (id: string, ts: string, text: string, threadTs?: string): void =>
			hub.slack.addMessage(id, {
				ts,
				user: "UDYTEST02",
				text,
				...(threadTs === undefined ? {} : { threadTs }),
			});
		say(FIRST, BEFORE_SINCE, "DYTEST before the synced period");
		say(FIRST, ROOT, "DYTEST see https://docs.example.test/private?canary=hidden");
		say(FIRST, REPLY, "DYTEST answer", ROOT);
		// More than 64 KiB on one page, so the hub delivers it in chunks.
		const long = Array.from({ length: 20 }, (_, n) => `17900001${n + 10}.000100`);
		for (const ts of long) say(SECOND, ts, `DYTEST ${"x".repeat(3_900)}`);

		const changed = await hub.sync(INITIAL);
		const stored = hub.stored();
		expect(stored.channels).toEqual({
			[FIRST]: {
				kind: "chat.conversation",
				channelId: FIRST,
				type: "public",
				name: "dytest-cdytest001",
				external: false,
				shared: false,
				memberCount: 30,
				archived: false,
				member: true,
			},
			[SECOND]: expect.objectContaining({ type: "private", external: true, shared: true }),
			[THIRD]: expect.objectContaining({ type: "dm", memberCount: 2 }),
		});
		expect(stored.messages.map(({ channelId, ts }) => [channelId, ts])).toEqual([
			[FIRST, ROOT],
			[FIRST, REPLY],
			...long.map((ts) => [SECOND, ts]),
		]);
		expect(changed).toHaveLength(stored.messages.length);
		expect(hub.thread(FIRST, ROOT).messages.map(({ body }) => body.text)).toEqual([
			"DYTEST see [link 1: docs.example.test]",
			"DYTEST answer",
		]);

		expect(await hub.sync(DELTA)).toEqual([]);
		const { channels, messages, position } = hub.stored();
		expect({ channels, messages }).toEqual({
			channels: stored.channels,
			messages: stored.messages,
		});
		expect(position.cursor).toBe(stored.position.cursor);
	});

	it("waits for Retry-After and then goes on from the stored position", async () => {
		const ids = Array.from({ length: 105 }, (_, n) => `CDYTEST${String(n).padStart(3, "0")}`);
		const hub = await slackAccount({
			conversations: ids.map((id) => conversation(id)),
			readBudget: { calls: 50, windowMs: MINUTE },
			cursorMs: 10 * MINUTE,
		});
		for (const id of ids.slice(0, 5))
			hub.slack.addMessage(id, { ts: ROOT, user: "UDYTEST02", text: "DYTEST hello" });
		const job = hub.enqueue();

		expect((await hub.run(job, INITIAL))?.error).toBeInstanceOf(PluginError);
		expect(hub.answers.at(-1)).toEqual({
			status: 429,
			error: "ratelimited",
			date: new Date(hub.slack.clock.now()).toUTCString(),
			retryAfter: "60",
		});
		const held = hub.stored();
		expect(Object.keys(held.channels)).toEqual(ids.slice(0, 50));
		hub.advance(MINUTE - 1);
		expect(await hub.run(job, INITIAL)).toBeUndefined();
		expect(hub.stored()).toEqual(held);

		hub.advance(1);
		expect((await hub.run(job, INITIAL))?.error).toBeInstanceOf(PluginError);
		expect(Object.keys(hub.stored().channels)).toEqual(ids.slice(0, 100));
		hub.advance(MINUTE);
		expect((await hub.run(job, INITIAL))?.error).toBeUndefined();
		const stored = hub.stored();
		expect(Object.keys(stored.channels)).toEqual(ids);
		expect(stored.messages.map(({ channelId }) => channelId)).toEqual(ids.slice(0, 5));
		const answered = hub.targets.filter((_, n) => hub.answers[n]?.status === 200);
		expect(answered).toHaveLength(2 + 2 * ids.length + 5);
		expect(new Set(answered).size).toBe(answered.length);
	});

	it.each([
		{ change: "a rename", patch: { name: "dytest-new" }, facts: { name: "dytest-new" } },
		{ change: "an archive", patch: { archived: true }, facts: { archived: true } },
		{
			change: "an external share with more members",
			patch: { sharing: "external", memberCount: 41 },
			facts: { external: true, shared: true, memberCount: 41 },
		},
	] as const)("stores $change and leaves the messages and other channels alone", async (row) => {
		const hub = await slackAccount({ conversations: [conversation(FIRST), conversation(SECOND)] });
		hub.slack.addMessage(FIRST, { ts: ROOT, user: "UDYTEST02", text: "DYTEST hello" });
		await hub.sync(INITIAL);
		const before = hub.stored();

		hub.slack.changeConversation(FIRST, row.patch);
		expect(await hub.sync(DELTA)).toEqual([]);
		const after = hub.stored();
		expect(after.channels).toEqual({
			...before.channels,
			[FIRST]: { ...before.channels[FIRST], ...row.facts },
		});
		expect(after.messages).toEqual(before.messages);
	});

	it("adds a new reply to its thread without storing the root again", async () => {
		const hub = await slackAccount({ conversations: [conversation(FIRST)], threadedRoots: true });
		hub.slack.addMessage(FIRST, { ts: ROOT, user: "UDYTEST02", text: "DYTEST question" });
		await hub.sync(INITIAL);
		const before = hub.thread(FIRST, ROOT);

		hub.slack.addMessage(FIRST, {
			ts: REPLY,
			threadTs: ROOT,
			user: "UDYTEST03",
			text: "DYTEST answer",
		});
		const changed = await hub.sync(DELTA);
		const after = hub.thread(FIRST, ROOT);
		expect(after).toMatchObject({
			availability: "available",
			conversationId: before.conversationId,
			messages: [{ ts: ROOT }, { ts: REPLY, threadTs: ROOT, body: { text: "DYTEST answer" } }],
		});
		expect(after.messages[0]).toEqual(before.messages[0]);
		expect(changed).toEqual([after.messages[1]?.id]);
	});

	it("stops at the first answer to a revoked token and keeps what is stored", async () => {
		const hub = await slackAccount({ conversations: [conversation(FIRST)] });
		hub.slack.addMessage(FIRST, { ts: ROOT, user: "UDYTEST02", text: "DYTEST hello" });
		await hub.sync(INITIAL);
		const before = hub.stored();
		const asked = hub.answers.length;

		hub.slack.changeConversation(FIRST, { name: "dytest-new" });
		hub.slack.revoke();
		expect((await hub.run(hub.enqueue(), DELTA))?.error).toBeInstanceOf(PluginError);
		expect(hub.answers.slice(asked)).toMatchObject([{ status: 200, error: "token_revoked" }]);
		expect(hub.stored()).toEqual(before);
	});
});
