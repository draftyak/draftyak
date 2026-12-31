import { NativeAccounts } from "../../accounts/records.ts";
import { MAX_WAIT_MS } from "../../kernel/clock.ts";
import type { MetadataAccountRef } from "../../sync/apply.ts";
import { NativeSyncCursors } from "../../sync/cursors.ts";
import { presentScope } from "../../sync/parsed.ts";
import { storedAs } from "../../sync/stored-as.ts";
import type { GmailBodies } from "./body.ts";
import type { GmailAccountTask, GmailTaskStep } from "./job.ts";
import { type GmailSyncServices, transact } from "./sync-binding.ts";

interface Message {
	readonly id: string;
	readonly labels: string;
}
interface Failure {
	readonly labels: string;
	readonly tries: number;
	readonly dueAt: number;
}
/** What the last look at an account's stored messages found. */
interface Round {
	readonly generation: number;
	readonly revision: number;
	/** The messages to read now, the newest first. */
	readonly left: Message[];
	readonly failed: Map<string, Failure>;
	/** When to look again, even if the mailbox stays as it is. */
	until: number;
}

const current = NativeSyncCursors.prototype.current;
const getAccount = NativeAccounts.prototype.get;

const DAY_MS = 86_400_000;
const LOOK_MS = 60_000;
const FIRST_RETRY_MS = 1_000;
const STALE_MS = 5_000;
const BATCH = 50;
const WORKED: GmailTaskStep = Object.freeze({ worked: true, waitMs: 0 });
const idle = (waitMs: number): GmailTaskStep => Object.freeze({ worked: false, waitMs });

/**
 * Reads stored messages again that have lost their text, one at a time and the newest first. A new
 * conversation, date or size of a message drops the text that was read from it, and without one no
 * search finds it. Gmail isn't asked, so this goes on while syncing is paused.
 */
export class GmailBodyReread implements GmailAccountTask {
	readonly requested = true;
	readonly #services: GmailSyncServices;
	readonly #bodies: GmailBodies;
	readonly #batch: number;
	readonly #rounds = new Map<string, Round>();
	constructor(services: GmailSyncServices, bodies: GmailBodies, batch: number = BATCH) {
		this.#services = services;
		this.#bodies = bodies;
		this.#batch = batch;
	}

	async step(account: MetadataAccountRef, signal: AbortSignal): Promise<GmailTaskStep> {
		const { clock } = this.#services;
		let round: Round;
		try {
			round = this.#look(account);
		} catch {
			return idle(STALE_MS);
		}
		const { failed, left } = round;
		const [message] = left;
		if (message === undefined) {
			const waitMs = Math.ceil(round.until - clock.monotonicMs());
			return idle(Math.min(MAX_WAIT_MS, Math.max(0, waitMs)));
		}
		const { id, labels } = message;
		const done = await this.#bodies.reread(account, id, signal);
		if (done.kind === "wait") return idle(done.waitMs);
		if (done.kind === "cancelled") return idle(0);
		left.shift();
		if (done.kind !== "ready") {
			// One that can't be read never holds up the others.
			const tries = (failed.get(id)?.tries ?? 0) + 1;
			const pauseMs = Math.min(DAY_MS, FIRST_RETRY_MS * 4 ** (tries - 1));
			const dueAt = clock.monotonicMs() + pauseMs;
			failed.set(id, { labels, tries, dueAt });
			round.until = Math.min(round.until, dueAt);
		}
		// After every batch the work behind this gets a turn, however many are left.
		return left.length > 0 ? WORKED : idle(0);
	}

	/** Goes on with the last look until the mailbox has changed or another one is due. */
	#look(account: MetadataAccountRef): Round {
		const { accounts, clock, cursors, database } = this.#services;
		const { accountId, generation } = account;
		return transact(database, (scope, sql) => {
			const { checkpoint, ownerId } = current.call(cursors, scope, account);
			const { revision } = checkpoint;
			const now = clock.monotonicMs();
			const last = this.#rounds.get(accountId);
			const known = last?.generation === generation ? last : undefined;
			if (known?.revision === revision && (known.left.length > 0 || known.until > now))
				return known;
			const before = known?.failed;
			const limit = this.#batch + (before?.size ?? 0);
			const record = getAccount.call(accounts, scope, ownerId, accountId);
			if (record === undefined) throw new Error("Gmail account is gone");
			// A text that was read before the account itself changed, such as its mode, counts as lost.
			const messages = sql.all<Message>(
				`SELECT m.id AS id,m.label_json AS labels FROM main.gmail_bodies b
 JOIN main.content_messages m ON m.id=b.message_id AND m.account_id=b.account_id AND m.generation=b.generation
 JOIN main.rawcontent_objects o ON o.id=b.raw_ref AND o.state='committed'
 WHERE b.account_id=? AND b.generation=? AND b.eviction_id IS NULL
 AND NOT EXISTS(SELECT 1 FROM main.content_parsed_messages p INDEXED BY content_parsed_search_page
  WHERE p.scope_token=? AND p.message_id=b.message_id)
 ORDER BY m.internal_date DESC,m.id DESC LIMIT ?`,
				[accountId, storedAs(sql, account).generation, presentScope(sql, account, record), limit],
			);
			const failed = new Map<string, Failure>();
			const left: Message[] = [];
			let until = messages.length < limit ? now + LOOK_MS : now;
			for (const message of messages) {
				const failure = before?.get(message.id);
				// A message that has changed since then gets a new chance at once.
				if (failure?.labels !== message.labels) left.push(message);
				else {
					failed.set(message.id, failure);
					if (failure.dueAt <= now) left.push(message);
					else until = Math.min(until, failure.dueAt);
				}
			}
			const round: Round = { generation, revision, left, failed, until };
			this.#rounds.set(accountId, round);
			return round;
		});
	}
}
