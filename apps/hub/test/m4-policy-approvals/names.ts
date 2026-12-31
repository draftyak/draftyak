import { isIP } from "node:net";
import { withNetworkTestHooks } from "../../src/plugins/broker/network/test-context.ts";

/** Gives every name one public address while `work` runs, so no test looks a name up. */
export const withStandInNames = <T>(work: () => T): T =>
	withNetworkTestHooks(
		{ resolve: async (host) => [{ address: isIP(host) ? host : "8.8.8.8", family: 4 }] },
		work,
	);
