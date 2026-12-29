import type { EmailMessageChange } from "@draftyak/protocol/normalized-change";
import { afterEach, describe, expect, it } from "vitest";
import { GmailBodyReread } from "../../src/channels/gmail/reread.ts";
import { GmailSync } from "../../src/channels/gmail/sync.ts";
import type { NativeApplyFixture } from "../sync/apply-fixture.ts";
import { rawMail } from "./plugin-port.ts";
import { body, gmailBodies, mail, mailbox, NOW, page, reply } from "./sync-fixture.ts";

const opened: NativeApplyFixture[] = [];
afterEach(async () => {
	for (const f of opened.splice(0)) await f.cleanup();
});

const WORKED = { worked: true, waitMs: 0 };
const idle = (waitMs: number) => ({ worked: false, waitMs });
/** The labels alone don't take a message's text away, but another date does. */
const starred = (provider: number) =>
	mail(provider, {
		labelIds: ["INBOX", "STARRED"],
		internalDate: NOW - provider * 60_000 + 1,
	});
const text = (provider: number) => rawMail(`m${provider}`, `DYTEST text ${provider}`);

/** A mailbox whose messages were all opened once; message 1 is the newest. */
async function setup(count = 2, raw: (provider: number) => Uint8Array = text, batch?: number) {
	const box = await mailbox(opened, { bodies: true });
	const stop = new AbortController();
	const build = () => {
		const bodies = gmailBodies(box);
		return { bodies, reread: new GmailBodyReread(box.services, bodies, batch) };
	};
	let { bodies, reread } = build();
	let historyId = 100;
	const sync = async (...changes: readonly EmailMessageChange[]) => {
		box.answers.push(reply(page(`gh1.p.${historyId++}`, changes)));
		await new GmailSync(box.services).step(box.ref(), stop.signal);
	};
	const id = (provider: number) => {
		const found = box.messages().find(({ providerId }) => providerId === `DYTEST-m${provider}`);
		if (!found) throw new Error("DYTEST message is missing");
		return found.id;
	};
	const all = Array.from({ length: count }, (_, n) => n + 1);
	await sync(...all.map((provider) => mail(provider)));
	const { signal } = stop;
	for (const provider of all) {
		box.bodyAnswers.push(body(mail(provider), raw(provider)));
		await bodies.fetch(box.ref(), id(provider), { lane: "body", signal });
	}
	const step = () => reread.step(box.ref(), signal);
	return {
		box,
		stop,
		sync,
		id,
		step,
		get bodies() {
			return bodies;
		},
		/** Reads until there is nothing left to do, and returns how long to wait then. */
		async run(): Promise<number> {
			for (let turn = 0; turn < 20; turn++) {
				const { waitMs, worked } = await step();
				if (!worked && waitMs > 0) return waitMs;
			}
			throw new Error("Reading again did not end");
		},
		/** Opens a message and lets the worker serve it. */
		async open(provider: number) {
			const result = bodies.open(box.ref(), id(provider));
			await bodies.step(box.ref(), signal);
			return result;
		},
		/** The messages that have a text, in the order in which it was read. */
		read: () =>
			box
				.rows<{ id: string }>("SELECT provider_id AS id FROM content_parsed_messages ORDER BY seq")
				.map((row) => row.id.slice("DYTEST-".length)),
		tries: (provider: number) =>
			box.rows("SELECT id FROM jobs WHERE ref_id=?", [id(provider)]).length,
		unfinished: () =>
			box
				.rows<{ n: number }>(
					"SELECT b.unfinished AS n FROM gmail_bodies b JOIN content_messages m ON m.id=b.message_id ORDER BY m.internal_date DESC",
				)
				.map(({ n }) => n),
		async restart() {
			await box.restart();
			({ bodies, reread } = build());
		},
	};
}

describe("a message that has lost its text", () => {
	it("gets it back at once, the newest first, without a question to Gmail", async () => {
		const t = await setup(3);
		expect(await t.run()).toBe(15_000);
		t.box.clock.advance(7_200_000);
		await t.sync(starred(3), starred(1));
		expect(t.read()).toEqual(["m2"]);
		expect(await t.step()).toEqual(WORKED);
		expect(t.read()).toEqual(["m2", "m1"]);
		expect(await t.run()).toBe(15_000);
		expect(t.read()).toEqual(["m2", "m1", "m3"]);
		const found = t.box.rows(
			"SELECT rowid FROM content_parsed_fts WHERE content_parsed_fts MATCH '\"text 1\"'",
		);
		expect(found).toHaveLength(1);
		expect(t.box.bodyCalls).toHaveLength(3);
		// Nobody opened these messages, so they aren't kept any longer for it.
		const opened = t.box.rows("SELECT DISTINCT accessed_at AS at FROM gmail_bodies");
		expect(opened).toEqual([{ at: NOW }]);
		expect(t.box.rows("SELECT id FROM jobs WHERE state IN ('PENDING','RUNNING')")).toEqual([]);
	});

	it("is noticed within a minute when the mailbox stays as it is", async () => {
		const t = await setup();
		await t.run();
		t.box.f.store.write((sql) => sql.run("DELETE FROM content_parsed_messages"));
		expect(await t.step()).toEqual(idle(15_000));
		t.box.clock.advance(60_000);
		await t.run();
		expect(t.read()).toEqual(["m1", "m2"]);
	});

	it("is left alone when its bytes are not here, or on their way out", async () => {
		const t = await setup();
		await t.sync(mail(3), starred(1), starred(2));
		const leaving = t.id(1);
		t.box.f.store.write((sql) =>
			sql.run("UPDATE gmail_bodies SET eviction_id=? WHERE message_id=?", [leaving, leaving]),
		);
		await t.run();
		expect(t.read()).toEqual(["m2"]);
		expect(t.box.bodyCalls).toHaveLength(2);
	});

	it("gives way when somebody opens another message, and goes on afterwards", async () => {
		const t = await setup();
		await t.sync(starred(1), starred(2));
		const reading = t.step();
		const other = t.bodies.open(t.box.ref(), t.id(2));
		expect(await reading).toEqual(idle(0));
		await t.bodies.step(t.box.ref(), t.stop.signal);
		expect((await other).kind).toBe("ready");
		await t.run();
		expect(t.read()).toEqual(["m2", "m1"]);
	});

	it("is read only once when somebody opens it meanwhile", async () => {
		const t = await setup(1);
		await t.sync(starred(1));
		const before = t.tries(1);
		const reading = t.step();
		const result = t.bodies.open(t.box.ref(), t.id(1));
		expect(await reading).toEqual(idle(0));
		await t.bodies.step(t.box.ref(), t.stop.signal);
		expect((await result).kind).toBe("ready");
		expect(t.tries(1) - before).toBe(1);
	});

	it("leaves the other work a turn after every batch", async () => {
		const t = await setup(3, text, 2);
		await t.sync(starred(1), starred(2), starred(3));
		expect(await t.step()).toEqual(WORKED);
		expect(await t.step()).toEqual(idle(0));
		expect(t.read()).toEqual(["m1", "m2"]);
		expect(await t.step()).toEqual(idle(0));
		expect(t.read()).toEqual(["m1", "m2", "m3"]);
		expect(await t.step()).toEqual(idle(15_000));
	});

	it("waits for the account, and is not read for one that is gone", async () => {
		const t = await setup();
		await t.sync(starred(1));
		const { f } = t.box;
		const lease = f.lease();
		expect(await t.step()).toEqual(idle(1_000));
		f.database.write((scope) => f.jobs.cancel(scope, lease.job.id));
		f.database.write((scope) =>
			f.accounts.replace(scope, { ...f.account, status: "disconnecting" }, f.generation),
		);
		expect(await t.step()).toEqual(idle(5_000));
		expect(t.read()).toEqual(["m2"]);
	});
});

describe("a message that cannot be read", () => {
	it("holds up no other, and is tried again later and later", async () => {
		const t = await setup(2, (provider) => (provider === 1 ? new Uint8Array() : text(provider)));
		await t.sync(starred(2));
		/** Lets time pass until it is tried again, and returns how much. */
		const untilTry = async (): Promise<number> => {
			const before = t.tries(1);
			for (let waited = 0; waited < 600_000; ) {
				const waitMs = await t.run();
				if (t.tries(1) > before) return waited;
				t.box.clock.advance(waitMs);
				waited += waitMs;
			}
			throw new Error("It was not tried again");
		};
		const waits: number[] = [];
		for (let turn = 0; turn < 5; turn++) waits.push(await untilTry());
		expect(waits).toEqual([0, 1_000, 4_000, 16_000, 64_000]);
		expect(t.read()).toEqual(["m2"]);
		// A change of another message doesn't bring it forward, but one of its own does.
		const before = t.tries(1);
		await t.sync(mail(2));
		await t.run();
		expect(t.read()).toEqual(["m2"]);
		expect(t.tries(1)).toBe(before);
		await t.sync(starred(1));
		expect(await untilTry()).toBe(0);
		expect(await untilTry()).toBe(1_000);
	});

	it("is left alone once it has ended the process three times, until somebody opens it", async () => {
		const t = await setup();
		await t.sync(starred(1), starred(2));
		for (let ends = 1; ends <= 3; ends++) {
			const lost = t.step();
			await t.restart();
			await lost;
			expect(t.unfinished()).toEqual([ends, 0]);
			// The job of the process that ended is given up by then.
			t.box.clock.advance(30_000);
		}
		await t.run();
		expect(t.read()).toEqual(["m2"]);
		const { signal } = t.stop;
		const ahead = await t.bodies.fetch(t.box.ref(), t.id(1), { lane: "background", signal });
		expect(ahead).toEqual({ kind: "unavailable", reason: "unreadable" });
		expect((await t.open(1)).kind).toBe("ready");
		expect(t.unfinished()).toEqual([0, 0]);
		await t.sync(mail(1));
		await t.run();
		expect(t.read()).toEqual(["m2", "m1"]);
		expect(t.box.bodyCalls).toHaveLength(2);
	});

	it("does not count a reading that was stopped", async () => {
		const t = await setup(1);
		await t.sync(starred(1));
		const reading = t.step();
		expect(t.unfinished()).toEqual([1]);
		t.stop.abort();
		expect(await reading).toEqual(idle(0));
		expect(t.unfinished()).toEqual([0]);
		expect(t.read()).toEqual([]);
	});
});
