import { canonicalAddress } from "@draftyak/mime";
import type { CurrentDraft } from "@draftyak/protocol/draft-read";
import type { Account } from "@draftyak/protocol/entities/account";
import type { DraftAttachment, DraftContent } from "@draftyak/protocol/entities/draft";
import type { DraftSendRequest, SendRefusal } from "@draftyak/protocol/inbox-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import type { CurrentSendSnapshotV1, Schedule } from "@draftyak/protocol/snapshot";
import { type AccountRecord, NativeAccounts } from "../accounts/records.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { hasControls } from "../channels/slack/validation.ts";
import { NativeReplySourceStore } from "../drafts/reply-source.ts";
import { type DraftBinding, NativeDraftRevisions } from "../drafts/revisions.ts";
import type { DeviceGrant } from "../identity/devices.ts";
import type { WorkScope } from "../jobs/database.ts";
import type { Clock } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import type { SqlTransaction } from "../store/store.ts";
import {
	NATIVE_OUTBOX_DEFAULT_TTL_MS,
	NATIVE_OUTBOX_DEFAULT_UNDO_MS,
	NativeOutboxProposals,
	type NativeProposalProviders,
	type NativeProposalRecord,
} from "./propose.ts";
import {
	refuseProposal as failed,
	ProposalError,
	type ProposalErrorCode,
} from "./propose-errors.ts";
import { renderSlackPostMessage } from "./renderers/slack-postmessage.ts";
import { sendSnapshotFor } from "./send-snapshot.ts";

export type SendRequestOutcome =
	| { readonly kind: "waiting"; readonly record: NativeProposalRecord }
	| { readonly kind: "conflict"; readonly current: CurrentDraft }
	| { readonly kind: "refused"; readonly reason: SendRefusal };

/** One write of the owner's own admitted device, with the stores that belong to it. */
export interface SendRequestOperation {
	readonly proposals: NativeOutboxProposals;
	readonly tx: SqlTransaction;
	readonly scope: WorkScope;
	readonly peer: NativeDevicePeer;
	readonly grant: DeviceGrant;
	readonly accounts: NativeAccounts;
	readonly revisions: NativeDraftRevisions;
	readonly replies: NativeReplySourceStore;
	/** The ones that the proposals compare with; without them every request is refused. */
	readonly providers?: NativeProposalProviders | undefined;
	/** The hub's own id. */
	readonly hub: string;
	readonly clock: Clock;
}

const original = Object.freeze({
	current: NativeDraftRevisions.prototype.currentInTransaction,
	account: NativeAccounts.prototype.getInTransaction,
	mail: NativeReplySourceStore.prototype.mailInTransaction,
	get: NativeOutboxProposals.prototype.get,
	assertItem: NativeOutboxProposals.prototype.current,
	draftLocked: NativeOutboxProposals.prototype.draftLocked,
	propose: NativeOutboxProposals.prototype.proposeInTransaction,
});
const PENDING = "SELECT id FROM main.outbox WHERE draft_id=? AND state='PENDING_APPROVAL' LIMIT 2";
// Only complete bytes have a digest, so a file that is still arriving doesn't match.
const STORED = `SELECT 1 FROM main.rawcontent_objects WHERE id=? AND user_id=? AND account_id=?
 AND generation=? AND plugin_instance_id=? AND mode=? AND byte_count=? AND sha256=?`;
// Mail that still waits for its parser. A mail gets no text any more once its last job failed for
// good, or once its account changed: then it is stored again under a new id.
const UNREAD = `SELECT 1 FROM main.content_messages AS m
 JOIN main.accounts AS a ON a.id=m.account_id AND a.generation=m.generation
 WHERE m.user_id=? AND m.conversation_id IS NOT ?
 AND NOT EXISTS (SELECT 1 FROM main.content_parsed_messages AS p WHERE p.message_id=m.id)
 AND m.id NOT IN (SELECT ref_id FROM (SELECT ref_id,state,max(seq) FROM main.jobs WHERE kind='sync' GROUP BY ref_id) WHERE state='FAILED') LIMIT 1`;
const MINUTE = 60_000;
const LONGEST_WAIT = 30 * 24 * 60 * MINUTE;
// Only the proposals themselves find these, and the whole write is undone by then.
const NAMED: ReadonlyMap<ProposalErrorCode, SendRefusal> = new Map([
	["NATIVE_FLAGS_CHANGED", "FLAGS_CHANGED"],
	["NATIVE_FLAGS_UNAVAILABLE", "UNAVAILABLE"],
	["LOCAL_TIME_MISMATCH", "LOCAL_TIME_MISMATCH"],
	["SCHEDULING_UNAVAILABLE", "SCHEDULING_UNAVAILABLE"],
	["SCHEDULE_LIMIT", "SCHEDULE_LIMIT"],
]);

const refusal = (reason: SendRefusal): SendRequestOutcome => ({ kind: "refused", reason });

/** The item that the owner can still approve. One that can't be approved any more is replaced. */
function waitingItem(
	{ proposals, tx, grant, hub }: SendRequestOperation,
	draftId: string,
	at: number,
): NativeProposalRecord | undefined {
	const [row, more] = tx.all<{ id: string }>(PENDING, [draftId]);
	if (row === undefined) return undefined;
	const record = original.get.call(proposals, tx, row.id);
	if (record === undefined || more !== undefined) failed();
	const { epoch, hub: from } = record.snapshot;
	return at < record.expiresAt && epoch === grant.epoch && from === hub ? record : undefined;
}

function accountRefusal({ mode, status }: Account): SendRefusal | undefined {
	if (mode !== "full") return "ACCOUNT_READ_ONLY";
	return status === "active" ? undefined : "ACCOUNT_INACTIVE";
}

/** The claim reads the bytes under the same account reference and compares the digest again. */
function holdsBytes(
	tx: SqlTransaction,
	{ account, generation }: AccountRecord,
	{ blobId, size, sha256 }: DraftAttachment,
): boolean {
	return (
		tx.get(STORED, [
			blobId,
			account.userId,
			account.id,
			generation,
			account.pluginInstanceId,
			account.mode,
			size,
			sha256,
		]) !== undefined
	);
}

function contentRefusal(
	tx: SqlTransaction,
	record: AccountRecord,
	content: DraftContent,
): SendRefusal | undefined {
	if (content.channel !== "email") return undefined;
	const { to, cc, bcc, attachments } = content;
	if (to.length + cc.length + bcc.length === 0) return "RECIPIENT_MISSING";
	if (bcc.length > 0) return "BCC_UNSUPPORTED";
	return attachments.every((attachment) => holdsBytes(tx, record, attachment))
		? undefined
		: "ATTACHMENTS_UNAVAILABLE";
}

function accepts(work: () => unknown): boolean {
	try {
		work();
		return true;
	} catch {
		return false;
	}
}

/** What the channel would refuse only after the approval. */
function channelRefusal(snapshot: CurrentSendSnapshotV1): SendRefusal | undefined {
	if (snapshot.kind === "email") {
		const { to, cc, subject } = snapshot.email;
		return !hasControls(subject, true) && accepts(() => [...to, ...cc].forEach(canonicalAddress))
			? undefined
			: "CONTENT_UNSUPPORTED";
	}
	const { chat, body, source } = snapshot;
	const carries = (text: string): boolean =>
		accepts(() =>
			renderSlackPostMessage({
				channelId: chat.channelId,
				threadTs: chat.threadTs,
				broadcast: chat.broadcast,
				text,
				footer: body.footer,
				authors: source.authors.map(({ kind }) => kind),
			}),
		);
	if (carries(body.text)) return undefined;
	// If no text at all gets through, the owner's text isn't the cause.
	return carries("-") ? "CONTENT_UNSUPPORTED" : "UNAVAILABLE";
}

/** True only for a reply whose link is intact, while the message itself isn't stored. */
function mailMissing({ replies, tx }: SendRequestOperation, bound: DraftBinding): boolean {
	let missing = false;
	return (
		bound.channel === "email" &&
		bound.conversationId !== null &&
		accepts(() => {
			missing = original.mail.call(replies, tx, bound) === undefined;
		}) &&
		missing
	);
}

/** The flags can miss CROSS_THREAD_DATA until every mail outside this conversation is read. */
const mailWaits = ({ tx, grant }: SendRequestOperation, conversationId: string | null): boolean =>
	tx.get(UNREAD, [grant.ownerUserId, conversationId]) !== undefined;

/** The same rule as the proposal's, whose refusal doesn't say that the time is the cause. */
function timeAllowed(schedule: Schedule, at: number): boolean {
	if (schedule.kind === "now") return true;
	const { notBefore } = schedule;
	return notBefore % MINUTE === 0 && notBefore >= at + MINUTE && notBefore <= at + LONGEST_WAIT;
}

const sameSchedule = (a: Schedule, b: Schedule): boolean => canonicalize(a) === canonicalize(b);
const sameSend = (a: CurrentSendSnapshotV1, b: CurrentSendSnapshotV1): boolean =>
	canonicalize({ ...a, outbox: b.outbox }) === canonicalize(b);

/**
 * Makes one item that waits for the owner's approval, from the saved draft and the hub's own
 * records. The request only chooses the time and says which revision the owner saw. Undefined for a
 * draft that isn't the owner's. Run it through answerSendRequest, in one write.
 */
export function requestSendInTransaction(
	operation: SendRequestOperation,
	bound: DraftBinding,
	{ expectedRev, schedule }: DraftSendRequest,
): SendRequestOutcome | undefined {
	const { accounts, clock, grant, hub, peer, proposals, providers, revisions, scope, tx } =
		operation;
	// Authenticated first, so that an altered row is never taken for another owner's.
	const current = original.current.call(revisions, tx, bound);
	const record = original.account.call(accounts, tx, grant.ownerUserId, bound.accountId);
	if (record === undefined) return undefined;
	const { draft, revision } = current;
	if (draft.state !== "open" || revision.rev !== expectedRev)
		return { kind: "conflict", current: { draft, revision } };
	const at = clock.wallMs();
	const waiting = waitingItem(operation, draft.id, at);
	if (
		(waiting !== undefined && !sameSchedule(waiting.snapshot.schedule, schedule)) ||
		original.draftLocked.call(proposals, tx, draft.id)
	)
		return refusal("DRAFT_LOCKED");
	const early = accountRefusal(record.account) ?? contentRefusal(tx, record, revision.content);
	if (early !== undefined) return refusal(early);
	const facts = providers?.facts(tx, bound, current);
	if (providers === undefined || facts === undefined) {
		if (!mailMissing(operation, bound)) return refusal("UNAVAILABLE");
		// The answered mail itself may be the one that waits.
		return refusal(mailWaits(operation, null) ? "MAIL_PROCESSING" : "MAIL_MISSING");
	}
	const snapshot = sendSnapshotFor(facts, current, schedule, {
		hub,
		epoch: grant.epoch,
		outbox: newId(at),
	});
	const unsupported = channelRefusal(snapshot);
	if (unsupported !== undefined) return refusal(unsupported);
	// The answer to this request was lost. The item still says what a new one would say.
	if (waiting !== undefined && sameSend(waiting.snapshot, snapshot)) {
		original.assertItem.call(proposals, tx, waiting.id);
		return { kind: "waiting", record: waiting };
	}
	if (!timeAllowed(schedule, at)) return refusal("SCHEDULE_TIME_INVALID");
	if (mailWaits(operation, bound.conversationId)) return refusal("MAIL_PROCESSING");
	const { id } = original.propose.call(proposals, scope, peer, {
		binding: bound,
		expectedRev,
		snapshot,
		dataClass: facts.dataClass,
		requiredApprovals: 1,
		requiredUsers: [grant.ownerUserId],
		undoWindowMs: NATIVE_OUTBOX_DEFAULT_UNDO_MS,
		expiresAt: at + NATIVE_OUTBOX_DEFAULT_TTL_MS,
	});
	return { kind: "waiting", record: original.get.call(proposals, tx, id) ?? failed() };
}

/** Runs the write of one request. A refusal that the proposals name becomes the answer. */
export function answerSendRequest(
	write: () => SendRequestOutcome | undefined,
): SendRequestOutcome | undefined {
	try {
		return write();
	} catch (error) {
		const reason = error instanceof ProposalError ? NAMED.get(error.code) : undefined;
		if (reason === undefined) throw error;
		return refusal(reason);
	}
}
