import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	CHILDREN,
	checkedRows,
	KIT_EXEC,
	PLACED,
	scannedRows,
	scannerCopy,
} from "./module-rows.ts";
import type { LibraryChange, TempRepo } from "./temp-repo.ts";

// The names a child's program reads as Node's own path: process's, and those a const or an import
// binds to process, to its argv or to one of its paths, where nothing else in the file binds them.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

type Rows = Readonly<Record<string, string>>;
const SHELL = '"/bin/sh"';
const start = (program: string): string => `execFileSync(${program}, [${PLACED}]);`;
// Each row's lines, after the import of the child process functions.
const rows = (lines: Rows): Rows =>
	Object.fromEntries(Object.entries(lines).map(([label, text]) => [label, `${CHILDREN}${text}`]));

// A pattern of process, or of its argv, in a let or a var, which may be written again.
const REBOUND = rows({
	"a let pattern's execPath, written again": `let { execPath } = process;\nexecPath = ${SHELL};\n${start("execPath")}`,
	"a var pattern's execPath, written again": `var { execPath } = process;\nexecPath = ${SHELL};\n${start("execPath")}`,
	"a let pattern's first of argv, written again": `let [node] = process.argv;\nnode = ${SHELL};\n${start("node")}`,
	"a let pattern's argv, written again": `let { argv } = process;\nargv = [${SHELL}];\n${start("argv[0]")}`,
	"a let of process, written again": `let p = process;\np = { execPath: ${SHELL} };\n${start("p.execPath")}`,
});
// The same, never written again: a let may be.
const LET = rows({
	"a let pattern's execPath": `let { execPath } = process;\n${start("execPath")}`,
	"a let pattern's first of argv": `let [node] = process.argv;\n${start("node")}`,
	"a later let pattern's execPath": `let a = 1, { execPath } = process;\n${start("execPath")}\nvoid a;`,
	"a let pattern's execPath in a runner's call": `${KIT_EXEC}let { execPath } = process;\nexec(execPath, [${PLACED}]);`,
});
const LET_ALIAS = rows({ "a let of process": `let p = process;\n${start("p.execPath")}` });
const LET_ARGV = rows({ "a let of argv": `let argv = process.argv;\n${start("argv[0]")}` });

// Another binding of the name in the file, whose value the child then starts.
const SHADOWED = rows({
	"a block's execPath in a const pattern's": `const { execPath } = process;\n{\n\tconst execPath = ${SHELL};\n\t${start("execPath")}\n}`,
	"a function's execPath in a const pattern's": `const { execPath } = process;\nexport function f() {\n\tconst execPath = ${SHELL};\n\t${start("execPath")}\n}`,
	"a function's node in a const pattern's first of argv": `const [node] = process.argv;\nexport function f() {\n\tconst node = ${SHELL};\n\t${start("node")}\n}`,
	"a function's node in a const pattern's first of argv in process": `const { argv: [node] } = process;\nexport function f() {\n\tconst node = ${SHELL};\n\t${start("node")}\n}`,
	"a block's argv in a const pattern's": `const { argv } = process;\n{\n\tconst argv = [${SHELL}];\n\t${start("argv[0]")}\n}`,
	"a function's argv in a const pattern's": `const { argv } = process;\nexport function f() {\n\tconst argv = [${SHELL}];\n\t${start("argv[0]")}\n}`,
	"a function's argv in a const's of argv": `const argv = process.argv;\nexport function f() {\n\tconst argv = [${SHELL}];\n\t${start("argv[0]")}\n}`,
	"a function's execPath in an imported one": `import { execPath } from "node:process";\nexport function f() {\n\tconst execPath = ${SHELL};\n\t${start("execPath")}\n}`,
	"a block's name in a const of process": `const p = process;\n{\n\tconst p = { execPath: ${SHELL} };\n\t${start("p.execPath")}\n}`,
	"a function's name in a const of process": `const p = process;\nexport function f() {\n\tconst p = { execPath: ${SHELL} };\n\t${start("p.execPath")}\n}`,
	"a block's name in an import of process whole": `import p from "node:process";\n{\n\tconst p = { execPath: ${SHELL} };\n\t${start("p.execPath")}\n}`,
});
// The reader of process's members refuses this one too.
const SHADOWED_LET = rows({
	"a function's let of node's path, written again": `const { execPath } = process;\nexport function f() {\n\tlet execPath = process.execPath;\n\texecPath = ${SHELL};\n\t${start("execPath")}\n}`,
});
// A binding no reader reads, so its name holds no value they know.
const UNREAD = rows({
	"a parameter named as a const pattern's execPath": `const { execPath } = process;\nexport function f(execPath: string) {\n\t${start("execPath")}\n}`,
	"a catch's name as a const pattern's execPath": `const { execPath } = process;\ntry {\n\tthrow ${SHELL};\n} catch (execPath) {\n\t${start("execPath as string")}\n}`,
});
// The const holds node's path itself, so the name reads as both of its values.
const BOTH = rows({
	"a block's name in a const of node's path": `const node = process.execPath;\n{\n\tconst node = ${SHELL};\n\t${start("node")}\n}`,
});

// A module's own process, or its own name of the global object.
const OWN_PROCESS = rows({
	"its own process": `const process = { execPath: ${SHELL} };\n${start("process.execPath")}`,
	"a function named process": `function process() {}\nprocess.execPath = ${SHELL};\n${start("process.execPath")}`,
	"a pattern of its own process": `const process = { execPath: ${SHELL} };\nconst { execPath } = process;\n${start("execPath")}`,
	"a const of its own process": `const process = { execPath: ${SHELL} };\nconst p = process;\n${start("p.execPath")}`,
});
const OWN_GLOBAL = rows({
	"its own global": `const global = { process: { execPath: ${SHELL} } };\n${start("global.process.execPath")}`,
	"its own globalThis": `const globalThis = { process: { execPath: ${SHELL} } };\n${start("globalThis.process.execPath")}`,
	"a parameter named globalThis": `export function f(globalThis: { process: { execPath: string } }) {\n\t${start("globalThis.process.execPath")}\n}`,
	"the first of its own global's argv": `const global = { process: { argv: [${SHELL}] } };\nconst [node] = global.process.argv;\n${start("node")}`,
});
// The reader of process's own uses refuses this one too.
const OWN_PATTERN = rows({
	"a pattern of its own global's process": `const global = { process: { execPath: ${SHELL} } };\nconst { execPath } = global.process;\n${start("execPath")}`,
});
// The global object's member by a name a const gives process, which is no name of it.
const MEMBER = rows({
	"the global object's member by a const of process's name": `const p = process;\nglobalThis.p = { execPath: ${SHELL} };\n${start("globalThis.p.execPath")}`,
});

// A parameter's pattern, which its call may give another value than its default.
const PARAMETERS = rows({
	"a parameter's pattern with process as its default": `export function f({ execPath } = process) {\n\t${start("execPath")}\n}`,
	"a parameter's pattern beside a const's": `const { execPath } = process;\nexport function f({ execPath } = process) {\n\t${start("execPath")}\n}`,
	"a parameter's pattern with argv as its default": `export function f([node] = process.argv) {\n\t${start("node")}\n}`,
	"a parameter's pattern of argv beside a const's": `const [node] = process.argv;\nexport function f([node] = process.argv) {\n\t${start("node")}\n}`,
	"a parameter's pattern of argv in process": `export function f({ argv } = process) {\n\t${start("argv[0]")}\n}`,
});

// A pattern's name with a default, which it holds where process has no such member.
const DEFAULTS = rows({
	"a const pattern's execPath with a default": `const { execPath = ${SHELL} } = process;\n${start("execPath")}`,
	"a const pattern's execPath by another name with a default": `const { execPath: node = ${SHELL} } = process;\n${start("node")}`,
	"a later const pattern's argv0 with a default": `const a = 1, { argv0 = ${SHELL} } = process;\n${start("argv0")}\nvoid a;`,
	"a const pattern's argv with a default": `const { argv = [${SHELL}] } = process;\n${start("argv[0]")}`,
	"a const pattern's first of argv with a default": `const { argv: [node = ${SHELL}] } = process;\n${start("node")}`,
	"a const pattern's first of an argv with a default": `const { argv: [node] = [${SHELL}] } = process;\n${start("node")}`,
	"a const pattern's execPath with a default in a runner's call": `${KIT_EXEC}const { execPath = ${SHELL} } = process;\nexec(execPath, [${PLACED}]);`,
});
const DEFAULT_FIRST = rows({
	"the first of argv with a default": `const [node = ${SHELL}] = process.argv;\n${start("node")}`,
	"the first of a const pattern's argv with a default": `const { argv } = process;\nconst [node = ${SHELL}] = argv;\n${start("node")}`,
});

// A name used outside its binding's block, which the global object may give.
const OUTSIDE = rows({
	"a block's const of process, used past it": `{\n\tconst p = process;\n\tp.on("exit", () => {});\n}\nglobalThis.p = { execPath: ${SHELL} };\n${start("p.execPath")}`,
	"a function's const of process, used past it": `export function f() {\n\tconst p = process;\n\treturn p.pid;\n}\nObject.defineProperty(globalThis, "p", { value: { execPath: ${SHELL} } });\n${start("p.execPath")}`,
	"a function's argv, used past it": `export function f() {\n\tconst { argv } = process;\n\treturn argv.length;\n}\nglobalThis.argv = [${SHELL}];\n${start("argv[0]")}`,
	"the first of a block's argv, used past it": `{\n\tconst { argv } = process;\n\targv.slice(2);\n}\nglobalThis.argv = [${SHELL}];\nconst [node] = argv;\n${start("node")}`,
});
const OUTSIDE_PATH = rows({
	"a block's execPath, used past it": `{\n\tconst { execPath } = process;\n\tvoid execPath;\n}\nglobalThis.execPath = ${SHELL};\n${start("execPath")}`,
});
const LOOP = rows({
	"a loop's execPath, used past it": `for (const { execPath } = process; ; ) {\n\tvoid execPath;\n\tbreak;\n}\nglobalThis.execPath = ${SHELL};\n${start("execPath")}`,
	"a loop's first of argv, used past it": `for (const [node] = process.argv; ; ) {\n\tvoid node;\n\tbreak;\n}\nglobalThis.node = ${SHELL};\n${start("node")}`,
});
const NESTED = rows({
	"the execPath of a pattern in process's": `process.env.execPath = ${SHELL};\nconst { env: { execPath } } = process;\n${start("execPath")}`,
	"the argv of a pattern in process's": `const { env: { argv } } = process;\n${start("argv[0]")}`,
});
const TYPES = rows({
	"a type's import of execPath": `import type { execPath } from "node:process";\nglobalThis.execPath = ${SHELL};\n${start("execPath")}`,
	"a type's import of process whole": `import type * as p from "node:process";\nglobalThis.p = { execPath: ${SHELL} };\n${start("p.execPath")}`,
});
const REFUSED: Rows = {
	...REBOUND,
	...LET,
	...LET_ALIAS,
	...LET_ARGV,
	...SHADOWED,
	...SHADOWED_LET,
	...UNREAD,
	...BOTH,
	...OWN_PROCESS,
	...OWN_GLOBAL,
	...OWN_PATTERN,
	...MEMBER,
	...PARAMETERS,
	...DEFAULTS,
	...DEFAULT_FIRST,
	...OUTSIDE,
	...OUTSIDE_PATH,
	...LOOP,
	...NESTED,
	...TYPES,
};

const PATTERNS = rows({
	"a const pattern's execPath": `const { execPath } = process;\n${start("execPath")}`,
	"a const pattern's execPath by another name": `const { execPath: node } = process;\n${start("node")}`,
	"a later const pattern's execPath": `const a = 1, { execPath } = process;\n${start("execPath")}\nvoid a;`,
	"a function's const pattern, used there": `export function f() {\n\tconst { execPath } = process;\n\t${start("execPath")}\n}`,
	"an imported execPath": `import { execPath } from "node:process";\n${start("execPath")}`,
	"a const pattern's execPath in a runner's call": `${KIT_EXEC}const { execPath } = process;\nexec(execPath, [${PLACED}]);`,
});
const PATTERN_ARGV = rows({
	"a const pattern's argv": `const { argv } = process;\n${start("argv[0]")}`,
	"the first of a const pattern's argv": `const { argv } = process;\nconst [node] = argv;\n${start("node")}`,
});
const BESIDE = rows({
	"a const pattern's execPath beside another name's default": `const { title = "x", execPath, exitCode = 1 } = process;\n${start("execPath")}\nvoid [title, exitCode];`,
	"the first of argv beside another place's default": `const [node, , mode = "x"] = process.argv;\n${start("node")}\nvoid mode;`,
});
const FIRST = rows({
	"a const pattern's first of argv": `const [node] = process.argv;\n${start("node")}`,
	"a const pattern's first of argv in process's": `const { argv: [node] } = process;\n${start("node")}`,
});
const ALIASES = rows({
	"a const of process": `const p = process;\n${start("p.execPath")}`,
	"an import of process whole": `import p from "node:process";\n${start("p.argv[0]")}`,
	"an import of process whole as a namespace": `import * as p from "node:process";\n${start("p.execPath")}`,
	"an import of process whole by its own name": `import process from "node:process";\n${start("process.execPath")}`,
	"a const named process of the global object's": `const process = globalThis.process;\n${start("process.execPath")}`,
	"process and one of its members in one import": `import process, { env } from "node:process";\n${start("process.execPath")}\nexport const ci = env.CI;`,
	"a const of argv": `const argv = process.argv;\n${start("argv[0]")}`,
});
const NAMED_TYPE = rows({
	"an import of process whole by the name type": `import type from "node:process";\n${start("type.execPath")}`,
});
const NAMED_TYPE_BESIDE = rows({
	"an import of process whole by the name type beside a member": `import type, { env } from "node:process";\n${start("type.execPath")}\nexport const ci = env.CI;`,
});
const GLOBAL = rows({
	"process's execPath": start("process.execPath"),
	"the global object's process": start("globalThis.process.execPath"),
	"process's execPath beside a function's own process": `export function f(process: { execPath: string }) {\n\treturn process.execPath;\n}\n${start("process.execPath")}`,
	"the global object's process beside a function's own": `export function f(process: { execPath: string }) {\n\treturn process.execPath;\n}\n${start("globalThis.process.execPath")}`,
	"a let of node's path, never written again": `let node = process.execPath;\n${start("node")}`,
	"a type's import beside process": `import type { ProcessEnv } from "node:process";\n${start("process.execPath")}\nexport type Env = ProcessEnv;`,
});
const READ: Rows = {
	...PATTERNS,
	...PATTERN_ARGV,
	...BESIDE,
	...FIRST,
	...ALIASES,
	...NAMED_TYPE,
	...NAMED_TYPE_BESIDE,
	...GLOBAL,
};

// Each rule on the names read as process, its argv or Node's own path, its text in lib/imports.ts
// and what replaces it in a copy, and the rows whose verdict the copy turns around.
const RULES: readonly (readonly [string, string, string, Rows, ...LibraryChange[]])[] = [
	["a const's pattern", 'keyword === "const" && declarator) {', "true) {", LET],
	["a name nothing else in the file binds", "sitesAt(at).length === 1;", "true;", SHADOWED],
	[
		"a use where the binding holds",
		"within(scopes.get(sitesAt(at)[0] ?? -1), at);",
		"true;",
		OUTSIDE,
	],
	[
		"the file's own name of the global object",
		'if (!spelled(tokens, tokens[k]?.value ?? "", k > start)) return -1;',
		"",
		OWN_GLOBAL,
	],
	[
		"the file's own process",
		'return name.value === "process" && !sitesAt(k).some((site) => within(reach(site), k));',
		'return name.value === "process";',
		OWN_PROCESS,
	],
	[
		"the global object's member by its own name",
		'if (k > start) return name.value === "process";',
		'if (k > start) return name.value === "process" || processNames.has(name.value);',
		MEMBER,
	],
	[
		"a pattern's own entries",
		" || openerBefore(tokens, at) !== open) continue;",
		") continue;",
		NESTED,
	],
	["a pattern's default", "if (reads && defaulted(at)) continue;", "", DEFAULTS],
	["the default of argv's first", "if (defaulted(open + 1)) continue;", "", DEFAULT_FIRST],
	["a loop's pattern", 'if (isPunct(tokens[openerBefore(tokens, open)], "(")) continue;', "", LOOP],
	["a type's import", 'if (type && !isPunct(tokens[start + 2], ",")) continue;', "", TYPES],
	["an import named type", " && start + 2 !== k - 1;", ";", NAMED_TYPE],
	[
		"an import named type beside a member",
		'if (type && !isPunct(tokens[start + 2], ",")) continue;',
		"if (type) continue;",
		NAMED_TYPE_BESIDE,
	],
	// The reader of process's members refuses a let of argv too, so this copy leaves that to the rule.
	[
		"a const of argv",
		'const constant = keyword === "const" && declarator;',
		"const constant = declarator;",
		LET_ARGV,
		{
			file: "tools/verify/lib/imports.ts",
			from: "if (written || !named) report(member, s);",
			to: "if (written) report(member, s);",
		},
	],
];

describe("a name for Node's own path", () => {
	it("refuses each name of process, of its argv or of its path that another binding may give another value, and reads a const's or an import's that is its name's only binding", {
		timeout: 120_000,
	}, async () => {
		expect(await checkedRows(repos, { ...REFUSED, ...READ })).toEqual(Object.keys(REFUSED));
	});

	it.for(RULES)("mutations: %s", { timeout: 120_000 }, ([, from, to, turned, ...others]) => {
		const all = { ...REFUSED, ...READ };
		for (const other of others) {
			const copy = scannerCopy(copies, other.from, other.to);
			expect(scannedRows(all, copy)).toEqual(Object.keys(REFUSED));
		}
		const copied = scannedRows(all, scannerCopy(copies, from, to, ...others));
		expect(Object.keys(all).filter((row) => copied.includes(row) !== row in REFUSED)).toEqual(
			Object.keys(all).filter((row) => row in turned),
		);
	});
});
