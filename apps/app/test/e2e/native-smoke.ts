// Starts the built app the way its owner does and looks at it from outside: the first window with its
// page, a further start, the end, and what is left. It opens a window, so it runs only when asked:
//   pnpm --filter @draftyak/app test:native-smoke [program]
// It needs the app from `cargo build --features desktop`, the hub beside it (`stage-hub`) and a screen.
// Linux needs a session bus too, and the packages at-spi2-core, python3-gi, gir1.2-atspi-2.0 and
// gir1.2-gtk-3.0, which comes with libgtk-3-dev.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { debugFolder } from "../../scripts/stage-hub.ts";
import { type Area, freeAreas, processes, type Running, type Shown, windowsOf } from "./screen.ts";

const TITLE = "DraftYak";
const QUESTION = "Where will your hub run?";
const ANSWER = "Save choice";
const LIMIT = 170_000;
/** Windows gives each window an edge at three sides that nobody sees. Elsewhere it's for rounding. */
const EDGE = process.platform === "win32" ? 16 : 1;
const REMOVAL = { recursive: true, maxRetries: 10, retryDelay: 300 };

const suffix = process.platform === "win32" ? ".exe" : "";
const program = path.resolve(
	process.argv.slice(2).find((value) => value !== "--") ??
		path.join(debugFolder(), `draftyak-desktop${suffix}`),
);
const profile = `dytest-smoke-${process.pid}`;

function dataFolder(): string {
	const home = os.homedir();
	const { LOCALAPPDATA, XDG_DATA_HOME } = process.env;
	const base = {
		win32: LOCALAPPDATA ?? path.join(home, "AppData", "Local"),
		darwin: path.join(home, "Library", "Application Support"),
	}[process.platform as string];
	return path.join(
		base ?? (XDG_DATA_HOME || path.join(home, ".local", "share")),
		`draftyak-${profile}`,
	);
}

interface Started {
	readonly pid: number;
	/** What it printed so far. */
	said: string;
	/** `undefined` while it runs. */
	code: number | string | undefined;
}

const running: Started[] = [];

function start(...more: readonly string[]): Started {
	const child = spawn(program, ["--profile", profile, ...more], {
		cwd: os.tmpdir(),
		stdio: ["ignore", "pipe", "pipe"],
	});
	const one: Started = { pid: child.pid ?? 0, said: "", code: undefined };
	for (const stream of [child.stdout, child.stderr]) {
		stream.setEncoding("utf8").on("data", (text: string) => {
			one.said += text;
		});
	}
	child.on("error", (error) => {
		one.code = error.message;
	});
	child.on("close", (code, signal) => {
		one.code ??= code ?? String(signal);
	});
	running.push(one);
	return one;
}

async function until(what: string, seconds: number, happened: () => Promise<boolean> | boolean) {
	const end = Date.now() + seconds * 1000;
	while (!(await happened())) {
		if (Date.now() > end) throw new Error(`${what}: not within ${seconds} seconds`);
		await sleep(250);
	}
	console.log(`${what} (${(performance.now() / 1000).toFixed(1)} s)`);
}

async function endsWell(what: string, one: Started, seconds: number): Promise<void> {
	await until(what, seconds, () => one.code !== undefined);
	assert.equal(one.code, 0, what);
}

/** The app with everything it started, and whatever else works for this profile. */
async function family(known: readonly Running[] = []): Promise<readonly Running[]> {
	const all = await processes();
	const own = new Set(running.map(({ pid }) => pid));
	for (const { pid, command } of all) {
		const earlier = known.some((one) => one.pid === pid && one.command === command);
		if (earlier || (command.includes(profile) && !command.includes("native-smoke"))) own.add(pid);
	}
	for (let before = 0; before !== own.size; ) {
		before = own.size;
		for (const { pid, parent } of all) if (own.has(parent)) own.add(pid);
	}
	return all.filter(({ pid }) => own.has(pid));
}

function lies(part: Area, within: Area, past = 0): boolean {
	const [x, y, width, height] = part.box;
	const [left, top, wide, high] = within.box;
	const [right, bottom] = [left + wide + past, top + high + past];
	return x >= left - past && y >= top - past && x + width <= right && y + height <= bottom;
}

/** The app's one window, free of the screen's bars, with the first question and its button in sight. */
async function asksFirst(app: Started, free: readonly Area[]): Promise<boolean> {
	let windows: readonly Shown[];
	try {
		windows = await windowsOf(app.pid);
	} catch (error) {
		// A page that is still drawing can change under the look.
		seen = String((error as { stderr?: string }).stderr || error);
		return false;
	}
	seen = JSON.stringify(windows);
	// On Windows the window library keeps one without a title, which nobody can see.
	const [window, ...more] = windows.filter(({ name }) => name !== "");
	if (window?.name !== TITLE || more.length > 0) return false;
	seen = `a window at ${window.box}, free for it ${free.map(({ box }) => `(${box})`)}, ${seen}`;
	if (!free.some((area) => lies(window, area, EDGE))) return false;
	const button = window.parts.find(({ name }) => name.startsWith(ANSWER));
	const asked = window.parts.some(({ name }) => name === QUESTION);
	return asked && button !== undefined && lies(button, window);
}

/** What the last look at the screen found. */
let seen = "nothing";

async function smoke(): Promise<void> {
	const folder = dataFolder();
	assert.ok(fs.statSync(program, { throwIfNoEntry: false })?.isFile(), `${program} isn't built`);
	assert.ok(!fs.existsSync(folder), "the test's profile exists already");

	const free = await freeAreas();
	const app = start();
	await until("The first window asks where the hub runs", 60, () => {
		assert.equal(app.code, undefined, `the app ended with ${app.code}`);
		return asksFirst(app, free);
	});
	const known = await family();

	await endsWell("A further start hands over to the running app", start(), 30);
	assert.equal(app.code, undefined, "the running app ended");
	await until("The window is as it was", 10, () => asksFirst(app, free));

	await endsWell("A start that asks for the end sees it", start("--shutdown-hub"), 40);
	await endsWell("The app has ended", app, 5);
	await until("None of its processes is left", 20, async () => (await family(known)).length === 0);
	// On Windows this fails while anything of the profile is still open.
	fs.rmSync(folder, REMOVAL);
}

const late = setTimeout(() => {
	console.error(`The app needed more than ${LIMIT / 1000} seconds`);
	end(1);
}, LIMIT);

function end(code: number): never {
	clearTimeout(late);
	for (const { pid, code: ended } of running) {
		try {
			if (ended === undefined) process.kill(pid, "SIGKILL");
		} catch {
			// It ended in the meantime.
		}
	}
	// Before the first start the folder isn't the test's own.
	if (code !== 0 && running.length > 0) {
		const folder = dataFolder();
		try {
			fs.rmSync(folder, { ...REMOVAL, force: true });
		} catch (error) {
			console.error(`The test's profile is still in ${folder}: ${error}`);
		}
	}
	process.exit(code);
}

try {
	await smoke();
	console.log(`The app starts and ends as it should on ${process.platform}-${process.arch}`);
	end(0);
} catch (error) {
	console.error(error);
	console.error(`Seen last: ${seen.slice(0, 4000)}`);
	for (const { pid, code, said } of running) console.error(`${pid} ended with ${code}: ${said}`);
	end(1);
}
