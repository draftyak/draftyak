import {
	type AttachmentPart,
	type AttachmentPartRequest,
	checkAttachmentPart,
	ATTACHMENT_PART_BYTES as PART,
} from "@draftyak/protocol/device-api";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	ATTACHMENT_ASKING,
	ATTACHMENT_IDLE_MS,
	ATTACHMENT_KEPT_FILES,
	ATTACHMENT_WAITING,
	createNativeAttachments,
	type NativeAttachments,
} from "../../src/api/attachments.ts";
import { advanceEpochForRestore } from "../../src/identity/devices.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { NativeParsedRecord } from "../../src/sync/parsed.ts";
import { bootstrap, owner as ownerOf, type TestDevice } from "../authz/native-fixture.ts";
import { type Mailbox, mailbox } from "../drafts/mailbox-fixture.ts";
import { FakeClock, settle } from "../kernel/fake-clock.ts";
import { fileOf, mailWithFiles, sha256 } from "./attachment-mail.ts";
import { type MailFixture, openMailApi } from "./mail-fixture.ts";
import { closeNativeApis } from "./native-api-fixture.ts";

const worker = vi.hoisted(() => ({
	/** The hashes that a mail was taken apart for, and what came out. */
	asked: [] as string[],
	files: [] as Uint8Array[],
	hold: undefined as Promise<void> | undefined,
	change: undefined as ((file: Uint8Array) => Uint8Array) | undefined,
}));
// The same reading of the mail in this process: the worker has tests of its own.
vi.mock("@draftyak/content", async (original) => {
	const content = await original<typeof import("@draftyak/content")>();
	const { mailAttachmentCore } = await import("@draftyak/content/mail-parser");
	return {
		...content,
		async attachmentInWorker(...[raw, hash]: Parameters<typeof content.attachmentInWorker>) {
			worker.asked.push(hash);
			await worker.hold;
			const file = new Uint8Array(await mailAttachmentCore(raw, hash));
			const given = worker.change?.(file) ?? file;
			worker.files.push(given);
			return given;
		},
	};
});

let f: MailFixture;
let owner: TestDevice;
const boxes: Mailbox[] = [];
const opened: NativeAttachments[] = [];

beforeAll(async () => {
	f = await openMailApi();
	owner = await bootstrap(f.native);
});
afterEach(async () => {
	worker.hold = undefined;
	worker.change = undefined;
	for (const attachments of opened.splice(0)) await attachments.close();
	worker.asked.length = 0;
	worker.files.length = 0;
});
afterAll(async () => {
	for (const box of boxes) box.destroy();
	await closeNativeApis();
});

function box(): Mailbox {
	const { store, audit, devices } = f.session;
	const parts = { store, audit, devices, key: f.storage.key(), ownerUserId: ownerOf(f.native) };
	const created = mailbox(parts, `dytest-${boxes.length}@example.invalid`);
	boxes.push(created);
	return created;
}
const receive = (to: Mailbox, ...files: Uint8Array[]): Promise<NativeParsedRecord> =>
	to.receive({ raw: mailWithFiles(files) });
function open(clock = new FakeClock(), keptBytes?: number): NativeAttachments {
	const attachments = createNativeAttachments(f.session, clock, keptBytes);
	opened.push(attachments);
	return attachments;
}
const ask = (
	attachments: NativeAttachments,
	messageId: string,
	file: Uint8Array | string,
	offset = 0,
): Promise<AttachmentPart | undefined> =>
	attachments.part(owner.peer, {
		messageId,
		sha256: typeof file === "string" ? file : sha256(file),
		offset,
	});
/** All parts at once, from the last to the first, each one checked as the app checks it. */
async function fetched(
	attachments: NativeAttachments,
	messageId: string,
	file: Uint8Array,
): Promise<Buffer> {
	const count = Math.max(1, Math.ceil(file.byteLength / PART));
	const parts = await Promise.all(
		Array.from({ length: count }, async (_, index) => {
			const request: AttachmentPartRequest = {
				messageId,
				sha256: sha256(file),
				offset: (count - 1 - index) * PART,
			};
			const part = await attachments.part(owner.peer, request);
			expect(checkAttachmentPart(part, request, file.byteLength), `${request.offset}`).toBe(true);
			return Buffer.from(part?.data ?? "", "base64url");
		}),
	);
	return Buffer.concat(parts.toReversed());
}
const wiped = (file: Uint8Array | undefined): boolean =>
	file !== undefined && file.byteLength > 0 && file.every((byte) => byte === 0);
const UNAVAILABLE = { name: "MailReadError", code: "UNAVAILABLE" };
const FORBIDDEN = { name: "MailReadError", code: "FORBIDDEN" };

describe("the parts of a file", () => {
	it("come out of a mail that is taken apart once, in any order, together and again", async () => {
		const [large, exact, empty] = [fileOf(2 * PART + 5, 1), fileOf(PART, 2), new Uint8Array()];
		const { messageId } = await receive(box(), large, exact, empty, large);
		const attachments = open();
		for (let round = 0; round < 2; round++)
			for (const file of [large, exact, empty])
				expect(sha256(await fetched(attachments, messageId, file))).toBe(sha256(file));
		expect(worker.asked).toEqual([large, exact, empty].map(sha256));
	});

	it("are refused alike for an unknown message, an unlisted file and a place past the end", async () => {
		const [here, there, exact] = [fileOf(100, 3), fileOf(100, 4), fileOf(PART, 5)];
		const mine = box();
		const { messageId } = await receive(mine, here, exact, new Uint8Array());
		const other = await receive(mine, there);
		const attachments = open();
		expect(await ask(attachments, messageId, here)).toBeDefined();
		for (const [id, file, offset] of [
			[newId(), here, 0],
			[messageId, there, 0],
			[other.messageId, here, 0],
			[messageId, other.rawSha256, 0],
			[messageId, here, PART],
			[messageId, exact, PART],
			[messageId, new Uint8Array(), PART],
		] as const)
			expect(await ask(attachments, id, file, offset), `${id} ${offset}`).toBeUndefined();
		await expect(ask(attachments, "not-an-id", here)).rejects.toMatchObject({
			code: "INVALID_REQUEST",
		});
		expect(worker.asked).toEqual([sha256(here)]);
	});

	it("are never those of another owner's mail", async () => {
		const file = Buffer.from("DYTEST");
		const listed = { filename: "a", mimeType: "text/plain", size: 6, sha256: sha256(file) };
		const seeded = await f.mailbox();
		const [messageId = ""] = seeded.seed([{ thread: "a", at: 1, mail: { attachments: [listed] } }]);
		// The list is there, so only the owner decides: this mail has no such file in it.
		await expect(ask(open(), messageId, file)).rejects.toMatchObject(UNAVAILABLE);
		seeded.give(newId());
		expect(await ask(open(), messageId, file)).toBeUndefined();
		expect(worker.asked).toEqual([sha256(file)]);
	});

	it("aren't given when the stored mail or its file isn't the listed one, or is gone", async () => {
		const file = fileOf(1000, 6);
		const mine = box();
		const first = await receive(mine, file);
		const attachments = open();
		for (const change of [
			(bytes: Uint8Array) => bytes.with(999, 7),
			(bytes: Uint8Array) => bytes.slice(1),
		]) {
			worker.change = change;
			await expect(ask(attachments, first.messageId, file)).rejects.toMatchObject(UNAVAILABLE);
			expect(wiped(worker.files.at(-1))).toBe(true);
		}
		worker.change = undefined;
		expect(await ask(attachments, first.messageId, file)).toBeDefined();
		const gone = await receive(mine, file);
		const swapped = await receive(mine, file, fileOf(9, 7));
		const changed = await receive(mine, file);
		f.session.store.write((tx) => {
			tx.run("DELETE FROM main.rawcontent_chunks WHERE object_id=?", [gone.raw.ref]);
			// One other byte, and the store's own checksum of the slice fits it.
			const slice = tx.get<{ bytes: Uint8Array }>(
				"SELECT bytes FROM main.rawcontent_chunks WHERE object_id=? AND seq=0",
				[changed.raw.ref],
			);
			const bytes = slice?.bytes.with(0, 88) ?? new Uint8Array();
			tx.run("UPDATE main.rawcontent_chunks SET bytes=?,sha256=? WHERE object_id=? AND seq=0", [
				bytes,
				sha256(bytes),
				changed.raw.ref,
			]);
			// The other mail has the same file in it.
			const to = [first.raw.ref, swapped.messageId];
			tx.run("UPDATE main.content_messages SET raw_ref=? WHERE id=?", to);
			tx.run("UPDATE main.content_parsed_messages SET raw_ref=? WHERE message_id=?", to);
		});
		worker.asked.length = 0;
		for (const { messageId } of [gone, swapped, changed])
			await expect(ask(attachments, messageId, file)).rejects.toMatchObject(UNAVAILABLE);
		expect(worker.asked).toEqual([]);
	});
});

describe("a kept file", () => {
	it("stays while parts are asked for and is wiped when its time is over", async () => {
		const clock = new FakeClock();
		const file = fileOf(1000, 8);
		const { messageId } = await receive(box(), file);
		const attachments = open(clock);
		for (let round = 0; round < 3; round++) {
			expect(await ask(attachments, messageId, file)).toBeDefined();
			clock.advance(ATTACHMENT_IDLE_MS - 1);
			await settle();
		}
		expect(worker.asked).toHaveLength(1);
		expect(wiped(worker.files[0])).toBe(false);
		clock.advance(1);
		await settle();
		expect(wiped(worker.files[0])).toBe(true);
		expect(clock.pending()).toEqual([]);
		expect(await ask(attachments, messageId, file)).toBeDefined();
		expect(worker.asked).toHaveLength(2);
	});

	it("goes with its message, with its mail, with its account and with the hub", async () => {
		const file = fileOf(1000, 9);
		for (const end of ["message", "mail", "account", "hub"]) {
			const mine = box();
			const record = await receive(mine, file);
			const attachments = open();
			expect(await ask(attachments, record.messageId, file)).toBeDefined();
			const kept = worker.files.at(-1);
			attachments.recheck();
			expect(wiped(kept), end).toBe(false);
			if (end === "message") mine.remove(record);
			if (end === "mail") await mine.reparse(record);
			if (end === "account") mine.changeMode("read_only");
			if (end === "hub") await attachments.close();
			attachments.recheck();
			expect(wiped(kept), end).toBe(true);
			if (end === "hub")
				await expect(ask(attachments, record.messageId, file)).rejects.toMatchObject(UNAVAILABLE);
			else expect(await ask(attachments, record.messageId, file)).toBeUndefined();
		}
		expect(worker.asked).toHaveLength(4);
	});

	it("makes room for the next one, the one used longest ago first", async () => {
		const [a, b, c] = [fileOf(1000, 10), fileOf(1000, 11), fileOf(1500, 12)];
		const small = Array.from({ length: ATTACHMENT_KEPT_FILES + 1 }, (_, seed) => fileOf(9, seed));
		const { messageId } = await receive(box(), a, b, c, ...small);
		const byBytes = open(new FakeClock(), 3000);
		for (const file of [a, b, a, c]) expect(await ask(byBytes, messageId, file)).toBeDefined();
		expect(worker.files.map(wiped)).toEqual([false, true, false]);
		const byNumber = open();
		worker.files.length = 0;
		for (const file of small) expect(await ask(byNumber, messageId, file)).toBeDefined();
		expect(worker.files.map(wiped)).toEqual(small.map((_, index) => index === 0));
	});
});

describe("while a file is being unpacked", () => {
	function hold(): () => void {
		const { promise, resolve } = Promise.withResolvers<void>();
		worker.hold = promise;
		return resolve;
	}

	it("a short line waits, and the next file is refused at once", async () => {
		const files = Array.from({ length: ATTACHMENT_WAITING + 1 }, (_, seed) => fileOf(9, seed));
		const { messageId } = await receive(box(), ...files);
		const attachments = open();
		const release = hold();
		const asked = files.map((file) => ask(attachments, messageId, file));
		await expect(asked.pop()).rejects.toMatchObject(UNAVAILABLE);
		release();
		expect((await Promise.all(asked)).every((part) => part !== undefined)).toBe(true);
		expect(worker.asked).toEqual(files.slice(0, -1).map(sha256));
	});

	it("only so many requests wait for all files, and later ones are answered again", async () => {
		const [a, b, next] = [fileOf(1000, 15), fileOf(1000, 16), fileOf(1000, 17)];
		const { messageId } = await receive(box(), a, b, next);
		const attachments = open();
		const release = hold();
		const asked = Array.from({ length: ATTACHMENT_ASKING }, (_, index) =>
			ask(attachments, messageId, index % 2 === 0 ? a : b),
		);
		for (const file of [a, next])
			await expect(ask(attachments, messageId, file)).rejects.toMatchObject(UNAVAILABLE);
		release();
		expect((await Promise.all(asked)).every((part) => part !== undefined)).toBe(true);
		expect(sha256(await fetched(attachments, messageId, next))).toBe(sha256(next));
		expect(worker.asked).toEqual([a, b, next].map(sha256));
	});

	it("nothing is given or kept once the message or the hub is gone", async () => {
		const file = fileOf(1000, 13);
		const mine = box();
		const record = await receive(mine, file);
		const attachments = open();
		let release = hold();
		const lost = ask(attachments, record.messageId, file);
		await vi.waitFor(() => expect(worker.asked).toHaveLength(1));
		mine.remove(record);
		release();
		expect(await lost).toBeUndefined();
		expect(wiped(worker.files[0])).toBe(true);
		const next = await receive(mine, file);
		release = hold();
		const late = ask(attachments, next.messageId, file);
		await vi.waitFor(() => expect(worker.asked).toHaveLength(2));
		let done = false;
		const closed = attachments.close().then(() => {
			done = true;
		});
		await settle();
		expect(done).toBe(false);
		release();
		await expect(late).rejects.toMatchObject(UNAVAILABLE);
		await closed;
		expect(wiped(worker.files[1])).toBe(true);
	});

	// Last: from here on the device's confirmation is of an earlier epoch.
	it("a device that loses its right gets nothing", async () => {
		const file = fileOf(1000, 14);
		const { messageId } = await receive(box(), file);
		const attachments = open();
		const release = hold();
		const asked = ask(attachments, messageId, file);
		await vi.waitFor(() => expect(worker.asked).toHaveLength(1));
		f.session.store.write((tx) => advanceEpochForRestore(f.session.devices, tx));
		release();
		await expect(asked).rejects.toMatchObject(FORBIDDEN);
	});
});
