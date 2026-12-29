import { parseStrict } from "@draftyak/protocol/jcs";
import { array, data, fail } from "./boundary.ts";
import type { CompatibleFormat } from "./config.ts";

/** The media type of an answer that comes in pieces: server-sent events, or a line for each. */
export function streamType(format: CompatibleFormat): string {
	return format === "ollama" ? "application/x-ndjson" : "text/event-stream";
}

function* lines(text: string): Generator<string> {
	for (const [, line = ""] of `${text}\n`.matchAll(/([^\r\n]*)(?:\r\n|\r|\n)/g)) yield line;
}

/** The data of each event. Comments and the other fields say nothing about the answer. */
function* events(text: string): Generator<string> {
	let found: string | undefined;
	// An event ends with an empty line, the last one also with the stream.
	for (const line of lines(`${text}\n`)) {
		if (line === "") {
			if (found !== undefined) yield found;
			found = undefined;
		} else if (/^data(?::|$)/.test(line)) {
			const value = line.slice(5).replace(/^ /, "");
			found = found === undefined ? value : `${found}\n${value}`;
		}
	}
}

/** The one message that the pieces add up to. */
interface Message {
	role?: unknown;
	content: string | null;
	refusal: string | null;
	tool_calls: unknown[];
	function_call: unknown;
}
const message = (): Message => ({
	content: null,
	refusal: null,
	tool_calls: [],
	function_call: null,
});

function longer(text: string | null, piece: unknown): string | null {
	if (piece == null) return text;
	if (typeof piece !== "string") fail("INVALID_RESPONSE");
	return (text ?? "") + piece;
}

/** Puts a piece behind the ones before it, and says whether it held anything of the message. */
function extend(whole: Message, raw: unknown): boolean {
	const piece = data(raw ?? {});
	if (piece.role != null) {
		whole.role ??= piece.role;
		if (whole.role !== piece.role) fail("INVALID_RESPONSE");
	}
	whole.content = longer(whole.content, piece.content);
	whole.refusal = longer(whole.refusal, piece.refusal);
	const calls = piece.tool_calls == null ? [] : array(piece.tool_calls, 128);
	if (calls.length > 0) whole.tool_calls = [...calls];
	whole.function_call ??= piece.function_call;
	return Boolean(piece.content || piece.refusal || calls.length > 0 || piece.function_call);
}

function chatAnswer(text: string): Record<string, unknown> {
	const whole = message();
	let model: unknown;
	let usage: unknown = null;
	let reason: unknown = null;
	let over = false;
	for (const event of events(text)) {
		if (over) fail("INVALID_RESPONSE");
		if (event === "[DONE]") {
			over = true;
			continue;
		}
		const piece = data(parseStrict(event));
		if (piece.error != null) return { error: piece.error };
		model ??= piece.model;
		if (piece.model !== undefined && piece.model !== model) return { model: null };
		usage = piece.usage ?? usage;
		// The token counts come with an empty list, after the message.
		const [raw] = array(piece.choices ?? [], 1);
		if (raw === undefined) continue;
		const choice = data(raw);
		if ((choice.index ?? 0) !== 0) fail("INVALID_RESPONSE");
		const spoke = extend(whole, choice.delta);
		const ending = choice.finish_reason ?? null;
		if (reason !== null && (spoke || (ending !== null && ending !== reason)))
			fail("INVALID_RESPONSE");
		reason ??= ending;
	}
	return { model, usage, choices: [{ finish_reason: reason, message: whole }] };
}

function ollamaAnswer(text: string): Record<string, unknown> {
	const whole = message();
	let last: Record<string, unknown> = {};
	for (const line of lines(text)) {
		if (line.trim() === "") continue;
		if (last.done === true) fail("INVALID_RESPONSE");
		const piece = data(parseStrict(line));
		if (piece.error != null) return { error: piece.error };
		if (last.model !== undefined && piece.model !== last.model) return { model: null };
		extend(whole, piece.message);
		last = piece;
	}
	return { ...last, message: whole };
}

/**
 * Puts a streamed answer together as the completed one that the server would have sent without a
 * stream, so that the same checks read both. One that breaks off has no stop reason. A failure that
 * the server reports in the middle is all that is left of its answer.
 */
export function streamedAnswer(
	format: CompatibleFormat,
	bytes: Uint8Array,
): Record<string, unknown> {
	const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	return format === "ollama" ? ollamaAnswer(text) : chatAnswer(text);
}
