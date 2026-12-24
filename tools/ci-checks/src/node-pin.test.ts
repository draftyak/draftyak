import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { sourceCopies } from "../test/source-copies.ts";
import { type TempRepo, tempRepo } from "../test/temp-repo.ts";
import { UsageError } from "./lib.ts";
import { type NodePinGit, nodePin } from "./node-pin.ts";

const script = path.join(import.meta.dirname, "node-pin.ts");
const running = process.versions.node;
const scratch = mkdtempSync(path.join(tmpdir(), "draftyak-node-pin-"));
const gitConfig = path.join(scratch, "gitconfig");
writeFileSync(gitConfig, "[maintenance]\n\tauto = false\n");
// git as the CLI runs it, without this machine's own system and global settings.
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: gitConfig };
const readGit: NodePinGit = (args, cwd) => {
	const result = spawnSync("git", [...args], { cwd, encoding: "utf8", env, windowsHide: true });
	if (result.status !== 0) throw new Error("git failed");
	return result.stdout;
};

const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// A trusted checkout pinning `trusted`, with a source checkout cloned below it at source/ pinning
// `source` (no file for undefined).
function checkouts(trusted: string, source: string | undefined): string {
	const origin = tempRepo();
	const root = tempRepo();
	repos.push(origin, root);
	if (source !== undefined) origin.write(".node-version", source);
	origin.write("README.md", "source\n");
	origin.commit("source");
	root.write(".node-version", trusted);
	root.commit("trusted");
	root.git("clone", "-q", origin.dir, "source");
	return root.dir;
}

const cli = (cwd: string, ...args: string[]) => {
	const result = spawnSync(process.execPath, [script, ...args], {
		cwd,
		encoding: "utf8",
		env,
		windowsHide: true,
	});
	return { code: result.status, out: result.stdout.trim(), err: result.stderr.trim() };
};

const same =
	"node pin: the source checkout's committed .node-version is the running Node's version";
const other =
	"node pin: the source checkout's committed .node-version isn't the running Node's version";
const unread = "node pin: the committed .node-version of a checkout couldn't be read";

describe("the nightly run's Node pin check", () => {
	it("accepts m2's pin when it equals the trusted one and the running Node", () => {
		const cwd = checkouts(`${running}\n`, `${running}\n`);
		expect(cli(cwd, "--root", "source")).toEqual({ code: 0, out: same, err: "" });
	});

	it.each([
		["another pin", `${running}\n`, "26.11.0\n", other],
		["a pin with an extra line", `${running}\n`, `${running}\nextra\n`, other],
		["another trusted pin", "26.11.0\n", `${running}\n`, other],
		["a missing file", `${running}\n`, undefined, unread],
	])("refuses %s, with a line that names no version or path", (_, trusted, source, line) => {
		const result = cli(checkouts(trusted, source), "--root", "source");
		expect(result).toEqual({ code: 1, out: line, err: "" });
		expect(result.out).not.toMatch(/\d+\.\d+|[\\/]/);
	});

	it("refuses a pin the running Node doesn't match", () => {
		const cwd = checkouts(`${running}\n`, `${running}\n`);
		const lines: string[] = [];
		const deps = { cwd, readGit, running: "26.11.0" };
		expect(nodePin(["--root", "source"], deps, (line) => lines.push(line))).toBe(1);
		expect(lines).toEqual([other]);
		expect(nodePin(["--root", "source"], { ...deps, running }, () => {})).toBe(0);
	});

	it("refuses a folder of the trusted checkout that holds no repository of its own", () => {
		const root = tempRepo();
		repos.push(root);
		root.write(".node-version", `${running}\n`);
		root.write("source/.node-version", `${running}\n`);
		root.commit("trusted");
		expect(cli(root.dir, "--root", "source")).toEqual({ code: 1, out: unread, err: "" });
	});

	it.each([
		[[]],
		[["--root"]],
		[["--root", ""]],
		[["--root", "../source"]],
		// Windows drops a name's trailing dots, so these name the trusted checkout itself.
		[["--root", "..."]],
		[["--root", "...."]],
		[["--root", "/source"]],
		[["--root", "C:/source"]],
		[["--root", "source", "extra"]],
		[["--root=source"]],
		[["--dir", "source"]],
	])("exits 2 for the arguments %j", (args) => {
		const cwd = checkouts(`${running}\n`, `${running}\n`);
		expect(() => nodePin(args, { cwd, readGit, running }, () => {})).toThrow(UsageError);
		const result = cli(cwd, ...args);
		expect(result.code).toBe(2);
		expect(result.err).toBe(
			"node-pin: usage: node tools/ci-checks/src/node-pin.ts --root <folder>",
		);
	});

	it("reads the pin from the committed blob, with CRLF or LF", () => {
		expect(cli(checkouts(`${running}\r\n`, `${running}\r\n`), "--root", "source").code).toBe(0);
		expect(cli(checkouts(`${running}\n`, `${running}\r\n`), "--root", "source").code).toBe(0);
		// The working tree's file is never read: only the committed one counts.
		const cwd = checkouts(`${running}\n`, "26.11.0\n");
		writeFileSync(path.join(cwd, "source", ".node-version"), `${running}\n`);
		expect(cli(cwd, "--root", "source")).toEqual({ code: 1, out: other, err: "" });
	});
});

// Each case removes one check from a copy and gives it a case the check's own test refuses.
describe("the Node pin check with one check removed from a copy", () => {
	const copies = sourceCopies(["tools/ci-checks/src/node-pin.ts", "tools/ci-checks/src/lib.ts"]);
	afterAll(() => copies.remove());

	it("without its own-repository test, a folder of the trusted checkout passes", async () => {
		const root = tempRepo();
		repos.push(root);
		root.write(".node-version", `${running}\n`);
		root.write("source/.node-version", `${running}\n`);
		root.commit("trusted");
		const run = async (change?: readonly [string, string]) => {
			const copy = await copies.load<typeof import("./node-pin.ts")>(change);
			return copy.nodePin(["--root", "source"], { cwd: root.dir, readGit, running }, () => {});
		};
		expect(await run()).toBe(1);
		expect(
			await run(['deps.readGit(["rev-parse", "--git-dir"], source).trim() === ".git"', "true"]),
		).toBe(0);
	});
});
