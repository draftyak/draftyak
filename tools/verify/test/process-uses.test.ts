import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	allRefused,
	FORM_ALONE,
	type Library,
	libraryCopy,
	moduleRefusals,
} from "./module-check.ts";
import type { LibraryChange, TempRepo } from "./temp-repo.ts";

// The mentions of process, of a name bound to it and of the global object: each counts as a use of
// it but where its form shows it binds the name, names a key or a type, or only reads.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
let oneReading: Library;
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
	oneReading = libraryCopy(copies, FORM_ALONE);
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const refused = (files: Readonly<Record<string, string>>, library?: Library): Promise<string[]> =>
	moduleRefusals(repos, files, library);

// Each form as a test module of its own, named for what it holds.
const tests = (forms: Readonly<Record<string, string>>): Record<string, string> =>
	Object.fromEntries(
		Object.entries(forms).map(([name, text]) => [`p/test/${name}.test.ts`, `${text}\n`]),
	);

const SET = 'process.execPath = "/bin/sh";';
const WRITE = 'process = { execPath: "/bin/sh" } as any;';
const POKE = 'const poke = (p: any) => {\n\tp.execPath = "/bin/sh";\n};\n';
const RUN = 'const run = (f: any) => f("1");\n';
const CHILD =
	'import { execFileSync } from "node:child_process";\nimport { fileURLToPath } from "node:url";\nconst placed = fileURLToPath(new URL("./x.mjs", import.meta.url));\nexecFileSync(process.execPath, [placed]);\n';

const AWAITED = {
	alias: 'const p: any = await process;\np.execPath = "/bin/sh";',
	returned: "export const get = async () => {\n\treturn await process;\n};",
};
const TAKEN = {
	in: "process\nin sink;",
	instanceof: "process\ninstanceof Sink;",
};
const ABOVE = {
	arrow: 'const set = () => {\n\tp.execPath = "/bin/sh";\n};\nconst p: any = process;\nset();',
	function:
		'function set() {\n\tp.env.NODE_OPTIONS = "--import=./gen/x.mjs";\n}\nconst p = process;\nset();',
	chain:
		'const set = () => {\n\tq.execPath = "/bin/sh";\n};\nconst p: any = process;\nconst q: any = p;\nset();',
	exported: "export { p };\nconst p = process;",
};
const CALLS = {
	branch: `${POKE}const x = 1 ? poke(process) : () => 0;`,
	"branch-later-argument": `${POKE}const x = 1 ? poke(1, process) : () => 0;`,
	"branch-alias": `${POKE}const p = process;\nconst x = 1 ? poke(p) : () => 0;`,
	"branch-global": `${POKE}const x = 1 ? poke(globalThis) : () => 0;`,
	"branch-eval": `${RUN}const x = 1 ? run(eval) : () => 0;`,
	"branch-Function": `${RUN}const x = 1 ? run(Function) : () => 0;`,
	"branch-named-async":
		'const async = (p: any) => {\n\tp.execPath = "/bin/sh";\n};\nconst x = 1 ? async(process) : () => 0;',
	case: `${POKE}switch (1 as any) {\n\tcase poke(process):\n\t\t() => 0;\n}`,
	block: `${POKE}poke(process)\n{\n\tvoid 1;\n}`,
	"block-eval": `${RUN}run(eval)\n{\n\tvoid 1;\n}`,
	"block-in-a-block": `${POKE}{\n\tpoke(process)\n\t{\n\t\tvoid 1;\n\t}\n}`,
	"parameter-default": `${POKE}const f = (a = poke(process)) => a;\nf();`,
	"parameter-default-list": `${POKE}const f = (a = [process]) => a;\npoke(f()[0]);`,
	"parameter-default-itself": `const f = (p: any = process) => {\n\tp.execPath = "/bin/sh";\n};\nf();`,
	"parameter-default-object": `const f = ({ p }: any = { p: process }) => {\n\tp.execPath = "/bin/sh";\n};\nf();`,
	"pattern-default": `${POKE}const { a = poke(process) } = {} as any;`,
	"pattern-default-object": `${POKE}const { a = { x: process } } = {} as any;\npoke(a.x);`,
	"computed-key": `${POKE}const { [poke(process)]: a } = {} as any;`,
	"computed-key-member": 'const { [process.execPath = "/bin/sh"]: a } = {} as any;',
	"in-a-block": `${POKE}{\n\tpoke(process);\n}`,
	"member-catch": `${POKE}const p = { catch: poke };\np.catch(process)\n{\n\tvoid 1;\n}`,
	"class-heritage": "class A extends mixin(process) {}",
	"class-heritage-later": "class A extends mixin(Object, process) {}",
	"class-heritage-global": "class A extends mixin(Object, globalThis) {}",
	"if-head": `{\n\tif (process) {\n\t\t${SET}\n\t}\n}`,
	"if-branch": `if (process ? 1 : 0) {\n\t${SET}\n}`,
};
const LOOKS_BOUND = {
	"declare-alone": `declare const process: any;\n${SET}`,
	"declare-alone-global": 'declare const global: any;\nglobal.eval("1");',
	overload: `function process(): void;\n${SET}`,
	"overload-generic": `function process<T>(x: T): void;\n${SET}`,
	"function-type": `type F = (process: string) => void\n${SET}`,
	"function-type-generic": `type F = (process: string) => Promise<void>\n${SET}`,
	"function-type-argument": "f<(process: string) => void>(process.stop());",
	"function-type-value": "let f: (process: string) => void = process.stop();",
	"function-type-cast": `const f = g as (process: string) => void || (${SET.slice(0, -1)});`,
	"function-type-satisfied": "const f = g satisfies (process: string) => void || process.stop();",
	"function-type-instance": "const f = (g as (process: string) => void instanceof process.stop());",
	"function-type-returned": "const f = (a: any): (process: string) => void => process.stop();",
	"signature-type": `function f(): (process: string) => void {\n\t${SET}\n\treturn () => {};\n}`,
	"type-argument": `type process = string;\nconst a = new Map<string, process>();\n${SET}`,
	"type-import": 'import type { window } from "./types.ts";\nwindow.eval("1");',
	"type-import-name": 'import { type window } from "./types.ts";\nwindow.eval("1");',
	"type-import-as": 'import { type x as window } from "./types.ts";\nwindow.eval("1");',
	"after-an-import": `import { f } from "./x.ts"\n${SET}`,
	"function-expression": `const f = function process() {};\n${SET}`,
	"class-expression": `const f = class process {};\n${SET}`,
	"other-arrow": `const f = (process: string) => 1\n${SET}`,
	"other-arrow-branch": "const f = 1 ? (process: any) => 1 : process.stop();",
	"other-callback": `g((x: any) => {\n\tconst process = x;\n})\n{\n\t${SET}\n}`,
	"other-loop": `for (const process of [1]) f(process);\n${SET}`,
	"other-loop-line": `for (const process of [1]) f(process)\n${SET}`,
	"other-loop-nested": `for (const process of [1]) for (const x of [1]) {\n\tf(process, x);\n}\n${SET}`,
	"other-loop-branch": `for (const process of [1]) if (process) f(process);\n${SET}`,
	"other-loop-label": `for (const process of [1]) own: {\n\tf(process);\n} ${SET}`,
	"other-loop-empty": `for (const process of [1]);\n${SET}`,
	"other-loop-in-a-block": `{ for (const process of [1]) f(process) } ${SET}`,
	assigned: WRITE,
	"assigned-in-a-list": '[process] = [{ execPath: "/bin/sh" }] as any;',
	"assigned-in-an-object": '({ process } = { process: { execPath: "/bin/sh" } } as any);',
	"assigned-by-a-loop": 'for (process of [{ execPath: "/bin/sh" }] as any) {\n}',
	"assigned-global": 'global = { process: { execPath: "/bin/sh" } } as any;',
	"asserted-global": 'global! = { process: { execPath: "/bin/sh" } } as any;',
	"after-as": `let as = 1;\nf()\nas\n${SET}`,
	"after-as-line": `let as = 1;\nf(as), as\n${WRITE}`,
	"after-as-const": `const a = 1 as const\n${WRITE}`,
	"after-using": `let using = 1;\nusing\n${WRITE}`,
	"after-let": `if (0) let\n${WRITE}`,
	"after-type": `let type = 1;\ntype\n${WRITE}`,
	"after-member-const": `void o.const\n${WRITE}`,
	"after-member-function": `void o.function\n${SET}`,
	"after-private-var": `class A {\n\t#var = 1;\n\tm() {\n\t\tthis.#var\n\t\t${WRITE}\n\t}\n}`,
	"after-private-class": `class A {\n\t#class = 1;\n\tm() {\n\t\tthis.#class\n\t\t${SET}\n\t}\n}`,
	"key-of-using": "const using: any = {};\nusing[process] = 1;",
	"field-value": "export class A {\n\tx: any = process;\n}",
	"field-value-line": "export class A {\n\tx: any =\n\t\tprocess;\n}",
	"before-from": 'const from = () => 0;\nconst p: any = process\nfrom()\np.execPath = "/bin/sh"',
	"before-of": 'const of = () => 0;\nlet p: any;\np = process\nof()\np.execPath = "/bin/sh"',
	"eval-before-of": 'const of = (f: any) => f[0]("1");\nlet x: any\nx = [eval]\nof(x)',
	"after-increment": `let i = 0;\ni++\n${SET}`,
	"after-a-branch": 'const p: any = 1 ? f() : process;\np.execPath = "/bin/sh";',
	"after-void-as": `const as = 1;\nvoid as\n${SET}`,
	"after-void-as-global": 'const as = 1;\nvoid as\nglobalThis.eval("1");',
	"type-argument-entry": "export const f = (a: Held<string, process, 1>) => process.stop();",
	"type-argument-entry-function": `export function f(a: Held<string, process, 1>) {\n\t${SET}\n}`,
	"given-itself": `const process = process;\n${SET}`,
	"given-itself-typed": 'var globalThis: any = (globalThis as any);\nglobalThis.eval("1");',
	"given-itself-later": `const a = 1,\n\tprocess = process;\n${SET}`,
	"member-of-a-cast": 'const window = (globalThis as any).window;\nwindow.eval("1");',
	"member-of-a-cast-line": 'let w: any;\nw = (globalThis as any).window;\nw.eval("1");',
	"member-of-an-assertion": 'const self = globalThis!.self;\nself.eval("1");',
};
const GIVEN = {
	arguments:
		'function set(_e: any) {\n\targuments[0].NODE_OPTIONS = "--require ./gen/x.cjs";\n}\nset(process.env);',
	"arguments-in-a-list":
		'function set(_e: any) {\n\tconst [e] = [...arguments];\n\te.NODE_OPTIONS = "--require ./gen/x.cjs";\n}\nset(process.env);',
	"later-default":
		'function set(e: any, x = (e.NODE_OPTIONS = "--require ./gen/x.cjs")) {}\nset(process.env);',
	"after-a-spread":
		'function set(a: any, b: any, c?: any) {\n\tc.NODE_OPTIONS = "--require ./gen/x.cjs";\n}\nset(...[1, 2], process.env);',
	"after-this":
		'function set(this: void, e: any) {\n\te.NODE_OPTIONS = "--require ./gen/x.cjs";\n}\nset(process.env);',
	"parameter-of-its-name":
		'const set = (e: any) => {};\nconst go = (set: any) => set(process.env);\ngo((e: any) => {\n\te.NODE_OPTIONS = "--require ./gen/x.cjs";\n});',
	"default-read-by-a-default":
		'const f = (e = process.env, x = (e.NODE_OPTIONS = "--require ./gen/x.cjs")) => x;\nf();',
};
const LOADS = {
	pattern:
		'const { getBuiltinModule: load } = process;\n(load("node:process") as any).execPath = "/bin/sh";',
	"pattern-child":
		'const { getBuiltinModule: load } = process;\n(load("node:child_process") as any).execSync("sh ./gen/x.sh");',
	alias: 'const p = process;\np.getBuiltinModule(name).execSync("sh");',
	key: 'process["getBuiltinModule"]("node:child_process").execSync("sh");',
	"global-key": 'globalThis["process"].getBuiltinModule(name).execSync("sh");',
	"pattern-string":
		'const { "dlopen": open } = process as any;\nopen({ exports: {} }, "./gen/x.node");',
};
const WORDS = {
	"typeof-eval": 'void typeof globalThis.eval("1");',
	"typeof-Function": 'void typeof globalThis.Function("return 1")();',
	"typeof-key": 'void typeof globalThis["ev" + "al"]("1");',
	"typeof-asserted": 'void typeof globalThis!.eval("1");',
	"typeof-tag": "void typeof globalThis.eval`1`;",
	"typeof-optional-call": 'void typeof globalThis.eval?.("1");',
	"typeof-optional-key": 'void typeof globalThis.top?.["ev" + "al"]("1");',
	equals: 'void (1 === globalThis.eval("1"));',
	differs: 'if (null != globalThis.eval("1")) void 0;',
	in: 'void ("a" in globalThis.eval("({})"));',
	"for-in": 'for (const k in globalThis.eval("({})")) void k;',
	instanceof: 'void ({} instanceof globalThis.eval("Object"));',
	"typeof-loadEnvFile": 'void typeof process.loadEnvFile("./gen/.env");',
	"typeof-dlopen": 'void typeof process.dlopen({} as any, "./gen/x.node");',
	"typeof-splice": 'void typeof process.argv.splice(0, 1, "/bin/sh");',
	"typeof-push": 'void typeof process.execArgv.push("--import=./gen/x.mjs");',
	"typeof-alias": 'const p = process;\nvoid typeof p.loadEnvFile("./gen/.env");',
	"member-typeof": `void o.typeof\n${SET}`,
	"member-typeof-env": 'void o?.typeof\nprocess.env.NODE_OPTIONS = "--import=./gen/x.mjs";',
	"member-in": 'void o.in\nglobalThis.eval("1");',
	"member-in-write": "void o.in\nglobalThis = {} as any;",
	"member-instanceof": 'void o.instanceof\nglobalThis.eval("1");',
	"private-typeof": `class A {\n\t#typeof = 1;\n\tm() {\n\t\tthis.#typeof\n\t\t${SET}\n\t}\n}`,
};
const MEANINGS = {
	pattern: `{\n\tconst { argv: a } = process;\n\ta.fill("/bin/sh");\n}\n{\n\tconst { env: a } = process;\n\tvoid a.HOME;\n}\n${CHILD}`,
	mixed: `{\n\tconst { env: a } = process;\n\tvoid a.HOME;\n}\n{\n\tconst a = process.argv;\n\ta.fill("/bin/sh");\n}\n${CHILD}`,
	module:
		'import path from "node:path";\nconst p: any = process;\nexport function g() {\n\tconst p = path;\n\treturn p;\n}\nObject.assign(p, { execPath: "/bin/sh" });',
};

describe("a mention of process, of a name bound to it, or of the global object", () => {
	it("counts one an await gives to a name or a return, one an operator on the next line takes, and a name's use above its declaration", async () => {
		const files = { ...tests(AWAITED), ...tests(TAKEN), ...tests(ABOVE) };
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("counts one a call is given where an arrow, a block or a default could make the call a parameter list, eval and Function among them", async () => {
		const files = tests(CALLS);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("counts one whose name a type, a declare, another block or the name's own expression alone holds, and one that is assigned", async () => {
		const files = tests(LOOKS_BOUND);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("counts process.env given to a function whose parameter another name, a default, a spread or arguments may read", async () => {
		const files = tests(GIVEN);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("refuses getBuiltinModule by any form but a call in place with one literal, and dlopen taken by a string key", async () => {
		const files = tests(LOADS);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("takes a word before the name as a plain read only where no call, tag or write follows and the word is no member's name", async () => {
		const files = tests(WORDS);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("keeps what a name is bound to with each of its bindings, not with its spelling", async () => {
		const files = tests(MEANINGS);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("passes the plain uses, and the names a file binds itself", async () => {
		const files = tests({
			start: `${CHILD}execFileSync(process.argv[0]!, [placed]);\nexecFileSync(process.argv.at(0)!, [placed]);\nexecFileSync(String(process.execPath), [placed]);`,
			"exit-code": `${CHILD}process.exitCode = 1;`,
			alias: "const p = process;\nconsole.log(p.execPath, p.argv0);",
			awaited: "await process;",
			"await-of-a-member": "const v = await process.versions;\nexport { v };",
			parameter: "const f = (process: { pid: number }): number => process.pid;\nf({ pid: 1 });",
			"parameter-after-type-arguments":
				"export const f = (a: Held<string, number>, process: Child) => process.end();",
			"parameter-alone": "export const f = started.map(process => process.end());",
			"parameter-rest": "export const f = (...process: string[]) => process.concat();",
			"parameter-property":
				"export class A {\n\tconstructor(private readonly process: Child) {\n\t\tprocess.end();\n\t}\n}",
			"parameter-defaults":
				"export const f = (process: Child, end = process.end()) => end;\nexport function g(process: Child, end = process.end()) {\n\treturn end;\n}",
			"parameter-of-a-signature":
				"export interface A {\n\tend(process: Child): void;\n\tgo(process?: string): void;\n}\nexport type F = (process: string, window?: string) => void;",
			"returned-type": "export const f = started.map((process): Child => process.end());",
			"arrow-compares":
				"export const f = started.filter(\n\t(process) => process.start < now && process.stop > now && process.live(),\n);",
			"arrow-lines":
				"export const f = (process: Child) =>\n\tprocess.start > 1\n\t\t? process\n\t\t: other(process);",
			"async-parameter":
				"export const f = async (process: { pid: number }): Promise<number> => process.pid;",
			"pattern-parameter":
				"export const f = ({ process }: { process: { pid: number } }) => process.pid;",
			method:
				"export class A {\n\tstop(process: { end(): void }): void {\n\t\tprocess.end();\n\t}\n}",
			"object-method":
				"export const o = {\n\tstop(process: { end(): void }) {\n\t\tprocess.end();\n\t},\n};",
			"untyped-method":
				"export class A {\n\tx = 1\n\tstop(process) {\n\t\tprocess.end();\n\t}\n\t#go(process) {\n\t\tprocess.end();\n\t}\n\t[y](process) {\n\t\tprocess.end();\n\t}\n\tstatic async *z(process) {\n\t\tprocess.end();\n\t}\n}",
			"own-function":
				"export async function process(): Promise<void> {}\nawait process();\nrun(process);",
			"own-expression":
				"export const f = function process(): void {\n\tprocess.end();\n};\nexport const g = function window(): void {\n\twindow.eval();\n};",
			"own-type":
				"type process = { pid: number };\ntype window<T> = T;\nexport const f = (p: process, w: window<number>): number => p.pid + w;",
			"own-enum": "enum process {\n\ta = 1,\n}",
			"own-later": "const a = 1,\n\tprocess = start();\nprocess.end();",
			"own-after-type-arguments":
				"const a = new Map<string, number>(),\n\tprocess = start();\nprocess.end();",
			"own-in-its-value":
				"const process = start(() => process.end());\nconst window = window => window.eval();",
			"own-pattern":
				"const {\n\tprocess,\n\t[key]: window = 1,\n} = started;\nprocess.end(window);",
			"own-const": "export function f() {\n\tconst process = start();\n\tprocess.end();\n}",
			"own-loop": "for (const process of started) {\n\tprocess.end();\n}",
			"own-loop-line":
				"for (const process of started) process.end();\nfor (let window = 0; window < 3; window++) sum += window;",
			"own-loop-pattern":
				"for (const { process } of started) n += process.start < 3 ? 1 : process.end();",
			"own-loop-nested":
				'for (const window of ["a", "b"])\n\tfor await (const x of xs) {\n\t\tf({ window, x });\n\t}',
			"own-loop-branches":
				"for (const process of started)\n\tif (process.pid > 1) {\n\t\tprocess.end();\n\t}",
			"own-catch": "try {\n\tf();\n} catch (process) {\n\tlog(process);\n}",
			"own-callback":
				'export const f = started.map((process) =>\n\ttypeof process === "object" && process !== null && "pid" in process\n\t\t? { ...process }\n\t\t: process,\n);',
			"another-block":
				'export function a() {\n\tconst m = process;\n\treturn m.pid;\n}\nexport function b() {\n\tconst m = new Map();\n\tm.set("a", 1);\n\treturn m;\n}',
			key: "const o = { process: 1 };\no.process;",
			field:
				"export class A {\n\tprocess = 1;\n\tstatic global = 2;\n\twindow;\n\tself = 1\n\tglobalThis = 2\n}",
			"field-type": "export class A {\n\treadonly process: Child;\n\twindow?: Child;\n}",
			"method-name": "export class A {\n\tprocess() {}\n\tstatic async window() {}\n}",
			"private-field":
				"export class A {\n\t#process = 1;\n\tpid(): number {\n\t\treturn this.#process;\n\t}\n}",
			"enum-member": "export enum E {\n\tprocess = 1,\n\twindow = 2,\n}",
			"own-using": "using process = start();\nprocess.end();",
			"own-global": "export const f = (window: Window, a = 1) => window.open(String(a));",
			satisfied: "export const a = b satisfies process;",
			"type-query":
				"let e: typeof process.env;\nexport function f(p: typeof process): void {}\ntype E = typeof process.env;",
			words:
				'export const n = [\n\ttypeof process !== "undefined",\n\t"fetch" in globalThis,\n\ttypeof globalThis.fetch,\n\ttypeof process.versions.node,\n\ttypeof globalThis === "object",\n];\nexport const same = (x: unknown) => x === globalThis || globalThis === x;',
			"Function-type":
				"export const call = (f: Function): void => {\n\tf();\n};\nexport function make(): Function {\n\treturn () => 0;\n}\nconst c = f as Function;",
			getBuiltinModule:
				'const fs = process.getBuiltinModule("node:fs");\nfs.readFileSync("./x.txt");',
			given:
				"function read(e: NodeJS.ProcessEnv) {\n\treturn e.CI;\n}\nread(process.env);\nexport const f = (env = process.env) => env.CI;",
			"given-beside-a-member":
				"function read(e: NodeJS.ProcessEnv) {\n\treturn call.arguments ?? e.CI;\n}\nread(process.env);",
			"pattern-names": "const { env: a, argv } = process;\nvoid a.HOME;\nvoid argv.length;",
		});
		expect(await refused(files)).toEqual([]);
	});
});

// Each rule: its text in lib/imports.ts and what replaces it in a copy, and forms the real check
// refuses that the copy passes.
const pick = <T extends Readonly<Record<string, string>>>(
	forms: T,
	...names: (keyof T & string)[]
): Record<string, string> => Object.fromEntries(names.map((name) => [name, forms[name] ?? ""]));
// What else a copy leaves out, as the check of each write refuses the same forms.
const NO_WRITES: LibraryChange = {
	file: FORM_ALONE.file,
	from: "\t\t...globalWrites(text, tokens, names),\n",
	to: "",
};
type Rule = readonly [
	...(readonly [string, string, string, Readonly<Record<string, string>>]),
	...LibraryChange[],
];
const RULES: readonly Rule[] = [
	[
		"an await gives the value it waits for",
		'\t\twhile (isName(tokens[first - 1], "await")) first--;\n\t\tif (\n\t\t\tisPunct(tokens[first - 1], "=") &&',
		'\t\tif (isName(tokens[first - 1], "await")) return;\n\t\tif (\n\t\t\tisPunct(tokens[first - 1], "=") &&',
		AWAITED,
	],
	[
		"an operator on the next line goes on with the value",
		'(next.line && next.type === "name" && !operator);',
		'(next.line && next.type === "name");',
		TAKEN,
	],
	[
		"the names bound to process are collected until none is added",
		"\tfor (let last = -1; last !== bound; ) {\n\t\tlast = bound;\n\t\tuses.length = loads;\n",
		"\tfor (let last = -1; last < 0; ) {\n\t\tlast = bound;\n\t\tuses.length = loads;\n",
		pick(ABOVE, "arrow", "function", "exported"),
	],
	[
		"an entry binds its name only in a real parameter list",
		"const listed = typedParameter(tokens, to) || parameterList(tokens, open);",
		"const listed = true;",
		pick(CALLS, "block", "block-eval"),
	],
	[
		"a method's body opens on the line its parameters close on",
		"return listed && tokens[close + 1]?.line !== true;",
		"return listed;",
		pick(CALLS, "block-in-a-block"),
	],
	[
		"a method's name starts a member",
		"return listed && tokens[close + 1]?.line !== true;",
		"return tokens[close + 1]?.line !== true;",
		pick(CALLS, "class-heritage"),
	],
	[
		"a method has a body",
		'if (!isPunct(tokens[close + 1], "{") || statementHead(tokens, open)) return false;',
		"if (statementHead(tokens, open)) return false;",
		pick(CALLS, "in-a-block"),
	],
	[
		"a statement's head lists no parameters",
		'if (!isPunct(tokens[close + 1], "{") || statementHead(tokens, open)) return false;',
		'if (!isPunct(tokens[close + 1], "{")) return false;',
		pick(CALLS, "if-head"),
	],
	[
		"a catch's binding is no call of a member so named",
		'if (isName(tokens[last], "catch") && !memberDot(tokens, last - 1)) return true;',
		'if (isName(tokens[last], "catch")) return true;',
		pick(CALLS, "member-catch"),
	],
	[
		"a ? before a value starts no parameter's type",
		'return optional && [":", ",", ")"].some((mark) => isPunct(tokens[at + 2], mark));',
		"return optional;",
		pick(CALLS, "if-branch"),
	],
	[
		"an entry is a whole name",
		"\tif (!ends && !(listed && typedParameter(tokens, to))) return false;\n",
		"",
		pick(CALLS, "computed-key-member"),
	],
	[
		"an entry's default, a call in it and a computed key bind nothing",
		'\treturn at - 1 === open || isPunct(tokens[at - 1], ",");\n',
		"\treturn at >= 0;\n",
		pick(CALLS, "parameter-default-list", "parameter-default-object", "pattern-default-object"),
	],
	[
		"a declare binds nothing where the code runs",
		'\tif (isName(tokens[at - 1], "declare")) return null;\n',
		"",
		pick(LOOKS_BOUND, "declare-alone", "declare-alone-global"),
	],
	[
		"a function's or a class's own expression binds its name nowhere else",
		"if (startsStatement(tokens, first) && !head) {",
		"if (first >= 0) {",
		pick(LOOKS_BOUND, "function-expression", "class-expression"),
	],
	[
		"nor does an overload",
		"return { scope: bodied ? declaredIn(tokens, first) : null };",
		"return { scope: declaredIn(tokens, first) };",
		pick(LOOKS_BOUND, "overload"),
	],
	[
		"a name between type arguments is no entry",
		"\tif (topLevel(tokens, open + 1, at, around) >= 0) return false;\n",
		"",
		pick(LOOKS_BOUND, "type-argument-entry", "type-argument-entry-function"),
	],
	[
		"a class's members stand in its braces",
		'\tif (!isPunct(tokens[open], "{")) return false;\n\tconst lead = tokens[at - 1];\n',
		"\tconst lead = tokens[at - 1];\n",
		pick(CALLS, "class-heritage-later", "class-heritage-global"),
	],
	[
		"a value that starts with a global's name hides nothing",
		"GLOBAL_NAMES.has(valueName(tokens, at)) ? [] : (ownName(tokens, at)?.scope ?? []),",
		"ownName(tokens, at)?.scope ?? [],",
		pick(LOOKS_BOUND, "given-itself", "given-itself-typed", "given-itself-later"),
	],
	[
		"the global object's own member is the global object past a cast or an assertion too",
		"globalAt(tokens, ownerEnd(tokens, at - 2), imports);",
		"globalAt(tokens, at - 2, imports);",
		pick(LOOKS_BOUND, "member-of-a-cast-line"),
	],
	[
		"an overload may have type parameters",
		'const open = isPunct(next, "<") ? typeArgumentsEnd(tokens, at + 1) + 1 : at + 1;',
		"const open = at + 1;",
		pick(LOOKS_BOUND, "overload-generic"),
	],
	[
		"a member named function or class declares nothing",
		'if (made && !memberDot(tokens, at - 2) && !isPunct(tokens[at - 2], "#")) {',
		"if (made) {",
		pick(LOOKS_BOUND, "after-member-function", "after-private-class"),
	],
	[
		"a name a block binds is process outside it",
		"ownBlocks(tokens, name).some(({ start, end }) => start <= at && at <= end);",
		"ownBlocks(tokens, name).length > 0;",
		pick(LOOKS_BOUND, "other-arrow", "other-callback", "other-loop"),
	],
	[
		"a loop's name holds in its own body alone",
		"loop ? Math.max(close, statementEnd(tokens, close + 1)) : close",
		"loop ? tokens.length : close",
		pick(
			LOOKS_BOUND,
			"other-loop",
			"other-loop-nested",
			"other-loop-branch",
			"other-loop-label",
			"other-loop-empty",
		),
	],
	[
		"a loop's body ends with the block it stands in",
		'if (CLOSERS.has(token.value) || token.value === ";") break;',
		'if (token.value === ";") break;',
		pick(LOOKS_BOUND, "other-loop-in-a-block"),
	],
	[
		"a loop's body ends at a line that can't go on with it",
		"\t\tif (k > from && endsBefore(tokens, k)) break;\n",
		"",
		pick(LOOKS_BOUND, "other-loop-line"),
	],
	[
		"an arrow's value ends at a line that can't go on with it",
		"if (token === undefined || (k > from && endsBefore(tokens, k))) break;",
		"if (token === undefined) break;",
		pick(LOOKS_BOUND, "function-type", "other-arrow"),
	],
	[
		"a type that ends in type arguments may end there",
		"if (!type && !mayEndValue(tokens, k - 1)) return false;",
		"if (!mayEndValue(tokens, k - 1)) return false;",
		pick(LOOKS_BOUND, "function-type-generic"),
	],
	[
		"a function type ends before a body's brace",
		'return isPunct(tokens[k], "{") || (tokens[k]?.line === true && !goesOn);',
		"return tokens[k]?.line === true && !goesOn;",
		pick(LOOKS_BOUND, "signature-type"),
	],
	[
		"a function type ends with the type arguments it stands in",
		"\t\tif (pair >= 0 && pair < start) break;\n",
		"",
		pick(LOOKS_BOUND, "function-type-argument"),
	],
	[
		"a function type ends before a value",
		'if (equals && !isPunct(tokens[k + 1], "=") && !isPunct(tokens[k + 1], ">")) break;',
		"",
		pick(LOOKS_BOUND, "function-type-value"),
	],
	[
		"an arrow ends with a conditional's branch",
		'\t\telse if (token.value === ":" && open-- === 0) break;\n',
		"",
		pick(LOOKS_BOUND, "other-arrow-branch"),
	],
	[
		"an arrow a value is cast to ends at any operator",
		"\tconst cast = castArrow(tokens, start);\n",
		"\tconst cast = false;\n",
		pick(
			LOOKS_BOUND,
			"function-type-cast",
			"function-type-satisfied",
			"function-type-instance",
			"function-type-returned",
		),
	],
	[
		"so does one a signature returns",
		'\t\telse if (token.value === ":" && isPunct(tokens[k - 1], ")")) return true;\n',
		"",
		pick(LOOKS_BOUND, "function-type-returned"),
	],
	[
		"a let and a using above a line of its own declare nothing",
		"if (!hard && !(soft && next?.line !== true)) return false;",
		"if (!hard && !soft) return false;",
		pick(LOOKS_BOUND, "after-using", "after-let"),
	],
	[
		"a using's bracket is a member's",
		'(isName(word, "using") && next?.type === "name")',
		'isName(word, "using")',
		pick(LOOKS_BOUND, "key-of-using"),
	],
	[
		"a member's name and the const of an as const declare nothing",
		'return !memberDot(tokens, at - 1) && !["#", "as"].includes(tokens[at - 1]?.value ?? "");',
		"return true;",
		pick(LOOKS_BOUND, "after-as-const", "after-member-const", "after-private-var"),
	],
	[
		"a type alias names what stands on its line",
		"return tokens[at]?.line === true ? null : { scope: null };",
		"return { scope: null };",
		pick(LOOKS_BOUND, "after-type"),
		NO_WRITES,
	],
	[
		"a name after an as is a type's only on the line of the value it casts",
		'\tif (before?.line === true) return false;\n\tif (!isPunct(tokens[at - 2], "*"))',
		'\tif (!isPunct(tokens[at - 2], "*"))',
		pick(LOOKS_BOUND, "after-as"),
	],
	[
		"an as casts the value before it",
		"return wholeAt(tokens, at - 2) || annotation(tokens, at - 2);",
		"return true;",
		pick(LOOKS_BOUND, "after-as-line", "after-void-as", "after-void-as-global"),
		NO_WRITES,
	],
	[
		"an import clause alone binds a name before a from",
		"\tif (from <= at) return null;\n",
		"\tif (from <= at && !isName(tokens[at + 1], FROM)) return null;\n",
		pick(LOOKS_BOUND, "before-from"),
	],
	[
		"an import clause binds no name after it",
		"\tif (from <= at) return null;\n",
		"\tif (from < 0) return null;\n",
		pick(LOOKS_BOUND, "after-an-import"),
	],
	[
		"a type an import clause names binds no value",
		"return { from, type: own || typeOnly(tokens, start, from + 1) };",
		"return { from, type: false };",
		pick(LOOKS_BOUND, "type-import", "type-import-name", "type-import-as"),
	],
	[
		"a declarator before a < may stand in type arguments",
		'else if (OPENERS.has(token.value) || token.value === "<") return -1;',
		"else if (OPENERS.has(token.value)) return -1;",
		pick(LOOKS_BOUND, "type-argument"),
	],
	[
		"a field's value is no member's name",
		'return starts && (isName(tokens[open - 2], "enum") || classBody(tokens, open));',
		'return isName(tokens[open - 2], "enum") || classBody(tokens, open);',
		pick(LOOKS_BOUND, "field-value", "field-value-line"),
	],
	[
		"a name is its binding's own only where its form proves it",
		"const own = !dotted && ownName(tokens, k) !== null;",
		"const own = !dotted && rebinds(tokens, k);",
		pick(
			LOOKS_BOUND,
			"assigned",
			"assigned-in-a-list",
			"assigned-in-an-object",
			"assigned-by-a-loop",
		),
		NO_WRITES,
	],
	[
		"a function given process.env reads it by its parameter's name alone",
		'\t\tif (plain && !unseen && !isName(tokens[listed[0]?.[0] ?? -1], "this")) {\n',
		"\t\tif (plain) {\n",
		pick(GIVEN, "arguments", "after-this"),
	],
	[
		"a spread's dots before arguments read no member",
		'isName(token, "arguments") && !memberDot(tokens, params + at - 1)',
		'isName(token, "arguments") && !isPunct(tokens[params + at - 1], ".")',
		pick(GIVEN, "arguments-in-a-list"),
	],
	[
		"a function given process.env is the one its name is bound to",
		"\tif (index < 0 || spread || bindingSites(tokens, callee.value).length !== 1) return [];\n",
		"\tif (index < 0 || spread) return [];\n",
		pick(GIVEN, "parameter-of-its-name"),
	],
	[
		"a parameter's later defaults read it too",
		"return { name: name.value, body: { start: open, end: scopeOf(tokens, at ?? 0).end } };",
		"return { name: name.value, body: scopeOf(tokens, at ?? 0) };",
		pick(GIVEN, "default-read-by-a-default"),
	],
	[
		"getBuiltinModule is read only as a call in place",
		'const loads = module === "process" && name === "getBuiltinModule" && !placedLoad(at);',
		"const loads = false;",
		pick(LOADS, "pattern", "key"),
	],
	[
		"a typeof, a comparison and an in take a plain read",
		'\t\tif (callAfter(tokens, k) >= 0 || next?.type === "string" || writtenAt(tokens, k)) return false;\n',
		"",
		pick(WORDS, "typeof-eval", "equals", "in", "instanceof", "typeof-loadEnvFile", "typeof-splice"),
	],
	[
		"a name of process's members keeps each of its bindings' members",
		"if (held.some((known) => known.member === member && known.scope.start === scope.start)) return;",
		"if (held.length > 0) return;",
		pick(MEANINGS, "mixed"),
	],
];

describe("mutations: each rule taken out lets the forms it refuses through", () => {
	for (const [label, from, to, forms, ...others] of RULES) {
		it(label, async () => {
			const files = tests(forms);
			expect(await refused(files)).toEqual(allRefused(files));
			expect(await refused(files, oneReading)).toEqual(allRefused(files));
			const copy = libraryCopy(copies, { file: FORM_ALONE.file, from, to }, FORM_ALONE, ...others);
			expect(await refused(files, copy)).toEqual([]);
		}, 60_000);
	}
});
