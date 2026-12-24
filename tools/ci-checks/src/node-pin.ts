import { spawnSync } from "node:child_process";
import path from "node:path";
import { runCli, UsageError } from "./lib.ts";

// `node tools/ci-checks/src/node-pin.ts --root <folder>`: whether the checkout at <folder>, below
// this one, pins the running Node. Its committed .node-version, read from git so no link in the
// checkout is followed, must equal this checkout's and the running Node's version. Exit 0 when
// they match, 1 with a line that names no version or path when not, 2 for any other arguments.

export type NodePinGit = (args: readonly string[], cwd: string) => string;

const git: NodePinGit = (args, cwd) => {
	const result = spawnSync("git", [...args], {
		cwd,
		encoding: "utf8",
		maxBuffer: 64 * 1024,
		timeout: 10_000,
		windowsHide: true,
	});
	if (result.error || result.status !== 0) throw new Error("git failed");
	return result.stdout;
};

// The committed .node-version of the checkout in `directory`, trimmed.
export function sourceNodePin(directory: string, readGit: NodePinGit = git): string {
	return readGit(["show", "HEAD:.node-version"], directory).trim();
}

export interface NodePinDeps {
	readonly cwd: string;
	readonly running: string;
	readonly readGit: NodePinGit;
}

const usage = "usage: node tools/ci-checks/src/node-pin.ts --root <folder>";
// A folder name, never dots alone: Windows drops a name's trailing dots, so ... is . there.
const segment = /^(?!\.+$)[\w.-]+$/;

export function nodePin(
	argv: readonly string[],
	deps: NodePinDeps,
	log: (line: string) => void,
): number {
	const [option, root = ""] = argv;
	if (argv.length !== 2 || option !== "--root" || !root.split("/").every((s) => segment.test(s))) {
		throw new UsageError(usage);
	}
	const source = path.join(deps.cwd, root);
	let pins: readonly string[] | null = null;
	try {
		// The folder must hold its own repository, not be a folder of this one.
		if (deps.readGit(["rev-parse", "--git-dir"], source).trim() === ".git") {
			pins = [sourceNodePin(source, deps.readGit), sourceNodePin(deps.cwd, deps.readGit)];
		}
	} catch {
		pins = null;
	}
	if (pins === null) {
		log("node pin: the committed .node-version of a checkout couldn't be read");
		return 1;
	}
	if (pins.some((pin) => pin !== deps.running)) {
		log("node pin: the source checkout's committed .node-version isn't the running Node's version");
		return 1;
	}
	log("node pin: the source checkout's committed .node-version is the running Node's version");
	return 0;
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main)
	void runCli("node-pin", () =>
		nodePin(
			process.argv.slice(2),
			{ cwd: process.cwd(), running: process.versions.node, readGit: git },
			console.log,
		),
	);
