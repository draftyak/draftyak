import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WorkScope } from "../../src/jobs/database.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import type { JsonMemberWriter } from "../../src/plugins/broker/blob/index.ts";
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
	{ RAW_CONTENT_CHUNK_BYTES, RawContentError },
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
	import("./mail-services-fixture.ts"),
	import("./session-helpers.ts"),
]);

const live = (): AbortSignal => new AbortController().signal;
const HOUR = 3_600_000;
const NOTHING = [0, 0, 0];

async function refusedRaw(pending: Promise<unknown>): Promise<void> {
	const failure: unknown = await pending.then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(failure).toBeInstanceOf(RawContentError);
	expect(failure).toEqual(new RawContentError());
}
/** Starts the work inside a transaction, where the store refuses every other write. */
function whileBusy<T>(session: HubSession, work: () => Promise<T>): Promise<T> {
	let pending: Promise<T> | undefined;
	session.store.read(() => {
		pending = work();
	});
	return pending ?? Promise.reject(new Error("Work did not start"));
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

	it.each(["wall", "monotonic"] as const)(
		"that nobody ended make room again after their limit on the %s clock",
		async (clock) => {
			const ref = hub.mailbox();
			const forgotten = [await mail.openRawWriter(ref), await mail.openRawWriter(ref)];
			await forgotten[0]?.write(new Uint8Array(RAW_CONTENT_CHUNK_BYTES), live());
			hub.time[clock] += 59_999;
			await refusedRaw(mail.openRawWriter(ref));
			hub.time[clock] += 1;
			await mail.openRawWriter(ref);
			await mail.openRawWriter(ref);
			expect(rawRows(hub.session)).toEqual([2, 0, 0]);
			for (const writer of forgotten) await refusedRaw(writer.write(Uint8Array.of(1), live()));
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
