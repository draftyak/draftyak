import { createHash, randomBytes } from "node:crypto";
import fs, {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GmailBodyIndex } from "../../src/channels/gmail/body-index.ts";
import type {
	GmailExportGrant,
	GmailExportOptions,
	GmailExportResult,
} from "../../src/channels/gmail/export/index.ts";
import { type AgeIdentity, ageIdentity, readAge } from "./age-reader.ts";
import {
	canary,
	type EmailAccount,
	type LifecycleFixture,
	lifecycleFixture,
} from "./lifecycle-fixture.ts";

const { GmailMailboxExport } = await import("../../src/channels/gmail/export/index.ts");

let f: LifecycleFixture, root: string, folder: string, identity: AgeIdentity;
beforeEach(async () => {
	root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "dy-gmail-export-")));
	folder = path.join(root, "export");
	mkdirSync(folder, { mode: 0o700 });
	identity = ageIdentity();
	f = await lifecycleFixture();
});
afterEach(async () => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	await f.cleanup();
	rmSync(root, { recursive: true, force: true });
});

const signal = () => new AbortController().signal;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const refused = (code: string, cleanupPending = false) =>
	expect.objectContaining({ name: "GmailExportError", code, cleanupPending });
const UNAVAILABLE = "GMAIL_EXPORT_UNAVAILABLE";

function exporter(
	account: EmailAccount,
	options: Partial<Record<keyof GmailExportOptions, unknown>> = {},
	grant: Partial<Record<keyof GmailExportGrant, unknown>> = {},
) {
	return new GmailMailboxExport(
		{
			database: f.database,
			accounts: f.accounts,
			registry: f.registry,
			metadata: f.metadata,
			raw: f.raw,
			audit: f.native.audit,
			clock: f.clock,
			bodies: f.bodies,
			...options,
		} as GmailExportOptions,
		{
			account: f.ref(account),
			recipient: identity.recipient,
			folder,
			assertCurrent: () => {},
			...grant,
		} as GmailExportGrant,
	);
}
/** The body index, with one piece of work right after the transaction that first reads it. */
function afterFirstPage(work: () => void): GmailBodyIndex {
	let pending = true;
	return {
		page: (...args) => {
			if (pending) setImmediate(work);
			pending = false;
			return f.bodies.page(...args);
		},
	};
}
type Write = (...args: unknown[]) => Promise<{ bytesWritten: number }>;
/** What every open file writes with, to be spied on. */
async function fileHandles(): Promise<{ write: Write }> {
	const probe = await open(path.join(root, "probe"), "w");
	await probe.close();
	return Object.getPrototypeOf(probe) as { write: Write };
}
interface Line {
	readonly kind: string;
	readonly [key: string]: unknown;
}
function read(result: GmailExportResult): { mbox: Buffer; lines: Line[]; ciphertext: Buffer } {
	const [mbox, metadata] = result.files.map((file) => {
		const bytes = readFileSync(path.join(folder, file.name));
		expect(bytes.length).toBe(file.bytes);
		return bytes;
	});
	if (!mbox || !metadata) throw new Error("Export files are missing");
	return {
		mbox: readAge(mbox, identity),
		lines: readAge(metadata, identity)
			.toString("utf8")
			.split("\n")
			.slice(0, -1)
			.map((line) => JSON.parse(line) as Line),
		ciphertext: Buffer.concat([mbox, metadata]),
	};
}
/** An mboxrd reader of its own: records start at unquoted From lines, and one newline ends each. */
function records(mbox: Buffer): { envelope: string; raw: Buffer }[] {
	const text = mbox.toString("latin1");
	const starts = [...text.matchAll(/^From /gm)].map((match) => match.index);
	return starts.map((start, index) => {
		const record = text.slice(start, starts[index + 1] ?? text.length),
			line = record.indexOf("\n");
		expect(record.endsWith("\n")).toBe(true);
		return {
			envelope: record.slice(0, line),
			raw: Buffer.from(record.slice(line + 1, -1).replace(/^>(>*From )/gm, "$1"), "latin1"),
		};
	});
}
const audited = (): string[] =>
	f.store.read((sql) =>
		sql
			.all<{ action: string }>(
				"SELECT action FROM main.audit_events WHERE action LIKE 'gmail.export.%' ORDER BY seq",
			)
			.map((row) => row.action),
	);
/** A message whose stored bytes are exactly these, whatever they are. */
async function stored(account: EmailAccount, providerId: string, bytes: Buffer): Promise<string> {
	const messageId = f.metadataOf(account, providerId);
	f.keep(account, messageId, await f.rawObject(account, bytes));
	return messageId;
}

it("writes every stored body exactly, and every message's metadata, for the recipient alone", async () => {
	const account = f.mailbox(),
		other = f.mailbox({ alias: "dytest-other", address: "dytest-second@example.invalid" }),
		secret = canary(),
		foreign = canary();
	await f.mail(other, "foreign", foreign);
	const bodies = new Map<string, Buffer>();
	const plain = await f.mail(account, "plain", secret);
	bodies.set(plain.messageId, plain.bytes);
	for (const [name, bytes] of Object.entries({
		quoting: Buffer.from(
			`From: a@example.invalid\r\n\r\nFrom the start\r\n>From quoted\n>>From twice\nFrom ${secret}\n From space\nfrom small`,
		),
		binary: Buffer.concat([Buffer.from("X: y\n\n"), randomBytes(5_000)]),
		blank: Buffer.from("X: y\n\n\n\n\n"),
		envelope: Buffer.from("From nobody Thu Jan  1 00:00:00 1970\nX: y\n\nFrom "),
		// Longer than one transaction reads.
		large: Buffer.concat([Buffer.from("X: y\n\n"), randomBytes(1_600_000)]),
	}))
		bodies.set(await stored(account, name, bytes), bytes);
	const bodyless = f.metadataOf(account, "bodyless");
	const before = f.count("events");

	const result = await exporter(account).run(signal());
	expect(result).toMatchObject({ messages: 7, bodies: 6 });
	const names = result.files.map((file) => file.name);
	expect(names).toEqual([
		`gmail-export-${result.exportId.toLowerCase()}.mbox.age`,
		`gmail-export-${result.exportId.toLowerCase()}.jsonl.age`,
	]);
	expect(readdirSync(folder).sort()).toEqual([...names].sort());
	if (process.platform !== "win32")
		for (const name of names) expect(statSync(path.join(folder, name)).mode & 0o777).toBe(0o600);

	const { mbox, lines, ciphertext } = read(result);
	for (const needle of [secret, account.address, "INBOX", "dytest"])
		expect(ciphertext.includes(needle)).toBe(false);
	expect(mbox.includes(foreign)).toBe(false);
	expect(JSON.stringify(lines)).not.toContain(other.address);
	const mails = records(mbox),
		order = [...bodies.keys(), bodyless].sort();
	expect(mails).toHaveLength(6);
	for (const mail of mails)
		expect(mail.envelope).toMatch(
			/^From unknown@draftyak\.invalid \w{3} \w{3} [ \d]\d [\d:]{8} \d{4}$/,
		);
	expect(lines[0]).toEqual({
		v: 1,
		kind: "gmail.export",
		exportId: result.exportId,
		accountId: account.id,
		userId: account.userId,
		address: account.address,
		startedAtMs: f.time.wall,
		format: "mboxrd",
		untrusted: true,
	});
	expect(lines.at(-1)).toEqual({
		v: 1,
		kind: "complete",
		messages: 7,
		mboxRecords: 6,
		unreadable: 0,
	});
	let record = 0;
	expect(lines.slice(1, -1)).toEqual(
		order.map((messageId) => {
			const raw = bodies.get(messageId),
				row = f.store.read((sql) =>
					sql.get<Record<string, unknown>>(
						"SELECT m.*,c.provider_id AS thread FROM main.content_messages m JOIN main.content_conversations c ON c.id=m.conversation_id WHERE m.id=?",
						[messageId],
					),
				);
			if (raw) expect(mails[record]?.raw.equals(raw)).toBe(true);
			return {
				v: 1,
				kind: "message",
				messageId,
				conversationId: row?.conversation_id,
				providerMessageId: row?.provider_id,
				providerThreadId: row?.thread,
				receivedAtMs: row?.internal_date,
				labelIds: ["INBOX"],
				sizeBytes: 100,
				mboxRecord: raw ? ++record : null,
				rawBytes: raw?.length ?? null,
				rawSha256: raw ? sha256(raw) : null,
			};
		}),
	);
	expect(audited()).toEqual(["gmail.export.started", "gmail.export.completed"]);
	expect(f.count("events")).toBe(before);
}, 60_000);

it("exports an empty mailbox as two readable files", async () => {
	const result = await exporter(f.mailbox({ mode: "read_only" })).run(signal());
	const { mbox, lines } = read(result);
	expect(result).toMatchObject({ messages: 0, bodies: 0 });
	expect(mbox).toHaveLength(0);
	expect(lines.map((line) => line.kind)).toEqual(["gmail.export", "complete"]);
});

it("goes through more messages than one page holds", async () => {
	const account = f.mailbox(),
		texts: string[] = [];
	for (let index = 0; index < 120; index++)
		if (index % 10 === 0) texts.push((await f.mail(account, `m-${index}`, canary())).messageId);
		else texts.push(f.metadataOf(account, `m-${index}`));
	const result = await exporter(account).run(signal());
	expect(result).toMatchObject({ messages: 120, bodies: 12 });
	expect(
		read(result)
			.lines.slice(1, -1)
			.map((line) => line.messageId),
	).toEqual(texts.sort());
}, 60_000);

it("exports the mail from before a new sign-in as well", async () => {
	const account = f.mailbox(),
		secrets = [canary(), canary(), canary()];
	for (const [index, secret] of secrets.entries()) await f.mail(account, `m-${index}`, secret);
	f.change(account, {});
	secrets.push(canary());
	await f.mail(account, "m-3", secrets.at(-1) as string);
	const result = await exporter(account).run(signal());
	expect(result).toMatchObject({ messages: 4, bodies: 4 });
	const { mbox, lines } = read(result);
	expect(secrets.filter((secret) => mbox.includes(secret))).toEqual(secrets);
	expect(lines.at(-1)).toMatchObject({ kind: "complete", messages: 4, mboxRecords: 4 });
});

it("takes only a native recipient and a real private folder", async () => {
	const account = f.mailbox(),
		file = path.join(root, "file"),
		link = path.join(root, "link");
	for (const recipient of [
		identity.recipient.toUpperCase(),
		`${identity.recipient.slice(0, -1)}x`,
		"ssh-ed25519 AAAA",
		"",
		null,
		{ toString: () => identity.recipient },
	])
		expect(() => exporter(account, {}, { recipient })).toThrow(refused("GMAIL_EXPORT_RECIPIENT"));
	for (const target of ["export", "", `${folder}${path.sep}`, "//server/share", null, 7])
		expect(() => exporter(account, {}, { folder: target })).toThrow(refused("GMAIL_EXPORT_FOLDER"));
	writeFileSync(file, "");
	symlinkSync(folder, link, "junction");
	for (const target of [path.join(root, "missing"), file, link]) {
		await expect(exporter(account, {}, { folder: target }).run(signal())).rejects.toThrow(
			refused("GMAIL_EXPORT_FOLDER"),
		);
		expect(readdirSync(root).sort()).toEqual(["export", "file", "link"]);
	}
	expect(readdirSync(folder)).toEqual([]);
	expect(new Set(audited())).toEqual(new Set(["gmail.export.started", "gmail.export.failed"]));
});

it("exports a mailbox whose sign-in was lost, until the day its data is deleted", async () => {
	const account = f.mailbox(),
		secret = canary();
	await f.mail(account, "one", secret);
	f.database.write((scope) =>
		f.accounts.loseCredentials(scope, account.userId, account.id, f.time.wall + 60_000),
	);
	const { mbox } = read(await exporter(account).run(signal()));
	expect(mbox.includes(secret)).toBe(true);
	const late = exporter(account, { bodies: afterFirstPage(() => f.advance(60_000)) });
	await expect(late.run(signal())).rejects.toThrow(refused(UNAVAILABLE));
	expect(readdirSync(folder)).toHaveLength(2);
});

it("exports a mailbox that is paused, with all the mail from before", async () => {
	const account = f.mailbox(),
		secret = canary();
	await f.mail(account, "one", secret);
	f.metadataOf(account, "two");
	const result = await exporter(f.change(account, { status: "paused" })).run(signal());
	expect(result).toMatchObject({ messages: 2, bodies: 1 });
	expect(read(result).mbox.includes(secret)).toBe(true);
});

it("stops and removes its files once the approved account state is gone", async () => {
	for (const change of [
		(account: EmailAccount) => f.change(account, { alias: "dytest-renamed" }),
		(account: EmailAccount) => f.change(account, { mode: "read_only" }),
		(account: EmailAccount) => f.change(account, { status: "paused" }),
		(account: EmailAccount) => f.change(account, { status: "disconnecting" }),
		() => f.newEpoch(),
	]) {
		const account = f.mailbox({ alias: canary() });
		await f.mail(account, "one", canary());
		const running = exporter(account, { bodies: afterFirstPage(() => change(account)) });
		await expect(running.run(signal())).rejects.toThrow(refused(UNAVAILABLE));
		expect(readdirSync(folder)).toEqual([]);
		expect(audited().slice(-2)).toEqual(["gmail.export.started", "gmail.export.failed"]);
	}
});

it.each([
	[
		"other bytes",
		"UPDATE main.rawcontent_chunks SET bytes=zeroblob(length(bytes)) WHERE object_id=?",
	],
	["a missing part", "DELETE FROM main.rawcontent_chunks WHERE object_id=? AND seq=1"],
	["another digest", `UPDATE main.rawcontent_objects SET sha256='${"0".repeat(64)}' WHERE id=?`],
])(
	"leaves out a stored body with %s, names its message and exports the others",
	async (_name, damage) => {
		const account = f.mailbox(),
			bodies = new Map<string, Buffer>();
		for (const name of ["one", "two", "three"]) {
			const bytes = Buffer.concat([Buffer.from(`Subject: ${name}\n\n`), randomBytes(100_000)]);
			bodies.set(await stored(account, name, bytes), bytes);
		}
		const [damaged] = [...bodies.keys()].sort().slice(1);
		f.store.write((sql) =>
			sql.run(damage, [
				sql.get<{ ref: string }>(
					"SELECT raw_ref AS ref FROM main.gmail_bodies WHERE message_id=?",
					[damaged as string],
				)?.ref as string,
			]),
		);
		const result = await exporter(account).run(signal());
		expect(result).toMatchObject({ messages: 3, bodies: 2, unreadable: 1 });
		const { mbox, lines } = read(result);
		const mails = lines.filter(({ kind }) => kind === "message");
		expect(
			mails.map(({ messageId, mboxRecord, unreadable }) => [messageId, mboxRecord, unreadable]),
		).toEqual(
			[...bodies.keys()]
				.sort()
				.map((id, index) => [
					id,
					id === damaged ? null : index === 0 ? 1 : 2,
					id === damaged ? true : undefined,
				]),
		);
		expect(records(mbox).map(({ raw }) => sha256(raw))).toEqual(
			mails.filter(({ mboxRecord }) => mboxRecord !== null).map(({ rawSha256 }) => rawSha256),
		);
		expect(lines.at(-1)).toMatchObject({ kind: "complete", mboxRecords: 2, unreadable: 1 });
	},
);

it("stops at a damaged body once the approval or the account has changed", async () => {
	for (const change of [
		(account: EmailAccount) => f.change(account, { alias: "dytest-renamed" }),
		(account: EmailAccount) => f.change(account, { status: "disconnecting" }),
	]) {
		const account = f.mailbox({ alias: canary() });
		const { rawRef } = await f.mail(account, "one", canary());
		f.store.write((sql) =>
			sql.run("DELETE FROM main.rawcontent_chunks WHERE object_id=?", [rawRef]),
		);
		const running = exporter(account, { bodies: afterFirstPage(() => change(account)) });
		await expect(running.run(signal())).rejects.toThrow(refused(UNAVAILABLE));
		expect(readdirSync(folder)).toEqual([]);
	}
});

it("asks the approval inside every read, and an approval that ended removes the files", async () => {
	const account = f.mailbox();
	await f.mail(account, "one", canary());
	let asked = 0;
	const total = await exporter(account, {}, { assertCurrent: () => void asked++ })
		.run(signal())
		.then(() => asked);
	expect(total).toBeGreaterThan(4);
	const kept = readdirSync(folder);
	for (let last = 0; last < total; last++) {
		let checks = 0;
		const ending = exporter(
			account,
			{},
			{
				assertCurrent: () => {
					if (checks++ === last) throw new Error("dytest withdrawn detail");
				},
			},
		);
		const error = await ending.run(signal()).catch((cause: unknown) => cause);
		expect(error).toEqual(refused(UNAVAILABLE));
		expect(String(error)).not.toContain("detail");
		expect(readdirSync(folder)).toEqual(kept);
	}
});

it("removes everything when it is cancelled, whenever that happens", async () => {
	const account = f.mailbox();
	await f.mail(account, "one", canary());
	await expect(exporter(account).run(AbortSignal.abort())).rejects.toThrow(
		refused("GMAIL_EXPORT_CANCELLED"),
	);
	expect(audited()).toEqual([]);

	const controller = new AbortController();
	await expect(
		exporter(account, { bodies: afterFirstPage(() => controller.abort()) }).run(controller.signal),
	).rejects.toThrow(refused("GMAIL_EXPORT_CANCELLED"));
	expect(readdirSync(folder)).toEqual([]);

	const closing = exporter(account);
	const running = closing.run(signal()).catch((cause: unknown) => cause);
	while (readdirSync(folder).length < 2) await nextTurn();
	expect(readdirSync(folder).every((name) => name.endsWith(".partial"))).toBe(true);
	await closing.close();
	expect(readdirSync(folder)).toEqual([]);
	expect(await running).toEqual(refused("GMAIL_EXPORT_CANCELLED"));
	await expect(closing.run(signal())).rejects.toThrow(refused(UNAVAILABLE));

	const done = exporter(account),
		result = await done.run(signal());
	await done.close();
	expect(read(result).lines).toHaveLength(3);
	await expect(done.run(signal())).rejects.toThrow(refused(UNAVAILABLE));
});

it("leaves nothing readable, and nothing that looks complete, wherever the hub stops", async () => {
	const account = f.mailbox(),
		secret = canary(),
		states: [name: string, bytes: Buffer][][] = [],
		look = (): void => {
			states.push(readdirSync(folder).map((name) => [name, readFileSync(path.join(folder, name))]));
		},
		opens = (bytes: Buffer): boolean => {
			try {
				return readAge(bytes, identity).length > 0;
			} catch {
				return false;
			}
		};
	await f.mail(account, "one", secret);
	const text = Buffer.from(`Subject: ${secret}\n\n${`${secret}\n`.repeat(8_000)}`);
	await stored(account, "two", text);
	const handles = await fileHandles(),
		{ write } = handles,
		{ renameSync: rename } = fs;
	vi.spyOn(handles, "write").mockImplementation(function (this: unknown, ...args) {
		look();
		return write.apply(this, args);
	});
	vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
		rename(from, to);
		look();
	});
	syncBuiltinESMExports();
	const result = await exporter(account, {}, { assertCurrent: look }).run(signal());

	for (const [name, bytes] of states.flat()) {
		expect(name).toMatch(/^gmail-export-[0-9a-z]{26}\.(mbox|jsonl)\.age(\.partial)?$/);
		for (const needle of [secret, account.address, "Subject"])
			expect(bytes.includes(needle)).toBe(false);
	}
	const complete = states.map((files) => files.filter(([, bytes]) => opens(bytes)).length),
		named = states.map((files) => files.filter(([name]) => !name.endsWith(".partial")).length);
	expect(states.length).toBeGreaterThan(10);
	// Before the last write, before the first rename, after each of the two, and at the last check.
	expect(complete.slice(-5)).toEqual([1, 2, 2, 2, 2]);
	expect(named.slice(-5)).toEqual([0, 0, 1, 2, 2]);
	expect(new Set([...complete.slice(0, -5), ...named.slice(0, -5)])).toEqual(new Set([0]));
	// The metadata gets its name last, so a stop between the two shows.
	expect(
		states
			.at(-3)
			?.map(([name]) => name.replace(/^.*?\./, ""))
			.sort(),
	).toEqual(["jsonl.age.partial", "mbox.age"]);
	expect(read(result).lines.at(-1)).toMatchObject({ kind: "complete", mboxRecords: 2 });
});

it("never writes to, publishes or deletes a file that isn't its own", async () => {
	const account = f.mailbox();
	await f.mail(account, "one", canary());
	const partial = () => {
		const name = readdirSync(folder).find((entry) => entry.endsWith(".mbox.age.partial"));
		if (!name) throw new Error("The partial file is missing");
		return path.join(folder, name);
	};
	let own = "";
	const swapped = exporter(account, {
		bodies: afterFirstPage(() => {
			own = partial();
			renameSync(own, path.join(root, "moved"));
			writeFileSync(own, "someone else's file");
		}),
	});
	await expect(swapped.run(signal())).rejects.toThrow(refused(UNAVAILABLE, true));
	await expect(swapped.close()).rejects.toThrow(refused(UNAVAILABLE, true));
	expect(readFileSync(own, "utf8")).toBe("someone else's file");
	expect(readdirSync(folder)).toEqual([path.basename(own)]);
	unlinkSync(own);
	await swapped.close();
	expect(readdirSync(folder)).toEqual([]);

	const second = path.join(root, "second-name");
	const linked = exporter(account, {
		bodies: afterFirstPage(() => linkSync(partial(), second)),
	});
	await expect(linked.run(signal())).rejects.toThrow(refused(UNAVAILABLE, true));
	unlinkSync(second);
	await linked.close();
	expect(readdirSync(folder)).toEqual([]);
});

it("refuses when the folder is replaced or its final name is taken", async () => {
	const account = f.mailbox();
	await f.mail(account, "one", canary());
	const moved = path.join(root, "moved"),
		elsewhere = path.join(root, "elsewhere");
	mkdirSync(elsewhere);
	// Both names, and then only the one that is given last, when the other file has its name already.
	for (const kinds of [["mbox", "jsonl"], ["jsonl"]]) {
		const taken: string[] = [];
		const occupied = exporter(account, {
			bodies: afterFirstPage(() => {
				for (const kind of kinds) {
					const partial = readdirSync(folder).find((name) => name.endsWith(`.${kind}.age.partial`));
					if (!partial) throw new Error("The partial file is missing");
					taken.push(partial.replace(/\.partial$/, ""));
				}
				for (const name of taken) writeFileSync(path.join(folder, name), "already here");
			}),
		});
		await expect(occupied.run(signal())).rejects.toThrow(refused(UNAVAILABLE));
		expect(taken).toHaveLength(kinds.length);
		expect(readdirSync(folder).sort()).toEqual(taken.sort());
		for (const name of taken) {
			expect(readFileSync(path.join(folder, name), "utf8")).toBe("already here");
			unlinkSync(path.join(folder, name));
		}
	}

	// Windows doesn't move a folder while one of its files is open.
	if (process.platform !== "win32") {
		const redirected = exporter(account, {
			bodies: afterFirstPage(() => {
				renameSync(folder, moved);
				symlinkSync(elsewhere, folder);
			}),
		});
		await expect(redirected.run(signal())).rejects.toThrow(refused(UNAVAILABLE, true));
		expect(readdirSync(elsewhere)).toEqual([]);
		unlinkSync(folder);
		renameSync(moved, folder);
		await redirected.close();
		expect(readdirSync(folder)).toEqual([]);
	}
});

it("completes only while both of its files are still in place", async () => {
	const account = f.mailbox();
	await f.mail(account, "one", canary());
	let taken = "";
	const replaced = exporter(
		account,
		{},
		{
			assertCurrent: () => {
				const [mbox] = readdirSync(folder).filter((name) => name.endsWith(".mbox.age"));
				if (taken || !mbox) return;
				taken = path.join(folder, mbox);
				renameSync(taken, path.join(root, "moved"));
				writeFileSync(taken, "someone else's file");
			},
		},
	);
	await expect(replaced.run(signal())).rejects.toThrow(refused(UNAVAILABLE, true));
	expect(audited()).toEqual(["gmail.export.started", "gmail.export.failed"]);
	expect(readdirSync(folder)).toEqual([path.basename(taken)]);
	expect(readFileSync(taken, "utf8")).toBe("someone else's file");
	unlinkSync(taken);
	await replaced.close();
});

it("survives short writes and cleans up after a full disk", async () => {
	const account = f.mailbox(),
		mail = await f.mail(account, "one", canary());
	const handles = await fileHandles(),
		{ write } = handles;
	const short = vi.spyOn(handles, "write").mockImplementation(function (
		this: unknown,
		...[bytes, offset, length, position]
	) {
		return write.call(this, bytes, offset, Math.max(1, (length as number) >> 1), position);
	});
	const result = await exporter(account).run(signal());
	expect(short.mock.calls.length).toBeGreaterThan(10);
	expect(records(read(result).mbox)[0]?.raw.equals(mail.bytes)).toBe(true);
	const kept = readdirSync(folder);

	let writes = 0;
	short.mockImplementation(function (this: unknown, ...args) {
		if (++writes > 2) throw Object.assign(new Error("dytest full"), { code: "ENOSPC" });
		return write.apply(this, args);
	});
	await expect(exporter(account).run(signal())).rejects.toThrow(refused(UNAVAILABLE));
	expect(readdirSync(folder)).toEqual(kept);

	short.mockImplementation(() => Promise.resolve({ bytesWritten: 0 }));
	await expect(exporter(account).run(signal())).rejects.toThrow(refused("GMAIL_EXPORT_FOLDER"));
	expect(readdirSync(folder)).toEqual(kept);
});

it("keeps to its limits", async () => {
	const account = f.mailbox(),
		bodyless = f.mailbox({ alias: "dytest-other", address: "dytest-second@example.invalid" });
	await f.mail(account, "one", canary());
	await f.mail(account, "two", canary());
	for (const name of ["one", "two", "three"]) f.metadataOf(bodyless, name);
	for (const [mailbox, limits] of [
		[account, { maxMessages: 1 }],
		[account, { maxBodies: 1 }],
		[account, { maxBytes: 300 }],
		// Its mbox stays empty, so only the metadata can reach the limit.
		[bodyless, { maxBytes: 1_000 }],
	] as const) {
		await expect(exporter(mailbox, { limits }).run(signal())).rejects.toThrow(
			refused("GMAIL_EXPORT_LIMIT"),
		);
		expect(readdirSync(folder)).toEqual([]);
	}
	expect(
		await exporter(account, { limits: { maxMessages: 2, maxBodies: 2 } }).run(signal()),
	).toMatchObject({ messages: 2, bodies: 2 });
	for (const limits of [
		{ maxMessages: 0 },
		{ maxBodies: 10_001 },
		{ maxBytes: 1_073_741_825 },
		{ unknown: 1 },
	])
		expect(() => exporter(account, { limits })).toThrow(refused(UNAVAILABLE));
});

it("runs one export at a time", async () => {
	const account = f.mailbox();
	await f.mail(account, "one", canary());
	const first = exporter(account).run(signal());
	await expect(exporter(account).run(signal())).rejects.toThrow(refused(UNAVAILABLE));
	expect((await first).bodies).toBe(1);
	expect((await exporter(account).run(signal())).bodies).toBe(1);
	expect(readdirSync(folder)).toHaveLength(4);
});

it("lists a message without its body when that is deleted first", async () => {
	const account = f.mailbox(),
		mail = await f.mail(account, "one", canary());
	const result = await exporter(account, {
		bodies: {
			page: (...args: Parameters<GmailBodyIndex["page"]>) => {
				const page = f.bodies.page(...args);
				args[0].run("UPDATE main.rawcontent_objects SET state='discarding',sha256='' WHERE id=?", [
					mail.rawRef,
				]);
				return page;
			},
		},
	}).run(signal());
	expect(result).toMatchObject({ messages: 1, bodies: 0 });
	expect(read(result).lines[1]).toMatchObject({
		messageId: mail.messageId,
		mboxRecord: null,
		rawSha256: null,
	});
});

it("refuses another account's body", async () => {
	const account = f.mailbox(),
		other = f.mailbox({ alias: "dytest-other", address: "dytest-second@example.invalid" }),
		foreign = await f.mail(other, "two", canary());
	await f.mail(account, "one", canary());
	const wrong: GmailBodyIndex = {
		page: (...args) => f.bodies.page(...args).map((body) => ({ ...body, rawRef: foreign.rawRef })),
	};
	await expect(exporter(account, { bodies: wrong }).run(signal())).rejects.toThrow(
		refused(UNAVAILABLE),
	);
	expect(readdirSync(folder)).toEqual([]);
});

it("reads hostile options and grants as data, never as code", async () => {
	const account = f.mailbox(),
		ref = f.ref(account);
	let touched = 0;
	const trap = <T extends object>(value: T, key: keyof T): T =>
		Object.defineProperty({ ...value }, key, {
			enumerable: true,
			get: () => {
				touched++;
				return value[key];
			},
		});
	for (const grant of [
		{ account: trap(ref, "generation") },
		{ account: new Proxy(ref, {}) },
		{ account: { ...ref, extra: 1 } },
		{ account: { ...ref, mode: "owner" } },
		{ assertCurrent: null },
		{ assertCurrent: async () => {} },
		{ assertCurrent: new Proxy(() => {}, {}) },
		{ unknown: true },
	])
		expect(() => exporter(account, {}, grant)).toThrow(refused(UNAVAILABLE));
	expect(() => exporter(account, { limits: trap({ maxBodies: 1 }, "maxBodies") })).toThrow(
		refused(UNAVAILABLE),
	);
	expect(touched).toBe(0);
	// A promise is not a check that has happened.
	await expect(
		exporter(account, {}, { assertCurrent: () => Promise.resolve() }).run(signal()),
	).rejects.toThrow(refused(UNAVAILABLE));
	await expect(exporter(account, { bodies: {} }).run(signal())).resolves.toMatchObject({
		messages: 0,
	});
	f.metadataOf(account, "one");
	await expect(exporter(account, { bodies: {} }).run(signal())).rejects.toThrow(
		refused(UNAVAILABLE),
	);
	expect(existsSync(folder)).toBe(true);
});
