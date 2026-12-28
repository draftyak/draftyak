import {
	HOST_MAX_ACTIVE_REQUESTS,
	type HostErrorCode,
	type HostMethod,
	type HostMethods,
	HostNotification,
	jsonCopy,
	parseHostListener,
	parseHostParams,
	parseHostResult,
} from "@draftyak/protocol/host-channel";
import type { ListenerAck, ListenerRef } from "@draftyak/protocol/listener-v1";
import {
	type DraftCall,
	isSavedFetch,
	isStreamedFetch,
	requestLimit,
	startDeadline,
} from "./deadline.ts";

export class HostError extends Error {
	readonly code: HostErrorCode;
	constructor(code: HostErrorCode) {
		super(`Host channel: ${code}`);
		this.code = code;
	}
}
export interface HostRequestOptions {
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	/** The draft a streamed fetch belongs to, which gives it the draft's limits. */
	readonly draft?: DraftCall;
	/** Set for a saved fetch of a message or attachment call, which may take as long as that call. */
	readonly saving?: boolean;
	/** The listener whose authority the request presents; only the parent can grant it. */
	readonly listener?: ListenerRef;
}
export interface ListenerPort {
	/** Tells the parent that one of its decisions about a listener has arrived. */
	acknowledge(listener: ListenerRef, ack: ListenerAck): Promise<void>;
}
export interface HostChannel {
	/** Present when the other side can admit listeners. */
	readonly listeners?: ListenerPort;
	request<M extends HostMethod>(
		method: M,
		params: HostMethods[M]["params"],
		options?: HostRequestOptions,
	): Promise<HostMethods[M]["result"]>;
	subscribe(listener: (notification: HostNotification) => void, onclose?: () => void): () => void;
	close(): void;
}
export type HostHandler = (
	method: HostMethod,
	params: unknown,
	signal: AbortSignal,
	listener?: ListenerRef,
) => unknown | Promise<unknown>;
export interface MemoryHostOptions {
	readonly listeners?: ListenerPort;
}
export interface MemoryHost extends HostChannel {
	notify(notification: HostNotification): void;
}

const nativeAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get;
const nativeReason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "reason")?.get;

function isAborted(signal: AbortSignal | undefined): boolean {
	if (signal === undefined) return false;
	try {
		return nativeAborted === undefined || Reflect.apply(nativeAborted, signal, []) !== false;
	} catch {
		return true;
	}
}

function abortReason(signal: AbortSignal): unknown {
	try {
		if (nativeReason !== undefined) return Reflect.apply(nativeReason, signal, []);
	} catch {
		// An unreadable native cancellation state cannot grant a successful result.
	}
	return new HostError("DENIED");
}

export function memoryHost(handler: HostHandler, options: MemoryHostOptions = {}): MemoryHost {
	let closed = false;
	const port = options.listeners;
	const listeners: ListenerPort | undefined = port && {
		async acknowledge(listener, ack) {
			if (closed) throw new HostError("DENIED");
			await port.acknowledge(jsonCopy(listener), jsonCopy(ack));
		},
	};
	const active = new Set<AbortController>();
	const subscriptions = new Set<{
		readonly listener: (notification: HostNotification) => void;
		readonly onclose: (() => void) | undefined;
	}>();
	return {
		...(listeners ? { listeners } : {}),
		async request(method, params, options = {}) {
			if (closed) throw new HostError("DENIED");
			let requestedSignal: AbortSignal | undefined;
			let signal: AbortSignal | undefined;
			try {
				requestedSignal = options.signal;
				if (requestedSignal !== undefined && !(requestedSignal instanceof AbortSignal))
					throw new HostError("BAD_REQUEST");
				signal = requestedSignal === undefined ? undefined : AbortSignal.any([requestedSignal]);
			} catch {
				throw new HostError("BAD_REQUEST");
			}
			if (isAborted(requestedSignal)) throw new HostError("DENIED");
			if (active.size >= HOST_MAX_ACTIVE_REQUESTS) throw new HostError("TOO_LARGE");
			let parsed: unknown;
			let listener: ListenerRef | undefined;
			try {
				parsed = parseHostParams(method, params);
				listener = parseHostListener(method, options.listener);
			} catch {
				throw new HostError("BAD_REQUEST");
			}
			let draft: DraftCall | undefined;
			let saving: boolean | undefined;
			let limitMs: number;
			let timeoutMs: number;
			try {
				draft = options.draft;
				saving = options.saving;
				limitMs = requestLimit(draft, saving);
				timeoutMs = options.timeoutMs ?? limitMs;
			} catch {
				throw new HostError("BAD_REQUEST");
			}
			if (
				!Number.isFinite(timeoutMs) ||
				timeoutMs <= 0 ||
				timeoutMs > limitMs ||
				(draft && !isStreamedFetch(method, parsed)) ||
				(saving && !isSavedFetch(method, parsed))
			) {
				throw new HostError("BAD_REQUEST");
			}
			if (closed || isAborted(requestedSignal)) throw new HostError("DENIED");
			if (active.size >= HOST_MAX_ACTIVE_REQUESTS) throw new HostError("TOO_LARGE");
			const controller = new AbortController();
			const expire = (): void => controller.abort(new HostError("TIMEOUT"));
			const deadline = draft?.request(expire, timeoutMs) ?? startDeadline(expire, timeoutMs);
			active.add(controller);
			const checkCancellation = (): void => {
				if (isAborted(controller.signal)) throw abortReason(controller.signal);
				if (closed || isAborted(requestedSignal)) throw new HostError("DENIED");
			};
			const abort = (): void => controller.abort(new HostError("DENIED"));
			signal?.addEventListener("abort", abort, { once: true });
			// A cancelled or timed-out request keeps its capacity until its handler's own work settles.
			let running = true;
			let returned = false;
			const work = Promise.resolve().then(() => {
				checkCancellation();
				return handler(method, parsed, controller.signal, listener);
			});
			const settled = (): void => {
				running = false;
				if (returned) active.delete(controller);
			};
			void work.then(settled, settled);
			try {
				const value = await Promise.race([
					work,
					new Promise<never>((_, reject) =>
						controller.signal.addEventListener(
							"abort",
							() => reject(abortReason(controller.signal)),
							{
								once: true,
							},
						),
					),
				]);
				checkCancellation();
				let parsedResult: HostMethods[typeof method]["result"];
				try {
					parsedResult = parseHostResult(method, value);
				} catch {
					throw new HostError("BAD_REQUEST");
				}
				checkCancellation();
				return parsedResult;
			} finally {
				deadline.clear();
				signal?.removeEventListener("abort", abort);
				returned = true;
				if (!running) active.delete(controller);
			}
		},
		subscribe(listener, onclose) {
			if (closed) throw new HostError("DENIED");
			const subscription = { listener, onclose };
			subscriptions.add(subscription);
			return () => {
				subscriptions.delete(subscription);
			};
		},
		notify(notification) {
			const value = HostNotification.parse(jsonCopy(notification));
			for (const subscription of [...subscriptions]) {
				if (closed) break;
				try {
					void Promise.resolve(subscription.listener(value)).catch(() => {});
				} catch {
					/* One callback cannot suppress another subscription's control frame. */
				}
			}
		},
		close() {
			if (closed) return;
			closed = true;
			const closing = [...subscriptions];
			subscriptions.clear();
			for (const controller of active) controller.abort(new HostError("DENIED"));
			for (const subscription of closing) {
				try {
					void Promise.resolve(subscription.onclose?.()).catch(() => {});
				} catch {
					/* Cleanup still reaches every subscription. */
				}
			}
		},
	};
}
