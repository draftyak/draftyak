import { performance } from "node:perf_hooks";
import { MAX_CONTENT_BLOCKS, MAX_OUTPUT_ITEMS, ResponsesError } from "@draftyak/ai-responses-api";
import { MAX_DRAFT_OUTPUT_TEXT_BYTES } from "@draftyak/protocol/draft-output-text";
import { parseStrict } from "@draftyak/protocol/jcs";
import { _iterSSEMessages } from "openai/core/streaming";
import { brokerRefusal } from "./broker-refused.ts";
import { failureFacts, SiwcFailure } from "./failure.ts";
import {
	CONSUMER_TIMEOUT_MS,
	MAX_ERROR_BYTES,
	MAX_EVENT_BYTES,
	MAX_FORWARDED_BYTES,
	MAX_RECORD_BYTES,
	MAX_WIRE_BYTES,
	MAX_WIRE_EVENTS,
	MAX_WIRE_READS,
	MAX_WIRE_RECORDS,
	record,
} from "./limits.ts";

const transient = (): ResponsesError => new ResponsesError("TRANSIENT");
const interruptedStream = (): SiwcFailure => new SiwcFailure("stream", "STREAM_INTERRUPTED");
const OPEN = Symbol("open");
const text = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;
// A failure inside a 2xx stream keeps the stream's status and an identifier-shaped code and param.
const eventFailure = (status: number, error: Record<string, unknown>): SiwcFailure =>
	new SiwcFailure("event", null, {
		status,
		apiCode: text(error.code),
		param: text(error.param),
		shape: "event",
	});

function cancelBody(response: Response): void {
	try {
		void Promise.resolve(response.body?.cancel()).catch(() => undefined);
	} catch {
		// A late or failed response cannot delay the settled consumer.
	}
}

// What the stream showed besides its terminal event.
interface Seen {
	// output_text deltas by (output_index, content_index).
	readonly deltas: Map<string, string[]>;
	bytes: number;
	overflow: boolean;
	readonly doneTexts: string[];
	readonly doneItems: Map<number, unknown>;
	refusal: boolean;
	toolCall: boolean;
	// An added or done item that is neither reasoning nor a message.
	foreign: boolean;
	// Copies of the output that can't be told apart or compared.
	mismatch: boolean;
}

const index = (value: unknown, limit: number): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < limit;
const foreign = (item: unknown): boolean =>
	!record(item) || (item.type !== "reasoning" && item.type !== "message");
// By block tag only, as readDraft finds a refusal: the refused text is never read.
const refused = (item: unknown): boolean =>
	record(item) &&
	Array.isArray(item.content) &&
	item.content.length <= MAX_CONTENT_BLOCKS &&
	item.content.some((block) => record(block) && block.type === "refusal");

function collect(event: Record<string, unknown>, seen: Seen): void {
	const type = event.type as string;
	if (type === "response.output_text.delta") {
		const { delta } = event;
		if (
			!index(event.output_index, MAX_OUTPUT_ITEMS) ||
			!index(event.content_index, MAX_CONTENT_BLOCKS) ||
			typeof delta !== "string"
		)
			throw transient();
		if (seen.overflow) return;
		const key = `${event.output_index}:${event.content_index}`;
		const parts = seen.deltas.get(key) ?? [];
		if (parts.length === 0) seen.deltas.set(key, parts);
		seen.bytes += Buffer.byteLength(delta);
		// Past the cap no draft can follow, so nothing more is kept.
		if (seen.bytes > MAX_DRAFT_OUTPUT_TEXT_BYTES) seen.overflow = true;
		else parts.push(delta);
	} else if (type === "response.output_text.done") {
		if (typeof event.text === "string") seen.doneTexts.push(event.text);
		else seen.mismatch = true;
	} else if (type === "response.output_item.done") {
		const at = event.output_index;
		if (!index(at, MAX_OUTPUT_ITEMS)) throw transient();
		if (foreign(event.item)) seen.foreign = true;
		// A refusal counts even when a later item at the same index replaces this one.
		if (refused(event.item)) seen.refusal = true;
		if (seen.doneItems.has(at)) seen.mismatch = true;
		seen.doneItems.set(at, event.item);
		if (seen.doneItems.size > MAX_OUTPUT_ITEMS) throw transient();
	} else if (type === "response.output_item.added") {
		if (foreign(event.item)) seen.foreign = true;
	} else if (type === "response.refusal.delta" || type === "response.refusal.done") {
		seen.refusal = true;
	} else if (
		type.startsWith("response.function_call_arguments.") ||
		type.startsWith("response.custom_tool_call_input.")
	) {
		seen.toolCall = true;
	}
	// Any other type is unknown and ignored, response.metadata included.
}

type Item = Record<string, unknown>;
const messagesIn = (items: readonly unknown[]): Item[] =>
	items.filter((item): item is Item => record(item) && item.type === "message");
const outputTexts = (message: Item): unknown[] =>
	(Array.isArray(message.content) ? message.content : [])
		.filter((block): block is Item => record(block) && block.type === "output_text")
		.map((block) => block.text);
const textPart = (value: string): Item => ({ type: "output_text", text: value, annotations: [] });

/**
 * The output readDraft judges for a completed response. The stream is the only sure copy of the
 * text, so every other copy must agree with it; [] ends as unexpected output, never a draft.
 */
function completedOutput(final: unknown, seen: Seen): unknown[] {
	if (final !== undefined && final !== null && !Array.isArray(final)) return [];
	const last: readonly unknown[] = Array.isArray(final) ? final : [];
	const done = [...seen.doneItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
	if (seen.toolCall || seen.foreign || last.length > MAX_OUTPUT_ITEMS || last.some(foreign))
		return [];
	if (seen.refusal || done.some(refused) || last.some(refused))
		return [
			{ type: "message", role: "assistant", status: "completed", content: [{ type: "refusal" }] },
		];
	if (seen.mismatch || seen.overflow || seen.deltas.size > 1) return [];
	const [parts] = seen.deltas.values();
	const streamed = parts?.join("");
	const copies: unknown[] = [...(streamed === undefined ? [] : [streamed]), ...seen.doneTexts];
	const agree = (): boolean =>
		copies.every((copy) => typeof copy === "string" && copy === copies[0]);
	if (done.length === 0) {
		if (last.length === 0)
			return streamed !== undefined && agree()
				? [
						{
							type: "message",
							role: "assistant",
							status: "completed",
							content: [textPart(streamed)],
						},
					]
				: [];
		// A completed output that repeats the items is used as it came.
		const [only, ...others] = messagesIn(last);
		if (only && others.length === 0) copies.push(...outputTexts(only));
		return agree() ? [...last] : [];
	}
	const [only, ...others] = messagesIn(done);
	// readDraft refuses items with no message, or several.
	if (!only || others.length > 0) return done;
	if (last.length > 0) {
		const [repeated, ...more] = messagesIn(last);
		const texts = repeated && more.length === 0 ? outputTexts(repeated) : [];
		if (texts.length === 0) return [];
		copies.push(...texts);
	}
	const content = only.content;
	if (content === undefined || (Array.isArray(content) && content.length === 0)) {
		// What the live route's done item holds isn't recorded: a message with no parts takes the
		// stream's text, and keeps its own status and phase.
		if (streamed === undefined || !agree()) return [];
		return done.map((item) => (item === only ? { ...only, content: [textPart(streamed)] } : item));
	}
	copies.push(...outputTexts(only));
	return agree() ? done : [];
}

/**
 * Reads the plan route's draft stream to its terminal response, for readDraft. The live route's
 * completed response holds no output, so the output is rebuilt from the stream's own events.
 * Ported from completedResponse in plugins/ai-responses-api/src/runner.ts.
 */
export async function planDraftResponse(
	send: (signal: AbortSignal) => Promise<Response>,
	caller?: AbortSignal,
): Promise<Record<string, unknown>> {
	const deadline = performance.now() + CONSUMER_TIMEOUT_MS;
	const expired = (): boolean => performance.now() >= deadline;
	if (caller?.aborted) throw new ResponsesError("ABORTED");
	const controller = new AbortController();
	let response: Response | undefined;
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	let ended = false;
	let cancelled = false;
	let reads = 0;
	// The body itself failed after the answer arrived: an interrupted stream, never a refusal.
	let sourceFailed = false;
	const cancel = (): void => {
		if (cancelled || ended || (!reader && !response)) return;
		cancelled = true;
		try {
			if (reader) void Promise.resolve(reader.cancel()).catch(() => undefined);
			else if (response) cancelBody(response);
		} catch {
			// Cleanup is detached from cancellation and failure results.
		}
	};
	let interrupt: (reason: ResponsesError) => void = () => {};
	const interrupted = new Promise<never>((_resolve, reject) => {
		interrupt = reject;
	});
	void interrupted.catch(() => undefined);
	const stop = (): void => {
		controller.abort();
		cancel();
	};
	const abort = (): void => {
		interrupt(caller?.aborted ? new ResponsesError("ABORTED") : transient());
		stop();
	};
	caller?.addEventListener("abort", abort, { once: true });
	const timer = setTimeout(abort, CONSUMER_TIMEOUT_MS);
	const read = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
		if (++reads > MAX_WIRE_READS || controller.signal.aborted || expired() || !reader)
			throw transient();
		let next: ReadableStreamReadResult<Uint8Array>;
		try {
			next = await Promise.race([reader.read(), interrupted]);
		} catch (error) {
			if (!controller.signal.aborted && !expired()) sourceFailed = true;
			throw error;
		}
		if (controller.signal.aborted || expired()) throw transient();
		if (next.done) ended = true;
		else if (!(next.value instanceof Uint8Array)) throw transient();
		return next;
	};
	try {
		response = await Promise.race([
			Promise.resolve()
				.then(() => {
					if (controller.signal.aborted || expired()) throw transient();
					return send(controller.signal);
				})
				.then((received) => {
					if (controller.signal.aborted || expired()) {
						cancelBody(received);
						throw transient();
					}
					return received;
				}),
			interrupted,
		]);
		if (controller.signal.aborted || expired()) throw transient();
		const status = response.status;
		const headers = response.headers;
		const body = response.body;
		if (!response.ok) {
			// The known status outlives a body that is missing, oversized, malformed or cut short.
			let answer: string | undefined;
			if (body) {
				reader = body.getReader();
				const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
				try {
					let bytes = 0;
					let decoded = "";
					for (;;) {
						const next = await read();
						if (next.done) break;
						bytes += next.value.byteLength;
						if (bytes > MAX_ERROR_BYTES) throw transient();
						decoded += decoder.decode(next.value, { stream: true });
					}
					answer = decoded + decoder.decode();
				} catch (error) {
					if (caller?.aborted || expired() || controller.signal.aborted) throw error;
				}
			}
			if (expired()) throw transient();
			const refusal = answer === undefined ? undefined : brokerRefusal(status, headers, answer);
			if (refusal) throw refusal;
			let parsed: unknown;
			try {
				parsed = answer === undefined ? undefined : parseStrict(answer);
			} catch {
				// A body that isn't JSON still leaves the status.
			}
			throw new SiwcFailure("http", null, failureFacts(status, headers, parsed));
		}
		if (!body) throw transient();
		// The live route's draft answers carry no content-type.
		const mediaType = headers.get("content-type");
		if (mediaType !== null && mediaType.split(";")[0]?.trim().toLowerCase() !== "text/event-stream")
			throw transient();
		reader = body.getReader();
		const utf8 = new TextDecoder("utf-8", { fatal: true });
		let total = 0;
		let recordBytes = 0;
		let lineBytes = 0;
		let records = 0;
		let skipLF = false;
		let crClosedRecord = false;
		let closedRecordBytes = 0;
		// Non-empty lines, and the line counts at which the last two records holding one ended.
		let lines = 0;
		let lastEnd = 0;
		let priorEnd = 0;
		const endRecord = (): void => {
			if (lines === lastEnd) return;
			priorEnd = lastEnd;
			lastEnd = lines;
		};
		const scan = (chunk: Uint8Array): void => {
			for (const byte of chunk) {
				if (skipLF && byte === 10) {
					skipLF = false;
					if (crClosedRecord) {
						if (closedRecordBytes + 1 > MAX_RECORD_BYTES) throw transient();
					} else if (++recordBytes > MAX_RECORD_BYTES) throw transient();
					continue;
				}
				skipLF = false;
				if (++recordBytes > MAX_RECORD_BYTES) throw transient();
				if (byte === 10 || byte === 13) {
					crClosedRecord = lineBytes === 0;
					if (crClosedRecord) {
						if (++records > MAX_WIRE_RECORDS) throw transient();
						closedRecordBytes = recordBytes;
						recordBytes = 0;
						endRecord();
					} else lines++;
					lineBytes = 0;
					skipLF = byte === 13;
				} else lineBytes++;
			}
		};
		let terminal: Record<string, unknown> | undefined;
		// A body that ends inside a record or a character, before any terminal event, was cut short.
		const cut = (): boolean => ended && terminal === undefined;
		let pending: Uint8Array | undefined;
		let offset = 0;
		let wireFailed = false;
		const bounded = new ReadableStream<Uint8Array>(
			{
				async pull(sink) {
					try {
						if (controller.signal.aborted || expired()) throw transient();
						if (!pending || offset === pending.byteLength) {
							const next = await read();
							if (next.done) {
								utf8.decode();
								if (recordBytes && ++records > MAX_WIRE_RECORDS) throw transient();
								if (lineBytes) lines++;
								endRecord();
								sink.close();
								return;
							}
							total += next.value.byteLength;
							if (total > MAX_WIRE_BYTES) throw transient();
							pending = next.value;
							offset = 0;
						}
						const chunk = pending.slice(offset, offset + MAX_FORWARDED_BYTES);
						scan(chunk);
						utf8.decode(chunk, { stream: true });
						if (expired()) throw transient();
						offset += chunk.byteLength;
						sink.enqueue(chunk);
					} catch (error) {
						wireFailed = true;
						if (cut() && error instanceof TypeError) sourceFailed = true;
						stop();
						sink.error(sourceFailed ? interruptedStream() : transient());
					}
				},
				cancel,
			},
			{ highWaterMark: 0 },
		);
		const messages = _iterSSEMessages(new Response(bounded, { status, headers }), controller);
		const seen: Seen = {
			deltas: new Map(),
			bytes: 0,
			overflow: false,
			doneTexts: [],
			doneItems: new Map(),
			refusal: false,
			toolCall: false,
			foreign: false,
			mismatch: false,
		};
		let done = false;
		let events = 0;
		// The lines the parser took into events, in all and up to the terminal event.
		let taken = 0;
		let takenAtTerminal = 0;
		// After the terminal event nothing more is waited for. The event loop's next turn comes only
		// once every byte that has already arrived is read, so a body still open then ends here.
		let open = false;
		let turn: ReturnType<typeof setImmediate> | undefined;
		const nothingMore = (): Promise<typeof OPEN> =>
			new Promise((resolve) => {
				turn = setImmediate(resolve, OPEN);
			});
		try {
			for (;;) {
				if (expired()) throw transient();
				const next = await Promise.race(
					terminal === undefined
						? [messages.next(), interrupted]
						: [messages.next(), interrupted, nothingMore()],
				);
				clearImmediate(turn);
				if (expired()) throw transient();
				if (next === OPEN) {
					open = true;
					break;
				}
				if (next.done) break;
				const sse = next.value;
				taken += sse.raw.length;
				if (
					++events > MAX_WIRE_EVENTS ||
					sse.data.length > MAX_EVENT_BYTES ||
					Buffer.byteLength(sse.data) > MAX_EVENT_BYTES ||
					done
				)
					throw transient();
				if (expired()) throw transient();
				if (sse.data === "[DONE]") {
					if (terminal === undefined) throw transient();
					done = true;
					continue;
				}
				let event: unknown;
				try {
					event = JSON.parse(sse.data);
				} catch {
					throw cut() ? interruptedStream() : transient();
				}
				if (expired()) throw transient();
				if (
					!record(event) ||
					typeof event.type !== "string" ||
					(sse.event !== null && sse.event !== event.type) ||
					terminal !== undefined
				)
					throw transient();
				// The code sits on the event itself, or in an error object inside it.
				if (event.type === "error")
					throw eventFailure(
						status,
						typeof event.code !== "string" && record(event.error) ? event.error : event,
					);
				if (
					event.type === "response.completed" ||
					event.type === "response.failed" ||
					event.type === "response.incomplete"
				) {
					const ending = event.response;
					if (!record(ending) || ending.status !== event.type.slice(9)) throw transient();
					// readDraft would drop a failed terminal's codes, so it never gets one.
					if (event.type === "response.failed")
						throw eventFailure(status, record(ending.error) ? ending.error : {});
					terminal = ending;
					takenAtTerminal = taken;
				} else collect(event, seen);
			}
		} finally {
			clearImmediate(turn);
			// Abort first: SDK iterator cleanup must not await a pending body cancellation.
			controller.abort();
			void messages.return().catch(() => undefined);
		}
		if (caller?.aborted || expired()) throw transient();
		if (!open) {
			if (wireFailed) throw sourceFailed ? interruptedStream() : transient();
			if (!ended) throw transient();
		}
		if (terminal === undefined) throw interruptedStream();
		// Every line must reach an event: a record after the terminal event or [DONE] that forms
		// none, or one between them, ends the stream. Of a body left open, the records it closed
		// count; the one still open is cancelled with the body.
		if ((open ? lastEnd : lines) !== taken || (done && priorEnd !== takenAtTerminal))
			throw transient();
		if (terminal.status !== "completed") return terminal;
		return { ...terminal, output: completedOutput(terminal.output, seen) };
	} catch (error) {
		if (caller?.aborted) throw new ResponsesError("ABORTED");
		if (expired()) throw transient();
		if (error instanceof SiwcFailure || error instanceof ResponsesError) throw error;
		throw sourceFailed ? interruptedStream() : transient();
	} finally {
		clearTimeout(timer);
		caller?.removeEventListener("abort", abort);
		stop();
		try {
			reader?.releaseLock();
		} catch {
			// A detached pending read cannot replace the result.
		}
	}
}
