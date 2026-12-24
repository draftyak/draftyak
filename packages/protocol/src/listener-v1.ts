import * as z from "zod";
import { Base64Url } from "./scalars.ts";

export const LISTENER_VERSION = 1;
export const LISTENER_MIN_LEASE_MS = 1_000;
export const LISTENER_MAX_LEASE_MS = 600_000;
// Bounds the lists on the wire; how many sockets a listener may hold is the parent's own limit.
export const LISTENER_MAX_ADOPTED_SOCKETS = 64;

// Exactly 32 bytes, including the canonical zero unused bits of the last character.
export const ListenerId: z.ZodString = Base64Url.length(43).meta({
	description: "32 fresh random bytes as canonical unpadded base64url.",
});
export type ListenerId = z.infer<typeof ListenerId>;

export interface ListenerRef {
	readonly version: 1;
	readonly id: ListenerId;
}
export const ListenerRef: z.ZodType<ListenerRef> = z
	.strictObject({ version: z.literal(LISTENER_VERSION), id: ListenerId })
	.meta({
		id: "draftyak.listener-v1.ListenerRef",
		description: "Names one listener. Only the parent issues it, and never twice.",
	});

export const listenerRefEquals = (left: ListenerRef, right: ListenerRef): boolean =>
	left.version === right.version && left.id === right.id;

// The same opaque ID that host/ws.open returns.
export const ListenerSocketId: z.ZodString = z
	.string()
	.min(1)
	.max(128)
	.regex(/^[!-~]+$/);
export type ListenerSocketId = z.infer<typeof ListenerSocketId>;

export interface ListenerSocketReceipt {
	readonly listener: ListenerRef;
	readonly socketId: ListenerSocketId;
}
export const ListenerSocketReceipt: z.ZodType<ListenerSocketReceipt> = z.strictObject({
	listener: ListenerRef,
	socketId: ListenerSocketId,
});

const leaseMs = z.int().min(LISTENER_MIN_LEASE_MS).max(LISTENER_MAX_LEASE_MS);
const distinct = (ids: readonly string[]): boolean => new Set(ids).size === ids.length;
const adoptSockets = z
	.array(ListenerSocketReceipt)
	.min(1)
	.max(LISTENER_MAX_ADOPTED_SOCKETS)
	.refine((receipts) => distinct(receipts.map(({ socketId }) => socketId)), {
		message: "a socket is listed twice",
	})
	.meta({ uniqueItems: true });

export interface ListenerListenRequest {
	readonly leaseMs: number;
	readonly listener: ListenerRef;
	readonly predecessor?: ListenerRef;
	readonly adoptSockets?: readonly ListenerSocketReceipt[];
}
export const ListenerListenRequest: z.ZodType<ListenerListenRequest> = z
	.strictObject({
		leaseMs,
		listener: ListenerRef,
		predecessor: ListenerRef.optional(),
		adoptSockets: adoptSockets.optional(),
	})
	.refine(
		({ listener, predecessor }) => !predecessor || !listenerRefEquals(listener, predecessor),
		{ message: "a listener can't succeed itself" },
	)
	.refine(
		({ predecessor, adoptSockets: receipts = [] }) =>
			receipts.every(({ listener }) => predecessor && listenerRefEquals(listener, predecessor)),
		{ message: "sockets are adopted only from the named predecessor" },
	);

export interface ListenerListenResult {
	readonly leaseMs: number;
	readonly listener: ListenerRef;
	readonly adoptSockets?: readonly ListenerSocketReceipt[];
}
export const ListenerListenResult: z.ZodType<ListenerListenResult> = z.strictObject({
	leaseMs,
	listener: ListenerRef,
	adoptSockets: adoptSockets.optional(),
});

export type ListenerDisposition =
	| {
			readonly controlId: ListenerId;
			readonly status: "active";
			readonly adoptedSocketIds?: readonly ListenerSocketId[];
	  }
	| { readonly controlId: ListenerId; readonly status: "refused" | "retired" };
export const ListenerDisposition: z.ZodType<ListenerDisposition> = z.union([
	z.strictObject({
		controlId: ListenerId,
		status: z.literal("active"),
		adoptedSocketIds: z
			.array(ListenerSocketId)
			.min(1)
			.max(LISTENER_MAX_ADOPTED_SOCKETS)
			.refine(distinct, { message: "a socket is listed twice" })
			.meta({ uniqueItems: true })
			.optional(),
	}),
	z.strictObject({ controlId: ListenerId, status: z.enum(["refused", "retired"]) }),
]);

export interface ListenerAck {
	readonly controlId: ListenerId;
	readonly status: ListenerDisposition["status"];
}
export const ListenerAck: z.ZodType<ListenerAck> = z.strictObject({
	controlId: ListenerId,
	status: z.enum(["active", "refused", "retired"]),
});

const sameItems = <T>(
	left: readonly T[] = [],
	right: readonly T[] = [],
	same: (left: T, right: T) => boolean,
): boolean =>
	left.length === right.length && left.every((item, index) => same(item, right[index] as T));

// The answer names the exact candidate and adoption list, in order, and grants no more than asked.
export const listenerResultMatches = (
	request: ListenerListenRequest,
	result: ListenerListenResult,
): boolean =>
	listenerRefEquals(request.listener, result.listener) &&
	result.leaseMs <= request.leaseMs &&
	sameItems(
		request.adoptSockets,
		result.adoptSockets,
		(asked, echoed) =>
			asked.socketId === echoed.socketId && listenerRefEquals(asked.listener, echoed.listener),
	);

// An active listener took over every socket its request listed, in order, and no other.
export const listenerDispositionMatches = (
	request: ListenerListenRequest,
	disposition: ListenerDisposition,
): boolean =>
	disposition.status !== "active" ||
	sameItems(
		request.adoptSockets?.map(({ socketId }) => socketId),
		disposition.adoptedSocketIds,
		(asked, adopted) => asked === adopted,
	);

export const listenerAckMatches = (
	listener: ListenerRef,
	disposition: ListenerDisposition,
	ackListener: ListenerRef,
	ack: ListenerAck,
): boolean =>
	listenerRefEquals(listener, ackListener) &&
	disposition.controlId === ack.controlId &&
	disposition.status === ack.status;

// What is left of a lease, on one monotonic clock. The grant counts from the moment the parent
// sent the call, so setup spends it; a parent commits only while something is left.
export const listenerRemainingMs = (sentAt: number, grantedMs: number, now: number): number =>
	Math.max(0, sentAt + grantedMs - now);
