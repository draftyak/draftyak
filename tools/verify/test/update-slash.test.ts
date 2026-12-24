import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { reservedWord } from "../../../reserved-tests.ts";
import { ROOT_SCRIPTS, runGate } from "../lib/gate.ts";
import { scanModule } from "../lib/imports.ts";
import { capture } from "../lib/spawn.ts";
import { STOP_LINE } from "../reserved-tripwire.ts";
import { importsCopy, moduleRefusals } from "./module-check.ts";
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

// A slash after a ++ or --, and after of in a for head. Where yield, await or of is a variable's
// name, a ++ or -- after it is postfix and the slash divides; where it is the keyword, the ++ or --
// is prefix and a regular expression may follow, as one may follow the loop's of. Compared paths
// are scrubbed.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

const REQUIRE = 'require("./gen/x.cjs")';
const IMPORT = 'import("./gen/x.mjs")';

// Each divides, and the reading that takes the slash for a regular expression's start hides the
// load. packages/a names no type, so its .js and .ts are CommonJS too.
const UPDATED: Readonly<Record<string, string>> = {
	"yield-inc.cjs": `var yield = 2;\nexports.v = yield++ / ${REQUIRE} / 1;\n`,
	"yield-dec.cjs": `var yield = 2;\nexports.v = yield-- / ${REQUIRE} / 1;\n`,
	"yield-inc.cts": `var yield = 2;\nexports.v = yield++ / ${REQUIRE} / 1;\n`,
	"yield-dec.cts": `var yield = 2;\nexports.v = yield-- / ${REQUIRE} / 1;\n`,
	"yield-inc.js": `var yield = 2;\nexports.v = yield++ / ${REQUIRE} / 1;\n`,
	"yield-inc.ts": `var yield = 2;\nexports.v = yield++ / ${REQUIRE} / 1;\n`,
	"await-inc.cjs": `var await = 2;\nexports.v = await++ / ${REQUIRE} / 1;\n`,
	"await-dec.cjs": `var await = 2;\nexports.v = await-- / ${REQUIRE} / 1;\n`,
	"bang-inc.cts": `var yield = 2;\nexports.v = yield!++ / ${REQUIRE} / 1;\n`,
	"bang-dec.cts": `var yield = 2;\nexports.v = yield!-- / ${REQUIRE} / 1;\n`,
	"bangs-inc.cts": `var yield = 2;\nexports.v = yield!!++ / ${REQUIRE} / 1;\n`,
	"comment.cjs": `var yield = 2;\nexports.v = yield++ /*c*/ / ${REQUIRE} / 1;\n`,
	"line.cjs": `var yield = 2;\nexports.v = yield++\n\t/ ${REQUIRE} / 1;\n`,
	"of-inc.cjs": `var of = 2;\nfor (const x of of++ / ${REQUIRE} / 1) {}\n`,
};
const LOOPED: Readonly<Record<string, string>> = {
	"of.cjs": `var of = [1];\nfor (const x of of / ${REQUIRE} / 1) {}\n`,
	"of-bang.cts": `var of = [1];\nfor (const x of of! / ${REQUIRE} / 1) {}\n`,
	"of-item.cjs": `var of = 2;\nfor (const x of [of / ${REQUIRE} / 1]) {}\n`,
	"of-start.cjs": `var of = 2;\nfor (let i = of / ${REQUIRE} / 1; i > 9; ) {}\n`,
};
const DIVIDED = { ...UPDATED, ...LOOPED };

// Each loads, and the reading that takes the slash after the keyword's ++, -- or !, after a
// block's } and a !, or after the loop's of for a division hides the load in a string.
const PATTERN: Readonly<Record<string, string>> = {
	"yield-pre-inc.cjs": `function* g() { yield ++/"/.lastIndex; } exports.v = ${REQUIRE}; //"\n`,
	"yield-pre-dec.cjs": `function* g() { yield --/"/.lastIndex; } exports.v = ${REQUIRE}; //"\n`,
	"await-pre-inc.cjs": `async function f() { await ++/"/.lastIndex; } exports.v = ${REQUIRE}; //"\n`,
	"yield-pre-inc.cts": `function* g() { yield ++/"/.lastIndex; } exports.v = ${REQUIRE}; //"\n`,
	"await-pre-inc.mts": `await ++/"/.lastIndex; export const v = ${IMPORT}; //"\n`,
	"yield-pre-inc.mjs": `function* g() { yield ++/"/.lastIndex; } export const v = ${IMPORT}; //"\n`,
	"yield-bang.cjs": `function* g() { yield !/"/.test(""); } exports.v = ${REQUIRE}; //"\n`,
	"block-bang.cjs": `if (1) {} !/"/.test(""); exports.v = ${REQUIRE}; //"\n`,
	"of-pattern.cjs": `for (const x of /"/[Symbol.split]("a")) {} exports.v = ${REQUIRE}; //"\n`,
};

// The same both ways: divisions, and patterns that hide nothing.
const SETTLED: Readonly<Record<string, string>> = {
	"yield-once.cjs": "var yield = 2;\nexports.v = yield++ / 2;\n",
	"bang-once.cts": "var yield = 2;\nexports.v = yield!-- / 2;\n",
	"of-item.cjs": "var of = 2;\nfor (const x of [of / 2 / 1]) {}\n",
	"of-pattern.cjs": 'for (const x of /a/.exec("a") ?? []) {}\n',
};
// The same both ways too, but a regular expression could start at the slash after the ++ or --,
// which is refused outright.
const COUNTED: Readonly<Record<string, string>> = {
	"yield-inc.cjs": "var yield = 2;\nexports.v = yield++ / 2 / 1;\n",
	"await-dec.cjs": "var await = 2;\nexports.v = await-- / 2 / 1;\n",
	"bang-inc.cts": "var yield = 2;\nexports.v = yield!++ / 2 / 1;\n",
	"yield-pre-inc.cjs": "function* g() {\n\tyield ++/x/.lastIndex;\n}\n",
};

const loads = (text: string): string[] =>
	scanModule(text)
		.literals.filter(({ kind }) => kind === "require")
		.map(({ value }) => value);

describe("a slash after a ++ or --, and after of in a for head", () => {
	it("is read both ways, and a module whose readings differ is open", () => {
		for (const [file, text] of Object.entries({ ...DIVIDED, ...PATTERN })) {
			expect([file, scanModule(text).open]).toEqual([file, true]);
		}
		for (const [file, text] of Object.entries({ ...SETTLED, ...COUNTED })) {
			expect([file, scanModule(text).open]).toEqual([file, false]);
		}
	});

	it("divides after a plain value's ++ or --, and after of anywhere else", () => {
		const seen = [
			`var x = 2;\nexports.v = x++ / ${REQUIRE} / 1;\n`,
			`var x = [2];\nexports.v = x[0]-- / ${REQUIRE} / 1;\n`,
			`var yield = 2;\nexports.v = (yield)++ / ${REQUIRE} / 1;\n`,
			`exports.yield = 2;\nexports.v = exports.yield++ / ${REQUIRE} / 1;\n`,
			`exports.of = 2;\nfor (const x of [exports.of / ${REQUIRE} / 1]) {}\n`,
			`var of = 2;\nfor (const x of []) exports.v = of / ${REQUIRE} / 1;\n`,
			`var of = 2;\nfor (const x of [(of / ${REQUIRE}) / 1]) {}\n`,
		];
		for (const text of seen) {
			expect([text, scanModule(text).open, loads(text)]).toEqual([text, false, ["./gen/x.cjs"]]);
		}
	});

	it.each([
		["yield-inc.cjs", UPDATED["yield-inc.cjs"]],
		["bang-inc.cts", UPDATED["bang-inc.cts"]],
		["of-item.cjs", LOOPED["of-item.cjs"]],
	])("Node divides at the slash of %s, and loads the module", async (file, text) => {
		const repo = tempRepo();
		repos.push(repo);
		const marker = path.join(repo.outside, "loaded");
		repo.write(file, text ?? "");
		repo.write(
			"gen/x.cjs",
			`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\nmodule.exports = 1;\n`,
		);
		const run = await capture(
			{ command: process.execPath, args: [path.join(repo.dir, file)] },
			{ cwd: repo.dir },
		);
		expect([run.code, existsSync(marker)]).toEqual([0, true]);
	});
});

// The gate on a checkout of TREE and `files`, given an allowed root and document that nothing may
// open, with the loaded modules written after the commit, ignored.
const w = word();
const root = `spikes/zz-${w}/`;
const doc = `docs/notes/${w}.md`;
// The root scripts a workflow starts, and the file each one runs, are in it too.
const TREE: Readonly<Record<string, string>> = {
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
const LOADED = { "packages/a/src/gen/x.cjs": "", "packages/a/src/gen/x.mjs": "" };

const held = (rel: string): boolean =>
	reservedWord.test(rel) || rel.toLowerCase().startsWith(root.toLowerCase());

const placed = (files: Readonly<Record<string, string>>): Record<string, string> =>
	Object.fromEntries(Object.entries(files).map(([file, text]) => [`packages/a/src/${file}`, text]));

async function gate(files: Readonly<Record<string, string>>) {
	const repo = tempRepo();
	repos.push(repo);
	for (const [file, text] of Object.entries({ ...TREE, ...placed(files) })) repo.write(file, text);
	repo.commit();
	repo.ignore(...Object.keys(LOADED));
	for (const [file, text] of Object.entries(LOADED)) repo.write(file, text);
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
	expect(spy.refused).toEqual([]);
	// What each refusal line names, past its rule's text.
	const named = result.lines
		.map(scrub)
		.filter((line) => line !== STOP_LINE)
		.map((line) => line.split(": ").slice(2).join(": "));
	return { ok: result.ok, lines: result.lines.length, named };
}

describe("the gate on a slash after a ++ or --, and after of in a for head", () => {
	it("refuses each module that reads two ways as unparsable, and passes the others", async () => {
		const files = { ...DIVIDED, ...PATTERN };
		const refused = await gate(files);
		const all = Object.keys(placed(files)).sort();
		expect(refused.ok).toBe(false);
		expect(refused.named).toEqual([
			all.join(", "),
			all.map((file) => `${file} (unparsable)`).join(", "),
		]);
		const passed = await gate(SETTLED);
		expect([passed.ok, passed.lines]).toEqual([true, 1]);
		const counted = await gate(COUNTED);
		const unread = Object.keys(placed(COUNTED)).sort();
		expect(counted.named).toEqual([unread.map((file) => `${file} (unsupported)`).join(", ")]);
		// The same load in plain sight, whose file is named first, before what to do about it.
		const plain = await gate({ "plain.cjs": `exports.v = ${REQUIRE};\n` });
		expect([plain.ok, plain.named[0]]).toEqual([false, "packages/a/src/gen/x.cjs (unlisted)"]);
	});

	it("refuses an ES module whose of / hides an import from the allowed root, never opening it", async () => {
		const target = `import("../../../${root}src/index.ts")`;
		const run = await gate({
			"h.mts": `const of = 2;\nfor (const x of [of / ${target} / 1]) void x;\nexport {};\n`,
		});
		const file = "packages/a/src/h.mts";
		expect([run.ok, run.named]).toEqual([false, [file, `${file} (unparsable)`]]);
	});
});

// The scanner refuses a slash after a }, a ++ or a --, with or without a !, outright too (closes): a
// copy for rows with one leaves that out as well.
const CLOSED = "if (closes && (reads || regexAt(text, i))) slashes.push(i);\n\t\t\t";
const END = "const end = either && flips.has(i) ? -1 : regex;";

// Each reading, what replaces its text in a copy of the library, and the rows the copy lets
// through.
const RULES: readonly (readonly [string, string, string, Readonly<Record<string, string>>])[] = [
	[
		"after a ++ or -- as a division",
		`${CLOSED}${END}`,
		'const counted = ["++", "--"].some((mark) => isPunct(before, mark));\n\t\t\tconst end = either && flips.has(i) && !counted ? -1 : regex;',
		UPDATED,
	],
	[
		"after a for head's of as a division",
		'const headed = isName(before, "of") && before?.head === true;',
		"const headed = false;",
		LOOPED,
	],
	[
		"after any of them as a regular expression's start",
		`${CLOSED}${END}`,
		"const end = either ? -1 : regex;",
		PATTERN,
	],
];

describe("each reading of the slash", () => {
	let base = "";
	beforeAll(() => {
		base = mkdtempSync(path.join(tmpdir(), "draftyak-update-slash-"));
	});
	afterAll(() => {
		rmSync(base, { recursive: true, force: true });
	});

	it.each(RULES)(
		"a copy that doesn't read one %s misses its loads",
		async (_way, from, to, rows) => {
			const files = placed(rows);
			const checkout = { ...LOADED, ".gitignore": "gen/\n", ...files };
			const refused = Object.keys(files).map((file) => `${file}: unparsable`);
			expect(await moduleRefusals(repos, checkout)).toEqual(refused.sort());
			expect(await moduleRefusals(repos, checkout, importsCopy(base, from, to))).toEqual([]);
		},
	);
});
