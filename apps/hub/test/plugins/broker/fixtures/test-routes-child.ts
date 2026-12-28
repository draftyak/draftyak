import { captureEgressPolicy } from "../../../../src/plugins/broker/network/index.ts";
import { networkTestHooks } from "../../../../src/plugins/broker/network/test-context.ts";
import { createTestRoutes } from "../../../../src/plugins/broker/network/test-routes.ts";
import { get } from "../pinned-request.ts";

export interface TestRoutesChildInput {
	readonly ports: Readonly<Record<string, number>>;
	readonly ca: string;
}

/** Starts as a hub under test would: its own start file makes the routes and hands them on. */
async function run({ ports, ca }: TestRoutesChildInput): Promise<string[]> {
	if (networkTestHooks()) throw new Error("DYTEST-test-profile");
	const end = new AbortController();
	const network = captureEgressPolicy({
		deniedAddresses: [],
		deniedPorts: [],
		testRoutes: createTestRoutes({ ports, ca, signal: end.signal }),
	});
	const reach = (host: string): Promise<string> => get(host, network).catch(() => "refused");
	const answers = [
		await reach("guard.example"),
		await reach("other.example"),
		await reach("127.0.0.1"),
	];
	end.abort();
	return [...answers, await reach("guard.example")];
}

process.once("message", (input: TestRoutesChildInput) => {
	void run(input).then((answers) => process.send?.(answers, () => process.disconnect?.()));
});
