import type { Server } from "node:tls";
import { AuthzError } from "../../authz/errors.ts";

const PART = Buffer.alloc(16);
// [verdict, HMAC key, AES key, key name, IV]: verdict 0 writes no ticket and accepts none.
const NO_TICKET = Object.freeze([0, PART, PART, PART, PART] as const);

function field(object: unknown, key: string): unknown {
	return typeof object === "object" && object !== null ? Reflect.get(object, key) : undefined;
}

/**
 * Makes a TLS 1.3 server send no session tickets and take none back. OpenSSL asks this callback
 * before it writes or reads a ticket. SSL_OP_NO_TICKET isn't enough: with it TLS 1.3 still sends
 * two stateful tickets and never asks. Node has no public option, so a runtime without the
 * callback is refused.
 */
export function refuseSessionTickets(server: Server): void {
	const context = field(field(server, "_sharedCreds"), "context");
	const enable = field(context, "enableTicketKeyCallback");
	if (typeof context !== "object" || context === null || typeof enable !== "function")
		throw new AuthzError("UNAVAILABLE");
	Reflect.set(context, "onticketkeycallback", () => NO_TICKET);
	Reflect.apply(enable, context, []);
}
