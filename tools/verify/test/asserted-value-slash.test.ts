import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { scanModule } from "../lib/imports.ts";
import { importsCopy, type Library, moduleRefusals } from "./module-check.ts";
import type { TempRepo } from "./temp-repo.ts";

// A slash after one ! that asserts a value divides, so the call after it is code: here a load of a
// file git ignores.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// Each the .cts module of a package named for the value the ! asserts.
const LOAD = 'require("./gen/x.cjs")';
const MODULES: Readonly<Record<string, string>> = {
	arrow: `exports.v = (() => {})! / ${LOAD} / 1;\n`,
	await: `var await = 2;\nexports.v = (await)! / ${LOAD} / 1;\n`,
	null: `exports.v = null! / ${LOAD} / 1;\n`,
	postfix: `var x = 2;\nexports.v = x++! / ${LOAD} / 1;\n`,
	this: `exports.v = this! / ${LOAD} / 1;\n`,
	yield: `var yield = 2;\nexports.v = (yield)! / ${LOAD} / 1;\n`,
};

const check = (library?: Library): Promise<string[]> => {
	const files: Record<string, string> = {
		".gitignore": "packages/*/src/gen/\n",
		"package.json": '{ "name": "root", "private": true, "type": "module" }\n',
	};
	for (const [name, text] of Object.entries(MODULES)) {
		const dir = `packages/${name}`;
		files[`${dir}/package.json`] = `{ "name": "${name}", "private": true, "type": "module" }\n`;
		files[`${dir}/src/a.cts`] = text;
		files[`${dir}/src/gen/x.cjs`] = "module.exports = 1;\n";
	}
	return moduleRefusals(repos, files, library);
};

const unlisted = (names: readonly string[]): string[] =>
	names.map((name) => `packages/${name}/src/gen/x.cjs: unlisted`);
// A module refused for the slash after a ) that a copy reads as a regular expression's, its load
// unread.
const unsettled = (names: readonly string[]): string[] =>
	names.map((name) => `packages/${name}/src/a.cts: unsupported`);

describe("a slash after one ! that asserts a value", () => {
	it("divides in every reading, and the call after it is read", () => {
		for (const [name, text] of Object.entries(MODULES)) {
			const { open, literals } = scanModule(text);
			const loads = literals.filter(({ kind }) => kind === "require").map(({ value }) => value);
			expect([name, open, loads]).toEqual([name, false, ["./gen/x.cjs"]]);
		}
	});

	it("refuses the file each module loads, which the checkout doesn't list", async () => {
		expect(await check()).toEqual(unlisted(Object.keys(MODULES)));
	});
});

// Each rule: its text in lib/imports.ts and what replaces it in a copy, and what the copy refuses.
const RULES: readonly (readonly [string, string, string, readonly string[]])[] = [
	[
		"a ! on a value's line ends the value",
		'["!", "++", "--"].includes(token.value)',
		'["++", "--"].includes(token.value)',
		[
			...unsettled(["arrow", "await"]),
			"packages/postfix/src/a.cts: unparsable",
			...unsettled(["yield"]),
		],
	],
	[
		"a ) that closes no statement head ends a value",
		'if (token.value === ")") return !token.head;',
		'if (token.value === ")") return false;',
		[
			...unsettled(["arrow", "await"]),
			...unlisted(["null", "postfix", "this"]),
			...unsettled(["yield"]),
		],
	],
];

describe("mutations: each rule taken out hides the calls after the slashes it reads", () => {
	it.each(RULES)(
		"%s",
		async (_rule, from, to, refused) => {
			expect(await check(importsCopy(copies, from, to))).toEqual(refused);
		},
		60_000,
	);
});
