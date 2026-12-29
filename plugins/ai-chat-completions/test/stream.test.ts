import {
	type ChatCompletionReply,
	chatCompletionStream,
	type OllamaChatReply,
	ollamaChatStream,
} from "@draftyak/fakes/compatible";
import { DraftOutcome } from "@draftyak/protocol/ai-provider-v1";
import { describe, expect, it } from "vitest";
import {
	CompatibleError,
	type CompatibleFormat,
	type CompatibleResponse,
	MAX_CONTENT_BYTES,
	MAX_STREAM_BYTES,
} from "../src/index.ts";
import { core, MODEL, OUTPUT, REQUEST, response } from "./helpers.ts";

const formats = ["json_schema", "json_object", "ollama"] as const;
const chatFormats = ["json_schema", "json_object"] as const;
const TEXT = JSON.stringify(OUTPUT);
const DRAFT = {
	kind: "draft",
	model: MODEL,
	fallback: false,
	usage: { input: 12, output: 8 },
	output: OUTPUT,
};
type Reply = ChatCompletionReply & OllamaChatReply;

const type = (format: CompatibleFormat): string =>
	format === "ollama" ? "application/x-ndjson" : "text/event-stream; charset=utf-8";
function wire(format: CompatibleFormat, reply: Reply = {}, count?: number): readonly string[] {
	const full = { content: TEXT, ...reply };
	return format === "ollama" ? ollamaChatStream(full, count) : chatCompletionStream(full, count);
}
function streamed(
	format: CompatibleFormat,
	body: string | Uint8Array,
	contentType = type(format),
): CompatibleResponse {
	return {
		status: 200,
		url: core(format).config.endpoint,
		contentType,
		body: typeof body === "string" ? new TextEncoder().encode(body) : body,
	};
}
function parse(format: CompatibleFormat, body: string | readonly string[]): DraftOutcome {
	const text = typeof body === "string" ? body : body.join("");
	const outcome = core(format).parse(REQUEST, streamed(format, text));
	expect(DraftOutcome.safeParse(outcome).success).toBe(true);
	expect(JSON.stringify(outcome)).not.toContain("PRIVATE_CANARY");
	return outcome;
}
/** An event or a line of its own. */
const piece = (format: CompatibleFormat, value: unknown): string =>
	format === "ollama" ? `${JSON.stringify(value)}\n` : `data: ${JSON.stringify(value)}\n\n`;
const chunk = (delta: unknown, more: object = {}): string =>
	piece("json_schema", { model: MODEL, choices: [{ index: 0, delta, ...more }] });

describe("a streamed answer", () => {
	it.each(formats)("adds up to the draft of a completed %s answer", (format) => {
		for (const count of [1, 3, 500]) expect(parse(format, wire(format, {}, count))).toEqual(DRAFT);
	});

	it("reads events with comments, other fields, several data lines and any line end", () => {
		const events = wire("json_schema");
		const noisy = [": warming up\n\n", "retry: 5\nid: 1\n\n", ...events].join("\n");
		expect(parse("json_schema", noisy)).toEqual(DRAFT);
		for (const end of ["\r\n", "\r"])
			expect(parse("json_schema", noisy.replaceAll("\n", end))).toEqual(DRAFT);
		const [first = "", ...rest] = events;
		const split = `event: message\n${first.replace("data: {", "data:{\ndata:")}`;
		expect(parse("json_schema", [split, ...rest])).toEqual(DRAFT);
		// The last event may end with the stream instead of an empty line.
		expect(parse("json_schema", events.join("").trimEnd())).toEqual(DRAFT);
		expect(parse("ollama", wire("ollama").join("\r\n").trimEnd())).toEqual(DRAFT);
	});

	it.each(chatFormats)("leaves the thinking of a %s model out of the draft", (format) => {
		const [first = "", ...rest] = wire(format);
		const thinking = ["reasoning_content", "reasoning"].map((name) =>
			chunk({ [name]: "PRIVATE_CANARY" }),
		);
		expect(parse(format, [first, ...thinking, ...rest])).toEqual(DRAFT);
	});
	it("leaves the thinking of an Ollama model out of the draft", () => {
		const message = { role: "assistant", content: "", thinking: "PRIVATE_CANARY" };
		const line = piece("ollama", { model: MODEL, message, done: false });
		expect(parse("ollama", [line, ...wire("ollama")])).toEqual(DRAFT);
	});

	it.each(formats)("never turns part of a %s answer into another draft", (format) => {
		const whole = Buffer.from(wire(format, {}, 4).join(""));
		let drafts = 0;
		for (let end = 0; end <= whole.byteLength; end++) {
			const outcome = core(format).parse(REQUEST, streamed(format, whole.subarray(0, end)));
			if (outcome.kind !== "draft") continue;
			drafts++;
			expect(outcome.output).toEqual(OUTPUT);
		}
		expect(drafts).toBeGreaterThan(0);
	});

	it("says that an answer broke off, whatever came before", () => {
		for (const count of [0, 1, 3])
			expect(parse("json_schema", wire("json_schema").slice(0, count))).toMatchObject(
				count === 0
					? { kind: "unexpected", stopReason: "model_mismatch" }
					: { kind: "unexpected", stopReason: null },
			);
		expect(parse("ollama", wire("ollama").slice(0, 2))).toMatchObject({
			kind: "unexpected",
			stopReason: "not_done",
		});
	});

	it.each(formats)("reports a failure in the middle of a %s answer without its text", (format) => {
		const [first = "", ...rest] = wire(format);
		for (const error of ["PRIVATE_CANARY", { code: 500, message: "PRIVATE_CANARY" }]) {
			let thrown: unknown;
			try {
				parse(format, [first, piece(format, { error }), ...rest]);
			} catch (failure) {
				thrown = failure;
			}
			expect(thrown).toBeInstanceOf(CompatibleError);
			expect(thrown).toMatchObject({ code: "TRANSIENT", message: "TRANSIENT" });
		}
	});

	it.each(formats)("refuses a %s answer once any piece names another model", (format) => {
		const pieces = wire(format);
		for (const index of pieces.keys()) {
			const changed = pieces.with(index, (pieces[index] ?? "").replace(MODEL, "another-model"));
			if (changed[index] === pieces[index]) continue;
			expect(parse(format, changed)).toMatchObject({
				kind: "unexpected",
				stopReason: "model_mismatch",
			});
		}
	});

	it.each([
		["length", "truncated"],
		["content_filter", "refusal"],
		["tool_calls", "unexpected"],
	])("reads the stop reason %s from the end of the stream", (finishReason, kind) => {
		expect(parse("json_schema", wire("json_schema", { finishReason }))).toMatchObject({
			kind,
			usage: { input: 12, output: 8 },
		});
	});
	it("reads a cut Ollama answer from its last line", () => {
		expect(parse("ollama", wire("ollama", { doneReason: "length" }))).toMatchObject({
			kind: "truncated",
			usage: { input: 12, output: 8 },
		});
	});

	it("keeps a refusal and a call of a tool from becoming a draft", () => {
		const call = { name: "PRIVATE_CANARY", arguments: {} };
		expect(parse("json_schema", wire("json_schema", { refusal: "PRIVATE_CANARY" }))).toMatchObject({
			kind: "refusal",
		});
		for (const [format, reply] of [
			["json_schema", { toolCalls: [call] }],
			["json_schema", { functionCall: call }],
			["ollama", { toolCalls: [call] }],
		] as const)
			expect(parse(format, wire(format, reply))).toMatchObject({
				kind: "unexpected",
				stopReason: "invalid_message",
			});
	});

	it("refuses pieces that don't belong to one answer", () => {
		const events = wire("json_schema");
		const finished = events.length - 2;
		const lines = wire("ollama");
		const invalid = { kind: "unexpected", stopReason: "invalid_response" };
		for (const body of [
			[...events, chunk({ content: "PRIVATE_CANARY" })],
			[...events, "data: [DONE]\n\n"],
			events.toSpliced(finished, 0, chunk({ content: "PRIVATE_CANARY" })),
			events.toSpliced(finished, 0, chunk({ refusal: "PRIVATE_CANARY" })),
			events.toSpliced(finished, 0, chunk({}, { finish_reason: "length" })),
			events.toSpliced(1, 0, chunk({ role: "user" })),
			events.toSpliced(1, 0, chunk({ content: "PRIVATE_CANARY" }, { index: 1 })),
			events.toSpliced(1, 0, chunk({ content: ["PRIVATE_CANARY"] })),
			events.toSpliced(1, 0, piece("json_schema", { model: MODEL, choices: [{}, {}] })),
			events.toSpliced(1, 0, "data: PRIVATE_CANARY\n\n"),
			events.toSpliced(1, 0, 'data: {"PRIVATE_CANARY":1,"PRIVATE_CANARY":2}\n\n'),
			events.toSpliced(1, 0, "data: []\n\n"),
		])
			expect(parse("json_schema", body)).toMatchObject(invalid);
		// An empty piece after the end adds nothing, and some servers count their tokens there.
		expect(parse("json_schema", events.toSpliced(finished, 0, chunk({ content: "" })))).toEqual(
			DRAFT,
		);
		for (const body of [
			[...lines, ...lines],
			lines.toSpliced(1, 0, piece("ollama", { model: MODEL, message: { role: "tool" } })),
			lines.toSpliced(1, 0, "PRIVATE_CANARY\n"),
			lines.toSpliced(1, 0, "data: {}\n"),
		])
			expect(parse("ollama", body)).toMatchObject(invalid);
	});

	it.each(chatFormats)("takes the token counts of a %s answer only when it has them", (format) => {
		expect(parse(format, wire(format, { usage: null }))).toEqual({
			...DRAFT,
			usage: { input: null, output: 0 },
		});
	});

	it.each(formats)("refuses invalid UTF-8 and the other dialect's stream for %s", (format) => {
		const provider = core(format);
		const body = wire(format).join("");
		const other = type(format === "ollama" ? "json_schema" : "ollama");
		for (const input of [
			streamed(format, body, other),
			streamed(format, body, "text/plain"),
			streamed(format, body, "application/json"),
			streamed(format, Buffer.concat([Buffer.from(body), Buffer.from([0xc0, 0xaf])])),
		])
			expect(provider.parse(REQUEST, input)).toMatchObject({
				kind: "unexpected",
				stopReason: "invalid_response",
			});
	});

	it("bounds the whole stream and the text in it", () => {
		const provider = core();
		const body = Buffer.from(wire("json_schema").join(""));
		const filled = (size: number): Uint8Array => {
			const padding = Buffer.alloc(size - body.byteLength, "x");
			padding.write(":", 0);
			padding.write("\n\n", padding.byteLength - 2);
			return Buffer.concat([padding, body]);
		};
		expect(provider.parse(REQUEST, streamed("json_schema", filled(MAX_STREAM_BYTES)))).toEqual(
			DRAFT,
		);
		expect(
			provider.parse(REQUEST, streamed("json_schema", filled(MAX_STREAM_BYTES + 1))),
		).toMatchObject({ kind: "unexpected", stopReason: "invalid_response" });
		const long = JSON.stringify({ ...OUTPUT, contextRefs: ["\u754c".repeat(44_000)] });
		expect(Buffer.byteLength(long)).toBeGreaterThan(MAX_CONTENT_BYTES);
		expect(parse("json_schema", wire("json_schema", { content: long }))).toMatchObject({
			kind: "invalid",
			problems: ["output: too_big"],
		});
	});

	it("keeps the list of models to a completed answer", () => {
		const provider = core();
		const list = { ...response(provider, {}), url: provider.config.modelsEndpoint };
		const body = new TextEncoder().encode(piece("json_schema", { data: [{ id: MODEL }] }));
		expect(() => provider.models({ ...list, contentType: "text/event-stream", body })).toThrow(
			CompatibleError,
		);
	});
});
