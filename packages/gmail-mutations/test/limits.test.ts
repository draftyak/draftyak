import { describe, expect, it } from "vitest";
import { gmailLimit } from "../src/limits.ts";

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const now = () => NOW;
const answer = (message: string, reason = "rateLimitExceeded") => ({
	error: {
		code: 429,
		message,
		status: "RESOURCE_EXHAUSTED",
		errors: [{ domain: "usageLimits", message, reason }],
	},
});

describe("Gmail limit answers", () => {
	it.each([
		[
			"mail-sending",
			"User-rate limit exceeded.  Retry after 2026-01-02T05:04:05.000Z (Mail sending)",
			7_200_000,
		],
		["mail-sending", "Mail sending quota exceeded", undefined],
		["concurrent-requests", "Too many concurrent requests for user", undefined],
		["concurrent-requests", "Too many concurrent requests", undefined],
		["rate", "User-rate limit exceeded.  Retry after 2026-01-02T03:04:06Z", 1_000],
		["rate", "Quota exceeded for quota metric 'Queries'", undefined],
	] as const)("names %s for %j", (limit, message, retryAfterMs) => {
		for (const status of [403, 429]) {
			const result = gmailLimit(status, null, answer(message), now);
			expect(result).toEqual({ limit, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
			expect(Object.isFrozen(result)).toBe(true);
		}
	});

	it("keeps the longer of the header's and the message's wait", () => {
		const body = answer("Retry after 2026-01-02T04:04:05Z (Mail sending)");
		expect(gmailLimit(429, "60", body, now)).toEqual({
			limit: "mail-sending",
			retryAfterMs: 3_600_000,
		});
		expect(gmailLimit(429, "86400", body, now)).toEqual({
			limit: "mail-sending",
			retryAfterMs: 86_400_000,
		});
		expect(gmailLimit(429, "Fri, 02 Jan 2026 03:05:05 GMT", undefined, now)).toEqual({
			limit: "rate",
			retryAfterMs: 60_000,
		});
	});

	it("turns a time already past into no further wait", () => {
		const body = answer("Retry after 2026-01-02T03:04:04+00:00 (Mail sending)");
		expect(gmailLimit(429, null, body, now)).toEqual({ limit: "mail-sending", retryAfterMs: 0 });
	});

	it.each([
		"Retry after tomorrow (Mail sending)",
		"Retry after 2026-13-40T99:99:99Z (Mail sending)",
		"Retry after 2026-01-02 (Mail sending)",
	])("does not invent a wait for %j", (message) => {
		expect(gmailLimit(429, "soon", answer(message), now)).toEqual({ limit: "mail-sending" });
	});

	it("takes a limit named only in the detailed errors", () => {
		const body = {
			error: {
				errors: [
					{ reason: "userRateLimitExceeded" },
					{ reason: "userRateLimitExceeded", message: "Mail sending" },
				],
			},
		};
		expect(gmailLimit(403, null, body, now)).toEqual({ limit: "mail-sending" });
	});

	it("reads the first hundred detailed errors only", () => {
		const errors = Array.from({ length: 99 }, () => ({ reason: "forbidden" }));
		const limited = { reason: "rateLimitExceeded" };
		expect(gmailLimit(403, null, { error: { errors: [...errors, limited] } }, now)).toEqual({
			limit: "rate",
		});
		const later = [...errors, errors[0], limited];
		expect(gmailLimit(403, null, { error: { errors: later } }, now)).toBeUndefined();
	});

	it.each(["forbidden", "insufficientPermissions", "domainPolicy", "RATELIMITEXCEEDED"])(
		"leaves a 403 for %s a refusal whatever its text says",
		(reason) => {
			const body = answer("Mail sending: too many concurrent requests", reason);
			expect(gmailLimit(403, "60", body, now)).toBeUndefined();
		},
	);

	it.each(["dailyLimitExceeded", "rateLimitExceeded", "userRateLimitExceeded"])(
		"takes a 403 for %s as a limit",
		(reason) => {
			expect(gmailLimit(403, null, answer("Limit Exceeded", reason), now)).toEqual({
				limit: "rate",
			});
		},
	);

	it.each([200, 400, 401, 404, 409, 500, 503])("reports no limit for HTTP %i", (status) => {
		expect(gmailLimit(status, "60", answer("Mail sending"), now)).toBeUndefined();
	});

	it("takes no evidence from malformed or active bodies", () => {
		let touched = 0;
		const active = {
			get error() {
				touched++;
				return answer("Mail sending").error;
			},
		};
		const proxy = new Proxy(answer("Mail sending"), {
			get() {
				touched++;
				return undefined;
			},
		});
		const revoked = Proxy.revocable([], {});
		revoked.revoke();
		for (const body of [
			undefined,
			null,
			"Mail sending",
			["Mail sending"],
			{ error: "Mail sending" },
			{ error: ["Mail sending"] },
			{ error: { message: ["Mail sending"], errors: "rateLimitExceeded" } },
			{ error: { message: 7, errors: [null, "rateLimitExceeded", [{ reason: "x" }]] } },
			active,
			proxy,
			{ error: proxy },
			{ error: { errors: revoked.proxy } },
			{ error: { errors: [proxy] } },
		]) {
			expect(gmailLimit(403, "60", body, now)).toBeUndefined();
			expect(gmailLimit(429, "60", body, now)).toEqual({ limit: "rate", retryAfterMs: 60_000 });
		}
		expect(touched).toBe(0);
	});
});
