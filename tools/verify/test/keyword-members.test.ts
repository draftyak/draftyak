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

// A member named with a keyword declares nothing, starts no class and catches nothing, so process
// stays process beside it and in it.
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

// Each form as a test module of its own, whose export makes it an ES module, named for what it holds.
const tests = (forms: Readonly<Record<string, string>>): Record<string, string> =>
	Object.fromEntries(
		Object.entries(forms).map(([name, text]) => [
			`p/test/${name}.test.ts`,
			`${text}\nexport {};\n`,
		]),
	);
const pick = <T extends Readonly<Record<string, string>>>(
	forms: T,
	...names: (keyof T & string)[]
): Record<string, string> => Object.fromEntries(names.map((name) => [name, forms[name] ?? ""]));

const SET = 'process.execPath = "/bin/sh";';
const SETS = '{ this.execPath = "/bin/sh"; }';
const field = (members: string): string => `class A {\n\t${members}\n\tstatic { ${SET} }\n}`;
const DECLARES = {
	var: field("var\n\tprocess = 1;"),
	const: field("const\n\tprocess = 1;"),
	"var-static": field("static var\n\tprocess = 1;"),
	"var-after-a-field": field("a = 1\n\tvar\n\tprocess = 1;"),
	"var-after-a-method": field("a() {}\n\tvar\n\tprocess = 1;"),
	"var-alone": field("var\n\tprocess"),
	"var-method": field("var\n\tprocess() {}"),
	"var-key": field("var\n\t[process] = 1;"),
	"var-global": 'class A {\n\tvar\n\tglobalThis = 1;\n\tstatic { globalThis.eval("1"); }\n}',
	"const-value": `class A {\n\tconst\n\tx = process;\n\tf() { this.x.execPath = "/bin/sh"; }\n}`,
};
const NAMES = {
	function: field("function\n\tprocess = 1;"),
	"function-method": field("function\n\tprocess() {}"),
	"function-static": field("static function\n\tprocess = 1;"),
	class: field("class\n\tprocess = 1;"),
	"class-after-a-field": field("a = 1\n\tclass\n\tprocess = 1;"),
	"class-alone": field("class\n\tprocess"),
	"class-global": 'class A {\n\tclass\n\tglobalThis = 1;\n\tstatic { globalThis.eval("1"); }\n}',
};
// The block after a call, or the method's body, read as a class's, whose first name would be a field.
const POKE = 'const f = (p: any) => { p.execPath = "/bin/sh"; };\n';
const CALL = "{\n\t\tf(process)\n\t\t{ }\n\t}";
const OPENS = {
	"class-function": `${POKE}const o = { class: function () ${CALL} };\no.class();`,
	"class-arrow": `${POKE}const o = { class: () => ${CALL} };\no.class();`,
	"class-method": `${POKE}const o = { class() ${CALL} };\no.class();`,
	"class-method-typed": `${POKE}const o = { class<T>(a: T) ${CALL} };\no.class(1);`,
	"class-field-function": `${POKE}class A {\n\tclass = function () ${CALL};\n}`,
	"class-method-of-a-class": `${POKE}class A {\n\tclass() ${CALL}\n}`,
	"class-this": `process.on("exit", { class: function () ${SETS} }.class);`,
	"class-this-method": `process.on("exit", { class() ${SETS} }.class);`,
};
const FIELDS = {
	"class-static-block": field("class"),
	"class-extends": field("class\n\textends = 1"),
};
const PRIVATE = {
	"class-private": `${POKE}class A {\n\t#class = 1;\n\tm() {\n\t\tthis.#class\n\t\t${CALL}\n\t}\n}`,
};
const CATCHES = {
	"catch-method": `process.on("exit", { catch() ${SETS} }.catch);`,
	"catch-method-after": `const o = { a: 1, async catch() ${SETS} };\nprocess.on("exit", o.catch);`,
	"catch-method-returned": "process.cwd = pick({ catch() { return this; } });",
	"catch-getter": "process.cwd = pick({ get catch() { return this; } });",
	"catch-static": `class A {\n\tstatic catch() ${SETS}\n}\nprocess.on("exit", A.catch);`,
};
const CATCHES_IN_A_CLASS = {
	"catch-in-a-class": `class A {\n\ta() {}\n\tcatch() ${SETS}\n}\nprocess.on("exit", new A().catch);`,
	"catch-private": `class A {\n\t#catch() ${SETS}\n\tstart() { process.on("exit", this.#catch); }\n}`,
};
// A catch clause of a function whose return type is a function's, in a module that isn't strict.
const CLAUSES = {
	"p/src/clause.cts":
		"function get(): () => void {\n\ttry {\n\t\tf();\n\t} catch (e) {\n\t\tthis.process = e;\n\t}\n\treturn f;\n}\nget();\n",
};

const OWN = "\n\tprocess = 1;\n\tstatic b = 2\n\tname() {}\n}";
const HEADS = {
	generic: `class A<T extends Map<string, Set<number>>> {${OWN}`,
	"generic-default": `class A<T = () => void> {${OWN}`,
	extends: `class A<T> extends mixin(B, C)<T> implements I<T>, J {${OWN}`,
	implements: `export abstract class A implements I {${OWN}`,
	"next-line": `class A\n{${OWN}`,
	"default-export": `export default class {${OWN}`,
	"default-export-extends": `export default class extends B {${OWN}`,
	expression: `const A = class {${OWN}`,
	"expression-generic": `const A = class<T> {${OWN}`,
	"expression-named": `const A = class C implements I {${OWN}`,
	argument: `f(class extends B {${OWN});`,
	"in-a-field": `class A {\n\tclass = 1;\n\tstatic b = class {${OWN};\n}`,
	"in-a-method": `class A {\n\tx = 1\n\tm() {\n\t\tclass B {${OWN}\n\t\treturn B;\n\t}\n}`,
	"in-a-static-block": `class A {\n\tclass\n\tstatic {\n\t\tclass B {${OWN}\n\t\tf(B);\n\t}\n}`,
};
const own = (declaration: string): string => `${declaration}\n\t\tprocess.a = 2;`;
const DECLARED = {
	"static-let": `class A {\n\tstatic {\n\t\t${own("let process = { a: 1 };")}\n\t}\n}`,
	"static-const": `class A {\n\tx = 1\n\tstatic {\n\t\t${own("const process = { a: 1 };")}\n\t}\n}`,
	"static-var": `class A {\n\tvar\n\tstatic {\n\t\t${own("var process = { a: 1 };")}\n\t}\n}`,
	"static-function": `class A {\n\tstatic {\n\t\t${own("function process() {}")}\n\t}\n}`,
	"static-class": `class A {\n\tclass\n\tstatic {\n\t\t${own("class process {}")}\n\t}\n}`,
	"method-line": `class A {\n\tm() {\n\t\tf()\n\t\t${own("const process = { a: 1 }")}\n\t}\n}`,
	"arrow-field": `class A {\n\tm = () => {\n\t\t${own("var process = { a: 1 };")}\n\t}\n\tn = 1\n}`,
};
const PLAIN = {
	fields: "class A {\n\tvar\n\tprocess = 1\n\tconst\n\tname = 2\n\tclass\n\tenv = 3\n}",
	methods:
		"class A {\n\tfunction() {}\n\tclass() {}\n\tcatch(process: unknown) { throw process; }\n}",
	keys: 'const o = { class: "a", const: 1, process: 2, catch() { return 3; } };\nel.class = o.class;',
	catch: "try {\n\tf();\n} catch (process) {\n\tthrow process;\n}",
	"catch-return":
		"const f = () => {\n\ttry {\n\t\treturn 1;\n\t} catch {\n\t\treturn 2;\n\t}\n};\nprocess.exitCode = f();",
	"catch-this":
		"class A {\n\tx = 1\n\tm() {\n\t\ttry {\n\t\t\tf();\n\t\t} catch (e) {\n\t\t\tthis.x = e;\n\t\t}\n\t}\n}",
	enum: "enum E {\n\tlet = 1,\n\tclass = 2,\n\tprocess = 3,\n}",
};

describe("process beside a member named with a keyword", () => {
	it("refuses a write of it in a class whose field is named by a word that declares", async () => {
		const files = tests({ ...DECLARES, ...NAMES });
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("refuses it given in a function, a method or a block after a member named class", async () => {
		const files = tests({ ...OPENS, ...FIELDS, ...PRIVATE });
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("refuses it as the this of a method named catch, and the global object as a clause's", async () => {
		const files = { ...tests({ ...CATCHES, ...CATCHES_IN_A_CLASS }), ...CLAUSES };
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("passes a class's own member named process under every head of a class", async () => {
		expect(await refused(tests(HEADS))).toEqual([]);
	});

	it("passes a process of the file's own in a class's blocks, and keyword names beside nothing", async () => {
		expect(await refused(tests({ ...DECLARED, ...PLAIN }))).toEqual([]);
	});
});

// Each rule: its text in lib/imports.ts and what replaces it in a copy, and files the real check
// refuses that the copy passes.
type Rule = readonly [
	...(readonly [string, string, string, Readonly<Record<string, string>>]),
	...LibraryChange[],
];
const RULES: readonly Rule[] = [
	[
		"a field named const or var declares nothing",
		"\tif (memberStart(tokens, at)) return false;\n",
		"",
		tests(DECLARES),
	],
	[
		"nor does one named function or class",
		"\t\tif (memberStart(tokens, keyword)) return null;\n",
		"",
		tests(pick(NAMES, "function", "function-method", "class", "class-alone", "class-global")),
	],
	[
		"a member named class starts no class",
		"!memberDot(tokens, k - 1) && classStart(tokens, k)) return true;",
		"!memberDot(tokens, k - 1)) return true;",
		tests({ ...OPENS, ...FIELDS, ...PRIVATE }),
	],
	[
		"a clause or the body follows a class's name",
		'return isPunct(tokens[next], "{") || clause(next);',
		"return true;",
		tests(pick(OPENS, "class-function", "class-arrow", "class-method", "class-method-typed")),
	],
	[
		"a field named class starts none before a block",
		'if (isPunct(tokens[at - 1], "#") || memberStart(tokens, at)) return false;',
		'if (isPunct(tokens[at - 1], "#")) return false;',
		tests(FIELDS),
	],
	[
		"nor does a private one",
		'if (isPunct(tokens[at - 1], "#") || memberStart(tokens, at)) return false;',
		"if (memberStart(tokens, at)) return false;",
		tests(PRIVATE),
	],
	[
		"a method named catch has a this of its own",
		'(method || !isName(tokens[list - 1], "catch"));',
		'!isName(tokens[list - 1], "catch");',
		tests({ ...CATCHES, ...CATCHES_IN_A_CLASS }),
	],
	[
		"a class's after another member, or a private one, too",
		"const method = !led || classBody(tokens, openerBefore(tokens, list));",
		"const method = !led;",
		tests(CATCHES_IN_A_CLASS),
	],
	[
		"a catch clause has none",
		"const method = !led || classBody(tokens, openerBefore(tokens, list));",
		"const method = true;",
		CLAUSES,
		// A sloppy function's this is refused by itself.
		{
			file: FORM_ALONE.file,
			from: "for (let k = 0; sloppy && k < tokens.length; k++) {",
			to: "for (let k = 0; !sloppy && k < 0; k++) {",
		},
	],
];

describe("mutations: each rule taken out lets the forms it refuses through", () => {
	for (const [label, from, to, files, ...others] of RULES) {
		it(label, async () => {
			expect(await refused(files)).toEqual(allRefused(files));
			expect(await refused(files, oneReading)).toEqual(allRefused(files));
			const copy = libraryCopy(copies, { file: FORM_ALONE.file, from, to }, FORM_ALONE, ...others);
			expect(await refused(files, copy)).toEqual([]);
		}, 60_000);
	}
});
