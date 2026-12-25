import type { HostNotification } from "@draftyak/protocol/host-channel";
import {
	type ListenerDisposition,
	ListenerListenRequest,
	ListenerListenResult,
	type ListenerRef,
	listenerDispositionMatches,
	listenerRefEquals,
	listenerRemainingMs,
	listenerResultMatches,
} from "@draftyak/protocol/listener-v1";
import type { HostSocket } from "./context.ts";
import { dataCopy } from "./definitions.ts";
import { PluginError } from "./errors.ts";
import { type HostFetchInit, type HostResponse, hostFetch } from "./fetch.ts";
import { type HostChannel, HostError, type ListenerPort } from "./host.ts";
import { hostSocket, MAX_BYTES, MAX_MESSAGES, openHostSocket } from "./socket.ts";

/** A listener can't send: a ticket belongs to the channel_send call it came with. */
export type ListenerFetchInit = Omit<HostFetchInit, "sendTicket">;
/** What a channel_listen call may use beyond its own end, once the parent has admitted it. */
export interface ListenerScope {
	/** Aborts when the listener ends: at its deadline, on revocation or when a renewal replaces it. */
	readonly signal: AbortSignal;
	/** Resolves once the parent has admitted the listener; rejects if it never will. */
	readonly committed: Promise<void>;
	/** The sockets a renewal takes over from the listener it replaces, usable once committed. */
	readonly adopted: readonly HostSocket[];
	/** Usable once committed. */
	fetch(input: RequestInfo | URL, init?: ListenerFetchInit): Promise<HostResponse>;
	/** Opens sockets during the call and once committed. Their messages wait for the commit. */
	readonly ws: { open(url: string): Promise<HostSocket> };
	/** Usable once committed. */
	changed(cursor?: string): Promise<void>;
}
/** The serving side of one channel_listen call. */
export interface ListenerCandidate {
	readonly scope: ListenerScope;
	/** Checks the call's complete result; from then on the candidate outlives the call. */
	answer(result: unknown): void;
	/** Gives the candidate up. Nothing can turn it into a listener afterwards. */
	cancel(): void;
}

type Phase = "setup" | "answered" | "active" | "ended";
type Delivery = Exclude<HostNotification, { method: "host/listener.disposition" }>;
interface Listener extends ListenerCandidate {
	readonly request: ListenerListenRequest;
	adopt(): Promise<void>;
	expects(disposition: ListenerDisposition): boolean;
	receive(notification: Delivery): void;
	activate(): void;
	replace(): void;
}

function createListener(
	host: HostChannel,
	request: ListenerListenRequest,
	call: AbortSignal,
	onEnd: (listener: Listener) => void,
): Listener {
	const startedAt = performance.now();
	let deadline = startedAt + request.leaseMs;
	let phase: Phase = "setup";
	const ended = new AbortController();
	// Outlasts a replacement, so what is under way then can still settle.
	const work = new AbortController();
	const underWay = new Set<Promise<unknown>>();
	const decision = Promise.withResolvers<void>();
	void decision.promise.catch(() => {});
	const adopted: HostSocket[] = [];
	const receivers = new Set<(notification: Delivery) => void>();
	const held: Delivery[] = [];
	let heldBytes = 0;

	const end = (): void => {
		if (phase === "ended") return;
		phase = "ended";
		clearTimeout(timer);
		call.removeEventListener("abort", stop);
		receivers.clear();
		held.length = 0;
		onEnd(listener);
		const error = new HostError("DENIED");
		decision.reject(error);
		ended.abort(error);
	};
	const stop = (): void => {
		end();
		work.abort(new HostError("DENIED"));
	};
	let timer = setTimeout(stop, request.leaseMs);
	call.addEventListener("abort", stop, { once: true });
	const allow = (...phases: readonly Phase[]): void => {
		// The timer can run late.
		if (performance.now() >= deadline) stop();
		if (!phases.includes(phase)) throw new HostError("DENIED");
	};

	// The ordinary socket and stream code runs on this view: it presents the listener's reference
	// and sees nothing but the listener's own notifications.
	const view: HostChannel = {
		request: (method, params, options) =>
			host.request(method, params, { ...options, listener: request.listener }),
		subscribe(receive) {
			receivers.add(receive);
			return () => {
				receivers.delete(receive);
			};
		},
		close() {},
	};
	const deliver = (notification: Delivery): void => {
		for (const receive of [...receivers]) receive(notification);
	};
	const settle = async (request: Promise<unknown>): Promise<void> => {
		underWay.add(request);
		try {
			await request;
		} finally {
			underWay.delete(request);
		}
	};
	const guard = (socket: HostSocket, ...closing: readonly Phase[]): HostSocket =>
		Object.freeze({
			id: socket.id,
			async sendAck(envelopeId: string): Promise<void> {
				allow("active");
				await settle(socket.sendAck(envelopeId));
			},
			subscribe(receive: (data: string) => void): () => void {
				allow("setup", "answered", "active");
				return socket.subscribe(receive);
			},
			async close(): Promise<void> {
				allow(...closing);
				await settle(socket.close());
			},
		});
	const send = hostFetch(view, ended.signal);
	const scope: ListenerScope = Object.freeze({
		signal: ended.signal,
		committed: decision.promise,
		adopted,
		async fetch(input: RequestInfo | URL, init?: ListenerFetchInit): Promise<HostResponse> {
			allow("active");
			return await send(input, init);
		},
		ws: Object.freeze({
			async open(url: string): Promise<HostSocket> {
				allow("setup", "active");
				const socket = await openHostSocket(view, url, work.signal);
				allow("setup", "answered", "active");
				return guard(socket, "setup", "active");
			},
		}),
		async changed(cursor?: string): Promise<void> {
			allow("active");
			const params = cursor === undefined ? {} : { cursor };
			await settle(view.request("host/changed", params, { signal: work.signal }));
		},
	});

	const listener: Listener = {
		request,
		scope,
		async adopt() {
			for (const { socketId } of request.adoptSockets ?? []) {
				const socket = await hostSocket(view, async () => ({ socketId }), work.signal);
				adopted.push(guard(socket, "active"));
			}
			Object.freeze(adopted);
		},
		answer(value) {
			const result = ListenerListenResult.safeParse(value);
			if (phase !== "setup" || !result.success || !listenerResultMatches(request, result.data))
				throw new PluginError("TRANSIENT");
			const { leaseMs } = result.data;
			const remaining = listenerRemainingMs(startedAt, leaseMs, performance.now());
			if (remaining === 0) throw new PluginError("TRANSIENT");
			phase = "answered";
			call.removeEventListener("abort", stop);
			clearTimeout(timer);
			deadline = startedAt + leaseMs;
			timer = setTimeout(stop, remaining);
		},
		cancel: stop,
		expects: (disposition) =>
			phase === "answered" && listenerDispositionMatches(request, disposition),
		receive(notification) {
			const own: Delivery = { ...notification, listener: undefined };
			if (phase === "active") {
				deliver(own);
				return;
			}
			if (phase === "ended") return;
			heldBytes += Buffer.byteLength(JSON.stringify(own));
			// What was dropped can't be delivered later, so the candidate can't listen reliably.
			if (held.length >= MAX_MESSAGES || heldBytes > MAX_BYTES) stop();
			else held.push(own);
		},
		activate() {
			if (phase !== "answered") return;
			phase = "active";
			decision.resolve();
			for (const notification of held.splice(0)) deliver(notification);
		},
		replace() {
			end();
			// Every socket this listener opened or adopted stays in memory until then.
			void Promise.allSettled(underWay).then(() => work.abort(new HostError("DENIED")));
		},
	};
	return listener;
}

interface Coordinator {
	begin(value: unknown, call: AbortSignal): Promise<ListenerCandidate>;
}
const coordinators = new WeakMap<HostChannel, Coordinator>();

function coordinate(host: HostChannel, port: ListenerPort): Coordinator {
	const existing = coordinators.get(host);
	if (existing) return existing;
	let current: Listener | undefined;
	let pending: Listener | undefined;
	const find = (ref: ListenerRef): Listener | undefined =>
		[pending, current].find(
			(listener) => listener && listenerRefEquals(listener.request.listener, ref),
		);
	const decide = (ref: ListenerRef, disposition: ListenerDisposition): void => {
		const { controlId, status } = disposition;
		const listener = find(ref);
		const commits = status === "active";
		// The parent has already ended the predecessor, so a child that can't follow has nothing left.
		if (commits && !listener?.expects(disposition)) {
			host.close();
			return;
		}
		if (!commits) listener?.cancel();
		// The end of a listener that is gone here already is acknowledged too, and changes nothing.
		void port.acknowledge(ref, { controlId, status }).catch(() => {});
		if (!commits || !listener) return;
		const predecessor = current;
		current = listener;
		pending = undefined;
		predecessor?.replace();
		listener.activate();
	};
	// Stays for the life of the channel: a decision can arrive after its candidate was given up.
	host.subscribe(
		(notification) => {
			if (notification.method === "host/listener.disposition")
				decide(notification.listener, notification.params);
			else if (notification.listener) find(notification.listener)?.receive(notification);
		},
		() => {
			pending?.cancel();
			current?.cancel();
		},
	);
	const coordinator: Coordinator = {
		async begin(value, call) {
			let request: ListenerListenRequest;
			try {
				request = ListenerListenRequest.parse(dataCopy(value));
			} catch {
				throw new PluginError("INVALID_INPUT");
			}
			const { predecessor } = request;
			const renews = predecessor
				? current && listenerRefEquals(current.request.listener, predecessor)
				: !current;
			// Both sides know one current and one pending listener; until they agree, nothing changes.
			// The sockets are the parent's to list: one it opened may have been given up on here.
			if (call.aborted || pending || !renews) throw new PluginError("TRANSIENT");
			const listener = createListener(host, request, call, (ending) => {
				if (pending === ending) pending = undefined;
				if (current === ending) current = undefined;
			});
			pending = listener;
			await listener.adopt();
			return listener;
		},
	};
	coordinators.set(host, coordinator);
	return coordinator;
}

/** Acknowledges the parent's decisions from the start, also about calls that never got this far. */
export function followListeners(host: HostChannel): void {
	try {
		if (host.listeners) coordinate(host, host.listeners);
	} catch {
		// Nothing is decided on a closed channel.
	}
}
export async function beginListener(
	host: HostChannel,
	request: unknown,
	call: AbortSignal,
): Promise<ListenerCandidate> {
	if (!host.listeners) throw new PluginError("UNSUPPORTED");
	return await coordinate(host, host.listeners).begin(request, call);
}
