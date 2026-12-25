import { connect, createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { addressFacts } from "../../plugins/broker/network/address-facts.ts";

/** A program here answers at once, but Windows can take two seconds to say that there is none. */
const ANSWER_MS = 500;

/** Whether one of this computer's networks has the address now; loopback is always here. */
export function onThisComputer(address: string): boolean {
	if (addressFacts(address).locality === "loopback") return true;
	try {
		return Object.values(networkInterfaces()).some((entries) =>
			entries?.some((entry) => entry.address === address),
		);
	} catch {
		// Then opening the listener decides.
		return true;
	}
}

/**
 * Whether a program already takes connections at this address and port. Listening there doesn't
 * tell: Windows, for one, gives the hub a single address of a port that another program has at all
 * of them, and with it that program's connections.
 */
export function usedOnThisComputer(address: string, port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect(port, address);
		const end = (used: boolean): void => {
			clearTimeout(limit);
			socket.destroy();
			resolve(used);
		};
		// An answer that came while the hub was busy is seen before the limit counts.
		const limit = setTimeout(() => setImmediate(end, false), ANSWER_MS);
		socket.once("connect", () => end(true));
		socket.on("error", () => end(false));
	});
}

/**
 * Whether the hub could listen at exactly this address and port: false while something else does,
 * or when the system doesn't have the address. It is held only for the moment of asking, and
 * whoever connects then is cut off. The listener itself reports every other refusal.
 */
export async function freeOnThisComputer(address: string, port: number): Promise<boolean> {
	if (await usedOnThisComputer(address, port)) return false;
	return new Promise((resolve) => {
		const server = createServer((socket) => socket.destroy());
		server.once("error", ({ code }: NodeJS.ErrnoException) =>
			resolve(code !== "EADDRINUSE" && code !== "EADDRNOTAVAIL"),
		);
		server.listen(port, address, () => server.close(() => resolve(true)));
	});
}
