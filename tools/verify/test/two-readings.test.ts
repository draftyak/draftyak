// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the samples are module text with templates.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as imports from "../lib/imports.ts";
import { importsCopy, moduleRefusals, scannerCopy } from "./module-check.ts";
import { COMPARISON, comparisonWithout, type TempRepo } from "./temp-repo.ts";

// A slash after a cast to void divides, or starts a pattern as after the operator, so a module or a
// runner config that holds one is read both ways, and is refused unless the two readings give the
// same result in every field. In each text below @ stands for the cast, and the readings differ in
// one field alone; with the bare name in its place, the slash can only divide.
type Files = Readonly<Record<string, string>>;
type Imports = typeof imports;

const twoWay = (text: string): string => text.replace("@", "x as void");
const divided = (text: string): string => text.replace("@", "x");
const written = (files: Files, as: (text: string) => string): Files =>
	Object.fromEntries(Object.entries(files).map(([file, text]) => [file, as(text)]));

const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// What the readings differ in, the field that holds it, the files, the one the check can't read
// first, and what it refuses where the slash divides.
const CHECKED: readonly (readonly [string, string, Files, string])[] = [
	[
		"a write to another module's class",
		"classUses",
		{
			"uses/a.mts":
				'import { C } from "./c.mts";\nlet x: any = 2;\nexport const v = @ / (C.prototype.then = 1) / 1;\n',
			"uses/c.mts": "export const C = [];\n",
		},
		"uses/a.mts: unsupported",
	],
	[
		"a class given another value under its exported name",
		"classExports",
		{
			"exports/c.mts":
				'import { list } from "./list.mts";\nlet x: any = 2;\nexport class C {}\nexport const v = @ / (C = list) / 1;\n',
			"exports/a.mts": 'import { C } from "./c.mts";\nC.prototype.then = 1;\n',
			"exports/list.mts": "export const list = [];\n",
		},
		"exports/a.mts: unsupported",
	],
	[
		"whether a file's URL starts a thread",
		"via",
		{
			"via/a.mts":
				'import { Worker } from "node:worker_threads";\nlet x: any = 2;\nlet z: any = 1;\nexport const f = (url: URL) => url;\nexport const v = @ / new Worker(new URL("run", import.meta.url)) * z / /; f(new URL("run", import.meta.url)); /.x;\n',
			"via/run": "x\n",
		},
		"via/a.mts: unsupported",
	],
	[
		"the options of a reviewed call",
		"tokens",
		{
			"tools/verify/test/workspace-policy.test.ts":
				'import { capture } from "../lib/spawn.ts";\nlet x: any = 2;\nlet z: any = 1;\nexport function run(args: string[], root: string, env: object): unknown {\n\treturn @ / capture({ command: "git", args }, { cwd: root, env }) * z / /; capture({ command: "git", args }, { cwd: root }); /.x;\n}\n',
			"tools/verify/lib/spawn.ts": "export async function capture() {}\n",
		},
		"tools/verify/test/workspace-policy.test.ts: unsupported",
	],
	[
		"a key a config sets",
		"keys",
		{
			"keys/vitest.config.ts":
				"let x: any = 2;\nlet test: any = {};\nexport const v = @ / (test.root = 1) / 1;\nexport default { test };\n",
		},
		"keys/vitest.config.ts: unsupported",
	],
	[
		"a folder a build empties",
		"folders",
		{
			"folders/vite.config.ts":
				'let x: any = 2;\nlet z: any = 1;\nlet build = {};\nexport const v = @ / (build = { outDir: "out", emptyOutDir: true }) * z / /; build = { outDir: "out", emptyOutDir: false }; /.x;\nexport default { build };\n',
		},
		"folders/vite.config.ts: unsupported",
	],
	[
		"an object a config's helper hands on",
		"handed",
		{
			"handed/vitest.config.ts": 'import { shared } from "./shared.ts";\nexport default shared;\n',
			"handed/shared.ts":
				'let x: any = 2;\nconst base = { root: "src" };\nlet made = {};\nexport const v = @ / (made = { ...base }) / 1;\nexport const shared = made;\n',
		},
		"handed/vitest.config.ts: unsupported",
	],
];

describe("the module check on a text that reads two ways", () => {
	const all: Files = Object.assign({}, ...CHECKED.map(([, , files]) => files));

	it("refuses each one whose readings differ in one field", async () => {
		expect(await moduleRefusals(repos, written(all, twoWay))).toEqual(
			CHECKED.map(([, , files]) => `${Object.keys(files)[0]}: unparsable`).sort(),
		);
	}, 120_000);

	it("refuses the same text for what the field holds where the slash divides", async () => {
		expect(await moduleRefusals(repos, written(all, divided))).toEqual(
			CHECKED.map(([, , , refusal]) => refusal).sort(),
		);
	}, 120_000);

	it("passes one whose readings agree", async () => {
		const files = {
			"p/a.mts":
				'import { C } from "./c.mts";\nlet x: any = 2;\nexport const v = @ / C.length / 1;\n',
			"p/c.mts": "export const C = [];\n",
			"p/vitest.config.ts": "let x: any = 2;\nexport const v = @ / 2 / 1;\nexport default {};\n",
		};
		expect(await moduleRefusals(repos, written(files, twoWay))).toEqual([]);
	}, 120_000);

	it.each(CHECKED)(
		"a copy that compares all but the field that holds it misses %s",
		async (_what, field, files) => {
			const copy = importsCopy(copies, COMPARISON, comparisonWithout(field));
			expect(await moduleRefusals(repos, written(files, twoWay), copy)).toEqual([]);
		},
		120_000,
	);
});

// What the readings differ in, the field that holds it, and how the scanner reads the text.
const SCANNED: readonly (readonly [
	string,
	string,
	(lib: Imports, text: string) => boolean,
	string,
])[] = [
	[
		"a module's computed string",
		"computed",
		(lib, text) => lib.scanModule(text).open,
		'let x: any = 2;\nlet z: any = 1;\nexport const v = @ / f(`${x}`) * z / /; f("${}"); /.x;\n',
	],
	[
		"the text of a config's item",
		"tokens",
		(lib, text) => lib.runnerSettings(text).open,
		"let x: any = 2;\nlet z: any = 1;\nconst v = @ / f({ outDir: x }) * z / /; f({ outDir: y }); /.x;\nexport default {};\n",
	],
];

describe("the scanner on a text that reads two ways", () => {
	it.each(SCANNED)(
		"leaves one open whose readings differ in %s, which a copy without its field misses",
		(_what, field, open, text) => {
			expect(open(imports, twoWay(text))).toBe(true);
			expect(open(imports, divided(text))).toBe(false);
			const copy = scannerCopy(copies, COMPARISON, comparisonWithout(field));
			expect(open(copy, twoWay(text))).toBe(false);
		},
		120_000,
	);
});
