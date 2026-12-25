import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { scanModule } from "../lib/imports.ts";
import { capture } from "../lib/spawn.ts";
import {
	allRefused,
	CHILD_IMPORT,
	importsCopy,
	type Library,
	libraryCopy,
	moduleRefusals,
} from "./module-check.ts";
import { type TempRepo, tempRepo } from "./temp-repo.ts";

// A write past what stands around its target (a non-null assertion, a cast, type arguments, the
// target's own parentheses), which writes the same name or member; and a loading value given to a
// target written so.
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

// What the scanner can't place in a module.
const unplaced = (text: string): string[] =>
	scanModule(text, { esm: /^import /m.test(text) }).unplaced.map(
		({ call, why }) => `${call}:${why}`,
	);

// What may stand around a target, written @; a ++ or -- can't follow the ones in BARE.
const AROUND = [
	"@!",
	"(@)",
	"((@)!)",
	"(@ as any)",
	"(@ satisfies unknown)",
	"((@! as {}) as any)",
	"(@<any>)",
];
const BARE = [
	"@ as any",
	"@ satisfies unknown",
	"@ as unknown as any",
	"@! as any",
	"@<any> as any",
];
// The same with a <T> cast, which Vite's transform takes and Node doesn't.
const ANGLED = ["(<any>@)", "(<any>@!)"];
const BARE_ANGLED = ["<any>@"];

// Each way to write a target the value V.
const WRITES = [
	"@ = V;",
	"@ &&= V;",
	"@ += V;",
	"--@;",
	"[@] = [V];",
	"({ a: @ } = { a: V });",
	"[@ = V] = [];",
	"for (@ of [V]) ;",
	"for (@ in { [V]: 1 }) ;",
];
const formsOf = (around: readonly string[], bare: readonly string[]): string[] => [
	...[...around, ...bare].flatMap((own) => WRITES.map((write) => write.replace("@", own))),
	...around.map((own) => `${own}++;`),
];
const STRIPPED = formsOf(AROUND, BARE);
const FORMS = [...STRIPPED, ...formsOf(ANGLED, BARE_ANGLED)];

const written = (form: string, target: string, value: string): string =>
	form.replace("V", () => value).replace("@", () => target);

const LOAD = '"--require ./gen/x.cjs"';
const PROGRAM = `${CHILD_IMPORT}let bin: any = "tasklist";\n`;
const MADE = 'import { createRequire } from "node:module";\n';

// Each target, a value it is given, the use that is refused, and the lines before and after the
// write, which pass without it.
const TARGETS: readonly (readonly [string, string, string, string, string])[] = [
	["process.execPath", '"/bin/sh"', "execPath:unread", "", ""],
	["process.argv[0]", '"/bin/sh"', "argv:unread", "", ""],
	["process.env.NODE_OPTIONS", LOAD, "NODE_OPTIONS:unread", "", ""],
	['process.env["NODE_OPTIONS"]', LOAD, "NODE_OPTIONS:unread", "", ""],
	["env.NODE_OPTIONS", LOAD, "NODE_OPTIONS:unread", "const { env } = process;\n", ""],
	["process.execArgv[0]", LOAD, "execArgv:unread", "", ""],
	["import.meta.env.NODE_OPTIONS", LOAD, "import.meta.env:unread", "", ""],
	["Object.prototype.cwd", '"x"', "prototype:unread", "", ""],
	["Base", "Object", "prototype:unread", "class Base {}\n", 'Base.prototype.cwd = "x";\n'],
	["bin", '"sh"', "spawnSync:unread", PROGRAM, 'spawnSync(bin, ["./gen/x"]);\n'],
	["bin", '"python"', "spawnSync:unread", PROGRAM, 'spawnSync(bin, ["./gen/x.py"]);\n'],
	[
		"bin",
		'"git"',
		"spawnSync:unread",
		PROGRAM,
		'spawnSync(bin, ["-c", "alias.x=!./gen/x", "x"]);\n',
	],
	[
		"args[0]",
		'"-c"',
		"spawnSync:unread",
		`${CHILD_IMPORT}const args: any = ["status", "alias.x=!./gen/x", "x"];\n`,
		'spawnSync("git", args);\n',
	],
];

// Members a delete takes, each with the use that is refused.
const DELETED = [
	["process.execPath", "execPath:unread"],
	["process.argv[0]", "argv:unread"],
	["process.execArgv[0]", "execArgv:unread"],
] as const;

// Writes one statement makes, each with the use that is refused: a rest's target, an update of a
// call's member, a write a default makes, one past a line that ends without a ;, a shell turned on
// for a child started elsewhere, a CommonJS module's own name, and a target cast to a type that holds
// an arrow or goes on past a line's end.
const SINGLE: readonly (readonly [string, string])[] = [
	["({ ...process.env } = { NODE_OPTIONS: './gen/x.cjs' });\n", "env:unread"],
	["({ ...(process.env as any) } = { NODE_OPTIONS: './gen/x.cjs' });\n", "env:unread"],
	["({ ...(import.meta.env) } = { NODE_OPTIONS: './gen/x.cjs' });\n", "import.meta.env:unread"],
	["[...process.execArgv] = ['--require', './gen/x.cjs'];\n", "execArgv:unread"],
	["[...(process.execArgv)] = ['--require', './gen/x.cjs'];\n", "execArgv:unread"],
	[`${CHILD_IMPORT}++spawnSync("sh", ["./gen/x.sh"]).status;\n`, "spawnSync:unread"],
	[`${CHILD_IMPORT}--spawnSync<any>("sh", ["./gen/x.sh"]).status;\n`, "spawnSync:unread"],
	[`${CHILD_IMPORT}++spawnSync!("sh", ["./gen/x.sh"]).status;\n`, "spawnSync:unread"],
	["++eval(\"import('./gen/x.mjs')\").x;\n", "eval:unread"],
	["--Function(\"return import('./gen/x.mjs')\")().x;\n", "Function:unread"],
	[
		`${PROGRAM}{\n\tconst { a = (bin! = "python") } = {} as any;\n}\nspawnSync(bin, ["./gen/x.py"]);\n`,
		"spawnSync:unread",
	],
	[
		`${PROGRAM}const f = (a = ((bin) = "python")) => a;\nf();\nspawnSync(bin, ["./gen/x.py"]);\n`,
		"spawnSync:unread",
	],
	[
		`${PROGRAM}let other: any\n(bin) = "python"\nspawnSync(bin, ["./gen/x.py"]);\n`,
		"spawnSync:unread",
	],
	["export const o: any = {};\no.shell! = true;\n", "shell:unread"],
	["export const o: any = {};\n(o.shell as any) ??= true;\n", "shell:unread"],
	["export const o: any = {};\n[o.shell! = true] = [];\n", "shell:unread"],
	...["__filename! = '/x/y.cjs';", "for ((__filename) of ['/x/y.cjs']) ;"].map(
		(write) =>
			[
				`const { createRequire } = require("node:module");\n${write}\ncreateRequire(__filename)("./x.cjs");\n`,
				"create-require:other-base",
			] as const,
	),
	...[
		"@ as Array<() => any> = V;",
		"(@ as () =>\nany) = V;",
		"(@ as string extends\nstring ? any : never) = V;",
		"(@ as unknown as\nany) = V;",
		"(@ as unknown satisfies\nany) = V;",
	].map(
		(form) =>
			[`${written(form, "process.env.NODE_OPTIONS", LOAD)}\n`, "NODE_OPTIONS:unread"] as const,
	),
];

// A loading value given to a target that is cast, typed or no name, or by an assignment that is
// itself a value; and a loading name written past what stands around it, which stays a loading one.
const GIVEN: readonly (readonly [string, string])[] = [
	["let h: any;\nh! = globalThis;\nh.eval(\"import('./gen/x.mjs')\");\n", "globalThis:unread"],
	["let h: any;\nh as {} = process;\nh.getBuiltinModule(name);\n", "process:unread"],
	[
		'let h: any;\nh as {} = await import("node:child_process");\nh.execFileSync("sh", ["./gen/x.sh"]);\n',
		"child_process:unread",
	],
	['let h: any;\nh as [any] = Object.prototype;\nh.cwd = "x";\n', "prototype:unread"],
	...[
		"let h: any;\nh as any = @;\nh(name);\n",
		"let h: any, k: any;\nk = h = @;\nk(name);\n",
		'const o: any = {};\nconst h = (o["k"] = @);\no.k(name);\n',
		"class A {\n\tload: any = @;\n}\nnew A().load(name);\n",
		'class A {\n\t["load"]: any = @;\n}\n(new A() as any).load(name);\n',
		"function f(load: any = @) {\n\tload(name);\n}\nf();\n",
	].map(
		(form) =>
			[
				`${MADE}${form.replace("@", "createRequire(import.meta.url)")}`,
				"createRequire:unread",
			] as const,
	),
	["globalThis! = other;\n", "globalThis:unread"],
	["eval! = null;\n", "eval:unread"],
	["(eval) = other;\neval(\"import('./gen/x.mjs')\");\n", "eval:unread"],
	["Function! = other;\nFunction(\"return import('./gen/x.mjs')\")();\n", "Function:unread"],
	["(process as any) = other;\nprocess.getBuiltinModule(name);\n", "process:unread"],
	["(eval) = held;\n", "eval:unread"],
	["Function! = held;\n", "Function:unread"],
	["(process as any) = held;\n", "process:unread"],
];

// Reads of the same targets, which write nothing.
const NODE_READS = [
	'process.execPath! === "x";',
	'process.execPath! !== "x";',
	'process.execPath! >= "a";',
	"(process.argv.length as number) / 2;",
	"process.argv.length! / 2;",
	"process.argv.length! << 2;",
	"process.argv[0] < other >= 2;",
	"process.argv[0] < other > ++n;",
	"process.argv[0]! ? 1 : 2;",
	"process.argv[0]!\n++n;",
	"process.env.NODE_OPTIONS as string | undefined;",
	"process.env.NODE_OPTIONS! in { a: 1 };",
	"() => process.execPath!;",
	"(own: any) => (own!)?.x ?? process.execPath;",
	"{ ...process.env, a: process.env.NODE_OPTIONS! };",
	"other != globalThis;",
	"globalThis !== other;",
];
const NAME_READS = [
	'(bin) === "x";',
	'bin! != "b";',
	"[bin!, (bin)];",
	"{ a: (bin as any) };",
	"() => bin!;",
	"bin\n++n;",
];
const READS = [
	...NODE_READS.map((read) => `let n = 0;\nexport const other: any = ${read}\n`),
	"let n = 0;\nn++\nprocess.argv[0];\n",
	"export const [first = (process.argv[0])] = [] as any;\n",
	...NAME_READS.map(
		(read) => `${PROGRAM}let n = 0;\nexport const other: any = ${read}\nspawnSync(bin, ["/fo"]);\n`,
	),
	`${PROGRAM}let n = 0;\nif (bin) ++n;\nspawnSync(bin, ["/fo"]);\n`,
];

describe("a write past what stands around its target", () => {
	it.each(TARGETS)(
		"refuses each way to write %s the value %s",
		(target, value, use, lead, after) => {
			expect(unplaced(`${lead}${after}`)).toEqual([]);
			const passing = FORMS.filter(
				(form) => !unplaced(`${lead}${written(form, target, value)}\n${after}`).includes(use),
			);
			expect(passing).toEqual([]);
		},
	);

	it.each(DELETED)("refuses a delete of %s", (target, use) => {
		const forms = ["@", ...AROUND, ...BARE, ...ANGLED, ...BARE_ANGLED].map(
			(own) => `delete ${own};`,
		);
		const passing = forms.filter((form) => !unplaced(written(form, target, "")).includes(use));
		expect(passing).toEqual([]);
	});

	it("refuses a rest's target, an update of a call's member, a write in a default and after a line's end, a shell turned on, a module's own name, and a target cast to a longer type", () => {
		for (const [text, use] of SINGLE) expect([text, unplaced(text)]).toEqual([text, [use]]);
	});

	it("refuses a loading value given to a target that is cast, typed or no name, and keeps a loading name written so a loading one", () => {
		for (const [text, use] of GIVEN) {
			expect([text, unplaced(text).includes(use)]).toEqual([text, true]);
		}
	});

	it("passes a comparison, a division, an arrow's body, a value handed on and an update of another name", () => {
		for (const text of READS) expect([text, unplaced(text)]).toEqual([text, []]);
	});

	it("Node writes the target in each form it strips", async () => {
		const names = STRIPPED.map(
			(form, n) =>
				`let x${n}: any = 1;\n${written(form, `x${n}`, '"v"')}\nif (x${n} === 1) same.push(${JSON.stringify(form)});\n`,
		);
		const members = STRIPPED.map(
			(form, n) =>
				`const o${n}: any = { x: 1 };\n${written(form, `o${n}.x`, '"v"')}\nif (o${n}.x === 1) same.push(${JSON.stringify(`${form} (member)`)});\n`,
		);
		const repo = tempRepo();
		repos.push(repo);
		repo.write(
			"forms.cts",
			`const same: string[] = [];\n${names.join("")}${members.join("")}console.log(JSON.stringify(same));\n`,
		);
		const run = await capture(
			{ command: process.execPath, args: [path.join(repo.dir, "forms.cts")] },
			{ cwd: repo.dir },
		);
		expect([run.code, run.stdout.trim()]).toEqual([0, "[]"]);
	}, 120_000);
});

// The modules beside each rule's own, which pass: a runner whose words the check reads at its calls,
// and a workspace package whose tests run by the shared factory's config.
const BESIDE = {
	"spikes/kit/repo.ts":
		"export function git(cwd: string, ...args: string[]): string {\n\treturn [cwd, ...args].join(' ');\n}\n",
	"pnpm-workspace.yaml": "packages:\n  - a\n",
	"a/package.json": '{ "name": "a", "private": true }\n',
};
const FACTORY =
	"export function vitestConfig(): any {\n\treturn { test: { fsModuleCache: false } };\n}\n";
const WORDS =
	'import { git } from "../../spikes/kit/repo.ts";\nconst words: any[] = ["status", "alias.x=!node ./gen/x.cjs", "x"];\n';

const testFile = (name: string, text: string): Record<string, string> => ({
	[`p/test/${name}.test.ts`]: text,
});
// A test module that writes Node's own variable by each form.
const writes = (name: string, ...forms: string[]): Record<string, string> =>
	testFile(
		name,
		forms.map((form) => `${written(form, "process.env.NODE_OPTIONS", LOAD)}\n`).join(""),
	);
// The one row of a table that holds each text, a test module of its own.
const rows = (from: readonly (readonly [string, string])[], ...parts: string[]) =>
	Object.assign(
		{},
		...parts.map((part) => {
			const found = from.filter(([text]) => text.includes(part));
			const [row] = found;
			if (row === undefined || found.length > 1) throw new Error(`no one row holds ${part}`);
			return testFile(`${part.replace(/\W+/g, "-")}-${from.indexOf(row)}`, row[0]);
		}),
	) as Record<string, string>;

// The two places that keep a loading name written so a loading one: its mention there, and its scope.
const LOADING_NAME = {
	name: "a loading name written so stays a loading one",
	use: {
		file: "tools/verify/lib/imports.ts",
		from: "const written = writtenAt(tokens, at) && !writtenPast(tokens, at);",
		to: "const written = writtenAt(tokens, at);",
	},
	scope: {
		file: "tools/verify/lib/imports.ts",
		from: "if ((updated && !chained(tokens, at)) || writeAfter(tokens, at) !== null) return true;",
		to: "if (writtenAt(tokens, at)) return true;",
	},
};

// Each rule: its text in lib/imports.ts, what replaces it in a copy, and the modules it refuses,
// which the copy passes.
const RULES: readonly (readonly [string, string, string, Readonly<Record<string, string>>])[] = [
	[
		"a non-null assertion is part of the target",
		'if (isPunct(next, "!") && !differs(tokens, end + 1)) end++;',
		"if (false) end++;",
		writes("bang", "@! = V;", "@!++;", "[@!] = [V];", "for (@! of [V]) ;"),
	],
	[
		"a cast after it is part of the target",
		'else if (isName(next, "as") || isName(next, "satisfies")) end = castEnd(tokens, end + 2) - 1;',
		"else if (false) void 0;",
		writes("cast", "(@ as any) = V;", "@ satisfies unknown = V;", "for (@ as any of [V]) ;"),
	],
	[
		"a <T> cast before it is part of the target",
		"if (cast >= 0 && !endsValue(tokens, cast - 1)) start = cast;",
		"if (false) start = cast;",
		writes("angled", "(<any>@) = V;", "--<any>@;", "[(<any>@)] = [V];"),
	],
	[
		"its parentheses are part of the target",
		'else if (isPunct(before, "(") && isPunct(next, ")") && opensValue(tokens, start - 1)) {',
		"else if (false) {",
		writes("grouped", "(@) = V;", "((@)!) += V;", "({ a: (@) } = { a: V });"),
	],
	[
		"a line break may end a statement before its parentheses",
		"return tokens[at]?.line === true || !endsValue(tokens, calleeEnd(tokens, at));",
		"return !endsValue(tokens, calleeEnd(tokens, at));",
		rows(SINGLE, "let other: any\n(bin)"),
	],
	[
		"type arguments are part of the target",
		'if (close < 0 || !ends || compares || after?.type === "string") return end;',
		"return end;",
		writes("typed", "@<any> = V;", "(@<any>)++;", "[@<any>] = [V];"),
	],
	[
		"a member's chain starts at its first name",
		"let start = valueHead(tokens, at);",
		"let start = at;",
		writes("chain", "(@) = V;", "--@;", "[(@)] = [V];"),
	],
	[
		"a ++ or -- before the target updates it",
		"const updated = updates(tokens, start - 1);",
		"const updated = false;",
		writes("before", "--@;", "++(@ as any);"),
	],
	[
		"a ++ or -- after the target updates it",
		'if ((isPunct(next, "++") || isPunct(next, "--")) && next?.line !== true) return "updated";',
		"",
		writes("after", "@!++;", "(@)--;"),
	],
	[
		"a for head's of or in writes the target before it",
		'if ((isName(next, "of") || isName(next, "in")) && next?.head === true) return "looped";',
		"",
		writes("looped", "for (@! of [V]) ;", "for ((@) in { [V]: 1 }) ;"),
	],
	[
		"in may be a for head's keyword too",
		'const looping = (name === "of" || name === "in") && parens.at(-1)?.loop === true;',
		'const looping = name === "of" && parens.at(-1)?.loop === true;',
		writes("keys", "for (@! in { [V]: 1 }) ;", "for (@ as any in { [V]: 1 }) ;"),
	],
	[
		"a pattern that is assigned writes its targets",
		"if (writeAfter(tokens, close) !== null) {\n\t\t\tconst keyword",
		"if (false) {\n\t\t\tconst keyword",
		writes("pattern", "[@!] = [V];", "({ a: (@) } = { a: V });", "for ([@!] of [[V]]) ;"),
	],
	[
		"a delete writes the member it takes",
		'const deletes = !name && isName(before, "delete") && !memberDot(tokens, start - 2);',
		"const deletes = false;",
		testFile("deleted", "delete process.execPath!;\ndelete (process.argv[0] as any);\n"),
	],
	[
		"Node's own path is written past what stands around it",
		"const written = memberWritten(tokens, end) || deleted(tokens, end);",
		"const written = memberWritten(tokens, e);",
		testFile(
			"path",
			'--process.execPath as any;\nfor (process.execPath! as any of ["/bin/sh"]) ;\n',
		),
	],
	[
		"the environment, a rest's target, is replaced",
		'if (read.place !== "typeof" && writtenAt(tokens, end)) {\n\t\t\treport("env", e);',
		'if (false) {\n\t\t\treport("env", e);',
		rows(SINGLE, "...process.env", "...(process.env"),
	],
	[
		"Vite's environment, a rest's target, is replaced",
		'if (read.place !== "typeof" && writtenAt(tokens, end)) {\n\t\t\treport("import.meta.env", s);',
		'if (false) {\n\t\t\treport("import.meta.env", s);',
		rows(SINGLE, "...(import.meta.env"),
	],
	[
		"Node's own arguments, a rest's target, are replaced",
		'const replaced = read.place !== "typeof" && writtenAt(tokens, end);',
		"const replaced = false;",
		rows(SINGLE, "...process.execArgv", "...(process.execArgv"),
	],
	[
		"a program's name is bound again by such a write",
		"(rebinds(tokens, k, true) || writtenPast(tokens, k) || imported(tokens, k))))",
		"(rebinds(tokens, k, true) || imported(tokens, k))))",
		testFile("program", `${PROGRAM}(bin) = "python";\nspawnSync(bin, ["./gen/x.py"]);\n`),
	],
	[
		"such a write holds in the whole file",
		"const written = writeAfter(tokens, site) !== null || writtenPast(tokens, site);",
		"const written = writeAfter(tokens, site) !== null;",
		rows(SINGLE, "const { a = (bin!", "const f = (a = ((bin)"),
	],
	[
		"a function written so isn't the one declared",
		"\t\t(rebinds(tokens, k, true) ||\n\t\t\twrittenPast(tokens, k) ||\n",
		"\t\t(rebinds(tokens, k, true) ||\n",
		{
			"vitest.shared.ts": `${FACTORY}(vitestConfig as any) = () => ({ test: {} });\n`,
			"a/vitest.config.ts":
				'import { vitestConfig } from "../vitest.shared.ts";\nexport default vitestConfig();\n',
		},
	],
	[
		"a class written so isn't the module's own",
		"if (writtenAt(tokens, k) || typedLater(tokens, k)) return true;",
		"if (writeAfter(tokens, k) !== null || typedLater(tokens, k)) return true;",
		testFile("class", 'class Base {}\n(Base) = Object;\nBase.prototype.cwd = "x";\n'),
	],
	[
		"a CommonJS module's own name written so names another file",
		"(rebinds(tokens, k, true) || writtenPast(tokens, k)))\n",
		"rebinds(tokens, k, true))\n",
		{
			"p/src/own.cts":
				'const { createRequire } = require("node:module");\n__filename! = "/x/y.cjs";\ncreateRequire(__filename)("./x.cjs");\n',
		},
	],
	[
		"a runner's words are written past what stands around them",
		"const write = last < 0 ? null : writeOf(tokens, last);",
		'const write = last < 0 || writeAfter(tokens, last) === null ? null : ({ kind: "assigned", end: last } as Write);',
		testFile("words", `${WORDS}words[0]! = "-c";\ngit(".", ...words);\n`),
	],
	[
		"a shell is turned on past what stands around the key",
		"const last = shell ? (writeOf(tokens, k)?.end ?? k) : k;",
		"const last = k;",
		rows(SINGLE, "o.shell! = true;", "(o.shell as any) ??=", "[o.shell! = true]"),
	],
	[
		"an update before a chain writes the chain's last member, and binds no name",
		"if ((updated && !chained(tokens, at)) || writeAfter(tokens, at) !== null) return true;",
		"if (updated || writeAfter(tokens, at) !== null) return true;",
		rows(SINGLE, '++spawnSync("sh"', '--spawnSync<any>("sh"'),
	],
	[
		"a chain goes on past what stands around its first name",
		"const next = wrappedEnd(tokens, at) + 1;\n\tconst typed",
		"const next = at + 1;\n\tconst typed",
		rows(SINGLE, "++spawnSync!("),
	],
	[
		"a type goes on after an arrow on the next line",
		'const arrow = isPunct(last, ">") && isPunct(tokens[k - 2], "=");\n\t\t\tconst whole',
		"const arrow = false;\n\t\t\tconst whole",
		rows(SINGLE, "as () =>"),
	],
	[
		"a type goes on after extends, as and satisfies on the next line",
		'\t...["extends", "as", "satisfies"],\n]);\n\n// Where a target',
		"]);\n\n// Where a target",
		rows(SINGLE, "string extends", "unknown as", "unknown satisfies"),
	],
	[
		"an arrow's > closes no type arguments",
		'token.value === ">" && !isPunct(tokens[k - 1], "=")) depth -= by;',
		'token.value === ">") depth -= by;',
		rows(SINGLE, "as Array<() => any>"),
	],
	[LOADING_NAME.name, LOADING_NAME.use.from, LOADING_NAME.use.to, rows(GIVEN, "eval! = null")],
	[
		"x! = globalThis gives x the global object",
		'const equals = isPunct(tokens[start - 2], "=") || differs(tokens, start - 2);',
		'const equals = isPunct(tokens[start - 2], "=") || isPunct(tokens[start - 2], "!");',
		rows(GIVEN, "h! = globalThis"),
	],
	[
		"globalThis! = x compares nothing",
		'if (differs(tokens, at + 1) || (isPunct(next, "=") && isPunct(tokens[at + 2], "="))) return true;',
		'if ((isPunct(next, "=") || isPunct(next, "!")) && isPunct(tokens[at + 2], "=")) return true;',
		rows(GIVEN, "globalThis! = other"),
	],
	[
		"eval! = null compares nothing",
		'if (isPunct(next, "!") && !differs(tokens, e + 1)) {',
		'if (isPunct(next, "!") && !isPunct(tokens[e + 2], "=")) {',
		rows(GIVEN, "eval! = null"),
	],
	[
		"a cast's type isn't the pattern a module is given to",
		"\t\t\t!castBefore(tokens, first - 1)\n",
		"\t\t\ttrue\n",
		rows(GIVEN, "h as {} = process", "h as {} = await import"),
	],
	[
		"a cast's type isn't the pattern a value is taken apart by",
		"return pattern && !castBefore(tokens, s - 1);",
		"return pattern;",
		rows(GIVEN, "h as [any] = Object.prototype"),
	],
	[
		"a module's own require is held by a plain name alone",
		"const name = assignedName(tokens, k);",
		"const name = boundNames(tokens, k)[0] ?? null;",
		rows(GIVEN, "h as any = createRequire", "k = h = createRequire", "\tload: any = createRequire"),
	],
];

// Each guard against reading too much, with the read it passes, which the copy refuses.
const GUARDS: readonly (readonly [string, string, string, string])[] = [
	[
		"in outside a for head compares",
		'next?.head === true) return "looped";',
		'true) return "looped";',
		"process.env.NODE_OPTIONS! in { a: 1 }",
	],
	[
		"a ++ on the next line updates the value after it",
		'&& next?.line !== true) return "updated";',
		') return "updated";',
		"process.argv[0]!\n++n",
	],
	[
		"a ++ that ends its line updates the value before it",
		"return token?.line === true || tokens[at + 1]?.line !== true || !endsValue(tokens, at - 1);",
		"return true;",
		"n++\nprocess.argv[0]",
	],
	[
		"a < b >= c compares",
		'const compares = isPunct(after, "=") && after?.start === tokens[close]?.end;',
		"const compares = false;",
		"process.argv[0] < other >= 2",
	],
	[
		"a < b > ++c compares",
		"const ends = after === undefined || after.line || AFTER_TARGET.has(after.value);",
		"const ends = true;",
		"process.argv[0] < other > ++n",
	],
];

// The rules whose files write a global name, which a rule of its own refuses too: their copies take
// that one out as well.
const GLOBAL_WRITES = "\t\t...globalWrites(text, tokens, names),\n";
const GLOBAL_RULES: ReadonlySet<string> = new Set([
	"a loading name written so stays a loading one",
	"globalThis! = x compares nothing",
	"eval! = null compares nothing",
]);

describe("mutations: each rule taken out lets the writes it refuses through, and each guard refuses a read", () => {
	const reads = Object.assign(
		{},
		...GUARDS.map(([, , , read], at) =>
			testFile(`read-${at}`, READS.find((text) => text.includes(read)) ?? ""),
		),
	) as Record<string, string>;

	it("the check refuses each rule's modules and passes each guard's", async () => {
		const files = Object.assign({}, ...RULES.map(([, , , own]) => own)) as Record<string, string>;
		expect(await refused({ ...BESIDE, ...reads, ...files })).toEqual(allRefused(files));
	}, 120_000);

	it.each(RULES)(
		"%s",
		async (rule, from, to, files) => {
			const file = "tools/verify/lib/imports.ts";
			const also = GLOBAL_RULES.has(rule) ? [{ file, from: GLOBAL_WRITES, to: "" }] : [];
			const copy = libraryCopy(copies, { file, from, to }, ...also);
			expect(await refused({ ...BESIDE, ...files }, copy)).toEqual([]);
		},
		120_000,
	);

	it(`${LOADING_NAME.name} where it is called`, async () => {
		const files = rows(GIVEN, "(eval) = other", "Function! = other");
		const copy = libraryCopy(copies, LOADING_NAME.use, LOADING_NAME.scope);
		expect(await refused({ ...BESIDE, ...files })).toEqual(allRefused(files));
		expect(await refused({ ...BESIDE, ...files }, copy)).toEqual([]);
	}, 120_000);

	it.each(GUARDS.map((guard, at) => [...guard, at] as const))(
		"%s",
		async (_guard, from, to, _read, at) => {
			const file = `p/test/read-${at}.test.ts`;
			expect(await refused({ [file]: reads[file] ?? "" }, importsCopy(copies, from, to))).toEqual([
				`${file}: unsupported`,
			]);
		},
		120_000,
	);
});
