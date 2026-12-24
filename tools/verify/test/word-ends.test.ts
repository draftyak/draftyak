import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { gateRefusals } from "./gate-run.ts";
import { importsCopy, moduleRefusals } from "./module-check.ts";
import type { TempRepo } from "./temp-repo.ts";

// Where a word ends: cmd.exe ends a command's name at U+0085 and U+180E, which JavaScript's \s
// doesn't hold, and Vite's JSX transform ends an import source only at an ASCII blank, though \s
// holds others.
type Files = Readonly<Record<string, string>>;

const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const calls = (dir: string, rows: readonly string[]): Files =>
	Object.fromEntries(
		rows.map((call, at) => [
			`${dir}/${at}.mjs`,
			`import { execFileSync, execSync } from "node:child_process";\n${call};\n`,
		]),
	);
const refusedCalls = (dir: string, rows: readonly string[]): string[] =>
	rows.map((_call, at) => `${dir}/${at}.mjs: unsupported`);

// A command line that starts a batch file whose name ends at one of the two characters.
const LINES = [
	'execSync("foo.cmd\u0085")',
	'execSync("foo.cmd\u0085x")',
	'execSync("foo.cmd\u180e")',
	'execSync("foo.cmd\\u0085")',
	"execSync('\"gen/h.cmd\"\u0085')",
	'execSync("echo a&foo.cmd\u0085")',
];
// A later word that names a shell past one of them, and a batch file named up to one in a word a
// program's option may hand a shell.
const LATER = ['execSync("ps a\u0085sh")', 'execSync("ps a\u180esh")'];
const WORDS = [
	'execFileSync("ps", ["a&foo.cmd\u0085x"])',
	'execFileSync("ps", ["a&foo.cmd\u180ex"])',
];
// A batch file refused whichever way the line is read, and what starts none.
const NAMED = [
	'execSync("foo.cmd")',
	'execSync("foo.cmd\u00a0x")',
	'execSync("./gen/foo\u0085bar.cmd")',
];
const NONE = [
	'execSync("git status")',
	'execFileSync("git", ["log", "-1"])',
	'export const t = "a\u0085b.cmd"',
];

describe("a command's name before U+0085 or U+180E", () => {
	it("refuses a batch file named up to one, and one the whole name holds", async () => {
		expect(
			await moduleRefusals(repos, {
				...calls("later", LATER),
				...calls("lines", LINES),
				...calls("words", WORDS),
				...calls("named", NAMED),
				...calls("none", NONE),
			}),
		).toEqual([
			...refusedCalls("later", LATER),
			...refusedCalls("lines", LINES),
			...refusedCalls("named", NAMED),
			...refusedCalls("words", WORDS),
		]);
	}, 120_000);

	it.each([
		["a command line", '[line, line.replace(/[\\u0085\\u180e]/g, " ")]', "[line]", LATER],
		["a word that holds one", "/[\\s\\u0085\\u180e]/.test(word)", "/\\s/.test(word)", WORDS],
	] as const)(
		"a copy that doesn't end %s there misses it",
		async (_what, from, to, rows) => {
			const copy = importsCopy(copies, from, to);
			expect(await moduleRefusals(repos, calls("p", rows), copy)).toEqual([]);
		},
		120_000,
	);

	it("refuses a script whose command a file in its folder shadows up to one", async () => {
		const manifest = (name: string, test: string): string =>
			`${JSON.stringify({ name, scripts: { test } })}\n`;
		expect(
			await gateRefusals(repos, {
				"packages/a/package.json": manifest("a", "vitest\u0085 run"),
				"packages/a/vitest.cmd": "@echo off\r\n",
				"packages/b/package.json": manifest("b", "vitest\u180e run"),
				"packages/b/vitest.cmd": "@echo off\r\n",
			}),
		).toEqual([
			// The reference check and the command-name check each refuse the manifest too, as no script
			// may hold either character.
			"packages/a/package.json (unsupported)",
			"packages/a/package.json (unsupported)",
			"packages/a/vitest.cmd (file)",
			"packages/b/package.json (unsupported)",
			"packages/b/package.json (unsupported)",
			"packages/b/vitest.cmd (file)",
		]);
	}, 120_000);
});

// Modules whose comment names a JSX import source: the module, the source, and what stands before
// and after it in the comment.
type Source = readonly [string, string, string, string];
const PRAGMA = "@jsxImportSource";
const commented = (rows: readonly Source[]): Files =>
	Object.fromEntries(
		rows.map(([file, source, before, after]) => [
			`p/${file}`,
			`${before} ${PRAGMA} ./${source}${after}\nexport const v = <a />;\n`,
		]),
	);
const runtimes = (source: string): Files => ({
	[`p/${source}/jsx-runtime.js`]: "export const jsx = () => 1;\n",
	[`p/${source}/jsx-dev-runtime.js`]: "export const jsxDEV = () => 1;\n",
});
const LISTED: Files = { ".gitignore": "ok?*/\ngen*/\n", ...runtimes("ok") };

// A blank past ASCII, which \s holds and the transform reads as part of the source: up to it, each
// source is the listed one.
const WIDE: readonly Source[] = [
	["a.tsx", "ok\u00a0x", "/**", " */"],
	["b.tsx", "ok\u3000x", "/**", " */"],
	["c.tsx", "ok\u2003x", "/**", " */"],
	["d.tsx", "ok\u202fx", "/**", " */"],
	["e.tsx", "ok\ufeffx", "/**", " */"],
	["f.tsx", "ok\u00a0line", "//", ""],
	["g.test.tsx", "ok\u00a0test", "/*", " */"],
];
// Sources refused whichever way they are read, and ones that name no unlisted file.
const NARROW: readonly Source[] = [
	["h.tsx", "gen", "/**", " */"],
	["i.tsx", "gen-tab", "/**", "\t*/"],
	["j.tsx", "gen-line", "/**", "\n*/"],
	["k.tsx", "gen-wide", "/**", "\u00a0x */"],
];
const PASSED: readonly Source[] = [
	["l.tsx", "ok", "/**", " */"],
	["m.tsx", "ok", "/**", " and\u00a0some words */"],
];

describe("a JSX import source before a blank past ASCII", () => {
	const refused = [...WIDE, ...NARROW];
	const files = (rows: readonly Source[]): Files =>
		Object.assign({ ...LISTED, ...commented(rows) }, ...rows.map(([, source]) => runtimes(source)));

	it("refuses the source the transform reads, and still the one up to the blank", async () => {
		expect(await moduleRefusals(repos, files([...refused, ...PASSED]))).toEqual(
			refused
				.flatMap(([, source]) => Object.keys(runtimes(source)))
				.map((file) => `${file}: unlisted`)
				.sort(),
		);
	}, 120_000);

	it("a copy that reads the source up to any blank alone misses it", async () => {
		const copy = importsCopy(
			copies,
			"new Set([short, whole])",
			"new Set([short])",
			"tools/verify/lib/references.ts",
		);
		expect(await moduleRefusals(repos, files(WIDE), copy)).toEqual([]);
	}, 120_000);
});
