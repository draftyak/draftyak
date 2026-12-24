import { getEventListeners } from "node:events";
import { ResponsesError, readDraft } from "@draftyak/ai-responses-api";
import { MAX_DRAFT_OUTPUT_TEXT_BYTES } from "@draftyak/protocol/draft-output-text";
import type { MemoryHost } from "@draftyak/sdk";
import { HostError } from "@draftyak/sdk/host";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SiwcFailure } from "../../src/siwc/failure.ts";
import { siwcHandlers } from "../../src/siwc/handlers.ts";
import {
	CONSUMER_TIMEOUT_MS,
	MAX_ERROR_BYTES,
	MAX_EVENT_BYTES,
	MAX_FORWARDED_BYTES,
	MAX_METADATA_BYTES,
	MAX_RECORD_BYTES,
	MAX_WIRE_BYTES,
	MAX_WIRE_EVENTS,
	MAX_WIRE_READS,
	MAX_WIRE_RECORDS,
} from "../../src/siwc/limits.ts";
import { planDraftResponse } from "../../src/siwc/stream.ts";
import {
	CANARY,
	canaryHits,
	chunked,
	context,
	liveDraftEvents,
	mountedPlan,
	PLAN_DRAFT,
	PLAN_INPUT,
	PLAN_PIN,
	PLAN_USAGE,
	type SseEvent,
	splitText,
	sse,
} from "./helpers.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const DRAFT_TEXT = JSON.stringify(PLAN_DRAFT);
const DRAFT = { model: PLAN_PIN.model, fallback: false, usage: { input: 120, output: 48 } };
const encoder = new TextEncoder();
/** A JSON error body with an identifier code, and a byte that isn't UTF-8 inside its message. */
const NON_UTF8_ERROR = Buffer.concat([
	Buffer.from('{"error":{"code":"rate_limit_exceeded","param":"model","message":"'),
	Buffer.from([0xff]),
	Buffer.from('"}}'),
]);

async function read(
	body: string | Uint8Array,
	options: { size?: number; headers?: [string, string][]; status?: number } = {},
): Promise<unknown> {
	const response = await planDraftResponse(async () =>
		chunked(body, options.size ?? 65_536, options.headers ?? [], options.status ?? 200),
	);
	return readDraft(response, ["c1"]);
}
const outcome = (events: readonly (SseEvent | string)[], size?: number) =>
	read(sse(events), size === undefined ? {} : { size });
const failure = (run: Promise<unknown>): Promise<unknown> =>
	run.then(
		() => {
			throw new Error("expected a failure");
		},
		(error: unknown) => error,
	);
async function transient(run: Promise<unknown>): Promise<void> {
	const error = await failure(run);
	expect(error).toBeInstanceOf(ResponsesError);
	expect((error as ResponsesError).code).toBe("TRANSIENT");
}
const unexpected = { ...DRAFT, kind: "unexpected", stopReason: "unexpected_output" };
const drafted = { ...DRAFT, kind: "draft", output: PLAN_DRAFT };

const completed = (output: unknown[] = [], extra: Record<string, unknown> = {}): SseEvent => ({
	type: "response.completed",
	response: { status: "completed", model: PLAN_PIN.model, output, usage: PLAN_USAGE, ...extra },
});
const delta = (text: string, output_index = 0, content_index = 0): SseEvent => ({
	type: "response.output_text.delta",
	output_index,
	content_index,
	delta: text,
});
const message = (text: string | undefined, extra: Record<string, unknown> = {}) => ({
	type: "message",
	role: "assistant",
	status: "completed",
	content: text === undefined ? [] : [{ type: "output_text", text, annotations: [] }],
	...extra,
});
const itemDone = (item: unknown, output_index = 0): SseEvent => ({
	type: "response.output_item.done",
	output_index,
	item,
});
type Message = Record<string, unknown> & { content: unknown[] };
/** The live stream's done message, which holds the whole text. */
const liveMessage = (): Message => {
	const done = liveDraftEvents(PLAN_DRAFT).filter(
		(event) => event.type === "response.output_item.done",
	);
	return (done.at(-1) as SseEvent & { item: Message }).item;
};
/** The live stream, its done items holding the draft, with the terminal event's output replaced. */
const liveWithOutput = (output: unknown): SseEvent[] => {
	const events = liveDraftEvents(PLAN_DRAFT);
	const ending = events.at(-1) as SseEvent & { response: Record<string, unknown> };
	return [...events.slice(0, -1), { ...ending, response: { ...ending.response, output } }];
};
const cancellable = (text: string, headers: [string, string][] = []) => {
	let cancelled = false;
	const bytes = encoder.encode(text);
	let sent = false;
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				if (!sent) {
					sent = true;
					controller.enqueue(bytes);
				}
			},
			cancel() {
				cancelled = true;
			},
		},
		{ highWaterMark: 0 },
	);
	return {
		response: new Response(body, { status: 200, headers }),
		cancelled: () => cancelled,
	};
};
/** A body served in chunks of `size` bytes that counts its pulls and records a cancel. */
const tracked = (
	data: string | Uint8Array,
	options: { size?: number; status?: number; headers?: [string, string][] } = {},
) => {
	const bytes = typeof data === "string" ? encoder.encode(data) : data;
	const size = options.size ?? 65_536;
	let offset = 0;
	let pulls = 0;
	let cancelled = false;
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				pulls++;
				if (offset >= bytes.byteLength) controller.close();
				else {
					controller.enqueue(bytes.slice(offset, offset + size));
					offset += size;
				}
			},
			cancel() {
				cancelled = true;
			},
		},
		{ highWaterMark: 0 },
	);
	return {
		response: new Response(body, { status: options.status ?? 200, headers: options.headers ?? [] }),
		pulls: () => pulls,
		cancelled: () => cancelled,
	};
};
async function refusedAndCancelled(data: string | Uint8Array, size?: number): Promise<void> {
	const answer = tracked(data, size === undefined ? {} : { size });
	await transient(planDraftResponse(async () => answer.response));
	expect(answer.cancelled()).toBe(true);
}

describe("the live draft stream", () => {
	it.each([1, 0, "last"] as const)(
		"reads the live route's shape with response.metadata after delta %s",
		async (metadataAfter) => {
			expect(await outcome(liveDraftEvents(PLAN_DRAFT, { metadataAfter }))).toEqual(drafted);
		},
	);

	it("takes the deltas into a done message without parts, and refuses a differing one", async () => {
		const deltas = splitText(DRAFT_TEXT, 4).map((text) => delta(text));
		expect(
			await outcome([
				...deltas,
				itemDone(message(undefined, { phase: "final_answer" })),
				completed(),
			]),
		).toEqual(drafted);
		expect(await outcome([...deltas, itemDone(message("")), completed()])).toEqual(unexpected);
		expect(await outcome([...deltas, itemDone(message(`${DRAFT_TEXT} `)), completed()])).toEqual(
			unexpected,
		);
		expect(
			await outcome([
				...deltas,
				itemDone(message(undefined, { status: "incomplete" })),
				completed(),
			]),
		).toEqual(unexpected);
	});

	it("gives the same outcome however the bytes are split", async () => {
		const draft = { ...PLAN_DRAFT, body: "DYTEST línea ✓ 😀 reply ".repeat(150).trim() };
		const text = sse(liveDraftEvents(draft));
		const expected = { ...drafted, output: draft };
		for (const size of [1, 7, 4_096]) expect(await read(text, { size })).toEqual(expected);
		// At 4,096 bytes the stream comes in several reads, with records across their edges.
		const split = tracked(text, { size: 4_096 });
		expect(readDraft(await planDraftResponse(async () => split.response), ["c1"])).toEqual(
			expected,
		);
		expect(split.pulls()).toBeGreaterThanOrEqual(5);
		expect(await read(sse(liveDraftEvents(draft), { crlf: true }), { size: 7 })).toEqual(expected);
		const bytes = encoder.encode(text);
		await fc.assert(
			fc.asyncProperty(
				fc.uniqueArray(fc.integer({ min: 1, max: bytes.byteLength - 1 }), { maxLength: 12 }),
				async (cuts) => {
					const points = [0, ...cuts.sort((a, b) => a - b), bytes.byteLength];
					const parts = points.slice(1).map((end, index) => bytes.slice(points[index], end));
					let at = 0;
					const body = new ReadableStream<Uint8Array>({
						pull(controller) {
							const part = parts[at++];
							if (part === undefined) controller.close();
							else controller.enqueue(part);
						},
					});
					const response = await planDraftResponse(async () => new Response(body));
					expect(readDraft(response, ["c1"])).toEqual(expected);
				},
			),
			{ numRuns: 25 },
		);
	});

	it("reads text/event-stream with or without a charset, and refuses other media types", async () => {
		const text = sse(liveDraftEvents(PLAN_DRAFT));
		for (const type of ["text/event-stream", "text/event-stream; charset=utf-8"])
			expect(await read(text, { headers: [["content-type", type]] })).toEqual(drafted);
		for (const type of ["application/json", "text/html"]) {
			const answer = cancellable(text, [["content-type", type]]);
			await transient(planDraftResponse(async () => answer.response));
			expect(answer.cancelled()).toBe(true);
		}
	});

	it("takes a completed output alone, and one key's deltas alone", async () => {
		expect(await outcome([completed([message(DRAFT_TEXT)])])).toEqual(drafted);
		expect(
			await outcome([...splitText(DRAFT_TEXT, 5).map((text) => delta(text, 1)), completed()]),
		).toEqual(drafted);
	});

	it("refuses copies that disagree and deltas from several parts or messages", async () => {
		const deltas = splitText(DRAFT_TEXT, 2).map((text) => delta(text));
		const other = JSON.stringify({ ...PLAN_DRAFT, body: "DYTEST other" });
		for (const events of [
			[...deltas, completed([message(other)])],
			[
				...deltas,
				{ type: "response.output_text.done", output_index: 0, content_index: 0, text: other },
				completed(),
			],
			[...deltas, itemDone(message(other)), completed()],
			[delta(DRAFT_TEXT, 0, 0), delta(DRAFT_TEXT, 0, 1), completed()],
			[delta(DRAFT_TEXT, 0, 0), delta(DRAFT_TEXT, 1, 0), completed()],
		] as SseEvent[][])
			expect(await outcome(events)).toEqual(unexpected);
	});

	it("gives the refusal when either of two done items at one index holds one", async () => {
		const refusal = { ...message(undefined), content: [{ type: "refusal", refusal: CANARY }] };
		const refused = {
			...DRAFT,
			kind: "refusal",
			category: null,
			explanation: null,
			recommendedModel: null,
		};
		for (const [first, second] of [
			[refusal, message(DRAFT_TEXT)],
			[message(DRAFT_TEXT), refusal],
		])
			expect(
				await outcome([delta(DRAFT_TEXT, 1), itemDone(first, 1), itemDone(second, 1), completed()]),
			).toEqual(refused);
		// Without a refusal, the second item at the index makes the output unexpected.
		expect(
			await outcome([
				delta(DRAFT_TEXT, 1),
				itemDone(message(DRAFT_TEXT), 1),
				itemDone(message(DRAFT_TEXT), 1),
				completed(),
			]),
		).toEqual(unexpected);
	});

	it("applies readDraft's item rules to done items", async () => {
		const deltas = [delta(DRAFT_TEXT, 1)];
		for (const items of [
			[itemDone(message(DRAFT_TEXT, { status: "incomplete" }), 1)],
			[itemDone(message(DRAFT_TEXT, { phase: "commentary" }), 1)],
			[itemDone(message(DRAFT_TEXT), 1), itemDone(message(DRAFT_TEXT), 2)],
			[itemDone(message(DRAFT_TEXT, { role: "user" }), 1)],
		])
			expect(await outcome([...deltas, ...items, completed()])).toEqual(unexpected);
		expect(
			await outcome([
				itemDone({ type: "reasoning", summary: [] }, 0),
				...deltas,
				itemDone(message(DRAFT_TEXT), 1),
				completed(),
			]),
		).toEqual(drafted);
	});

	it("never turns a tool call into a draft", async () => {
		const call = {
			type: "function_call",
			name: "submit_draft",
			arguments: DRAFT_TEXT,
			call_id: "c",
		};
		const args: SseEvent = {
			type: "response.function_call_arguments.delta",
			output_index: 0,
			delta: DRAFT_TEXT,
		};
		for (const events of [
			[args, completed()],
			[itemDone(call), completed()],
			[completed([call])],
			[delta(DRAFT_TEXT, 1), itemDone(call, 0), completed()],
			[delta(DRAFT_TEXT, 1), args, completed()],
			[
				delta(DRAFT_TEXT, 1),
				{ type: "response.output_item.added", output_index: 0, item: { type: "custom_tool_call" } },
				completed(),
			],
			[
				delta(DRAFT_TEXT, 1),
				{ type: "response.custom_tool_call_input.delta", delta: "x" },
				completed(),
			],
			[
				delta(DRAFT_TEXT, 1),
				{ type: "response.function_call_arguments.done", output_index: 0, arguments: DRAFT_TEXT },
				completed(),
			],
			[
				delta(DRAFT_TEXT, 1),
				{ type: "response.custom_tool_call_input.done", output_index: 0, input: "x" },
				completed(),
			],
		] as SseEvent[][])
			expect(await outcome(events)).toEqual(unexpected);
		// Only the terminal output holds the call, beside the message the done items hold.
		const custom = {
			type: "custom_tool_call",
			name: "submit_draft",
			input: DRAFT_TEXT,
			call_id: "c",
		};
		for (const extra of [call, custom])
			expect(await outcome(liveWithOutput([liveMessage(), extra]))).toEqual(unexpected);
	});

	it("refuses a terminal output that isn't an array", async () => {
		const call = {
			type: "function_call",
			name: "submit_draft",
			arguments: DRAFT_TEXT,
			call_id: "c",
		};
		for (const output of [{}, { 0: call, length: 1 }])
			expect(await outcome(liveWithOutput(output))).toEqual(unexpected);
	});

	it("ignores unknown events and refuses malformed framing", async () => {
		const events = liveDraftEvents(PLAN_DRAFT);
		const terminalAt = events.length - 1;
		const extra = [
			{ type: "response.dytest_unknown", value: 1 },
			{ type: "keepalive" },
			{ type: "response.metadata", metadata: {} },
		];
		expect(
			await outcome([...events.slice(0, terminalAt), ...extra, ...events.slice(terminalAt)]),
		).toEqual(drafted);
		const text = sse(events);
		await transient(read(text.replace("event: response.created", "event: response.other")));
		await transient(read(`data: {not json}\n\n${text}`));
		await transient(read(`${text}${sse([{ type: "response.dytest_unknown" }])}`));
		await transient(read(`${sse(events.slice(0, 3))}data: [DONE]\n\n`));
		expect(await read(`${text}data: [DONE]\n\n`)).toEqual(drafted);
		await transient(read(`${text}data: [DONE]\n\ndata: [DONE]\n\n`));
		// A terminal event whose status contradicts its type.
		const incomplete = {
			type: "response.incomplete",
			response: {
				status: "completed",
				model: PLAN_PIN.model,
				output: [],
				usage: PLAN_USAGE,
				incomplete_details: { reason: "max_output_tokens" },
			},
		};
		for (const ending of [
			completed([], { status: "failed" }),
			completed([], { status: "incomplete" }),
			incomplete,
		] as SseEvent[])
			await transient(outcome([...events.slice(0, terminalAt), ending]));
	});

	it.each([
		["a comment", ": dytest\n\n"],
		["an id", "id: 7\n\n"],
		["a retry", "retry: 1000\n\n"],
		["an unknown field", "dytest: x\n\n"],
		["an empty event name", "event:\n\n"],
		["a line holding only a byte-order mark", `${String.fromCharCode(0xfeff)}\n\n`],
	])("refuses a record of %s after the terminal event or [DONE]", async (_name, record) => {
		const text = sse(liveDraftEvents(PLAN_DRAFT));
		const done = "data: [DONE]\n\n";
		const open = record.slice(0, -2);
		for (const tail of [record, open, `${done}${record}`, `${done}${open}`, `${record}${done}`])
			for (const body of [`${text}${tail}`, `${text}${tail}`.replaceAll("\n", "\r\n")])
				await transient(read(body));
	});

	it("refuses a line holding only a byte-order mark before the terminal event", async () => {
		const events = liveDraftEvents(PLAN_DRAFT);
		const bom = String.fromCharCode(0xfeff);
		for (const at of [3, events.length - 1]) {
			const body = `${sse(events.slice(0, at))}${bom}\n\n${sse(events.slice(at))}`;
			await transient(read(body));
			await transient(read(body.replaceAll("\n", "\r\n")));
		}
	});

	it("takes blank lines and one [DONE] after the terminal event", async () => {
		const text = sse(liveDraftEvents(PLAN_DRAFT));
		for (const tail of ["\n\n", "\r\n\r\n", "data: [DONE]\n\n\n\n", "data: [DONE]"])
			expect(await read(`${text}${tail}`)).toEqual(drafted);
	});

	it("refuses a 2xx stream that isn't UTF-8 and cancels the body", async () => {
		const bytes = Buffer.from(sse(liveDraftEvents(PLAN_DRAFT)));
		const at = bytes.indexOf('"delta":"') + '"delta":"'.length;
		const answer = tracked(
			Buffer.concat([bytes.subarray(0, at), Buffer.from([0xff]), bytes.subarray(at)]),
		);
		await transient(planDraftResponse(async () => answer.response));
		expect(answer.cancelled()).toBe(true);
	});

	it("reads a refusal by its tag only", async () => {
		const refusal = {
			...DRAFT,
			kind: "refusal",
			category: null,
			explanation: null,
			recommendedModel: null,
		};
		expect(
			await outcome([
				{ type: "response.refusal.delta", output_index: 0, content_index: 0, delta: CANARY },
				completed(),
			]),
		).toEqual(refusal);
		expect(
			await outcome([
				itemDone({ ...message(undefined), content: [{ type: "refusal", refusal: CANARY }] }),
				completed(),
			]),
		).toEqual(refusal);
		// Only the terminal output's copy of the message holds the refusal block.
		const item = liveMessage();
		const refused = { ...item, content: [...item.content, { type: "refusal", refusal: CANARY }] };
		expect(await outcome(liveWithOutput([refused]))).toEqual(refusal);
	});

	it("maps an incomplete response by its reason", async () => {
		const incomplete = (reason: string): SseEvent => ({
			type: "response.incomplete",
			response: {
				status: "incomplete",
				model: PLAN_PIN.model,
				output: [],
				usage: PLAN_USAGE,
				incomplete_details: { reason },
			},
		});
		expect(await outcome([delta("{"), incomplete("max_output_tokens")])).toEqual({
			...DRAFT,
			kind: "truncated",
			stopReason: "max_tokens",
		});
		expect(await outcome([incomplete("content_filter")])).toEqual({
			...DRAFT,
			kind: "refusal",
			category: "content_filter",
			explanation: null,
			recommendedModel: null,
		});
		expect(await outcome([incomplete("dytest")])).toEqual({
			...DRAFT,
			kind: "unexpected",
			stopReason: "incomplete",
		});
	});

	it("gives no-output for a completed response with nothing in it", async () => {
		expect(await outcome([completed()])).toEqual(unexpected);
	});

	it("leaves invalid drafts to the draft parser, and stops at the text cap", async () => {
		expect(await outcome([delta("not json"), completed()])).toEqual({
			...DRAFT,
			kind: "invalid",
			problems: ["output: invalid_JSON"],
		});
		const long = JSON.stringify({ ...PLAN_DRAFT, body: "b".repeat(8_001) });
		const invalid = (await outcome([delta(long), completed()])) as {
			kind: string;
			problems: string[];
		};
		expect(invalid.kind).toBe("invalid");
		expect(invalid.problems.length).toBeGreaterThan(0);
		const extra = JSON.stringify({ ...PLAN_DRAFT, dytest: true });
		expect(((await outcome([delta(extra), completed()])) as { kind: string }).kind).toBe("invalid");
		const huge = Array.from({ length: 5 }, () => delta("x".repeat(60_000)));
		expect(await outcome([...huge, completed()])).toEqual(unexpected);
	});

	it("measures no delta after the one that passes the text cap", async () => {
		const parts = [..."abcdefghij"].map((letter) => letter.repeat(60_000));
		const events = [...parts.map((part) => delta(part)), completed()];
		const byteLength = vi.spyOn(Buffer, "byteLength");
		let calls: unknown[][] = [];
		try {
			expect(await outcome(events)).toEqual(unexpected);
			calls = [...byteLength.mock.calls];
		} finally {
			byteLength.mockRestore();
		}
		// Only the deltas up to the one that passes the cap are measured; nothing after it is kept.
		const measured = calls.filter(([value]) => parts.includes(value as string));
		const kept = Math.floor(MAX_DRAFT_OUTPUT_TEXT_BYTES / 60_000) + 1;
		expect(measured.map(([value]) => value)).toEqual(parts.slice(0, kept));
	});

	it.each([
		[
			"a missing output_index",
			{ type: "response.output_text.delta", content_index: 0, delta: "x" },
		],
		["a negative output_index", { ...delta("x"), output_index: -1 }],
		["a fractional output_index", { ...delta("x"), output_index: 0.5 }],
		[
			"a missing content_index",
			{ type: "response.output_text.delta", output_index: 0, delta: "x" },
		],
		["a negative content_index", { ...delta("x"), content_index: -1 }],
		["a fractional content_index", { ...delta("x"), content_index: 0.5 }],
		["output_index 64", { ...delta("x"), output_index: 64 }],
		["content_index 16", { ...delta("x"), content_index: 16 }],
		["a delta that isn't a string", { ...delta("x"), delta: 7 }],
	])("refuses %s and cancels the body", async (_name, event) => {
		const answer = cancellable(sse([event as SseEvent, completed()]));
		await transient(planDraftResponse(async () => answer.response));
		expect(answer.cancelled()).toBe(true);
	});
});

describe("failures inside and around the stream", () => {
	it("keeps a failed response's identifier codes and drops the rest", async () => {
		const failed = (code: string, message = CANARY): SseEvent => ({
			type: "response.failed",
			response: {
				status: "failed",
				model: PLAN_PIN.model,
				output: [],
				error: { code, message, param: "input[0]" },
			},
		});
		const events = liveDraftEvents(PLAN_DRAFT).slice(0, 2);
		const error = await failure(
			read(
				sse([
					...events,
					{ type: "response.metadata" },
					failed("subscription_sharing_usage_limit_exceeded"),
				]),
			),
		);
		expect(error).toBeInstanceOf(SiwcFailure);
		expect(error).toMatchObject({
			source: "event",
			code: null,
			facts: { status: 200, apiCode: "subscription_sharing_usage_limit_exceeded", shape: "event" },
		});
		expect(canaryHits({ error: [error, (error as Error).message] }, [CANARY])).toEqual([]);
		const errorEvent = await failure(
			read(sse([{ type: "error", code: "dytest_code", param: "text.format", message: CANARY }])),
		);
		expect(errorEvent).toMatchObject({
			source: "event",
			facts: { status: 200, apiCode: "dytest_code", param: "text.format", shape: "event" },
		});
		for (const code of ["has space", "a".repeat(81), "a,b"]) {
			const dropped = (await failure(read(sse([failed(code)])))) as SiwcFailure;
			expect(dropped.facts.apiCode).toBeUndefined();
			expect(dropped.facts.status).toBe(200);
		}
		for (const param of [`${CANARY} input`, "p".repeat(81)]) {
			const dropped = (await failure(
				read(sse([{ type: "error", code: "dytest_code", param, message: CANARY }])),
			)) as SiwcFailure;
			expect(dropped.facts.param).toBeUndefined();
			expect(dropped.facts.apiCode).toBe("dytest_code");
		}
	});

	it("reads an error event's code from the event or from an error object inside it", async () => {
		const code = "subscription_sharing_usage_limit_exceeded";
		const fields = { code, param: "text.format", message: CANARY };
		const other = { code: "dytest_other", param: "input[0]", message: CANARY };
		for (const event of [
			{ type: "error", ...fields },
			{ type: "error", error: fields },
			{ type: "error", code: null, param: null, message: CANARY, error: fields },
			{ type: "error", ...fields, error: other },
			{ type: "error", ...fields, error: CANARY },
		]) {
			const failed = (await failure(read(sse([event])))) as SiwcFailure;
			expect(failed).toMatchObject({ source: "event", code: null });
			expect(failed.facts).toEqual({
				status: 200,
				apiCode: code,
				param: "text.format",
				shape: "event",
			});
			expect(canaryHits({ error: [failed, failed.message] }, [CANARY])).toEqual([]);
			const ctx = context((async () => chunked(sse([event]), 65_536)) as never);
			await expect(siwcHandlers.generateDraft(PLAN_INPUT, ctx as never)).rejects.toMatchObject({
				result: { code: "QUOTA_EXCEEDED" },
			});
		}
		for (const error of [undefined, null, [fields], CANARY, { message: CANARY }]) {
			const failed = (await failure(read(sse([{ type: "error", error }])))) as SiwcFailure;
			expect(failed.facts).toEqual({ status: 200, shape: "event" });
		}
	});

	it.each([400, 401, 403, 429, 500])("keeps an error answer's facts for %i", async (status) => {
		const headers: [string, string][] = [
			["content-type", "application/json"],
			["retry-after", "3"],
		];
		const shaped = async (body: string | Uint8Array) =>
			(await failure(read(body, { status, headers }))) as SiwcFailure;
		expect(
			await shaped(
				JSON.stringify({ error: { code: "dytest_code", param: "model", message: CANARY } }),
			),
		).toMatchObject({
			source: "http",
			code: null,
			facts: {
				status,
				apiCode: "dytest_code",
				param: "model",
				retryAfterMs: 3_000,
				shape: "error-object",
			},
		});
		expect((await shaped(JSON.stringify({ detail: CANARY }))).facts.shape).toBe("detail");
		expect((await shaped(JSON.stringify(["x"]))).facts.shape).toBe("none");
		expect((await shaped("not json")).facts).toMatchObject({ status, shape: "none" });
		expect((await shaped(Uint8Array.from([0xff, 0xfe, 0x7b]))).facts).toMatchObject({ status });
		expect((await shaped(NON_UTF8_ERROR)).facts).toEqual({
			status,
			retryAfterMs: 3_000,
			shape: "none",
		});
		const big = new Uint8Array(MAX_ERROR_BYTES + 1).fill(0x20);
		expect((await shaped(big)).facts).toMatchObject({ status, shape: "none" });
		for (const param of [`${CANARY} input`, "p".repeat(81)])
			expect(
				(await shaped(JSON.stringify({ error: { code: "dytest_code", param } }))).facts.param,
			).toBeUndefined();
	});

	it("stops reading an error body at 64 KiB and keeps its status", async () => {
		const answer = tracked(new Uint8Array(2 * 1024 * 1024).fill(0x20), {
			size: 4_096,
			status: 500,
			headers: [["content-type", "application/json"]],
		});
		const error = await failure(planDraftResponse(async () => answer.response));
		expect(error).toMatchObject({ source: "http", facts: { status: 500, shape: "none" } });
		expect(answer.cancelled()).toBe(true);
		expect(answer.pulls()).toBeLessThanOrEqual(MAX_ERROR_BYTES / 4_096 + 2);
	});

	it("keeps an error body of exactly MAX_ERROR_BYTES and drops one byte more", async () => {
		const headers: [string, string][] = [["content-type", "application/json"]];
		const body = (extra: number) => {
			const empty = JSON.stringify({ error: { code: "dytest_code", message: "" } });
			const message = "x".repeat(MAX_ERROR_BYTES - Buffer.byteLength(empty) + extra);
			return JSON.stringify({ error: { code: "dytest_code", message } });
		};
		expect(Buffer.byteLength(body(0))).toBe(MAX_ERROR_BYTES);
		const facts = async (text: string) =>
			((await failure(read(text, { status: 500, headers, size: 4_096 }))) as SiwcFailure).facts;
		expect(await facts(body(0))).toEqual({
			status: 500,
			apiCode: "dytest_code",
			shape: "error-object",
		});
		expect(await facts(body(1))).toEqual({ status: 500, shape: "none" });
	});

	it("ends a 400 whose error body isn't UTF-8 as TRANSIENT at the tool", async () => {
		const fetch = async () =>
			chunked(NON_UTF8_ERROR, 65_536, [["content-type", "application/json"]], 400);
		await expect(
			siwcHandlers.generateDraft(PLAN_INPUT, context(fetch as never) as never),
		).rejects.toMatchObject({ result: { code: "TRANSIENT" } });
	});

	it("ends a stream with no terminal event as STREAM_INTERRUPTED", async () => {
		const events = liveDraftEvents(PLAN_DRAFT);
		const error = await failure(read(sse(events.slice(0, -1))));
		expect(error).toMatchObject({ source: "stream", code: "STREAM_INTERRUPTED" });
		const cut = sse(events).slice(0, -20);
		expect(await failure(read(cut))).toMatchObject({ code: "STREAM_INTERRUPTED" });
		// A body that ends inside a multi-byte character.
		const split = Buffer.concat([Buffer.from(sse(events.slice(0, 7))), Buffer.from([0xc3])]);
		const partial = await failure(read(split));
		expect(partial).toBeInstanceOf(SiwcFailure);
		expect(partial).toMatchObject({ source: "stream", code: "STREAM_INTERRUPTED" });
	});

	it.each(["DENIED", "TIMEOUT"] as const)(
		"ends a body that errors with %s as STREAM_INTERRUPTED",
		async (code) => {
			const head = encoder.encode(sse(liveDraftEvents(PLAN_DRAFT).slice(0, 7)));
			let step = 0;
			const body = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (step++ === 0) controller.enqueue(head);
					else controller.error(new HostError(code));
				},
			});
			const error = await failure(planDraftResponse(async () => new Response(body)));
			expect(error).toBeInstanceOf(SiwcFailure);
			expect(error).toMatchObject({ source: "stream", code: "STREAM_INTERRUPTED" });
		},
	);

	it.each(["DENIED", "TIMEOUT"] as const)(
		"ends TRANSIENT through the host when a chunk carries %s",
		async (code) => {
			await mountedPlan(
				() => ({ status: 200, headers: [], streamId: "stream-error" }),
				async ({ ask, host }) => {
					const reply = ask("tools/call", { name: "ai_draft_generate", arguments: PLAN_INPUT });
					await new Promise((resolve) => setTimeout(resolve, 20));
					host.notify({
						jsonrpc: "2.0",
						method: "host/stream.chunk",
						params: {
							streamId: "stream-error",
							sequence: 0,
							base64: Buffer.from(sse(liveDraftEvents(PLAN_DRAFT).slice(0, 7))).toString(
								"base64url",
							),
							done: false,
						},
					});
					host.notify({
						jsonrpc: "2.0",
						method: "host/stream.chunk",
						params: { streamId: "stream-error", sequence: 1, base64: "", done: false, error: code },
					});
					expect((await reply).result).toMatchObject({
						isError: true,
						structuredContent: { code: "TRANSIENT" },
					});
				},
			);
		},
	);
});

describe("the reader's caps", () => {
	it("pins the limits", () => {
		expect({
			MAX_WIRE_BYTES,
			MAX_RECORD_BYTES,
			MAX_EVENT_BYTES,
			MAX_WIRE_RECORDS,
			MAX_WIRE_EVENTS,
			MAX_WIRE_READS,
			MAX_FORWARDED_BYTES,
			MAX_ERROR_BYTES,
			MAX_METADATA_BYTES,
			CONSUMER_TIMEOUT_MS,
		}).toEqual({
			MAX_WIRE_BYTES: 8 * 1024 * 1024,
			MAX_RECORD_BYTES: 2 * 1024 * 1024,
			MAX_EVENT_BYTES: 1792 * 1024,
			MAX_WIRE_RECORDS: 16_384,
			MAX_WIRE_EVENTS: 8_192,
			MAX_WIRE_READS: 65_536,
			MAX_FORWARDED_BYTES: 16 * 1024,
			MAX_ERROR_BYTES: 64 * 1024,
			MAX_METADATA_BYTES: 8 * 1024 * 1024,
			CONSUMER_TIMEOUT_MS: 30_000,
		});
	});

	it("refuses more events than MAX_WIRE_EVENTS", async () => {
		const many = Array.from({ length: MAX_WIRE_EVENTS + 1 }, () => ({ type: "keepalive" }));
		await refusedAndCancelled(sse([...many, completed()]));
	});

	it("refuses an oversized record or event", async () => {
		await refusedAndCancelled(`: ${"x".repeat(MAX_RECORD_BYTES)}\n\n${sse([completed()])}`);
		const event = { type: "response.dytest_unknown", pad: "x".repeat(MAX_EVENT_BYTES) };
		await refusedAndCancelled(sse([event, completed()]));
		// Under the cap in code units and within one record, over it in bytes.
		const wide = { type: "response.dytest_unknown", pad: "é".repeat(917_505) };
		const data = JSON.stringify(wide);
		expect(data.length).toBeLessThanOrEqual(MAX_EVENT_BYTES);
		expect(Buffer.byteLength(data)).toBeGreaterThan(MAX_EVENT_BYTES);
		expect(Buffer.byteLength(sse([wide]))).toBeLessThanOrEqual(MAX_RECORD_BYTES);
		await refusedAndCancelled(sse([wide, completed()]));
	});

	it("reads an event of exactly MAX_EVENT_BYTES and refuses one byte more", async () => {
		const live = liveDraftEvents(PLAN_DRAFT);
		const type = "response.dytest_unknown";
		const room = (extra: number) =>
			MAX_EVENT_BYTES - JSON.stringify({ type, pad: "" }).length + extra;
		// One-byte characters only, and two-byte ones that stay under the cap in code units.
		const narrow = (extra: number) => ({ type, pad: "x".repeat(room(extra)) });
		const wide = (extra: number) => ({
			type,
			pad: `${"é".repeat(Math.floor(room(extra) / 2))}${"x".repeat(room(extra) % 2)}`,
		});
		expect(JSON.stringify(narrow(0)).length).toBe(MAX_EVENT_BYTES);
		expect(JSON.stringify(wide(1)).length).toBeLessThan(MAX_EVENT_BYTES);
		for (const build of [narrow, wide]) {
			expect(Buffer.byteLength(JSON.stringify(build(0)))).toBe(MAX_EVENT_BYTES);
			expect(await outcome([build(0), ...live])).toEqual(drafted);
			await refusedAndCancelled(sse([build(1), ...live]));
		}
	});

	it("counts the LF of a CRLF pair against the record cap", async () => {
		const events = liveDraftEvents(PLAN_DRAFT);
		const all = sse(events, { crlf: true });
		const head = sse(events.slice(0, -1), { crlf: true });
		const last = all.slice(head.length, -2);
		// The LF of the blank line that closes a record is byte `bytes` of it.
		const closed = (bytes: number) => `: ${"x".repeat(bytes - 6)}\r\n\r\n${all}`;
		// The stream ends in a record whose last line's LF is byte `bytes` of it.
		const open = (bytes: number) => `${head}: ${"x".repeat(bytes - 4 - last.length)}\r\n${last}`;
		for (const build of [closed, open]) {
			await refusedAndCancelled(build(MAX_RECORD_BYTES + 1));
			expect(await read(build(MAX_RECORD_BYTES))).toEqual(drafted);
		}
	});

	it("refuses more than MAX_WIRE_BYTES", async () => {
		const comment = `: ${"x".repeat(1024 * 1024)}\n\n`;
		await refusedAndCancelled(`${comment.repeat(9)}${sse([completed()])}`);
	});

	it("reads a body of exactly MAX_WIRE_BYTES and refuses one byte more", async () => {
		const live = sse(liveDraftEvents(PLAN_DRAFT));
		const comment = (bytes: number) => `: ${"x".repeat(bytes - 4)}\n\n`;
		const body = (extra: number) =>
			`${comment(1024 * 1024).repeat(7)}${comment(1024 * 1024 - Buffer.byteLength(live) + extra)}${live}`;
		expect(Buffer.byteLength(body(0))).toBe(MAX_WIRE_BYTES);
		expect(await read(body(0))).toEqual(drafted);
		await refusedAndCancelled(body(1));
	});

	it("reads exactly MAX_WIRE_EVENTS events and refuses one more", async () => {
		const live = liveDraftEvents(PLAN_DRAFT);
		const keepalives = (count: number) =>
			Array.from({ length: count }, () => ({ type: "keepalive" }));
		expect(await outcome([...keepalives(MAX_WIRE_EVENTS - live.length), ...live])).toEqual(drafted);
		await refusedAndCancelled(sse([...keepalives(MAX_WIRE_EVENTS - live.length + 1), ...live]));
	});

	it("refuses more than MAX_WIRE_RECORDS records, a trailing unclosed one included", async () => {
		await refusedAndCancelled(`${": x\n\n".repeat(MAX_WIRE_RECORDS + 1)}${sse([completed()])}`);
		const events = liveDraftEvents(PLAN_DRAFT);
		const full = `${": x\n\n".repeat(MAX_WIRE_RECORDS - events.length)}${sse(events)}`;
		expect(await read(full)).toEqual(drafted);
		await transient(read(`${full}data: [DONE]`));
		// Records closed by a bare CR count the same.
		const over = `${": x\n\n".repeat(MAX_WIRE_RECORDS + 1)}${sse([completed()])}`;
		await refusedAndCancelled(over.replaceAll("\n", "\r"));
		expect(await read(full.replaceAll("\n", "\r"))).toEqual(drafted);
	});

	it("refuses more than MAX_WIRE_READS reads", async () => {
		const text = `${": \n".repeat(Math.ceil((MAX_WIRE_READS + 1) / 3))}${sse([completed()])}`;
		await refusedAndCancelled(text, 1);
	});

	it("reads exactly MAX_WIRE_READS reads and refuses one more", async () => {
		const live = sse(liveDraftEvents(PLAN_DRAFT));
		// A byte a read: one read per byte, and one more for the body's end.
		const pad = (bytes: number) => "x".repeat(bytes - 3 - Buffer.byteLength(live));
		const body = (bytes: number) => `: ${pad(bytes)}\n${live}`;
		expect(Buffer.byteLength(body(MAX_WIRE_READS - 1))).toBe(MAX_WIRE_READS - 1);
		expect(await read(body(MAX_WIRE_READS - 1), { size: 1 })).toEqual(drafted);
		await refusedAndCancelled(body(MAX_WIRE_READS), 1);
	});

	it("refuses more than 64 output items", async () => {
		const items = Array.from({ length: 65 }, (_, index) =>
			itemDone({ type: "reasoning", summary: [] }, index),
		);
		await refusedAndCancelled(sse([...items, completed()]));
	});

	it("hands a 64 KiB chunk to the SSE parser in 16 KiB slices", async () => {
		const sizes: number[] = [];
		const original = TextDecoder.prototype.decode;
		const spy = vi.spyOn(TextDecoder.prototype, "decode").mockImplementation(function (
			this: TextDecoder,
			input?: AllowSharedBufferSource,
			options?: TextDecodeOptions,
		) {
			if (input && "byteLength" in input) sizes.push(input.byteLength);
			return original.call(this, input, options);
		});
		try {
			const pad = `: ${"x".repeat(64 * 1024)}\n\n`;
			const events = liveDraftEvents(PLAN_DRAFT);
			expect(await read(`${pad}${sse(events)}`, { size: 64 * 1024 })).toEqual(drafted);
		} finally {
			spy.mockRestore();
		}
		expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_FORWARDED_BYTES);
	});

	it("ends a caller abort in mid-stream as ABORTED and stops reading", async () => {
		const caller = new AbortController();
		let pulls = 0;
		let cancelled = false;
		const head = encoder.encode(sse(liveDraftEvents(PLAN_DRAFT).slice(0, 7)));
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pulls++;
					if (pulls === 1) controller.enqueue(head);
					else if (pulls === 2) caller.abort();
				},
				cancel() {
					cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		const error = await failure(planDraftResponse(async () => new Response(body), caller.signal));
		expect(error).toBeInstanceOf(ResponsesError);
		expect((error as ResponsesError).code).toBe("ABORTED");
		expect(cancelled).toBe(true);
		const seen = pulls;
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(pulls).toBe(seen);
	});

	it("sends nothing for a caller aborted before the call", async () => {
		const caller = new AbortController();
		caller.abort();
		const send = vi.fn(async () => chunked(sse(liveDraftEvents(PLAN_DRAFT)), 65_536));
		const error = await failure(planDraftResponse(send, caller.signal));
		expect(error).toBeInstanceOf(ResponsesError);
		expect((error as ResponsesError).code).toBe("ABORTED");
		expect(send).not.toHaveBeenCalled();
	});
});

describe("a slow stream on fake timers", () => {
	const chunkTo = (
		host: MemoryHost,
		streamId: string,
		sequence: number,
		text: string,
		done = false,
	) =>
		host.notify({
			jsonrpc: "2.0",
			method: "host/stream.chunk",
			params: { streamId, sequence, base64: Buffer.from(text).toString("base64url"), done },
		});
	const fake = () =>
		vi.useFakeTimers({
			toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
		});

	it("leaves neither its 30 s timer nor its abort listener behind once it settles", async () => {
		fake();
		const caller = new AbortController();
		const left = () => ({
			timers: vi.getTimerCount(),
			listeners: getEventListeners(caller.signal, "abort").length,
		});
		const response = await planDraftResponse(
			async () => chunked(sse(liveDraftEvents(PLAN_DRAFT)), 65_536),
			caller.signal,
		);
		expect(response).toMatchObject({ status: "completed" });
		expect(left()).toEqual({ timers: 0, listeners: 0 });
		const refused = await failure(
			planDraftResponse(
				async () => chunked("{}", 65_536, [["content-type", "application/json"]], 500),
				caller.signal,
			),
		);
		expect(refused).toMatchObject({ source: "http", facts: { status: 500 } });
		expect(left()).toEqual({ timers: 0, listeners: 0 });
	});

	it("reports progress at 0, 10 and 20 s, none between and none after the result", async () => {
		fake();
		const events = liveDraftEvents(PLAN_DRAFT);
		const parts = [sse(events.slice(0, 7)), sse(events.slice(7, 9)), sse(events.slice(9))];
		await mountedPlan(
			() => ({ status: 200, headers: [], streamId: "slow" }),
			async ({ ask, host, notifications }) => {
				const timers = vi.getTimerCount();
				const reply = ask("tools/call", {
					name: "ai_draft_generate",
					arguments: PLAN_INPUT,
					_meta: { progressToken: "slow" },
				});
				const progress = () =>
					notifications
						.map((value) => (value as { params?: { progress?: number } }).params?.progress)
						.filter((value) => value !== undefined);
				await vi.advanceTimersByTimeAsync(0);
				chunkTo(host, "slow", 0, parts[0] as string);
				expect(progress()).toEqual([0]);
				// The stream goes on between the notifications; only the clock decides them.
				await vi.advanceTimersByTimeAsync(9_999);
				chunkTo(host, "slow", 1, parts[1] as string);
				expect(progress()).toEqual([0]);
				await vi.advanceTimersByTimeAsync(1);
				expect(progress()).toEqual([0, 1]);
				await vi.advanceTimersByTimeAsync(9_999);
				expect(progress()).toEqual([0, 1]);
				await vi.advanceTimersByTimeAsync(1);
				expect(progress()).toEqual([0, 1, 2]);
				chunkTo(host, "slow", 2, parts[2] as string, true);
				expect((await reply).result?.structuredContent).toMatchObject({ kind: "draft" });
				// The interval itself is cleared with the result, not only silenced.
				await vi.advanceTimersByTimeAsync(0);
				expect(vi.getTimerCount()).toBe(timers);
				await vi.advanceTimersByTimeAsync(30_000);
				expect(progress()).toEqual([0, 1, 2]);
			},
		);
	});

	it("ends a stream still open at 30 s as TRANSIENT, with no progress after an abort", async () => {
		fake();
		await mountedPlan(
			() => ({ status: 200, headers: [], streamId: "open" }),
			async ({ ask, host, notifications }) => {
				const reply = ask("tools/call", {
					name: "ai_draft_generate",
					arguments: PLAN_INPUT,
					_meta: { progressToken: "open" },
				});
				await vi.advanceTimersByTimeAsync(0);
				chunkTo(host, "open", 0, sse(liveDraftEvents(PLAN_DRAFT).slice(0, 7)));
				await vi.advanceTimersByTimeAsync(30_000);
				expect((await reply).result).toMatchObject({
					isError: true,
					structuredContent: { code: "TRANSIENT" },
				});
				const count = notifications.length;
				await vi.advanceTimersByTimeAsync(30_000);
				expect(notifications.length).toBe(count);
			},
		);
	});

	it("reports no progress after the call is cancelled", async () => {
		fake();
		await mountedPlan(
			() => ({ status: 200, headers: [], streamId: "cancelled" }),
			async ({ ask, host, notifications, cancel }) => {
				// A cancelled call gets no reply, so closing the transport rejects it.
				void ask("tools/call", {
					name: "ai_draft_generate",
					arguments: PLAN_INPUT,
					_meta: { progressToken: "cancelled" },
				}).catch(() => undefined);
				await vi.advanceTimersByTimeAsync(0);
				chunkTo(host, "cancelled", 0, sse(liveDraftEvents(PLAN_DRAFT).slice(0, 7)));
				await vi.advanceTimersByTimeAsync(0);
				const progress = () =>
					notifications.filter(
						(value) => (value as { method?: string }).method === "notifications/progress",
					).length;
				expect(progress()).toBe(1);
				cancel(1);
				await vi.advanceTimersByTimeAsync(30_000);
				expect(progress()).toBe(1);
			},
		);
	});

	it("ends a stream at the reader's own 30 s deadline and cancels the body", async () => {
		fake();
		let pulls = 0;
		let cancelled = false;
		const head = encoder.encode(sse(liveDraftEvents(PLAN_DRAFT).slice(0, 7)));
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					if (pulls++ === 0) controller.enqueue(head);
				},
				cancel() {
					cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		let end: unknown = "pending";
		void planDraftResponse(async () => new Response(body)).then(
			() => {
				end = "resolved";
			},
			(error: unknown) => {
				end = error;
			},
		);
		await vi.advanceTimersByTimeAsync(CONSUMER_TIMEOUT_MS - 1);
		expect(end).toBe("pending");
		await vi.advanceTimersByTimeAsync(1);
		expect(end).toBeInstanceOf(ResponsesError);
		expect((end as ResponsesError).code).toBe("TRANSIENT");
		expect(cancelled).toBe(true);
	});

	/** The outcome once settled; "pending" until then. */
	const settling = (run: Promise<unknown>): { value: unknown } => {
		const end: { value: unknown } = { value: "pending" };
		void run.then(
			(value) => {
				end.value = value;
			},
			(error: unknown) => {
				end.value = error;
			},
		);
		return end;
	};
	/** Turns of the real event loop, with the fake clock standing still. */
	const turns = async (count: number): Promise<void> => {
		for (let turn = 0; turn < count; turn++)
			await new Promise<void>((resolve) => setImmediate(resolve));
	};

	it.each([
		["nothing after it", ""],
		["[DONE]", "data: [DONE]\n\n"],
		["an unclosed [DONE]", "data: [DONE]"],
		["blank lines", "\n\n\n"],
	])(
		"ends a stream left open after its terminal event and %s at once, with the draft",
		async (_name, tail) => {
			fake();
			const answer = cancellable(`${sse(liveDraftEvents(PLAN_DRAFT))}${tail}`);
			const end = settling(
				planDraftResponse(async () => answer.response).then((response) =>
					readDraft(response, ["c1"]),
				),
			);
			await turns(5);
			expect(end.value).toEqual(drafted);
			expect(answer.cancelled()).toBe(true);
		},
	);

	it.each([
		["a comment", ": dytest\n\n"],
		["a record between it and [DONE]", ": dytest\n\ndata: [DONE]\n\n"],
		["a second [DONE]", "data: [DONE]\n\ndata: [DONE]\n\n"],
		["an event", sse([{ type: "response.dytest_unknown" }])],
	])(
		"refuses %s after the terminal event at once when the stream stays open",
		async (_name, tail) => {
			fake();
			const answer = cancellable(`${sse(liveDraftEvents(PLAN_DRAFT))}${tail}`);
			const end = settling(planDraftResponse(async () => answer.response));
			await turns(5);
			expect(end.value).toBeInstanceOf(ResponsesError);
			expect((end.value as ResponsesError).code).toBe("TRANSIENT");
			expect(answer.cancelled()).toBe(true);
		},
	);

	it("ends a stream whose clock passes 30 s between two reads, before its timer fires", async () => {
		let now = 1_000;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
		let pulls = 0;
		let cancelled = false;
		const events = liveDraftEvents(PLAN_DRAFT);
		const head = encoder.encode(sse(events.slice(0, 7)));
		const tail = encoder.encode(sse(events.slice(7)));
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pulls++;
					if (pulls === 1) controller.enqueue(head);
					else if (pulls === 2) {
						now += CONSUMER_TIMEOUT_MS + 1;
						controller.enqueue(tail);
					} else controller.close();
				},
				cancel() {
					cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		try {
			await transient(planDraftResponse(async () => new Response(body)));
		} finally {
			clock.mockRestore();
		}
		expect(cancelled).toBe(true);
	});
});
