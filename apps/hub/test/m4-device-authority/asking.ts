import { once } from "node:events";
import { canonicalize } from "@draftyak/protocol/jcs";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { FakeDeviceIdentity } from "../support/fake-device/client.ts";

requireLoopbackNetworkGuard();
const [{ http, reply }, { openFakeDevice }] = await Promise.all([
	import("../m4-device-routes/standings.ts"),
	import("../support/fake-device/client.ts"),
]);

export const REVOKE = "/device/v1/devices/revoke";

export interface Answer {
	readonly status: string;
	readonly body: unknown;
}
/** The status and the JSON of one request on a connection of its own. */
export async function ask(
	port: number,
	device: FakeDeviceIdentity,
	method: "GET" | "POST",
	target: string,
	body?: unknown,
): Promise<Answer> {
	const sent = body === undefined ? "" : canonicalize(body);
	const received = await reply(port, device, http(port, method, target, [], sent));
	return { status: received.status, body: JSON.parse(received.body) };
}
export const refused = (status: string, code: string): Answer => ({ status, body: { code } });

export interface OpenRequest {
	/** Everything the hub sent on this connection. */
	readonly received: () => string;
	readonly closed: Promise<unknown>;
	/** Sends the rest of the request. */
	finish(): void;
}
/** A connection whose request has started, with its last byte still missing. */
export async function startRequest(
	port: number,
	hid: string,
	device: FakeDeviceIdentity,
	target: string,
	body: unknown,
): Promise<OpenRequest> {
	const { socket } = await openFakeDevice({ port, hid }, device);
	const bytes = Buffer.from(http(port, "POST", target, [], canonicalize(body)));
	let received = "";
	socket.on("error", () => {});
	socket.on("data", (chunk: Buffer) => {
		received += chunk.toString("latin1");
	});
	const closed = once(socket, "close");
	socket.write(bytes.subarray(0, -1));
	return {
		received: () => received,
		closed,
		finish: () => {
			if (socket.writable) socket.write(bytes.subarray(-1));
		},
	};
}
