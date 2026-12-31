import type { Account } from "@draftyak/protocol/entities/account";
import type { DraftContent } from "@draftyak/protocol/entities/draft";
import type { Flag } from "@draftyak/protocol/flags";
import type { NormalizedChange } from "@draftyak/protocol/normalized-change";
import type { AuditChain } from "../../src/audit/chain.ts";
import type { DraftBinding, NativeRevision } from "../../src/drafts/revisions.ts";
import type { DeviceRegistry } from "../../src/identity/devices.ts";
import type { MasterKey } from "../../src/kernel/master-key.ts";
import type { HubStore } from "../../src/store/store.ts";
import type { MetadataAccountRef } from "../../src/sync/apply.ts";
import type { NativeParsedRecord } from "../../src/sync/parsed.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [
	{ parseMail },
	{ cleanText },
	{ NativeAccounts },
	{ NativeReplySourceStore },
	{ NativeDraftRevisions },
	{ EventLog },
	{ WorkDatabase },
	{ JobQueue },
	{ systemClock },
	{ newId },
	{ createJsonMemberDecoder, writeJsonMember },
	{ NativeMetadataStore },
	{ storeMessageTokens, tokenRows },
	{ NativeParsedStore },
	{ NativeRawStore },
] = await Promise.all([
	import("@draftyak/content"),
	import("@draftyak/content/hygiene"),
	import("../../src/accounts/records.ts"),
	import("../../src/drafts/reply-source.ts"),
	import("../../src/drafts/revisions.ts"),
	import("../../src/events/log.ts"),
	import("../../src/jobs/database.ts"),
	import("../../src/jobs/queue.ts"),
	import("../../src/kernel/clock.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/plugins/broker/blob/index.ts"),
	import("../../src/sync/apply.ts"),
	import("../../src/sync/message-tokens.ts"),
	import("../../src/sync/parsed.ts"),
	import("../../src/sync/raw-store.ts"),
]);

export interface MailboxParts {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly devices: DeviceRegistry;
	readonly key: MasterKey;
	readonly ownerUserId: string;
	/** Of the mailbox's plugin, where it matters whether that is on. */
	readonly pluginInstanceId?: string;
}
export interface ReceivedMail {
	readonly from?: string;
	readonly to?: string;
	readonly subject?: string;
	readonly headers?: readonly string[];
	readonly body?: string;
	readonly threadId?: string;
	/** An earlier message's, to receive that message once more. */
	readonly providerId?: string;
	readonly internalDate?: number;
	/** The labels in the provider's own answer with the bytes, when the hub asked for this mail. */
	readonly filedAs?: readonly string[];
}
export type EmailContent = Extract<DraftContent, { channel: "email" }>;

export const emailContent = (overrides: Partial<EmailContent> = {}): EmailContent => ({
	channel: "email",
	to: ["sender@example.invalid"],
	cc: [],
	bcc: [],
	subject: "Re: DYTEST original",
	body: "DYTEST reply",
	attachments: [],
	...overrides,
});
export const chatContent = (body = "DYTEST chat reply"): DraftContent => ({
	channel: "chat",
	threadTs: "100.200",
	broadcast: false,
	body,
});

export interface DraftOptions {
	readonly conversationId?: string | null;
	readonly accountId?: string;
	readonly author?: NativeRevision["revision"]["author"];
	readonly flags?: readonly Flag[];
}
export interface Mailbox {
	readonly database: import("../../src/jobs/database.ts").WorkDatabase;
	readonly accounts: import("../../src/accounts/records.ts").NativeAccounts;
	readonly events: import("../../src/events/log.ts").EventLog;
	readonly parsed: import("../../src/sync/parsed.ts").NativeParsedStore;
	readonly revisions: import("../../src/drafts/revisions.ts").NativeDraftRevisions;
	readonly replies: import("../../src/drafts/reply-source.ts").NativeReplySourceStore;
	readonly account: Extract<Account, { channel: "email" }>;
	receive(mail?: ReceivedMail): Promise<NativeParsedRecord>;
	create(content: DraftContent, options?: DraftOptions): NativeRevision;
	/** Marks the message as read, or gives it other labels or another thread. */
	relabel(record: NativeParsedRecord, labelIds?: readonly string[], threadId?: string): void;
	/** Drops the message's parsed row, as another date does, until it is parsed again. */
	unparse(record: NativeParsedRecord): void;
	reparse(record: NativeParsedRecord, mail?: ReceivedMail): Promise<NativeParsedRecord>;
	/** The stored message as the hub reads it now. */
	read(record: NativeParsedRecord): NativeParsedRecord | undefined;
	/** As the owner's change of the mode does it: every text has to be read again after it. */
	changeMode(mode: Account["mode"]): void;
	/** The provider reports the message as deleted. */
	remove(record: NativeParsedRecord): void;
	/** A reply to a received message, linked to it by the hub's own store. */
	answer(record: NativeParsedRecord, content?: DraftContent): NativeRevision;
	append(
		current: NativeRevision,
		content: DraftContent,
		options?: Pick<DraftOptions, "author" | "flags">,
	): NativeRevision;
	/** Pauses and resumes the account, which raises its generation as a new sign-in does. */
	resume(): void;
	/** Begins a new, empty copy of the mailbox, as earlier versions of the hub did after a change. */
	startOver(): void;
	destroy(): void;
}

/** One mailbox with the hub's own stores: received mail, replies to it and their drafts. */
export function mailbox(
	parts: MailboxParts,
	address = "dytest-owner@example.invalid",
	mode: Account["mode"] = "full",
): Mailbox {
	const { store, audit, devices, key, ownerUserId, pluginInstanceId = newId() } = parts;
	const database = new WorkDatabase(store);
	const events = new EventLog(database, systemClock.wallMs);
	const accounts = new NativeAccounts(database, events, audit, systemClock.wallMs);
	const jobs = new JobQueue(database, events, systemClock);
	const metadata = new NativeMetadataStore(database, accounts, devices, jobs, events, systemClock);
	const raw = new NativeRawStore(database, accounts, devices, systemClock);
	const parsed = new NativeParsedStore(database, accounts, devices, jobs, metadata, raw);
	const revisions = new NativeDraftRevisions(store, audit, key, systemClock);
	const replies = new NativeReplySourceStore(database, store, revisions, parsed, key);
	const account: Mailbox["account"] = {
		channel: "email",
		id: newId(),
		userId: ownerUserId,
		alias: "dytest-mailbox",
		mode,
		status: "active",
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: 1000,
		pluginInstanceId,
		address,
	};
	database.write((scope) => accounts.create(scope, account));
	let ref: MetadataAccountRef = Object.freeze({
		accountId: account.id,
		generation: 1,
		pluginInstanceId: account.pluginInstanceId,
		ownerEpoch: store.read((sql) => devices.state(sql).epoch),
		mode: account.mode,
	});
	const lease = (refId: string) =>
		database.write((scope) => {
			const id = newId();
			jobs.enqueue(scope, { id, accountId: account.id, ownerId: ownerUserId, kind: "sync", refId });
			const claimed = jobs.claim(scope, account.id, id);
			if (!claimed) throw new Error("DYTEST mailbox job not claimed");
			return claimed;
		});
	const apply = (changes: readonly NormalizedChange[]): void => {
		const current = database.write((scope) => metadata.checkpoint(scope, ref));
		const handle = lease(newId());
		database.write((scope) =>
			metadata.applyPage(scope, handle, {
				...ref,
				expectedCursor: current.cursor,
				expectedRevision: current.revision,
				cursor: `DYTEST-mailbox-${current.revision + 1}`,
				changes,
			}),
		);
	};
	const parse = async (
		messageId: string,
		providerId: string,
		mail: ReceivedMail,
	): Promise<NativeParsedRecord> => {
		const bytes = mailBytes(mail),
			{ filedAs: labelIds } = mail;
		const writer = database.write((scope) => raw.begin(scope, ref));
		const decoder = createJsonMemberDecoder("raw");
		const document = new TextEncoder().encode(
			JSON.stringify({
				...(labelIds && { id: providerId, labelIds }),
				raw: Buffer.from(bytes).toString("base64url"),
			}),
		);
		async function* entity(): AsyncGenerator<Uint8Array> {
			decoder.countCompressed(document.byteLength);
			yield document;
		}
		const { signal } = new AbortController();
		const blob = await writeJsonMember(decoder, entity(), writer, signal, providerId);
		const handle = lease(messageId);
		const source = database.write((scope) => parsed.capture(scope, handle, ref, messageId, blob));
		for (let pass = 0; pass < 2; pass++)
			for (let offset: number | null = 0; offset !== null; ) {
				const at: number = offset;
				offset = database.write((scope) => parsed.readSource(scope, source, at)).nextOffset;
			}
		const result = await parseMail(bytes, { provider: "generic", ownerAddresses: [address] });
		return database.write((scope) => parsed.commit(scope, source, result));
	};
	const mailBytes = ({ from, to, subject, headers = [], body }: ReceivedMail) =>
		new TextEncoder().encode(
			[
				`From: ${from ?? "Sender <sender@example.invalid>"}`,
				`To: ${to ?? address}`,
				`Subject: ${subject ?? "DYTEST original"}`,
				...headers,
				"Content-Type: text/plain; charset=UTF-8",
				"",
				body ?? "DYTEST original",
			].join("\r\n"),
		);
	const change = (
		providerId: string,
		threadId: string,
		labelIds: readonly string[],
		internalDate = 990_000,
	) => ({
		kind: "email.message" as const,
		providerId,
		threadId,
		internalDate,
		labelIds: [...labelIds],
		sizeBytes: 123,
	});
	const receive = async (mail: ReceivedMail = {}): Promise<NativeParsedRecord> => {
		const {
			providerId = `DYTEST-${newId()}`,
			threadId = `DYTEST-thread-${newId()}`,
			internalDate,
		} = mail;
		apply([change(providerId, threadId, ["INBOX", "UNREAD"], internalDate)]);
		const row = store.read((sql) =>
			sql.get<{ id: string }>(
				"SELECT id FROM main.content_messages WHERE account_id=? AND provider_id=? ORDER BY generation DESC",
				[account.id, providerId],
			),
		);
		if (!row) throw new Error("DYTEST mailbox message missing");
		return parse(row.id, providerId, mail);
	};
	const create = (
		content: DraftContent,
		{ conversationId = null, flags = [], author, accountId = account.id }: DraftOptions = {},
	): NativeRevision =>
		store.write((tx) =>
			revisions.createInTransaction(tx, {
				draftId: newId(),
				accountId,
				conversationId,
				channel: content.channel,
				author: author ?? { kind: "owner", id: ownerUserId },
				content,
				flags,
			}),
		);
	return {
		database,
		accounts,
		events,
		parsed,
		revisions,
		replies,
		account,
		receive,
		create,
		relabel(record, labelIds = ["INBOX"], threadId = record.threadId): void {
			apply([change(record.providerId, threadId, labelIds)]);
		},
		unparse(record): void {
			store.write((tx) =>
				tx.run("DELETE FROM main.content_parsed_messages WHERE message_id=?", [record.messageId]),
			);
		},
		reparse: (record, mail = {}) => parse(record.messageId, record.providerId, mail),
		read: (record) => database.write((scope) => parsed.read(scope, ref, record.messageId)),
		changeMode(next): void {
			const { generation } = database.write((scope) =>
				accounts.replace(scope, { ...account, mode: next }, ref.generation),
			);
			ref = Object.freeze({ ...ref, generation, mode: next });
		},
		remove(record): void {
			apply([{ kind: "email.deleted", providerId: record.providerId }]);
		},
		answer(record, content = emailContent()): NativeRevision {
			const bound: DraftBinding = {
				draftId: newId(),
				accountId: account.id,
				conversationId: record.conversationId,
				channel: "email",
			};
			database.write((scope) =>
				replies.create(
					scope,
					{ ...bound, author: { kind: "owner", id: ownerUserId }, content, flags: [] },
					{ account: ref, messageId: record.messageId },
				),
			);
			return store.write((tx) => revisions.currentInTransaction(tx, bound));
		},
		append(current, content, { author, flags = [] } = {}): NativeRevision {
			const next = {
				...bindingOf(current),
				expectedRev: current.revision.rev,
				author: author ?? ({ kind: "owner", id: ownerUserId } as const),
				flags,
			};
			return store.write((tx) =>
				next.author.kind === "ai"
					? revisions.appendModelBodyInTransaction(tx, { ...next, body: content.body })
					: revisions.appendInTransaction(tx, { ...next, content }),
			);
		},
		resume(): void {
			for (const status of ["paused", "active"] as const) {
				const { generation } = ref;
				database.write((scope) => accounts.replace(scope, { ...account, status }, generation));
				ref = Object.freeze({ ...ref, generation: generation + 1 });
			}
		},
		startOver(): void {
			store.write((tx) =>
				tx.run(
					`INSERT INTO main.content_checkpoints(account_id,generation,user_id,plugin_instance_id,mode,cursor,revision)
 SELECT account_id,?,user_id,plugin_instance_id,?,cursor,revision FROM main.content_checkpoints
 WHERE account_id=? ORDER BY generation DESC LIMIT 1`,
					[ref.generation, ref.mode, account.id],
				),
			);
		},
		destroy(): void {
			replies.destroy();
			revisions.destroy();
		},
	};
}
export function bindingOf(current: NativeRevision): DraftBinding {
	const { id: draftId, accountId, conversationId } = current.draft;
	return { draftId, accountId, conversationId, channel: current.channel };
}

/** A chat message of another conversation, stored in the shape that the chat store writes. */
export function storeChatMessage(store: HubStore, userId: string, text: string): string {
	const [id, accountId, thread] = [newId(), newId(), newId()];
	const body = cleanText(text);
	const payload = JSON.stringify({
		channelId: "C1",
		ts: "1.1",
		sentAt: 1,
		author: { kind: "user", id: "U1" },
		body,
	});
	store.write((tx) => {
		tx.run(
			"INSERT INTO main.chatcontent_threads(id,account_id,generation,user_id,channel_id,thread_ts,revision) VALUES(?,?,1,?,'C1','1.1',1)",
			[thread, accountId, userId],
		);
		tx.run(
			"INSERT INTO main.chatcontent_messages(id,account_id,generation,user_id,channel_id,ts,thread_ts,conversation_id,sent_at,deleted,payload_json,payload_sha256) VALUES(?,?,1,?,'C1','1.1','1.1',?,1,0,?,?)",
			[id, accountId, userId, thread, payload, "0".repeat(64)],
		);
		storeMessageTokens(tx, "chat", id, tokenRows(body.text));
	});
	return thread;
}
