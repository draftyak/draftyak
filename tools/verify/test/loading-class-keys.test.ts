import { describe, expect, it } from "vitest";
import { scanModule } from "../lib/imports.ts";

// The uses the reader can't place in a module.
const unread = (text: string): string[] =>
	scanModule(text).unplaced.map(({ call, why }) => `${call}:${why}`);

// A key that isn't a plain string: held in a const, joined at run time, and a template's substitution.
const KEYS: readonly (readonly [string, string])[] = [
	['const K = "prototype";\n', "K"],
	['const K = ["proto", "type"].join("");\n', "K"],
	['const K = "prototype";\n', `\`\${K}\``],
];

// child_process's class by each import, and the class it binds.
const IMPORTS: readonly (readonly [string, string])[] = [
	['import { ChildProcess } from "node:child_process";\n', "ChildProcess"],
	['import * as cp from "node:child_process";\n', "cp.ChildProcess"],
	['import cp from "node:child_process";\n', "cp.ChildProcess"],
	['const cp = await import("node:child_process");\n', "cp.ChildProcess"],
	['const { ChildProcess } = await import("node:child_process");\n', "ChildProcess"],
	['const { ChildProcess: Child } = require("node:child_process");\n', "Child"],
	['const cp = require("node:child_process");\n', "cp.ChildProcess"],
	['import { ChildProcess as child } from "node:child_process";\n', "child"],
	['const ChildProcess = require("node:child_process").ChildProcess;\n', "ChildProcess"],
	['import { ChildProcess } from "node:child_process";\nconst Child = ChildProcess;\n', "Child"],
	['import { DatabaseSync } from "node:sqlite";\n', "DatabaseSync"],
	['import { WASI } from "node:wasi";\n', "WASI"],
];

const WRITE = ".spawn = function () {};\n";

describe("a loading built-in's class read by a key the reader can't read", () => {
	it("reads it as the class's prototype, on a named and a namespace import", () => {
		for (const [lead, owner] of IMPORTS.slice(0, 2)) {
			for (const [declared, key] of KEYS) {
				const text = `${lead}${declared}${owner}[${key}]${WRITE}`;
				expect([text, unread(text)]).toEqual([text, ["[computed]:unread"]]);
			}
		}
	});

	it("reads it so on a default, awaited, pattern or required import, and by a name bound to one", () => {
		for (const [lead, owner] of IMPORTS) {
			const text = `${lead}const K = ["proto", "type"].join("");\n${owner}[K]${WRITE}`;
			expect([text, unread(text)]).toEqual([text, ["[computed]:unread"]]);
		}
	});

	it("follows a pattern's computed key of one, and reads a keyed call's computed key and its descriptors", () => {
		const lead = 'import { ChildProcess } from "node:child_process";\nconst K = "prototype";\n';
		const forms: readonly (readonly [string, ...string[]])[] = [
			[`const { [K]: proto } = ChildProcess;\nproto${WRITE}`, "prototype:unread"],
			[`Reflect.get(ChildProcess, K)${WRITE}`, "Reflect.get:unread"],
			[
				`Object.getOwnPropertyDescriptor(ChildProcess, K).value${WRITE}`,
				"Object.getOwnPropertyDescriptor:unread",
			],
			[
				`const all = Object.getOwnPropertyDescriptors(ChildProcess);\nall[K].value${WRITE}`,
				"Object.getOwnPropertyDescriptors:unread",
				"prototype:unread",
			],
		];
		for (const [use, ...whys] of forms) {
			const text = `${lead}${use}`;
			expect([text, unread(text)]).toEqual([text, whys]);
		}
	});

	it("refuses an export that hands one on", () => {
		const lead = 'import { ChildProcess } from "node:child_process";\n';
		const forms: readonly (readonly [string, string])[] = [
			[`${lead}export { ChildProcess };\n`, "ChildProcess:unread"],
			[`${lead}export { ChildProcess as Child };\n`, "ChildProcess:unread"],
			[`${lead}export const Child = ChildProcess;\n`, "Child:unread"],
			[`${lead}export default ChildProcess;\n`, "default:unread"],
			[`${lead}export const kinds = { Child: ChildProcess };\n`, "kinds:unread"],
			[
				'const { ChildProcess } = require("node:child_process");\nmodule.exports = ChildProcess;\n',
				"exports:unread",
			],
		];
		for (const [text, why] of forms) {
			expect([text, unread(text)]).toEqual([text, [why]]);
		}
	});

	it("reports an export once where another rule reports it too", () => {
		const forms: readonly (readonly [string, readonly string[]])[] = [
			['export const Child = require("node:child_process").ChildProcess;\n', ["Child:unread"]],
			[
				'const Child = require("node:child_process").ChildProcess;\nexport { Child };\n',
				["Child:unread"],
			],
			['export const M = require("node:module").Module;\n', ["M:unread", "Module:unread"]],
		];
		for (const [text, reported] of forms) {
			expect([text, unread(text)]).toEqual([text, reported]);
		}
	});

	it("reads a global constructor's member by a template key with a substitution as its prototype", () => {
		const text = `const k = "prototype";\nObject[\`\${k}\`].execArgv = [];\n`;
		expect(unread(text)).toEqual(["[computed]:unread"]);
	});

	it("passes a read of its members, its types, typeof, instanceof and extends, and another value's computed key", () => {
		const lead = 'import { ChildProcess } from "node:child_process";\nconst K = "prototype";\n';
		for (const text of [
			`${lead}export const spawnOriginal = ChildProcess[K].spawn;\n`,
			`${lead}export const kind = typeof ChildProcess[K];\n`,
			`${lead}export const all: ChildProcess[] = [];\nexport const out: ChildProcess["stdout"] = null;\n`,
			`${lead}export const pid: ChildProcess[\`pid\`] = 1;\nexport type { ChildProcess };\n`,
			`${lead}export const is = (x: unknown) => x instanceof ChildProcess;\nexport class Child extends ChildProcess {}\n`,
			'import type { ChildProcess } from "node:child_process";\ntype K = "pid";\nexport type Pid = ChildProcess[K];\n',
			'const o: Record<string, number> = { a: 1 };\nconst k = "a";\no[k] = 2;\nexport { o };\n',
		]) {
			expect([text, unread(text)]).toEqual([text, []]);
		}
	});
});
