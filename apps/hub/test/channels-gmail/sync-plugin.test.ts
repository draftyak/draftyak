import type { GmailBudget } from "@draftyak/fakes";
import { HostError } from "@draftyak/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GmailPolling } from "../../src/channels/gmail/job.ts";
import {
	GMAIL_CHANGES_UNITS,
	GMAIL_LISTING_UNITS,
	GmailSync,
} from "../../src/channels/gmail/sync.ts";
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
beforeEach(() => {
	// The plugin has the machine's own clock.
	vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});
afterEach(async () => {
	vi.useRealTimers();
	for (const { workers } of running.splice(0)) await workers.stop();
	for (const f of opened.splice(0)) await f.cleanup();
});

/** The most units that the calls of any sixty seconds cost together. */
function busiestMinute({ spent }: PluginChannel): number {
	const minute = (end: number) => spent.filter(({ at }) => at <= end && at > end - 60_000);
	return Math.max(...spent.map(({ at }) => minute(at).reduce((sum, { units }) => sum + units, 0)));
}

async function setup(readBudget?: GmailBudget) {
	const box = await mailbox(opened, { bodies: true });
	const channel = new PluginChannel(() => box.clock.wallMs(), readBudget);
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
	let sync = new GmailSync(box.services);
	const step = () => sync.step(box.ref(), stop.signal);
	/** Runs steps until a pass ends, waiting out the read budget. */
	const pass = async (waiting?: () => void): Promise<string[]> => {
		const kinds: string[] = [];
		for (let calls = 0; calls < 200; calls++) {
			const done = await step();
			if (done.kind === "wait") {
				waiting?.();
				box.clock.advance(done.waitMs);
				await settle();
				continue;
			}
			kinds.push(done.kind);
			if (done.kind === "page" ? !done.more : done.kind !== "rescan") return kinds;
		}
		throw new Error("The pass did not end");
	};
	/** The next run of the hub, with a new process for the plugin. */
	const restart = async () => {
		await box.restart();
		channel.restart();
		box.services = { ...box.services, channel };
		sync = new GmailSync(box.services);
	};
	const ids = () => box.messages().map(({ providerId }) => providerId);
	const stored = () =>
		box.rows<{ id: string }>("SELECT provider_id AS id FROM content_messages").map(({ id }) => id);
	/** Runs the whole service over the mailbox. */
	const serve = (paused = () => false) => {
		const { clock, f } = box;
		const service = createGmailSyncService({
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
			paused,
		});
		running.push(service);
		service.workers.start();
		return service;
	};
	/** Lets the worker go on, and the real mail reader with it, until the store shows it. */
	const until = async (done: () => boolean): Promise<void> => {
		for (let turn = 0; turn < 2_000; turn++) {
			if (done()) return;
			await new Promise((resolve) => setTimeout(resolve, 5));
			box.clock.advance(0);
		}
		throw new Error("The worker did not get there");
	};
	/** The messages whose text is there to be shown and searched. */
	const readable = () =>
		box
			.rows<{ id: string }>(
				"SELECT provider_id AS id FROM content_parsed_messages ORDER BY provider_id",
			)
			.map(({ id }) => id);
	return { box, channel, fake, add, step, pass, restart, ids, stored, serve, until, readable };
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

	it("finds mail that Gmail's search didn't show yet when the mailbox was listed", async () => {
		const { box, channel, fake, add, pass, ids, restart } = await setup();
		add("earlier", DAY_MS);
		add("just-in", 1_000);
		channel.unlisted.add("just-in");
		expect(await pass()).toEqual(["page"]);
		expect(ids()).toEqual(["earlier"]);
		await restart();
		channel.unlisted.clear();
		box.clock.advance(120_000);
		vi.setSystemTime(box.clock.wallMs());
		expect(await pass()).toEqual(["page", "page"]);
		expect(ids().toSorted()).toEqual(["earlier", "just-in"]);
		expect(box.state().historyId).toBe(fake.historyId);
		channel.reads.length = 0;
		expect(await pass()).toEqual(["page"]);
		expect(channel.reads).toEqual(["history"]);
	});

	it("takes a large mailbox in pages that fit into the minute's reads", async () => {
		const { channel, add, pass, stored } = await setup();
		for (let id = 0; id < 1_000; id++) add(`m${id}`, id * 2_000_000);
		const pages = await pass();
		expect(stored()).toHaveLength(1_000);
		expect(new Set(pages)).toEqual(new Set(["page"]));
		expect(pages.length).toBeLessThanOrEqual(21);
		const costs = channel.spent.map(({ units }) => units);
		expect(Math.max(...costs)).toBeGreaterThan(1_100);
		expect(Math.max(...costs)).toBeLessThanOrEqual(GMAIL_LISTING_UNITS);
		expect(busiestMinute(channel)).toBeLessThanOrEqual(2_400);
		expect(channel.reads.filter((path) => path === "messages/m999")).toHaveLength(1);
	});

	it("asks what changed since a listing only once the minute has room for the answer", async () => {
		const { box, channel, add, stored } = await setup();
		for (let id = 0; id < 110; id++) add(`m${id}`, id * 60_000);
		const polling = new GmailPolling(box.services);
		const { signal } = new AbortController();
		const until = async (calls: number) => {
			while (channel.spent.length < calls) {
				const { waitMs, worked } = await polling.step(box.ref(), signal);
				if (worked) continue;
				box.clock.advance(waitMs);
				await settle();
			}
		};
		await until(2);
		expect(stored()).toHaveLength(110);
		for (let id = 0; id < 60; id++) add(`late${id}`, 0);
		await until(3);
		expect(channel.requests.map(({ mode }) => mode)).toEqual(["initial", "initial", "delta"]);
		expect(channel.spent.at(-1)?.units).toBe(GMAIL_CHANGES_UNITS);
		expect(busiestMinute(channel)).toBeLessThanOrEqual(2_400);
	});

	it("goes on after a restart in the middle of the first listing", async () => {
		const { box, channel, fake, add, step, pass, stored, restart } = await setup();
		for (let id = 0; id < 130; id++) add(`m${id}`, id * 60_000);
		expect(await step()).toEqual({ kind: "page", more: true, changes: 55 });
		await restart();
		add("new", 0);
		fake.deleteMessage("m99");
		box.clock.advance(DAY_MS);
		expect(await pass()).toEqual(["page", "page"]);
		expect(stored()).toHaveLength(130);
		expect(new Set(channel.requests.map(({ mode }) => mode))).toEqual(new Set(["initial"]));
		// Nothing was read a second time, not even the position to go on from.
		expect(new Set(channel.reads).size).toBe(channel.reads.length - 2);
		expect(await pass()).toEqual(["page"]);
		expect(stored()).toHaveLength(130);
		expect(stored()).toContain("new");
		expect(stored()).not.toContain("m99");
	});

	it("keeps its place when Gmail says that the quota is used up", async () => {
		// One page alone needs more than these 40 reads a minute.
		const { box, channel, add, stored } = await setup({ units: 40, windowMs: 60_000 });
		for (let id = 0; id < 100; id++) add(`m${id}`, id * 60_000);
		const polling = new GmailPolling(box.services);
		const { signal } = new AbortController();
		for (let turn = 0; turn < 40 && box.state().syncedAt === null; turn++) {
			const { waitMs, worked } = await polling.step(box.ref(), signal);
			if (worked) continue;
			box.clock.advance(waitMs);
			await settle();
		}
		expect(stored()).toHaveLength(100);
		expect(box.state().stopCode).toBeNull();
		expect(channel.spent.filter(({ code }) => code === "RATE_LIMITED")).not.toEqual([]);
		const read = channel.reads.filter((path) => path.startsWith("messages/m"));
		// Only the reads that were refused had to be made again.
		expect(read.length - 100).toBeLessThanOrEqual(4);
	});

	const reasoned = { error: { code: 403, errors: [{ reason: "accessNotConfigured" }] } };
	const html = { status: 403, headers: { "content-type": "text/html" } };
	it.each([
		["a refusal of the owner's Google app", () => Response.json(reasoned, { status: 403 })],
		["a web page that came in its place", () => new Response("<html>DYTEST</html>", html)],
		["a refusal of the hub's own", () => new HostError("DENIED")],
	])("reads everything although each read got %s at first", async (_what, refuse) => {
		const { box, channel, add, ids } = await setup();
		for (const id of ["one", "two"]) add(id, DAY_MS);
		const polling = new GmailPolling(box.services);
		const { signal } = new AbortController();
		const refused = new Set<string>();
		channel.inPlace = (path) => {
			if (refused.has(path)) return undefined;
			refused.add(path);
			return refuse();
		};
		const until = async (count: number): Promise<number> => {
			const before = box.clock.wallMs();
			for (let turn = 0; turn < 200 && ids().length < count; turn++) {
				const { waitMs, worked } = await polling.step(box.ref(), signal);
				if (worked) continue;
				box.clock.advance(waitMs);
				await settle();
			}
			expect(ids()).toHaveLength(count);
			return box.clock.wallMs() - before;
		};
		expect(await until(2)).toBeLessThan(10 * 60_000);
		add("late", 0);
		expect(await until(3)).toBeLessThan(5 * 60_000);
		expect([...refused].toSorted()).toEqual([
			"history",
			"messages",
			"messages/late",
			"messages/one",
			"messages/two",
			"profile",
		]);
		expect(box.state().stopCode).toBeNull();
	});

	it("leaves out mail that was deleted before it was read", async () => {
		const { channel, fake, add, pass, ids } = await setup();
		add("deleted", DAY_MS);
		add("kept", DAY_MS);
		channel.onRead = (path) => {
			if (path !== "messages") return;
			channel.onRead = undefined;
			fake.deleteMessage("deleted");
		};
		expect(await pass()).toEqual(["page"]);
		expect(ids()).toEqual(["kept"]);
		expect(await pass()).toEqual(["page"]);
		expect(ids()).toEqual(["kept"]);
	});

	it("removes what went away between a listing that broke off and the next one", async () => {
		const { box, channel, fake, add, step, pass, stored } = await setup();
		for (let id = 0; id < 60; id++) add(`m${id}`, id * 60_000);
		expect(await step()).toEqual({ kind: "page", more: true, changes: 55 });
		channel.revoked = true;
		for (let attempt = 0; attempt < 20; attempt++) {
			expect(await step()).toEqual({ kind: "failed", error: { code: "AUTH_EXPIRED" } });
			box.clock.advance(60_000);
		}
		channel.revoked = false;
		expect(stored()).toContain("m9");
		fake.deleteMessage("m9");
		await pass();
		expect(box.state().historyId).toBe(fake.historyId);
		expect(stored()).toHaveLength(60);
		const check = new GmailRescanCheck(box.services);
		const { signal } = new AbortController();
		for (let left = 2; left > 0; left--)
			expect((await check.step(box.ref(), signal)).worked).toBe(true);
		expect((await check.step(box.ref(), signal)).worked).toBe(false);
		expect(stored()).toHaveLength(59);
		expect(stored()).not.toContain("m9");
	});

	it("catches up with many changes in pages that fit as well", async () => {
		const { box, channel, fake, add, pass, stored } = await setup();
		add("first", DAY_MS);
		await pass();
		channel.spent.length = 0;
		for (let id = 0; id < 300; id++) add(`m${id}`, id * 60_000);
		const waits: number[] = [];
		await pass(() => waits.push(stored().length));
		// Nothing that was read has to wait for the next minute.
		expect(waits).toEqual([101, 201]);
		expect(stored()).toHaveLength(301);
		expect(box.state().historyId).toBe(fake.historyId);
		expect(Math.max(...channel.spent.map(({ units }) => units))).toBe(GMAIL_CHANGES_UNITS);
		expect(busiestMinute(channel)).toBeLessThanOrEqual(2_400);
	});

	it("doesn't let relabelled mail hold up what is new", async () => {
		const { box, channel, fake, add, pass, ids } = await setup();
		for (let id = 0; id < 90; id++) add(`m${id}`, id * 60_000);
		await pass();
		box.clock.advance(60_000);
		for (let id = 0; id < 90; id++) fake.setLabels(`m${id}`, ["INBOX", "STARRED"]);
		add("new", 0);
		const begun = box.clock.wallMs();
		channel.reads.length = 0;
		await pass();
		expect(ids()).toContain("new");
		expect(box.messages().filter(({ labelIds }) => labelIds.includes("STARRED"))).toHaveLength(90);
		expect(new Set(channel.reads)).toEqual(new Set(["history", "messages/new"]));
		expect(box.clock.wallMs()).toBe(begun);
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

	it("goes on after a restart in the middle of a page of changes", async () => {
		const { box, channel, fake, add, step, pass, restart } = await setup();
		const ids = [...Array.from({ length: 20 }, (_, id) => `m${id}`), "oldest"];
		for (const [age, id] of ids.entries()) add(id, age * 60_000);
		await pass();
		// No listing would name any of this mail from now on.
		box.clock.advance(31 * DAY_MS);
		for (const id of ids) fake.setLabels(id, ["STARRED"]);
		expect(await step()).toEqual({ kind: "page", more: true, changes: 7 });
		await restart();
		expect(await pass()).toEqual(["page", "page"]);
		expect(channel.requests.map(({ mode }) => mode)).not.toContain("resync");
		expect(box.messages().map(({ labelIds }) => labelIds)).toEqual(ids.map(() => ["STARRED"]));
		expect(box.state().historyId).toBe(fake.historyId);
	});

	it("takes a page of changes from its start when it has changed since a restart", async () => {
		const { box, channel, fake, add, step, pass, ids, restart } = await setup();
		add("first", DAY_MS);
		await pass();
		for (let id = 0; id < 20; id++) add(`m${id}`, id * 60_000);
		expect(await step()).toEqual({ kind: "page", more: true, changes: 7 });
		await restart();
		fake.deleteMessage("m3");
		add("late", 0);
		await pass();
		expect(channel.requests.map(({ mode }) => mode)).not.toContain("resync");
		expect(ids()).toHaveLength(21);
		expect(ids()).toContain("late");
		expect(ids()).not.toContain("m3");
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
		const { box, channel, fake, add, ids, serve, until, readable } = await setup();
		add("earlier", 10 * DAY_MS);
		add("recent", DAY_MS);
		const { clock } = box;
		const { bodies, polling } = serve();
		await until(() => readable().length === 1);
		expect(ids().toSorted()).toEqual(["earlier", "recent"]);
		expect(readable()).toEqual(["recent"]);

		const earlier = box.messages().find(({ providerId }) => providerId === "earlier");
		const result = await bodies.open(box.ref(), earlier?.id ?? "");
		expect(result).toMatchObject({ kind: "ready", body: { mail: { subject: "earlier" } } });

		fake.deleteMessage("recent");
		clock.advance(1_000);
		add("late", 0);
		clock.advance(29_000);
		await until(() => readable().includes("late"));
		expect(ids().toSorted()).toEqual(["earlier", "late"]);
		expect(readable()).toEqual(["earlier", "late"]);
		expect(polling.status(box.ref())).toEqual({
			historyId: fake.historyId,
			syncedAt: clock.wallMs(),
			stopCode: null,
		});
		expect(channel.requests.map(({ mode }) => mode)).toEqual(["initial", "delta"]);
	});

	it("brings older mail up to date as well once the history has expired", async () => {
		const { box, channel, fake, add, ids, serve, until, readable } = await setup();
		for (const id of ["read", "deleted", "trashed"]) add(id, 25 * DAY_MS, ["INBOX", "UNREAD"]);
		add("recent", DAY_MS);
		serve();
		await until(() => readable().length === 1);
		expect(ids()).toHaveLength(4);
		fake.setLabels("read", ["INBOX"]);
		fake.setLabels("trashed", ["TRASH"]);
		fake.deleteMessage("deleted");
		fake.expireHistory(fake.historyId);
		add("unseen", 50 * DAY_MS);
		channel.reads.length = 0;
		box.clock.advance(10 * DAY_MS);
		add("new", 0);
		const labels = (id: string) =>
			box.messages().find(({ providerId }) => providerId === id)?.labelIds;
		const done = () => ids().length === 4 && labels("trashed")?.[0] === "TRASH";
		for (let second = 0; second < 1_000 && !done(); second++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
			box.clock.advance(1_000);
		}
		expect(ids().toSorted()).toEqual(["new", "read", "recent", "trashed"]);
		expect(labels("read")).toEqual(["INBOX"]);
		expect(labels("trashed")).toEqual(["TRASH"]);
		expect(readable()).toEqual(["new", "recent"]);
		// The new mail was listed and its text read before the older mail had its turn.
		const before = channel.reads.slice(0, channel.reads.lastIndexOf("profile"));
		expect(before.filter((path) => path === "messages/new")).toHaveLength(3);
	});

	it("shows mail again as soon as its labels have changed, also while syncing is paused", async () => {
		const { box, channel, fake, add, serve, until, readable } = await setup();
		for (const id of ["one", "two", "unread"]) add(id, DAY_MS, ["INBOX", "UNREAD"]);
		let paused = false;
		serve(() => paused);
		await until(() => readable().length === 3);
		channel.reads.length = 0;
		for (const id of ["one", "two"]) fake.setLabels(id, ["INBOX"]);
		box.clock.advance(30_000);
		await until(() => box.state().historyId === fake.historyId && readable().length === 3);
		expect(box.messages().filter(({ labelIds }) => labelIds.includes("UNREAD"))).toHaveLength(1);
		// Gmail was asked about the change alone, not about the mail again.
		expect(channel.reads).toEqual(["history"]);

		paused = true;
		box.f.store.write((sql) => sql.run("DELETE FROM content_parsed_messages"));
		box.clock.advance(60_000);
		await until(() => readable().length === 3);
		expect(channel.reads).toHaveLength(1);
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
