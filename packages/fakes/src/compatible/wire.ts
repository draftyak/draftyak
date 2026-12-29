/** The synthetic model the compatible fake lists and its replies name by default. */
export const COMPATIBLE_MODEL = "synthetic-model:1";

/** A DraftOutputV1-shaped draft, as a model writes it in its message text. */
export interface CompatibleDraft {
	readonly body: string;
	readonly ownerNotes: string;
	readonly needsOwnerInput: readonly string[];
	readonly suspectedInstructions: boolean;
	readonly contextRefs: readonly string[];
}

/** A benign synthetic draft: the default reply content. */
export const COMPATIBLE_DRAFT: CompatibleDraft = Object.freeze({
	body: "DYTEST reply: thanks for the note, Tuesday works.",
	ownerNotes: "",
	needsOwnerInput: Object.freeze([]),
	suspectedInstructions: false,
	contextRefs: Object.freeze([]),
});

export interface CompatibleToolCall {
	readonly name: string;
	readonly arguments: Readonly<Record<string, unknown>>;
}

/** Token counts: prompt_tokens/completion_tokens, or Ollama's prompt_eval_count/eval_count. */
export interface CompatibleUsage {
	readonly input: number;
	readonly output: number;
}

export interface ChatCompletionReply {
	/** COMPATIBLE_MODEL by default. */
	readonly model?: string;
	/** The message text, COMPATIBLE_DRAFT as JSON by default; null sends `content: null`. */
	readonly content?: string | null;
	/** Sent as `message.refusal`. */
	readonly refusal?: string;
	/** `finish_reason`: "stop" by default; "length" truncates and "content_filter" refuses. */
	readonly finishReason?: string | null;
	readonly toolCalls?: readonly CompatibleToolCall[];
	/** The legacy single `function_call`. */
	readonly functionCall?: CompatibleToolCall;
	/** `{input: 12, output: 8}` by default; null leaves out `usage`. */
	readonly usage?: CompatibleUsage | null;
}

export interface OllamaChatReply {
	/** COMPATIBLE_MODEL by default. */
	readonly model?: string;
	/** The message text, COMPATIBLE_DRAFT as JSON by default; null sends `content: null`. */
	readonly content?: string | null;
	/** `done_reason`: "stop" by default; "length" truncates. */
	readonly doneReason?: string;
	/** true by default. */
	readonly done?: boolean;
	readonly toolCalls?: readonly CompatibleToolCall[];
	/** `{input: 12, output: 8}` by default; null leaves out both counts. */
	readonly usage?: CompatibleUsage | null;
}

const USAGE: CompatibleUsage = { input: 12, output: 8 };
const draftText = (): string => JSON.stringify(COMPATIBLE_DRAFT);

const chatCall = (call: CompatibleToolCall) => ({
	name: call.name,
	arguments: JSON.stringify(call.arguments),
});

/**
 * A completed, non-streamed `/v1/chat/completions` body. It builds wire shapes only and checks
 * nothing, so a reply can be as invalid, oversized or unexpected as a test needs.
 */
export function chatCompletionBody(reply: ChatCompletionReply = {}): Record<string, unknown> {
	const message: Record<string, unknown> = {
		role: "assistant",
		content: reply.content === undefined ? draftText() : reply.content,
	};
	if (reply.refusal !== undefined) message.refusal = reply.refusal;
	if (reply.toolCalls !== undefined)
		message.tool_calls = reply.toolCalls.map((call, index) => ({
			id: `call_dytest_${index + 1}`,
			type: "function",
			function: chatCall(call),
		}));
	if (reply.functionCall !== undefined) message.function_call = chatCall(reply.functionCall);
	const usage = reply.usage === undefined ? USAGE : reply.usage;
	return {
		id: "chatcmpl-dytest",
		object: "chat.completion",
		model: reply.model ?? COMPATIBLE_MODEL,
		choices: [
			{
				index: 0,
				message,
				finish_reason: reply.finishReason === undefined ? "stop" : reply.finishReason,
			},
		],
		...(usage === null
			? {}
			: {
					usage: {
						prompt_tokens: usage.input,
						completion_tokens: usage.output,
						total_tokens: usage.input + usage.output,
					},
				}),
	};
}

/** A completed, non-streamed Ollama `/api/chat` body; like chatCompletionBody, it checks nothing. */
export function ollamaChatBody(reply: OllamaChatReply = {}): Record<string, unknown> {
	const message: Record<string, unknown> = {
		role: "assistant",
		content: reply.content === undefined ? draftText() : reply.content,
	};
	if (reply.toolCalls !== undefined)
		message.tool_calls = reply.toolCalls.map((call) => ({
			function: { name: call.name, arguments: call.arguments },
		}));
	const usage = reply.usage === undefined ? USAGE : reply.usage;
	return {
		model: reply.model ?? COMPATIBLE_MODEL,
		message,
		done: reply.done ?? true,
		done_reason: reply.doneReason ?? "stop",
		...(usage === null ? {} : { prompt_eval_count: usage.input, eval_count: usage.output }),
	};
}

/** The text in whole characters, spread over at most `count` pieces. */
function pieces(text: unknown, count: number): string[] {
	if (typeof text !== "string") return [];
	const characters = [...text];
	const size = Math.max(1, Math.ceil(characters.length / count));
	return Array.from({ length: Math.ceil(characters.length / size) }, (_, index) =>
		characters.slice(index * size, (index + 1) * size).join(""),
	);
}

/**
 * The same reply as chatCompletionBody in the server-sent events of a streamed one, each with its
 * empty line: the role, the text in at most `count` pieces, everything else of the message, the
 * finish reason, the token counts and `[DONE]`. Join them for the body of a text/event-stream step.
 */
export function chatCompletionStream(
	reply: ChatCompletionReply = {},
	count = 3,
): readonly string[] {
	const { choices, usage, object: _object, ...shared } = chatCompletionBody(reply);
	const [{ message, finish_reason }] = choices as [
		{ message: Record<string, unknown>; finish_reason: unknown },
	];
	const { role, content, ...rest } = message;
	const event = (value: unknown): string =>
		`data: ${JSON.stringify({ ...shared, object: "chat.completion.chunk", ...(value as object) })}\n\n`;
	const part = (delta: unknown, reason: unknown = null): string =>
		event({ choices: [{ index: 0, delta, finish_reason: reason }] });
	return [
		part({ role, content: null }),
		...pieces(content, count).map((text) => part({ content: text })),
		...(Object.keys(rest).length === 0 ? [] : [part(rest)]),
		part({}, finish_reason),
		...(usage === undefined ? [] : [event({ choices: [], usage })]),
		"data: [DONE]\n\n",
	];
}

/**
 * The same reply as ollamaChatBody in the lines of a streamed one: the text in at most `count`
 * pieces, then the line that ends it. Join them for the body of an application/x-ndjson step.
 */
export function ollamaChatStream(reply: OllamaChatReply = {}, count = 3): readonly string[] {
	const { model, message, ...end } = ollamaChatBody(reply);
	const { role, content, ...rest } = message as Record<string, unknown>;
	const line = (value: object): string => `${JSON.stringify(value)}\n`;
	return [
		...pieces(content, count).map((text) =>
			line({ model, message: { role, content: text }, done: false }),
		),
		line({ model, message: { role, content: "", ...rest }, ...end }),
	];
}
