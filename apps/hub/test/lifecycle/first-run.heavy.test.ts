import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UNFINISHED_DATABASE } from "../../src/lifecycle/first-run.ts";
import { generateRecoveryCode } from "../../src/recovery/recovery-code.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import { FIRST_RUN_STEPS, LAST_STEP, UNFINISHED_STEPS } from "./first-run-steps.ts";
import { frame, type HubProcess, initial, launch, type Ready } from "./hub-process.ts";

requireLoopbackNetworkGuard();

const CHILD = path.join(import.meta.dirname, "fixtures/first-run-child.ts");
const DATABASE = "draftyak.db";
const WARNING = "hub: FIRST_RUN_RESTARTED\n";

let root = "";
let folder = "";
let key: Buffer;
const children: HubProcess[] = [];
beforeEach(async () => {
	root = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), "draftyak-first-start-")));
	folder = path.join(root, "data");
	mkdirSync(folder, { mode: 0o700 });
	key = randomBytes(32);
});
afterEach(async () => {
	for (const child of children.splice(0)) await child.cleanup();
	rmSync(root, { recursive: true, force: true });
});

const listing = (): string[] => readdirSync(folder).toSorted();
function start(step?: string): HubProcess {
	const child = launch({ folder, entry: CHILD, args: step === undefined ? [] : [step] });
	children.push(child);
	return child;
}
/** Leaves the folder as a kill right after this step does. */
async function killed(step: string): Promise<void> {
	const hub = start(step);
	hub.send(initial(key));
	const { stdout, stderr } = await hub.exited();
	expect({ stdout, stderr: stderr.replace(WARNING, "") }).toEqual({
		stdout: "",
		stderr: `DYTEST ${step}\n`,
	});
}
async function runs(stderr: string): Promise<Ready> {
	const hub = start();
	hub.send(initial(key));
	const ready = await hub.ready();
	hub.end();
	await hub.stopped(0, stderr);
	return ready;
}
const OTHERS = FIRST_RUN_STEPS.filter((step) => !UNFINISHED_STEPS.includes(step));

describe("the hub's process, killed during its first start", () => {
	it.each([...UNFINISHED_STEPS.slice(0, -1)])(
		"after “%s” begins again at the next start and says so",
		async (step) => {
			await killed(step);
			expect(listing()).toContain(DATABASE);
			await runs(WARNING);
			expect(listing()).toEqual([DATABASE, UNFINISHED_DATABASE, "run"]);
		},
	);

	it.each(["folder", UNFINISHED_STEPS.at(-1), OTHERS[0], OTHERS.at(-2), LAST_STEP] as string[])(
		"after “%s” goes on at the next start",
		async (step) => {
			await killed(step);
			await runs("");
			expect(listing()).toEqual([DATABASE, "run"]);
		},
	);
});

describe("the hub's process, killed again during the start after it", () => {
	it.each([
		["journal gone", [DATABASE, "run"], WARNING],
		["aside", [UNFINISHED_DATABASE, "run"], ""],
		["file", [DATABASE, UNFINISHED_DATABASE, "run"], WARNING],
	])("after “%s” still ends with one hub", async (step, left, warning) => {
		writeFileSync(path.join(folder, DATABASE), "");
		writeFileSync(path.join(folder, `${DATABASE}-journal`), Buffer.alloc(512));
		await killed(step);
		expect(listing()).toEqual(left);
		await runs(warning);
		expect(listing()).toEqual([DATABASE, UNFINISHED_DATABASE, "run"]);
	});
});

describe("beside an interrupted first start", () => {
	it("two processes that start together make one hub", async () => {
		await killed("journal_mode");
		const hubs = [start(), start()];
		for (const hub of hubs) hub.send(initial(key));
		const ready = await Promise.any(
			hubs.map(async (hub) => {
				const { hid } = await hub.ready();
				return { hub, hid };
			}),
		);
		const other = hubs.find((hub) => hub !== ready.hub) as HubProcess;
		// The second one never got the folder, so it changed nothing and warns of nothing.
		await other.refused("SESSION_ACTIVE");
		ready.hub.end();
		await ready.hub.stopped(0, WARNING);
		expect(listing()).toEqual([DATABASE, UNFINISHED_DATABASE, "run"]);
		expect((await runs("")).hid).toBe(ready.hid);
	});

	it.each(["file", "journal_mode"])(
		"a start from a backup file refuses after “%s” and leaves it to a usual start",
		async (step) => {
			await killed(step);
			writeFileSync(path.join(root, "backup.dyk"), "DYTEST");
			const before = listing().map((name) =>
				name === "run" ? name : [name, readFileSync(path.join(folder, name)).toString("hex")],
			);
			const hub = start();
			hub.send(
				frame({
					masterKey: randomBytes(32).toString("hex"),
					bootstrapSecret: randomBytes(16).toString("hex"),
					recoveryCode: Buffer.from(generateRecoveryCode()).toString("hex"),
					pin: "731905",
					backupFile: Buffer.from(path.join(root, "backup.dyk")).toString("hex"),
				}),
			);
			await hub.refused("RESTORE_FOLDER_NOT_EMPTY");
			expect(
				listing().map((name) =>
					name === "run" ? name : [name, readFileSync(path.join(folder, name)).toString("hex")],
				),
			).toEqual(before);
			await runs(WARNING);
		},
	);
});
