import type { CurrentDraft } from "@draftyak/protocol/draft-read";
import type { DraftContent, DraftRevision } from "@draftyak/protocol/entities/draft";
import type { Flag } from "@draftyak/protocol/flags";
import {
	type ConversationDrafts,
	DRAFT_HISTORY_ITEMS,
	DRAFT_RESPONSE_BYTES,
	type DraftDiscardRequest,
	type DraftDiscardResult,
	type DraftRevisionPage,
	type DraftSaveRequest,
	type DraftSaveResult,
	MAX_CONVERSATION_DRAFTS,
	type ReplyDraftRequest,
	type ReplyDraftResult,
} from "@draftyak/protocol/inbox-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import { NativeAccounts } from "../accounts/records.ts";
import { AuthzError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { addsDraftFlags, computeDraftFlags, DraftFlagsError } from "../drafts/draft-flags.ts";
import {
	type DraftBinding,
	NativeDraftRevisions,
	type NativeRevision,
} from "../drafts/revisions.ts";
import { NativeDraftService } from "../drafts/service.ts";
import type { DeviceGrant } from "../identity/devices.ts";
import type { WorkScope } from "../jobs/database.ts";
import { type HubSession, nativeOutboxContext } from "../lifecycle/session.ts";
import { NativeOutboxProposals } from "../outbox/propose.ts";
import type { SqlTransaction } from "../store/store.ts";
import { draftBinding } from "./device/draft-context.ts";
import {
	type OutboxDraftStores,
	operateNativeDrafts,
	operateNativeOutbox,
} from "./device/outbox-context.ts";

export interface NativeDrafts {
	/** Empty for a conversation without drafts, whether or not the hub knows it. */
	list(peer: NativeDevicePeer, conversationId: string): ConversationDrafts;
	/** Here and below, undefined for an id that isn't one of the owner's drafts. */
	current(peer: NativeDevicePeer, draftId: string): CurrentDraft | undefined;
	revisions(
		peer: NativeDevicePeer,
		draftId: string,
		afterRev: number,
	): DraftRevisionPage | undefined;
	/** The content has to be normalized already. */
	save(
		peer: NativeDevicePeer,
		draftId: string,
		request: DraftSaveRequest,
	): DraftSaveResult | "INVALID_REQUEST" | undefined;
	/** Undefined for a message that isn't in one of the owner's mailboxes. */
	startReply(
		peer: NativeDevicePeer,
		messageId: string,
		request: ReplyDraftRequest,
	): ReplyDraftResult | undefined;
	discard(
		peer: NativeDevicePeer,
		draftId: string,
		request: DraftDiscardRequest,
	): DraftDiscardResult | undefined;
}

interface Operation {
	readonly proposals: NativeOutboxProposals;
	readonly tx: SqlTransaction;
	readonly grant: DeviceGrant;
	readonly scope: WorkScope;
	readonly stores: OutboxDraftStores;
}
interface OwnedDraft {
	readonly bound: DraftBinding;
	readonly current: NativeRevision;
}

const currentRevision = NativeDraftRevisions.prototype.currentInTransaction;
const history = NativeDraftRevisions.prototype.historyInTransaction;
const accountGet = NativeAccounts.prototype.getInTransaction;
const draftLocked = NativeOutboxProposals.prototype.draftLocked;
const appendRevision = NativeOutboxProposals.prototype.appendRevisionInTransaction;
const startReply = NativeDraftService.prototype.startReply;
const discard = NativeDraftService.prototype.discard;
// These row fields choose ids only; every listed draft is then authenticated. When not all of them
// fit, the open ones are chosen first, so that newer ones that ended can't push them out.
const LISTED = `SELECT id FROM (
 SELECT d.id AS id,json_extract(d.payload,'$.draft.createdAt') AS at FROM main.native_drafts AS d
 JOIN main.accounts AS a ON a.id=json_extract(d.payload,'$.draft.accountId')
 WHERE a.user_id=? AND a.account_json IS NOT NULL
  AND json_extract(d.payload,'$.draft.conversationId')=?
 ORDER BY json_extract(d.payload,'$.draft.state')='open' DESC,at DESC,d.id DESC LIMIT ?
) ORDER BY at DESC,id DESC`;
// The answer's own braces, names, ids and numbers around the revisions.
const PAGE_BYTES = 256;

const shown = ({ draft, revision }: NativeRevision): CurrentDraft =>
	Object.freeze({ draft, revision });

/** Always at least one revision; a stored one fits, so a reader can always go on. */
function revisionPage(
	draftId: string,
	latestRev: number,
	revisions: readonly DraftRevision[],
): DraftRevisionPage {
	let bytes = PAGE_BYTES;
	const page: DraftRevision[] = [];
	for (const revision of revisions) {
		bytes += Buffer.byteLength(canonicalize(revision)) + 1;
		if (page.length > 0 && bytes > DRAFT_RESPONSE_BYTES) break;
		page.push(revision);
	}
	const last = page.at(-1)?.rev;
	return {
		draftId,
		revisions: page,
		nextAfterRev: last === undefined || last === latestRev ? null : last,
	};
}

/** Recipients, subject and body are the owner's to change; where a chat reply goes is not. */
function keepsPlace(before: DraftContent, after: DraftContent): boolean {
	return before.channel === "chat"
		? after.channel === "chat" &&
				after.threadTs === before.threadTs &&
				after.broadcast === before.broadcast
		: after.channel === "email";
}

function keepsAttachments(before: DraftContent, after: DraftContent): boolean {
	if (before.channel !== "email" || after.channel !== "email") return true;
	const held = before.attachments.map((attachment) => canonicalize(attachment));
	return after.attachments.every((attachment) => {
		const index = held.indexOf(canonicalize(attachment));
		return index >= 0 && held.splice(index, 1).length === 1;
	});
}

/** The owner's saved drafts and edits of them. Nothing here proposes, approves or sends. */
export function createNativeDrafts(session: HubSession): NativeDrafts {
	function operate<T>(
		peer: NativeDevicePeer,
		capability: "read" | "draft",
		work: (operation: Operation) => T,
	): T {
		return operateNativeOutbox(
			nativeOutboxContext(session),
			peer,
			capability,
			(proposals, tx, grant, scope, stores) => {
				if (grant.userId !== grant.ownerUserId) throw new AuthzError("PRINCIPAL_REFUSED");
				return work({ proposals, tx, grant, scope, stores });
			},
		);
	}

	function change<T>(
		peer: NativeDevicePeer,
		work: (service: NativeDraftService, scope: WorkScope) => T,
	): T {
		return operateNativeDrafts(nativeOutboxContext(session), peer, (scope, grant, stores) => {
			if (grant.userId !== grant.ownerUserId) throw new AuthzError("PRINCIPAL_REFUSED");
			return work(new NativeDraftService(stores), scope);
		});
	}

	function owned({ tx, grant, stores }: Operation, draftId: string): OwnedDraft | undefined {
		const bound = draftBinding(tx, draftId, stores.revisions);
		if (bound === undefined) return undefined;
		// Authenticated first, so that an altered row is never taken for another owner's.
		const current = currentRevision.call(stores.revisions, tx, bound);
		const { accounts } = stores;
		const account = accountGet.call(accounts, tx, grant.ownerUserId, bound.accountId)?.account;
		if (account === undefined) return undefined;
		if (account.channel !== bound.channel) throw new AuthzError("UNAVAILABLE");
		return { bound, current };
	}

	/** Undefined for text that can't be classified. A missing fact fails the whole save. */
	function flagsOf(
		{ tx, stores }: Operation,
		current: NativeRevision,
		content: DraftContent,
	): readonly Flag[] | undefined {
		try {
			return computeDraftFlags(tx, stores.replies, current, { content }, stores.revisions);
		} catch (error) {
			if (error instanceof DraftFlagsError && error.code === "CONTENT_REFUSED") return undefined;
			throw new AuthzError("UNAVAILABLE");
		}
	}

	return Object.freeze({
		list(peer: NativeDevicePeer, conversationId: string): ConversationDrafts {
			return operate(peer, "read", (operation) => {
				const ids = operation.tx.all<{ id: string }>(LISTED, [
					operation.grant.ownerUserId,
					conversationId,
					MAX_CONVERSATION_DRAFTS,
				]);
				const drafts = ids.map(({ id }) => {
					const draft = owned(operation, id)?.current.draft;
					if (draft === undefined || draft.conversationId !== conversationId)
						throw new AuthzError("UNAVAILABLE");
					return draft;
				});
				return { conversationId, drafts };
			});
		},
		current(peer: NativeDevicePeer, draftId: string): CurrentDraft | undefined {
			return operate(peer, "read", (operation) => {
				const found = owned(operation, draftId);
				return found && shown(found.current);
			});
		},
		revisions(
			peer: NativeDevicePeer,
			draftId: string,
			afterRev: number,
		): DraftRevisionPage | undefined {
			return operate(peer, "read", (operation) => {
				const found = owned(operation, draftId);
				return (
					found &&
					revisionPage(
						draftId,
						found.current.draft.rev,
						history.call(
							operation.stores.revisions,
							operation.tx,
							found.bound,
							afterRev,
							DRAFT_HISTORY_ITEMS,
						),
					)
				);
			});
		},
		save(
			peer: NativeDevicePeer,
			draftId: string,
			{ expectedRev, content }: DraftSaveRequest,
		): DraftSaveResult | "INVALID_REQUEST" | undefined {
			return operate(peer, "draft", (operation) => {
				const found = owned(operation, draftId);
				if (found === undefined) return undefined;
				const { proposals, tx, grant, scope } = operation;
				const { bound, current } = found;
				const { draft, revision } = current;
				if (draft.state !== "open" || !keepsPlace(revision.content, content))
					return "INVALID_REQUEST";
				const answer = (
					outcome: DraftSaveResult["outcome"],
					now: NativeRevision = current,
				): DraftSaveResult => ({ outcome, current: shown(now) });
				const same = canonicalize(content) === canonicalize(revision.content);
				// The owner's own save, repeated because its answer was lost.
				if (same && expectedRev === revision.rev - 1 && revision.author.kind === "owner")
					return answer("saved");
				if (expectedRev !== revision.rev) return answer("conflict");
				if (draftLocked.call(proposals, tx, draftId)) return answer("locked");
				if (!keepsAttachments(revision.content, content)) return "INVALID_REQUEST";
				const flags = flagsOf(operation, current, content);
				if (flags === undefined) return "INVALID_REQUEST";
				// The same text gets a new revision only for a flag that the owner hasn't seen yet.
				if (same && !addsDraftFlags(revision.flags, flags)) return answer("saved");
				const author = { kind: "owner", id: grant.userId } as const;
				return answer(
					"saved",
					appendRevision.call(proposals, scope, peer, {
						...bound,
						expectedRev,
						content,
						flags,
						author,
					}),
				);
			});
		},
		startReply(
			peer: NativeDevicePeer,
			messageId: string,
			{ mode }: ReplyDraftRequest,
		): ReplyDraftResult | undefined {
			return change(peer, (service, scope) => startReply.call(service, scope, { messageId, mode }));
		},
		discard(
			peer: NativeDevicePeer,
			draftId: string,
			{ expectedRev }: DraftDiscardRequest,
		): DraftDiscardResult | undefined {
			return change(peer, (service, scope) =>
				discard.call(service, scope, { draftId, expectedRev }),
			);
		},
	});
}
