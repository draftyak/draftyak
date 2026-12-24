import type { HostMethod } from "@draftyak/protocol/host-channel";
import type {
	ListenerAck,
	ListenerDisposition,
	ListenerListenRequest,
	ListenerRef,
} from "@draftyak/protocol/listener-v1";
import type { HostSocket } from "../src/context.ts";
import { type HostHandler, type MemoryHost, memoryHost } from "../src/host.ts";
import { beginListener, type ListenerCandidate, type ListenerScope } from "../src/listener.ts";

export const LEASE = 60_000;
export const EVENTS = "wss://events.example.com/socket";
const token = (value: number): string => Buffer.alloc(32, value).toString("base64url");
export const ref = (value: number): ListenerRef => ({ version: 1, id: token(value) });

export interface Asked {
	readonly method: HostMethod;
	readonly params: unknown;
	readonly listener?: ListenerRef;
}
export interface Receipt {
	readonly listener: ListenerRef;
	readonly ack: ListenerAck;
}
export interface ListenerFixture {
	readonly host: MemoryHost;
	readonly requests: Asked[];
	readonly acks: Receipt[];
	/** Sends one decision and returns the acknowledgement it must get. */
	decide(
		listener: ListenerRef,
		status: ListenerDisposition["status"],
		adoptedSocketIds?: readonly string[],
	): Receipt;
	message(socketId: string, data: string, listener?: ListenerRef): void;
	begin(
		request: Partial<ListenerListenRequest>,
		call?: AbortController,
	): Promise<ListenerCandidate>;
	/** A committed listener with one socket. */
	listen(
		value: number,
		request?: Partial<ListenerListenRequest>,
	): Promise<{ readonly scope: ListenerScope; readonly socket: HostSocket }>;
}

/** A parent that answers every request, unless the handler has an answer of its own. */
export function listenerFixture(handler?: HostHandler): ListenerFixture {
	const requests: Asked[] = [];
	const acks: Receipt[] = [];
	let sockets = 0;
	let controls = 100;
	const host = memoryHost(
		async (method, params, signal, listener) => {
			requests.push({ method, params, ...(listener ? { listener } : {}) });
			const own = await handler?.(method, params, signal, listener);
			if (own !== undefined) return own;
			if (method === "host/ws.open") return { socketId: `socket-${++sockets}` };
			if (method === "host/fetch") return { status: 200, headers: [], body: { base64: "" } };
			return null;
		},
		{
			listeners: {
				async acknowledge(listener, ack) {
					acks.push({ listener, ack });
				},
			},
		},
	);
	const fixture: ListenerFixture = {
		host,
		requests,
		acks,
		decide(listener, status, adoptedSocketIds) {
			const controlId = token(++controls);
			host.notify({
				jsonrpc: "2.0",
				listener,
				method: "host/listener.disposition",
				params:
					status === "active"
						? { controlId, status, ...(adoptedSocketIds ? { adoptedSocketIds } : {}) }
						: { controlId, status },
			});
			return { listener, ack: { controlId, status } };
		},
		message(socketId, data, listener) {
			host.notify({
				jsonrpc: "2.0",
				...(listener ? { listener } : {}),
				method: "host/ws.message",
				params: { socketId, data },
			});
		},
		begin: (request, call = new AbortController()) =>
			beginListener(host, { leaseMs: LEASE, ...request }, call.signal),
		async listen(value, request = {}) {
			const listener = ref(value);
			const { adoptSockets } = request;
			const candidate = await fixture.begin({ listener, ...request });
			const socket = await candidate.scope.ws.open(EVENTS);
			candidate.answer({ leaseMs: LEASE, listener, ...(adoptSockets ? { adoptSockets } : {}) });
			fixture.decide(
				listener,
				"active",
				adoptSockets?.map(({ socketId }) => socketId),
			);
			await candidate.scope.committed;
			return { scope: candidate.scope, socket };
		},
	};
	return fixture;
}
