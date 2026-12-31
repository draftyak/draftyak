import { textSha256 } from "@draftyak/mime";
import { MAX_WAIT_MS, type TimerClock } from "../../kernel/clock.ts";
import type { NativeGmailSendReceiptData } from "../../outbox/gmail-receipt.ts";
import { decodeGmailSendReceipt, isGmailSentMail } from "../../outbox/gmail-send-data.ts";
import type { SchedulerGate } from "../../outbox/scheduler-ports.ts";
import { type ClockReading, MIN_RETRY_MS } from "../../outbox/scheduler-rules.ts";
import {
	beginGmailLooks,
	emptyGmailLook,
	failedGmailLook,
	GMAIL_LONGEST_PAUSE_MS,
	type GmailLooks,
	type GmailNextLook,
	type GmailTimeWindow,
	gmailSendWindow,
	pauseGmailLooks,
} from "./look-rules.ts";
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
/** What one look can ask. */
interface Mailbox {
	/** Undefined for an answer that says nothing. It only leaves the reading incomplete. */
	ask(request: GmailReadRequest): Promise<unknown>;
	metadata(id: string): Promise<SentMessage | undefined>;
	isTaken(providerId: string): boolean;
	/** Whether another send without a proof says the same to the same people. */
	hasTwin(): boolean;
	/** When Gmail can have dated the message, as soon as an answer has shown Gmail's clock. */
	window(): GmailTimeWindow | undefined;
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
 * Looks for one uncertain send in the owner's own sent mail. The hub's Message-ID proves it, whatever
 * date the message has. Gmail may replace that id, so the only copy that says the same to the same
 * people in the time of the request proves it too, but only after a complete reading.
 */
async function findSend(
	{ evidence, namedId }: UncertainGmailSend,
	{ ask, metadata, isTaken, hasTwin, window }: Mailbox,
): Promise<NativeGmailSendReceiptData | GmailUnproven> {
	if (namedId !== null) {
		const named = await metadata(namedId);
		if (named && isGmailSentMail(named.facts.labelIds)) return named.receipt;
	}
	let complete = true;
	async function search(query: string): Promise<readonly string[]> {
		// New mail moves the pages, so a message can be listed twice.
		const ids = new Set<string>();
		let pageToken: string | undefined;
		for (let turn = 0; turn < MAX_PAGES; turn++) {
			const page = decodeGmailSearchPage(
				await ask({ kind: "search", query, ...(pageToken === undefined ? {} : { pageToken }) }),
			);
			if (!page) break;
			for (const id of page.ids) ids.add(id);
			pageToken = page.nextPageToken;
			if (pageToken === undefined) return [...ids];
		}
		complete = false;
		return [...ids];
	}
	/** Reads the sent mail among these, up to the message with the hub's own Message-ID. */
	async function read(
		ids: readonly string[],
	): Promise<{ readonly own?: SentMessage; readonly others: readonly SentMessage[] }> {
		const others: SentMessage[] = [],
			open = ids.filter((id) => !isTaken(id));
		if (open.length > MAX_MESSAGES) complete = false;
		for (const id of open.slice(0, MAX_MESSAGES)) {
			const found = await metadata(id);
			if (!found) complete = false;
			else if (isGmailSentMail(found.facts.labelIds)) {
				if (found.receipt.messageIdHeader.trim() === evidence.messageId)
					return { own: found, others };
				others.push(found);
			}
		}
		return { others };
	}
	const { own } = await read(await search(`rfc822msgid:${evidence.messageId.slice(1, -1)}`));
	if (own) return own.receipt;

	const time = window();
	if (!time) return "partial";
	const { since, until } = time,
		listed = await search(
			`in:sent after:${Math.floor(since / 1_000)} before:${Math.ceil(until / 1_000) + 1}`,
		),
		// Gmail lists the newest first. The oldest are the likeliest, and they are read first.
		found = await read(listed.toReversed());
	if (found.own) return found.own.receipt;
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
	const copies: NativeGmailSendReceiptData[] = [];
	for (const message of found.others) {
		const date = Number(message.facts.internalDate);
		if (
			date < since ||
			date > until ||
			isHubMessageId(message.receipt.messageIdHeader.trim()) ||
			!hasHeaders(message.facts, evidence)
		)
			continue;
		const copy = await isCopy(message);
		if (copy) copies.push(message.receipt);
		else if (copy === undefined) complete = false;
	}
	if (!complete) return "partial";
	const [only, ...others] = copies;
	if (!only) return "not_found";
	return others.length > 0 || hasTwin() ? "copies" : only;
}

interface Known {
	/** When the next look is due. */
	at: number;
	looks: GmailLooks;
}
export interface GmailReconciler {
	/** Starts no look any more and resolves once the running ones have ended. */
	close(): Promise<void>;
}
/**
 * Ends uncertain sends by looking at the account's sent mail while the hub is ready: once after the
 * start and then whenever a look is due, one at a time for each account. It never sends anything. If
 * two looks some minutes apart find nothing, the owner is asked again. A send whose id Gmail has
 * named went out, so it stays open instead and is looked for ever more rarely.
 */
export function startGmailReconciler(options: {
	readonly reader: Pick<GmailReader, "read">;
	readonly sends: Pick<GmailSends, "open" | "read" | "isTaken" | "hasTwin" | "end">;
	readonly gate: SchedulerGate;
	readonly clock: TimerClock;
}): GmailReconciler {
	const { reader, sends, gate, clock } = options,
		stop = new AbortController(),
		/** What this run knows of each uncertain send. A restart looks at all of them again. */
		known = new Map<string, Known>(),
		accounts = new Map<string, Promise<void>>();
	/** Until the first pass: what it finds was left by an earlier run. */
	let isFirst = true;
	const isRunning = (): boolean => !stop.signal.aborted && gate.state() === "running",
		reading = (): ClockReading => ({ wall: clock.wallMs(), mono: clock.monotonicMs() });

	/** Looks once at the sent mail. Throws GmailUnreadable when Gmail couldn't be asked. */
	function look(
		send: UncertainGmailSend,
		{ seen }: GmailLooks,
	): Promise<NativeGmailSendReceiptData | GmailUnproven> {
		let window: GmailTimeWindow | undefined;
		const answer = async (request: GmailReadRequest) => {
			if (!isRunning()) throw new GmailUnreadable();
			const result = await reader.read(send.accountId, request, stop.signal, {
				lane: "background",
			});
			if (result.ok) {
				const { dateMs } = send.evidence;
				window ??= gmailSendWindow({ dateMs, endedBy: send.endedBy }, seen, result.date);
				return result;
			}
			if (["not_found", "rejected", "malformed"].includes(result.failure)) return undefined;
			throw new GmailUnreadable((result.retryAt ?? 0) - clock.wallMs());
		};
		return findSend(send, {
			ask: async (request) => (await answer(request))?.json,
			async metadata(id) {
				const result = await answer({ kind: "metadata", id }),
					facts = result && decodeGmailMessage(result.json, id);
				if (!facts) return undefined;
				try {
					return { facts, receipt: decodeGmailSendReceipt(id, result.body) };
				} catch {
					return undefined;
				}
			},
			isTaken: (id) => sends.isTaken(send, id),
			hasTwin: () => sends.hasTwin(send),
			window: () => window,
		});
	}
	/** Ends the send if that can be decided now. Otherwise says when to look again. */
	async function decide(attemptId: string, looks: GmailLooks): Promise<GmailNextLook | undefined> {
		const send = sends.read(attemptId);
		if (!send) return undefined;
		const began = reading(),
			isNamed = send.namedId !== null;
		let result: NativeGmailSendReceiptData | GmailUnproven,
			retryInMs = 0;
		try {
			result = await look(send, looks);
		} catch (error) {
			if (!(error instanceof GmailUnreadable)) throw error;
			result = "unreadable";
			retryInMs = error.retryInMs;
		}
		if (!isRunning()) result = "unreadable";
		if (typeof result === "string") {
			const next =
				result === "partial" || result === "unreadable"
					? failedGmailLook(looks, retryInMs)
					: isNamed
						? pauseGmailLooks(looks)
						: emptyGmailLook(looks, began, send.endedBy);
			if (next.waitMs !== undefined) return next;
			// Gmail took what it named, so the owner is never asked to send that again.
			if (isNamed || !isRunning()) return { looks: next.looks, waitMs: GMAIL_LONGEST_PAUSE_MS };
		}
		sends.end(attemptId, result);
		return undefined;
	}
	/** Notes when the next look is due, or forgets the send once it has ended. */
	async function lookAndNote(attemptId: string): Promise<void> {
		const looks = known.get(attemptId)?.looks;
		if (!looks) return;
		let next: GmailNextLook | undefined;
		try {
			next = await decide(attemptId, looks);
		} catch {
			// The store failed. The next look can end the send as this one would have.
			next = pauseGmailLooks(looks);
		}
		if (next?.waitMs === undefined) known.delete(attemptId);
		else known.set(attemptId, { looks: next.looks, at: clock.monotonicMs() + next.waitMs });
	}
	/** Starts what is due and says when to come back. */
	function pass(): number {
		if (!isRunning()) return MIN_RETRY_MS;
		const now = reading(),
			open = sends.open();
		for (const id of known.keys())
			if (!open.some(({ attemptId }) => attemptId === id)) known.delete(id);
		for (const { attemptId } of open)
			if (!known.has(attemptId))
				known.set(attemptId, { at: now.mono, looks: beginGmailLooks(now, isFirst) });
		isFirst = false;
		let next = now.mono + MAX_WAIT_MS;
		for (const [accountId, all] of Map.groupBy(open, (send) => send.accountId)) {
			const due: string[] = [];
			for (const { attemptId } of all) {
				const at = known.get(attemptId)?.at ?? now.mono;
				if (at <= now.mono) due.push(attemptId);
				else next = Math.min(next, at);
			}
			if (due.length === 0 || accounts.has(accountId)) continue;
			const work = (async () => {
				for (const attemptId of due) if (isRunning()) await lookAndNote(attemptId);
			})().finally(() => accounts.delete(accountId));
			accounts.set(accountId, work);
		}
		return Math.min(MAX_WAIT_MS, Math.max(MIN_RETRY_MS, Math.ceil(next - now.mono)));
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
