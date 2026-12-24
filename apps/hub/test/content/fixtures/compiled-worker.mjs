import { text } from "node:stream/consumers";
import { parseMailInWorker } from "@draftyak/content";

// Takes the hub's place: the test bundles it with the settings of the hub's own files, so the
// parser looks for worker-entry.mjs beside it. It parses one mail once per deadline, in turn.
const { raw, evidence, deadlines } = JSON.parse(await text(process.stdin));
const outcomes = [];
for (const timeoutMs of deadlines) {
	try {
		outcomes.push(await parseMailInWorker(Buffer.from(raw, "base64"), evidence, { timeoutMs }));
	} catch (error) {
		outcomes.push(error.code);
	}
}
process.stdout.write(JSON.stringify(outcomes));
