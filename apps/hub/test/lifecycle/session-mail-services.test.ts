import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkScope } from "../../src/jobs/database.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import type { JsonMemberWriter } from "../../src/plugins/broker/blob/index.ts";
import type { SqliteDatabase } from "../../src/store/open.ts";
import type { MetadataAccountRef } from "../../src/sync/account-ref.ts";
import type { NativeMailServices } from "../../src/sync/native-mail-services.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [
	{ systemClock },
	{ newId },
	{ MasterKey },
	{ nativeMailServices },
	{ createHubLifecycle },
	{ readNativeAttachmentBytes },
	{ createJsonMemberDecoder, writeJsonMember },
	{ createNativeMailServicesHandle },
	{ NativeRawStore, RAW_CONTENT_CHUNK_BYTES, RawContentError },
	{ emailContent, mailbox },
	{ captureConnections },
	{ leftover, MAIL_KEY, mailHub, rawRows },
	{ expectLocked, refusal, refusalNow, sessionFixture },
] = await Promise.all([
	import("../../src/kernel/clock.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/kernel/master-key.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../../src/lifecycle/state.ts"),
	import("../../src/outbox/attachment-bytes.ts"),
	import("../../src/plugins/broker/blob/index.ts"),
	import("../../src/sync/native-mail-services.ts"),
	import("../../src/sync/raw-store.ts"),
	import("../drafts/mailbox-fixture.ts"),
	import("../extensions/helpers.ts"),
	import("./mail-services-fixture.ts"),
	import("./session-helpers.ts"),
]);

const live = (): AbortSignal => new AbortController().signal;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOTHING = [0, 0, 0];

async function refusedRaw(pending: Promise<unknown>): Promise<void> {
	const failure: unknown = await pending.then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(failure).toBeInstanceOf(RawContentError);
	expect(failure).toEqual(new RawContentError());
}
/** The store refuses every other work until its transaction has ended. */
function inTransaction(session: HubSession): boolean {
	try {
		session.store.read(() => undefined);
		return false;
	} catch {
		return true;
	}
}
/** Starts the work inside a transaction, where the store refuses every other write. */
function whileBusy<T>(session: HubSession, work: () => Promise<T>): Promise<T> {
	let pending: Promise<T> | undefined;
	session.store.read(() => {
		pending = work();
	});
	return pending ?? Promise.reject(new Error("Work did not start"));
}
/** Opens the hub again and returns the connection to its own database. */
async function reopenConnection(hub: Awaited<ReturnType<typeof mailHub>>): Promise<SqliteDatabase> {
	await hub.session.close();
	const captured = captureConnections();
	try {
		hub.session = await hub.open();
	} finally {
		captured.restore();
	}
	const [own, ...others] = captured.connections.filter(
		(connection) => connection.open && path.basename(connection.name) === "draftyak.db",
	);
	expect(others).toEqual([]);
	return own ?? expect.unreachable("the hub has no database connection");
}
/** Every write fails at its end and leaves nothing behind, as SQLite does on such a disk. */
function failWrites(connection: SqliteDatabase, code: string): { mockRestore(): void } {
	const transaction = connection.transaction;
	return vi.spyOn(connection, "transaction").mockImplementation(((work: () => unknown) =>
		transaction.call(connection, () => {
			work();
			throw new Database.SqliteError("DYTEST write failed", code);
		})) as typeof transaction);
}

describe("the mail services of a session", () => {
	it("are built once and stay off the session itself", async () => {
		const storage = sessionFixture();
		try {
			const session = await storage.open();
			const names = Reflect.ownKeys(session);
			const mail = nativeMailServices(session);
			expect(nativeMailServices(session)).toBe(mail);
			expect(Object.isFrozen(mail)).toBe(true);
			expect(Object.keys(mail).toSorted()).toEqual([
				"accounts",
				"chat",
				"cursors",
				"database",
				"engine",
				"events",
				"ingestor",
				"jobs",
				"metadata",
				"openRawWriter",
				"pages",
				"parsed",
				"raw",
			]);
			expect(Reflect.ownKeys(session)).toEqual(names);
		} finally {
			await storage.remove();
		}
	});

	it("refuse a copy, a proxy, another object and a closed session", async () => {
		const storage = sessionFixture();
		try {
			const session = await storage.open();
			let hooks = 0;
			const trap = (): never => {
				hooks++;
				throw new Error("Session hook invoked");
			};
			for (const fake of [
				{ ...session },
				Object.create(session),
				new Proxy(session, { get: trap, getPrototypeOf: trap, ownKeys: trap }),
				{},
				null,
				undefined,
				"session",
			])
				expect(refusalNow(() => nativeMailServices(fake)).code).toBe("SESSION_UNAVAILABLE");
			expect(hooks).toBe(0);
			nativeMailServices(session);
			const closing = session.close();
			expect(refusalNow(() => nativeMailServices(session)).code).toBe("SESSION_UNAVAILABLE");
			await closing;
			expect(refusalNow(() => nativeMailServices(session)).code).toBe("SESSION_UNAVAILABLE");
			await expectLocked(session);
		} finally {
			await storage.remove();
		}
	});

	it("refuse a session whose key is gone, also through a kept reference", async () => {
		const hub = await mailHub();
		try {
			const key = new MasterKey(Buffer.alloc(32, MAIL_KEY));
			await hub.session.close();
			hub.session = await hub.open({ masterKey: key });
			const ref = hub.mailbox();
			const mail = nativeMailServices(hub.session);
			key.destroy();
			expect(refusalNow(() => nativeMailServices(hub.session)).code).toBe("SESSION_UNAVAILABLE");
			await refusedRaw(mail.openRawWriter(ref));
			expect(rawRows(hub.session)).toEqual(NOTHING);
		} finally {
			await hub.remove();
		}
	});

	it("work in a hub without an owner, where nothing can be cleaned or written", async () => {
		const storage = sessionFixture();
		try {
			const session = await storage.open();
			const mail = nativeMailServices(session);
			await refusedRaw(
				mail.openRawWriter({
					accountId: newId(),
					generation: 1,
					pluginInstanceId: newId(),
					ownerEpoch: 0,
					mode: "full",
				}),
			);
			expect(mail.database.write(() => "written")).toBe("written");
			await session.close();
		} finally {
			await storage.remove();
		}
	});
});

describe("the raw writers of a session", () => {
	let hub: Awaited<ReturnType<typeof mailHub>>;
	let mail: NativeMailServices;
	beforeEach(async () => {
		hub = await mailHub();
		mail = nativeMailServices(hub.session);
	});
	afterEach(() => hub.remove());

	const text = (ref: MetadataAccountRef, blob: { ref: string }): string =>
		Buffer.from(mail.database.write((scope) => mail.raw.read(scope, ref, blob)).bytes).toString();

	it("belong to this hub alone", async () => {
		const other = await mailHub();
		try {
			const foreign = nativeMailServices(other.session);
			expect(foreign).not.toBe(mail);
			const ref = hub.mailbox();
			const blob = await store(mail, ref, Buffer.from("DYTEST first hub"));
			expect(() => foreign.database.write((scope) => mail.raw.read(scope, ref, blob))).toThrow();
			expect(() => foreign.database.write((scope) => foreign.raw.read(scope, ref, blob))).toThrow();
			await refusedRaw(foreign.openRawWriter(ref));
			expect(text(ref, blob)).toBe("DYTEST first hub");
		} finally {
			await other.remove();
		}
	});

	it("come only from the bundle, which reads its inputs before its first wait", async () => {
		const ref = hub.mailbox();
		expect(() => mail.database.write((scope) => mail.raw.begin(scope, ref))).toThrow(
			RawContentError,
		);
		let hooks = 0;
		const effect = (): never => {
			hooks++;
			throw new Error("Input hook invoked");
		};
		for (const input of [
			Object.defineProperty({ ...ref }, "mode", { enumerable: true, get: effect }),
			new Proxy(ref, { get: effect, ownKeys: effect }),
			{ ...ref, extra: 1 },
		])
			await refusedRaw(mail.openRawWriter(input));
		await refusedRaw(
			mail.openRawWriter(
				ref,
				Object.defineProperty({}, "maxBytes", { enumerable: true, get: effect }),
			),
		);
		expect(hooks).toBe(0);
		expect(rawRows(hub.session)).toEqual(NOTHING);

		const changing = { ...ref };
		const limits = { maxBytes: 4 };
		const opening = mail.openRawWriter(changing, limits);
		changing.accountId = newId();
		limits.maxBytes = 1;
		const writer = await opening;
		await writer.write(Buffer.from("four"), live());
		expect(text(ref, await writer.commit(live()))).toBe("four");
	});

	it("are four at a time, and an aborted one makes room for the next", async () => {
		const [first, second, third] = [
			hub.mailbox("dytest-a"),
			hub.mailbox("dytest-b"),
			hub.mailbox("dytest-c"),
		];
		const open: JsonMemberWriter[] = [];
		for (const ref of [first, first, second, second]) open.push(await mail.openRawWriter(ref));
		await refusedRaw(mail.openRawWriter(third));
		expect(rawRows(hub.session)[0]).toBe(4);
		await open[0]?.abort();
		const fifth = await mail.openRawWriter(third);
		await fifth.write(Buffer.from("fifth"), live());
		expect(text(third, await fifth.commit(live()))).toBe("fifth");
		await Promise.all(open.map((writer) => writer.abort()));
		expect(rawRows(hub.session)).toEqual([0, 1, 1]);
	});

	it("can be asked for from inside a transaction, where the cleaning can't run", async () => {
		const ref = hub.mailbox();
		const writer = await whileBusy(hub.session, () => mail.openRawWriter(ref));
		await writer.write(Buffer.from("later"), live());
		expect(text(ref, await writer.commit(live()))).toBe("later");
	});

	it("are refused beyond the room of one mailbox when several calls start together", async () => {
		const ref = hub.mailbox();
		const outcomes = await Promise.allSettled(
			Array.from({ length: 5 }, () => mail.openRawWriter(ref)),
		);
		expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(2);
		expect(rawRows(hub.session)[0]).toBe(2);
	});

	it("keep what the provider says about the mail that they store", async () => {
		const ref = hub.mailbox();
		const sent = (blob: { ref: string }) =>
			hub.session.store.read((sql) =>
				sql.get("SELECT sent_id AS id FROM main.rawcontent_objects WHERE id=?", [blob.ref]),
			);
		for (const [labelIds, id] of [
			[["SENT", "INBOX"], "DYTEST-mail"],
			[["INBOX"], null],
			[["SENT", "DRAFT"], null],
		] as const) {
			const writer = await mail.openRawWriter(ref);
			await writer.write(Buffer.from("DYTEST mail"), live());
			expect(sent(await writer.commit(live(), { id: "DYTEST-mail", labelIds }))).toEqual({ id });
		}
		expect(sent(await store(mail, ref, Buffer.from("DYTEST other")))).toEqual({ id: null });
	});

	it("keep a stored object when the finished writer is used or the hub is closed", async () => {
		const ref = hub.mailbox();
		const writer = await mail.openRawWriter(ref);
		await writer.write(Buffer.from("DYTEST kept"), live());
		const blob = await writer.commit(live());
		await refusedRaw(writer.write(Buffer.from("more"), live()));
		await refusedRaw(writer.commit(live()));
		expect(text(ref, blob)).toBe("DYTEST kept");
		mail = await hub.reopen();
		expect(text(ref, blob)).toBe("DYTEST kept");
	});

	it("remove a stored object only when its own writer is aborted", async () => {
		const ref = hub.mailbox();
		const writer = await mail.openRawWriter(ref);
		await writer.write(Buffer.from("DYTEST dropped"), live());
		await writer.commit(live());
		await writer.abort();
		await writer.abort();
		expect(rawRows(hub.session)).toEqual(NOTHING);
	});

	it("are cleaned up after a failure, even when the writer's own cleanup failed", async () => {
		const ref = hub.mailbox();
		const writer = await mail.openRawWriter(ref, { maxBytes: RAW_CONTENT_CHUNK_BYTES });
		await writer.write(new Uint8Array(RAW_CONTENT_CHUNK_BYTES), live());
		expect(rawRows(hub.session)).toEqual([1, 1, 0]);
		// Inside another transaction the store refuses the writer's own cleanup.
		await refusedRaw(whileBusy(hub.session, () => writer.write(Uint8Array.of(1), live())));
		expect(rawRows(hub.session)).toEqual(NOTHING);
		await refusedRaw(writer.commit(live()));
	});

	it("are tried again by the next opening when an abort failed", async () => {
		const ref = hub.mailbox();
		const stuck = await mail.openRawWriter(ref);
		await stuck.write(new Uint8Array(RAW_CONTENT_CHUNK_BYTES), live());
		await refusedRaw(whileBusy(hub.session, () => stuck.abort()));
		expect(rawRows(hub.session)).toEqual([1, 1, 0]);
		await mail.openRawWriter(ref);
		await mail.openRawWriter(ref);
		expect(rawRows(hub.session)).toEqual([2, 0, 0]);
	});

	it("leave nothing behind when an abort overlaps the commit at any point", async () => {
		const ref = hub.mailbox();
		for (let turns = 0; turns < 12; turns++) {
			const writer = await mail.openRawWriter(ref);
			await writer.write(Buffer.from("DYTEST overlap"), live());
			const committing = writer.commit(live());
			for (let turn = 0; turn < turns; turn++) await Promise.resolve();
			// The first cleanup of this abort always fails, so the object depends on the retry.
			const aborting = whileBusy(hub.session, () => writer.abort());
			await Promise.allSettled([committing, aborting]);
			const next = await mail.openRawWriter(ref);
			await next.abort();
			expect(rawRows(hub.session)).toEqual(NOTHING);
		}
	});

	it("keep a message whose commit ends during the clean-up of another opening", async () => {
		const ref = hub.mailbox();
		// More than one portion, so its removal pauses and the commit's answer arrives in between.
		const forgotten = await mail.openRawWriter(ref);
		await forgotten.write(new Uint8Array(65 * RAW_CONTENT_CHUNK_BYTES), live());
		const writer = await mail.openRawWriter(ref);
		await writer.write(Buffer.from("DYTEST in time"), live());
		hub.time.monotonic += 59_999;
		const committing = writer.commit(live());
		hub.time.monotonic += 1;
		const opening = mail.openRawWriter(ref);
		const blob = await committing;
		await opening;
		expect(text(ref, blob)).toBe("DYTEST in time");
		expect(rawRows(hub.session)).toEqual([1, 1, 1]);
	});

	it("that nobody ended make room again after their limit on the monotonic clock", async () => {
		const ref = hub.mailbox();
		const forgotten = [await mail.openRawWriter(ref), await mail.openRawWriter(ref)];
		await forgotten[0]?.write(new Uint8Array(RAW_CONTENT_CHUNK_BYTES), live());
		hub.time.monotonic += 59_999;
		await refusedRaw(mail.openRawWriter(ref));
		hub.time.monotonic += 1;
		await mail.openRawWriter(ref);
		await mail.openRawWriter(ref);
		expect(rawRows(hub.session)).toEqual([2, 0, 0]);
		for (const writer of forgotten) await refusedRaw(writer.write(Uint8Array.of(1), live()));
	});

	it.each([-HOUR, -5, HOUR])(
		"go on when the wall clock jumps by %i ms and the next opening cleans up",
		async (jump) => {
			const ref = hub.mailbox();
			const writer = await mail.openRawWriter(ref);
			await writer.write(Buffer.from("DYTEST before, "), live());
			hub.time.wall += jump;
			await (await mail.openRawWriter(ref)).abort();
			await writer.write(Buffer.from("after"), live());
			expect(text(ref, await writer.commit(live()))).toBe("DYTEST before, after");
		},
	);
});

describe("what an earlier process left", () => {
	let hub: Awaited<ReturnType<typeof mailHub>>;
	let ref: MetadataAccountRef;
	beforeEach(async () => {
		hub = await mailHub();
		ref = hub.mailbox();
	});
	afterEach(() => hub.remove());

	it("goes with the first use once its limit has passed, in short transactions", async () => {
		leftover(hub, ref, hub.time.wall - 60_001, 200);
		leftover(hub, ref, hub.time.wall - 60_000, 1);
		const mail = await hub.reopen();
		// The first pass runs with the first use; the others follow between other work.
		expect(rawRows(hub.session)[1]).toBe(201 - 64);
		await mail.openRawWriter(ref);
		await mail.openRawWriter(ref);
		expect(rawRows(hub.session)).toEqual([2, 0, 0]);
	});

	it("never blocks a writer longer than its limit, even when the clock was set back", async () => {
		leftover(hub, ref, hub.time.wall + HOUR, 1);
		leftover(hub, ref, hub.time.wall, 1);
		const mail = await hub.reopen();
		const writer = await mail.openRawWriter(ref);
		await refusedRaw(mail.openRawWriter(ref));
		await writer.abort();
		expect(rawRows(hub.session)).toEqual([1, 1, 0]);
		hub.time.wall += 60_000;
		await mail.openRawWriter(ref);
		await mail.openRawWriter(ref);
		expect(rawRows(hub.session)).toEqual([2, 0, 0]);
	});

	it("is removed in bounded portions", async () => {
		for (let count = 0; count < 100; count++) leftover(hub, ref, hub.time.wall - 60_000, 1);
		const mail = await hub.reopen();
		await refusedRaw(mail.openRawWriter(ref));
		const [remaining] = rawRows(hub.session);
		expect(remaining).toBeGreaterThanOrEqual(100 - 64);
		expect(remaining).toBeLessThan(100);
		await refusedRaw(mail.openRawWriter(ref));
		await mail.openRawWriter(ref);
		expect(rawRows(hub.session)).toEqual([1, 0, 0]);
	});

	it("stays for the next session when the hub closes during the cleaning", async () => {
		leftover(hub, ref, hub.time.wall - 60_000, 500);
		await hub.reopen();
		await hub.session.close();
		hub.session = await hub.open();
		expect(rawRows(hub.session)).toEqual([1, 500 - 64, 0]);
		await nativeMailServices(hub.session).openRawWriter(ref);
		expect(rawRows(hub.session)).toEqual([1, 0, 0]);
	});

	it("is left alone by a handle that is closing while its session still runs", async () => {
		// Opened again, the session has no services of its own that would clean up here.
		await hub.session.close();
		hub.session = await hub.open();
		leftover(hub, ref, hub.time.wall - 60_000, 500);
		const { store, devices, audit } = hub.session;
		const clock = {
			wallMs: () => hub.time.wall,
			monotonicMs: () => hub.time.monotonic,
		};
		const handle = createNativeMailServicesHandle(hub.session, store, devices, audit, clock);
		const opening = handle.get().openRawWriter(ref);
		const closing = handle.close();
		expect(() => handle.get()).toThrow(RawContentError);
		await refusedRaw(opening);
		await closing;
		await handle.close();
		// One portion for the first use and one for the opening, then the closing stopped both.
		expect(rawRows(hub.session)).toEqual([1, 500 - 2 * 64, 0]);
	});
});

describe("stored bytes that nothing refers to", () => {
	let hub: Awaited<ReturnType<typeof mailHub>>;
	let ref: MetadataAccountRef;
	let mail: NativeMailServices;
	beforeEach(async () => {
		hub = await mailHub();
		ref = hub.mailbox();
		mail = nativeMailServices(hub.session);
	});
	afterEach(() => hub.remove());

	const age = (ms: number): void => {
		hub.time.wall += ms;
		hub.time.monotonic += ms;
	};
	/** The search takes one turn for each portion. */
	const searched = async (): Promise<void> => {
		for (let turn = 0; turn < 20; turn++) await nextTurn();
	};
	const stored = (): readonly string[] =>
		hub.session.store
			.read((sql) =>
				sql.all<{ id: string }>("SELECT id FROM main.rawcontent_objects WHERE state='committed'"),
			)
			.map((row) => row.id)
			.toSorted();

	it("go with the first search a day after they were stored", async () => {
		await store(mail, ref, Buffer.from("DYTEST never recorded"));
		age(DAY + 59_999);
		await hub.reopen();
		await searched();
		expect(rawRows(hub.session)).toEqual([0, 1, 1]);
		age(1);
		await hub.reopen();
		await searched();
		expect(rawRows(hub.session)).toEqual(NOTHING);
	});

	it("are looked for once a day while the hub runs", async () => {
		await searched();
		const lost = await store(mail, ref, new Uint8Array(65 * RAW_CONTENT_CHUNK_BYTES));
		age(DAY - 1);
		await (await mail.openRawWriter(ref)).abort();
		await searched();
		expect(stored()).toEqual([lost.ref]);
		age(60_001);
		const writer = await mail.openRawWriter(ref);
		// The opening didn't wait for the search.
		expect(rawRows(hub.session)).toEqual([1, 65, 1]);
		await writer.abort();
		await searched();
		expect(rawRows(hub.session)).toEqual(NOTHING);
	});

	it("are searched again with the next opening after a failure", async () => {
		await store(mail, ref, Buffer.from("DYTEST never recorded"));
		age(DAY + 60_000);
		const failing = failWrites(await reopenConnection(hub), "SQLITE_FULL");
		mail = nativeMailServices(hub.session);
		await searched();
		failing.mockRestore();
		expect(rawRows(hub.session)).toEqual([0, 1, 1]);
		await (await mail.openRawWriter(ref)).abort();
		await searched();
		expect(rawRows(hub.session)).toEqual(NOTHING);
	});

	it("don't include what a message, a draft, an answer or a waiting job refers to", async () => {
		const key = new MasterKey(Buffer.alloc(32, MAIL_KEY));
		const { store: database, audit, devices } = hub.session;
		const box = mailbox({ store: database, audit, devices, key, ownerUserId: hub.ownerId });
		const received = await box.receive();
		const answered = await box.receive();
		box.answer(answered);
		box.remove(answered);
		const [attached, waiting, lost] = [
			await store(mail, ref, Buffer.from("DYTEST attached")),
			await store(mail, ref, Buffer.from("DYTEST waiting")),
			await store(mail, ref, Buffer.from("DYTEST lost")),
		];
		const { size, ...file } = attachment("DYTEST attached");
		box.create(emailContent({ attachments: [{ ...file, size, blobId: attached.ref }] }));
		const job = { id: newId(), accountId: ref.accountId, ownerId: hub.ownerId };
		mail.database.write((scope) =>
			mail.jobs.enqueue(scope, { ...job, kind: "sync", refId: waiting.ref }),
		);
		const kept = [received.raw.ref, answered.raw.ref, attached.ref];
		expect(stored()).toEqual([...kept, waiting.ref, lost.ref].toSorted());

		// The mailbox above reads the real clock, so one day more leaves room for a slow run.
		age(2 * DAY);
		await (await mail.openRawWriter(ref)).abort();
		await searched();
		expect(stored()).toEqual([...kept, waiting.ref].toSorted());

		const lease = mail.database.write((scope) => mail.jobs.claim(scope, ref.accountId, job.id));
		if (!lease) throw new Error("Waiting job was not claimed");
		age(DAY);
		await (await mail.openRawWriter(ref)).abort();
		await searched();
		expect(stored()).toEqual([...kept, waiting.ref].toSorted());

		// Nothing refers to the bytes of a finished job or of a deleted mail.
		hub.session.store.write((sql) =>
			sql.run("UPDATE main.jobs SET state='SUCCEEDED',lease_until=NULL,token=NULL WHERE id=?", [
				job.id,
			]),
		);
		box.remove(received);
		age(DAY);
		await (await mail.openRawWriter(ref)).abort();
		await searched();
		expect(stored()).toEqual([answered.raw.ref, attached.ref].toSorted());
		box.destroy();
		key.destroy();
	});

	it("don't include the bytes of a Gmail message whose text is gone", async () => {
		const opened = await store(mail, ref, Buffer.from("DYTEST opened"));
		hub.session.store.write((sql) =>
			sql.run(
				"INSERT INTO main.gmail_bodies(message_id,account_id,generation,raw_ref,fetched_at,accessed_at) VALUES(?,?,1,?,1,1)",
				[newId(), ref.accountId, opened.ref],
			),
		);
		const search = async (): Promise<void> => {
			age(DAY + 60_000);
			await (await mail.openRawWriter(ref)).abort();
			await searched();
		};
		await search();
		expect(stored()).toEqual([opened.ref]);
		hub.session.store.write((sql) => sql.run("DELETE FROM main.gmail_bodies", []));
		await search();
		expect(stored()).toEqual([]);
	});

	it("are named in the columns of four tables, besides the text of drafts, answers and jobs", () => {
		// A new table that names stored bytes has to join the search, or they go after a day.
		const tables = hub.session.store
			.read((sql) =>
				sql.all<{ name: string; definition: string }>(
					"SELECT name,sql AS definition FROM main.sqlite_schema WHERE type='table' ORDER BY name",
				),
			)
			.filter((table) => /raw_?ref|blob_?(?:id|ref)/i.test(table.definition));
		expect(tables.map((table) => table.name)).toEqual([
			"committed_body_evictions",
			"content_messages",
			"content_parsed_messages",
			"gmail_bodies",
		]);
	});

	describe("as the store itself finds them", () => {
		let raw: InstanceType<typeof NativeRawStore>;
		beforeEach(async () => {
			await searched();
			raw = new NativeRawStore(mail.database, mail.accounts, hub.session.devices, {
				wallMs: () => hub.time.wall,
				monotonicMs: () => hub.time.monotonic,
			});
		});
		const search = () => mail.database.write((scope) => raw.expireUnreferenced(scope));
		const commit = async (bytes: Uint8Array) => {
			const writer = mail.database.write((scope) => raw.begin(scope, ref));
			await writer.write(bytes, live());
			return writer.commit(live());
		};
		/** Empty stored objects of one moment, each with a waiting job unless it is lost. */
		const objects = (count: number, expiresAt: number, lost: boolean): void =>
			hub.session.store.write((sql) => {
				for (let index = 0; index < count; index++) {
					const id = newId();
					sql.run(
						`INSERT INTO main.rawcontent_objects
 (id,user_id,account_id,generation,plugin_instance_id,mode,owner_epoch,state,created_at,expires_at,max_bytes,byte_count,chunk_count,sha256)
 VALUES (?,?,?,1,?,'full',?,'committed',?,?,0,0,0,?)`,
						[
							id,
							hub.ownerId,
							ref.accountId,
							ref.pluginInstanceId,
							ref.ownerEpoch,
							expiresAt - 1,
							expiresAt,
							createHash("sha256").digest("hex"),
						],
					);
					if (!lost)
						sql.run(
							"INSERT INTO main.jobs(id,account_id,owner_id,kind,ref_id,state,attempts,max_attempts,created_at,next_at) VALUES(?,?,?,'sync',?,'PENDING',0,1,1,1)",
							[newId(), ref.accountId, hub.ownerId, id],
						);
				}
			});

		it("in portions, through every object, from the oldest again after the last", () => {
			const old = hub.time.wall - DAY;
			objects(4_100, old - 1, false);
			objects(1, old, true);
			objects(1, old + 1, true);
			const portions = [search(), search(), search(), search(), search()];
			expect(portions.map((portion) => [portion.deletedObjects, portion.more])).toEqual([
				[0, true],
				[0, true],
				[1, true],
				[0, false],
				[0, true],
			]);
			expect(stored()).toHaveLength(4_101);
		});

		it("at most 64 chunks at a time, also when they belong to several objects", async () => {
			const chunks = (count: number) => new Uint8Array(count * RAW_CONTENT_CHUNK_BYTES);
			for (const count of [40, 40, 1]) {
				await commit(chunks(count));
				age(1);
			}
			age(DAY + 60_000);
			expect([search(), search(), search(), search()]).toEqual([
				{ deletedChunks: 64, deletedObjects: 1, more: true },
				{ deletedChunks: 16, deletedObjects: 1, more: true },
				{ deletedChunks: 1, deletedObjects: 1, more: true },
				{ deletedChunks: 0, deletedObjects: 0, more: false },
			]);
			expect(rawRows(hub.session)).toEqual(NOTHING);
		});

		it("beside a damaged draft and a damaged link, which still keep what they name", async () => {
			const [drafted, answered] = [
				await commit(Buffer.from("DYTEST drafted")),
				await commit(Buffer.from("DYTEST answered")),
			];
			for (let count = 0; count < 2; count++) await commit(Buffer.from("DYTEST lost"));
			const draft = newId(),
				mac = "0".repeat(64);
			hub.session.store.write((sql) => {
				sql.run("INSERT INTO main.native_drafts(id,payload,audit_seq,mac) VALUES(?,'{}',1,?)", [
					draft,
					mac,
				]);
				sql.run(
					"INSERT INTO main.native_draft_revisions(draft_id,rev,payload,previous,mac) VALUES(?,1,?,'',?)",
					[draft, `{"attachments":[{"blobId":"${drafted.ref}"`, mac],
				);
				sql.run(
					"INSERT INTO main.native_reply_sources(draft_id,initial_rev,payload,mac) VALUES(?,1,?,?)",
					[draft, `{"source":{"raw":{"ref":"${answered.ref}"}`, mac],
				);
			});
			age(DAY + 60_000);
			expect(search()).toEqual({ deletedChunks: 2, deletedObjects: 2, more: true });
			expect(search()).toEqual({ deletedChunks: 0, deletedObjects: 0, more: false });
			expect(stored()).toEqual([drafted.ref, answered.ref].toSorted());
		});

		it("by their real age, however far the wall clock jumps", async () => {
			const blob = await commit(Buffer.from("DYTEST just stored"));
			hub.time.wall += 365 * DAY;
			expect(search()).toEqual({ deletedChunks: 0, deletedObjects: 0, more: false });
			hub.time.wall -= 366 * DAY;
			hub.time.monotonic += DAY + 60_000;
			expect(search()).toEqual({ deletedChunks: 0, deletedObjects: 0, more: false });
			expect(stored()).toEqual([blob.ref]);
			hub.time.wall += DAY + DAY + 60_000;
			expect(search()).toEqual({ deletedChunks: 1, deletedObjects: 1, more: true });
		});
	});
});

describe("closing a session with mail services", () => {
	let hub: Awaited<ReturnType<typeof mailHub>>;
	let ref: MetadataAccountRef;
	let mail: NativeMailServices;
	beforeEach(async () => {
		hub = await mailHub();
		ref = hub.mailbox();
		mail = nativeMailServices(hub.session);
	});
	afterEach(() => hub.remove());

	it("aborts a running write and keeps the store open until it has ended", async () => {
		const writer = await mail.openRawWriter(ref);
		await mail.openRawWriter(ref);
		const { store } = hub.session;
		let storeAtEnd: unknown;
		const writing = writer
			.write(new Uint8Array(RAW_CONTENT_CHUNK_BYTES * 20), live())
			.finally(() => {
				storeAtEnd = store.read((sql) => sql.get("SELECT 1 AS open"));
			});
		// One chunk is stored, the others wait for later turns.
		await new Promise((resolve) => setImmediate(resolve));
		expect(rawRows(hub.session)[1]).toBeGreaterThan(0);
		const closing = hub.session.close();
		expect(hub.session.close()).toBe(closing);
		const late = refusedRaw(mail.openRawWriter(ref));
		await refusedRaw(writing);
		expect(storeAtEnd).toEqual({ open: 1 });
		await late;
		await closing;
		await hub.session.close();
		await expectLocked(hub.session);
		hub.session = await hub.open();
		expect(rawRows(hub.session)).toEqual(NOTHING);
	});

	it("refuses an opening that was still cleaning up", async () => {
		leftover(hub, ref, hub.time.wall - 60_000, 200);
		const opening = mail.openRawWriter(ref);
		const closing = hub.session.close();
		await refusedRaw(opening);
		await closing;
		hub.session = await hub.open();
		expect(rawRows(hub.session)[0]).toBe(1);
	});

	it("is incomplete while an unfinished object can't be removed, and can be repeated", async () => {
		const writer = await mail.openRawWriter(ref);
		await writer.write(new Uint8Array(RAW_CONTENT_CHUNK_BYTES), live());
		const { store } = hub.session;
		const epoch = (change: number): void =>
			store.write((sql) => {
				sql.run("UPDATE main.rawcontent_objects SET owner_epoch=owner_epoch+?", [change]);
			});
		epoch(1);
		await refusedRaw(writer.abort());
		// The stuck object keeps its own place only.
		await (await mail.openRawWriter(ref)).abort();
		expect((await refusal(hub.session.close())).code).toBe("CLOSE_INCOMPLETE");
		expect(rawRows(hub.session)).toEqual([1, 1, 0]);
		expect((await refusal(hub.session.close())).code).toBe("CLOSE_INCOMPLETE");
		epoch(-1);
		await hub.session.close();
		await expectLocked(hub.session);
		hub.session = await hub.open();
		expect(rawRows(hub.session)).toEqual(NOTHING);
	});

	const unfinished = (): string => {
		const row = hub.session.store.read((sql) =>
			sql.get<{ id: string }>("SELECT id FROM main.rawcontent_objects WHERE state<>'committed'"),
		);
		return row?.id ?? expect.unreachable("no unfinished object");
	};
	const files = (): readonly Buffer[] =>
		readdirSync(hub.folder, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => readFileSync(path.join(entry.parentPath, entry.name)));

	it.each([
		"SQLITE_FULL",
		"SQLITE_IOERR_WRITE",
		"SQLITE_IOERR_FSYNC",
		"SQLITE_IOERR_SHMSIZE",
		"SQLITE_READONLY",
		"SQLITE_BUSY",
	])(
		"ends when the database refuses to write, and the next start removes the rest: %s",
		async (code) => {
			const connection = await reopenConnection(hub);
			mail = nativeMailServices(hub.session);
			const canary = Buffer.from("DYTEST-unfinished-canary-".repeat(8));
			const writer = await mail.openRawWriter(ref);
			await writer.write(Buffer.concat([canary, Buffer.alloc(RAW_CONTENT_CHUNK_BYTES)]), live());
			const id = unfinished();
			const failing = failWrites(connection, code);
			await refusedRaw(writer.abort());
			await hub.session.close();
			await expectLocked(hub.session);
			failing.mockRestore();
			for (const bytes of files()) expect(bytes.includes(canary)).toBe(false);

			mail = await hub.reopen();
			expect(rawRows(hub.session)).toEqual([1, 1, 0]);
			expect(() => mail.database.write((scope) => mail.raw.read(scope, ref, { ref: id }))).toThrow(
				RawContentError,
			);
			hub.time.wall += 60_000;
			await hub.reopen();
			expect(rawRows(hub.session)).toEqual(NOTHING);
		},
	);

	it("ends on a database that has become read-only", async () => {
		const connection = await reopenConnection(hub);
		mail = nativeMailServices(hub.session);
		const writers = [await mail.openRawWriter(ref), await mail.openRawWriter(ref)];
		for (const writer of writers)
			await writer.write(new Uint8Array(RAW_CONTENT_CHUNK_BYTES), live());
		connection.pragma("query_only = ON");
		await hub.session.close();
		await expectLocked(hub.session);
		hub.session = await hub.open();
		expect(rawRows(hub.session)).toEqual([2, 2, 0]);
	});

	it.each(["SQLITE_CORRUPT", "SQLITE_NOTADB", "SQLITE_IOERR_READ", "SQLITE_READONLY_DBMOVED"])(
		"stays incomplete when the stored data itself may be damaged: %s",
		async (code) => {
			const connection = await reopenConnection(hub);
			mail = nativeMailServices(hub.session);
			const writer = await mail.openRawWriter(ref);
			await writer.write(new Uint8Array(RAW_CONTENT_CHUNK_BYTES), live());
			const failing = failWrites(connection, code);
			expect((await refusal(hub.session.close())).code).toBe("CLOSE_INCOMPLETE");
			expect((await refusal(hub.session.close())).code).toBe("CLOSE_INCOMPLETE");
			failing.mockRestore();
			await hub.session.close();
			hub.session = await hub.open();
			expect(rawRows(hub.session)).toEqual(NOTHING);
		},
	);

	it("tries a refused removal again while the hub runs", async () => {
		const connection = await reopenConnection(hub);
		mail = nativeMailServices(hub.session);
		const writer = await mail.openRawWriter(ref);
		await writer.write(new Uint8Array(RAW_CONTENT_CHUNK_BYTES), live());
		const failing = failWrites(connection, "SQLITE_FULL");
		await refusedRaw(writer.abort());
		await refusedRaw(mail.openRawWriter(ref));
		failing.mockRestore();
		expect(rawRows(hub.session)).toEqual([1, 1, 0]);
		await mail.openRawWriter(ref);
		expect(rawRows(hub.session)).toEqual([1, 0, 0]);
	});

	// A commit writes its last bytes in one transaction and ends in another. Each asks one clock for
	// the time before it checks the hub's authority, and the other clock after that.
	it.each([
		["monotonic", 1],
		["monotonic", 2],
		["wall", 1],
		["wall", 2],
	] as const)(
		"refuses a commit that is still open, and leaves nothing of it (%s clock, transaction %i)",
		async (clock, transaction) => {
			const writer = await mail.openRawWriter(ref);
			await writer.write(Buffer.from("DYTEST too late"), live());
			let open = 0;
			let closing: Promise<void> | undefined;
			const now = hub.time[clock];
			Object.defineProperty(hub.time, clock, {
				get() {
					if (inTransaction(hub.session) && ++open === transaction) closing = hub.session.close();
					return now;
				},
			});
			const committing = refusedRaw(writer.commit(live()));
			expect(closing).toBeInstanceOf(Promise);
			await committing;
			await closing;
			await expectLocked(hub.session);
			hub.session = await hub.open();
			expect(rawRows(hub.session)).toEqual(NOTHING);
		},
	);

	it("keeps a message whole or not at all when it overlaps the commit at any point", async () => {
		const bytes = Buffer.from("DYTEST whole ".repeat(6_000));
		const outcomes = new Set<string>();
		for (let turns = 0; turns < 8; turns++) {
			const writer = await mail.openRawWriter(ref);
			await writer.write(bytes, live());
			const committing = writer.commit(live()).then(
				(blob) => blob,
				() => undefined,
			);
			for (let turn = 0; turn < turns; turn++) await Promise.resolve();
			await hub.session.close();
			const blob = await committing;
			mail = await hub.reopen();
			outcomes.add(blob ? "stored" : "refused");
			expect(rawRows(hub.session)).toEqual(blob ? [0, 2, 1] : NOTHING);
			if (!blob) continue;
			const read = (offset: number) =>
				mail.database.write((scope) => mail.raw.read(scope, ref, blob, offset));
			expect(Buffer.concat([read(0).bytes, read(RAW_CONTENT_CHUNK_BYTES).bytes])).toEqual(bytes);
			hub.session.store.write((sql) => {
				sql.run("DELETE FROM main.rawcontent_chunks");
				sql.run("DELETE FROM main.rawcontent_objects");
			});
		}
		expect([...outcomes].toSorted()).toEqual(["refused", "stored"]);
	});

	it("works from inside a transaction, where the cleanup has to wait", async () => {
		const writer = await mail.openRawWriter(ref);
		await writer.write(new Uint8Array(RAW_CONTENT_CHUNK_BYTES), live());
		await whileBusy(hub.session, () => hub.session.close());
		hub.session = await hub.open();
		expect(rawRows(hub.session)).toEqual(NOTHING);
	});

	it("does the same when the hub is locked", async () => {
		const lifecycle = createHubLifecycle({ clock: systemClock });
		await lifecycle.unlock(async () => hub.session);
		const writer = await mail.openRawWriter(ref);
		await writer.write(new Uint8Array(RAW_CONTENT_CHUNK_BYTES), live());
		expect(await lifecycle.stop("shutdown")).toMatchObject({ failures: 0, outstanding: 0 });
		await expectLocked(hub.session);
		await refusedRaw(writer.commit(live()));
		hub.session = await hub.open();
		expect(rawRows(hub.session)).toEqual(NOTHING);
	});

	it("ends every kept reference with a fixed refusal", async () => {
		const writer = await mail.openRawWriter(ref);
		const stored = await store(mail, ref, Buffer.from("DYTEST canary"));
		await hub.session.close();
		await refusedRaw(writer.write(Uint8Array.of(1), live()));
		await refusedRaw(writer.commit(live()));
		await refusedRaw(writer.abort());
		await refusedRaw(mail.openRawWriter(ref));
		const scan = { ...ref, scanId: newId() };
		const lease = { job: {} } as never;
		const calls: readonly (() => unknown)[] = [
			() => mail.database.write(() => 1),
			() => mail.raw.begin({} as WorkScope, ref),
			() => mail.engine.enqueue(ref, { scanId: newId(), jobId: newId() }),
			() => mail.engine.claim(scan, 1),
			() => readNativeAttachmentBytes(mail.raw, mail.database, ref, stored, attachment("canary")),
			() => mail.ingestor.ingest(lease, ref, newId(), stored),
		];
		for (const work of calls) {
			const failure: unknown = await Promise.resolve()
				.then(work)
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			expect(failure).toBeInstanceOf(Error);
			expect(failure).not.toHaveProperty("cause");
			expect((failure as Error).message).toMatch(
				/^[A-Z][a-z ]+ unavailable(?: or already in use)?$/,
			);
		}
	});

	it("retires the chat store with the first step of the handle", () => {
		const chat = hub.workspace();
		const { store, devices, audit } = hub.session;
		const handle = createNativeMailServicesHandle(hub.session, store, devices, audit, systemClock);
		const own = handle.get();
		const checkpoint = () => own.database.write((scope) => own.chat.checkpoint(scope, chat));
		expect(checkpoint()).toEqual({ cursor: null, revision: 0 });
		handle.beginClose();
		expect(checkpoint).toThrow("Chat storage unavailable");
	});
});

async function store(
	mail: NativeMailServices,
	ref: MetadataAccountRef,
	bytes: Uint8Array,
): Promise<{ ref: string }> {
	const writer = await mail.openRawWriter(ref);
	await writer.write(bytes, live());
	return writer.commit(live());
}
function attachment(content: string) {
	return {
		filename: "dytest.txt",
		contentType: "text/plain",
		size: Buffer.byteLength(content),
		sha256: createHash("sha256").update(content).digest("hex"),
	};
}

const MESSAGE = Buffer.from(
	[
		"From: Sender <sender@example.invalid>",
		"To: dytest-mail-services@example.invalid",
		"Subject: DYTEST whole way",
		"Message-ID: <whole-way@example.invalid>",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"DYTEST body",
		"",
	].join("\r\n"),
);

describe("one message through the shared services", () => {
	it("goes from its page to its attachment, and is still there after a reopen", async () => {
		const hub = await mailHub();
		try {
			const ref = hub.mailbox();
			let mail = nativeMailServices(hub.session);
			const scan = mail.engine.enqueue(ref, { scanId: newId(), jobId: newId() });
			const scanRef = { ...ref, scanId: scan.scanId };
			const claimed = mail.engine.claim(scanRef, scan.version);
			if (!claimed) throw new Error("Page job was not claimed");
			const prepared = mail.engine.preparePage(scanRef, scan.version, claimed.lease);
			const recorded = mail.database.write((scope) =>
				mail.pages.record(scope, prepared.lease, scanRef, scan.version, {
					changes: [
						{
							kind: "email.message",
							providerId: "DYTEST-message",
							threadId: "DYTEST-thread",
							internalDate: hub.time.wall - 1_000,
							labelIds: ["INBOX"],
						},
					],
					cursor: "DYTEST-cursor",
					more: false,
				}),
			);
			expect(recorded.observationCount).toBe(1);
			const { message, checkpoint } = mail.database.write((scope) => ({
				message: mail.metadata.messages(scope, ref)[0],
				checkpoint: mail.metadata.checkpoint(scope, ref),
			}));
			if (!message) throw new Error("Message was not recorded");
			const lease = mail.engine.claimMessage(ref, {
				jobId: newId(),
				messageId: message.id,
				expectedCheckpoint: { cursor: checkpoint.cursor, revision: checkpoint.revision },
				afterId: null,
				limit: 100,
			});
			if (!lease) throw new Error("Message job was not claimed");
			// The way a provider's answer takes: decoded from its JSON straight into the writer.
			const answer = Buffer.from(JSON.stringify({ raw: MESSAGE.toString("base64url") }));
			const decoder = createJsonMemberDecoder("raw");
			async function* entity(): AsyncGenerator<Uint8Array> {
				decoder.countCompressed(answer.byteLength);
				yield answer;
			}
			const raw = await writeJsonMember(decoder, entity(), await mail.openRawWriter(ref), live());
			const kept = await mail.ingestor.ingest(lease, ref, message.id, raw);
			expect(kept.mail.subject).toBe("DYTEST whole way");
			const bytes = await store(mail, ref, Buffer.from("DYTEST attachment"));
			const read = (): unknown[] => [
				mail.database.write((scope) => mail.parsed.read(scope, ref, message.id)),
				Buffer.from(
					readNativeAttachmentBytes(
						mail.raw,
						mail.database,
						ref,
						bytes,
						attachment("DYTEST attachment"),
					),
				).toString(),
			];
			const before = read();
			expect(before).toEqual([kept, "DYTEST attachment"]);
			mail = await hub.reopen();
			expect(read()).toEqual(before);
			expect(rawRows(hub.session)[0]).toBe(0);
		} finally {
			await hub.remove();
		}
	});
});
