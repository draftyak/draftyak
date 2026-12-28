import { createHash } from "node:crypto";
import { type BigIntStats, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { ChatMessageChange } from "@draftyak/protocol/normalized-change";
import type { NativeAccounts } from "../../accounts/records.ts";
import type { WorkDatabase } from "../../jobs/database.ts";
import { fields, id } from "../../jobs/values.ts";
import { flushDirectory, flushFile, reserveExclusiveFile } from "../../store/durable-file.ts";

const PAGE_MESSAGES = 25;
/** Every binary age file starts with this line; output without it is refused before it is written. */
const AGE_HEADER = Buffer.from("age-encryption.org/v1\n");

export class SlackExportError extends Error {
	readonly code = "SLACK_EXPORT_UNAVAILABLE";
	constructor() {
		super("Slack export unavailable");
		this.name = "SlackExportError";
	}
}

export interface SlackExportSource {
	readonly database: WorkDatabase;
	readonly accounts: NativeAccounts;
}
export interface SlackExportAccount {
	readonly userId: string;
	readonly accountId: string;
}
export interface SlackExportTarget {
	readonly filename: string;
	/**
	 * Encrypts to the owner's age recipient in the binary age format. The caller vouches for that:
	 * the export checks only the first line of the output.
	 */
	readonly encrypt: (plain: AsyncIterable<Uint8Array>) => AsyncIterable<Uint8Array>;
}
export interface SlackExportResult {
	readonly messages: number;
	readonly bytes: number;
}
interface StoredMessage {
	readonly id: string;
	readonly generation: number;
	readonly channelId: string;
	readonly ts: string;
	readonly json: string;
	readonly digest: string;
}

// Every change of the account starts a new generation, and the messages stored before it stay. Only
// the newest version of a message counts, also when that is a deletion. Naming the newer generations
// one by one lets SQLite find that version in the unique index.
const PAGE = `SELECT id,generation,channel_id AS channelId,ts,payload_json AS json,payload_sha256 AS digest
 FROM main.chatcontent_messages AS message
 WHERE account_id=? AND user_id=? AND deleted=0 AND (generation,channel_id,ts)>(?,?,?) AND NOT EXISTS(
 SELECT 1 FROM main.chatcontent_messages AS newer WHERE newer.account_id=message.account_id
 AND newer.channel_id=message.channel_id AND newer.ts=message.ts AND newer.generation IN (
 SELECT generation FROM main.chatcontent_checkpoints WHERE account_id=message.account_id AND generation>message.generation))
 ORDER BY generation,channel_id,ts LIMIT ${PAGE_MESSAGES}`;

function messageLine(row: StoredMessage): string {
	if (createHash("sha256").update(row.json).digest("hex") !== row.digest)
		throw new SlackExportError();
	const { body, ...metadata } = fields(
		JSON.parse(row.json),
		["channelId", "ts", "sentAt", "author", "body"],
		["threadTs", "subtype", "editedAt", "files"],
	);
	const checked = ChatMessageChange.parse({ kind: "chat.message", ...metadata, text: "" });
	const { text } = fields(body, ["text", "removals", "links", "suspectedInstructions"]);
	if (typeof text !== "string" || !text.isWellFormed()) throw new SlackExportError();
	return `${JSON.stringify({ id: id(row.id), ...checked, text })}\n`;
}

/** One checked JSON line for the newest version of every message stored for this account. */
export function* slackExportLines(
	source: SlackExportSource,
	account: SlackExportAccount,
): Generator<string, void, void> {
	try {
		const row = fields(account, ["userId", "accountId"]);
		const userId = id(row.userId);
		const accountId = id(row.accountId);
		let after: readonly [number, string, string] = [0, "", ""];
		let generation: number | undefined;
		for (;;) {
			const page = source.database.write((scope) => {
				const record = source.accounts.get(scope, userId, accountId);
				if (
					record?.account.channel !== "chat" ||
					// A disconnect deletes messages while this reads; a lost sign-in deletes none.
					!["active", "credential_lost"].includes(record.account.status) ||
					(generation !== undefined && record.generation !== generation)
				)
					throw new SlackExportError();
				generation = record.generation;
				return source.database.sql(scope).all<StoredMessage>(PAGE, [accountId, userId, ...after]);
			});
			for (const message of page) yield messageLine(message);
			const last = page.at(-1);
			if (!last || page.length < PAGE_MESSAGES) return;
			after = [last.generation, last.channelId, last.ts];
		}
	} catch {
		throw new SlackExportError();
	}
}

const same = (
	info: BigIntStats,
	owned: Readonly<{ dev: bigint; ino: bigint }>,
	size: number,
): boolean =>
	info.isFile() &&
	info.nlink === 1n &&
	info.dev === owned.dev &&
	info.ino === owned.ino &&
	info.size === BigInt(size);

function newFile(filename: string): string {
	const folder = path.dirname(filename);
	if (
		!path.isAbsolute(filename) ||
		path.resolve(filename) !== filename ||
		(process.platform === "win32" && filename.slice(2).includes(":")) ||
		!lstatSync(folder).isDirectory() ||
		realpathSync.native(folder) !== folder ||
		// A dangling link must not become a file somewhere else.
		lstatSync(filename, { throwIfNoEntry: false }) !== undefined
	)
		throw new SlackExportError();
	return folder;
}

/**
 * Writes a new owner-only file and removes it again after an error. A hub that is killed halfway
 * leaves a cut file under this name.
 */
export async function writeSlackExport(
	source: SlackExportSource,
	account: SlackExportAccount,
	target: SlackExportTarget,
): Promise<SlackExportResult> {
	const { filename, encrypt } = target;
	let owned: ReturnType<typeof reserveExclusiveFile> | undefined;
	let bytes = 0;
	try {
		const folder = newFile(filename);
		let messages = 0;
		let complete = false;
		const plain = async function* (): AsyncGenerator<Uint8Array, void, void> {
			for (const line of slackExportLines(source, account)) {
				messages++;
				yield Buffer.from(line);
			}
			complete = true;
		};
		owned = reserveExclusiveFile(filename);
		const file = await open(filename, "r+");
		try {
			if (!same(await file.stat({ bigint: true }), owned, 0)) throw new SlackExportError();
			let pending = Buffer.alloc(0);
			let encrypted = false;
			for await (const chunk of encrypt(plain())) {
				pending = Buffer.concat([pending, chunk]);
				if (!encrypted && pending.length < AGE_HEADER.length) continue;
				if (!encrypted && !pending.subarray(0, AGE_HEADER.length).equals(AGE_HEADER))
					throw new SlackExportError();
				encrypted = true;
				await file.writeFile(pending);
				bytes += pending.length;
				pending = Buffer.alloc(0);
			}
			if (!encrypted || !complete) throw new SlackExportError();
		} finally {
			await file.close();
		}
		flushFile(filename);
		if (!same(lstatSync(filename, { bigint: true }), owned, bytes)) throw new SlackExportError();
		flushDirectory(folder);
		return Object.freeze({ messages, bytes });
	} catch {
		if (owned) removeOwned(filename, owned);
		throw new SlackExportError();
	}
}

function removeOwned(filename: string, owned: Readonly<{ dev: bigint; ino: bigint }>): void {
	try {
		const info = lstatSync(filename, { bigint: true });
		if (!info.isFile() || info.dev !== owned.dev || info.ino !== owned.ino) return;
		unlinkSync(filename);
		flushDirectory(path.dirname(filename));
	} catch {
		// The export has already failed; the caller learns that from the error.
	}
}
