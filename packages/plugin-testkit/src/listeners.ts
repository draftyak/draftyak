import { randomBytes } from "node:crypto";
import type { HostMethod, HostNotification } from "@draftyak/protocol/host-channel";
import {
	LISTENER_VERSION,
	type ListenerDisposition,
	ListenerListenRequest,
	ListenerListenResult,
	ListenerRef,
	listenerAckMatches,
	listenerRefEquals,
	listenerRemainingMs,
	listenerResultMatches,
} from "@draftyak/protocol/listener-v1";
import { HostError, type ListenerPort } from "@draftyak/sdk/host";
import type { Lookup } from "./host.ts";
import type { MockSocketManager } from "./mock-socket-upstream.ts";
import { MockHubError } from "./types.ts";

const ACKNOWLEDGE_MS = 5_000;
// New sockets and requests one listener may start by itself, for each of the two methods.
const RECONNECT_LIMIT = 3;

type Reply = Record<string, unknown>;
/** Puts the parent's own reference and receipts into a call's arguments, as it is sent. */
export type PrepareArguments = (args: unknown) => unknown;
export interface ListenerParent {
	/** Gives a listener a scope of its own, which counts towards the host's limit. */
	admit(origin: Lookup, ref: ListenerRef, deadline: () => number): Lookup;
	retire(scope: Lookup, reason: HostError): void;
	own<T>(scope: Lookup, work: Promise<T>): Promise<T>;
	/** 32 fresh bytes that aren't taken, or a refusal. */
	draw(taken: (id: string) => boolean): string;
	sockets(): MockSocketManager | undefined;
	notify(notification: HostNotification): void;
	close(): void;
}
export interface Listeners extends ListenerPort {
	/** Sends one channel_listen call and settles what becomes of its candidate. */
	listen(origin: Lookup, send: (prepare: PrepareArguments) => Promise<Reply>): Promise<Reply>;
	/** The scope of the listener a request presents, while there is one. */
	find(presented: unknown): Lookup | undefined;
	/** Why a listener may not do what a request asks for in its name, if it may not. */
	refusal(ref: ListenerRef, method: HostMethod): string | undefined;
	/** Ends everything without a word to the child, which is gone. */
	end(): void;
}
interface Listener {
	readonly ref: ListenerRef;
	readonly origin: Lookup;
	readonly scope: Lookup;
	readonly reconnects: Map<HostMethod, number>;
	deadline: number;
	timer?: NodeJS.Timeout;
	/** When the call was sent, and its request if that was valid. */
	sent?: { readonly at: number; readonly request: ListenerListenRequest | undefined };
	/** Lets the candidate outlive its call. */
	detach(): void;
}
interface Decision {
	readonly ref: ListenerRef;
	readonly disposition: ListenerDisposition;
	readonly acknowledged: PromiseWithResolvers<void>;
}
const denied = (): HostError => new HostError("DENIED");

/** The parent's record of its listeners, the only thing that gives a reference any authority. */
export function createListeners(parent: ListenerParent): Listeners {
	const issued = new Set<string>();
	const decisions = new Map<string, Decision>();
	let current: Listener | undefined;
	let pending: Listener | undefined;
	let gone = false;

	const live = (listener: Listener | undefined): Listener | undefined => {
		// Its timer can run late.
		if (listener?.scope.active && performance.now() >= listener.deadline)
			parent.retire(listener.scope, denied());
		return listener?.scope.active ? listener : undefined;
	};
	const named = (ref: ListenerRef): Listener | undefined =>
		[pending, current].find((listener) => {
			const found = live(listener);
			return found !== undefined && listenerRefEquals(found.ref, ref);
		});
	/** Tells the child, and waits until it knows. A child that never answers is stopped. */
	const decide = async (
		{ ref, sent }: Listener,
		status: ListenerDisposition["status"],
	): Promise<void> => {
		if (gone) return;
		const controlId = randomBytes(32).toString("base64url");
		const adopted = sent?.request?.adoptSockets?.map(({ socketId }) => socketId);
		const disposition: ListenerDisposition =
			status === "active"
				? { controlId, status, ...(adopted ? { adoptedSocketIds: adopted } : {}) }
				: { controlId, status };
		const acknowledged = Promise.withResolvers<void>();
		const timer = setTimeout(() => parent.close(), ACKNOWLEDGE_MS);
		// An in-memory child acknowledges before notify returns.
		decisions.set(controlId, { ref, disposition, acknowledged });
		parent.notify({
			jsonrpc: "2.0",
			listener: ref,
			method: "host/listener.disposition",
			params: disposition,
		});
		await acknowledged.promise;
		clearTimeout(timer);
		decisions.delete(controlId);
	};
	const begin = (origin: Lookup): Listener => {
		const id = parent.draw((drawn) => issued.has(drawn));
		const ref: ListenerRef = Object.freeze({ version: LISTENER_VERSION, id });
		const abandon = (): void => parent.retire(listener.scope, denied());
		const listener: Listener = {
			ref,
			origin,
			scope: parent.admit(origin, ref, () => listener.deadline),
			reconnects: new Map(),
			deadline: origin.deadline,
			detach: () => origin.controller.signal.removeEventListener("abort", abandon),
		};
		issued.add(id);
		origin.controller.signal.addEventListener("abort", abandon, { once: true });
		listener.scope.controller.signal.addEventListener(
			"abort",
			() => {
				clearTimeout(listener.timer);
				listener.detach();
				void parent.own(listener.scope, parent.sockets()?.release(ref) ?? Promise.resolve());
				if (current !== listener) return;
				current = undefined;
				void parent.own(listener.scope, decide(listener, "retired"));
			},
			{ once: true },
		);
		return listener;
	};
	const issue = (candidate: Listener, args: unknown): unknown => {
		if (gone || !live(candidate)) throw denied();
		// Nothing to put a reference into, so the call goes out as it is and the plugin refuses it.
		if (args === null || typeof args !== "object" || Array.isArray(args)) return args;
		const predecessor = live(current)?.ref;
		const receipts = predecessor
			? (parent.sockets()?.held(predecessor) ?? []).map((socketId) => ({
					listener: predecessor,
					socketId,
				}))
			: [];
		const {
			listener: _listener,
			predecessor: _predecessor,
			adoptSockets: _adoptSockets,
			...own
		} = args as Record<string, unknown>;
		const request = {
			...own,
			listener: candidate.ref,
			...(predecessor ? { predecessor } : {}),
			...(receipts.length ? { adoptSockets: receipts } : {}),
		};
		candidate.sent = {
			at: performance.now(),
			request: ListenerListenRequest.safeParse(request).data,
		};
		return request;
	};
	/** Makes the candidate the current listener, or changes nothing. */
	const commit = (candidate: Listener, reply: Reply): boolean => {
		const { ref, scope, sent } = candidate;
		const result = ListenerListenResult.safeParse(reply.structuredContent);
		if (
			!sent?.request ||
			!result.success ||
			(reply.isError !== undefined && reply.isError !== false) ||
			(reply.resultType !== undefined && reply.resultType !== "complete") ||
			!listenerResultMatches(sent.request, result.data) ||
			!live(candidate)
		)
			return false;
		const { leaseMs } = result.data;
		const remaining = listenerRemainingMs(sent.at, leaseMs, performance.now());
		const replaced = live(current);
		const { predecessor, adoptSockets } = sent.request;
		if (
			remaining === 0 ||
			(predecessor
				? !replaced || !listenerRefEquals(replaced.ref, predecessor)
				: replaced !== undefined) ||
			(predecessor &&
				adoptSockets &&
				!parent.sockets()?.transfer(
					adoptSockets.map(({ socketId }) => socketId),
					predecessor,
					ref,
				))
		)
			return false;
		candidate.detach();
		candidate.deadline = sent.at + leaseMs;
		candidate.timer = setTimeout(() => parent.retire(scope, denied()), remaining);
		current = candidate;
		// The child learns this from the candidate's own decision.
		if (replaced) parent.retire(replaced.scope, denied());
		return true;
	};
	return {
		async listen(origin, send) {
			if (!origin.active) throw denied();
			if (pending) throw new MockHubError("LISTENER_PENDING");
			const candidate = begin(origin);
			pending = candidate;
			let committed = false;
			let reply: Reply;
			try {
				reply = await send((args) => issue(candidate, args));
				committed = commit(candidate, reply);
				if (!committed && reply.isError !== true) throw new MockHubError("LISTENER_REFUSED");
			} finally {
				if (!committed) parent.retire(candidate.scope, denied());
				if (candidate.sent) await decide(candidate, committed ? "active" : "refused");
				pending = undefined;
			}
			// The child is gone, and its listener with it.
			if (committed && gone) throw denied();
			return reply;
		},
		find(presented) {
			const ref = ListenerRef.safeParse(presented);
			return ref.success ? named(ref.data)?.scope : undefined;
		},
		refusal(ref, method) {
			const listener = named(ref);
			if (!listener) return issued.has(ref.id) ? "LISTENER_ENDED" : "LISTENER_UNKNOWN";
			if (listener !== current)
				return method === "host/ws.open" || method === "host/ws.close"
					? undefined
					: "LISTENER_NOT_ACTIVE";
			if (method !== "host/ws.open" && method !== "host/fetch") return undefined;
			const started = (listener.reconnects.get(method) ?? 0) + 1;
			listener.reconnects.set(method, started);
			return started > RECONNECT_LIMIT ? "LISTENER_RECONNECT_LIMIT" : undefined;
		},
		async acknowledge(ref, ack) {
			const decision = decisions.get(ack.controlId);
			if (decision && listenerAckMatches(decision.ref, decision.disposition, ref, ack))
				decision.acknowledged.resolve();
		},
		end() {
			gone = true;
			for (const { acknowledged } of decisions.values()) acknowledged.resolve();
			for (const listener of [pending, current])
				if (listener) parent.retire(listener.scope, denied());
		},
	};
}
