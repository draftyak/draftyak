import { textSha256 } from "@draftyak/mime";
import { MAX_WAIT_MS, type TimerClock } from "../../kernel/clock.ts";
import type { NativeGmailSendReceiptData } from "../../outbox/gmail-receipt.ts";
import { decodeGmailSendReceipt, isGmailSentMail } from "../../outbox/gmail-send-data.ts";
import type { SchedulerGate } from "../../outbox/scheduler-ports.ts";
import { MIN_RETRY_MS } from "../../outbox/scheduler-rules.ts";
import {
	decodeGmailMessage,
	decodeGmailSearchPage,
	decodeGmailThread,
	type GmailMessageFacts,
	gmailAddressList,
} from "./readback.ts";
import type { GmailReader, GmailReadRequest } from "./readback-http.ts";
import {
	type GmailSendEvidence,
	gmailAddressesSha256,
	gmailFilesSha256,
	gmailSubjectSha256,
	isHubMessageId,
} from "./send-evidence.ts";
import type { GmailSends, GmailUnproven, UncertainGmailSend } from "./sent-evidence.ts";

/** The clock rule allows the hub and Gmail to differ by two minutes. */
const SKEW_MS = 120_000;
/** Gmail's search can trail a send, so finding nothing earlier than this proves nothing. */
export const GMAIL_INDEX_DELAY_MS = 120_000;
/** The pause after a look that ended nothing. It doubles up to the longest one. */
export const GMAIL_LOOK_AGAIN_MS = 30_000;
const MAX_PAUSE_MS = 15 * 60_000;
/** Gmail stayed unreadable for a day: the owner decides instead of waiting on. */
export const GMAIL_UNREADABLE_LIMIT_MS = 86_400_000;
const MAX_PAGES = 5;
const MAX_MESSAGES = 100;

/** Gmail couldn't be asked. Nothing follows from that. */
class GmailUnreadable extends Error {
	readonly retryInMs: number;
	constructor(retryInMs = 0) {
		super("Gmail unreadable");
		this.retryInMs = retryInMs;
	}
}
interface SentMessage {
	readonly facts: GmailMessageFacts;
	readonly receipt: NativeGmailSendReceiptData;
}

function hasHeaders(message: GmailMessageFacts, evidence: GmailSendEvidence): boolean {
	const digest = (name: string): string | undefined => {
		const [value, ...others] = message.header(name),
			addresses = others.length > 0 ? undefined : gmailAddressList(value ?? "");
		return addresses && gmailAddressesSha256(addresses);
	};
	const [subject = "", ...others] = message.header("Subject");
	return (
		digest("To") === evidence.toSha256 &&
		digest("Cc") === evidence.ccSha256 &&
		others.length === 0 &&
		gmailSubjectSha256(subject) === evidence.subjectSha256
	);
}

/**
 * Looks for one uncertain send in the owner's own sent mail. The hub's Message-ID proves it, and so
 * does the only copy that says the same to the same people in the time of the request. Gmail may
 * replace the Message-ID, so equal mail counts too, but only after a complete reading.
 */
async function findSend(
	send: UncertainGmailSend,
	ask: (request: GmailReadRequest) => Promise<unknown>,
	isTaken: (providerId: string) => boolean,
	metadata: (id: string) => Promise<SentMessage | undefined>,
): Promise<NativeGmailSendReceiptData | GmailUnproven> {
	const { evidence, namedId } = send,
		since = evidence.dateMs - SKEW_MS,
		until = send.endedBy + SKEW_MS;
	if (namedId !== null) {
		const named = await metadata(namedId);
		if (named && isGmailSentMail(named.facts.labelIds)) return named.receipt;
	}
	const query = `in:sent after:${Math.floor(since / 1_000)} before:${Math.ceil(until / 1_000) + 1}`,
		// New mail moves the pages, so a message can be listed twice.
		ids = new Set<string>();
	let pageToken: string | undefined,
		complete = false;
	for (let turn = 0; turn < MAX_PAGES && !complete; turn++) {
		const page = decodeGmailSearchPage(
			await ask({ kind: "search", query, ...(pageToken === undefined ? {} : { pageToken }) }),
		);
		if (!page) break;
		for (const id of page.ids) ids.add(id);
		pageToken = page.nextPageToken;
		complete = pageToken === undefined;
	}
	/** Whether nothing in the thread is older than this send, as for one that Gmail filed anew. */
	const isNewThread = async (id: string): Promise<boolean | undefined> =>
		decodeGmailThread(await ask({ kind: "thread", id }), id)?.every(
			({ internalDate }) => Number(internalDate) >= since,
		);
	/** For mail with the same people and subject. Undefined when it can't be told. */
	const isCopy = async ({ facts }: SentMessage): Promise<boolean | undefined> => {
		const content = decodeGmailMessage(
			await ask({ kind: "content", id: facts.id }),
			facts.id,
		)?.content();
		if (!content) return undefined;
		if (
			textSha256(content.text) !== evidence.textSha256 ||
			gmailFilesSha256(content.files) !== evidence.attachmentsSha256
		)
			return false;
		return facts.threadId === evidence.threadId || isNewThread(facts.threadId);
	};
	const alike: SentMessage[] = [],
		copies: NativeGmailSendReceiptData[] = [],
		// Gmail lists the newest first. The oldest are the likeliest, and they are read first.
		open = [...ids].toReversed().filter((id) => !isTaken(id));
	if (open.length > MAX_MESSAGES) complete = false;
	for (const id of open.slice(0, MAX_MESSAGES)) {
		const found = await metadata(id);
		if (!found) {
			complete = false;
			continue;
		}
		const date = Number(found.facts.internalDate);
		if (!isGmailSentMail(found.facts.labelIds) || date < since || date > until) continue;
		const messageId = found.receipt.messageIdHeader.trim();
		if (messageId === evidence.messageId) return found.receipt;
		if (!isHubMessageId(messageId) && hasHeaders(found.facts, evidence)) alike.push(found);
	}
	for (const message of alike) {
		const copy = await isCopy(message);
		if (copy) copies.push(message.receipt);
		else if (copy === undefined) complete = false;
	}
	const [only, ...others] = copies;
	if (others.length > 0) return "copies";
	if (!complete) return "partial";
	return only ?? "not_found";
}

interface Known {
	/** When the next look is due. */
	at: number;
	pause: number;
	unreadableSince?: number | undefined;
}
export interface GmailReconciler {
	/** Starts no look any more and resolves once the running ones have ended. */
	close(): Promise<void>;
}
/**
 * Ends uncertain sends by looking at the account's sent mail while the hub is ready: once after the
 * start and then whenever a look is due, one at a time for each account. It never sends anything. If
 * nothing proves the send once Gmail's search has caught up, the owner is asked again.
 */
export function startGmailReconciler(options: {
	readonly reader: Pick<GmailReader, "read">;
	readonly sends: Pick<GmailSends, "open" | "read" | "isTaken" | "end">;
	readonly gate: SchedulerGate;
	readonly clock: TimerClock;
}): GmailReconciler {
	const { reader, sends, gate, clock } = options,
		stop = new AbortController(),
		/** What this run knows of each uncertain send. A restart looks at all of them again. */
		looks = new Map<string, Known>(),
		accounts = new Map<string, Promise<void>>();
	const isRunning = (): boolean => !stop.signal.aborted && gate.state() === "running";

	/** Ends the send if that can be decided now. Otherwise answers how long to wait. */
	async function look(attemptId: string): Promise<number | undefined> {
		const send = sends.read(attemptId);
		if (!send) return undefined;
		const { accountId } = send;
		// Undefined for an answer that says nothing. It only leaves the reading incomplete.
		const answer = async (request: GmailReadRequest) => {
			if (!isRunning()) throw new GmailUnreadable();
			const result = await reader.read(accountId, request, stop.signal, { lane: "background" });
			if (result.ok) return result;
			if (["not_found", "rejected", "malformed"].includes(result.failure)) return undefined;
			throw new GmailUnreadable((result.retryAt ?? 0) - clock.wallMs());
		};
		const metadata = async (id: string): Promise<SentMessage | undefined> => {
			const result = await answer({ kind: "metadata", id }),
				facts = result && decodeGmailMessage(result.json, id);
			if (!facts) return undefined;
			try {
				return { facts, receipt: decodeGmailSendReceipt(id, result.body) };
			} catch {
				return undefined;
			}
		};
		const result = await findSend(
			send,
			async (request) => (await answer(request))?.json,
			(id) => sends.isTaken(send, id),
			metadata,
		);
		const early = send.endedBy + GMAIL_INDEX_DELAY_MS - clock.wallMs();
		if (typeof result === "string" && early > 0) return early;
		if (!isRunning()) throw new GmailUnreadable();
		sends.end(attemptId, result);
		return undefined;
	}
	/** Notes when the next look is due, or forgets the send once it has ended. */
	async function lookAndNote(attemptId: string): Promise<void> {
		const known: Known = looks.get(attemptId) ?? { at: 0, pause: GMAIL_LOOK_AGAIN_MS };
		let wait: number | undefined;
		try {
			wait = await look(attemptId);
			known.unreadableSince = undefined;
		} catch (error) {
			wait = known.pause;
			known.pause = Math.min(MAX_PAUSE_MS, 2 * known.pause);
			if (error instanceof GmailUnreadable) {
				const now = clock.monotonicMs();
				wait = Math.max(wait, Math.min(MAX_PAUSE_MS, error.retryInMs));
				known.unreadableSince ??= now;
				if (isRunning() && now - known.unreadableSince >= GMAIL_UNREADABLE_LIMIT_MS)
					wait = giveUp(attemptId) ? undefined : wait;
			}
		}
		if (wait === undefined) looks.delete(attemptId);
		else looks.set(attemptId, { ...known, at: clock.monotonicMs() + wait });
	}
	function giveUp(attemptId: string): boolean {
		try {
			sends.end(attemptId, "unreadable");
			return true;
		} catch {
			return false;
		}
	}
	/** Starts what is due and says when to come back. */
	function pass(): number {
		if (!isRunning()) return MIN_RETRY_MS;
		const now = clock.monotonicMs(),
			open = sends.open();
		for (const id of looks.keys())
			if (!open.some(({ attemptId }) => attemptId === id)) looks.delete(id);
		let next = now + MAX_WAIT_MS;
		for (const [accountId, all] of Map.groupBy(open, (send) => send.accountId)) {
			const due: string[] = [];
			for (const { attemptId } of all) {
				const at = looks.get(attemptId)?.at ?? now;
				if (at <= now) due.push(attemptId);
				else next = Math.min(next, at);
			}
			if (due.length === 0 || accounts.has(accountId)) continue;
			const work = (async () => {
				for (const attemptId of due) if (isRunning()) await lookAndNote(attemptId);
			})().finally(() => accounts.delete(accountId));
			accounts.set(accountId, work);
		}
		return Math.min(MAX_WAIT_MS, Math.max(MIN_RETRY_MS, Math.ceil(next - now)));
	}
	const loop = (async () => {
		while (!stop.signal.aborted) {
			let wait = MAX_WAIT_MS;
			try {
				wait = pass();
			} catch {
				// The store or the clock failed. The next pass tries again.
			}
			try {
				await clock.after(wait, stop.signal);
			} catch {
				return;
			}
		}
	})();
	return Object.freeze({
		async close(): Promise<void> {
			stop.abort();
			await Promise.all([loop, ...accounts.values()]);
		},
	});
}
