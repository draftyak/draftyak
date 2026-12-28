import { DRAFT_REQUEST_BYTES, PageCursor } from "@draftyak/protocol/inbox-api";
import { Ulid } from "@draftyak/protocol/scalars";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import type { DesktopBridge, DesktopCall, DesktopReply, DesktopReview } from "./desktop-bridge.ts";
import { DesktopReviewRequest, EventCursor } from "./desktop-records.ts";

/** A native call without an answer from the hub. The fixed code is all that is known about it. */
export class NativeCallError extends Error {
	readonly code: string;

	constructor(code: string) {
		super("Native app call failed");
		this.name = "NativeCallError";
		this.code = code;
	}
}

const BODY_BYTES = 4096;
/** The operations whose body may be longer. */
const LONG_BODY_BYTES: ReadonlyMap<string, number> = new Map([
	["saveDraftRevision", DRAFT_REQUEST_BYTES],
]);
/** The number of a draft's revision, as a query names it. */
const REVISION = /^(?:0|[1-9]\d{0,14})$/;
/** The hub's own refusals. The native app hands them over by their code alone. */
const REFUSALS: ReadonlyMap<string, number> = new Map([
	["INVALID_REQUEST", 400],
	["FORBIDDEN", 403],
	["NOT_FOUND", 404],
	["UNAVAILABLE", 503],
]);
/** The native app knows every operation that a hub has for this page, so no hub has any other. */
const UNKNOWN_OPERATION = "HUB_OPERATION_FORBIDDEN";

function codeOf(reason: unknown): string {
	return typeof reason === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(reason)
		? reason
		: "NATIVE_CALL_FAILED";
}

/** Where a further page starts. The native app knows which of the three forms an operation takes. */
function isPosition(before: string): boolean {
	return (
		PageCursor.safeParse(before).success || Ulid.safeParse(before).success || REVISION.test(before)
	);
}

/**
 * The isolation frame drops a call that breaks these rules without an answer, so such a call is
 * refused here first.
 */
function requestArguments({ operation, id, before, body }: DesktopCall): Record<string, unknown> {
	if (
		/^[A-Za-z-]{1,64}$/.test(operation) &&
		(id === null || Ulid.safeParse(id).success) &&
		(before === null || isPosition(before)) &&
		(body === null || body.byteLength <= (LONG_BODY_BYTES.get(operation) ?? BODY_BYTES))
	) {
		try {
			const text = body && new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
			return { operation, id, before, body: text };
		} catch {
			// Bytes that are no text are no JSON either.
		}
	}
	throw new NativeCallError("HUB_REQUEST_INVALID");
}

/** Tauri answers with a buffer, or with a list of bytes where its own protocol is blocked. */
function answerBytes(answer: unknown): Uint8Array {
	if (answer instanceof ArrayBuffer) return new Uint8Array(answer);
	if (Array.isArray(answer)) return Uint8Array.from(answer as readonly number[]);
	throw new NativeCallError("HUB_ANSWER_INVALID");
}

function reviewCommand(review: DesktopReview): [command: string, args: Record<string, unknown>] {
	const request = DesktopReviewRequest.safeParse(review);
	if (!request.success) throw new NativeCallError("HUB_REQUEST_INVALID");
	const { kind, ids } = request.data;
	return kind === "send" ? ["review_open", { kind, id: ids[0] }] : ["admin_open", request.data];
}

function createNativeBridge(): DesktopBridge {
	const live = new Set<Promise<unknown>>();
	/** How to stop each open stream, and when it is over. */
	const streams = new Map<() => void, Promise<void>>();
	let stopping: Promise<unknown> | undefined;
	let closing: Promise<void> | undefined;

	/** Makes one native call. It is over only when the native side has answered. */
	async function call(command: string, args?: Record<string, unknown>): Promise<unknown> {
		const running = invoke<unknown>(command, args);
		live.add(running);
		try {
			return await running;
		} catch (reason) {
			throw new NativeCallError(codeOf(reason));
		} finally {
			live.delete(running);
		}
	}

	function admit(signal: AbortSignal): void {
		if (closing !== undefined || signal.aborted) throw new NativeCallError("NATIVE_CALL_ENDED");
	}

	/**
	 * Ends whichever stream the native app has open. The app may see a stop before the stream that it
	 * was meant for, so a further one is asked for `again` once the one under way is answered.
	 */
	function stopEvents(again: () => void): void {
		if (stopping !== undefined) {
			void stopping.then(again);
			return;
		}
		stopping = call("hub_events_stop")
			.catch(() => {})
			.finally(() => {
				stopping = undefined;
			});
	}

	return Object.freeze({
		async request(request: DesktopCall, signal: AbortSignal): Promise<DesktopReply> {
			admit(signal);
			try {
				const answer = await call("hub_request", requestArguments(request));
				return { status: 200, body: answerBytes(answer) };
			} catch (error) {
				const refusal = error instanceof NativeCallError ? error.code : "";
				const code = refusal === UNKNOWN_OPERATION ? "NOT_FOUND" : refusal;
				const status = REFUSALS.get(code);
				if (status === undefined) throw error;
				return { status, body: new TextEncoder().encode(JSON.stringify({ code })) };
			}
		},

		async subscribe(
			after: string | null,
			signal: AbortSignal,
			receive: (frame: string) => void,
		): Promise<void> {
			admit(signal);
			if (!EventCursor.safeParse(after).success) throw new NativeCallError("HUB_REQUEST_INVALID");
			// The native app has one stream, so the one before ends first.
			while (streams.size > 0) {
				for (const stop of streams.keys()) stop();
				await Promise.all(streams.values());
			}
			admit(signal);
			const over = Promise.withResolvers<void>();
			let received = 0;
			let wanted = true;
			let running = true;
			let failed = false;
			let arrived = (): void => {};
			const stop = (): void => {
				wanted = false;
				if (running) stopEvents(stop);
				arrived();
			};
			const channel = new Channel<unknown>((frame) => {
				received += 1;
				try {
					if (wanted && typeof frame === "string") receive(frame);
				} catch {
					failed = true;
					wanted = false;
				}
				if (!wanted) stop();
				arrived();
			});
			signal.addEventListener("abort", stop, { once: true });
			streams.set(stop, over.promise);
			try {
				const sent = await call("hub_events", { after, channel });
				running = false;
				// Frames and answers take different ways, so the last frames can come after the answer.
				while (wanted && typeof sent === "number" && received < sent)
					await new Promise<void>((resolve) => {
						arrived = resolve;
					});
			} finally {
				running = false;
				wanted = false;
				signal.removeEventListener("abort", stop);
				await stopping;
				streams.delete(stop);
				over.resolve();
			}
			if (failed) throw new NativeCallError("NATIVE_CALL_ENDED");
		},

		async openReview(review: DesktopReview, signal: AbortSignal): Promise<string> {
			admit(signal);
			try {
				const result = await call(...reviewCommand(review));
				return result === "opened" ? result : "UNAVAILABLE";
			} catch (error) {
				return error instanceof NativeCallError ? error.code : "UNAVAILABLE";
			}
		},

		close(): Promise<void> {
			closing ??= (async () => {
				for (const stop of streams.keys()) stop();
				while (live.size > 0) await Promise.allSettled(live);
			})();
			return closing;
		},
	});
}

/** The page's way to the hub through the native app, or null in a browser. */
export function nativeBridge(): DesktopBridge | null {
	return isTauri() ? createNativeBridge() : null;
}
