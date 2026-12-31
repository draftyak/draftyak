import { createHash } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { types } from "node:util";
import { MboxError, type MboxMessage, writeMbox } from "@draftyak/mime";
import { canonicalize } from "@draftyak/protocol/jcs";
import { NativeAccounts } from "../../../accounts/records.ts";
import { AuditChain } from "../../../audit/chain.ts";
import { DeviceRegistry } from "../../../identity/devices.ts";
import { WorkDatabase, type WorkScope } from "../../../jobs/database.ts";
import { fields, id, integer } from "../../../jobs/values.ts";
import type { Clock } from "../../../kernel/clock.ts";
import { newId } from "../../../kernel/ids.ts";
import type { SqlTransaction } from "../../../store/store.ts";
import { keepsMail, type MetadataAccountRef } from "../../../sync/account-ref.ts";
import { type NativeMessageMetadata, NativeMetadataStore } from "../../../sync/apply.ts";
import { NativeRawStore, type RawContentSlice } from "../../../sync/raw-store.ts";
import { GMAIL_BODY_PAGE, type GmailBodyIndex, gmailBodyPage } from "../body-index.ts";
import { ageRecipientKey } from "./age.ts";
import { EncryptedExportFile } from "./files.ts";

export const GMAIL_EXPORT_MAX_BODIES = 10_000;
export const GMAIL_EXPORT_MAX_MESSAGES = 1_000_000;
/** For each of the two files, before encryption. */
export const GMAIL_EXPORT_MAX_BYTES = 1_073_741_824;
const PAGE = 50;
const SLICES = 16;
const LAST_MBOX_TIME = 253_402_300_799_999;
// The stored mail carries no envelope sender, and its From line is the sender's own claim.
const ENVELOPE_SENDER = "unknown@draftyak.invalid";

/**
 * The owner's approval of one export: which account state, which recipient and which folder. The
 * admin operation that issues it checks itself in assertCurrent, inside every read of this export.
 */
export interface GmailExportGrant {
	readonly account: MetadataAccountRef;
	/** A native age recipient, "age1...". Only its owner's identity file opens the export. */
	readonly recipient: string;
	/** An existing folder that no other user of the machine can write to. */
	readonly folder: string;
	/** Throws once the approval is used up, expired or withdrawn. */
	readonly assertCurrent: (sql: SqlTransaction) => void;
}
export interface GmailExportLimits {
	readonly maxMessages?: number;
	readonly maxBodies?: number;
	readonly maxBytes?: number;
}
export interface GmailExportOptions {
	readonly database: WorkDatabase;
	readonly accounts: NativeAccounts;
	readonly registry: DeviceRegistry;
	readonly metadata: NativeMetadataStore;
	readonly raw: NativeRawStore;
	readonly audit: AuditChain;
	readonly clock: Clock;
	readonly bodies: GmailBodyIndex;
	readonly limits?: GmailExportLimits;
}
export interface GmailExportResult {
	readonly exportId: string;
	readonly messages: number;
	/** Messages whose body is stored here; Gmail alone has the others, and they are listed without one. */
	readonly bodies: number;
	/** Messages whose stored body is damaged. The metadata names each, and the mbox leaves it out. */
	readonly unreadable: number;
	readonly files: readonly { readonly name: string; readonly bytes: number }[];
}
export type GmailExportErrorCode =
	| "GMAIL_EXPORT_RECIPIENT"
	| "GMAIL_EXPORT_FOLDER"
	| "GMAIL_EXPORT_LIMIT"
	| "GMAIL_EXPORT_CANCELLED"
	| "GMAIL_EXPORT_UNAVAILABLE";
export class GmailExportError extends Error {
	readonly code: GmailExportErrorCode;
	/** An encrypted file of this export may still be in the folder; close() tries to remove it again. */
	readonly cleanupPending: boolean;
	constructor(code: GmailExportErrorCode, cleanupPending: boolean = false) {
		super("Gmail export unavailable");
		this.name = "GmailExportError";
		this.code = code;
		this.cleanupPending = cleanupPending;
	}
}
interface Current {
	readonly scope: WorkScope;
	readonly sql: SqlTransaction;
	readonly userId: string;
	readonly address: string;
}
interface Entry {
	readonly message: NativeMessageMetadata;
	/** The raw object of its stored body, if there is one. */
	readonly rawRef: string | undefined;
}
const STORED =
	"SELECT account_id AS accountId,user_id AS userId FROM main.rawcontent_objects WHERE id=? AND state='committed'";
const write = WorkDatabase.prototype.write;
const sqlFor = WorkDatabase.prototype.sql;
const getAccount = NativeAccounts.prototype.get;
const registryState = DeviceRegistry.prototype.state;
const readMessages = NativeMetadataStore.prototype.keptMessages;
const readRaw = NativeRawStore.prototype.readKept;
const appendAudit = AuditChain.prototype.append;
const exporting = new WeakSet<WorkDatabase>();

function refuse(code: GmailExportErrorCode = "GMAIL_EXPORT_UNAVAILABLE"): never {
	throw new GmailExportError(code);
}
const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
function accountRef(raw: unknown): MetadataAccountRef {
	const value = fields(raw, ["accountId", "generation", "pluginInstanceId", "ownerEpoch", "mode"]);
	if (value.mode !== "full" && value.mode !== "read_only") refuse();
	return Object.freeze({
		accountId: id(value.accountId),
		generation: integer(value.generation, 1),
		pluginInstanceId: id(value.pluginInstanceId),
		ownerEpoch: integer(value.ownerEpoch),
		mode: value.mode,
	});
}
function failure(error: unknown, stopped: boolean): GmailExportErrorCode {
	if (stopped) return "GMAIL_EXPORT_CANCELLED";
	if (error instanceof GmailExportError) return error.code;
	if (
		error instanceof MboxError &&
		["MESSAGE_TOO_LARGE", "TOO_MANY_MESSAGES", "OUTPUT_TOO_LARGE"].includes(error.code)
	)
		return "GMAIL_EXPORT_LIMIT";
	return "GMAIL_EXPORT_UNAVAILABLE";
}

/**
 * One export of the mail that is stored here, into two age-encrypted files: every readable body as
 * mbox and every message's metadata as JSON lines. Nothing is fetched, and no plaintext reaches a
 * disk. The caller keeps the store open until close() resolves.
 */
export class GmailMailboxExport {
	readonly #database: WorkDatabase;
	readonly #accounts: NativeAccounts;
	readonly #registry: DeviceRegistry;
	readonly #content: NativeMetadataStore;
	readonly #raw: NativeRawStore;
	readonly #audit: AuditChain;
	readonly #clock: Clock;
	readonly #bodies: GmailBodyIndex;
	readonly #limits: Required<GmailExportLimits>;
	readonly #account: MetadataAccountRef;
	readonly #assertCurrent: GmailExportGrant["assertCurrent"];
	readonly #exportId: string = newId();
	readonly #mbox: EncryptedExportFile;
	readonly #metadata: EncryptedExportFile;
	readonly #closing: AbortController = new AbortController();
	#stop: AbortSignal = this.#closing.signal;
	#running: Promise<GmailExportResult> | undefined;
	#startedFor: string | undefined;
	#messages = 0;
	#stored = 0;
	#unreadable = 0;
	#metadataBytes = 0;
	constructor(options: GmailExportOptions, grant: GmailExportGrant) {
		try {
			const row = fields(
					options,
					["database", "accounts", "registry", "metadata", "raw", "audit", "clock", "bodies"],
					["limits"],
				),
				limits = fields(row.limits ?? {}, [], ["maxMessages", "maxBodies", "maxBytes"]),
				approved = fields(grant, ["account", "recipient", "folder", "assertCurrent"]);
			this.#database = row.database as WorkDatabase;
			this.#accounts = row.accounts as NativeAccounts;
			this.#registry = row.registry as DeviceRegistry;
			this.#content = row.metadata as NativeMetadataStore;
			this.#raw = row.raw as NativeRawStore;
			this.#audit = row.audit as AuditChain;
			this.#clock = row.clock as Clock;
			this.#bodies = row.bodies as GmailBodyIndex;
			this.#limits = {
				maxMessages: integer(
					limits.maxMessages ?? GMAIL_EXPORT_MAX_MESSAGES,
					1,
					GMAIL_EXPORT_MAX_MESSAGES,
				),
				maxBodies: integer(limits.maxBodies ?? GMAIL_EXPORT_MAX_BODIES, 1, GMAIL_EXPORT_MAX_BODIES),
				maxBytes: integer(limits.maxBytes ?? GMAIL_EXPORT_MAX_BYTES, 1, GMAIL_EXPORT_MAX_BYTES),
			};
			this.#account = accountRef(approved.account);
			if (
				typeof approved.assertCurrent !== "function" ||
				types.isProxy(approved.assertCurrent) ||
				types.isAsyncFunction(approved.assertCurrent)
			)
				refuse();
			this.#assertCurrent = approved.assertCurrent as GmailExportGrant["assertCurrent"];
			const key = ageRecipientKey(approved.recipient);
			if (!key) refuse("GMAIL_EXPORT_RECIPIENT");
			const name = `gmail-export-${this.#exportId.toLowerCase()}`;
			try {
				const folder = approved.folder as string;
				this.#mbox = new EncryptedExportFile(folder, `${name}.mbox.age`, key);
				this.#metadata = new EncryptedExportFile(folder, `${name}.jsonl.age`, key);
			} catch {
				refuse("GMAIL_EXPORT_FOLDER");
			}
		} catch (error) {
			throw error instanceof GmailExportError
				? error
				: new GmailExportError("GMAIL_EXPORT_UNAVAILABLE");
		}
	}
	/** One short transaction, refused unless the approval and the account are exactly as they were. */
	#transaction<T>(work: (current: Current) => T): T {
		if (this.#stop.aborted) refuse("GMAIL_EXPORT_CANCELLED");
		return write.call(this.#database, (scope: WorkScope) => {
			const sql = sqlFor.call(this.#database, scope),
				ref = this.#account;
			if ((this.#assertCurrent(sql) as unknown) !== undefined) refuse();
			const state = registryState.call(this.#registry, sql);
			if (!state.bootstrapDone || state.ownerUserId === null || state.epoch !== ref.ownerEpoch)
				refuse();
			const record = getAccount.call(this.#accounts, scope, state.ownerUserId, ref.accountId);
			if (
				!record ||
				record.generation !== ref.generation ||
				record.account.channel !== "email" ||
				!keepsMail(record.account, integer(this.#clock.wallMs())) ||
				record.account.mode !== ref.mode ||
				record.account.pluginInstanceId !== ref.pluginInstanceId
			)
				refuse();
			return work({ scope, sql, userId: state.ownerUserId, address: record.account.address });
		}) as T;
	}
	#record(sql: SqlTransaction, user: string, action: string): void {
		appendAudit.call(this.#audit, sql, {
			id: newId(),
			at: integer(this.#clock.wallMs()),
			action,
			actor: { kind: "hub", id: null },
			refs: { account: this.#account.accountId, export: this.#exportId, user },
		});
	}
	async #describe(value: Parameters<typeof canonicalize>[0]): Promise<void> {
		const bytes = Buffer.from(`${canonicalize(value)}\n`);
		try {
			this.#metadataBytes += bytes.length;
			if (this.#metadataBytes > this.#limits.maxBytes) refuse("GMAIL_EXPORT_LIMIT");
			await this.#metadata.write(bytes);
		} finally {
			bytes.fill(0);
		}
	}
	/** The next messages in id order. */
	#page(afterId: string | null): readonly Entry[] {
		return this.#transaction(({ scope, sql, userId }) => {
			const messages = readMessages.call(this.#content, scope, this.#account, afterId, PAGE),
				last = messages.at(-1)?.id,
				mailbox = { accountId: this.#account.accountId, userId },
				refs = new Map<string, string>();
			for (let from = afterId; last !== undefined; ) {
				const stored = gmailBodyPage(sql, mailbox, this.#bodies, from);
				for (const body of stored) refs.set(body.messageId, body.rawRef);
				from = stored.at(-1)?.messageId ?? last;
				if (from >= last || stored.length < GMAIL_BODY_PAGE) break;
			}
			return messages.map((message) => ({ message, rawRef: refs.get(message.id) }));
		});
	}
	/** The whole body, or whether it was deleted after its page was read or its bytes are damaged. */
	async #body(rawRef: string): Promise<Buffer | "deleted" | "unreadable"> {
		const parts: Uint8Array[] = [];
		let offset: number | null = 0,
			total = 0,
			sha256 = "",
			// What fails meanwhile are the stored bytes, and not the approval or the account.
			reading = false;
		try {
			while (offset !== null) {
				const from: number = offset;
				const next = this.#transaction(({ scope, sql, userId }) => {
					const body = sql.get<{ accountId: string; userId: string }>(STORED, [rawRef]);
					if (!body) return undefined;
					if (body.accountId !== this.#account.accountId || body.userId !== userId) refuse();
					let at: number | null = from;
					reading = true;
					for (let slices = 0; at !== null && slices < SLICES; slices++) {
						const slice: RawContentSlice = readRaw.call(
							this.#raw,
							scope,
							this.#account,
							{ ref: rawRef },
							at,
						);
						parts.push(slice.bytes);
						if (at > 0 && (slice.totalBytes !== total || slice.sha256 !== sha256)) refuse();
						total = slice.totalBytes;
						sha256 = slice.sha256;
						at = slice.nextOffset;
					}
					reading = false;
					return at;
				});
				if (next === undefined) return "deleted";
				offset = next;
				await nextTurn();
			}
			reading = true;
			const bytes = Buffer.concat(parts);
			if (bytes.length !== total || digest(bytes) !== sha256) {
				bytes.fill(0);
				refuse();
			}
			return bytes;
		} catch (error) {
			if (!reading) throw error;
			return this.#transaction(({ sql }) => (sql.get(STORED, [rawRef]) ? "unreadable" : "deleted"));
		} finally {
			for (const part of parts) part.fill(0);
		}
	}
	/** Writes every message's metadata line and hands the stored bodies to the mbox writer. */
	async *#mail(): AsyncGenerator<MboxMessage, void, undefined> {
		for (let afterId: string | null = null; ; ) {
			const page = this.#page(afterId);
			for (const { message, rawRef } of page) {
				if (++this.#messages > this.#limits.maxMessages) refuse("GMAIL_EXPORT_LIMIT");
				const body = rawRef === undefined ? null : await this.#body(rawRef),
					raw = typeof body === "string" ? null : body;
				if (body === "unreadable") this.#unreadable++;
				try {
					if (raw && ++this.#stored > this.#limits.maxBodies) refuse("GMAIL_EXPORT_LIMIT");
					await this.#describe({
						v: 1,
						kind: "message",
						messageId: message.id,
						conversationId: message.conversationId,
						providerMessageId: message.providerId,
						providerThreadId: message.threadId,
						receivedAtMs: message.internalDate,
						labelIds: [...message.labelIds],
						sizeBytes: message.sizeBytes,
						mboxRecord: raw ? this.#stored : null,
						rawBytes: raw ? raw.length : null,
						rawSha256: raw ? digest(raw) : null,
						...(body === "unreadable" && { unreadable: true }),
					});
					if (raw)
						yield {
							raw,
							envelopeFrom: ENVELOPE_SENDER,
							receivedAtMs: Math.min(message.internalDate, LAST_MBOX_TIME),
						};
				} finally {
					raw?.fill(0);
				}
			}
			if (page.length < PAGE) return;
			afterId = page.at(-1)?.message.id ?? null;
			await nextTurn();
		}
	}
	async #write(): Promise<void> {
		const mail = this.#mail();
		try {
			const mbox = writeMbox(mail, {
				signal: this.#stop,
				maxMessages: this.#limits.maxBodies,
				maxOutputBytes: this.#limits.maxBytes,
			});
			for await (const chunk of mbox) {
				await this.#mbox.write(chunk);
				chunk.fill(0);
			}
		} finally {
			// After an abort the writer no longer waits for its source, and the files are closed next.
			await mail.return(undefined);
		}
	}
	async #export(): Promise<GmailExportResult> {
		const { userId, address } = this.#transaction(({ sql, userId, address }) => {
			this.#record(sql, userId, "gmail.export.started");
			return { userId, address };
		});
		this.#startedFor = userId;
		try {
			await this.#mbox.open();
			await this.#metadata.open();
		} catch {
			refuse("GMAIL_EXPORT_FOLDER");
		}
		await this.#describe({
			v: 1,
			kind: "gmail.export",
			exportId: this.#exportId,
			accountId: this.#account.accountId,
			userId,
			address,
			startedAtMs: integer(this.#clock.wallMs()),
			format: "mboxrd",
			untrusted: true,
		});
		await this.#write();
		await this.#describe({
			v: 1,
			kind: "complete",
			messages: this.#messages,
			mboxRecords: this.#stored,
			unreadable: this.#unreadable,
		});
		await this.#mbox.finish();
		await this.#metadata.finish();
		this.#transaction(() => undefined);
		this.#mbox.publish();
		this.#metadata.publish();
		this.#transaction(({ sql, userId }) => {
			this.#mbox.check();
			this.#metadata.check();
			this.#record(sql, userId, "gmail.export.completed");
		});
		this.#mbox.keep();
		this.#metadata.keep();
		return Object.freeze({
			exportId: this.#exportId,
			messages: this.#messages,
			bodies: this.#stored,
			unreadable: this.#unreadable,
			files: Object.freeze(
				[this.#mbox, this.#metadata].map(({ name, size }) => Object.freeze({ name, bytes: size })),
			),
		});
	}
	async #closeFiles(): Promise<void> {
		const closed = await Promise.allSettled([this.#mbox.close(), this.#metadata.close()]);
		if (closed.some((result) => result.status === "rejected"))
			throw new GmailExportError("GMAIL_EXPORT_UNAVAILABLE", true);
	}
	async #run(signal: AbortSignal): Promise<GmailExportResult> {
		let held = false;
		try {
			this.#stop = AbortSignal.any([signal, this.#closing.signal]);
			if (exporting.has(this.#database)) refuse();
			exporting.add(this.#database);
			held = true;
			return await this.#export();
		} catch (error) {
			const code = failure(error, this.#stop.aborted);
			const cleanupPending = await this.#closeFiles().then(
				() => false,
				() => true,
			);
			this.#recordFailure();
			throw new GmailExportError(code, cleanupPending);
		} finally {
			if (held) exporting.delete(this.#database);
		}
	}
	#recordFailure(): void {
		const userId = this.#startedFor;
		if (userId === undefined) return;
		try {
			write.call(this.#database, (scope: WorkScope) =>
				this.#record(sqlFor.call(this.#database, scope), userId, "gmail.export.failed"),
			);
		} catch {
			/* The start stays on record without an end. */
		}
	}
	/** Runs once. When it rejects, no file of this export is left unless the error says so. */
	run(signal: AbortSignal): Promise<GmailExportResult> {
		if (this.#running || this.#closing.signal.aborted)
			return Promise.reject(new GmailExportError("GMAIL_EXPORT_UNAVAILABLE"));
		this.#running = this.#run(signal);
		return this.#running;
	}
	/** Stops a running export and settles its files. After a failure it can be called again. */
	async close(): Promise<void> {
		this.#closing.abort();
		await this.#running?.catch(() => {});
		await this.#closeFiles();
	}
}
