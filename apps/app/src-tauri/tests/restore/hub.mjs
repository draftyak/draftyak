// A hub for the tests of a restore. It notes what it was started with and then does what the plan
// beside it says.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const here = path.dirname(process.argv[1]);
const data = process.env.DRAFTYAK_DATA_DIR;
const plan = JSON.parse(readFileSync(path.join(here, "plan.json"), "utf8"));

let input = Buffer.alloc(0);
let wake = () => {};
process.stdin.on("data", (chunk) => {
	input = Buffer.concat([input, chunk]);
	wake();
});
process.stdin.on("end", () => process.exit(4));

async function frame() {
	for (;;) {
		const end = input.length < 4 ? Number.POSITIVE_INFINITY : 4 + input.readUInt32BE();
		if (input.length >= end) {
			const payload = input.subarray(4, end);
			input = input.subarray(end);
			return JSON.parse(payload.toString("ascii"));
		}
		await new Promise((resolve) => {
			wake = resolve;
		});
	}
}

function send(value) {
	const payload = Buffer.from(JSON.stringify(value));
	const head = Buffer.alloc(4);
	head.writeUInt32BE(payload.length);
	return new Promise((resolve) => process.stdout.write(Buffer.concat([head, payload]), resolve));
}

async function fail(code) {
	await new Promise((resolve) => process.stderr.write(`hub: ${code}\n`, resolve));
	process.exit(1);
}

const start = await frame();
const note = { start, data, found: readdirSync(data), arguments: process.argv.slice(2) };
writeFileSync(path.join(here, "started.json"), JSON.stringify(note));
await send({ opening: true });

const stage = path.join(data, ".backup-image-restore-1");
mkdirSync(stage);
writeFileSync(path.join(stage, "draftyak.db"), "DYTEST half");
if (plan.does === "refuse") await fail(plan.code);
if (plan.does === "end") process.exit(3);
if (plan.does === "wait") {
	writeFileSync(path.join(here, "waits"), "");
	await frame();
	await fail("HUB_STOPPING");
}

rmSync(stage, { recursive: true });
mkdirSync(path.join(data, "run"));
writeFileSync(path.join(data, "run", "hub.lock"), "");
writeFileSync(path.join(data, "mk.recovery"), Buffer.alloc(94));
mkdirSync(path.join(data, "plugins", "a"), { recursive: true });
writeFileSync(path.join(data, "draftyak.db"), "DYTEST whole");
const hid = "0123456789abcdef".repeat(4);
await send({ ready: true, l2Port: 47614, hubId: "DYK-0123-4567-89AB-CDEF", hid });
await frame();
process.exit(0);
