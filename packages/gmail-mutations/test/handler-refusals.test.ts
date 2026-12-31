import { inspect } from "node:util";
import {
	createPluginContext,
	HostError,
	memoryHost,
	type PluginContext,
	PluginError,
} from "@draftyak/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mutateGmail } from "../src/mutate.ts";
import { MAX_OBSERVATION_BYTES } from "../src/observe.ts";

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const PRIVATE = "DYTEST-private-text";
const LIMITED = '{"error":{"errors":[{"reason":"rateLimitExceeded"}]}}';
const MINUTE = { "retry-after": "60" };

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** Archives m1, m2 and so on. Each request gets the next answer; no other request may follow. */
async function archive(
	count: number,
	answers: readonly (Response | Error)[],
	signal = new AbortController().signal,
) {
	const host = memoryHost(() => {
		throw new Error("Unexpected host call");
	});
	let asked = 0;
	const fetch: PluginContext["fetch"] = async () => {
		const answer = answers[asked++];
		if (answer instanceof Response) return answer;
		throw answer;
	};
	const messages = Array.from({ length: count }, (_, index) => ({
		kind: "email" as const,
		providerId: `m${index + 1}`,
	}));
	try {
		const context = createPluginContext({ plugin: "DYTEST-gmail-refusals" }, host, signal);
		const result: unknown = await mutateGmail({ op: "archive", messages }, { ...context, fetch });
		return { result, asked };
	} catch (error) {
		if (!(error instanceof PluginError)) throw error;
		expect(error.message).toBe(error.result.code);
		expect(inspect(error, { depth: 9, showHidden: true })).not.toContain(PRIVATE);
		return { result: error.result, asked };
	} finally {
		host.close();
	}
}

const confirmed = (id: string, labelIds = ["UNREAD"]) =>
	Response.json({ id, threadId: "t1", labelIds });
const refused = (
	status: number,
	reason?: string,
	message = PRIVATE,
	headers: Record<string, string> = {},
) =>
	Response.json(
		{
			error: {
				code: status,
				message,
				status: PRIVATE,
				errors: [{ domain: PRIVATE, message, reason }],
			},
		},
		{ status, headers },
	);
/** An answer that goes on after this text as the test says, and what became of it. */
function open(
	status: number,
	text: string,
	next: (body: ReadableStreamDefaultController<Uint8Array>) => void,
) {
	const facts = { cancels: 0, reading: Promise.withResolvers<void>() };
	let sent = false;
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				if (sent) next(controller);
				else controller.enqueue(new TextEncoder().encode(text));
				if (sent) facts.reading.resolve();
				sent = true;
			},
			cancel() {
				facts.cancels++;
			},
		},
		{ highWaterMark: 0 },
	);
	return { answer: new Response(body, { status, headers: MINUTE }), facts };
}
const brokenOff = (status: number, text: string, cause: Error = new Error(PRIVATE)) =>
	open(status, text, (body) => body.error(cause)).answer;

describe("Gmail's refusals of a label change", () => {
	it.each([
		[400, "invalidArgument", "INVALID_INPUT"],
		[400, "failedPrecondition", "INVALID_INPUT"],
		[401, "authError", "AUTH_EXPIRED"],
		[403, "insufficientPermissions", "PERMISSION_DENIED"],
		[403, "domainPolicy", "PERMISSION_DENIED"],
		[403, undefined, "PERMISSION_DENIED"],
		[404, "notFound", "NOT_FOUND"],
		[201, undefined, "TRANSIENT"],
		[302, undefined, "TRANSIENT"],
		[405, "methodNotAllowed", "TRANSIENT"],
		[409, "aborted", "TRANSIENT"],
		[412, "conditionNotMet", "TRANSIENT"],
		[500, "backendError", "TRANSIENT"],
		[502, undefined, "TRANSIENT"],
		[503, "rateLimitExceeded", "TRANSIENT"],
		[504, undefined, "TRANSIENT"],
	] as const)("maps HTTP %i/%s to %s and stops there", async (status, reason, code) => {
		const answer = refused(status, reason, PRIVATE, MINUTE);
		expect(await archive(2, [answer])).toEqual({ result: { code }, asked: 1 });
		expect(answer.body?.locked).toBe(false);
	});

	it.each([400, 401, 404, 503])("closes an HTTP %i answer without reading it", async (status) => {
		const { answer, facts } = open(status, PRIVATE, () => {});
		await archive(1, [answer]);
		expect(facts.cancels).toBe(1);
	});

	it.each([
		["User-rate limit exceeded.  Retry after 2026-01-02T05:04:05.000Z (Mail sending)", 7_200_000],
		["User-rate limit exceeded.  Retry after 2026-01-02T03:04:06Z", 1_000],
		["Too many concurrent requests for user", undefined],
		["Quota exceeded for quota metric 'Queries'", undefined],
		[PRIVATE, undefined],
		["Retry after 2026-01-02T03:04:04Z", 0],
		["Retry after 9999-12-31T23:59:59Z", Date.UTC(9999, 11, 31, 23, 59, 59) - NOW],
		["Retry after 99999-12-31T23:59:59Z", undefined],
	])("names the limit and the wait of %j", async (message, retryAfterMs) => {
		const result = {
			code: "RATE_LIMITED",
			...(retryAfterMs === undefined ? {} : { retryAfterMs }),
		};
		for (const [status, reason] of [
			[403, "rateLimitExceeded"],
			[403, "userRateLimitExceeded"],
			[429, "rateLimitExceeded"],
			[429, undefined],
		] as const)
			expect(await archive(2, [refused(status, reason, message)])).toEqual({ result, asked: 1 });
	});

	it.each([
		["60", 60_000],
		["Fri, 02 Jan 2026 03:05:05 GMT", 60_000],
		["Thu, 01 Jan 2026 00:00:00 GMT", 0],
		["86400000", 86_400_000_000],
		["9".repeat(30), undefined],
		["-1", undefined],
		[PRIVATE, undefined],
	])("takes the wait from the header %j", async (header, retryAfterMs) => {
		const result = {
			code: "RATE_LIMITED",
			...(retryAfterMs === undefined ? {} : { retryAfterMs }),
		};
		const headers = { "retry-after": header };
		for (const status of [403, 429]) {
			const answer = refused(status, "userRateLimitExceeded", PRIVATE, headers);
			expect(await archive(1, [answer])).toEqual({ result, asked: 1 });
		}
	});

	it.each([
		["as long as allowed", LIMITED.padEnd(MAX_OBSERVATION_BYTES), "RATE_LIMITED"],
		["one byte too long", LIMITED.padEnd(MAX_OBSERVATION_BYTES + 1), "PERMISSION_DENIED"],
		["no JSON", `<html>${PRIVATE} rateLimitExceeded</html>`, "PERMISSION_DENIED"],
		["half a document", LIMITED.slice(0, -1), "PERMISSION_DENIED"],
		["a document with a double member", LIMITED.replace("{", '{"error":1,'), "PERMISSION_DENIED"],
		["empty", "", "PERMISSION_DENIED"],
	])(
		"needs readable text for the limit of an HTTP 403, but not of a 429: %s",
		async (_, text, code) => {
			const answer = (status: number) => new Response(text, { status, headers: MINUTE });
			const limited = { code: "RATE_LIMITED", retryAfterMs: 60_000 };
			expect((await archive(1, [answer(403)])).result).toEqual(
				code === "RATE_LIMITED" ? limited : { code },
			);
			expect((await archive(1, [answer(429)])).result).toEqual(limited);
			expect((await archive(1, [new Response(null, { status: 429 })])).result).toEqual({
				code: "RATE_LIMITED",
			});
		},
	);

	it("leaves the reason of an HTTP 403 open when its text breaks off", async () => {
		for (const text of [LIMITED, PRIVATE]) {
			const lost = await archive(2, [brokenOff(403, text)]);
			expect(lost).toEqual({ result: { code: "TRANSIENT" }, asked: 1 });
		}
		expect((await archive(1, [brokenOff(429, PRIVATE)])).result).toEqual({
			code: "RATE_LIMITED",
			retryAfterMs: 60_000,
		});
	});

	it("gives the text of an HTTP 429 little time", async () => {
		const time = new AbortController();
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(time.signal);
		const { answer, facts } = open(429, PRIVATE, () => {});
		const work = archive(1, [answer]);
		await facts.reading.promise;
		time.abort();
		expect((await work).result).toEqual({ code: "RATE_LIMITED", retryAfterMs: 60_000 });
		expect(timeout.mock.calls).toEqual([[2_000]]);
		expect(facts.cancels).toBe(1);
	});

	it.each([200, 403, 429])(
		"says nothing certain when the call ends in the middle of an HTTP %i answer",
		async (status) => {
			const call = new AbortController();
			const { answer, facts } = open(status, LIMITED, () => {});
			const work = archive(2, [answer], call.signal);
			await facts.reading.promise;
			call.abort(new Error(PRIVATE));
			expect(await work).toEqual({ result: { code: "TRANSIENT" }, asked: 1 });
			expect(facts.cancels).toBe(1);
		},
	);
});

describe("a change of several messages", () => {
	it("is done once Google has confirmed every one", async () => {
		const answers = ["m1", "m2", "m3"].map((id) => confirmed(id));
		expect(await archive(3, answers)).toEqual({ result: {}, asked: 3 });
	});

	it.each([
		["a limit", () => refused(429, "rateLimitExceeded", PRIVATE, MINUTE), "RATE_LIMITED"],
		["a missing right", () => refused(403, "insufficientPermissions"), "PERMISSION_DENIED"],
		["a deleted message", () => refused(404, "notFound"), "NOT_FOUND"],
		["an answer about another message", () => confirmed("m9"), "TRANSIENT"],
		["an answer without the change", () => confirmed("m3", ["INBOX"]), "TRANSIENT"],
		["an answer that breaks off", () => brokenOff(200, '{"id":"m3"'), "TRANSIENT"],
		["a lost request", () => new Error(PRIVATE), "TRANSIENT"],
		["another plugin error", () => new PluginError("NOT_FOUND", { detail: PRIVATE }), "TRANSIENT"],
		["the host's denial", () => new HostError("DENIED"), "PERMISSION_DENIED"],
	] as const)("counts what Google confirmed before %s", async (_name, answer, code) => {
		const wait = code === "RATE_LIMITED" ? { retryAfterMs: 60_000 } : {};
		expect(await archive(4, [confirmed("m1"), confirmed("m2"), answer()])).toEqual({
			result: { code, ...wait, detail: "confirmed 2" },
			asked: 3,
		});
	});

	it("doesn't take the host's denial for a refusal once Google has answered", async () => {
		for (const status of [200, 403]) {
			const answer = brokenOff(status, "{", new HostError("DENIED"));
			expect((await archive(1, [answer])).result).toEqual({ code: "TRANSIENT" });
		}
	});
});
