import type { IncomingMessage } from "node:http";
import { type RequestOptions, request } from "node:https";
import { text } from "node:stream/consumers";
import {
	createPinnedHttpsConnection,
	type EgressPolicy,
	type PinnedHttpsConnection,
	resolveEgress,
} from "../../../src/plugins/broker/network/index.ts";

/** Sends one GET after the guard has accepted the connection. */
export function ask(
	connection: PinnedHttpsConnection,
	more: RequestOptions = {},
): Promise<IncomingMessage> {
	return new Promise((resolve, reject) => {
		const outgoing = request({ ...connection.options, ...more });
		outgoing.on("error", reject);
		connection.guard(
			outgoing,
			() => false,
			() => outgoing.end(),
			() => {
				outgoing.destroy();
				reject(new Error("DYTEST-refused"));
			},
		);
		outgoing.once("response", resolve);
	});
}

/** One request the way the product makes it: resolve, pin, guard, then write. */
export async function get(host: string, network: EgressPolicy, port = 443): Promise<string> {
	const pin = await resolveEgress(host, port, network, new AbortController().signal);
	const connection = createPinnedHttpsConnection(host, port, pin, network);
	try {
		return await text(await ask(connection));
	} finally {
		connection.destroy();
	}
}
