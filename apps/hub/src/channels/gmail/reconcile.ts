import { textSha256 } from "@draftyak/mime";
import { type Clock, systemClock } from "../../kernel/clock.ts";
import {
	decodeGmailMessage,
	decodeGmailSearchPage,
	decodeGmailThread,
	type GmailMessageFacts,
	type GmailSearchPage,
	gmailAddressList,
	gmailSentReference,
	isGmailSentMail,
} from "./readback.ts";
import type { GmailReader, GmailReadRequest } from "./readback-http.ts";
import {
	GmailSendError,
	type GmailSendEvidence,
	gmailAddressesSha256,
	gmailSubjectSha256,
	isHubMessageId,
} from "./send-evidence.ts";
import type {
	GmailSend,
	GmailSends,
	GmailSentReference,
	GmailSettlement,
} from "./sent-evidence.ts";

/** The clock rule allows the hub and Gmail to differ by two minutes. */
const SKEW_MS = 120_000;
/** Gmail's search can trail a send, so finding nothing earlier than this proves nothing. */
export const GMAIL_INDEX_DELAY_MS = 120_000;
export const GMAIL_RECONCILE_RETRY_MS = 30_000;
/** Gmail stayed unreadable for a day: the owner decides instead of waiting on. */
export const GMAIL_RECONCILE_LIMIT_MS = 86_400_000;
const MAX_PAGES = 5;
const MAX_MESSAGES = 100;
const MAX_CHECKED = 64;

export type GmailReconcileReport =
	| { readonly state: "SENT"; readonly reference: GmailSentReference }
	| { readonly state: "UNKNOWN"; readonly retryAt: number }
	| { readonly state: "NEEDS_REAPPROVAL"; readonly reason: "not_found" };
export interface GmailReconciler {
	/** Looks for one uncertain send among the account's sent mail. It never sends anything. */
	reconcile(
		attemptId: string,
		signal: AbortSignal,
		within?: GmailSettlement,
	): Promise<GmailReconcileReport>;
	/** Checks every uncertain send that is due; returns when the next one is, or null for none. */
	check(signal: AbortSignal, within?: GmailSettlement): Promise<number | null>;
}
type Finding =
	| { readonly kind: "match"; readonly reference: GmailSentReference }
	/** Gmail answered, and nothing in it proves the send. */
	| { readonly kind: "unproven" }
	| { readonly kind: "unreadable"; readonly retryAt: number };

const UNPROVEN: Finding = Object.freeze({ kind: "unproven" });

class GmailUnreadable extends Error {
	readonly retryAt: number;
	constructor(retryAt: number) {
		super("Gmail unreadable");
		this.retryAt = retryAt;
	}
}

function addressesDigest(values: readonly string[]): string | undefined {
	const [value, ...others] = values;
	if (value === undefined) return gmailAddressesSha256([]);
	const addresses = others.length > 0 ? undefined : gmailAddressList(value);
	return addresses && gmailAddressesSha256(addresses);
}

function sameHeaders(message: GmailMessageFacts, evidence: GmailSendEvidence): boolean {
	const subjects = message.header("Subject");
	return (
		addressesDigest(message.header("To")) === evidence.toSha256 &&
		addressesDigest(message.header("Cc")) === evidence.ccSha256 &&
		subjects.length < 2 &&
		gmailSubjectSha256(subjects[0] ?? "") === evidence.subjectSha256
	);
}

/**
 * Settles uncertain sends from the owner's own sent mail. Only a complete reading proves
 * anything, and when none does the owner is asked again; the message is never sent again here.
 */
export function createGmailReconciler(options: {
	readonly reader: GmailReader;
	readonly sends: GmailSends;
	readonly clock?: Pick<Clock, "wallMs">;
	/** Gmail's Message-ID search. Off until it is shown to find mail sent this way. */
	readonly searchMessageId?: boolean;
}): GmailReconciler {
	const { reader, sends } = options,
		clock = options.clock ?? systemClock,
		searchMessageId = options.searchMessageId === true,
		waiting = new Map<string, number>(),
		running = new Set<string>();

	async function find(send: GmailSend, signal: AbortSignal): Promise<Finding> {
		const { accountId, candidate, changedAt, evidence } = send,
			since = evidence.dateMs - SKEW_MS;
		// Undefined for an answer that says nothing; it can only leave the scan incomplete.
		const read = async (request: GmailReadRequest): Promise<unknown> => {
			const answer = await reader.read(accountId, request, signal, { purpose: "background" });
			if (answer.ok) return answer.json;
			if (["not_found", "rejected", "malformed"].includes(answer.failure)) return undefined;
			throw new GmailUnreadable(
				Math.max(answer.retryAt ?? 0, clock.wallMs() + GMAIL_RECONCILE_RETRY_MS),
			);
		};
		const message = async (
			id: string,
			format: "metadata" | "full",
		): Promise<GmailMessageFacts | undefined> => {
			const facts = decodeGmailMessage(await read({ kind: "message", id, format }));
			return facts?.id === id ? facts : undefined;
		};
		const search = async (
			query: string,
			pageToken?: string,
		): Promise<GmailSearchPage | undefined> =>
			decodeGmailSearchPage(
				await read({ kind: "search", query, ...(pageToken === undefined ? {} : { pageToken }) }),
			);
		const own = (facts: GmailMessageFacts | undefined): GmailSentReference | undefined => {
			const found = facts && gmailSentReference(facts);
			return found && found.messageId === evidence.messageId && found.internalDate >= since
				? found
				: undefined;
		};

		// An answer that already proves another send can't be stored for this one.
		if (candidate !== null && sends.verified(accountId, candidate) === undefined) {
			const facts = await message(candidate, "metadata"),
				found = facts && gmailSentReference(facts);
			if (found) return { kind: "match", reference: found };
		}
		if (searchMessageId) {
			const page = await search(`rfc822msgid:${evidence.messageId.slice(1, -1)}`);
			for (const row of page?.rows.slice(0, MAX_CHECKED) ?? []) {
				const found = own(await message(row.id, "metadata"));
				if (found) return { kind: "match", reference: found };
			}
		}

		const query = `in:sent after:${Math.floor(since / 1_000)}`,
			rows = new Map<string, string>();
		let token: string | null | undefined;
		for (let turn = 0; turn < MAX_PAGES && token !== null; turn++) {
			const page = await search(query, token);
			if (!page) break;
			// Mail that already proves another send can't prove this one.
			for (const row of page.rows)
				if (sends.verified(accountId, row.id) === undefined) rows.set(row.id, row.threadId);
			token = page.nextPageToken;
		}
		const inThread = (threadId: string): boolean =>
				evidence.threadId === null || threadId === evidence.threadId,
			ordered = [...rows].sort(
				([, left], [, right]) => Number(inThread(right)) - Number(inThread(left)),
			),
			copies: GmailSentReference[] = [];
		let complete = token === null && ordered.length <= MAX_MESSAGES;

		/** Whether one sent message is a copy of this send, or undefined when that can't be told. */
		const isCopy = async (
			facts: GmailMessageFacts,
			found: GmailSentReference,
		): Promise<boolean | undefined> => {
			if (
				found.internalDate < since ||
				found.internalDate > changedAt + SKEW_MS ||
				isHubMessageId(found.messageId) ||
				!inThread(found.threadId) ||
				!sameHeaders(facts, evidence)
			)
				return false;
			const full = await message(found.providerId, "full"),
				text = full?.text();
			if (
				full === undefined ||
				text === undefined ||
				full.threadId !== found.threadId ||
				!isGmailSentMail(full.labelIds) ||
				!sameHeaders(full, evidence)
			)
				return undefined;
			if (textSha256(text) !== evidence.textSha256) return false;
			if (evidence.threadId !== null) return true;
			// This send started its thread, so no older mail can be in it.
			const thread = decodeGmailThread(
				await read({ kind: "thread", id: found.threadId }),
				found.threadId,
			);
			return thread?.every((item) => Number(item.internalDate) >= since);
		};
		for (const [id, threadId] of ordered.slice(0, MAX_MESSAGES)) {
			const facts = await message(id, "metadata"),
				exact = own(facts);
			if (exact) return { kind: "match", reference: exact };
			if (facts?.threadId !== threadId) {
				complete = false;
				continue;
			}
			const found = gmailSentReference(facts),
				copy = found && (await isCopy(facts, found));
			if (found && copy) copies.push(found);
			else if (found && copy === undefined) complete = false;
		}
		// Gmail's answer to an equal send belongs to that send, even before it is read back.
		const [only, ...others] = copies.filter((copy) => !sends.answersAnother(send, copy.providerId));
		return complete && only !== undefined && others.length === 0
			? { kind: "match", reference: only }
			: UNPROVEN;
	}

	/** What the stored attempt says now, for a check that lost to another one. */
	function stored(attemptId: string): GmailReconcileReport {
		const send = sends.read(attemptId);
		if (send?.sent) return Object.freeze({ state: "SENT", reference: send.sent });
		if (send?.state === "NEEDS_REAPPROVAL")
			return Object.freeze({ state: "NEEDS_REAPPROVAL", reason: "not_found" });
		if (send?.state !== "UNKNOWN") throw new GmailSendError();
		return Object.freeze({
			state: "UNKNOWN",
			retryAt: clock.wallMs() + GMAIL_RECONCILE_RETRY_MS,
		});
	}

	async function reconcile(
		attemptId: string,
		signal: AbortSignal,
		within?: GmailSettlement,
	): Promise<GmailReconcileReport> {
		const opened = sends.openUncertain(attemptId);
		if (!opened) return stored(attemptId);
		const started = clock.wallMs(),
			age = started - opened.send.changedAt;
		let finding: Finding;
		try {
			finding = await find(opened.send, signal);
		} catch (error) {
			if (!(error instanceof GmailUnreadable)) throw error;
			finding = { kind: "unreadable", retryAt: error.retryAt };
		}
		signal.throwIfAborted();
		if (finding.kind === "unreadable" && age < GMAIL_RECONCILE_LIMIT_MS)
			return Object.freeze({ state: "UNKNOWN", retryAt: finding.retryAt });
		if (finding.kind !== "match" && age < GMAIL_INDEX_DELAY_MS)
			return Object.freeze({
				state: "UNKNOWN",
				retryAt: Math.max(
					started + GMAIL_RECONCILE_RETRY_MS,
					opened.send.changedAt + GMAIL_INDEX_DELAY_MS,
				),
			});
		try {
			if (finding.kind === "match") {
				sends.settleSent(opened.handle, finding.reference, "reconcile", within);
				return Object.freeze({ state: "SENT", reference: finding.reference });
			}
			sends.settleUnproven(opened.handle, within);
			return Object.freeze({ state: "NEEDS_REAPPROVAL", reason: "not_found" });
		} catch {
			return stored(attemptId);
		}
	}

	return Object.freeze({
		reconcile,
		async check(signal: AbortSignal, within?: GmailSettlement): Promise<number | null> {
			const open = sends.uncertain(MAX_CHECKED);
			for (const id of waiting.keys())
				if (!open.some((send) => send.attemptId === id)) waiting.delete(id);
			for (const { attemptId } of open) {
				if (running.has(attemptId) || (waiting.get(attemptId) ?? 0) > clock.wallMs()) continue;
				running.add(attemptId);
				try {
					const report = await reconcile(attemptId, signal, within);
					if (report.state === "UNKNOWN") waiting.set(attemptId, report.retryAt);
					else waiting.delete(attemptId);
				} finally {
					running.delete(attemptId);
				}
			}
			return waiting.size === 0 ? null : Math.min(...waiting.values());
		},
	});
}
