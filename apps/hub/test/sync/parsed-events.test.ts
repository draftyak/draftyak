import { type ParsedMail, parseMail } from "@draftyak/content";
import type { BlobRef, EmailMessageChange } from "@draftyak/protocol/normalized-change";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EventLog } from "../../src/events/log.ts";
import type { NativeParsedSource } from "../../src/sync/parsed.ts";
import type { NativeParsedFixture } from "./parsed-fixture.ts";

// apply.ts keeps this method when it loads, so the hook goes in first.
const append = EventLog.prototype.append;
let refusedKind: string | undefined;
EventLog.prototype.append = function (scope, event) {
	if (event.kind === refusedKind) throw new Error("DYTEST event refused");
	return append.call(this, scope, event);
};
const [{ emailMessage, fixture }, { NativeParsedError }] = await Promise.all([
	import("./parsed-fixture.ts"),
	import("../../src/sync/parsed.ts"),
]);

interface Received {
	readonly change: EmailMessageChange;
	readonly messageId: string;
	readonly conversationId: string;
	readonly bytes: Uint8Array;
	readonly raw: BlobRef;
	readonly mail: ParsedMail;
}
let f: NativeParsedFixture;
let count = 0;

async function receive(body = "DYTEST body", type = "plain"): Promise<Received> {
	const name = `DYTEST-announced-${++count}`;
	const change = { ...emailMessage(name), threadId: `${name}-thread` };
	f.apply([change]);
	const row = f.store.read((sql) =>
		sql.get<{ messageId: string; conversationId: string }>(
			"SELECT id AS messageId,conversation_id AS conversationId FROM main.content_messages WHERE provider_id=?",
			[name],
		),
	);
	if (!row) throw new Error("DYTEST received message missing");
	const bytes = new TextEncoder().encode(
		`From: DYTEST Sender <sender@example.invalid>\r\nTo: ${f.account.address}\r\nSubject: DYTEST subject\r\nContent-Type: text/${type}; charset=UTF-8\r\n\r\n${body}`,
	);
	const mail = await parseMail(bytes, { provider: "generic", ownerAddresses: [f.account.address] });
	return { ...row, change, bytes, raw: await f.project(bytes), mail };
}
function begin({ messageId, raw }: Pick<Received, "messageId" | "raw">): NativeParsedSource {
	const source = f.capture(messageId, raw);
	for (let pass = 0; pass < 2; pass++) f.scan(source).fill(0);
	return source;
}
function parse(received: Pick<Received, "messageId" | "raw">, mail: ParsedMail): void {
	const source = begin(received);
	f.database.write((scope) => f.model.commit(scope, source, mail));
}
const isStored = ({ messageId }: Received): boolean =>
	f.store.read(
		(sql) =>
			sql.get("SELECT 1 FROM main.content_parsed_messages WHERE message_id=?", [messageId]) !==
			undefined,
	);

/** What `work` tells the pages. The job of a parse has its own events either way. */
function eventsOf(work: () => unknown): unknown[] {
	const last = f.store.read((sql) =>
		sql.get<{ seq: number }>("SELECT last_seq AS seq FROM main.event_meta"),
	);
	if (!last) throw new Error("DYTEST event head missing");
	work();
	return f.store.read((sql) =>
		sql.all(
			"SELECT user_id,account_id,data_class,kind,ids FROM main.events WHERE seq>? AND kind<>'jobs.changed' ORDER BY seq",
			[last.seq],
		),
	);
}
const both = ({ messageId, conversationId }: Received) =>
	[
		["messages.changed", messageId],
		["threads.changed", conversationId],
	].map(([kind, id]) => ({
		user_id: f.account.userId,
		account_id: f.account.id,
		data_class: "gmail.metadata",
		kind,
		ids: JSON.stringify([id]),
	}));

describe("a stored text", () => {
	beforeAll(async () => {
		f = await fixture();
	}, 60_000);
	afterAll(async () => {
		await f?.cleanup();
	});

	it("is announced once, with its message and its conversation", async () => {
		const received = await receive();
		expect(isStored(received)).toBe(false);
		expect(eventsOf(() => parse(received, received.mail))).toEqual(both(received));
		expect(isStored(received)).toBe(true);
	});

	it("is announced when the parser had to withhold it", async () => {
		const received = await receive("x".repeat(1_048_577), "html");
		expect(received.mail).toMatchObject({ bodyRefusal: "INPUT_LIMIT", body: { text: "" } });
		expect(eventsOf(() => parse(received, received.mail))).toEqual(both(received));
	});

	it.each<[string, (received: Received) => Promise<Received>]>([
		["no other change", async (received) => received],
		[
			"a change of its labels",
			async (received) => {
				f.apply([{ ...received.change, labelIds: ["INBOX", "STARRED"] }]);
				return received;
			},
		],
		[
			"other mail",
			async (received) => {
				await receive();
				return received;
			},
		],
		[
			"another fetch of its bytes",
			async (received) => ({ ...received, raw: await f.project(received.bytes) }),
		],
	])("isn't announced again when the same result follows %s", async (_name, change) => {
		const received = await receive();
		parse(received, received.mail);
		const next = await change(received);
		expect(eventsOf(() => parse(next, received.mail))).toEqual([]);
	});

	it("is announced again when a later parse has another result", async () => {
		const received = await receive();
		parse(received, received.mail);
		const other = { ...received.mail, body: { ...received.mail.body, text: "DYTEST other body" } };
		expect(eventsOf(() => parse(received, other))).toEqual(both(received));
		expect(eventsOf(() => parse(received, other))).toEqual([]);
	});

	it("isn't announced again when only the addresses of its links are new", async () => {
		const received = await receive("DYTEST https://a.example.invalid/");
		const { linkAddresses, ...shown } = received.mail;
		expect(linkAddresses).toHaveLength(1);
		parse(received, shown);
		expect(eventsOf(() => parse(received, received.mail))).toEqual([]);
		expect(eventsOf(() => parse(received, received.mail))).toEqual([]);
	});

	it("leaves ids and fixed words in the events, never anything of a mail", async () => {
		const received = await receive();
		parse(received, received.mail);
		const rows = f.store.read((sql) =>
			sql.all<Record<string, string | number>>("SELECT * FROM main.events"),
		);
		expect(rows.length).toBeGreaterThan(0);
		for (const { ids } of rows)
			for (const id of JSON.parse(String(ids))) expect(id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
		expect(JSON.stringify(rows)).not.toMatch(/dytest|example|@/i);
	});
});

describe("a text that isn't stored", () => {
	// A parse that is rolled back keeps its job, so each test needs its own store.
	beforeEach(async () => {
		f = await fixture();
	}, 60_000);
	afterEach(async () => {
		refusedKind = undefined;
		await f?.cleanup();
	});

	it("isn't announced when it is refused or given up", async () => {
		const received = await receive();
		const other = await receive("DYTEST another body");
		const nul = { ...received.mail, body: { ...received.mail.body, text: "DYTEST\0" } };
		for (const mail of [nul, other.mail]) {
			const source = begin(received);
			const refused = () => f.database.write((scope) => f.model.commit(scope, source, mail));
			expect(eventsOf(() => expect(refused).toThrow(NativeParsedError))).toEqual([]);
			const givenUp = () => f.database.write((scope) => f.model.abandon(scope, source));
			expect(eventsOf(givenUp)).toEqual([]);
		}
		expect(isStored(received)).toBe(false);
	});

	it("isn't announced when its transaction is rolled back", async () => {
		const received = await receive();
		const source = begin(received);
		const rolledBack = () =>
			f.database.write((scope) => {
				f.model.commit(scope, source, received.mail);
				throw new Error("DYTEST rollback");
			});
		expect(eventsOf(() => expect(rolledBack).toThrow("DYTEST rollback"))).toEqual([]);
		expect(isStored(received)).toBe(false);
	});

	it.each(["messages.changed", "threads.changed"])(
		"stays out when its %s can't be written, even if the caller goes on",
		async (kind) => {
			const received = await receive();
			const source = begin(received);
			refusedKind = kind;
			const commit = () =>
				f.database.write((scope) => {
					const refused = () => f.model.commit(scope, source, received.mail);
					expect(refused).toThrow(NativeParsedError);
				});
			expect(eventsOf(() => expect(commit).toThrow("scope"))).toEqual([]);
			expect(isStored(received)).toBe(false);
		},
	);
});
