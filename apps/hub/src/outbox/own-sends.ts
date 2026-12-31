import type { NativeContacts } from "../contacts/service.ts";
import type { EventLog } from "../events/log.ts";
import type { WorkDatabase } from "../jobs/database.ts";
import type { Clock } from "../kernel/clock.ts";
import type { HubStore, SqlReader, SqlTransaction } from "../store/store.ts";
import { saveVerifiedSend } from "../sync/own-mail.ts";
import { STORED_GENERATION } from "../sync/stored-as.ts";
import type { SendTicketStorage } from "./ticket-storage.ts";

/** Few, because each attempt is authenticated together with its whole request. */
const PAGE = 8;
/** Between two looks through all receipts, as those that can't be recorded are read each time. */
const AGAIN_MS = 60 * 60_000;
/** Above every id. */
const NEWEST = "8";
// The newest first: their threads are the likeliest to have a send that waits.
const UNRECORDED = `SELECT r.attempt_id AS id FROM main.native_gmail_send_receipts r
 JOIN main.native_send_attempts s ON s.id=r.attempt_id
 JOIN main.accounts a ON a.id=s.payload->>'$.accountId'
 WHERE r.attempt_id<? AND a.account_json->>'$.status'<>'disconnecting'
 AND NOT EXISTS (SELECT 1 FROM main.content_own_mail o WHERE o.kind='verified-send' AND o.proof=r.attempt_id)
 ORDER BY r.attempt_id DESC LIMIT ${PAGE}`;
const COPY = `SELECT m.id,m.conversation_id AS conversationId,m.user_id AS userId
 FROM main.accounts a JOIN main.content_messages m ON m.account_id=a.id AND m.generation=${STORED_GENERATION}
 WHERE a.id=? AND m.provider_id=?`;

export interface OwnSendParts {
	readonly store: HubStore;
	readonly attempts: SendTicketStorage;
	readonly database: WorkDatabase;
	readonly events: EventLog;
	readonly contacts: NativeContacts;
	readonly clock: Clock;
}
/** What the hub's own proven sends say: which mail is the owner's, and whom the owner wrote to. */
export interface OwnSends {
	/** For the write that ends the attempt. It never refuses, so that the outcome stays. */
	record(tx: SqlTransaction, attemptId: string): void;
	/**
	 * One step through the receipts that nobody has recorded: those of an earlier version, of a
	 * restored hub or of a send that was proven later. True while there are more. After the last one
	 * it looks again in an hour.
	 */
	catchUp(): boolean;
}

export function createOwnSends(parts: OwnSendParts): OwnSends {
	const { store, attempts, database, events, contacts, clock } = parts;
	let before = NEWEST;
	let nextLook = 0;

	/**
	 * A copy that the sync stored before the outcome was shown as received until now. If the event log
	 * refuses, the whole write ends, but it has just taken the outcome's own change.
	 */
	function announce(tx: SqlTransaction, accountId: string, providerId: string): void {
		const copy = tx.get<{ id: string; conversationId: string; userId: string }>(COPY, [
			accountId,
			providerId,
		]);
		if (copy === undefined) return;
		const { id, conversationId, userId } = copy;
		database.join(tx, (scope) => {
			for (const [kind, changed] of [
				["messages.changed", id],
				["threads.changed", conversationId],
			] as const)
				events.append(scope, {
					userId,
					accountId,
					dataClass: "gmail.metadata",
					kind,
					ids: [changed],
				});
		});
	}
	function record(tx: SqlTransaction, attemptId: string): void {
		try {
			const attempt = attempts.find(tx, "id", attemptId);
			if (attempt?.state !== "SENT") return;
			try {
				contacts.recordVerifiedSend(tx, attempts, attempt.outbox_id);
			} catch {
				// The recipients stay new, which only warns more often.
			}
			const receipt = attempts.gmailReceipt(tx, attempt);
			if (receipt === undefined) return;
			const { accountId } = attempts.payload(attempt),
				{ message, messageIdHeader } = receipt,
				{ providerId } = message;
			if (saveVerifiedSend(tx, { accountId, attemptId, providerId, messageIdHeader }))
				announce(tx, accountId, providerId);
		} catch {
			// Its copy counts as received until a later step.
		}
	}
	const unrecorded = (sql: SqlReader): string[] =>
		sql.all<{ id: string }>(UNRECORDED, [before]).map(({ id }) => id);

	function catchUp(): boolean {
		try {
			const now = clock.monotonicMs();
			if (before === NEWEST && now < nextLook) return false;
			const found = store.read(unrecorded);
			if (found.length > 0)
				attempts.write((tx) => {
					for (const attemptId of found) record(tx, attemptId);
				});
			const more = found.length === PAGE;
			before = more ? (found.at(-1) ?? NEWEST) : NEWEST;
			if (!more) nextLook = now + AGAIN_MS;
			return more;
		} catch {
			return false;
		}
	}
	return Object.freeze({ record, catchUp });
}
