import type { HeaderList } from "@draftyak/protocol/hash";
import { describe, expect, it } from "vitest";
import {
	classifyGmailSend,
	gmailErrorDetails,
	gmailRetryAt,
	isGmailRateLimit,
} from "../../src/channels/gmail/send-outcome.ts";

const NOW = 1_800_000_000_000;
const json = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const googleError = (code: number, reason: string, message = "DYTEST") =>
	json({
		error: { code, message, status: "DYTEST", errors: [{ domain: "global", reason, message }] },
	});

describe("what Gmail's answer to a send proves", () => {
	it.each([
		[200, "accepted"],
		[204, "accepted"],
		[304, "uncertain"],
		[400, "refused"],
		[401, "refused"],
		[403, "refused"],
		[404, "refused"],
		[408, "uncertain"],
		[409, "uncertain"],
		[410, "uncertain"],
		[412, "uncertain"],
		[413, "refused"],
		[418, "uncertain"],
		[422, "uncertain"],
		[429, "limited"],
		[499, "uncertain"],
		[500, "uncertain"],
		[502, "uncertain"],
		[503, "uncertain"],
		[599, "uncertain"],
	] as const)("is told from its status: %i is %s", (status, verdict) => {
		for (const body of [googleError(status, "DYTEST"), new Uint8Array(), json(null)])
			expect(classifyGmailSend(status, body)).toBe(verdict);
	});

	it("tells a limit from a missing permission by Google's reason", () => {
		for (const reason of ["dailyLimitExceeded", "rateLimitExceeded", "userRateLimitExceeded"]) {
			expect(classifyGmailSend(403, googleError(403, reason))).toBe("limited");
			// The same word doesn't make a limit out of another answer.
			expect(classifyGmailSend(400, googleError(400, reason))).toBe("refused");
		}
		expect(classifyGmailSend(403, googleError(403, "insufficientPermissions"))).toBe("refused");
		expect(isGmailRateLimit(429, [])).toBe(true);
	});
});

describe("Google's error answer", () => {
	it("is read only as far as it is one", () => {
		expect(gmailErrorDetails(googleError(400, "invalidArgument", "no"))).toEqual({
			messages: ["no", "no"],
			reasons: ["invalidArgument"],
		});
		for (const body of [
			new Uint8Array(),
			new TextEncoder().encode("<html>"),
			new TextEncoder().encode('{"error":{"code":1,"code":2}}'),
			json([{ error: { message: "no" } }]),
			json({ error: { message: 7, errors: [{ reason: 7 }, null, "x"] } }),
			json({ error: { message: 7, errors: "x" } }),
			json({ error: { errors: [{ reason: "x".repeat(65_536) }] } }),
		])
			expect(gmailErrorDetails(body)).toEqual({ messages: [], reasons: [] });
	});

	it("names the later of the time in its text and in its header", () => {
		const at = (messages: readonly string[], seconds?: string): number | undefined => {
			const headers: HeaderList = seconds === undefined ? [] : [["retry-after", seconds]];
			return gmailRetryAt(messages, headers, NOW);
		};
		const text = [`Limit. Retry after ${new Date(NOW + 60_000).toISOString()}`];
		expect(at([])).toBeUndefined();
		expect(at(["soon"], "later")).toBeUndefined();
		expect(at(text)).toBe(NOW + 60_000);
		expect(at(text, "30")).toBe(NOW + 60_000);
		expect(at(text, "90")).toBe(NOW + 90_000);
		// A wait that nobody can count is one that never ends.
		expect(at(text, "9".repeat(40))).toBe(Number.POSITIVE_INFINITY);
	});
});
