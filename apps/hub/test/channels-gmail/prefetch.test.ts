import type { EmailMessageChange } from "@draftyak/protocol/normalized-change";
import { afterEach, describe, expect, it } from "vitest";
import type { GmailBodies } from "../../src/channels/gmail/body.ts";
import { setGmailSyncStop } from "../../src/channels/gmail/cursor.ts";
import { GmailPrefetch } from "../../src/channels/gmail/prefetch.ts";
import { GmailSync } from "../../src/channels/gmail/sync.ts";
import type { GmailBodyCall, GmailChannelReply } from "../../src/channels/gmail/sync-binding.ts";
import { settle } from "../kernel/fake-clock.ts";
import type { NativeApplyFixture } from "../sync/apply-fixture.ts";
import { rawMail } from "./plugin-port.ts";
import {
	body,
	DAY_MS,
	gmailBodies,
	held,
	mail,
	mailbox,
	NOW,
	page,
	refusal,
	reply,
} from "./sync-fixture.ts";

const opened: NativeApplyFixture[] = [];
afterEach(async () => {
	for (const f of opened.splice(0)) await f.cleanup();
});

const DAY = 24 * 60;
const RAW_BYTES = rawMail("m1").byteLength;
const answer = (call: GmailBodyCall): Promise<GmailChannelReply> => {
	const provider = Number(call.message.providerId.slice("DYTEST-m".length));
	return body(mail(provider), rawMail(`m${provider}`))(call);
};

interface Options {
	readonly changes?: readonly EmailMessageChange[];
	readonly historyLimitDays?: number;
	readonly limit?: number;
	readonly maxBytes?: number;
}

async function setup({ changes = [mail(1), mail(2)], historyLimitDays, ...caps }: Options = {}) {
	const box = await mailbox(opened, { bodies: true, historyLimitDays });
	const stop = new AbortController();
	let bodies: GmailBodies;
	let prefetch: GmailPrefetch;
	const build = () => {
		bodies = gmailBodies(box, { keepDays: 1 });
		prefetch = new GmailPrefetch({ services: box.services, bodies, ...caps });
	};
	build();
	let historyId = 100;
	const sync = async (...arrived: readonly EmailMessageChange[]) => {
		box.answers.push(reply(page(`gh1.p.${historyId++}`, arrived)));
		await new GmailSync(box.services).step(box.ref(), stop.signal);
	};
	await sync(...changes);
	const step = (ref = box.ref()) => prefetch.step(ref, stop.signal);
	/** Fetches until there is nothing left to do, and returns how long to wait then. */
	const run = async (): Promise<number> => {
		for (let turn = 0; turn < 20; turn++) {
			const { waitMs, worked } = await step();
			if (!worked) return waitMs;
		}
		throw new Error("Fetching ahead did not end");
	};
	const id = (provider: number) => {
		const [found] = box.rows<{ id: string }>(
			"SELECT id FROM content_messages WHERE provider_id=? AND generation=?",
			[`DYTEST-m${provider}`, box.f.generation],
		);
		if (!found) throw new Error("DYTEST message is missing");
		return found.id;
	};
	return {
		box,
		sync,
		step,
		run,
		id,
		get bodies() {
			return bodies;
		},
		fetched: () => box.bodyCalls.map(({ message }) => message.providerId.slice("DYTEST-".length)),
		journal: () =>
			box.rows("SELECT attempts,next_at AS nextAt FROM gmail_prefetch ORDER BY internal_date DESC"),
		async restart() {
			await box.restart();
			build();
		},
	};
}

describe("what is fetched ahead", () => {
	it("takes the last seven days, newest first, and each message once", async () => {
		const week = [mail(7 * DAY + 1), mail(2), mail(7 * DAY - 1), mail(1)];
		const t = await setup({ changes: week });
		t.box.bodyAnswers.push(answer, answer, answer);
		expect(await t.run()).toBe(15_000);
		expect(t.fetched()).toEqual(["m1", "m2", `m${7 * DAY - 1}`]);
		const first = await t.bodies.open(t.box.ref(), t.id(1));
		expect(first).toMatchObject({ kind: "ready", body: { mail: { subject: "m1" } } });
		await t.restart();
		t.box.clock.advance(60_000);
		expect(await t.run()).toBe(15_000);
		expect(t.fetched()).toHaveLength(3);
		expect(t.box.rows("SELECT id FROM jobs WHERE state IN ('PENDING','RUNNING')")).toEqual([]);
	});

	it("never reaches past the configured history", async () => {
		const t = await setup({
			changes: [mail(1), mail(3 * DAY - 1), mail(3 * DAY + 1)],
			historyLimitDays: 3,
		});
		t.box.bodyAnswers.push(answer, answer);
		await t.run();
		expect(t.fetched()).toEqual(["m1", `m${3 * DAY - 1}`]);
	});

	it("leaves out junk, large mail and bodies that are already here", async () => {
		const t = await setup({
			changes: [
				mail(1),
				mail(2, { labelIds: ["SPAM"] }),
				mail(3, { labelIds: ["TRASH", "UNREAD"] }),
				mail(4, { sizeBytes: 5_242_881 }),
				mail(5, { sizeBytes: 5_242_880 }),
			],
		});
		t.box.bodyAnswers.push(answer, answer);
		const signal = new AbortController().signal;
		await t.bodies.fetch(t.box.ref(), t.id(1), { lane: "body", signal });
		await t.run();
		expect(t.fetched()).toEqual(["m1", "m5"]);
	});

	it("does not fetch a body again that was evicted in the meantime", async () => {
		const t = await setup({ changes: [mail(1)] });
		t.box.bodyAnswers.push(answer);
		await t.run();
		t.box.clock.advance(DAY_MS);
		expect(t.bodies.evict(t.box.ref())).toBe(true);
		expect(t.box.rows("SELECT * FROM gmail_bodies")).toEqual([]);
		await t.sync();
		await t.run();
		expect(t.fetched()).toEqual(["m1"]);
	});

	it("stops at its number of messages until older ones leave the week", async () => {
		const t = await setup({ changes: [mail(1), mail(DAY), mail(2 * DAY)], limit: 2 });
		t.box.bodyAnswers.push(answer, answer, answer);
		await t.run();
		expect(t.fetched()).toEqual(["m1", `m${DAY}`]);
		t.box.clock.advance(6 * DAY_MS + 1);
		await t.sync(mail(0, { internalDate: t.box.clock.wallMs() }));
		await t.run();
		expect(t.fetched()).toEqual(["m1", `m${DAY}`, "m0"]);
		expect(t.journal()).toHaveLength(2);
	});

	it("stops at its number of bytes, counting what was really stored", async () => {
		const sizeBytes = RAW_BYTES;
		const changes = [1, 2, 3, 4].map((provider) => mail(provider, { sizeBytes }));
		const t = await setup({ changes, maxBytes: 3 * RAW_BYTES - 1 });
		t.box.bodyAnswers.push(answer, answer);
		await t.run();
		expect(t.fetched()).toEqual(["m1", "m2"]);
	});
});

describe("when it holds back", () => {
	it("leaves the read budget to more urgent work", async () => {
		const t = await setup();
		t.box.services.budget.reserve(t.box.f.account.id, "sync", 1_450);
		t.box.bodyAnswers.push(answer, answer);
		const { waitMs, worked } = await t.step();
		expect(worked).toBe(false);
		expect(waitMs).toBeGreaterThan(0);
		expect(t.fetched()).toEqual([]);
		expect(t.journal()).toEqual([{ attempts: 0, nextAt: NOW }]);
		t.box.clock.advance(waitMs);
		await t.run();
		expect(t.fetched()).toEqual(["m1", "m2"]);
	});

	it("is broken off by opening another message, which is served first", async () => {
		const t = await setup();
		const call = held();
		t.box.bodyAnswers.push(call.answer, answer, answer);
		const ahead = t.step();
		await settle();
		const result = t.bodies.open(t.box.ref(), t.id(2));
		await settle();
		expect(call.signal()?.aborted).toBe(true);
		call.end(refusal("TRANSIENT"));
		expect(await ahead).toEqual({ worked: false, waitMs: 0 });
		expect(await t.step()).toMatchObject({ worked: false, waitMs: 1_000 });
		await t.bodies.step(t.box.ref(), new AbortController().signal);
		expect((await result).kind).toBe("ready");
		await t.run();
		expect(t.fetched()).toEqual(["m1", "m2", "m1"]);
		expect(t.journal()).toEqual([{ attempts: 1, nextAt: null }]);
	});

	it("goes on when the very message it fetches is opened", async () => {
		const t = await setup({ changes: [mail(1)] });
		const call = held();
		t.box.bodyAnswers.push(call.answer);
		const ahead = t.step();
		await settle();
		const result = t.bodies.open(t.box.ref(), t.id(1));
		expect(call.signal()?.aborted).toBe(false);
		const [asked] = t.box.bodyCalls;
		if (!asked) throw new Error("DYTEST call is missing");
		call.end(await answer(asked));
		expect((await ahead).worked).toBe(true);
		await t.bodies.step(t.box.ref(), new AbortController().signal);
		expect((await result).kind).toBe("ready");
		expect(t.fetched()).toEqual(["m1"]);
	});

	it("rests while syncing is stopped or has fallen behind", async () => {
		const t = await setup();
		const { f, clock } = t.box;
		const key = { accountId: f.account.id, userId: f.account.userId, generation: f.generation };
		f.store.write((sql) => setGmailSyncStop(sql, key, "AUTH_REVOKED"));
		expect(await t.step()).toEqual({ worked: false, waitMs: 15_000 });
		f.store.write((sql) => setGmailSyncStop(sql, key, null));
		clock.advance(120_001);
		expect(await t.step()).toEqual({ worked: false, waitMs: 15_000 });
		expect(t.journal()).toEqual([]);
		await t.sync();
		t.box.bodyAnswers.push(answer, answer);
		await t.run();
		expect(t.fetched()).toEqual(["m1", "m2"]);
	});
});

describe("a fetch that fails", () => {
	it("is tried three times, and holds up the others for as long as Gmail asks", async () => {
		const t = await setup();
		/** Keeps the mailbox in step while time passes, and returns when the next call was made. */
		const untilCall = async (): Promise<number> => {
			const before = t.fetched().length;
			for (let waited = 0; waited <= 600_000; waited += 15_000) {
				await t.run();
				if (t.fetched().length > before) return waited;
				t.box.clock.advance(15_000);
				await t.sync();
			}
			throw new Error("No further message was fetched");
		};
		t.box.bodyAnswers.push(refusal("TRANSIENT"));
		expect(await untilCall()).toBe(0);
		t.box.bodyAnswers.push(refusal("RATE_LIMITED", 300_000));
		expect(await untilCall()).toBe(60_000);
		t.box.bodyAnswers.push(refusal("TRANSIENT"));
		expect(await untilCall()).toBe(300_000);
		t.box.bodyAnswers.push(answer);
		expect(await untilCall()).toBe(240_000);
		expect(t.fetched()).toEqual(["m1", "m1", "m1", "m2"]);
		expect(t.journal()).toEqual([
			{ attempts: 3, nextAt: null },
			{ attempts: 1, nextAt: null },
		]);
	});

	it("counts attempts that ended the process, and then goes on with the next message", async () => {
		const t = await setup();
		for (const minutes of [1, 2, 4]) {
			const call = held();
			t.box.bodyAnswers.push(call.answer);
			const lost = t.step();
			await settle();
			await t.restart();
			call.end(refusal("TRANSIENT"));
			await lost;
			expect(await t.step()).toEqual({ worked: false, waitMs: 15_000 });
			t.box.clock.advance(minutes * 60_000);
			await t.sync();
		}
		t.box.bodyAnswers.push(answer);
		await t.run();
		expect(t.fetched()).toEqual(["m1", "m1", "m1", "m2"]);
	});

	it("does not wait for a retry that the clock was set back from", async () => {
		const t = await setup({ changes: [mail(1)] });
		t.box.bodyAnswers.push(refusal("TRANSIENT"), answer);
		await t.run();
		t.box.clock.setWall(NOW - 2 * DAY_MS);
		await t.run();
		expect(t.fetched()).toEqual(["m1", "m1"]);
	});

	it("is settled at once when Gmail no longer has the message", async () => {
		const t = await setup();
		t.box.bodyAnswers.push(refusal("NOT_FOUND"), answer);
		await t.run();
		expect(t.fetched()).toEqual(["m1", "m2"]);
		expect(t.box.messages().map(({ providerId }) => providerId)).toEqual(["DYTEST-m2"]);
	});
});

describe("an account that changes", () => {
	it.each(["replaced", "removed"])("stores nothing once it is %s", async (how) => {
		const t = await setup();
		const { f } = t.box;
		const call = held();
		t.box.bodyAnswers.push(call.answer);
		const before = t.box.ref();
		const running = t.step();
		await settle();
		const [asked] = t.box.bodyCalls;
		if (!asked) throw new Error("DYTEST call is missing");
		const changed = f.database.write((scope) =>
			f.accounts.replace(
				scope,
				how === "replaced"
					? { ...f.account, alias: "dytest-new" }
					: { ...f.account, status: "disconnecting" },
				f.generation,
			),
		);
		await expect(answer(asked)).rejects.toThrow();
		call.end(refusal("TRANSIENT"));
		expect(await running).toEqual({ worked: false, waitMs: 5_000 });
		expect(await t.step(before)).toEqual({ worked: false, waitMs: 5_000 });
		expect(t.fetched()).toEqual(["m1"]);
		expect(t.box.rows("SELECT * FROM content_parsed_messages")).toEqual([]);
		if (how === "removed") return;
		f.generation = changed.generation;
		t.box.clock.advance(60_000);
		await t.sync(mail(3));
		t.box.bodyAnswers.push(answer, answer, answer);
		await t.run();
		expect(t.fetched()).toEqual(["m1", "m1", "m2", "m3"]);
		// The attempt that was broken off counts for the message, which stays.
		expect(t.journal()).toEqual([
			{ attempts: 2, nextAt: null },
			{ attempts: 1, nextAt: null },
			{ attempts: 1, nextAt: null },
		]);
	});

	it("asks for no message again once it is signed in again", async () => {
		const t = await setup({ changes: [mail(1), mail(2), mail(3)], limit: 2 });
		const { f } = t.box;
		t.box.bodyAnswers.push(answer, answer);
		await t.run();
		const signedIn = f.database.write((scope) =>
			f.accounts.replace(scope, f.account, f.generation),
		);
		f.generation = signedIn.generation;
		await t.sync(mail(1), mail(2), mail(3));
		await t.run();
		expect(t.fetched()).toEqual(["m1", "m2"]);
		expect(t.journal()).toHaveLength(2);
	});
});
