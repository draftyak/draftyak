import { subscribe } from "node:diagnostics_channel";
import { writeSync } from "node:fs";
import type { ClientRequest } from "node:http";
import { type SendingHubInput, type Step, startSendingHub } from "../send-attempt-hub.ts";

export interface SendAttemptChildInput extends SendingHubInput {
	/** Where the process reports itself and stops for good, until it is killed. */
	readonly step?: Step;
}

let request: ClientRequest | undefined;
subscribe("http.client.request.created", (message) => {
	({ request } = message as { readonly request: ClientRequest });
});

/** One hub process that finds an approved mail and sends it. */
async function run(input: SendAttemptChildInput): Promise<void> {
	const hub = await startSendingHub(input, (step) => {
		// The provider can't tell: what is written by now leaves this process only after the step.
		const written = request?.socket?.bytesWritten;
		if (step === "sending" && written !== 0) {
			writeSync(1, `bytes written: ${written}\n`);
			process.exit(1);
		}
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
