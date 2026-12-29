import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Captured, Invocation } from "../../verify/lib/spawn.ts";
import {
	endTree,
	type InstallOptions,
	installInTries,
	installPackages,
} from "../src/system-packages.ts";

const minute = 60_000;
const update = "sudo apt-get update";
const install = "sudo apt-get install --yes --no-install-recommends xvfb xauth";
const repairs = [
	"sudo dpkg --configure -a",
	"sudo apt-get install --fix-broken --yes --no-install-recommends",
];
const again = (attempt: number, result: string): string =>
	`Try ${attempt} of 3 to install the packages ${result}. Trying again.`;
const gaveUp = (result: string): string =>
	`The packages couldn't be installed in 3 tries; the last one ${result}. If the package server is slow or out of reach, run this job again later.`;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

// Starts nothing: each command takes 90 seconds and the next answer, null for one that was ended.
function onPaper(...answers: (number | null)[]) {
	const started: string[] = [];
	const limits: number[] = [];
	const lines: string[] = [];
	const options: InstallOptions = {
		log: (line) => lines.push(line),
		platform: "linux",
		runWithin: async ({ command, args }, limit) => {
			started.push([command, ...args].join(" "));
			limits.push(limit / minute);
			vi.advanceTimersByTime(1.5 * minute);
			const answer = answers.shift();
			if (answer === undefined) throw new Error("fixture start failure");
			return answer;
		},
	};
	const packages = (names = ["xvfb", "xauth"], env: NodeJS.ProcessEnv = {}): Promise<number> =>
		installPackages(names, env, options);
	return { started, limits, lines, options, packages };
}

describe("the tries of an install", () => {
	it("runs the two commands once if both succeed", async () => {
		const { started, lines, packages } = onPaper(0, 0);
		expect(await packages()).toBe(0);
		expect(started).toEqual([update, install]);
		expect(lines).toEqual([]);
	});

	it("repairs what a try left, whatever the repair says, and tries again", async () => {
		const { started, lines, packages } = onPaper(0, null, 2, 100, 100, 0, 0, 0, 0);
		expect(await packages()).toBe(0);
		expect(started).toEqual([
			...[update, install],
			...[...repairs, update],
			...[...repairs, update, install],
		]);
		expect(lines).toEqual([
			again(1, "was ended after 4 minutes"),
			again(2, "failed with exit code 100"),
		]);
	});

	it.each([
		[100, 100, "failed with exit code 100"],
		[null, 1, "was ended after 4 minutes"],
	])("gives up after the third try (%j)", async (last, code, result) => {
		const { started, lines, packages } = onPaper(100, 0, 0, 100, 0, 0, last);
		expect(await packages(["xvfb"], { GITHUB_ACTIONS: "true" })).toBe(code);
		expect(started).toEqual([update, ...repairs, update, ...repairs, update]);
		expect(lines).toEqual([
			`::warning::${again(1, "failed with exit code 100")}`,
			`::warning::${again(2, "failed with exit code 100")}`,
			`::error::${gaveUp(result)}`,
		]);
	});

	it("gives all commands of a try 4 minutes together", async () => {
		const { limits, packages } = onPaper(0, null, 0, 0, 0, 0);
		await packages();
		expect(limits).toEqual([4, 2.5, 4, 2.5, 1, -0.5]);
	});

	it("repairs nothing where there is no apt", async () => {
		const { started, options } = onPaper(1, 0);
		const elsewhere = { ...options, platform: "darwin" } as const;
		expect(await installInTries("node", ["--version"], {}, elsewhere)).toBe(0);
		expect(started).toEqual(["node --version", "node --version"]);
	});

	it("doesn't try again if a program can't be started", async () => {
		const { started, packages } = onPaper();
		await expect(packages()).rejects.toThrow("fixture start failure");
		expect(started).toEqual([update]);
	});

	it.each([
		[[]],
		[["xvfb", "--allow-unauthenticated"]],
		[["./xvfb.deb"]],
		[["xvfb=1.0"]],
		[["a b"]],
	])("refuses %j before it starts anything", async (names) => {
		const { started, packages } = onPaper(0, 0);
		await expect(packages(names)).rejects.toThrow(
			"expected the names of the Ubuntu packages to install",
		);
		expect(started).toEqual([]);
	});
});

describe("a try that takes too long", () => {
	it("is ended with everything it started, and the next ones run", async () => {
		const standIn = fileURLToPath(new URL("./stand-in-install.ts", import.meta.url));
		const folder = mkdtempSync(path.join(os.tmpdir(), "draftyak-install-"));
		const lines: string[] = [];
		const installed = installInTries(
			process.execPath,
			[standIn, folder],
			{ ...process.env, GITHUB_ACTIONS: "", STAND_IN: "kept" },
			{ log: (line) => lines.push(line), platform: "darwin" },
		);
		const read = (run: number): string => readFileSync(path.join(folder, String(run)), "utf8");
		const pids: number[] = await vi.waitFor(() => JSON.parse(read(1)), { timeout: 30_000 });
		expect(pids).toHaveLength(2);
		vi.advanceTimersByTime(4 * minute);
		expect(await installed).toBe(0);
		expect(readdirSync(folder)).toEqual(["1", "2", "3"]);
		expect(read(3)).toBe("kept");
		expect(lines).toEqual([
			again(1, "was ended after 4 minutes"),
			again(2, "failed with exit code 3"),
		]);
		for (const pid of pids) {
			await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow("ESRCH"), {
				timeout: 10_000,
			});
		}
		rmSync(folder, { recursive: true });
	}, 90_000);

	// A Linux machine on paper: process 10 is this user's, the rest are root's.
	function linux(tables: string[], refused = 0) {
		const signals: string[] = [];
		vi.spyOn(process, "kill").mockImplementation((pid, name) => {
			if (pid !== 10) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
			signals.push(`${name} ${pid}`);
			return true;
		});
		const start = async ({ command, args }: Invocation): Promise<Captured> => {
			const line = [command, ...args].join(" ");
			if (line === "ps -A -o pid= -o ppid=") {
				const stdout = tables.shift();
				return { code: stdout === undefined ? 1 : 0, stdout: stdout ?? "", stderr: "" };
			}
			signals.push(line);
			return { code: refused, stdout: "", stderr: "" };
		};
		return { signals, end: () => endTree(10, "linux", start) };
	}
	const first = "    1     0\n   10     1\n   20    10\n   30    20\n   99     1\n";

	it("is ended as root where it runs as root, with what it started meanwhile", async () => {
		const later = `${first}   40    30\n`;
		const { signals, end } = linux([first, later, later]);
		await end();
		expect(signals).toEqual([
			...["SIGSTOP 10", "sudo -n kill -STOP 20 30"],
			...["SIGSTOP 10", "sudo -n kill -STOP 20 30 40"],
			...["SIGKILL 10", "sudo -n kill -KILL 20 30 40"],
		]);
	});

	it("fails if it can't be ended or its processes can't be listed", async () => {
		await expect(linux([first, first], 1).end()).rejects.toThrow(
			"the install that took too long can't be ended",
		);
		await expect(linux([]).end()).rejects.toThrow("the processes of the install can't be listed");
	});
});
