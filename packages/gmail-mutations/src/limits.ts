import { types } from "node:util";
import { parseGmailRetryAfter } from "@draftyak/protocol/retry-after";

/** Gmail's "Mail sending" limit locks sending for hours; its concurrency limit clears in seconds. */
export type GmailLimit = "mail-sending" | "concurrent-requests" | "rate";
export interface GmailLimitAnswer {
	readonly limit: GmailLimit;
	/** The longest wait the answer names. Without one, a sending lock has no known end. */
	readonly retryAfterMs?: number;
}

/** Errors read from one answer. Google lists one. */
const MAX_ERRORS = 100;
const RATE_REASONS: ReadonlySet<unknown> = new Set([
	"dailyLimitExceeded",
	"rateLimitExceeded",
	"userRateLimitExceeded",
]);
const MAIL_SENDING = /\bmail sending\b/i;
const CONCURRENT = /\btoo many concurrent requests\b/i;
const RETRY_AT =
	/\bretry after ([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2}))/i;

/** An own data member of provider DATA; proxies and accessors have none. */
function member(value: unknown, name: string): unknown {
	if (value === null || typeof value !== "object" || types.isProxy(value)) return undefined;
	const found = Object.getOwnPropertyDescriptor(value, name);
	return found && Object.hasOwn(found, "value") ? found.value : undefined;
}

/** Google's `{error: {message, errors: [{reason, message}]}}`; anything else names nothing. */
function providerError(body: unknown): { messages: string[]; reasons: unknown[] } {
	const error = member(body, "error");
	const errors = member(error, "errors");
	const count = types.isProxy(errors) || !Array.isArray(errors) ? 0 : errors.length;
	const items = Array.from({ length: Math.min(count, MAX_ERRORS) }, (_, index) =>
		member(errors, String(index)),
	);
	return {
		messages: [error, ...items]
			.map((item) => member(item, "message"))
			.filter((text) => typeof text === "string"),
		reasons: items.map((item) => member(item, "reason")),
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
