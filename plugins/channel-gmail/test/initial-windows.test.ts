import {
	createGmailFake,
	GMAIL_READONLY_SCOPE,
	type GmailBudget,
	type GmailFake,
} from "@draftyak/fakes";
import type { SyncPage } from "@draftyak/protocol/channel-v1";
import { HostFetchParams } from "@draftyak/protocol/host-channel";
import type { EmailMessageChange, PluginChange } from "@draftyak/protocol/normalized-change";
import { createPluginContext, HostError, memoryHost, PluginError } from "@draftyak/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncGmail } from "../src/sync-data.ts";

const NOW = 1_700_000_000_000;
const DAY = 86_400_000;
const SINCE = NOW - 30 * DAY;
const API = "/gmail/v1/users/me/";
const raw = new TextEncoder().encode("Subject: DYTEST\r\n\r\nDYTEST\r\n");

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

function price(path: string): number {
	if (path === "profile") return 1;
	if (path === "history") return 2;
	return path === "messages" ? 5 : 20;
}

/** A list as Gmail's search answers while it doesn't know some of the mail yet. */
function without(ids: ReadonlySet<string>, body: Buffer): Buffer {
	const { messages, ...rest } = JSON.parse(body.toString("utf8")) as {
		messages?: { id: string }[];
	};
	const shown = messages?.filter(({ id }) => !ids.has(id));
	return Buffer.from(JSON.stringify({ ...rest, messages: shown }));
}

/** The hub's side of a listing: it keeps the pages and the cursor, nothing else. */
class Mailbox {
	readonly fake: GmailFake;
	readonly stored = new Map<string, EmailMessageChange>();
	/** The provider reads of each page, by path, and the searches among them. */
	readonly pages: string[][] = [];
	readonly searches: string[] = [];
	/** Mail that the search doesn't show yet. */
	readonly unlisted = new Set<string>();
	onRead: ((path: string) => void) | undefined;
	/** Changes what Gmail says of the mailbox's changes. */
	onHistory: ((body: unknown) => unknown) | undefined;
	#cursor: string | undefined;
	#listed = false;
	readonly #kv = new Map<string, unknown>();
	constructor(readBudget?: GmailBudget) {
		this.fake = createGmailFake({
			clock: { now: () => Date.now() },
			accessGrant: () => ({
				scopes: [GMAIL_READONLY_SCOPE],
				expiresAt: Number.MAX_SAFE_INTEGER,
			}),
			...(readBudget === undefined ? {} : { readBudget }),
		});
	}
	add(id: string, internalDate: number, labelIds = ["INBOX"]): void {
		this.fake.addMessage({ id, threadId: `t-${id}`, raw, labelIds, internalDate });
	}
	/** One call on a new host, as after a restart: only the cursor is left of the calls before. */
	async page(): Promise<SyncPage> {
		const reads: string[] = [];
		this.pages.push(reads);
		const host = memoryHost(async (method, params) => {
			const { key, value } = params as { key: string; value: unknown };
			if (method === "host/kv.get") return { value: this.#kv.get(key) ?? null };
			if (method === "host/kv.set") {
				this.#kv.set(key, value);
				return null;
			}
			if (method !== "host/fetch") throw new HostError("UNSUPPORTED");
			const url = new URL(HostFetchParams.parse(params).url);
			const path = url.pathname.slice(API.length);
			reads.push(path);
			if (path === "messages") this.searches.push(url.searchParams.get("q") ?? "");
			// This host hands over 64 KiB at once, so a long list of deletions comes in more pages.
			if (url.searchParams.has("historyTypes")) url.searchParams.set("maxResults", "250");
			const response = await this.fake.fetch(url, { headers: { authorization: "Bearer DYTEST" } });
			this.onRead?.(path);
			const sent = Buffer.from(await response.arrayBuffer());
			const body =
				path === "history" && response.ok && this.onHistory
					? Buffer.from(JSON.stringify(this.onHistory(JSON.parse(sent.toString("utf8")))))
					: sent;
			const shown = path === "messages" && response.ok ? without(this.unlisted, body) : body;
			return {
				status: response.status,
				headers: [...response.headers],
				body: { base64: shown.toString("base64url") },
			};
		});
		try {
			const context = createPluginContext({ plugin: "@example/gmail-windows" }, host);
			const cursor = this.#cursor;
			const page = await syncGmail(
				context,
				this.#listed && cursor !== undefined
					? { mode: "delta", cursor }
					: { mode: "initial", since: SINCE, ...(cursor === undefined ? {} : { cursor }) },
			);
			if (page.more) expect(page.cursor).not.toBe(cursor);
			for (const change of page.changes) this.#store(change);
			this.#cursor = page.cursor;
			if (!page.more) this.#listed = true;
			return page;
		} finally {
			host.close();
		}
	}
	/** Goes on to the end of a listing or of the changes, and says how many pages it took. */
	async rest(): Promise<number> {
		for (let count = 1; count < 200; count++) if (!(await this.page()).more) return count;
		throw new Error("The listing did not end");
	}
	units(): number[] {
		return this.pages.map((reads) => reads.reduce((sum, path) => sum + price(path), 0));
	}
	#store(change: PluginChange): void {
		if (change.kind === "email.message") this.stored.set(change.providerId, change);
		else if (change.kind === "email.deleted") this.stored.delete(change.providerId);
		else if (change.kind === "email.labels") {
			const before = this.stored.get(change.providerId);
			if (before) this.stored.set(change.providerId, { ...before, labelIds: change.labelIds });
		}
	}
}

async function code(work: Promise<unknown>): Promise<unknown> {
	try {
		await work;
	} catch (error) {
		if (error instanceof PluginError) return error.result;
		throw error;
	}
	return undefined;
}

describe("a listing of Gmail by date", () => {
	it("asks only for the days since the limit and one more, whatever the time zone", async () => {
		const box = new Mailbox();
		box.add("new", NOW - 1_000);
		box.add("edge", SINCE);
		box.add("outside", SINCE - 1);
		box.add("ancient", SINCE - 2 * DAY);
		box.add("junk", NOW, ["SPAM"]);
		const page = await box.page();
		expect(page.more).toBe(false);
		expect([...box.stored.keys()]).toEqual(["new", "edge"]);
		expect(box.searches).toEqual([`after:${(SINCE - DAY) / 1_000 - 1}`]);
		expect(box.pages).toEqual([
			["profile", "messages", "messages/outside", "messages/new", "messages/edge"],
		]);
	});

	it("takes a mailbox that no single list can hold in pages of a known price", async () => {
		const box = new Mailbox();
		// Most of it is from one busy hour ten days ago, the rest is spread over the month.
		for (let id = 0; id < 700; id++) box.add(`busy${id}`, NOW - 10 * DAY + id * 5_000);
		for (let id = 0; id < 300; id++) box.add(`calm${id}`, SINCE + id * 8_600_000);
		const count = await box.rest();
		expect(box.stored.size).toBe(1_000);
		// 1,000 messages at 55 a page, and a few read twice where two windows touch.
		expect(count).toBeGreaterThanOrEqual(19);
		expect(count).toBeLessThanOrEqual(22);
		for (const units of box.units()) expect(units).toBeLessThanOrEqual(1_141);
		expect(box.pages.flat().filter((path) => path === "profile")).toHaveLength(1);
		expect(box.pages.flat().filter((path) => path === "messages").length).toBeLessThan(60);
		const dates = [...box.stored.values()].map(({ internalDate }) => internalDate);
		expect(Math.min(...dates.slice(0, 55))).toBeGreaterThan(NOW - 16 * DAY);
	});

	it("loses nothing that comes, goes or changes while it runs", async () => {
		let seed = 7;
		const random = (below: number): number => {
			seed = (seed * 48_271) % 2_147_483_647;
			return seed % below;
		};
		const box = new Mailbox();
		const live: string[] = [];
		const add = (id: string, internalDate: number): void => {
			box.add(id, internalDate);
			live.push(id);
		};
		for (let id = 0; id < 640; id++)
			add(`m${String(random(1e9)).padStart(9, "0")}x${id}`, NOW - random(30 * DAY));
		let turn = 0;
		box.onRead = () => {
			if (++turn % 3 !== 0 || turn > 700) return;
			const at = random(live.length);
			const id = live[at] ?? "";
			switch (random(4)) {
				case 0:
					return add(`n${turn}`, NOW + turn);
				case 1:
					// Imported mail has an old date, so it can arrive where the listing has been.
					return add(`a${turn}`, NOW - random(29 * DAY));
				case 2:
					live.splice(at, 1);
					return box.fake.deleteMessage(id);
				default:
					box.fake.setLabels(id, ["INBOX", `L${turn}`]);
			}
		};
		expect(await box.rest()).toBeGreaterThan(10);
		expect(turn).toBeGreaterThan(640);
		box.onRead = undefined;
		expect([...box.stored.keys()].toSorted()).not.toEqual(live.toSorted());
		// Once more after the second look, which reads a part of it again.
		for (const later of [0, 120_000]) {
			vi.setSystemTime(NOW + later);
			await box.rest();
			expect([...box.stored.keys()].toSorted()).toEqual(live.toSorted());
			for (const change of box.stored.values()) {
				const { internalDate, labelIds } = box.fake.message(change.providerId);
				expect(change).toMatchObject({ internalDate, labelIds });
			}
		}
	});

	it("gets mail that leaves the spam folder or the trash while it runs", async () => {
		const box = new Mailbox();
		for (let id = 0; id < 60; id++) box.add(`m${id}`, NOW - id * 60_000);
		// The listing goes by id from the highest down, so it has been past these two by then.
		box.add("spam", NOW - DAY, ["SPAM"]);
		box.add("trash", NOW - DAY, ["TRASH", "INBOX"]);
		expect((await box.page()).more).toBe(true);
		for (const id of ["spam", "trash"]) box.fake.setLabels(id, ["INBOX", "UNREAD"]);
		await box.rest();
		expect(box.stored.size).toBe(60);
		await box.rest();
		expect(box.stored.size).toBe(62);
		for (const id of ["spam", "trash"])
			expect(box.stored.get(id)?.labelIds.toSorted()).toEqual(["INBOX", "UNREAD"]);
	});

	it("keeps what it read when Gmail says that the quota is used up", async () => {
		// 40 reads a minute are less than one page needs.
		const box = new Mailbox({ units: 40, windowMs: 60_000 });
		for (let id = 0; id < 100; id++) box.add(`m${id}`, NOW - id * 60_000);
		expect(await box.page()).toMatchObject({ more: true, changes: { length: 38 } });
		expect(await code(box.page())).toEqual({ code: "RATE_LIMITED", retryAfterMs: 60_000 });
		expect(box.stored.size).toBe(38);
		vi.setSystemTime(NOW + 60_000);
		expect(await box.page()).toMatchObject({ more: true, changes: { length: 39 } });
		vi.setSystemTime(NOW + 120_000);
		expect(await box.page()).toMatchObject({ more: false, changes: { length: 23 } });
		expect(box.stored.size).toBe(100);
	});

	it("leaves out a message that is gone before it is read", async () => {
		const box = new Mailbox();
		for (const id of ["a", "b", "c"]) box.add(id, NOW - DAY);
		box.onRead = (path) => {
			if (path === "messages") box.fake.deleteMessage("b");
		};
		expect((await box.page()).more).toBe(false);
		box.onRead = undefined;
		expect([...box.stored.keys()]).toEqual(["c", "a"]);
		await box.rest();
		expect([...box.stored.keys()]).toEqual(["c", "a"]);
	});

	it("reads more messages of one second than one list can hold", async () => {
		const box = new Mailbox();
		for (let id = 0; id < 900; id++) box.add(`m${id}`, NOW - 5 * DAY + (id % 1_000));
		await box.rest();
		expect(box.stored.size).toBe(900);
		for (const units of box.units()) expect(units).toBeLessThanOrEqual(1_141);
	});

	it("reads mail that is newer than the clock says", async () => {
		const box = new Mailbox();
		for (let id = 0; id < 900; id++) box.add(`m${id}`, NOW + 40 * DAY + id * 60_000);
		await box.rest();
		expect(box.stored.size).toBe(900);
	});

	it("starts its windows over when a flood of new mail comes and goes", async () => {
		const box = new Mailbox();
		// The ids say nothing about the dates.
		const old = Array.from({ length: 510 }, (_, at) => `m${String((at * 7) % 510)}`);
		for (const [at, id] of old.entries()) box.add(id, NOW - at * 5_000_000);
		expect((await box.page()).changes).toHaveLength(55);
		const flood = Array.from({ length: 510 }, (_, at) => `n${at}`);
		for (const [at, id] of flood.entries()) box.add(id, NOW + at);
		box.onRead = () => {
			// The shortest window of the newest mail was too full; now everything fits into one.
			if (box.searches.at(-1) !== `after:${NOW / 1_000 - 2}`) return;
			box.onRead = undefined;
			for (const id of [...flood, ...old.splice(100, 20)]) box.fake.deleteMessage(id);
		};
		await box.rest();
		expect(box.onRead).toBeUndefined();
		await box.rest();
		expect([...box.stored.keys()].toSorted()).toEqual(old.toSorted());
	});

	it("ends a page early on a slow connection, but never without progress", async () => {
		const box = new Mailbox();
		for (let id = 0; id < 10; id++) box.add(`m${id}`, NOW - id * 60_000);
		let elapsed = 0;
		vi.spyOn(performance, "now").mockImplementation(() => elapsed);
		box.onRead = () => {
			elapsed += 25_000;
		};
		expect(await box.page()).toMatchObject({ more: true, changes: { length: 1 } });
		expect(await box.page()).toMatchObject({ more: true, changes: { length: 2 } });
		await box.rest();
		expect(box.stored.size).toBe(10);
	});
});

describe("a second look after a listing of Gmail", () => {
	/** A mailbox whose newest mail wasn't in Gmail's search when it was listed. */
	async function listed(gmail = NOW): Promise<Mailbox> {
		const box = new Mailbox();
		box.add("earlier", gmail - 3 * DAY);
		box.add("newest", gmail - 600_000);
		box.add("just-in", gmail - 1_000);
		box.unlisted.add("just-in");
		expect((await box.page()).more).toBe(false);
		expect([...box.stored.keys()]).toEqual(["newest", "earlier"]);
		box.pages.length = 0;
		return box;
	}

	it("finds the mail that came just before the listing, and looks only once", async () => {
		const box = await listed();
		vi.setSystemTime(NOW + 119_000);
		expect(await box.page()).toMatchObject({ changes: [], more: false });
		box.unlisted.clear();
		vi.setSystemTime(NOW + 120_000);
		expect(await box.rest()).toBe(2);
		expect([...box.stored.keys()].toSorted()).toEqual(["earlier", "just-in", "newest"]);
		vi.setSystemTime(NOW + DAY);
		await box.rest();
		expect(box.pages).toEqual([
			["history"],
			["messages", "messages/newest", "messages/just-in"],
			["history"],
			["history"],
		]);
	});

	it.each([
		["ahead of", -5],
		["behind", 5],
	])("finds it when this computer's clock is %s Gmail's", async (_name, hours) => {
		const box = await listed(NOW + hours * 3_600_000);
		box.unlisted.clear();
		vi.setSystemTime(NOW + 120_000);
		await box.rest();
		expect(box.stored.has("just-in")).toBe(true);
		expect(box.stored.has("earlier")).toBe(true);
	});

	it("waits anew when the clock is set back meanwhile", async () => {
		const box = await listed();
		vi.setSystemTime(NOW - DAY);
		await box.rest();
		vi.setSystemTime(NOW - DAY + 119_000);
		await box.rest();
		expect(box.pages).toEqual([["history"], ["history"]]);
		box.unlisted.clear();
		vi.setSystemTime(NOW - DAY + 120_000);
		await box.rest();
		expect(box.stored.has("just-in")).toBe(true);
	});

	it("looks in an empty mailbox as well", async () => {
		const box = new Mailbox();
		box.add("first", NOW - 1_000);
		box.unlisted.add("first");
		await box.page();
		expect(box.stored.size).toBe(0);
		box.unlisted.clear();
		vi.setSystemTime(NOW + 120_000);
		await box.rest();
		expect([...box.stored.keys()]).toEqual(["first"]);
	});

	it("takes much mail in pages that cost no more than a page of changes", async () => {
		const box = new Mailbox();
		for (let id = 0; id < 130; id++) box.add(`m${id}`, NOW - id * 1_000);
		for (let id = 0; id < 130; id += 13) box.unlisted.add(`m${id}`);
		await box.rest();
		expect(box.stored.size).toBe(120);
		box.pages.length = 0;
		box.unlisted.clear();
		for (let id = 0; id < 20; id++) box.add(`n${id}`, NOW + 60_000 + id);
		vi.setSystemTime(NOW + 120_000);
		await box.rest();
		expect(box.stored.size).toBe(150);
		for (const units of box.units()) expect(units).toBeLessThanOrEqual(1_002);
		const read = box.pages.flat().filter((path) => path.startsWith("messages/m"));
		expect(read).toHaveLength(130);
	});

	it("comes between the pages of changes without losing one", async () => {
		const box = await listed();
		for (let id = 0; id < 120; id++) box.add(`n${id}`, NOW + id);
		// Fifty changes are one page of Gmail's history, and the plugin gives them out in slices.
		for (let page = 0; page < 9; page++) expect((await box.page()).more).toBe(true);
		expect(box.stored.size).toBeLessThan(120);
		box.unlisted.clear();
		vi.setSystemTime(NOW + 120_000);
		await box.rest();
		expect(box.stored.size).toBe(123);
		const look = box.pages.findIndex(([path]) => path === "messages");
		expect(look).toBeGreaterThan(9);
		expect(look).toBeLessThan(box.pages.length - 1);
		await box.rest();
		expect(box.pages.at(-1)).toEqual(["history"]);
	});

	it("keeps its place in a change that names more messages than a page may read", async () => {
		const box = await listed();
		for (let id = 0; id < 120; id++) box.add(`n${String(id).padStart(3, "0")}`, NOW + 5_000 + id);
		// Gmail puts all of them into one change.
		box.onHistory = (body) => {
			const { history, ...rest } = body as {
				history?: { id: string; messagesAdded?: unknown[] }[];
			};
			const added = history?.flatMap(({ messagesAdded = [] }) => messagesAdded) ?? [];
			return added.length < 120
				? body
				: { ...rest, history: [{ id: history?.at(-1)?.id, messagesAdded: added }] };
		};
		for (let page = 0; page < 9; page++) expect((await box.page()).more).toBe(true);
		const before = box.stored.size;
		expect(before).toBeLessThan(120);
		box.unlisted.clear();
		vi.setSystemTime(NOW + 120_000);
		await box.rest();
		expect(box.stored.size).toBe(123);
		// The changes brought each of them only once.
		const changes = box.pages.filter(([path]) => path === "history").flat();
		const read = changes.filter((path) => /^messages\/n\d/.test(path));
		expect([read.length, new Set(read).size]).toEqual([120, 120]);
	});
});
