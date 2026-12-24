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
