import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reservedWord } from "../../../reserved-tests.ts";
import { type GateCheck, gateWith } from "../lib/gate.ts";
import { STOP_LINE } from "../reserved-tripwire.ts";
import {
	gitEnvOf,
	readerSpy,
	realGit,
	scrub,
	spawnSpy,
	type TempRepo,
	tempRepo,
	word,
} from "./temp-repo.ts";

// Loads of a file in the reserved root by a route its specifier doesn't spell: the module class's
// own loader, a package's imports map, its exports by its own name, and a folder's entry point. One
// gate check at a time runs on a synthetic committed checkout whose reserved root holds the files;
// reserved words are built at run time and every compared path is scrubbed.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

// The reserved root, and the files in it the loads reach.
const R = `spikes/zz-${word()}`;
const HELD: Readonly<Record<string, string>> = {
	[`${R}/x.mjs`]: "export {};\n",
	[`${R}/x.cjs`]: "module.exports = {};\n",
	[`${R}/index.js`]: "module.exports = {};\n",
};
// What a refusal line holds before the files --names gives.
const NAMED = "none of them was read: ";

// The files `check` refuses on a checkout of `files` and the reserved root's, as gate --names gives
// each: "path (kind)", scrubbed. Nothing in the reserved root, and nothing outside the repository,
// is opened.
async function refused(
	files: Readonly<Record<string, string>>,
	check: GateCheck,
): Promise<string[]> {
	const repo = tempRepo();
	repos.push(repo);
	for (const [file, text] of Object.entries({ ...HELD, ...files })) repo.write(file, text);
	repo.commit();
	const spy = readerSpy(repo.dir, (rel) => reservedWord.test(rel) || path.isAbsolute(rel));
	const run = await gateWith([check], {
		root: repo.dir,
		names: true,
		env: gitEnvOf(repo),
		fs: spy.fs,
		git: spawnSpy(realGit(repo)).git,
		allowedRoots: [`${R}/`],
		allowedDocs: [],
	});
	expect(spy.refused).toEqual([]);
	if (run.ok) return [];
	return run.lines
		.filter((line) => line !== STOP_LINE)
		.flatMap((line) => {
			expect(line).toContain(NAMED);
			return scrub(line.slice(line.indexOf(NAMED) + NAMED.length)).split(", ");
		});
}

// Files of the reserved root, each refused as reserved.
const held = (...files: string[]): string[] =>
	files.map((file) => `${scrub(`${R}/${file}`)} (reserved)`);

describe("the module class's own loader", () => {
	it("refuses a module that loads through module.constructor's _load or its prototype's require as unsupported", async () => {
		const files = {
			"a.cts": `module.constructor._load("./${R}/x.cjs", module);\n`,
			"b.cts": `module.constructor.prototype.require.call(module, "./${R}/x.cjs");\n`,
			"c.cjs": `module.constructor._load("./${R}/x.cjs", module);\n`,
			"d.cts": `module.constructor.prototype.require("./${R}/x.cjs");\n`,
			"e.cts": 'module.constructor._load("./lib/x.cjs", module);\n',
			"lib/x.cjs": "module.exports = {};\n",
		};
		expect(await refused(files, "refs-modules")).toEqual([
			"a.cts (unsupported)",
			"b.cts (unsupported)",
			"c.cjs (unsupported)",
			"d.cts (unsupported)",
			...held("x.cjs", "x.cts", "x.d.cts"),
			"e.cts (unsupported)",
		]);
	});
});

describe("a package's imports map", () => {
	it("refuses a # subpath whose target is in the reserved root as reserved, and passes one whose target is a listed file", async () => {
		const manifest = (target: string): string =>
			JSON.stringify({ name: "p", imports: { "#dep": target } });
		const files = {
			"package.json": manifest(`./${R}/x.mjs`),
			"a.mjs": 'await import("#dep");\n',
		};
		expect(await refused(files, "refs-config")).toEqual(held("x.mjs", "x.mts", "x.d.mts"));
		const listed = { ...files, "package.json": manifest("./lib/x.mjs"), "lib/x.mjs": "" };
		expect(await refused(listed, "refs-config")).toEqual([]);
	});
});

describe("a package's exports by its own name", () => {
	it("refuses a self-reference whose exports target is in the reserved root as reserved, and passes one whose target is a listed file", async () => {
		// In a folder's own manifest: the root's may set no exports.
		const manifest = (target: string): string =>
			JSON.stringify({ name: "pkg", exports: { "./sub": target } });
		const files = {
			"spikes/package.json": manifest(`./${path.posix.basename(R)}/x.mjs`),
			"spikes/a.mjs": 'await import("pkg/sub");\n',
		};
		expect(await refused(files, "refs-config")).toEqual(held("x.mjs", "x.mts", "x.d.mts"));
		const listed = {
			...files,
			"spikes/package.json": manifest("./lib/x.mjs"),
			"spikes/lib/x.mjs": "",
		};
		expect(await refused(listed, "refs-config")).toEqual([]);
	});
});

describe("a folder's entry point", () => {
	it("refuses a folder load whose main is in the reserved root as reserved, by the module and by the folder's package.json", async () => {
		const files = {
			"d/package.json": JSON.stringify({ main: `../${R}/x.cjs` }),
			"a.cjs": 'require("./d");\n',
		};
		const target = held("x.cjs", "x.cts", "x.d.cts");
		expect(await refused(files, "refs-modules")).toEqual(target);
		expect(await refused(files, "refs-config")).toEqual(target);
		const listed = {
			"d/package.json": JSON.stringify({ main: "../lib/x.cjs" }),
			"a.cjs": 'require("./d");\n',
			"lib/x.cjs": "",
		};
		expect(await refused(listed, "refs-modules")).toEqual([]);
		expect(await refused(listed, "refs-config")).toEqual([]);
	});

	it("refuses a folder load whose main names the reserved root, or that names it itself, whose index Node loads", async () => {
		const main = {
			"d/package.json": JSON.stringify({ main: `../${R}` }),
			"a.cjs": 'require("./d");\n',
		};
		const modules = await refused(main, "refs-modules");
		expect(modules).toEqual(expect.arrayContaining(held("index.js")));
		expect(modules.every((item) => item.endsWith(" (reserved)"))).toBe(true);
		const config = await refused(main, "refs-config");
		expect(config).toEqual(expect.arrayContaining(held("index.js")));
		expect(config.every((item) => item.endsWith(" (reserved)"))).toBe(true);
		const bare = { "a.cjs": `require("./${R}");\n` };
		const named = await refused(bare, "refs-modules");
		expect(named).toEqual(expect.arrayContaining(held("index.js")));
		expect(named.every((item) => item.endsWith(" (reserved)"))).toBe(true);
	});
});
