import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scannerCopy } from "./module-check.ts";
import { refusals } from "./scan-check.ts";

// A load whose only argument has a comma after it, as a formatter writes an argument on a line of
// its own: it loads what it loads without the comma, and each use of it is read the same.

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const MADE = 'import { createRequire } from "node:module";\n';
const VI = 'import { vi } from "vitest";\n';

// Each load: the file it stands in, the lines before it, and the load of the module @.
const LOADS: readonly (readonly [file: string, before: string, load: string])[] = [
	["a.cts", "", 'require("@",)'],
	["a.cts", "", 'require(\n\t"@",\n)'],
	["a.cts", "", 'module.require("@",)'],
	["a.mts", MADE, 'createRequire(import.meta.url)("@",)'],
	["a.mts", `${MADE}const load = createRequire(import.meta.url);\n`, 'load(\n\t"@",\n)'],
	["a.mts", "", 'process.getBuiltinModule("@",)'],
	["a.mts", "", 'globalThis.process.getBuiltinModule("@",)'],
	["a.mts", "", 'await import("@",)'],
	["a.test.ts", VI, 'await vi.importActual("@",)'],
	["a.test.ts", VI, 'await vi.importActual<typeof import("@")>(\n\t"@",\n)'],
	["a.test.ts", VI, 'await vi.importMock("@",)'],
];

// The uses of a loaded node:child_process: those refused, and those that start only git.
const REFUSED = [
	'const cp = LOAD;\ncp.execFileSync("/bin/sh", ["-c", "x"]);\n',
	'const cp: any = LOAD;\ncp.execFileSync("/bin/sh", ["-c", "x"]);\n',
	'let cp: any;\ncp = LOAD;\ncp.execFileSync("/bin/sh", ["-c", "x"]);\n',
	'const { execFileSync } = LOAD;\nexecFileSync("/bin/sh", ["-c", "x"]);\n',
	'const { execFileSync: run } = LOAD;\nrun("/bin/sh", ["-c", "x"]);\n',
	'(LOAD).execFileSync("/bin/sh", ["-c", "x"]);\n',
	'const run = (LOAD).execFileSync;\nrun("/bin/sh", ["-c", "x"]);\n',
	"export const cp = LOAD;\n",
	"globalThis.held = LOAD;\n",
];
const READ = [
	'const cp = LOAD;\ncp.execFileSync("git", ["status"]);\n',
	'const { execFileSync } = LOAD;\nexecFileSync("git", ["status"]);\n',
	'(LOAD).execFileSync("git", ["status"]);\n',
];

// The uses of the other modules a load gives that may run code or change what runs.
const OTHERS: readonly (readonly [from: string, use: string])[] = [
	["node:module", 'const m = LOAD;\nm.register("./gen/x.mjs", import.meta.url);\n'],
	["node:module", 'const { register } = LOAD;\nregister("./gen/x.mjs", import.meta.url);\n'],
	["node:process", 'const p = LOAD;\np.env.NODE_OPTIONS = "--require ./gen/x.cjs";\n'],
	["node:process", 'const { env } = LOAD;\nenv.NODE_OPTIONS = "--require ./gen/x.cjs";\n'],
	["node:vm", "const vm = LOAD;\nvm.runInThisContext(\"import('./gen/x.mjs')\");\n"],
];

type Row = readonly [text: string, file: string];
const rowsOf = (uses: readonly string[], module: string, comma = true): Row[] =>
	LOADS.flatMap(([file, before, load]) =>
		uses.map((use): Row => {
			const own = (comma ? load : load.replace(",)", ")").replace(",\n)", "\n)")).replaceAll(
				"@",
				() => module,
			);
			return [before + use.replace("LOAD", () => own), file];
		}),
	);
const CHILD = "node:child_process";

describe("a load with a comma after its only argument", () => {
	it("has each use of node:child_process judged", () => {
		const rows = rowsOf(REFUSED, CHILD);
		expect(rows.filter(([text, file]) => refusals(text, file).length === 0)).toEqual([]);
	});

	it("passes where the uses start only git", () => {
		// What vi.importMock gives is refused whatever it starts.
		const rows = rowsOf(READ, CHILD).filter(([text]) => !text.includes("importMock"));
		expect(rows.filter(([text, file]) => refusals(text, file).length > 0)).toEqual([]);
	});

	it("is read as the same load without the comma", () => {
		const uses: readonly (readonly [string, string])[] = [
			...[...REFUSED, ...READ].map((use) => [CHILD, use] as const),
			...OTHERS,
		];
		for (const [module, use] of uses) {
			const plain = rowsOf([use], module, false);
			for (const [k, [text, file]] of rowsOf([use], module).entries()) {
				const [other = ""] = plain[k] ?? [];
				expect([text, refusals(text, file)]).toEqual([text, refusals(other, file)]);
			}
		}
	});

	it("passes unjudged without the comma's reading", () => {
		const copy = scannerCopy(
			copies,
			'const end = isPunct(tokens[at + 1], ",") ? at + 2 : at + 1;',
			"const end = at + 1;",
		);
		// An import() is read past any second argument, and the other two are refused either way.
		const others = ["await import(", "getBuiltinModule", "importMock"];
		const rows = rowsOf(REFUSED, CHILD).filter(
			([text]) => !others.some((load) => text.includes(load)),
		);
		expect(rows.filter(([text, file]) => refusals(text, file, copy).length > 0)).toEqual([]);
	});
});
