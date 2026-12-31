import type { Account } from "@draftyak/protocol/entities/account";
import { afterEach, describe, expect, it } from "vitest";
import { type GmailBodies, GmailBodyEviction } from "../../src/channels/gmail/body.ts";
import { GmailBodyReread } from "../../src/channels/gmail/reread.ts";
import { GmailSync } from "../../src/channels/gmail/sync.ts";
import type { MetadataAccountRef } from "../../src/sync/apply.ts";
import type { NativeParsedStore } from "../../src/sync/parsed.ts";
import { settle } from "../kernel/fake-clock.ts";
import type { NativeApplyFixture } from "../sync/apply-fixture.ts";
import { rawMail } from "./plugin-port.ts";
import {
	body,
	bodyStores,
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

const SINCE = NOW - 30 * DAY_MS;
const answer = (provider: number) =>
	body(mail(provider), rawMail(`m${provider}`, `DYTEST text ${provider}`));
const name = (providerId: string) => providerId.slice("DYTEST-".length);

async function setup() {
	const box = await mailbox(opened, { bodies: true });
	const { signal } = new AbortController();
	let bodies: GmailBodies;
	let parsed: NativeParsedStore;
	let eviction: GmailBodyEviction;
	let reread: GmailBodyReread;
	const build = () => {
		bodies = gmailBodies(box);
		({ parsed } = bodyStores(box));
		eviction = new GmailBodyEviction(box.services, bodies);
		reread = new GmailBodyReread(box.services, bodies);
	};
	build();
	const sync = (ref = box.ref()) => new GmailSync(box.services).step(ref, signal);
	const id = (provider: number) => {
		const found = box.messages().find(({ providerId }) => providerId === `DYTEST-m${provider}`);
		if (!found) throw new Error("DYTEST message is missing");
		return found.id;
	};
	return {
		box,
		signal,
		sync,
		id,
		get bodies() {
			return bodies;
		},
		/** Stores a page the way a sync does, and returns what was asked for it. */
		async take(...changes: Parameters<typeof page>) {
			box.answers.push(reply(page(...changes)));
			expect((await sync()).kind).toBe("page");
			return box.calls.at(-1)?.request;
		},
		/** Opens a message and lets the worker serve it. */
		async open(provider: number, ref = box.ref()) {
			const result = bodies.open(ref, id(provider));
			await bodies.step(ref, signal);
			return result;
		},
		/** What a finished sign-in writes for a mailbox that the hub has. Returns the ref before it. */
		signIn(changes: Partial<Extract<Account, { channel: "email" }>> = {}): MetadataAccountRef {
			const { f } = box;
			const before = box.ref();
			f.account = { ...f.account, ...changes };
			const { generation } = f.database.write((scope) =>
				f.accounts.replace(scope, f.account, f.generation),
			);
			expect(generation).toBe(before.generation + 1);
			f.generation = generation;
			return before;
		},
		mails: () => box.messages().map(({ providerId }) => name(providerId)),
		/** The messages whose text has the word, as the search behind drafting finds them. */
		found: (word: string) =>
			box.f.database
				.write((scope) => parsed.search(scope, box.ref(), word, null, 100))
				.records.map(({ providerId }) => name(providerId))
				.toSorted(),
		/** What is stored of all texts, whoever they belong to. */
		stored: () =>
			["content_messages", "content_parsed_messages", "gmail_bodies", "rawcontent_objects"].map(
				(table) => box.rows<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)[0]?.n,
			),
		/** The hourly housekeeping, until it has nothing left to do. */
		async sweep() {
			box.clock.advance(3_600_000);
			let steps = 0;
			while ((await eviction.step(box.ref())).worked) steps++;
			return steps;
		},
		/** Reads stored messages again until there is none left, and tells how many it read. */
		async readAgain() {
			box.clock.advance(60_000);
			let read = 0;
			while ((await reread.step(box.ref(), signal)).waitMs === 0) read++;
			return read;
		},
		async restart() {
			await box.restart();
			build();
		},
	};
}

describe("a mailbox that is signed in again", () => {
	it("keeps its mail with the texts and is brought up to date from where it stood", async () => {
		const t = await setup();
		await t.take("gh1.p.100", [mail(1), mail(2), mail(3)]);
		t.box.bodyAnswers.push(answer(1), answer(2), answer(3));
		const text = await t.open(1);
		expect(text.kind).toBe("ready");
		await t.open(2);
		const before = t.box.messages();
		const stored = t.stored();

		t.signIn();
		expect(t.box.messages()).toEqual(before);
		expect(t.found("text")).toEqual(["m1", "m2"]);
		expect(await t.bodies.open(t.box.ref(), t.id(1))).toEqual(text);
		expect(await t.sweep()).toBe(0);
		expect(t.stored()).toEqual(stored);
		expect(t.box.bodyCalls).toHaveLength(2);

		await t.restart();
		const labels = { providerId: "DYTEST-m1", threadId: "DYTEST-t1", labelIds: ["STARRED"] };
		const asked = await t.take("gh1.p.110", [
			mail(4),
			{ kind: "email.deleted", providerId: "DYTEST-m2" },
			{ kind: "email.labels", ...labels },
		]);
		expect(asked).toEqual({ mode: "delta", cursor: "gh1.p.100" });
		expect(t.mails()).toEqual(["m1", "m3", "m4"]);
		expect(t.box.messages()[0]).toMatchObject({ id: before[0]?.id, labelIds: ["STARRED"] });
		expect(t.found("text")).toEqual(["m1"]);
		// A message without a text gets it from Gmail, and only this one.
		expect((await t.open(3)).kind).toBe("ready");
		expect(t.box.bodyCalls).toHaveLength(3);
		expect(t.box.rows("SELECT DISTINCT generation AS g FROM content_messages")).toHaveLength(1);
	});

	it("keeps it through any number of sign-ins, also before the first page of the last one", async () => {
		const t = await setup();
		await t.take("gh1.p.100", [mail(1)]);
		t.box.bodyAnswers.push(answer(1));
		await t.open(1);
		const before = t.box.messages();
		for (let times = 0; times < 3; times++) t.signIn();
		expect(await t.take("gh1.p.110", [mail(2)])).toEqual({ mode: "delta", cursor: "gh1.p.100" });
		t.signIn();
		t.signIn();
		expect(await t.sweep()).toBe(0);
		expect(await t.take("gh1.p.120")).toEqual({ mode: "delta", cursor: "gh1.p.110" });
		expect(t.box.messages()).toMatchObject([...before, { providerId: "DYTEST-m2" }]);
		expect(t.found("text")).toEqual(["m1"]);
	});

	it("starts a listing over that had not ended, and has no message twice", async () => {
		const t = await setup();
		await t.take("gi1.c.one", [mail(1), mail(2)], true);
		const before = t.box.messages();
		t.signIn();
		expect(t.box.messages()).toEqual(before);
		const asked = [
			await t.take("gi1.c.one", [mail(1), mail(2)], true),
			await t.take("gh1.p.100", [mail(3)]),
			await t.take("gh1.p.110", [mail(4)]),
		];
		expect(asked).toEqual([
			{ mode: "initial", since: SINCE },
			{ mode: "initial", since: SINCE, cursor: "gi1.c.one" },
			{ mode: "delta", cursor: "gh1.p.100" },
		]);
		expect(t.mails()).toEqual(["m1", "m2", "m3", "m4"]);
		expect(t.box.messages().slice(0, 2)).toEqual(before);
	});

	it("is listed anew over the kept mail when Gmail no longer knows the old position", async () => {
		const t = await setup();
		await t.take("gh1.p.100", [mail(1), mail(2)]);
		const before = t.box.messages();
		t.signIn();
		t.box.answers.push(refusal("CURSOR_EXPIRED"));
		expect(await t.sync()).toEqual({ kind: "rescan" });
		expect(await t.take("gh1.p.900", [mail(1), mail(5)])).toEqual({ mode: "resync", since: SINCE });
		expect(t.mails()).toEqual(["m1", "m2", "m5"]);
		expect(t.box.messages().slice(0, 2)).toEqual(before);
		// Gmail is asked about the message that the listing left out before it goes.
		expect(t.box.rows("SELECT message_id AS id FROM gmail_rescan_checks")).toEqual([
			{ id: t.id(2) },
		]);
	});
});

describe("the connection before a new sign-in", () => {
	it("brings no page any more, and the new one asks for the same changes", async () => {
		const t = await setup();
		await t.take("gh1.p.100", [mail(1)]);
		const late = held();
		t.box.answers.push(late.answer);
		const running = t.sync();
		await settle();
		const before = t.signIn();
		late.end(
			reply(page("gh1.p.110", [mail(2), { kind: "email.deleted", providerId: "DYTEST-m1" }])),
		);
		expect((await running).kind).not.toBe("page");
		expect(t.mails()).toEqual(["m1"]);
		expect(await t.sync(before)).toEqual({ kind: "stale" });
		expect(await t.take("gh1.p.110", [mail(2)])).toEqual({ mode: "delta", cursor: "gh1.p.100" });
		expect(t.mails()).toEqual(["m1", "m2"]);
	});

	it("saves no bytes any more, and the new one fetches the message itself", async () => {
		const t = await setup();
		await t.take("gh1.p.100", [mail(1)]);
		const signedIn = Promise.withResolvers<void>();
		let written: unknown;
		t.box.bodyAnswers.push(async (call) => {
			const writer = call.openRaw();
			await signedIn.promise;
			written = await writer.write(rawMail("m1", "DYTEST late"), call.signal).then(
				() => "written",
				() => "refused",
			);
			return refusal("TRANSIENT");
		});
		const before = t.box.ref();
		const running = t.bodies.fetch(before, t.id(1), { lane: "body", signal: t.signal });
		await settle();
		t.signIn();
		signedIn.resolve();
		expect(await running).toMatchObject({ kind: "unavailable" });
		expect(written).toBe("refused");
		expect(await t.open(1, before)).toEqual({ kind: "unavailable", reason: "stale" });
		t.box.bodyAnswers.push(answer(1));
		expect((await t.open(1)).kind).toBe("ready");
		expect(t.found("text")).toEqual(["m1"]);
		expect(t.box.bodyCalls).toHaveLength(2);
	});

	it("leaves the bytes that it had saved, which are read without another question", async () => {
		const t = await setup();
		await t.take("gh1.p.100", [mail(1)]);
		t.box.bodyAnswers.push(async (call) => {
			const done = await answer(1)(call);
			t.signIn();
			return done;
		});
		const { signal } = t;
		const late = await t.bodies.fetch(t.box.ref(), t.id(1), { lane: "body", signal });
		expect(late).toEqual({ kind: "unavailable", reason: "stale" });
		expect(t.found("text")).toEqual([]);
		expect((await t.open(1)).kind).toBe("ready");
		expect(t.found("text")).toEqual(["m1"]);
		expect(t.box.bodyCalls).toHaveLength(1);
	});

	it("reads nothing any more", async () => {
		const t = await setup();
		await t.take("gh1.p.100", [mail(1)]);
		t.box.bodyAnswers.push(answer(1));
		await t.open(1);
		const messageId = t.id(1);
		const before = t.signIn();
		const { database, model } = t.box.f;
		const { parsed } = bodyStores(t.box);
		for (const read of [
			(scope: Parameters<typeof model.checkpoint>[0]) => model.checkpoint(scope, before),
			(scope: Parameters<typeof model.checkpoint>[0]) => model.messages(scope, before),
			(scope: Parameters<typeof model.checkpoint>[0]) => parsed.read(scope, before, messageId),
			(scope: Parameters<typeof model.checkpoint>[0]) =>
				parsed.search(scope, before, "text", null, 10),
		])
			expect(() => database.write(read)).toThrow();
	});
});

describe("a sign-in that also changes the account", () => {
	it("keeps the mail when the mailbox gets less access and then more again", async () => {
		const t = await setup();
		await t.take("gh1.p.100", [mail(1), mail(2)]);
		t.box.bodyAnswers.push(answer(1), answer(2));
		await t.open(1);
		await t.open(2);
		const before = t.box.messages();
		const stored = t.stored();
		for (const mode of ["read_only", "full"] as const) {
			t.signIn({ mode, disclosureVersion: 2 });
			expect(t.box.messages()).toEqual(before);
			// A text counts for a reply once it was read for the account as it is now.
			expect(t.found("text")).toEqual([]);
			expect((await t.open(2)).kind).toBe("ready");
			expect(await t.readAgain()).toBe(1);
			expect(t.found("text")).toEqual(["m1", "m2"]);
			expect(await t.readAgain()).toBe(0);
			expect(await t.sweep()).toBe(0);
			expect(t.stored()).toEqual(stored);
		}
		expect(t.box.bodyCalls).toHaveLength(2);
		expect(await t.take("gh1.p.110", [mail(3)])).toEqual({ mode: "delta", cursor: "gh1.p.100" });
		expect(t.mails()).toEqual(["m1", "m2", "m3"]);
	});
});

describe("another mailbox of the owner", () => {
	it("isn't touched, and has its own copy of a message with the same id", async () => {
		const t = await setup();
		const { f } = t.box;
		await t.take("gh1.p.100", [mail(1)]);
		const other = f.email({ alias: "dytest-other", address: "dytest-other@example.invalid" });
		f.database.write((scope) => f.accounts.create(scope, other));
		const { id: accountId, pluginInstanceId } = other;
		const ref = t.box.ref({ accountId, pluginInstanceId, generation: 1 });
		t.box.answers.push(reply(page("gh1.p.700", [mail(1), mail(9)])));
		expect((await t.sync(ref)).kind).toBe("page");
		const theirs = () => f.database.write((scope) => f.model.messages(scope, ref));
		const before = theirs();
		expect(before).toHaveLength(2);
		t.signIn();
		await t.take("gh1.p.110", [{ kind: "email.deleted", providerId: "DYTEST-m1" }]);
		expect(await t.sweep()).toBe(0);
		expect(t.mails()).toEqual([]);
		expect(theirs()).toEqual(before);
		expect(f.database.write((scope) => f.model.checkpoint(scope, ref)).cursor).toBe("gh1.p.700");
	});
});
