import { text } from "node:stream/consumers";
import { parseMailInWorker } from "@draftyak/content";

// Takes the place of a hub bundle that contains the parser, so the parser starts the
// worker-entry.mjs beside it. hub.mjs doesn't do that yet: it loads the parser from node_modules.
// Parses one mail once per deadline, in turn.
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
