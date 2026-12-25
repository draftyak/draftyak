import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reservedWord } from "../../../reserved-tests.ts";
import { ROOT_SCRIPTS, runGate } from "../lib/gate.ts";
import { scanModule } from "../lib/imports.ts";
import { capture } from "../lib/spawn.ts";
import { STOP_LINE } from "../reserved-tripwire.ts";
import {
	fixtureBiome,
	gitEnvOf,
	ownPackageManager,
	ownWorkspace,
	readerSpy,
	realGit,
	scrub,
	spawnSpy,
	type TempRepo,
	tempRepo,
	word,
} from "./temp-repo.ts";

// A slash after TypeScript's non-null assertion, which Node strips: after a value, or yield or
// await used as names, it divides, and after the keywords it starts a regular expression. Compared
// paths are scrubbed.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

const LOAD = 'require("./gen/x.cjs")';

// Each hides the load from the reading that takes the slash for a regular expression's start.
const ASSERTED: readonly (readonly [string, string])[] = [
	["yield!", `var yield = 2;\nexports.v = yield! / ${LOAD} / 1;\n`],
	["await!", `var await = 2;\nexports.v = await! / ${LOAD} / 1;\n`],
	["yield!!", `var yield = 2;\nexports.v = yield!! / ${LOAD} / 1;\n`],
	["yield! !", `var yield = 2;\nexports.v = yield! ! / ${LOAD} / 1;\n`],
	["yield /*c*/ !!", `var yield = 2;\nexports.v = yield /*c*/ !! / ${LOAD} / 1;\n`],
	["yield!!!", `var yield = 2;\nexports.v = yield!!! / ${LOAD} / 1;\n`],
	["yield!/*c*/!", `var yield = 2;\nexports.v = yield!/*c*/! / ${LOAD} / 1;\n`],
	["yield!! before a line's slash", `var yield = 2;\nexports.v = yield!!\n\t/ ${LOAD} / 1;\n`],
	["await! !", `var await = 2;\nexports.v = await! ! / ${LOAD} / 1;\n`],
];

// The same after a }, which may close a block: a slash after one starts a regular expression.
const BRACED: readonly (readonly [string, string])[] = [
	["{}!", `exports.v = {}! / ${LOAD} / 1;\n`],
	["class {}!", `exports.v = class {}! / ${LOAD} / 1;\n`],
	["function () {}!", `exports.v = function () {}! / ${LOAD} / 1;\n`],
	["{}!!", `exports.v = {}!! / ${LOAD} / 1;\n`],
	["{}! !", `exports.v = {}! ! / ${LOAD} / 1;\n`],
	["{} /*c*/ !", `exports.v = {} /*c*/ ! / ${LOAD} / 1;\n`],
	["{}! before a comment and the slash", `exports.v = {}! /*c*/ / ${LOAD} / 1;\n`],
	["{}! before a line's slash", `exports.v = {}!\n\t/ ${LOAD} / 1;\n`],
	["{ a: 1 }!", `exports.v = { a: 1 }! / ${LOAD} / 1;\n`],
	["class extends Object {}!", `exports.v = class extends Object {}! / ${LOAD} / 1;\n`],
	["new class {}!", `exports.v = new class {}! / ${LOAD} / 1;\n`],
	["function* () {}!", `exports.v = function* () {}! / ${LOAD} / 1;\n`],
	["async function () {}!", `exports.v = async function () {}! / ${LOAD} / 1;\n`],
];

// The same after a ++ or -- on yield or await used as names, which may be postfix ones.
const COUNTED: readonly (readonly [string, string])[] = [
	["yield++!", `var yield = 2;\nexports.v = yield++! / ${LOAD} / 1;\n`],
	["yield--!", `var yield = 2;\nexports.v = yield--! / ${LOAD} / 1;\n`],
	["await++! !", `var await = 2;\nexports.v = await++! ! / ${LOAD} / 1;\n`],
	["yield++ /*c*/ !!", `var yield = 2;\nexports.v = yield++ /*c*/ !! / ${LOAD} / 1;\n`],
];

// The same both ways: divisions, and a pattern that hides nothing.
const SETTLED = [
	"var yield = 2;\nexports.v = yield! / 2 / 1;\n",
	"var yield = 2;\nexports.v = yield!! / 2 / 1;\n",
	"var yield = 2;\nexports.v = yield /*c*/ !! / 2 / 1;\n",
	"var await = 2;\nexports.v = await!! / 2 / 1;\n",
	"function* g(s) {\n\tyield !/x/.test(s);\n}\n",
];
// The same both ways too, after a } or a ++: the gate refuses a slash there from which a regular
// expression that compiles could be read.
const CLOSED = [
	"exports.v = {}! / 2 / 1;\n",
	"exports.v = class {}! / 2 / 1;\n",
	"exports.v = function () {}! / 2 / 1;\n",
	"var yield = 2;\nexports.v = yield++! / 2 / 1;\n",
];

const loads = (text: string): string[] =>
	scanModule(text)
		.literals.filter(({ kind }) => kind === "require")
		.map(({ value }) => value);

describe("a slash after a run of ! on the line of a }, a ++ or --, yield or await", () => {
	it("is read both ways, and a module whose readings differ is open", () => {
		for (const [label, text] of [...ASSERTED, ...BRACED, ...COUNTED]) {
			expect([label, scanModule(text).open]).toEqual([label, true]);
		}
		// In a generator, the keyword's ! starts its operand, and the slash a regular expression.
		const generator = `function* g() {\n\tyield ! /"/; ${LOAD}; //"/\n}\n`;
		expect(scanModule(generator).open).toBe(true);
	});

	it("leaves a module open in no reading that both ways agree on", () => {
		for (const text of [...SETTLED, ...CLOSED]) {
			expect([text, scanModule(text).open]).toEqual([text, false]);
		}
	});

	it("reads a ! that starts the next line as an expression's start, and a slash after a value's ! as a division, as before", () => {
		const seen = [
			`function* g(s) {\n\tyield\n\t!/"/.test(s); ${LOAD}; //"\n}\n`,
			`if (a) {}\n!/"/.test(s); ${LOAD}; //"\n`,
			`var yield = 2;\nexports.v = (yield)!! / ${LOAD} / 1;\n`,
			`exports.v = ({})! / ${LOAD} / 1;\n`,
			`var x = 2;\nexports.v = x!! / ${LOAD} / 1;\n`,
			`var x = 2;\nexports.v = x++! / ${LOAD} / 1;\n`,
			`var x = 2;\nexports.v = x--!! / ${LOAD} / 1;\n`,
			`exports.v = this! / ${LOAD} / 1;\n`,
			`exports.v = null! / ${LOAD} / 1;\n`,
			`exports.v = \`t\`! / ${LOAD} / 1;\n`,
		];
		for (const text of seen) {
			expect([text, scanModule(text).open, loads(text)]).toEqual([text, false, ["./gen/x.cjs"]]);
		}
	});

	it("Node runs yield! / require(...) in a .cts module as a division, and loads the module", async () => {
		const repo = tempRepo();
		repos.push(repo);
		const marker = path.join(repo.outside, "loaded");
		repo.write("a.cts", ASSERTED[0]?.[1] ?? "");
		repo.write(
			"gen/x.cjs",
			`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\nmodule.exports = 1;\n`,
		);
		const run = await capture(
			{ command: process.execPath, args: [path.join(repo.dir, "a.cts")] },
			{ cwd: repo.dir },
		);
		expect([run.code, existsSync(marker)]).toEqual([0, true]);
	});
});

// The gate on a checkout of TREE and `files`, given an allowed root and document that nothing may
// open, with `ignored` written after the commit.
const w = word();
const root = `spikes/zz-${w}/`;
const doc = `docs/notes/${w}.md`;
const TREE: Readonly<Record<string, string>> = {
	// The file each root script a workflow starts runs (node <file> ...).
	...Object.fromEntries(
		Object.values(ROOT_SCRIPTS).map((script) => [script.split(" ")[1] ?? "", "export {};\n"]),
	),
	"pnpm-workspace.yaml": ownWorkspace,
	"package.json": `${JSON.stringify({ name: "fixture", private: true, type: "module", packageManager: ownPackageManager, scripts: ROOT_SCRIPTS })}\n`,
	"biome.json": fixtureBiome,
	"packages/a/package.json": '{ "name": "a" }\n',
	"packages/a/src/index.ts": "export const a = 1;\n",
	[`${root}package.json`]: '{ "name": "held" }\n',
	[`${root}src/index.ts`]: "export {};\n",
	[doc]: "doc\n",
};

const held = (rel: string): boolean =>
	reservedWord.test(rel) || rel.toLowerCase().startsWith(root.toLowerCase());

async function gate(
	files: Readonly<Record<string, string>>,
	ignored: Readonly<Record<string, string>> = {},
) {
	const repo = tempRepo();
	repos.push(repo);
	for (const [file, text] of Object.entries({ ...TREE, ...files })) repo.write(file, text);
	repo.commit();
	if (Object.keys(ignored).length > 0) repo.ignore(...Object.keys(ignored));
	for (const [file, text] of Object.entries(ignored)) repo.write(file, text);
	const spy = readerSpy(repo.dir, held);
	const result = await runGate({
		root: repo.dir,
		names: true,
		env: gitEnvOf(repo),
		fs: spy.fs,
		git: spawnSpy(realGit(repo)).git,
		allowedRoots: [root],
		allowedDocs: [doc],
	});
	const lines = result.lines.map(scrub);
	// What each refusal line names, past its rule's text.
	const named = lines
		.filter((line) => line !== STOP_LINE)
		.map((line) => line.split(": ").slice(2).join(": "));
	return { ok: result.ok, lines, named, refused: spy.refused };
}

const GEN = { "packages/a/src/gen/x.cjs": "" };

describe("the gate on a slash after a run of ! on the line of a }, a ++ or --, yield or await", () => {
	it("refuses each module that reads two ways as unparsable, and passes the divisions", async () => {
		const files = Object.fromEntries(
			[...ASSERTED, ...BRACED, ...COUNTED].map(([, text], at) => [
				`packages/a/src/m${String(at).padStart(2, "0")}.cts`,
				text,
			]),
		);
		const run = await gate(files, GEN);
		const all = Object.keys(files);
		expect(run.ok).toBe(false);
		expect(run.named).toEqual([
			all.join(", "),
			all.map((file) => `${file} (unparsable)`).join(", "),
		]);
		expect(run.lines.at(-1)).toBe(STOP_LINE);
		expect(run.refused).toEqual([]);
		const settled = Object.fromEntries(
			SETTLED.map((text, at) => [`packages/a/src/s${at}.cts`, text]),
		);
		const passed = await gate(settled, GEN);
		expect([passed.ok, passed.lines.length]).toEqual([true, 1]);
	});

	it("refuses a division after a } or a ++ and a run of !, from which a regular expression could be read, as unsupported", async () => {
		const closed = Object.fromEntries(
			CLOSED.map((text, at) => [`packages/a/src/c${at}.cts`, text]),
		);
		const run = await gate(closed, GEN);
		const all = Object.keys(closed).map((file) => `${file} (unsupported)`);
		expect([run.ok, run.named]).toEqual([false, [all.join(", ")]]);
		expect(run.refused).toEqual([]);
	});

	it("refuses a .mts module whose }! hides an import from the allowed root, never opening it", async () => {
		const file = "packages/a/src/h.mts";
		const text = `export const v = {}! / import("../../../${root}src/index.ts") / 1;\n`;
		const run = await gate({ [file]: text });
		expect([run.ok, run.named]).toEqual([false, [file, `${file} (unparsable)`]]);
		expect(run.refused).toEqual([]);
	});
});
