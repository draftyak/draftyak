import { connect } from "node:net";
import type { Listening } from "@draftyak/fakes/server";

// Copied from packages/fakes/test/helpers.ts, which this package doesn't import.

export async function json<T>(response: Response | Promise<Response>): Promise<T> {
	return (await (await response).json()) as T;
}

// Closes every listener a test opened, even when the test fails.
export function listeners(): { keep(listening: Listening): Listening; closeAll(): Promise<void> } {
	const open: Listening[] = [];
	return {
		keep(listening) {
			open.push(listening);
			return listening;
		},
		closeAll: async () => {
			await Promise.all(open.splice(0).map((listening) => listening.close()));
		},
	};
}

// Sends a GET with exactly this request target, which fetch and node:http would normalize or refuse.
export function rawGet(listening: Listening, target: string, host: string): Promise<number> {
	return new Promise((resolve, reject) => {
		const socket = connect({ host: "127.0.0.1", port: listening.port }, () => {
			socket.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
		});
		let answer = "";
		socket.setEncoding("latin1");
		socket.on("data", (chunk: string) => {
			answer += chunk;
		});
		socket.once("end", () => resolve(Number(answer.split(" ", 2)[1])));
		socket.once("error", reject);
	});
}
