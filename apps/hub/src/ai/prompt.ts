import { buildDraftRequest, type DraftPromptInput, type PreparedDraft } from "@draftyak/content";
import { buildChatDraftRequest } from "@draftyak/content/chat-prompt";
import type { DraftRequest } from "@draftyak/protocol/ai-provider-v1";
import type { DraftContent } from "@draftyak/protocol/entities/draft";
import { jcsSha256 } from "@draftyak/protocol/hash";
import { NativeAccounts } from "../accounts/records.ts";
import { Authorizer } from "../authz/authorizer.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { NativeReplySourceStore } from "../drafts/reply-source.ts";
import {
	captureDraftBinding,
	captureDraftData,
	type DraftBinding,
	immutableDraftData,
	NativeDraftRevisions,
	type NativeRevision,
} from "../drafts/revisions.ts";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import { fields, integer } from "../jobs/values.ts";
import type { SqlTransaction } from "../store/store.ts";
import { NativeChatStore } from "../sync/chat-store.ts";
import type { NativeParsedRecord } from "../sync/parsed.ts";
import { NativeThreadReader } from "../sync/thread.ts";
import { DraftingError, draftingError } from "./errors.ts";

export interface DraftPromptSelection {
	readonly binding: DraftBinding;
	readonly expectedRev: number;
	readonly threadId: string;
	readonly model: string;
	readonly owner?: DraftPromptInput["owner"];
}
export interface ChatDraftPromptSelection {
	readonly binding: DraftBinding;
	readonly expectedRev: number;
	readonly channelId: string;
	readonly threadTs: string;
	readonly model: string;
	readonly owner?: DraftPromptInput["owner"];
}

export function draftRepairRequest(request: DraftRequest): DraftRequest {
	// Problem text is plugin-controlled even when it matches the protocol's syntax. Keep the
	// repair fixed; no rejected response, error or problem string becomes trusted instructions.
	return Object.freeze({
		...request,
		prompt: `${request.prompt}\n\nThe previous response did not match DraftOutputV1. Return only one JSON object with body, ownerNotes, needsOwnerInput, suspectedInstructions and contextRefs, using the original schema and limits.`,
	});
}
declare const promptCapture: unique symbol;
export interface DraftPromptCapture {
	readonly [promptCapture]: true;
}
export interface DraftPromptData {
	readonly binding: DraftBinding;
	readonly expectedRev: number;
	readonly ownerId: string;
	readonly peer: NativeDevicePeer;
	readonly prepared: PreparedDraft;
	/** The hub's own check found instructions in a message of the thread. */
	readonly suspectedInstructions: boolean;
}
interface Captured {
	readonly owner: NativeDraftPrompts;
	readonly peer: NativeDevicePeer;
	readonly binding: DraftBinding;
	readonly expectedRev: number;
	readonly selection:
		| { readonly channel: "email"; readonly threadId: string; readonly answeredId: string }
		| { readonly channel: "chat"; readonly channelId: string; readonly threadTs: string };
	readonly deviceId: string;
	readonly ownerId: string;
	readonly epoch: number;
	readonly fingerprint: string;
	readonly prepared: PreparedDraft;
	readonly suspectedInstructions: boolean;
}
const captures = new WeakMap<DraftPromptCapture, Captured>();
const sqlFor = WorkDatabase.prototype.sql;
const current = NativeDraftRevisions.prototype.currentInTransaction;
const accountFor = NativeAccounts.prototype.get;
const accountInTransaction = NativeAccounts.prototype.getInTransaction;
const requirePeer = Authorizer.prototype.requirePeerDevice;
const answeredFor = NativeReplySourceStore.prototype.answeredIdInTransaction;
const threadFor = NativeThreadReader.prototype.read;
const gapFor = NativeThreadReader.prototype.gap;
const chatFor = NativeChatStore.prototype.readThread;

/** Oldest first: the prompt drops the oldest messages of a long thread, not the first ones stored. */
function inOrder(messages: readonly NativeParsedRecord[]): NativeParsedRecord[] {
	return [...messages].sort(
		(a, b) => a.internalDate - b.internalDate || (a.messageId < b.messageId ? -1 : 1),
	);
}

/**
 * What a model may read for a reply. It can repeat anything it was shown, so mail stays out that
 * nobody the reply goes to has sent or got, such as a word aside to a colleague in the same thread.
 * The mail that is answered is always there.
 */
function knownToRecipients(
	messages: readonly NativeParsedRecord[],
	content: DraftContent,
	ownAddress: string,
	answeredId: string,
): readonly NativeParsedRecord[] {
	if (content.channel !== "email") throw new DraftingError();
	const everyone = [...content.to, ...content.cc, ...content.bcc].map((one) => one.toLowerCase());
	const others = new Set(everyone.filter((address) => address !== ownAddress.toLowerCase()));
	// A note to oneself tells nobody anything.
	if (everyone.length > 0 && others.size === 0) return messages;
	return messages.filter(
		({ messageId, mail: { from, replyTo, to, cc, bcc } }) =>
			messageId === answeredId ||
			[from, replyTo, to, cc, bcc].flat().some(({ address }) => others.has(address.toLowerCase())),
	);
}

/** Captures parsed native data in an issued synchronous transaction, never an HTML re-clean. */
export class NativeDraftPrompts {
	readonly #database: WorkDatabase;
	readonly #authorizer: Authorizer;
	readonly #accounts: NativeAccounts;
	readonly #revisions: NativeDraftRevisions;
	readonly #threads: NativeThreadReader | undefined;
	readonly #chat: NativeChatStore | undefined;
	constructor(
		database: WorkDatabase,
		authorizer: Authorizer,
		accounts: NativeAccounts,
		revisions: NativeDraftRevisions,
		threads?: NativeThreadReader,
		chat?: NativeChatStore,
	) {
		this.#database = database;
		this.#authorizer = authorizer;
		this.#accounts = accounts;
		this.#revisions = revisions;
		this.#threads = threads;
		this.#chat = chat;
	}

	assertDatabase(database: WorkDatabase): void {
		if (database !== this.#database) throw new DraftingError();
	}

	#read(
		scope: WorkScope,
		peer: NativeDevicePeer,
		binding: DraftBinding,
		threadId: string,
		answered: (sql: SqlTransaction) => string,
	) {
		if (!this.#threads) throw new DraftingError();
		const sql = sqlFor.call(this.#database, scope);
		const grant = requirePeer.call(this.#authorizer, sql, peer, "draft");
		const record = accountFor.call(this.#accounts, scope, grant.ownerUserId, binding.accountId);
		if (
			!record ||
			record.account.userId !== grant.ownerUserId ||
			record.account.status !== "active" ||
			record.account.channel !== binding.channel ||
			binding.conversationId === null
		)
			throw new DraftingError();
		const revision = current.call(this.#revisions, sql, binding);
		if (revision.draft.state !== "open" || revision.lockId !== null) throw new DraftingError();
		const answeredId = answered(sql);
		const thread = threadFor.call(
			this.#threads,
			scope,
			{
				accountId: record.account.id,
				generation: record.generation,
				pluginInstanceId: record.account.pluginInstanceId,
				ownerEpoch: grant.epoch,
				mode: record.account.mode,
			},
			threadId,
			null,
			undefined,
			answeredId,
		);
		// A bounded page is not proof of complete provider history. Refuse a truncated local
		// projection rather than silently drafting from the first page of a different context.
		if (thread.nextAfterId !== null) throw new DraftingError("THREAD_INCOMPLETE");
		if (thread.messages.some((message) => message.conversationId !== binding.conversationId))
			throw new DraftingError();
		// A stored message without a text would be missing just as silently.
		const gap = gapFor.call(this.#threads, scope, thread, binding.conversationId, answeredId);
		if (gap === "unreadable" || thread.messages.some(({ mail }) => mail.bodyRefusal))
			throw new DraftingError("THREAD_UNREADABLE");
		if (gap === "waiting") throw new DraftingError("THREAD_INCOMPLETE");
		if (thread.messages.length === 0) throw new DraftingError();
		return {
			grant,
			record,
			revision,
			thread,
			answeredId,
			fingerprint: jcsSha256({
				account: record,
				thread,
				revision: revision.revision.contentSha256,
				flags: revision.flagsHash,
				authors: revision.authors,
				rev: revision.draft.rev,
			}),
		};
	}

	#readChat(
		scope: WorkScope,
		peer: NativeDevicePeer,
		binding: DraftBinding,
		channelId: string,
		threadTs: string,
	) {
		if (!this.#chat || binding.channel !== "chat" || binding.conversationId === null)
			throw new DraftingError();
		const sql = sqlFor.call(this.#database, scope);
		const before = requirePeer.call(this.#authorizer, sql, peer, "draft");
		const record = accountInTransaction.call(
			this.#accounts,
			sql,
			before.ownerUserId,
			binding.accountId,
		);
		if (
			record?.account.channel !== "chat" ||
			record.account.status !== "active" ||
			record.account.userId !== before.ownerUserId
		)
			throw new DraftingError();
		const revision = current.call(this.#revisions, sql, binding);
		if (revision.draft.state !== "open" || revision.lockId !== null) throw new DraftingError();
		const thread = chatFor.call(
			this.#chat,
			scope,
			{
				accountId: record.account.id,
				generation: record.generation,
				pluginInstanceId: record.account.pluginInstanceId,
				ownerEpoch: before.epoch,
				mode: record.account.mode,
			},
			{ channelId, threadTs },
		);
		// The current producer ALWAYS reports unknown provider-history coverage. Its
		// available rows are DATA, not evidence of complete history/current membership.
		// No chat capture is issued until a genuine stronger producer contract is delivered.
		if (thread.coverage.state === "unknown") throw new DraftingError();
		if (
			thread.availability !== "available" ||
			thread.conversationId !== binding.conversationId ||
			thread.channelId !== channelId ||
			thread.threadTs !== threadTs ||
			thread.messages.length === 0 ||
			!thread.messages.some((message) => message.ts === threadTs)
		)
			throw new DraftingError();
		for (const message of thread.messages) {
			if (
				message.body.text.length === 0 ||
				message.body.removals.truncated > 0 ||
				message.body.removals.quoted > 0 ||
				(message.files?.length ?? 0) > 0
			)
				throw new DraftingError();
		}
		// Storage checks can change the SQL read stamp. Obtain this same live peer's
		// current grant again instead of treating the pre-read grant as a reusable proof.
		const grant = requirePeer.call(
			this.#authorizer,
			sqlFor.call(this.#database, scope),
			peer,
			"draft",
		);
		if (
			grant.deviceId !== before.deviceId ||
			grant.ownerUserId !== before.ownerUserId ||
			grant.epoch !== before.epoch
		)
			throw new DraftingError();
		return {
			grant,
			record,
			revision,
			thread,
			fingerprint: jcsSha256({
				account: record,
				thread,
				revision: revision.revision.contentSha256,
				flags: revision.flagsHash,
				authors: revision.authors,
				rev: revision.draft.rev,
			}),
		};
	}

	/**
	 * Mail in the trash or marked as spam stays out, and so does mail that the reply's recipients
	 * don't have, except for the message that the draft answers.
	 */
	capture(
		scope: WorkScope,
		peer: NativeDevicePeer,
		input: DraftPromptSelection,
		replies: NativeReplySourceStore,
	): DraftPromptCapture {
		try {
			const value = fields(
				captureDraftData(input),
				["binding", "expectedRev", "threadId", "model"],
				["owner"],
			);
			const binding = captureDraftBinding(value.binding as DraftBinding);
			if (binding.channel !== "email") throw new DraftingError();
			const expectedRev = integer(value.expectedRev, 1, 10_000);
			if (typeof value.threadId !== "string" || typeof value.model !== "string")
				throw new DraftingError();
			const { threadId } = value;
			const observed = this.#read(scope, peer, binding, threadId, (sql) =>
				answeredFor.call(replies, sql, binding),
			);
			if (observed.revision.draft.rev !== expectedRev) throw new DraftingError("DRAFT_CHANGED");
			const { account } = observed.record;
			if (account.channel !== "email") throw new DraftingError();
			const all = observed.thread.messages;
			const { content } = observed.revision.revision;
			const shown = knownToRecipients(all, content, account.address, observed.answeredId);
			const request = buildDraftRequest({
				model: value.model,
				conversationId: binding.conversationId as string,
				messages: inOrder(shown).map((message) => ({
					id: message.messageId,
					conversationId: message.conversationId,
					body: message.mail.body,
					direction: message.mail.direction,
					dmarc: message.mail.auth.dmarc,
					...(message.mail.subject ? { subject: message.mail.subject } : {}),
					...(message.mail.from[0]?.address ? { sender: message.mail.from[0].address } : {}),
				})),
				...(value.owner === undefined
					? {}
					: { owner: value.owner as NonNullable<DraftPromptInput["owner"]> }),
			});
			const omittedMessages = request.omittedMessages + all.length - shown.length;
			const prepared = immutableDraftData({ ...request, omittedMessages });
			const handle = Object.freeze(Object.create(null)) as DraftPromptCapture;
			captures.set(handle, {
				owner: this,
				peer,
				binding,
				expectedRev,
				selection: Object.freeze({
					channel: "email",
					threadId,
					answeredId: observed.answeredId,
				}),
				deviceId: observed.grant.deviceId,
				ownerId: observed.grant.ownerUserId,
				epoch: observed.grant.epoch,
				fingerprint: observed.fingerprint,
				prepared,
				suspectedInstructions: observed.thread.messages.some(
					({ mail }) => mail.body.suspectedInstructions,
				),
			});
			return handle;
		} catch (error) {
			throw draftingError(error);
		}
	}

	captureChat(
		scope: WorkScope,
		peer: NativeDevicePeer,
		input: ChatDraftPromptSelection,
	): DraftPromptCapture {
		try {
			const value = fields(
				captureDraftData(input),
				["binding", "expectedRev", "channelId", "threadTs", "model"],
				["owner"],
			);
			const binding = captureDraftBinding(value.binding as DraftBinding);
			const expectedRev = integer(value.expectedRev, 1, 10_000);
			if (
				typeof value.channelId !== "string" ||
				typeof value.threadTs !== "string" ||
				typeof value.model !== "string"
			)
				throw new DraftingError();
			const observed = this.#readChat(scope, peer, binding, value.channelId, value.threadTs);
			if (observed.revision.draft.rev !== expectedRev) throw new DraftingError("DRAFT_CHANGED");
			const prepared = immutableDraftData(
				buildChatDraftRequest({
					model: value.model,
					conversation: { channelId: value.channelId, threadTs: value.threadTs },
					messages: observed.thread.messages.map((message) => ({
						channelId: message.channelId,
						ts: message.ts,
						...(message.threadTs === undefined ? {} : { threadTs: message.threadTs }),
						sentAt: message.sentAt,
						author: message.author,
						body: message.body,
					})),
					...(value.owner === undefined
						? {}
						: { owner: value.owner as NonNullable<DraftPromptInput["owner"]> }),
				}),
			);
			if (prepared.omittedMessages !== 0 || prepared.truncatedCharacters !== 0)
				throw new DraftingError();
			const handle = Object.freeze(Object.create(null)) as DraftPromptCapture;
			captures.set(handle, {
				owner: this,
				peer,
				binding,
				expectedRev,
				selection: Object.freeze({
					channel: "chat",
					channelId: value.channelId,
					threadTs: value.threadTs,
				}),
				deviceId: observed.grant.deviceId,
				ownerId: observed.grant.ownerUserId,
				epoch: observed.grant.epoch,
				fingerprint: observed.fingerprint,
				prepared,
				suspectedInstructions: observed.thread.messages.some(
					({ body }) => body.suspectedInstructions,
				),
			});
			return handle;
		} catch (error) {
			throw draftingError(error);
		}
	}

	#capture(handle: DraftPromptCapture): Captured {
		const captured = captures.get(handle);
		if (!captured || captured.owner !== this) throw new DraftingError();
		return captured;
	}
	data(handle: DraftPromptCapture): DraftPromptData {
		const captured = this.#capture(handle);
		return Object.freeze({
			binding: captured.binding,
			expectedRev: captured.expectedRev,
			ownerId: captured.ownerId,
			peer: captured.peer,
			prepared: captured.prepared,
			suspectedInstructions: captured.suspectedInstructions,
		});
	}
	assertCurrent(scope: WorkScope, handle: DraftPromptCapture): NativeRevision {
		try {
			const captured = this.#capture(handle);
			const selected = captured.selection;
			const observed =
				selected.channel === "chat"
					? this.#readChat(
							scope,
							captured.peer,
							captured.binding,
							selected.channelId,
							selected.threadTs,
						)
					: this.#read(
							scope,
							captured.peer,
							captured.binding,
							selected.threadId,
							() => selected.answeredId,
						);
			if (
				observed.grant.deviceId !== captured.deviceId ||
				observed.grant.ownerUserId !== captured.ownerId ||
				observed.grant.epoch !== captured.epoch ||
				observed.revision.draft.rev !== captured.expectedRev ||
				observed.fingerprint !== captured.fingerprint
			)
				throw new DraftingError();
			return observed.revision;
		} catch {
			throw new DraftingError();
		}
	}
}
