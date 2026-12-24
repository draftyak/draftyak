import { performance } from "node:perf_hooks";
import { ResponsesError } from "@draftyak/ai-responses-api";
import { ModelId, type ModelInfo } from "@draftyak/protocol/ai-provider-v1";
import { type ProbeResult, wellFormedText } from "@draftyak/protocol/extension";
import { parseStrict } from "@draftyak/protocol/jcs";
import { PluginError } from "@draftyak/sdk/errors";
import { brokerRefusal } from "./broker-refused.ts";
import { failureFacts, SiwcFailure } from "./failure.ts";
import {
	CONSUMER_TIMEOUT_MS,
	MAX_ERROR_BYTES,
	MAX_METADATA_BYTES,
	MAX_WIRE_READS,
	record,
} from "./limits.ts";

const MAX_LISTED_MODELS = 500;
const DisplayName = wellFormedText(128);

const transient = (): ResponsesError => new ResponsesError("TRANSIENT");

function cancelBody(response: Response): void {
	try {
		void Promise.resolve(response.body?.cancel()).catch(() => undefined);
	} catch {
		// A late or failed response cannot delay the settled consumer.
	}
}

/**
 * The plan route's model list, bounded. Ported from metadataResponse in
 * plugins/ai-responses-api/src/runner.ts, without its model-lookup branch.
 */
export async function planModelsResponse(
	send: (signal: AbortSignal) => Promise<Response>,
	caller?: AbortSignal,
): Promise<unknown> {
	const deadline = performance.now() + CONSUMER_TIMEOUT_MS;
	const expired = (): boolean => performance.now() >= deadline;
	if (caller?.aborted) throw new ResponsesError("ABORTED");
	const controller = new AbortController();
	let response: Response | undefined;
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	let ended = false;
	let reads = 0;
	let stopped = false;
	let reject: (reason: ResponsesError) => void = () => {};
	const interrupted = new Promise<never>((_resolve, no) => {
		reject = no;
	});
	void interrupted.catch(() => undefined);
	const stop = (): void => {
		if (stopped) return;
		stopped = true;
		controller.abort();
		try {
			if (!ended && reader) void Promise.resolve(reader.cancel()).catch(() => undefined);
			else if (!ended && response) cancelBody(response);
		} catch {
			// A cancellation hook cannot delay the bounded result.
		}
	};
	const abort = (): void => {
		reject(caller?.aborted ? new ResponsesError("ABORTED") : transient());
		stop();
	};
	caller?.addEventListener("abort", abort, { once: true });
	const timer = setTimeout(abort, CONSUMER_TIMEOUT_MS);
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
		const { status, headers } = response;
		// The live route's draft answers carry no content-type, so a list may come without one too: the
		// strict parse judges its body.
		const mediaType = headers.get("content-type");
		if (
			response.ok &&
			mediaType !== null &&
			mediaType.split(";")[0]?.trim().toLowerCase() !== "application/json"
		)
			throw transient();
		if (!response.body) {
			if (response.ok) throw transient();
			throw new SiwcFailure("http", null, failureFacts(status, headers, undefined));
		}
		reader = response.body.getReader();
		// The byte-order mark stays in the text, so the strict parse refuses it.
		const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
		const limit = response.ok ? MAX_METADATA_BYTES : MAX_ERROR_BYTES;
		let text: string | undefined = "";
		try {
			let bytes = 0;
			for (;;) {
				if (++reads > MAX_WIRE_READS || controller.signal.aborted || expired()) throw transient();
				const next = await Promise.race([reader.read(), interrupted]);
				if (controller.signal.aborted || expired()) throw transient();
				if (next.done) {
					ended = true;
					break;
				}
				if (!(next.value instanceof Uint8Array)) throw transient();
				bytes += next.value.byteLength;
				if (bytes > limit) throw transient();
				text += decoder.decode(next.value, { stream: true });
			}
			text += decoder.decode();
		} catch (error) {
			if (caller?.aborted || expired() || response.ok) throw error;
			// A malformed, oversized or cut error body does not erase the known status.
			text = undefined;
		}
		if (expired()) throw transient();
		if (!response.ok) {
			const refusal = text === undefined ? undefined : brokerRefusal(status, headers, text);
			if (refusal) throw refusal;
			let parsed: unknown;
			try {
				parsed = text === undefined ? undefined : parseStrict(text);
			} catch {
				// A body that isn't JSON still leaves the status.
			}
			throw new SiwcFailure("http", null, failureFacts(status, headers, parsed));
		}
		let value: unknown;
		try {
			value = parseStrict(text as string);
		} catch {
			throw transient();
		}
		stop();
		if (caller?.aborted || expired()) throw transient();
		return value;
	} catch (error) {
		if (caller?.aborted) throw new ResponsesError("ABORTED");
		if (expired()) throw transient();
		if (error instanceof SiwcFailure || error instanceof ResponsesError) throw error;
		throw transient();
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

/** The listed models, in the server's order; any other shape is an error, never an empty list. */
export function parsePlanModels(value: unknown): { models: ModelInfo[] } {
	if (!record(value) || !Array.isArray(value.models)) throw transient();
	const models: ModelInfo[] = [];
	const ids = new Set<string>();
	for (const element of value.models) {
		if (!record(element)) throw transient();
		if (element.visibility !== "list") continue;
		const id = ModelId.safeParse(element.slug, { jitless: true });
		if (!id.success || ids.has(id.data) || models.length >= MAX_LISTED_MODELS) throw transient();
		ids.add(id.data);
		const name = DisplayName.safeParse(element.display_name, { jitless: true });
		models.push(name.success ? { id: id.data, name: name.data } : { id: id.data });
	}
	return { models };
}

/** The probe reads the same list; a named model must be listed. */
export function planProbe(value: unknown, model?: string): ProbeResult {
	const { models } = parsePlanModels(value);
	if (model === undefined)
		return models.length > 0
			? { status: "ok" }
			: { status: "degraded", detail: "no listed models" };
	if (models.some(({ id }) => id === model)) return { status: "ok" };
	throw new PluginError("INVALID_INPUT");
}
