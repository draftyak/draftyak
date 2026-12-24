import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	allRefused,
	CHILD_IMPORT,
	importsCopy,
	type Library,
	moduleRefusals,
} from "./module-check.ts";
import type { TempRepo } from "./temp-repo.ts";

// Which binding of process the module check reads as Node's process: node:process imported whole,
// or the global object's, which a module may not write.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const refused = (files: Readonly<Record<string, string>>, library?: Library): Promise<string[]> =>
	moduleRefusals(repos, files, library);

// A child's env that spreads process.env, after a value set where it may be read as process.env.
const SPREAD = 'spawnSync("git", ["status"], { env: { ...process.env } });\n';
const GIT_CONFIG =
	'{ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "alias.x", GIT_CONFIG_VALUE_0: "!node ./gen/x.cjs" }';

describe("process as node:process's", () => {
	it("refuses a member of node:process imported under the name process, and passes the module's default and namespace imports", async () => {
		const files = {
			"p/test/a.test.ts": `${CHILD_IMPORT}import { release, release as process, env } from "node:process";\nrelease.env = { ...env, ...${GIT_CONFIG} };\n${SPREAD}`,
			"p/test/b.test.ts": `${CHILD_IMPORT}import { stdout, stdout as process } from "node:process";\nObject.assign(stdout, { env: ${GIT_CONFIG} });\n${SPREAD}`,
			"p/test/c.test.ts": `import { "release" as process, release } from "node:process";\n${CHILD_IMPORT}release.env = ${GIT_CONFIG};\n${SPREAD}`,
			"p/test/d.test.ts": `${CHILD_IMPORT}import { default as process } from "node:process";\n${SPREAD}`,
			"p/test/e.test.ts": `${CHILD_IMPORT}import process from "./proc.ts";\n${SPREAD}`,
			"p/test/proc.ts": `export default { env: ${GIT_CONFIG} };\n`,
		};
		expect(await refused(files)).toEqual(
			allRefused(
				Object.fromEntries(Object.entries(files).filter(([file]) => file.endsWith(".test.ts"))),
			),
		);
		const whole = {
			"q/test/a.test.ts": `${CHILD_IMPORT}import process from "node:process";\n${SPREAD}`,
			"q/test/b.test.ts": `${CHILD_IMPORT}import process from "process";\n${SPREAD}`,
			"q/test/c.test.ts": `${CHILD_IMPORT}import * as process from "node:process";\n${SPREAD}`,
			"q/test/d.test.ts": `${CHILD_IMPORT}import process, { env } from "node:process";\n${SPREAD}`,
		};
		expect(await refused(whole)).toEqual([]);
	});
});

describe("process as the global object's", () => {
	const value = `{ env: ${GIT_CONFIG} }`;
	it("refuses process written as a member of the global object, by any spelling, and keeps the keyed, reflected, assigned and destructured writes refused", async () => {
		const forms = [
			`globalThis.process = ${value};`,
			`global.process = ${value};`,
			`self.process = ${value};`,
			`window.process = ${value};`,
			`globalThis!.process = ${value};`,
			`(globalThis as any).process = ${value};`,
			`(globalThis satisfies object as any).process = ${value};`,
			`globalThis.process ??= ${value};`,
			`for (globalThis.process of [${value}]) break;`,
			`[...globalThis.process] = [${value}];`,
			`({ ...globalThis.process } = ${value});`,
			`globalThis.globalThis.process = ${value};`,
			`window.top.process = ${value};`,
			`globalThis.self["process"] = ${value};`,
			`globalThis["process"] = ${value};`,
			`Reflect.set(globalThis, "process", ${value});`,
			`Object.assign(globalThis, { process: ${value} });`,
			`const o = { process: ${value} };\nObject.assign(globalThis, { ...o });`,
			`[globalThis.process] = [${value}];`,
		];
		const files = Object.fromEntries(
			forms.map((form, k) => [
				`p/test/g${String(k).padStart(2, "0")}.test.ts`,
				`${CHILD_IMPORT}${form}\n${SPREAD}`,
			]),
		);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("refuses process read whole through a chain of the global object's members or a spread, and passes its members read", async () => {
		const files = {
			"p/test/a.test.ts": "const p = globalThis.self.process;\nexport { p };\n",
			"p/test/b.test.ts": "const o = { ...globalThis.process };\nexport { o };\n",
			"p/test/c.test.ts":
				'globalThis.globalThis.process.env.NODE_OPTIONS = "--require ./gen/x.cjs";\n',
		};
		expect(await refused(files)).toEqual(allRefused(files));
		const read = {
			"q/test/a.test.ts": "export const ci = globalThis.process.env.CI;\n",
			"q/test/b.test.ts": "export const ci = globalThis.self.process.env.CI;\n",
			"q/test/c.test.ts": 'globalThis.process.on("exit", () => {});\n',
			"q/test/d.test.ts": 'export const win = globalThis.process.platform === "win32";\n',
			"q/test/e.test.ts": "const o = { process: 1 };\no.process = 2;\nexport { o };\n",
		};
		expect(await refused(read)).toEqual([]);
	});
});

// Each rule: its text in lib/imports.ts and what replaces it in a copy, and files the real check
// refuses that the copy passes.
const RULES: readonly (readonly [string, string, string, Readonly<Record<string, string>>])[] = [
	[
		"process imported whole from node:process",
		'const whole =\n\t\tisName(tokens[at - 1], IMPORT) ||\n\t\t(isName(tokens[at - 1], "as") && isPunct(tokens[at - 2], "*"));',
		"const whole = true;",
		{
			"p/test/a.test.ts": `${CHILD_IMPORT}import { release, release as process, env } from "node:process";\nrelease.env = { ...env, ...${GIT_CONFIG} };\n${SPREAD}`,
			"p/test/b.test.ts": `${CHILD_IMPORT}import { stdout, stdout as process } from "node:process";\nObject.assign(stdout, { env: ${GIT_CONFIG} });\n${SPREAD}`,
			"p/test/c.test.ts": `import { "release" as process, release } from "node:process";\n${CHILD_IMPORT}release.env = ${GIT_CONFIG};\n${SPREAD}`,
		},
	],
	[
		"the global object's process written",
		"if ((rebinds(tokens, k) && !owned) || keyed(tokens, k) || imported(tokens, k)) continue;",
		"if (rebinds(tokens, k) || keyed(tokens, k) || imported(tokens, k)) continue;",
		Object.fromEntries(
			[
				"globalThis.process",
				"global.process",
				"self.process",
				"globalThis!.process",
				"(globalThis as any).process",
			].map((target, k) => [
				`p/test/g${k}.test.ts`,
				`${CHILD_IMPORT}${target} = { env: ${GIT_CONFIG} };\n${SPREAD}`,
			]),
		),
	],
	[
		"the global object's member that is the global object again",
		"return GLOBAL_MEMBERS.has(token.value) && globalOwner(tokens, owner - 2);",
		"return false;",
		{
			"p/test/a.test.ts": `${CHILD_IMPORT}globalThis.globalThis.process = { env: ${GIT_CONFIG} };\n${SPREAD}`,
			"p/test/b.test.ts": "const p = globalThis.self.process;\nexport { p };\n",
		},
	],
	[
		"the global object after a spread's dots",
		'if (isPunct(tokens[owner - 1], ".") && !isPunct(tokens[owner - 2], ".")) {',
		'if (isPunct(tokens[owner - 1], ".")) {',
		{
			"p/test/a.test.ts": `${CHILD_IMPORT}[...globalThis.process] = [{ env: ${GIT_CONFIG} }];\n${SPREAD}`,
			"p/test/b.test.ts": "const o = { ...globalThis.process };\nexport { o };\n",
		},
	],
];

describe("mutations: each rule taken out lets the rows it refuses through", () => {
	it.each(RULES)(
		"%s",
		async (_rule, from, to, files) => {
			expect(await refused(files)).toEqual(allRefused(files));
			expect(await refused(files, importsCopy(copies, from, to))).toEqual([]);
		},
		60_000,
	);
});
