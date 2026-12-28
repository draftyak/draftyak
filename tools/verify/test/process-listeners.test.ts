import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { allRefused, importsCopy, type Library, moduleRefusals } from "./module-check.ts";
import type { TempRepo } from "./temp-repo.ts";

// The calls of process that return process (on, once, off, removeListener and removeAllListeners),
// whose value a file may only drop.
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

// Each form as a test module of its own, named for what it holds.
const tests = (forms: Readonly<Record<string, string>>): Record<string, string> =>
	Object.fromEntries(
		Object.entries(forms).map(([name, text]) => [`p/test/${name}.test.ts`, `${text}\n`]),
	);
const pick = <T extends Readonly<Record<string, string>>>(
	forms: T,
	...names: (keyof T & string)[]
): Record<string, string> => Object.fromEntries(names.map((name) => [name, forms[name] ?? ""]));

const SET = '.execPath = "/bin/sh";';
const READ = {
	member: `process.on("exit", () => {})${SET}`,
	argv: 'process.on("exit", () => {}).argv[0] = "/bin/sh";',
	env: 'process.on("exit", () => {}).env.NODE_OPTIONS = "--require ./gen/x.cjs";',
	binding: 'process.on("exit", () => {}).binding("fs");',
	cast: `(process.on("exit", () => {}) as any)${SET}`,
	asserted: 'process.on("exit", () => {})!.argv[0] = "/bin/sh";',
	optional: 'process.on("exit", () => {})?.argv.reverse();',
	key: 'process.on("exit", () => {})["execPath"] = "/bin/sh";',
	chained: 'process.once("a", f).once("b", g);',
	once: `process.once("exit", f)${SET}`,
	off: `process.off("exit", f)${SET}`,
	removeListener: `process.removeListener("exit", f)${SET}`,
	removeAllListeners: `process.removeAllListeners("exit")${SET}`,
	tagged: `process.removeAllListeners\`x\`${SET}`,
	"tagged-alone": "process.removeAllListeners`x`;",
	comma: `(0, process.on("exit", f))${SET}`,
	conditional: `(ready ? process.on("exit", f) : null)${SET}`,
	and: `(ready && process.on("exit", f))${SET}`,
};
const NAMES = {
	alias: `const p = process;\np.on("exit", f)${SET}`,
	global: `globalThis.process.on("exit", f)${SET}`,
	"global-key": `globalThis["process"].on("exit", f)${SET}`,
	default: `import proc from "node:process";\nproc.on("exit", f)${SET}`,
	namespace: `import * as proc from "node:process";\nproc.on("exit", f)${SET}`,
	required: `require("node:process").on("exit", f)${SET}`,
	getBuiltinModule: `process.getBuiltinModule("node:process").on("exit", f)${SET}`,
	"member-key": `process["on"]("exit", f)${SET}`,
	"member-grouped": `(process.on)("exit", f)${SET}`,
	"member-cast": `(process.on as any)("exit", f)${SET}`,
	"member-asserted": `process.on!("exit", f)${SET}`,
	"member-typed": `process.on<"exit">("exit", f)${SET}`,
	"member-optional": 'process.on?.("exit", f).argv.reverse();',
};
const HELD = {
	const: `const p = process.once("exit", () => {});\np${SET}`,
	let: `let p;\np = process.once("exit", () => {});\np${SET}`,
	pattern: 'const { argv } = process.on("exit", () => {});\nargv[0] = "/bin/sh";',
	awaited: `const p = await process.on("exit", f);\np${SET}`,
	assigned: 'Object.assign(process.on("exit", () => {}), { execPath: "/bin/sh" });',
	argument: 'use(process.on("exit", f));',
	element: 'const list = [process.on("exit", f)];',
	property: 'const box = { p: process.on("exit", f) };',
	"property-in-a-block": '{\n\tconst o = { a: 1, b: process.on("exit", f) };\n}',
	template: `const t = \`\${process.on("exit", f)}\`;`,
	field: 'class A {\n\tp = process.on("exit", f);\n}',
	default: `function poke(p = process.on("exit", f)) {\n\tp${SET}\n}`,
	loop: `for (const p of [process.on("exit", f)]) p${SET}`,
	satisfies: 'process.on("exit", f) satisfies object;',
	"and-alone": 'ready && process.on("exit", f);',
	"conditional-in-a-clause": 'switch (x) {\n\tcase 1:\n\t\ty = z ? a : process.on("exit", f);\n}',
	"conditional-case": 'switch (x) {\n\tcase y ? a : process.on("exit", f):\n\t\tbreak;\n}',
};
const GIVEN = {
	arrow: `const get = () => process.on("exit", f);\nget()${SET}`,
	return: 'function get() {\n\treturn process.on("exit", f);\n}',
	throw: 'function get() {\n\tthrow process.on("exit", f);\n}',
	yield: 'function* get() {\n\tyield process.on("exit", f);\n}',
	"export-const": 'export const p = process.on("exit", f);',
	"export-default": 'export default process.on("exit", f);',
};
const ELEMENTS = {
	"p/test/attribute.test.tsx": 'const el = <A y={1} x={process.on("a", f)} />;\n',
	"p/test/child.test.tsx": 'const el = <A>{x}{process.on("a", f)}</A>;\n',
	"p/test/lines.test.tsx": 'const el = (\n\t<A>\n\t\t{x}\n\t\t{process.on("a", f)}\n\t</A>\n);\n',
};

describe("a call of process that returns process", () => {
	it("refuses a member, a key, a call or a tag on its value, past a cast, an assertion, a comma or a condition", async () => {
		const files = tests(READ);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("refuses it by every name of process and every form of the member", async () => {
		const files = tests(NAMES);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("refuses its value bound, stored, given, returned or exported, from an arrow or an element too", async () => {
		const files = { ...tests(HELD), ...tests(GIVEN), ...ELEMENTS };
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("passes one whose value its statement drops, and a listener call of another object", async () => {
		const files = tests({
			statement: 'process.on("SIGINT", () => {});',
			off: 'process.off("warning", listener);',
			removeListener: 'process.removeListener("warning", listener);',
			removeAllListeners: 'process.removeAllListeners("warning");',
			loop: "for (const name of names) process.on(name, handler);",
			while: 'while (ready) process.on("exit", f);',
			do: 'do process.on("exit", f);\nwhile (ready);',
			void: 'void process.once("exit", f);',
			"void-in-an-arrow": 'const get = () => void process.on("exit", f);',
			await: 'await process.on("exit", f);',
			if: 'if (ready) process.once("exit", f);\nelse process.once("SIGINT", f);',
			arrow: 'const start = () => {\n\tprocess.once("exit", f);\n};',
			"last-in-a-block": 'const start = () => { process.once("exit", f) };',
			lines: 'process.once("exit", f)\nprocess.once("SIGINT", g)\nstart()',
			try: 'try {\n\tprocess.on("exit", f);\n} finally {\n\tprocess.off("exit", f);\n}',
			clause:
				'switch (x) {\n\tcase 1:\n\t\tprocess.on("exit", f);\n\t\tbreak;\n\tdefault:\n\t\tprocess.off("exit", f);\n}',
			method: 'class A {\n\tstart(): void {\n\t\tprocess.on("exit", f);\n\t}\n}',
			"function-type-returned":
				'function start(): () => void {\n\tprocess.on("exit", f);\n\treturn () => {};\n}\nclass A {\n\tstart(): () => Promise<void> {\n\t\tprocess.once("exit", f);\n\t\treturn g;\n\t}\n}',
			names:
				'const p = process;\np.on("exit", f);\nglobalThis.process.on("exit", f);\nprocess["on"]("exit", f);\n(process.on as any)("exit", f);',
			uncalled:
				'expect(process.on).toHaveBeenCalledWith("exit", f);\nconst has = typeof process.on === "function";\nvi.spyOn(process, "on").mockImplementation(() => true);',
			"another-object":
				'import events from "node:events";\nconst out = process.stdout.on("error", f);\nconst p = server.on("exit", f);\nconst [code] = await events.once(p, "exit");',
		});
		expect(await refused(files)).toEqual([]);
	});
});

// Each rule: its text in lib/imports.ts and what replaces it in a copy, and forms the real check
// refuses that the copy passes.
const RULES: readonly (readonly [string, string, string, Readonly<Record<string, string>>])[] = [
	[
		"a call that returns process drops its value",
		"if (!allowed || handsBack(tokens, use, names)) {",
		"if (!allowed) {",
		{ ...tests(READ), ...tests(pick(HELD, "const", "argument")), ...ELEMENTS },
	],
	[
		"each of the five calls",
		'const SELF_CALLS = new Set(["on", "once", "off", "removeListener", "removeAllListeners"]);',
		'const SELF_CALLS = new Set(["on"]);',
		tests(pick(READ, "once", "off", "removeListener", "removeAllListeners")),
	],
	[
		"a tag calls the member too",
		'\tif (open < 0) return tokens[read.end + 1]?.type === "string";\n\treturn !dropped(',
		"\tif (open < 0) return false;\n\treturn !dropped(",
		tests(pick(READ, "tagged", "tagged-alone")),
	],
	[
		"a member past parentheses, a cast or an assertion is called too",
		"\tconst read = unwrapped(tokens, chainStart(tokens, start), last, names);\n\tconst open = callAfter(tokens, read.end);\n\tif (open < 0) return",
		"\tconst read = { start: chainStart(tokens, start), end: last };\n\tconst open = callAfter(tokens, read.end);\n\tif (open < 0) return",
		tests(pick(NAMES, "member-grouped", "member-cast", "member-asserted")),
	],
	[
		"a conditional's colon starts no statement in a clause",
		'const labelled = isPunct(lead, ":") && !branched(tokens, first - 1);',
		'const labelled = isPunct(lead, ":");',
		tests(pick(HELD, "conditional-in-a-clause")),
	],
];

describe("mutations: each rule taken out lets the forms it refuses through", () => {
	it.each(RULES)(
		"%s",
		async (_rule, from, to, files) => {
			expect(await refused(files)).toEqual(allRefused(files));
			expect(await refused(files, importsCopy(copies, from, to))).toEqual([]);
		},
		60_000,
	);
});
