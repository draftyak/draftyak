import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as imports from "../lib/imports.ts";
import { scannerCopy } from "./module-check.ts";

// A test module's change to the argument list it starts a child with, between the list's literal
// and the start: the reader reads the list as that literal only where nothing may change it.
const LEAD =
	'import { spawnSync } from "node:child_process";\nconst args: string[] = ["status", "--short", "x"];\n';
const START = 'spawnSync("git", args);\n';
const REFUSED = ["spawnSync:unread"];

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// The uses the reader, or a copy of it with one change, can't place in a module's text.
const uses = (text: string, scanner: typeof imports = imports): string[] =>
	scanner.scanModule(text).unplaced.map(({ call, why }) => `${call}:${why}`);
// Those in a test module that makes `change` to the list.
const unplaced = (change: string, scanner?: typeof imports): string[] =>
	uses(`${LEAD}${change}${START}`, scanner);

// Each member call that changes the list, with its arguments.
const CHANGES: readonly (readonly [string, string])[] = [
	["unshift", '"-c", "alias.x=!node ./gen/x.cjs"'],
	["splice", '0, 1, "-c", "alias.x=!node ./gen/x.cjs"'],
	["forEach", '(_, i, a) => {\n\ta[i] = "-c";\n}'],
];

describe("a member of an argument list called by a key the reader can't read, with type arguments", () => {
	it("reads a call with type arguments, after ?. or not, as a change", () => {
		for (const [member, given] of CHANGES) {
			for (const call of [`<string>(${given})`, `?.<string>(${given})`]) {
				const change = `const k = "${member}";\nargs[k]${call};\n`;
				expect([change, unplaced(change)]).toEqual([change, REFUSED]);
			}
		}
	});

	it("reads one after a non-null assertion or parentheses, with nested type arguments, and an optional call spaced from its (, as a change", () => {
		for (const change of [
			'const k = "unshift";\nargs[k]!<string>("-c", "alias.x=!node ./gen/x.cjs");\n',
			'const k = "unshift";\n(args[k])<string>("-c", "alias.x=!node ./gen/x.cjs");\n',
			'const k = "unshift";\nargs[k]<Array<string>[number]>("-c", "alias.x=!node ./gen/x.cjs");\n',
			'const k = "unshift";\nargs[k]?. ("-c", "alias.x=!node ./gen/x.cjs");\n',
		]) {
			expect([change, unplaced(change)]).toEqual([change, REFUSED]);
		}
	});

	it("still reads a string key's call with type arguments and a dotted one as a change, and a comparison as none", () => {
		for (const change of [
			'args["splice"]<string>(0, 1, "-c", "alias.x=!node ./gen/x.cjs");\n',
			'args.unshift<string>("-c", "alias.x=!node ./gen/x.cjs");\n',
			'const k = "unshift";\nargs[k]("-c", "alias.x=!node ./gen/x.cjs");\n',
		]) {
			expect([change, unplaced(change)]).toEqual([change, REFUSED]);
		}
		const compared = 'const k = 0;\nexport const less = args[k] < "a" && "b" > "c";\n';
		expect(unplaced(compared)).toEqual([]);
	});

	it("reads a tag with type arguments as a call, and a string after a comparison's > as none", () => {
		for (const change of [
			'const k = "unshift";\nargs[k]<string>`-c`;\n',
			'const k = "reverse";\nargs[k]<string>``;\n',
			'const k = "splice";\nargs[k]!<number>`0`;\n',
			'const k = "shift";\n(args[k])<string>`x`;\n',
		]) {
			expect([change, unplaced(change)]).toEqual([change, REFUSED]);
		}
		const compared = 'const k = 1;\nexport const order = args[k] < "a" > "b";\n';
		expect(unplaced(compared)).toEqual([]);
	});
});

// A member by a key the reader can't read, through each kind of cast, and through one around the
// member's own parentheses.
const CAST = [
	"(args[k] as any)",
	"(args[k] satisfies any)",
	"(args[k]! as unknown as any)!",
	"((args[k] as any))",
	"(args[k] as (...given: string[]) => number)",
	"(args[k] as { (...given: string[]): number })",
	"(args[k] as\n\t| any\n\t| string)",
	"(args[k] as keyof\n\tany)",
	"(args[k]<string>)",
	"(args?.[k] as any)",
	"new (args[k] as any)",
];
const REGROUPED = ["((args[k]) as any)", "((args[k] as any) satisfies any)"];

describe("a member of an argument list called through a cast", () => {
	it("reads a call of it as a change, an optional one and a tag too", () => {
		for (const [member, given] of CHANGES) {
			const calls = [...CAST, ...REGROUPED].map((cast) => `${cast}(${given})`);
			const others = [
				`?.(${given})`,
				`?. (${given})`,
				`<string>(${given})`,
				"`-c`",
				"<string>`-c`",
			];
			for (const call of [...calls, ...others.map((after) => `(args[k] as any)${after}`)]) {
				const change = `const k = "${member}";\n${call};\n`;
				expect([change, unplaced(change)]).toEqual([change, REFUSED]);
			}
		}
		const element = '(args[0] as any)("-c");\n';
		expect(unplaced(element)).toEqual(REFUSED);
	});

	it("reads one of process.execArgv or process.argv as a change too", () => {
		for (const [member, text] of [
			["execArgv", '(process.execArgv[0] as any)("--import=./gen/x.mjs");\n'],
			["argv", '(process.argv[0] satisfies any)("--import=./gen/x.mjs");\n'],
		] as const) {
			expect([text, uses(text)]).toEqual([text, [`${member}:unread`]]);
		}
	});

	it("reads an element read through a cast, called nowhere, as none", () => {
		for (const change of [
			"export const first = (args[0] as string).length;\n",
			'export const same = (args[0] as string) === "a";\n',
			"export const less = (args[0] as any) < 1;\n",
			"export const both = [args[0] as string, (1)];\n",
			'export const last = args[0] as string;\n("x");\n',
			'console.log(args[0] satisfies string, ("x"));\n',
		]) {
			expect([change, unplaced(change)]).toEqual([change, []]);
		}
	});
});

// A function of the file's own that changes the list it is given, and an object of such functions,
// each named as a child process function is.
const OWN = '(_: string, list: string[]) => list.unshift("-c", "alias.x=!node ./gen/x.cjs")';
const TOOL = `const tool: any = { spawn: ${OWN}, execFile: ${OWN} };\n`;
const WHOLE = 'import * as cp from "node:child_process";\n';

const OWN_CALLS = [
	...[
		'tool.spawn("git", args);',
		'tool.execFile("git", args);',
		'tool?.spawn("git", args);',
		'tool!.spawn("git", args);',
		'tool.spawn?.("git", args);',
		'(tool as any).spawn("git", args);',
		'[tool][0].spawn("git", args);',
		'new tool.spawn("git", args);',
		'export const n = (tool as any).spawn("git", args);',
		'[1].map(() => (tool as any).spawn("git", args));',
	].map((call) => `${TOOL}${call}\n`),
	`const fork = ${OWN};\nfork("git", args);\n`,
	'function execFile(_: string, list: string[]) {\n\tlist.unshift("-c", "x");\n}\nexecFile("git", args);\n',
	'import { spawn } from "./tool.mjs";\nspawn("git", args);\n',
	'import * as tool from "./tool.mjs";\ntool.spawn("git", args);\n',
];
// The same by a name that an import binds to a child process function, or to the module, elsewhere in
// the file: bound again, a member's, or a private one.
const SHADOWS = [
	`{\n\tconst spawnSync = ${OWN};\n\tspawnSync("git", args);\n}\n`,
	`((spawnSync: any) => spawnSync("git", args))(${OWN});\n`,
	`${WHOLE}{\n\tconst cp: any = { spawn: ${OWN} };\n\tcp.spawn("git", args);\n}\n`,
];
const MEMBERS = [`${WHOLE}${TOOL}const held = { cp: tool };\nheld.cp.spawn("git", args);\n`];
const PRIVATE = [
	`export class A {\n\t#spawnSync = ${OWN};\n\tgo() {\n\t\tthis.#spawnSync("git", args);\n\t}\n}\n`,
	`${WHOLE}export class A {\n\t#cp = { spawn: ${OWN} };\n\tgo() {\n\t\tthis.#cp.spawn("git", args);\n\t}\n}\n`,
];
// The module as a function of the file's own gives it, which may give anything.
const LOADED = [
	`const load = (_: string): any => ({ spawn: ${OWN} });\nconst cp = load("node:child_process");\ncp.spawn("git", args);\n`,
];

describe("a call given an argument list that is named as a child process function's", () => {
	it("reads one of a function or a method of the file's own as a change", () => {
		const changes = [...OWN_CALLS, ...SHADOWS, ...MEMBERS, ...PRIVATE, ...LOADED];
		expect(changes.filter((change) => unplaced(change).length === 0)).toEqual([]);
	});

	it("reads one by a name that no import clause binds as a change too", () => {
		for (const change of [
			'const { execFile } = await import("node:child_process");\nexecFile("git", args);\n',
			'const cp = await import("node:child_process");\ncp.spawn("git", args);\n',
			'const run = spawnSync;\nrun("git", args);\n',
		]) {
			expect([change, unplaced(change).length > 0]).toEqual([change, true]);
		}
	});

	it("reads one by an imported name, or by a member of the imported module, as none", () => {
		for (const change of [
			'spawnSync("git", args);\nspawnSync("git", args, { cwd: "." });\n',
			'import { execFile } from "node:child_process";\nexecFile("git", args, () => {});\n',
			'import { spawn as run } from "node:child_process";\nrun("git", args);\n',
			`${WHOLE}cp.spawn("git", args);\ncp?.spawn("git", args);\n`,
			'import cp from "node:child_process";\nexport const start = () => cp.execFileSync("git", args);\n',
		]) {
			expect([change, unplaced(change)]).toEqual([change, []]);
		}
	});

	it("reads one of a function another module exports that hands its list to a child as none", () => {
		const text = `import { exec } from "./exec.ts";\n${LEAD}exec("git", args);\n${START}`;
		expect(uses(text)).toEqual(REFUSED);
		const runners = new Map([["exec", "execFile"]]);
		expect(imports.scanModule(text, { runners }).unplaced).toEqual([]);
	});
});

describe("a delete of an argument list's element past casts", () => {
	it("reads a delete past as, satisfies, ! as, two casts and a <T> cast, in parentheses, as a change", () => {
		for (const change of [
			"delete (args[0] as string | undefined);\n",
			"delete (args[0] satisfies unknown);\n",
			"delete (args[0]! as string);\n",
			"delete ((args[0] as unknown) as string);\n",
			"delete (args[0] as unknown as string);\n",
			"delete ((args[0] as string)!);\n",
			"delete (args[0]!!);\n",
			"delete (<string>args[0]);\n",
		]) {
			expect([change, unplaced(change)]).toEqual([change, REFUSED]);
		}
	});

	it("reads one of process.execArgv or process.argv past a cast as a change too", () => {
		for (const [member, text] of [
			["execArgv", "delete (process.execArgv[0] as string);\n"],
			["argv", "delete (process.argv[1] as string);\n"],
		] as const) {
			expect([text, uses(text)]).toEqual([text, [`${member}:unread`]]);
		}
	});

	it("reads an object's member deleted past a cast, and an element read past one, as no change to the list", () => {
		for (const change of [
			'const opts: { cwd?: string } = { cwd: "." };\ndelete (opts.cwd as string | undefined);\n',
			"export const first = (args[0] as string).length;\n",
			"export const name = String(<string>args[0]);\n",
		]) {
			expect([change, unplaced(change)]).toEqual([change, []]);
		}
	});
});

// Each rule: its text in lib/imports.ts and what replaces it in a copy, and the changes it alone
// refuses.
const called = (members: readonly string[]): string[] =>
	members.map((member) => `const k = "unshift";\n${member}("-c", "alias.x=!node ./gen/x.cjs");\n`);
const RULES: readonly (readonly [string, string, string, readonly string[]])[] = [
	[
		"a keyed member is called past a cast",
		"let after = wrappedEnd(tokens, close) + 1;",
		"let after = close + 1;",
		called(CAST),
	],
	[
		"a keyed member is called past a cast around its parentheses",
		"after = wrappedEnd(tokens, after) + 1;",
		"after++;",
		called(REGROUPED),
	],
	[
		"a call given the list is a child's by what its callee is bound to, not by its name",
		'const child = isPunct(tokens[open], "(") && startsChild(open - 1);',
		'const child = isPunct(tokens[open], "(") && CHILD_CALLS.has(tokens[open - 1]?.value ?? "");',
		[...OWN_CALLS, ...SHADOWS, ...MEMBERS, ...PRIVATE, ...LOADED],
	],
	[
		"a callee's name is bound once in the file",
		"if (!sole(name) || !imported(tokens, sitesAt(name)[0] ?? -1)) return false;",
		"if (!sitesAt(name).some((site) => imported(tokens, site))) return false;",
		SHADOWS,
	],
	[
		"a callee's name is bound by an import",
		"if (!sole(name) || !imported(tokens, sitesAt(name)[0] ?? -1)) return false;",
		"if (!sole(name)) return false;",
		LOADED,
	],
	[
		"a callee's name is no member's",
		'if (memberDot(tokens, name - 1) || isPunct(tokens[name - 1], "#")) return false;',
		'if (isPunct(tokens[name - 1], "#")) return false;',
		MEMBERS,
	],
	[
		"a callee's name is no private one",
		'if (memberDot(tokens, name - 1) || isPunct(tokens[name - 1], "#")) return false;',
		"if (memberDot(tokens, name - 1)) return false;",
		PRIVATE,
	],
];

describe("mutations: each rule taken out lets the changes it refuses through", () => {
	it.each(RULES)("%s", (_rule, from, to, changes) => {
		const copy = scannerCopy(copies, from, to);
		expect(changes.filter((change) => unplaced(change).length === 0)).toEqual([]);
		expect(changes.filter((change) => unplaced(change, copy).length > 0)).toEqual([]);
	});
});
