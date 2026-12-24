import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { importsCopy, moduleRefusals } from "./module-check.ts";
import {
	CHECKS_EXEC,
	CHILDREN,
	checkedRows,
	KIT_GIT,
	PLACES_ALL,
	scannedRows,
	scannerCopy,
} from "./module-rows.ts";
import type { TempRepo } from "./temp-repo.ts";

// git's command words, its programs by their dashed names, and a listed folder git may take for a
// repository.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

type Rows = Readonly<Record<string, string>>;

const AS_WRITTEN: Rows = {
	"a command's name in another case": `${CHILDREN}spawnSync("git", ["Status"]);`,
	"a command's name with .exe": `${CHILDREN}spawnSync("git", ["status.exe"]);`,
};
// git's own words that an alias may take: two it deprecates, and one only Git for Windows has.
const FREE: Rows = {
	"a deprecated command": `${CHILDREN}spawnSync("git", ["whatchanged"]);`,
	"another deprecated command": `${CHILDREN}execSync("git pack-redundant --all");`,
	"a command of Git for Windows": `${CHILDREN}spawnSync("git", ["survey"]);`,
};
const WORDS: Rows = {
	"an alias": `${CHILDREN}spawnSync("git", ["st"]);`,
	"an alias after -C": `${CHILDREN}export const f = (dir: string) => spawnSync("git", ["-C", dir, "st"]);`,
	"an alias after --git-dir=": `${CHILDREN}spawnSync("git", ["--git-dir=x", "st"]);`,
	"an installed program": `${CHILDREN}spawnSync("git", ["lfs", "pull"]);`,
	"a script of git's": `${CHILDREN}spawnSync("git", ["submodule", "status"]);`,
	"an alias in a command line": `${CHILDREN}execSync("git st");`,
	"an installed program in a command line": `${CHILDREN}execSync("git -C . lfs pull");`,
	"an alias through the kit's git": `${KIT_GIT}git(".", "st");`,
	...AS_WRITTEN,
	...FREE,
};
const READ: Rows = {
	"a command": `${CHILDREN}spawnSync("git", ["status"]);`,
	"another name of a command": `${CHILDREN}spawnSync("git", ["init-db"]);`,
	"no command": `${CHILDREN}spawnSync("git", ["--version"]);\nspawnSync("git", ["--exec-path"]);`,
	"a command after -C": `${CHILDREN}export const f = (dir: string) => spawnSync("git", ["-C", dir, "rev-parse", "HEAD"]);`,
	"a command after git's other options": `${CHILDREN}spawnSync("git", ["--work-tree", "x", "status"]);\nspawnSync("git", ["--namespace", "x", "log"]);`,
	"a command in a command line": `${CHILDREN}execSync("git -C . log -1 --format=%B");`,
	"a command through the kit's git": `${KIT_GIT}git(".", "status", "--short");`,
};

const LISTED = '!GIT_BUILTINS.has(words[k] ?? "")';
// Each rule on git's command word, its text in lib/imports.ts and what replaces it in a copy, and
// the rows the copy passes.
const RULES: readonly (readonly [string, string, string, Rows])[] = [
	["a word that is no command of git's", LISTED, "false", WORDS],
	["the word as it is written", LISTED, "!GIT_BUILTINS.has(command)", AS_WRITTEN],
	[
		"a command whose name an alias may take",
		LISTED,
		'![...GIT_BUILTINS, "pack-redundant", "survey", "whatchanged"].includes(words[k] ?? "")',
		FREE,
	],
];

const DASHED: Rows = {
	"git-receive-pack": `${CHILDREN}export const f = (dir: string) => spawnSync("git-receive-pack", [dir]);`,
	"git-upload-pack": `${CHILDREN}spawnSync("git-upload-pack", ["."]);`,
	"git-shell in another case and past .exe": `${CHILDREN}execFileSync("GIT-SHELL.EXE", ["-c", "x"]);`,
	"git-lfs": `${CHILDREN}spawnSync("git-lfs", ["pull"]);`,
	"git-upload-pack in a command line": `${CHILDREN}execSync("git-upload-pack .");`,
	"git-lfs through the checks' exec": `${CHECKS_EXEC}exec("git-lfs", ["pull"]);`,
};
const UNDASHED: Rows = {
	"a program whose name only starts with git": `${CHILDREN}spawnSync("gitleaks", ["detect"]);`,
};

// A repository without a work tree, and a HEAD in lower case.
const HEADS: Rows = {
	"p/fixtures/r.git/HEAD": "ref: refs/heads/main\n",
	"p/fixtures/r/head": "ref: refs/heads/main\n",
};
const LISTING: Rows = {
	...HEADS,
	"p/fixtures/r.git/config": "[core]\n\tbare = true\n\tfsmonitor = ./gen/x\n",
	"p/fixtures/r.git/objects/info/packs": "\n",
	"p/fixtures/r.git/refs/heads/main": `${"0".repeat(40)}\n`,
	"p/src/head.ts": "export {};\n",
	"p/docs/HEAD.md": "# Head\n",
};

describe("git's command word", () => {
	it("refuses a word that may be an alias or another program, in a call, a command line and a runner's call, and reads git's own commands", {
		timeout: 120_000,
	}, async () => {
		expect(await checkedRows(repos, { ...WORDS, ...READ })).toEqual(Object.keys(WORDS));
	});

	it.each(RULES)("mutations: %s", { timeout: 120_000 }, (_rule, from, to, passed) => {
		const copied = scannedRows({ ...WORDS, ...READ }, scannerCopy(copies, from, to));
		expect(copied).toEqual(Object.keys(WORDS).filter((row) => !(row in passed)));
	});
});

describe("git's programs by their dashed names", () => {
	it("refuses each, also where every program is placed, as a program that runs a command", {
		timeout: 120_000,
	}, async () => {
		const rows = { ...DASHED, ...UNDASHED };
		expect(await checkedRows(repos, rows)).toEqual(Object.keys(rows));
		const placed = scannerCopy(copies, PLACES_ALL.from, PLACES_ALL.to);
		expect(scannedRows(rows, placed)).toEqual(Object.keys(DASHED));
		const copy = scannerCopy(copies, " || /^git-/i.test(name)", "", PLACES_ALL);
		expect(scannedRows(rows, copy)).toEqual([]);
	});
});

describe("a listed folder that may be a repository", () => {
	it("refuses a listed file named HEAD, in any case, and reads the names that only hold it", {
		timeout: 120_000,
	}, async () => {
		const refused = Object.keys(HEADS).map((file) => `${file}: unsupported`);
		expect(await moduleRefusals(repos, LISTING)).toEqual(refused);
	});

	it.each([
		["a file named HEAD", "if (GIT_HEAD.test(baseOf(file)))", "if (false)", []],
		["HEAD in another case", "/^head$/i;", "/^HEAD$/;", ["p/fixtures/r.git/HEAD: unsupported"]],
	])("mutations: %s", { timeout: 120_000 }, async (_rule, from, to, refused) => {
		const copy = importsCopy(copies, from, to, "tools/verify/lib/references.ts");
		expect(await moduleRefusals(repos, LISTING, copy)).toEqual(refused);
	});
});
