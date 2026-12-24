import { addAbortListener, once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const RECEIVE_TIMEOUT_MS = 5_000;
const HEADERS = Object.freeze({
	"cache-control": "no-store",
	connection: "close",
	"content-security-policy": "default-src 'none'; frame-ancestors 'none'",
	"content-type": "text/plain; charset=utf-8",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
});
const RECEIVED = "DraftYak has Google's answer. Go back to DraftYak to finish.\n";
const REFUSED = "This sign-in can't be finished. Go back to DraftYak and start again.\n";

/**
 * Opens one flow's callback on this computer's loopback address and returns its redirect URI.
 * The first request to it closes the listener; `receive` gets its query and says whether it was
 * the flow's answer. The listener closes with `signal` too.
 */
export async function listenForCallback(
	flowId: string,
	receive: (query: string) => boolean,
	signal: AbortSignal,
): Promise<string> {
	signal.throwIfAborted();
	const path = `/oauth-cb/${flowId}`;
	let host: string | undefined;
	let answering = false;
	const server = createServer(
		{
			headersTimeout: RECEIVE_TIMEOUT_MS,
			requestTimeout: RECEIVE_TIMEOUT_MS,
			connectionsCheckingInterval: 1_000,
		},
		(request, response) => {
			const answer = (status: number, text: string): void => {
				response.writeHead(status, HEADERS).end(text);
			};
			const [target, ...query] = (request.url ?? "").split("?");
			if (request.headersDistinct.host?.join() !== host || target !== path)
				return answer(404, REFUSED);
			if (request.method !== "GET") return answer(405, REFUSED);
			answering = true;
			server.close();
			response.once("close", () => server.closeAllConnections());
			const received = receive(query.join("?"));
			answer(received ? 200 : 400, received ? RECEIVED : REFUSED);
		},
	);
	const stop = (): void => {
		server.close();
		// The browser still gets the answer that ended the flow.
		if (!answering) server.closeAllConnections();
	};
	server.maxConnections = 16;
	addAbortListener(signal, stop);
	// An abort can come before the socket exists; it must not start listening afterwards.
	server.on("listening", () => {
		if (signal.aborted) stop();
	});
	server.listen({ host: "127.0.0.1", port: 0, exclusive: true });
	await once(server, "listening", { signal });
	server.on("error", stop);
	host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
	return `http://${host}${path}`;
}
