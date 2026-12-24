import { createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { addressFacts } from "../../plugins/broker/network/address-facts.ts";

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
 * Whether the hub could listen at exactly this address and port: false while something else does,
 * or when the system doesn't have the address. It is held only for the moment of asking, and
 * whoever connects then is cut off. The listener itself reports every other refusal.
 */
export function freeOnThisComputer(address: string, port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const server = createServer((socket) => socket.destroy());
		server.once("error", ({ code }: NodeJS.ErrnoException) =>
			resolve(code !== "EADDRINUSE" && code !== "EADDRNOTAVAIL"),
		);
		server.listen(port, address, () => server.close(() => resolve(true)));
	});
}
