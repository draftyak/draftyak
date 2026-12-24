import { writeSync } from "node:fs";
import { type SendingHubInput, type Step, startSendingHub } from "../send-attempt-hub.ts";

export interface SendAttemptChildInput extends SendingHubInput {
	/** Where the process reports itself and stops for good, until it is killed. */
	readonly step?: Step;
}

/** One hub process that finds an approved mail and sends it. */
async function run(input: SendAttemptChildInput): Promise<void> {
	const hub = await startSendingHub(input, (step) => {
		if (step !== input.step) return;
		writeSync(1, `${step}\n`);
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
		process.exit(1);
	});
	await hub.run(5_000);
	await hub.stop();
	process.disconnect?.();
}

process.once("message", (input: SendAttemptChildInput) => void run(input));
