import { parseGmailRetryAfter } from "@draftyak/protocol/retry-after";
import { copyHistoryData } from "./history/page.ts";

/** Gmail's "Mail sending" limit locks sending for hours; its concurrency limit clears in seconds. */
export type GmailLimit = "mail-sending" | "concurrent-requests" | "rate";
export interface GmailLimitAnswer {
	readonly limit: GmailLimit;
	/** The longest wait the answer names. Without one, a sending lock has no known end. */
	readonly retryAfterMs?: number;
}

const RATE_REASONS: ReadonlySet<unknown> = new Set([
	"dailyLimitExceeded",
	"rateLimitExceeded",
	"userRateLimitExceeded",
]);
const MAIL_SENDING = /\bmail sending\b/i;
const CONCURRENT = /\btoo many concurrent requests\b/i;
const RETRY_AT =
	/\bretry after ([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2}))/i;

const isRow = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** Google's `{error: {message, errors: [{reason, message}]}}`; anything else names nothing. */
function providerError(body: unknown): { messages: string[]; reasons: unknown[] } {
	let error: unknown;
	try {
		const copied = copyHistoryData(body);
		error = isRow(copied) ? copied.error : undefined;
	} catch {
		// Unreadable provider DATA leaves the status as the only evidence.
	}
	if (!isRow(error)) return { messages: [], reasons: [] };
	const items = Array.isArray(error.errors) ? error.errors.filter(isRow) : [];
	return {
		messages: [error, ...items]
			.map((item) => item.message)
			.filter((text) => typeof text === "string"),
		reasons: items.map((item) => item.reason),
	};
}

/** A 429 names a limit without its text, which therefore gets little time; a 403 needs its text. */
export function limitTextSignal(status: number, signal: AbortSignal): AbortSignal {
	return status === 429 ? AbortSignal.any([signal, AbortSignal.timeout(2_000)]) : signal;
}

/** Which Gmail limit an answer reports, or undefined when it reports none. */
export function gmailLimit(
	status: number,
	retryAfter: string | null,
	body: unknown,
	readNow: () => number = Date.now,
): GmailLimitAnswer | undefined {
	if (status !== 403 && status !== 429) return undefined;
	const { messages, reasons } = providerError(body);
	if (status === 403 && !reasons.some((reason) => RATE_REASONS.has(reason))) return undefined;
	const says = (pattern: RegExp): boolean => messages.some((text) => pattern.test(text));
	const limit = says(MAIL_SENDING)
		? "mail-sending"
		: says(CONCURRENT)
			? "concurrent-requests"
			: "rate";
	const waits = [
		parseGmailRetryAfter(retryAfter, readNow),
		...messages.map((text) => Date.parse(RETRY_AT.exec(text)?.[1] ?? "") - readNow()),
	].filter((wait): wait is number => wait !== null && Number.isSafeInteger(wait));
	return Object.freeze({
		limit,
		...(waits.length === 0 ? {} : { retryAfterMs: Math.max(0, ...waits) }),
	});
}
