import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { skipOrFail } from "../../../spikes/kit/skip.ts";

// TypeScript's own reading of the tsconfig forms the gate's tsconfig readers follow or pass as
// inert, on synthetic projects in temp folders outside the repository: the installed tsc with -p
// and --listFilesOnly, its listed paths inside the folder compared as a set, and tsc -b for the
// build info files. Each case records what the gate's reading of a form rests on.

const root = path.resolve(import.meta.dirname, "..", "..", "..");
// biome-ignore lint/suspicious/noTemplateCurlyInString: tsconfig's template variable for a project's folder.
const CONFIG_DIR = "${configDir}";

// The installed tsc, found from the repository's root manifest: typescript/package.json's bin.tsc,
// run with Node when it is a script. null where TypeScript isn't installed.
function installedTsc(): readonly string[] | null {
	try {
		const manifest = createRequire(path.join(root, "package.json")).resolve(
			"typescript/package.json",
		);
		const { bin } = JSON.parse(readFileSync(manifest, "utf8")) as {
			readonly bin: { readonly tsc: string };
		};
		const file = path.join(path.dirname(manifest), bin.tsc);
		const script =
			/\.[cm]?js$/i.test(file) || readFileSync(file).subarray(0, 2).toString() === "#!";
		return script ? [process.execPath, file] : [file];
	} catch {
		return null;
	}
}

const tsc = installedTsc();
const folds = process.platform === "win32" || process.platform === "darwin";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

// A new temp folder holding `files` (paths with / separators).
function project(files: Readonly<Record<string, string>>): string {
	const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-tsc-")));
	dirs.push(dir);
	for (const [rel, text] of Object.entries(files)) {
		const at = path.join(dir, ...rel.split("/"));
		mkdirSync(path.dirname(at), { recursive: true });
		writeFileSync(at, text);
	}
	return dir;
}

// tsc in `dir` with `args`; its output and exit code.
function run(
	dir: string,
	args: readonly string[],
): { readonly code: number; readonly out: string } {
	const [command = "", ...first] = tsc ?? [];
	const result = spawnSync(command, [...first, ...args], {
		cwd: dir,
		encoding: "utf8",
		windowsHide: true,
		timeout: 120_000,
	});
	return { code: result.status ?? 1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

// The paths tsc -p <config> --listFilesOnly lists inside `dir`, below it with / separators, sorted.
// A listed path is a line that starts without a blank and names a file there, absolute or from
// `dir` (explainFiles gives relative ones); errors, traces and timings name none.
function listed(dir: string, config: string): string[] {
	const { out } = run(dir, ["-p", config, "--listFilesOnly"]);
	const key = (text: string): string => (folds ? text.toLowerCase() : text);
	const inside = `${key(dir)}${path.sep}`;
	return out
		.split(/\r?\n/)
		.filter((line) => line !== "" && !/^\s/.test(line))
		.map((line) => path.resolve(dir, line))
		.filter(
			(file) => key(file).startsWith(inside) && statSync(file, { throwIfNoEntry: false })?.isFile(),
		)
		.map((file) => file.slice(inside.length).split(path.sep).join("/"))
		.sort();
}

describe("tsc's reading of the tsconfig forms the gate follows", () => {
	it("finds the installed tsc", (ctx) => {
		if (tsc === null) skipOrFail(ctx, "typescript isn't installed: run pnpm install");
		expect(run(project({}), ["--version"]).out).toMatch(/^Version \d+\.\d+\.\d+/);
	});

	it.skipIf(tsc === null)(
		"lists the files below a folder an include names, and below a project with no include",
		() => {
			const parent = project({
				"a/tsconfig.json": JSON.stringify({ include: [".."] }),
				"b/x.ts": "export const x = 1;\n",
			});
			expect(listed(parent, "a")).toEqual(["b/x.ts"]);
			const own = project({
				"c/tsconfig.json": "{}",
				"c/d/y.ts": "export const y = 1;\n",
				"e/z.ts": "export const z = 1;\n",
			});
			expect(listed(own, "c")).toEqual(["c/d/y.ts"]);
		},
	);

	// An include after the comment names gen/z.ts alone; read as part of the comment, it would leave
	// the default include, which takes other.ts too.
	it.skipIf(tsc === null)("ends a // comment where TypeScript 7.0.2 does", () => {
		for (const end of [13, 0x2028, 0x2029]) {
			const dir = project({
				"tsconfig.json": `{ // the sources${String.fromCharCode(end)}"include": ["gen/z.ts"]\n}\n`,
				"gen/z.ts": "export const z = 1;\n",
				"other.ts": "export const o = 1;\n",
			});
			expect([end, listed(dir, ".")]).toEqual([end, ["gen/z.ts"]]);
		}
	});

	it.skipIf(tsc === null)(
		`reads a leading ${CONFIG_DIR} in a base from each project's folder`,
		() => {
			const dir = project({
				"tsconfig.base.json": JSON.stringify({ include: [`${CONFIG_DIR}/src`] }),
				"p1/tsconfig.json": JSON.stringify({ extends: "../tsconfig.base.json" }),
				"p2/tsconfig.json": JSON.stringify({ extends: "../tsconfig.base.json" }),
				"p1/src/a.ts": "export const a = 1;\n",
				"p2/src/b.ts": "export const b = 1;\n",
				"src/c.ts": "export const c = 1;\n",
			});
			expect(listed(dir, "p1")).toEqual(["p1/src/a.ts"]);
			expect(listed(dir, "p2")).toEqual(["p2/src/b.ts"]);
		},
	);

	// src/a.ts imports ./b.ts; gen/c.ts lies outside the include, and nothing names it; src/d.js is
	// read only where tsc reads JavaScript.
	const sources = {
		"src/a.ts": 'import { b } from "./b.ts";\n\nexport const a = b;\n',
		"src/b.ts": "export const b = 1;\n",
		"gen/c.ts": "export const c = 1;\n",
		"src/d.js": "export const d = 1;\n",
	};
	const BASE = { allowImportingTsExtensions: true, noEmit: true };
	const withConfig = (config: object): string[] =>
		listed(project({ ...sources, "tsconfig.json": JSON.stringify(config) }), ".");

	// Every compiler option the gate passes as inert, with a value of its shape.
	const INERT: readonly (readonly [string, unknown])[] = [
		...[
			"declaration",
			"emitDeclarationOnly",
			"erasableSyntaxOnly",
			"isolatedDeclarations",
			"isolatedModules",
			"noEmit",
			"noEmitOnError",
			"noFallthroughCasesInSwitch",
			"noResolve",
			"noUncheckedIndexedAccess",
			"noUncheckedSideEffectImports",
			"noUnusedLocals",
			"noUnusedParameters",
			"resolveJsonModule",
			"rewriteRelativeImportExtensions",
			"skipLibCheck",
			"strict",
			"verbatimModuleSyntax",
			"allowUnreachableCode",
			"allowUnusedLabels",
			"alwaysStrict",
			"exactOptionalPropertyTypes",
			"forceConsistentCasingInFileNames",
			"noImplicitAny",
			"noImplicitOverride",
			"noImplicitReturns",
			"noImplicitThis",
			"noPropertyAccessFromIndexSignature",
			"skipDefaultLibCheck",
			"strictBindCallApply",
			"strictBuiltinIteratorReturn",
			"strictFunctionTypes",
			"strictNullChecks",
			"strictPropertyInitialization",
			"useUnknownInCatchVariables",
			"noLib",
			"allowSyntheticDefaultImports",
			"declarationMap",
			"downlevelIteration",
			"emitBOM",
			"emitDecoratorMetadata",
			"esModuleInterop",
			"experimentalDecorators",
			"inlineSourceMap",
			"inlineSources",
			"preserveConstEnums",
			"removeComments",
			"sourceMap",
			"stripInternal",
			"useDefineForClassFields",
			"diagnostics",
			"explainFiles",
			"extendedDiagnostics",
			"listEmittedFiles",
			"listFiles",
			"noErrorTruncation",
			"pretty",
			"traceResolution",
		].map((name): [string, unknown] => [name, true]),
		["jsx", "react-jsx"],
		["module", "nodenext"],
		["target", "es2025"],
		["newLine", "lf"],
		["moduleDetection", "force"],
		["lib", ["es2025"]],
		["rootDir", "src"],
	];

	it.skipIf(tsc === null).for(INERT)(
		"lists the same files with %s set as without it",
		([option, value]) => {
			const without = withConfig({ include: ["src"], compilerOptions: BASE });
			expect(without).toEqual(["src/a.ts", "src/b.ts"]);
			const config = { include: ["src"], compilerOptions: { ...BASE, [option]: value } };
			expect(withConfig(config)).toEqual(without);
		},
	);

	it.skipIf(tsc === null)(
		"lists the JavaScript files below an include with checkJs set and allowJs unset, and none with allowJs false",
		() => {
			const files = (options: object): string[] =>
				withConfig({ include: ["src"], compilerOptions: { ...BASE, ...options } });
			expect(files({})).toEqual(["src/a.ts", "src/b.ts"]);
			expect(files({ checkJs: true })).toEqual(["src/a.ts", "src/b.ts", "src/d.js"]);
			expect(files({ checkJs: true, allowJs: false })).toEqual(["src/a.ts", "src/b.ts"]);
		},
	);

	it.skipIf(tsc === null).for([
		["$schema", "./gen/schema.json"],
		["compileOnSave", true],
	] as const)(
		"lists the same files with the top-level key %s set as without it",
		([key, value]) => {
			const without = withConfig({ include: ["src"], compilerOptions: BASE });
			expect(without).toEqual(["src/a.ts", "src/b.ts"]);
			const config = { [key]: value, include: ["src"], compilerOptions: BASE };
			expect(withConfig(config)).toEqual(without);
		},
	);

	it.skipIf(tsc === null)(
		"reads the build info file it is given, and writes one beside the config when it is given none and no outDir",
		() => {
			const source = { "proj/src/a.ts": "export const a = 1;\n" };
			const given = project({
				...source,
				"proj/tsconfig.json": JSON.stringify({
					include: ["src"],
					compilerOptions: { noEmit: true, tsBuildInfoFile: "../outside/x.tsbuildinfo" },
				}),
			});
			expect(run(given, ["-b", "proj"]).code).toBe(0);
			expect(existsSync(path.join(given, "outside", "x.tsbuildinfo"))).toBe(true);
			expect(existsSync(path.join(given, "proj", "tsconfig.tsbuildinfo"))).toBe(false);
			for (const name of ["tsconfig", "tsconfig.build"]) {
				const none = project({
					...source,
					[`proj/${name}.json`]: JSON.stringify({
						include: ["src"],
						compilerOptions: { noEmit: true },
					}),
				});
				expect([name, run(none, ["-b", `proj/${name}.json`]).code]).toEqual([name, 0]);
				const beside = existsSync(path.join(none, "proj", `${name}.tsbuildinfo`));
				expect([name, beside]).toEqual([name, true]);
			}
		},
	);

	// tsc -b writes the JSON files a project reads into outDir with resolveJsonModule left out: a JSON
	// module a file imports, under module esnext and under tsc's default module, and a JSON root file
	// a files entry names. With noEmit it writes none.
	it.skipIf(tsc === null)(
		"writes a JSON module a file imports and a JSON root file a files entry names into outDir, with resolveJsonModule left out",
		() => {
			const OUT = { outDir: "out", rootDir: "src", tsBuildInfoFile: ".cache/x.tsbuildinfo" };
			const imports = 'import data from "./data.json";\n\nexport const a = data;\n';
			const rows = [
				["module esnext", { module: "esnext", ...OUT }, { include: ["src"] }, imports],
				["tsc's default module", OUT, { include: ["src"] }, imports],
				["a files entry", OUT, { files: ["src/a.ts", "src/data.json"] }, "export const a = 1;\n"],
				["noEmit", { module: "esnext", ...OUT, noEmit: true }, { include: ["src"] }, imports],
			] as const;
			for (const [label, compilerOptions, select, source] of rows) {
				const dir = project({
					"proj/tsconfig.json": JSON.stringify({ ...select, compilerOptions }),
					"proj/src/a.ts": source,
					"proj/src/data.json": '{ "x": 1 }\n',
				});
				run(dir, ["-b", "proj"]);
				const written = existsSync(path.join(dir, "proj", "out", "data.json"));
				expect([label, written]).toEqual([label, label !== "noEmit"]);
			}
		},
	);

	// pkg's exports map sends pkg/sub to real.js, beside a sub.js it would take without the map; a
	// bare x has an x.d.ts in the folder above the project, where a lookup by folders would find it.
	it.skipIf(tsc === null)(
		"with no moduleResolution, honours a package's exports map and finds no bare name as a plain file in a folder above",
		() => {
			const dir = project({
				"proj/tsconfig.json": JSON.stringify({ include: ["src"] }),
				"proj/src/a.ts":
					'import { r } from "pkg/sub";\nimport { x } from "x";\n\nexport const a = [r, x];\n',
				"proj/node_modules/pkg/package.json": JSON.stringify({
					name: "pkg",
					exports: { "./sub": "./real.js" },
				}),
				"proj/node_modules/pkg/real.js": "export const r = 1;\n",
				"proj/node_modules/pkg/real.d.ts": "export declare const r: number;\n",
				"proj/node_modules/pkg/sub.js": "export const s = 1;\n",
				"proj/node_modules/pkg/sub.d.ts": "export declare const s: number;\n",
				"x.d.ts": "export declare const x: number;\n",
			});
			expect(listed(dir, "proj")).toEqual(["proj/node_modules/pkg/real.d.ts", "proj/src/a.ts"]);
		},
	);

	it.skipIf(tsc === null)(
		"with no types, reads no @types package from its own node_modules or from a folder above",
		() => {
			const dir = project({
				"proj/tsconfig.json": JSON.stringify({ include: ["src"] }),
				"proj/src/a.ts": "export const a = 1;\n",
				"proj/node_modules/@types/own/index.d.ts": "declare const own: number;\n",
				"node_modules/@types/above/index.d.ts": "declare const above: number;\n",
			});
			expect(listed(dir, "proj")).toEqual(["proj/src/a.ts"]);
		},
	);
});
