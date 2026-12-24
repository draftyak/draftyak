import type { HeaderList } from "@draftyak/protocol/hash";
import { parseStrict } from "@draftyak/protocol/jcs";
import { parseGmailRetryAfter } from "@draftyak/protocol/retry-after";

export type GmailRetryReason =
	| "concurrent"
	| "http_408"
	| "mail_sending"
	| "not_written"
	| "rate_limited";
export type GmailSendResult =
	/** Only a candidate: the read-back of this id decides whether the message was sent. */
	| { readonly state: "ACCEPTED"; readonly providerId: string }
	| {
			readonly state: "RETRY_WAIT";
			readonly notBefore: number;
			readonly reason: GmailRetryReason;
	  }
	| { readonly state: "NEEDS_REAPPROVAL"; readonly reason: "missed" }
	| { readonly state: "FAILED"; readonly reason: "rejected"; readonly code: string }
	| { readonly state: "UNKNOWN"; readonly reason: "ambiguous" };
export type GmailSendAnswer =
	| { readonly kind: "transport"; readonly written: "none" | "maybe" }
	| {
			readonly kind: "response";
			readonly status: number;
			readonly headers: HeaderList;
			readonly body: Uint8Array;
	  };
export interface GmailRetryWindow {
	readonly now: number;
	readonly deliverBy: number;
	readonly retryAttempt: number;
	readonly jitterMs?: number;
}

const MAX_ANSWER_BYTES = 65_536;
const MAX_ERROR_ROWS = 32;
const MAX_BACKOFF_MS = 300_000;
const MAX_TIME_MS = 8_640_000_000_000_000;
const PROVIDER_ID = /^[!-~]{1,256}$/;
const REASON = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const RETRY_AFTER_TEXT =
	/retry after (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))/i;
const MAIL_SENDING = /\(mail sending\)|mail sending quota exceeded/i;
const CONCURRENT = /too many concurrent requests/i;
const RATE_LIMITS: ReadonlySet<string> = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);

const UNCERTAIN: GmailSendResult = Object.freeze({ state: "UNKNOWN", reason: "ambiguous" });
const MISSED: GmailSendResult = Object.freeze({ state: "NEEDS_REAPPROVAL", reason: "missed" });

const integer = (value: unknown, minimum: number, maximum: number): number => {
	if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum)
		throw new TypeError("Invalid Gmail send outcome input");
	return Number(value);
};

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
		from.flatMap((row) => {
			const text = own(row, key);
			return typeof text === "string" ? [text] : [];
		});
	return {
		messages: texts("message", [error, ...rows]),
		reasons: [...texts("reason", rows), ...texts("status", [error])],
	};
}

export function isGmailRateLimit(status: number, reasons: readonly string[]): boolean {
	return status === 429 || (status === 403 && reasons.some((reason) => RATE_LIMITS.has(reason)));
}

/** The latest time Gmail named. A wait too long to count never ends inside a window. */
export function gmailRetryAt(
	messages: readonly string[],
	headers: HeaderList,
	now: number,
): number | undefined {
	const times = messages.flatMap((message) => {
		const at = Date.parse(RETRY_AFTER_TEXT.exec(message)?.[1] ?? "");
		return Number.isSafeInteger(at) ? [at] : [];
	});
	const header = headers.find(([name]) => name === "retry-after")?.[1];
	if (header !== undefined) {
		const delay = parseGmailRetryAfter(header, () => now);
		if (delay !== null) times.push(now + delay);
		else if (/^[\t ]*\d+[\t ]*$/.test(header)) times.push(Number.POSITIVE_INFINITY);
	}
	return times.length === 0 ? undefined : Math.max(...times);
}

/**
 * What one answer to a Gmail send allows next. A 2xx is only a candidate, a refused request may
 * wait and try again inside its window, and everything else stays uncertain.
 */
export function classifyGmailSend(
	answer: GmailSendAnswer,
	window: GmailRetryWindow,
): GmailSendResult {
	const now = integer(window.now, 0, MAX_TIME_MS),
		deliverBy = integer(window.deliverBy, 0, MAX_TIME_MS),
		attempt = integer(window.retryAttempt, 0, 1_000_000),
		jitter = integer(window.jitterMs ?? 0, 0, 1_000);
	const retry = (reason: GmailRetryReason, at?: number): GmailSendResult => {
		// A mail-sending limit can last for hours, so without its end the window counts as missed.
		if (reason === "mail_sending" && at === undefined) return MISSED;
		const backoff = Math.min(MAX_BACKOFF_MS, 2 ** Math.min(attempt, 19) * 1_000 + jitter),
			notBefore = Math.max(now + backoff, Math.ceil(at ?? 0));
		return !Number.isSafeInteger(notBefore) || now >= deliverBy || notBefore > deliverBy
			? MISSED
			: Object.freeze({ state: "RETRY_WAIT", notBefore, reason });
	};
	if (answer.kind === "transport")
		return answer.written === "none" ? retry("not_written") : UNCERTAIN;
	const { status, headers, body } = answer;
	if (status >= 200 && status < 300) {
		const providerId = own(answerJson(body), "id");
		return typeof providerId === "string" && PROVIDER_ID.test(providerId)
			? Object.freeze({ state: "ACCEPTED", providerId })
			: UNCERTAIN;
	}
	if (status < 400 || status > 499) return UNCERTAIN;
	const { messages, reasons } = gmailErrorDetails(body);
	if (isGmailRateLimit(status, reasons)) {
		const at = gmailRetryAt(messages, headers, now);
		if (messages.some((message) => MAIL_SENDING.test(message))) return retry("mail_sending", at);
		if (messages.some((message) => CONCURRENT.test(message))) return retry("concurrent", at);
		return retry("rate_limited", at);
	}
	if (status === 408) return retry("http_408", gmailRetryAt(messages, headers, now));
	return Object.freeze({
		state: "FAILED",
		reason: "rejected",
		code: reasons.find((reason) => REASON.test(reason)) ?? `http_${status}`,
	});
}
