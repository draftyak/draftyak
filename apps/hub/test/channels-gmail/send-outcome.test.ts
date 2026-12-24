import { describe, expect, it } from "vitest";
import {
	classifyGmailSend,
	type GmailRetryWindow,
	type GmailSendAnswer,
} from "../../src/channels/gmail/send-outcome.ts";

const NOW = 1_800_000_000_000;
const window: GmailRetryWindow = { now: NOW, deliverBy: NOW + 600_000, retryAttempt: 0 };
const json = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const answer = (
	status: number,
	value: unknown,
	headers: readonly (readonly [string, string])[] = [],
): GmailSendAnswer => ({
	kind: "response",
	status,
	headers,
	body: value instanceof Uint8Array ? value : json(value),
});
const googleError = (code: number, message: string, reason: string) => ({
	error: { code, message, status: "DYTEST", errors: [{ domain: "global", reason, message }] },
});
const unknown = { state: "UNKNOWN", reason: "ambiguous" };
const missed = { state: "NEEDS_REAPPROVAL", reason: "missed" };

describe("Gmail send outcomes", () => {
	it("treats a 2xx id as a candidate and never as proof", () => {
		expect(classifyGmailSend(answer(200, { id: "18f0c", threadId: "18f0c" }), window)).toEqual({
			state: "ACCEPTED",
			providerId: "18f0c",
		});
		for (const body of [
			{},
			{ id: 7 },
			{ id: "" },
			{ id: "two words" },
			{ id: "x".repeat(257) },
			[{ id: "18f0c" }],
			json({ id: "18f0c", padding: "x".repeat(65_536) }),
			new Uint8Array(),
			new TextEncoder().encode('{"id":"a","id":"b"}'),
			new TextEncoder().encode("<html>"),
		])
			expect(classifyGmailSend(answer(200, body), window)).toEqual(unknown);
	});

	it("keeps every answer without a proven effect uncertain", () => {
		for (const status of [500, 502, 503, 504, 599, 304])
			expect(
				classifyGmailSend(answer(status, googleError(status, "no", "backendError")), window),
			).toEqual(unknown);
		expect(classifyGmailSend({ kind: "transport", written: "maybe" }, window)).toEqual(unknown);
	});

	it("retries a request that never left, with a growing and capped delay", () => {
		const at = (retryAttempt: number, jitterMs = 0) =>
			classifyGmailSend(
				{ kind: "transport", written: "none" },
				{ ...window, deliverBy: NOW + 86_400_000, retryAttempt, jitterMs },
			);
		expect(at(0)).toEqual({ state: "RETRY_WAIT", notBefore: NOW + 1_000, reason: "not_written" });
		expect(at(4, 250)).toMatchObject({ notBefore: NOW + 16_250 });
		expect(at(40)).toMatchObject({ notBefore: NOW + 300_000 });
	});

	it("waits for the later of the time in the message and the Retry-After header", () => {
		const text = new Date(NOW + 60_000).toISOString(),
			body = googleError(
				429,
				`User-rate limit exceeded.  Retry after ${text}`,
				"rateLimitExceeded",
			);
		expect(classifyGmailSend(answer(429, body, [["retry-after", "30"]]), window)).toEqual({
			state: "RETRY_WAIT",
			notBefore: NOW + 60_000,
			reason: "rate_limited",
		});
		expect(classifyGmailSend(answer(429, body, [["retry-after", "90"]]), window)).toMatchObject({
			notBefore: NOW + 90_000,
		});
	});

	it("tells the three rate limits apart", () => {
		const reason = (status: number, message: string, name: string) =>
			classifyGmailSend(
				answer(status, googleError(status, message, name), [["retry-after", "5"]]),
				window,
			);
		expect(reason(429, "Retry later (Mail sending)", "rateLimitExceeded")).toMatchObject({
			reason: "mail_sending",
		});
		expect(reason(429, "Too many concurrent requests for user", "rateLimitExceeded")).toMatchObject(
			{ reason: "concurrent" },
		);
		expect(reason(403, "Quota", "userRateLimitExceeded")).toMatchObject({
			reason: "rate_limited",
		});
		expect(classifyGmailSend(answer(408, {}), window)).toMatchObject({ reason: "http_408" });
	});

	it("ends a wait past the deadline as missed and never as a late retry", () => {
		const limited = (headers: readonly (readonly [string, string])[], message = "Slow down") =>
			classifyGmailSend(
				answer(429, googleError(429, message, "rateLimitExceeded"), headers),
				window,
			);
		expect(limited([["retry-after", "600"]])).toMatchObject({ notBefore: window.deliverBy });
		expect(limited([["retry-after", "601"]])).toEqual(missed);
		expect(limited([["retry-after", "9".repeat(40)]])).toEqual(missed);
		expect(limited([], "Limit exceeded (Mail sending)")).toEqual(missed);
		expect(limited([], "Limit. Retry after 2100-01-01T00:00:00.000Z (Mail sending)")).toEqual(
			missed,
		);
		for (const now of [window.deliverBy, window.deliverBy + 1])
			expect(classifyGmailSend(answer(429, {}), { ...window, now })).toEqual(missed);
	});

	it("reports a refused request with Google's reason only when it is a plain name", () => {
		expect(
			classifyGmailSend(answer(403, googleError(403, "no", "insufficientPermissions")), window),
		).toEqual({ state: "FAILED", reason: "rejected", code: "insufficientPermissions" });
		expect(classifyGmailSend(answer(400, googleError(400, "no", "<b>x</b>")), window)).toEqual({
			state: "FAILED",
			reason: "rejected",
			code: "DYTEST",
		});
		expect(classifyGmailSend(answer(404, new Uint8Array()), window)).toMatchObject({
			code: "http_404",
		});
	});

	it("refuses unusable clock and attempt values", () => {
		for (const change of [
			{ now: Number.NaN },
			{ deliverBy: -1 },
			{ retryAttempt: 0.5 },
			{ jitterMs: 1_001 },
		])
			expect(() =>
				classifyGmailSend({ kind: "transport", written: "none" }, { ...window, ...change }),
			).toThrow(TypeError);
	});
});
