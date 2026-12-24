import { afterEach, describe, expect, it } from "vitest";
import { GmailSync } from "../../src/channels/gmail/sync.ts";
import { GmailRescanCheck } from "../../src/sync/gmail-rescan.ts";
import { settle } from "../kernel/fake-clock.ts";
import type { NativeApplyFixture } from "../sync/apply-fixture.ts";
import { PluginChannel, rawMail } from "./plugin-port.ts";
import { DAY_MS, mailbox, NOW } from "./sync-fixture.ts";

const opened: NativeApplyFixture[] = [];
afterEach(async () => {
	for (const f of opened.splice(0)) await f.cleanup();
});

async function setup(providerNow?: number) {
	const box = await mailbox(opened);
	const channel = new PluginChannel(() => providerNow ?? box.clock.wallMs());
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
	const step = () => new GmailSync({ ...box.services, channel }).step(box.ref(), stop.signal);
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
		const check = new GmailRescanCheck({ ...box.services, channel });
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
