import { afterEach, describe, expect, it } from "vitest";
import { GmailSync } from "../../src/channels/gmail/sync.ts";
import {
	createGmailSyncService,
	type GmailSyncService,
} from "../../src/channels/gmail/sync-service.ts";
import { GmailRescanCheck } from "../../src/sync/gmail-rescan.ts";
import { settle } from "../kernel/fake-clock.ts";
import type { NativeApplyFixture } from "../sync/apply-fixture.ts";
import { PluginChannel, rawMail } from "./plugin-port.ts";
import { bodyStores, DAY_MS, gmailBodies, mailbox, NOW } from "./sync-fixture.ts";

const opened: NativeApplyFixture[] = [];
const running: GmailSyncService[] = [];
afterEach(async () => {
	for (const { workers } of running.splice(0)) await workers.stop();
	for (const f of opened.splice(0)) await f.cleanup();
});

async function setup(providerNow?: number) {
	const box = await mailbox(opened, { bodies: true });
	const channel = new PluginChannel(() => providerNow ?? box.clock.wallMs());
	box.services = { ...box.services, channel };
	const { fake } = channel;
	const stop = new AbortController();
	const add = (id: string, ageMs: number, labelIds = ["INBOX"]) =>
		fake.addMessage({
			id,
			threadId: `t-${id}`,
			raw: rawMail(id),
			labelIds,
			internalDate: box.clock.wallMs() - ageMs,
		});
	const step = () => new GmailSync(box.services).step(box.ref(), stop.signal);
	/** Runs steps until a pass ends, waiting out the read budget. */
	const pass = async (): Promise<string[]> => {
		const kinds: string[] = [];
		for (let calls = 0; calls < 20; calls++) {
			const done = await step();
			if (done.kind === "wait") {
				box.clock.advance(done.waitMs);
				await settle();
				continue;
			}
			kinds.push(done.kind);
			if (done.kind === "page" ? !done.more : done.kind !== "rescan") return kinds;
		}
		throw new Error("The pass did not end");
	};
	const ids = () => box.messages().map(({ providerId }) => providerId);
	return { box, channel, fake, add, step, pass, ids };
}

describe("a mailbox behind the real plugin", () => {
	it("reads the first days, then only what changed", async () => {
		const { box, channel, fake, add, pass, ids } = await setup();
		add("new", DAY_MS);
		add("recent", 20 * DAY_MS);
		add("old", 31 * DAY_MS);
		expect(await pass()).toEqual(["page"]);
		expect(ids().toSorted()).toEqual(["new", "recent"]);
		expect(box.state().historyId).toBe(fake.historyId);

		box.clock.advance(60_000);
		fake.setLabels("new", ["INBOX", "STARRED"]);
		fake.deleteMessage("recent");
		add("late", 1_000, ["INBOX", "UNREAD"]);
		channel.reads.length = 0;
		expect(await pass()).toEqual(["page"]);
		expect(channel.reads).not.toContain("messages");
		expect(ids().toSorted()).toEqual(["late", "new"]);
		expect(box.messages().find(({ providerId }) => providerId === "new")?.labelIds).toEqual([
			"INBOX",
			"STARRED",
		]);
		expect(box.state().historyId).toBe(fake.historyId);
		expect(channel.requests.map(({ mode }) => mode)).toEqual(["initial", "delta"]);
	});

	it("takes a mailbox of several pages without passing the read budget", async () => {
		// The fake's page tokens last one minute of its clock, less than the wait for the budget.
		const { box, channel, add, pass, ids } = await setup(NOW);
		for (let id = 0; id < 520; id++) add(`m${id}`, id * 60_000);
		expect(await pass()).toEqual(["page", "page"]);
		expect(ids()).toHaveLength(100);
		expect(box.rows("SELECT id FROM content_messages")).toHaveLength(520);
		expect(channel.requests).toHaveLength(2);
		// 520 metadata reads alone are 10,400 units; the second page waited for their minutes.
		expect(box.clock.wallMs() - NOW).toBeGreaterThanOrEqual(180_000);
	});

	it("lists a page again when mail on it was deleted before it was read", async () => {
		const { channel, fake, add, step, pass, ids } = await setup();
		add("deleted", DAY_MS);
		add("kept", DAY_MS);
		channel.onRead = (path) => {
			if (path !== "messages") return;
			channel.onRead = undefined;
			fake.deleteMessage("deleted");
		};
		expect(await step()).toEqual({ kind: "failed", error: { code: "TRANSIENT" } });
		expect(await pass()).toEqual(["page"]);
		expect(ids()).toEqual(["kept"]);
	});

	it("takes a long list of changes in the plugin's own slices", async () => {
		const { box, fake, add, pass, ids } = await setup();
		add("first", DAY_MS);
		await pass();
		for (let id = 0; id < 9; id++) add(`m${id}`, id * 60_000);
		expect(await pass()).toEqual(["page", "page"]);
		expect(ids()).toHaveLength(10);
		expect(box.state().historyId).toBe(fake.historyId);
	});

	it("rescans once the provider no longer has the history, and keeps what it holds", async () => {
		const { box, channel, fake, add, pass, ids } = await setup();
		add("kept", DAY_MS);
		expect(await pass()).toEqual(["page"]);
		const before = box.messages()[0]?.id;
		box.clock.advance(8 * DAY_MS);
		add("later", 2 * DAY_MS);
		fake.setLabels("kept", ["STARRED"]);
		fake.expireHistory(fake.historyId);
		channel.requests.length = 0;
		expect(await pass()).toEqual(["rescan", "page"]);
		expect(channel.requests.map(({ mode }) => mode)).toEqual(["delta", "resync"]);
		expect(ids().toSorted()).toEqual(["kept", "later"]);
		expect(box.messages().find(({ providerId }) => providerId === "kept")).toMatchObject({
			id: before,
			labelIds: ["STARRED"],
		});
		expect(box.state().historyId).toBe(fake.historyId);
	});

	it("asks Gmail before it removes mail that a rescan did not list", async () => {
		const { box, channel, fake, add, pass, ids } = await setup();
		for (const id of ["kept", "deleted", "trashed"]) add(id, DAY_MS);
		await pass();
		box.clock.advance(8 * DAY_MS);
		fake.deleteMessage("deleted");
		fake.setLabels("trashed", ["TRASH"]);
		fake.expireHistory(fake.historyId);
		expect(await pass()).toEqual(["rescan", "page"]);
		expect(ids()).toHaveLength(3);
		channel.reads.length = 0;
		const check = new GmailRescanCheck(box.services);
		const signal = new AbortController().signal;
		for (let step = 0; step < 3; step++)
			expect((await check.step(box.ref(), signal)).worked).toBe(true);
		expect(channel.reads.toSorted()).toEqual([
			"messages/deleted",
			"messages/trashed",
			"messages/trashed",
		]);
		expect(ids().toSorted()).toEqual(["kept", "trashed"]);
		expect(box.messages().find(({ providerId }) => providerId === "trashed")?.labelIds).toEqual([
			"TRASH",
		]);
		expect(box.rows("SELECT id FROM jobs WHERE state='RUNNING'")).toEqual([]);
	});

	it("opens a message through the plugin and keeps its body", async () => {
		const { box, channel, fake, add, pass } = await setup();
		add("opened", DAY_MS);
		add("deleted", DAY_MS);
		await pass();
		const bodies = gmailBodies(box);
		const open = async (providerId: string) => {
			const message = box.messages().find((found) => found.providerId === providerId);
			const result = bodies.open(box.ref(), message?.id ?? "");
			await bodies.step(box.ref(), new AbortController().signal);
			return result;
		};
		channel.reads.length = 0;
		const first = await open("opened");
		if (first.kind !== "ready") throw new Error("DYTEST body is missing");
		expect(first.body.mail.subject).toBe("opened");
		expect(first.body.rawBytes).toBe(rawMail("opened").byteLength);
		expect(channel.reads).toEqual(["messages/opened", "messages/opened"]);
		expect(await open("opened")).toEqual(first);
		expect(channel.reads).toHaveLength(2);
		fake.deleteMessage("deleted");
		expect(await open("deleted")).toEqual({ kind: "unavailable", reason: "missing" });
		expect(box.messages().map(({ providerId }) => providerId)).toEqual(["opened"]);
	});

	it("keeps a mailbox and its latest bodies current on its own", async () => {
		const { box, channel, fake, add, ids } = await setup();
		add("earlier", 10 * DAY_MS);
		add("recent", DAY_MS);
		const { clock, f } = box;
		const { bodies, polling, workers } = createGmailSyncService({
			database: f.database,
			accounts: f.accounts,
			devices: f.devices,
			jobs: f.jobs,
			metadata: f.model,
			clock,
			channel,
			...bodyStores(box),
			gate: { state: () => "running" },
			served: ({ id }) => id === f.account.id,
		});
		running.push({ bodies, polling, workers });
		/** Lets the worker go on, and the real mail reader with it, until the store shows it. */
		const until = async (done: () => boolean): Promise<void> => {
			for (let turn = 0; turn < 2_000; turn++) {
				if (done()) return;
				await new Promise((resolve) => setTimeout(resolve, 5));
				clock.advance(0);
			}
			throw new Error("The worker did not get there");
		};
		const stored = () =>
			box
				.rows<{ id: string }>(
					"SELECT provider_id AS id FROM content_parsed_messages ORDER BY provider_id",
				)
				.map(({ id }) => id);
		workers.start();
		await until(() => stored().length === 1);
		expect(ids().toSorted()).toEqual(["earlier", "recent"]);
		expect(stored()).toEqual(["recent"]);

		const earlier = box.messages().find(({ providerId }) => providerId === "earlier");
		const result = await bodies.open(box.ref(), earlier?.id ?? "");
		expect(result).toMatchObject({ kind: "ready", body: { mail: { subject: "earlier" } } });

		fake.deleteMessage("recent");
		clock.advance(1_000);
		add("late", 0);
		clock.advance(29_000);
		await until(() => stored().includes("late"));
		expect(ids().toSorted()).toEqual(["earlier", "late"]);
		expect(stored()).toEqual(["earlier", "late"]);
		expect(polling.status(box.ref())).toEqual({
			historyId: fake.historyId,
			syncedAt: clock.wallMs(),
			stopCode: null,
		});
		expect(channel.requests.map(({ mode }) => mode)).toEqual(["initial", "delta"]);
	});

	it("reports revoked access and leaves the mailbox where it was", async () => {
		const { box, channel, fake, add, step, pass, ids } = await setup();
		add("first", DAY_MS);
		await pass();
		const { historyId } = box.state();
		add("second", 1_000);
		channel.revoked = true;
		box.clock.advance(30_000);
		expect(await step()).toEqual({ kind: "failed", error: { code: "AUTH_EXPIRED" } });
		expect(ids()).toEqual(["first"]);
		expect(box.state().historyId).toBe(historyId);
		channel.revoked = false;
		box.clock.advance(30_000);
		expect(await pass()).toEqual(["page"]);
		expect(ids().toSorted()).toEqual(["first", "second"]);
		expect(box.state().historyId).toBe(fake.historyId);
	});
});
