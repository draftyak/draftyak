import { createHash, randomBytes } from "node:crypto";
import fs, {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Account } from "@draftyak/protocol/entities/account";
import type { NormalizedChange } from "@draftyak/protocol/normalized-change";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type SlackExportTarget,
	slackExportLines,
	writeSlackExport,
} from "../../src/channels/slack/export.ts";
import { newId } from "../../src/kernel/ids.ts";
import { prepareChatPage } from "../../src/sync/chat-store.ts";
import { type ChatStoreFixture, chatStoreFixture } from "../sync/chat-store-fixture.ts";

const HEADER = "age-encryption.org/v1\n";
const REFUSED = { code: "SLACK_EXPORT_UNAVAILABLE", message: "Slack export unavailable" };
const MASK = randomBytes(1)[0] ?? 1;
const mask = (bytes: Uint8Array): Buffer => Buffer.from(bytes.map((byte) => byte ^ MASK ^ 0x80));

// Stands in for the missing age library: the real first line, then bytes that aren't plain text.
const encrypt: SlackExportTarget["encrypt"] = async function* (plain) {
	yield Buffer.from(HEADER);
	for await (const chunk of plain) yield mask(chunk);
};

let chat: ChatStoreFixture;
let folder: string;
let target: string;

function store(changes: readonly NormalizedChange[], cursor: string, generation = 1): void {
	const { database, queue, chat: messages } = chat.initial;
	const ref = { ...chat.ref, generation };
	const checkpoint = database.write((scope) => messages.checkpoint(scope, ref));
	const page = prepareChatPage({
		...ref,
		expectedCursor: checkpoint.cursor,
		expectedRevision: checkpoint.revision,
		cursor,
		changes,
	});
	database.write((scope) => {
		const job = queue.enqueue(scope, {
			id: newId(),
			accountId: chat.ref.accountId,
			ownerId: chat.account.account.userId,
			kind: "sync",
			refId: newId(),
		});
		const lease = queue.claim(scope, job.accountId, job.id);
		if (!lease) throw new Error("DYTEST sync job unavailable");
		queue.complete(scope, messages.applyPage(scope, lease, page).lease);
	});
}
function changeAccount(
	change: Partial<Pick<Account, "alias" | "status" | "deletionDeadline">>,
): void {
	const { database, accounts } = chat.initial;
	database.write((scope) => {
		const { userId, accountId } = account();
		const record = accounts.get(scope, userId, accountId);
		if (!record) throw new Error("DYTEST account missing");
		accounts.replace(scope, { ...record.account, ...change }, record.generation);
	});
}
const message = (index: number, change: object = {}): NormalizedChange => ({
	kind: "chat.message",
	channelId: "CDYTEST01",
	ts: `1700000000.${String(index).padStart(6, "0")}`,
	sentAt: 1_700_000_000_000 + index,
	author: { kind: "user", id: "UDYTEST01" },
	text: `DYTEST message ${index}`,
	...change,
});
const account = () => ({ userId: chat.account.account.userId, accountId: chat.ref.accountId });
const source = () => ({ database: chat.initial.database, accounts: chat.initial.accounts });
const read = (): Record<string, unknown>[] =>
	[...slackExportLines(source(), account())].map((line) => JSON.parse(line));

beforeAll(async () => {
	chat = await chatStoreFixture();
	store(
		[
			message(0, {
				text: "DYTEST line one\nline two https://docs.example.test/?token=DYTEST-CANARY",
				files: [{ id: "FDYTEST01", name: "DYTEST.txt", contentType: "text/plain", size: 7 }],
			}),
			message(1, { threadTs: "1700000000.000000", editedAt: 1_700_000_000_100 }),
			message(2),
		],
		"DYTEST-CURSOR-CANARY",
	);
	store([{ kind: "chat.deleted", channelId: "CDYTEST01", ts: "1700000000.000002" }], "page-2");
	store(
		Array.from({ length: 60 }, (_, index) =>
			message(index + 10, { channelId: `CDYTEST0${1 + (index % 2)}` }),
		),
		"page-3",
	);
	changeAccount({ alias: "dytest-renamed" });
	store(
		[
			message(10, { text: "DYTEST newer text", editedAt: 1_700_000_000_200 }),
			{ kind: "chat.deleted", channelId: "CDYTEST01", ts: "1700000000.000012" },
			message(70),
		],
		"page-1-after-the-change",
		2,
	);
}, 60_000);
afterAll(() => chat.close());
beforeEach(() => {
	folder = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "draftyak-slack-export-")));
	target = path.join(folder, "slack.jsonl.age");
});
afterEach(() => {
	vi.restoreAllMocks();
	rmSync(folder, { recursive: true, force: true });
});

describe("Slack export lines", () => {
	it("holds the newest version of every stored message once, also of those from before a change of the account", () => {
		const lines = read();
		expect(lines).toHaveLength(62);
		expect(new Set(lines.map((line) => line.ts)).size).toBe(62);
		expect(lines.find((line) => line.ts === "1700000000.000000")).toEqual({
			id: expect.any(String),
			kind: "chat.message",
			channelId: "CDYTEST01",
			ts: "1700000000.000000",
			sentAt: 1_700_000_000_000,
			author: { kind: "user", id: "UDYTEST01" },
			text: "DYTEST line one\nline two [link 1: docs.example.test]",
			files: [{ id: "FDYTEST01", name: "DYTEST.txt", contentType: "text/plain", size: 7 }],
		});
		expect(lines.find((line) => line.ts === "1700000000.000001")).toMatchObject({
			threadTs: "1700000000.000000",
			editedAt: 1_700_000_000_100,
		});
		expect(lines.find((line) => line.ts === "1700000000.000010")).toMatchObject({
			text: "DYTEST newer text",
		});
		for (const ts of ["1700000000.000002", "1700000000.000012"])
			expect(lines.some((line) => line.ts === ts)).toBe(false);
		expect(JSON.stringify(lines)).not.toContain("CANARY");
	});

	it.each([
		["another user", () => ({ userId: newId() })],
		["another account", () => ({ accountId: newId() })],
	])("refuses %s", (_name, change) => {
		expect(() => [...slackExportLines(source(), { ...account(), ...change() })]).toThrow(
			expect.objectContaining(REFUSED),
		);
	});

	it.each([
		["a changed message", (json: string) => json.replace("DYTEST", "DYTESt"), false],
		[
			"a field nobody expects",
			(json: string) => json.replace("{", '{"accessToken":"DYTEST",'),
			true,
		],
		["a text that isn't text", (json: string) => json.replace(/"text":"[^"]*"/, '"text":{}'), true],
	])("refuses %s in the store", (_name, change, sealed) => {
		const { database } = chat.initial;
		const digest = (json: string): string => createHash("sha256").update(json).digest("hex");
		const [stored] = database.write((scope) =>
			database
				.sql(scope)
				.all<{ id: string; json: string }>(
					"SELECT id,payload_json AS json FROM main.chatcontent_messages WHERE deleted=0 LIMIT 1",
				),
		);
		if (!stored) throw new Error("DYTEST stored message missing");
		const save = (json: string, sha256: string): unknown =>
			database.write((scope) =>
				database
					.sql(scope)
					.run("UPDATE main.chatcontent_messages SET payload_json=?,payload_sha256=? WHERE id=?", [
						json,
						sha256,
						stored.id,
					]),
			);
		const changed = change(stored.json);
		expect(changed).not.toBe(stored.json);
		save(changed, digest(sealed ? changed : stored.json));
		try {
			expect(read).toThrow(expect.objectContaining(REFUSED));
		} finally {
			save(stored.json, digest(stored.json));
		}
		expect(read()).toHaveLength(62);
	});
});

describe("Slack export file", () => {
	it("writes a new owner-only file that holds the encrypted lines and nothing in plain text", async () => {
		const plain = [...slackExportLines(source(), account())].join("");
		const result = await writeSlackExport(source(), account(), { filename: target, encrypt });
		const bytes = readFileSync(target);
		expect(result).toEqual({ messages: 62, bytes: bytes.length });
		expect(bytes.subarray(0, HEADER.length).toString()).toBe(HEADER);
		expect(mask(bytes.subarray(HEADER.length)).toString()).toBe(plain);
		expect(bytes.includes("DYTEST")).toBe(false);
		expect(readdirSync(folder)).toEqual(["slack.jsonl.age"]);
		if (process.platform !== "win32") expect(lstatSync(target).mode & 0o777).toBe(0o600);
	});

	it.each<[string, SlackExportTarget["encrypt"]]>([
		["plain text", (plain) => plain],
		[
			"an encryption that fails half way",
			async function* (plain) {
				yield* encrypt(plain);
				throw new Error("DYTEST encryption failure");
			},
		],
		[
			"an encryption that skips messages",
			async function* () {
				yield Buffer.from(HEADER);
			},
		],
	])("leaves no file behind for %s", async (_name, broken) => {
		await expect(
			writeSlackExport(source(), account(), { filename: target, encrypt: broken }),
		).rejects.toMatchObject(REFUSED);
		expect(readdirSync(folder)).toEqual([]);
	});

	it("leaves an existing file alone", async () => {
		writeFileSync(target, "DYTEST existing");
		await expect(
			writeSlackExport(source(), account(), { filename: target, encrypt }),
		).rejects.toMatchObject(REFUSED);
		expect(readFileSync(target, "utf8")).toBe("DYTEST existing");
	});

	it("follows no link, neither at the file nor in a folder above it", async () => {
		const real = path.join(folder, "real");
		const absent = path.join(folder, "absent");
		const link = path.join(folder, "link");
		mkdirSync(path.join(real, "inner"), { recursive: true });
		symlinkSync(real, link, "junction");
		try {
			symlinkSync(absent, target, "file");
		} catch {
			// Windows may allow only this kind of link.
			symlinkSync(absent, target, "junction");
		}
		for (const filename of [
			path.join(link, "slack.jsonl.age"),
			path.join(link, "inner", "slack.jsonl.age"),
			target,
			"slack.jsonl.age",
		])
			await expect(
				writeSlackExport(source(), account(), { filename, encrypt }),
			).rejects.toMatchObject(REFUSED);
		expect(readdirSync(real, { recursive: true })).toEqual(["inner"]);
		expect(existsSync(absent)).toBe(false);
	});

	it("doesn't take over or delete a file that replaced its own", async () => {
		const moved = path.join(folder, "moved");
		const swap: SlackExportTarget["encrypt"] = async function* (plain) {
			yield* encrypt(plain);
			renameSync(target, moved);
			writeFileSync(target, "DYTEST other file");
		};
		await expect(
			writeSlackExport(source(), account(), { filename: target, encrypt: swap }),
		).rejects.toMatchObject(REFUSED);
		expect(readFileSync(target, "utf8")).toBe("DYTEST other file");
	});

	it("writes nothing into a file that replaced its own before it was opened", async () => {
		const close = fs.closeSync;
		vi.spyOn(fs, "closeSync").mockImplementationOnce((descriptor) => {
			close(descriptor);
			renameSync(target, path.join(folder, "moved"));
			writeFileSync(target, "");
		});
		await expect(
			writeSlackExport(source(), account(), { filename: target, encrypt }),
		).rejects.toMatchObject(REFUSED);
		expect(readdirSync(folder).toSorted()).toEqual(["moved", "slack.jsonl.age"]);
		expect(readFileSync(target)).toHaveLength(0);
	});

	it("stops when the account changes during the export", async () => {
		// The first page is read before the first chunk of it, so the change comes between two pages.
		const late: SlackExportTarget["encrypt"] = async function* (plain) {
			yield Buffer.from(HEADER);
			let changed = false;
			for await (const chunk of plain) {
				if (!changed) changeAccount({ alias: "dytest-renamed-again" });
				changed = true;
				yield mask(chunk);
			}
		};
		await expect(
			writeSlackExport(source(), account(), { filename: target, encrypt: late }),
		).rejects.toMatchObject(REFUSED);
		expect(readdirSync(folder)).toEqual([]);
	});

	// The last test here, because a disconnect can't be undone.
	it("also reads an account that lost its sign-in, but none that is paused, disconnecting or gone", () => {
		changeAccount({ status: "credential_lost", deletionDeadline: chat.clock.wall + 86_400_000 });
		expect(read()).toHaveLength(62);
		for (const status of ["paused", "disconnecting"] as const) {
			changeAccount({ status, deletionDeadline: null });
			expect(read).toThrow(expect.objectContaining(REFUSED));
		}
		const { database, accounts } = chat.initial;
		database.write((scope) => {
			const { userId, accountId } = account();
			const generation = accounts.get(scope, userId, accountId)?.generation ?? 0;
			accounts.retire(scope, userId, accountId, generation);
		});
		expect(read).toThrow(expect.objectContaining(REFUSED));
	});
});
