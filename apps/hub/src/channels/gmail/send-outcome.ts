import type { HeaderList } from "@draftyak/protocol/hash";
import { parseStrict } from "@draftyak/protocol/jcs";
import { parseGmailRetryAfter } from "@draftyak/protocol/retry-after";

/** What an answer to a send proves. Only a read-back or a look at the sent mail proves the send. */
export type GmailSendVerdict = "accepted" | "refused" | "limited" | "uncertain";

/** The answers that prove that Gmail took nothing. */
const REFUSALS: ReadonlySet<number> = new Set([400, 401, 403, 404, 413, 429]);
const MAX_ANSWER_BYTES = 65_536;
const MAX_ERROR_ROWS = 32;
const RETRY_AFTER_TEXT =
	/retry after (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))/i;
const RATE_LIMITS: ReadonlySet<string> = new Set([
	"dailyLimitExceeded",
	"rateLimitExceeded",
	"userRateLimitExceeded",
]);

function own(value: unknown, key: string): unknown {
	return value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.hasOwn(value, key)
		? (value as Record<string, unknown>)[key]
		: undefined;
}
function answerJson(body: Uint8Array): unknown {
	if (body.byteLength < 1 || body.byteLength > MAX_ANSWER_BYTES) return undefined;
	try {
		return parseStrict(body);
	} catch {
		return undefined;
	}
}

/** Google's error answer. Anything else in the body reads as an answer without details. */
export function gmailErrorDetails(body: Uint8Array): {
	readonly messages: readonly string[];
	readonly reasons: readonly string[];
} {
	const error = own(answerJson(body), "error"),
		listed = own(error, "errors"),
		rows = Array.isArray(listed) ? listed.slice(0, MAX_ERROR_ROWS) : [];
	const texts = (key: string, from: readonly unknown[]): string[] =>
		from.map((row) => own(row, key)).filter((text) => typeof text === "string");
	return { messages: texts("message", [error, ...rows]), reasons: texts("reason", rows) };
}

export function isGmailRateLimit(status: number, reasons: readonly string[]): boolean {
	return status === 429 || (status === 403 && reasons.some((reason) => RATE_LIMITS.has(reason)));
}

/** The latest time Gmail named. A wait too long to count never ends. */
export function gmailRetryAt(
	messages: readonly string[],
	headers: HeaderList,
	now: number,
): number | undefined {
	const times = messages
			.map((message) => Date.parse(RETRY_AFTER_TEXT.exec(message)?.[1] ?? ""))
			.filter(Number.isSafeInteger),
		header = headers.find(([name]) => name === "retry-after")?.[1];
	if (header !== undefined) {
		const delay = parseGmailRetryAfter(header, () => now);
		if (delay !== null) times.push(now + delay);
		else if (/^[\t ]*\d+[\t ]*$/.test(header)) times.push(Number.POSITIVE_INFINITY);
	}
	return times.length === 0 ? undefined : Math.max(...times);
}

/** A refusal that comes from a limit isn't tried again either. The owner decides when. */
export function classifyGmailSend(status: number, body: Uint8Array): GmailSendVerdict {
	if (status >= 200 && status < 300) return "accepted";
	// Any other answer, such as a conflict or a timeout, can follow a message that Gmail took.
	if (!REFUSALS.has(status)) return "uncertain";
	return isGmailRateLimit(status, gmailErrorDetails(body).reasons) ? "limited" : "refused";
}
