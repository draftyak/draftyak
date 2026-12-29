import { systemClock } from "../../../src/kernel/clock.ts";
import type { DueSend } from "../../../src/outbox/executor.ts";
import { withNetworkTestHooks } from "../../../src/plugins/broker/network/test-context.ts";
import {
	addAccount,
	addItem,
	loopbackTo,
	openHub,
	startNative,
	type TestAccount,
	TestClaims,
} from "../executor-fixture.ts";

/** The child's one argument. */
export interface ExecutorChildInput {
	/** Where it stays until it is killed: with its claim stored, or with its request sent. */
	readonly stage: "claimed" | "requested";
	readonly folder: string;
	readonly masterKey: string;
	readonly ca: string;
	readonly port: number;
}
/** Printed as one line once the claim is stored. */
export interface ExecutorChildClaim {
	readonly account: TestAccount;
	readonly due: DueSend;
}

const input = JSON.parse(process.argv[2] ?? "") as ExecutorChildInput,
	hub = await openHub({
		folder: input.folder,
		masterKey: Buffer.from(input.masterKey, "hex"),
		clock: systemClock,
		create: true,
	}),
	account = addAccount(hub, "chat"),
	claimed: ExecutorChildClaim = { account, due: addItem(hub, account) },
	claims = new TestClaims(hub, [account]),
	{ executor } = startNative(hub, claims, systemClock);
setInterval(() => {}, 60_000);
claims.after = async (result) => {
	process.stdout.write(`${JSON.stringify(claimed)}\n`);
	return input.stage === "claimed" ? new Promise(() => {}) : result;
};
await withNetworkTestHooks(loopbackTo(input.ca, input.port), () =>
	executor.execute(claimed.due, new AbortController().signal),
);
