import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { allRefused, type Library, libraryCopy, moduleRefusals } from "./module-check.ts";
import {
	ALIAS,
	EXEC,
	type Forms,
	only,
	REPO,
	RUNNER_MODULES,
	SPAWN,
	STATUS,
	type Words,
	written,
} from "./runner-modules.ts";
import type { TempRepo } from "./temp-repo.ts";

// The mentions of an exported runner's name (RUNNERS), on synthetic checkouts whose runner modules,
// at the table's paths, start nothing: each is judged as the call it is, refused where the reader
// can't read the call or the runner is handed on, or held where it runs nothing.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const LOCK = '"../../spikes/kit/lock.ts"';
const VITEST = '"../../spikes/kit/vitest.ts"';
const NODES = '"../../spikes/sched-clock/test/nodes.ts"';
const MORE_MODULES: Readonly<Record<string, string>> = {
	"spikes/kit/lock.ts": "export const acquireBenchLock = (): void => {};\n",
	"spikes/kit/vitest.ts":
		"export const capabilities: Record<string, () => boolean> = { linux: () => true };\n",
	"spikes/sched-clock/test/nodes.ts":
		"export const run = (bin: string, args: string[]): string => [bin, ...args].join(' ');\n",
	"p/m/deep.ts": `export * as kit from ${REPO};\nexport * as lock from ${LOCK};\n`,
};

// The files refused of `files`, beside the runner modules.
const refused = (files: Readonly<Record<string, string>>, library?: Library): Promise<string[]> =>
	moduleRefusals(repos, { ...RUNNER_MODULES, ...MORE_MODULES, ...files }, library);

const VI = 'import { vi } from "vitest";\n';

// Each form in a module that imports the kit's git and in one that imports capture, by name or, for
// `whole`, each one's module as a namespace: `run` is the runner as the form writes it, `words` what
// its call is given.
type Mention = (run: string, words: string) => string;
const named = (forms: Readonly<Record<string, Mention>>): Forms =>
	Object.fromEntries(
		Object.entries(forms).flatMap(([name, form]): [string, Forms[string]][] => [
			[`git-${name}`, ({ git }: Words) => `import { git } from ${REPO};\n${form("git", git)}`],
			[
				`capture-${name}`,
				({ capture }: Words) => `import { capture } from ${SPAWN};\n${form("capture", capture)}`,
			],
		]),
	);
const whole = (forms: Readonly<Record<string, Mention>>): Forms =>
	Object.fromEntries(
		Object.entries(forms).flatMap(([name, form]): [string, Forms[string]][] => [
			[`git-${name}`, ({ git }: Words) => `import * as kit from ${REPO};\n${form("git", git)}`],
			[
				`capture-${name}`,
				({ capture }: Words) => `import * as kit from ${SPAWN};\n${form("capture", capture)}`,
			],
		]),
	);

// A call the reader follows to the runner's name, past what wraps it.
const CALLED: Forms = {
	...named({
		"assured.ts": (run, words) => `${run}!(${words});`,
		"group.ts": (run, words) => `(${run})(${words});`,
		"groups.ts": (run, words) => `((${run}))(${words});`,
		"cast.ts": (run, words) => `(${run} as any)(${words});`,
		"angle.ts": (run, words) => `(<any>${run})(${words});`,
		"satisfies.ts": (run, words) => `(${run} satisfies unknown as any)(${words});`,
		"cast-typed.ts": (run, words) => `(${run} as any)<string>(${words});`,
		"optional.ts": (run, words) => `${run}?. (${words});`,
		"optional-typed.ts": (run, words) => `${run}?.<string>(${words});`,
		"new-cast.ts": (run, words) => `new (${run} as any)(${words});`,
		"decorator.ts": (run, words) => `@(${run} as any)(${words}) class K {}\nvoid K;`,
		"mocked.test.ts": (run, words) => `${VI}vi.mocked(${run})(${words});`,
	}),
	...whole({
		"key.ts": (run, words) => `kit["${run}"](${words});`,
		"template-key.ts": (run, words) => `kit[\`${run}\`](${words});`,
		"const-key.ts": (run, words) => `const key = "${run}";\nkit[key](${words});`,
		"key-optional.ts": (run, words) => `kit?. ["${run}"]?.(${words});`,
		"whole-assured.ts": (run, words) => `kit!.${run}!(${words});`,
		"whole-group.ts": (run, words) => `(kit).${run}(${words});`,
		"whole-cast.ts": (run, words) => `(kit as any).${run}(${words});`,
		"whole-comma.ts": (run, words) => `(0, kit).${run}(${words});`,
		"member-cast.ts": (run, words) => `(kit.${run} as any)(${words});`,
		"whole-mocked.test.ts": (run, words) => `${VI}vi.mocked(kit).${run}(${words});`,
		"pattern.ts": (run, words) => `const { ${run} } = kit;\n${run}(${words});`,
		"pattern-as.ts": (run, words) => `const { ${run}: r } = kit as any;\nr(${words});`,
		"alias.ts": (run, words) => `const k = kit;\nk.${run}(${words});`,
	}),
	"deep-key.ts": ({ git }) => `import * as m from "../m/deep.ts";\nm["kit"]["git"](${git});`,
	"deep-pattern.ts": ({ git }) =>
		`import * as m from "../m/deep.ts";\nconst { kit } = m;\nconst { git } = kit;\ngit(${git});`,
};

// A call whose callee only ends in the runner, or that goes through another function or a key the
// reader can't read, and a runner stored, passed, returned or handed on as a value.
const UNREAD: Forms = {
	...named({
		"comma.ts": (run, words) => `(0, ${run})(${words});`,
		"conditional.ts": (run, words) => `(1 ? ${run} : ${run})(${words});`,
		"or.ts": (run, words) => `(${run} || ${run})(${words});`,
		"assigned.ts": (run, words) => `let r;\n(r = ${run})(${words});`,
		"call.ts": (run, words) => `${run}.call(null, ${words});`,
		"apply.ts": (run, words) => `${run}.apply(null, [${words}]);`,
		"bind.ts": (run, words) => `${run}.bind(null)(${words});`,
		"call-key.ts": (run, words) => `${run}["call"](null, ${words});`,
		"value-of.ts": (run, words) => `${run}.valueOf()(${words});`,
		"reflect.ts": (run, words) => `Reflect.apply(${run}, null, [${words}]);`,
		"construct.ts": (run, words) => `Reflect.construct(${run}, [${words}]);`,
		"instantiated.ts": (run, words) => `(${run}<string>)(${words});`,
		"template.ts": (run) => `${run}\`status\`;`,
		"decorated.ts": (run) => `@${run} class K {}\nvoid K;`,
		"extended.ts": (run) => `class K extends ${run} {}\nvoid K;`,
		"const.ts": (run, words) => `const r = ${run};\nr(${words});`,
		"let.ts": (run, words) => `let r;\nr = ${run};\nr(${words});`,
		"exported.ts": (run) => `export const r = ${run};`,
		"argument.ts": (run) => `const use = (value: unknown): unknown => value;\nuse(${run});`,
		"returned.ts": (run, words) => `const get = () => ${run};\nget()(${words});`,
		"list.ts": (run, words) => `for (const r of [${run}]) r(${words});`,
		"shorthand.ts": (run, words) => `const o = { ${run} };\no.${run}(${words});`,
		"member.ts": (run, words) => `const o = { r: ${run} };\no.r(${words});`,
		"field.ts": (run) => `class K { r = ${run}; }\nvoid K;`,
		"parameter.ts": (run, words) => `const f = (r = ${run}) => r(${words});\nf();`,
		"pattern-list.ts": (run, words) => `const { a = [${run}] } = {} as any;\na[0](${words});`,
		"pattern-object.ts": (run, words) => `const [a = { ${run} }] = [];\na.${run}(${words});`,
		"mocked-call.test.ts": (run, words) => `${VI}vi.mocked(${run}).call(null, ${words});`,
		"mocked-alias.test.ts": (run, words) => `${VI}const r = vi.mocked(${run});\nr(${words});`,
		"mocked-cleared.test.ts": (run, words) => `${VI}vi.mocked(${run}).mockClear()(${words});`,
	}),
	...whole({
		"key-let.ts": (run, words) => `let key = "${run}";\nkit[key](${words});`,
		"key-made.ts": (run, words) => `const key = String("${run}");\nkit[key](${words});`,
		"key-cast.ts": (run, words) => `kit["${run}" as any](${words});`,
		"key-two.ts": (run, words) =>
			`const key = "none";\nconst f = (key: string) => kit[key](${words});\nf("${run}");`,
		"key-uncalled.ts": (run, words) => `const r = kit[String("${run}")];\nr(${words});`,
		"whole-spread.ts": (run, words) => `const copy = { ...kit };\ncopy.${run}(${words});`,
		"whole-rest.ts": (run, words) => `const { ...rest } = kit;\nrest.${run}(${words});`,
		"whole-computed.ts": (run, words) => `const { ["${run}"]: r } = kit;\nr(${words});`,
		"whole-let.ts": (run, words) => `let { ${run}: r } = kit;\nr(${words});`,
		"whole-assigned.ts": (run, words) => `let r;\n({ ${run}: r } = kit);\nr(${words});`,
		"whole-exported.ts": (run) => `export const { ${run} } = kit;`,
		"whole-handed.ts": (run) => `const { ${run} } = kit;\nexport { ${run} };`,
		"whole-default.ts": () => "const k = kit;\nexport default k;",
		"whole-argument.ts": (run, words) => `const f = (k: any) => k.${run}(${words});\nf(kit);`,
		"whole-values.ts": (_run, words) => `(Object.values(kit)[0] as any)(${words});`,
		"whole-equals.ts": (run) => `import r = kit.${run};\nexport { r };`,
		"spied.test.ts": (run, words) => `${VI}vi.spyOn(kit, "${run}")(${words});`,
		"spied-key.test.ts": (run, words) =>
			`${VI}const key = String("${run}");\nvi.spyOn(kit, key as any)(${words});`,
	}),
};

// A call as a statement that reads like a method's declaration.
const DECLARED: Forms = named({
	"block.ts": (run, words) => `${run}(${words})\n{ void 0; }`,
	"block-function.ts": (run, words) =>
		`export function f() {\n\t${run}(${words})\n\t{ void 0; }\n}`,
	"block-return-type.ts": (run, words) =>
		`export function f(): { a: 1 } | void {\n\t${run}(${words})\n\t{ void 0; }\n}`,
	"block-arrow.ts": (run, words) =>
		`export const f = () => {\n\t${run}(${words})\n\t{ void 0; }\n};`,
	"block-method.ts": (run, words) =>
		`export class K { m() {\n\t${run}(${words})\n\t{ void 0; }\n} }`,
	"block-getter.ts": (run, words) =>
		`export const o = { get m() {\n\t${run}(${words})\n\t{ void 0; }\n\treturn 1;\n} };`,
	"block-static.ts": (run, words) =>
		`export class K { static {\n\t${run}(${words})\n\t{ void 0; }\n} }`,
	"block-namespace.ts": (run, words) =>
		`export namespace N {\n\t${run}(${words})\n\t{ void 0; }\n}`,
	"block-label.ts": (run, words) => `out: {\n\t${run}(${words})\n\t{ void 0; }\n}`,
	"block-case.ts": (run, words) => `switch (1) { case 1: {\n\t${run}(${words})\n\t{ void 0; }\n} }`,
	"block-else.ts": (run, words) => `if (0) void 0; else {\n\t${run}(${words})\n\t{ void 0; }\n}`,
	"block-do.ts": (run, words) => `do {\n\t${run}(${words})\n\t{ void 0; }\n} while (0);`,
	"block-try.ts": (run, words) =>
		`try {\n\t${run}(${words})\n\t{ void 0; }\n} catch {\n\tvoid 0;\n}`,
	"block-member.ts": (run, words) =>
		`const o: any = {};\nvoid o.class\n{\n\t${run}(${words})\n\t{ void 0; }\n}`,
	"block-get.ts": (run, words) => `const get = 1;\nget\n${run}(${words})\n{ void 0; }`,
	"private-function.ts": (run, words) =>
		`class K {\n\t#function = 1;\n\tm() {\n\t\tvoid this.#function\n\t\t${run}(${words});\n\t}\n}\nvoid K;`,
	"case-comma.ts": (run, words) => `switch (0 as any) { case 1, ${run}(${words}): }`,
});

// Another binding of the runner's name beside a call of the runner itself.
const SHADOWED: Forms = named({
	"loop-of.ts": (run, words) => `for (const ${run} of []) void 0;\n${run}(${words});`,
	"loop.ts": (run, words) =>
		`for (let ${run} = 0; ${run} < 1; ${run}++) void 0;\n${run}(${words});`,
	"function.ts": (run, words) => `const f = function ${run}() {};\nvoid f;\n${run}(${words});`,
	"class.ts": (run, words) => `const f = class ${run} {};\nvoid f;\n${run}(${words});`,
	"pattern-key.ts": (run, words) =>
		`const { ${run}: other } = { ${run}: 1 };\nvoid other;\n${run}(${words});`,
	"pattern-assigned.ts": (run, words) =>
		`let other;\n({ ${run}: other } = { ${run}: 1 });\nvoid other;\n${run}(${words});`,
	"pattern-inner.ts": (run, words) =>
		`export function f(x: any) {\n\tconst { a: { ${run} }, b: [, ...rest] } = x;\n\treturn rest;\n}\n${run}(${words});`,
	"enum.ts": (run, words) => `enum E { ${run} = 1 }\nvoid E;\n${run}(${words});`,
	"namespace.ts": (run, words) =>
		`namespace N { export const ${run} = 1; }\nvoid N;\n${run}(${words});`,
	"field.ts": (run, words) => `class K { ${run} = 1; }\nvoid K;\n${run}(${words});`,
	"field-call.ts": (run, words) => `class K { ${run} = ${run}(${words}); }\nvoid K;`,
	"arrow.ts": (run, words) => `export const f = ${run} => 1;\n${run}(${words});`,
	"type.ts": (run, words) => `type ${run} = 1;\n${run}(${words});`,
	"type-parameter.ts": (run, words) =>
		`export function g<T extends (${run}: string) => void>(t: T) {}\n${run}(${words});`,
	"function-type.ts": (run, words) =>
		`export function f(): (${run}: string) => void {\n\t${run}(${words});\n\treturn () => {};\n}`,
	"local.ts": (run, words) =>
		`export function f() {\n\tconst ${run} = 1;\n\treturn ${run} === 1;\n}\n${run}(${words});`,
});

// The kit's scheduling runner given a shell and a module nothing lists.
const PLACED =
	'import { fileURLToPath } from "node:url";\nconst placed = fileURLToPath(new URL("./x.mjs", import.meta.url));\n';
const SHELLS: Readonly<Record<string, string>> = Object.fromEntries(
	Object.entries({
		"parameter.ts": '[0].forEach(run => run); run("/bin/sh", [placed]);',
		"block.ts": 'run("/bin/sh", [placed])\n{}',
		"case.ts": 'switch (0) { case 0, run("/bin/sh", [placed]): }',
	}).map(([name, text]) => [
		`p/test/run-${name}`,
		`import { run } from ${NODES};\n${PLACED}${text}\n`,
	]),
);

// A JSX element by a runner's name.
const ELEMENTS: Readonly<Record<string, string>> = Object.fromEntries(
	Object.entries({
		"named.tsx": `import { capture as Run } from ${SPAWN};\nexport const e = <Run command="git" args={["x"]} />;`,
		"member.tsx": `import * as kit from ${SPAWN};\nexport const e = <kit.capture command="git" args={["x"]} />;`,
		"inner.tsx": `import * as kit from ${SPAWN};\nexport const e = <p><kit.capture command="git" args={["x"]} /></p>;`,
		"apart.tsx": `import { capture as Run } from ${SPAWN};\nexport const e = <\n\t// x\n\t/* x */ Run command="git" args={["x"]} />;`,
	}).map(([name, text]) => [`p/test/${name}`, `${text}\n`]),
);
// The same with a blank only TypeScript reads as one, before the name or after it.
const BLANKS: Readonly<Record<string, string>> = Object.fromEntries(
	["Run\u200b", "Run\u0085", "\u200bRun ", "\u0085Run "].map((name, k) => [
		`p/test/blank-${k}.tsx`,
		`import { capture as Run } from ${SPAWN};\nexport const e = <${name}command="git" args={["x"]} />;\n`,
	]),
);

// Mentions that run nothing, and another thing's members and names.
const HELD: Readonly<Record<string, string>> = Object.fromEntries(
	Object.entries({
		"reads.test.ts": `import { expect } from "vitest";\nimport { git } from ${REPO};\nexpect(git).toBeDefined();\nexpect(typeof git).toBe("function");\nif (git === null || "name" in git) void 0;\ntype Git = typeof git;\nexport type Words = Parameters<Git>;`,
		"mocked.test.ts": `import { expect, vi } from "vitest";\nimport { git } from ${REPO};\nvi.mocked(git).mockClear().mockReturnValue("x");\nexpect(vi.mocked(git).mock.calls).toEqual([]);`,
		"spied.test.ts": `import { vi } from "vitest";\nimport * as kit from ${REPO};\nvi.spyOn(kit, "gitPaths").mockReturnValue([]);`,
		"wrapper.ts": `import { git } from ${REPO};\nexport const f = (git: (dir: string, word: string) => string) => git(process.cwd(), "status");\nvoid git(process.cwd(), "status");`,
		"object.ts": `import { git } from ${REPO};\nexport const o = { git(dir: string) { return dir; }, inner: { git: 1 } };\nexport const p = () => ({ async git(dir: string) { return dir; } });\nvoid git(process.cwd(), "status");`,
		"class.ts": `import { capture } from ${SPAWN};\nimport { run } from ${NODES};\nexport class C<T> extends Map<string, T> { run(command: string): void {} private static async capture(command: string) {} }\nvoid [capture(${STATUS.capture}), run(process.execPath, ["x.mjs"])];`,
		"interface.ts": `import { capture } from ${SPAWN};\nexport interface I extends Object { capture(command: string): void; readonly other: { capture?(command: string): void } }\nexport type T = { capture(command: string): void } | null;\nvoid capture(${STATUS.capture});`,
		"others.ts": `import * as kit from ${REPO};\nconst { gitPaths } = kit;\ngitPaths();\nkit["gitPaths"]();\nvoid kit.git(process.cwd(), "status");`,
	}).map(([name, text]) => [`p/test/${name}`, `${text}\n`]),
);

// What files do with a runner that hands a child nothing of its caller's: a call's argument, an
// object's member, a parameter's default value, and a list's element read from it by a key.
const FIXED = `import { acquireBenchLock } from ${LOCK};\nimport { capabilities } from ${VITEST};\n`;
const KEPT: Readonly<Record<string, string>> = Object.fromEntries(
	Object.entries({
		"argument.ts": "export const names = Object.keys(capabilities);",
		"member.ts": "export const o = [{ acquireBenchLock }, { lock: acquireBenchLock }];",
		"parameter.ts": "export const f = (start: () => void = acquireBenchLock) => start();",
		"element.ts":
			"export const f = (name: string) => {\n\tif (!(name in capabilities)) return [];\n\treturn [name, capabilities[name]];\n};",
	}).map(([name, text]) => [`p/test/fixed-${name}`, `${FIXED}${text}\n`]),
);
const STORED: Readonly<Record<string, string>> = Object.fromEntries(
	Object.entries({
		"const.ts": "const start = acquireBenchLock;\nstart();",
		"assigned.ts":
			"const use = (value: unknown): unknown => value;\nlet start;\nuse((start = acquireBenchLock));",
		"returned.ts": "export const f = () => acquireBenchLock;",
		"list.ts": "export const starts = [acquireBenchLock];",
		"call.ts": "acquireBenchLock.call(null);",
		"apply.ts": "Reflect.apply(acquireBenchLock, null, []);",
		"key.ts": 'Object.keys(capabilities["linux"]);',
	}).map(([name, text]) => [`p/test/stored-${name}`, `${FIXED}${text}\n`]),
);

describe("the mentions of an exported runner", () => {
	it("judges a call past an assertion, parentheses, a cast, type arguments, an optional chain, or a namespace's key or pattern", async () => {
		const files = written(CALLED, ALIAS);
		expect(await refused(files)).toEqual(allRefused(files));
		expect(await refused(written(CALLED, STATUS))).toEqual([]);
	});

	it("refuses a call by an expression that only ends in a runner, by another function or by a key it can't read, and a runner handed on, whatever it is given", async () => {
		const files = written(UNREAD, STATUS);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("judges a call that reads like a method's declaration", async () => {
		const files = { ...written(DECLARED, ALIAS), ...SHELLS };
		expect(await refused(files)).toEqual(allRefused(files));
		expect(await refused(written(DECLARED, STATUS))).toEqual([]);
	});

	it("judges a call beside another binding of the runner's name", async () => {
		const files = written(SHADOWED, ALIAS);
		expect(await refused(files)).toEqual(allRefused(files));
		// A loop that counts with the name compares and hands on what the reader takes for the runner.
		const loops = written(only(SHADOWED, "git-loop.ts", "capture-loop.ts"), STATUS);
		expect(await refused(written(SHADOWED, STATUS))).toEqual(allRefused(loops));
	});

	it("refuses a JSX element by a runner's name", async () => {
		expect(await refused(ELEMENTS)).toEqual(allRefused(ELEMENTS));
		// A file the reader can't read for such a blank is refused whole.
		const blanks = await refused(BLANKS);
		expect(blanks.map((line) => line.replace(/: un(?:parsable|supported)$/, ""))).toEqual(
			Object.keys(BLANKS),
		);
	});

	it("refuses a call of the kit's execSync by a key of a module that exports it again", async () => {
		const files = {
			"p/m/all.ts": `export * from ${EXEC};\n`,
			"p/test/key.ts": `import * as m from "../m/all.ts";\nm["execSync"](${ALIAS.exec});\n`,
		};
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("holds a mention that runs nothing, and another thing's member or name", async () => {
		expect(await refused(HELD)).toEqual([]);
	});

	it("holds what files do with a runner that takes nothing of its caller's, and refuses it stored or handed on otherwise", async () => {
		expect(await refused({ ...KEPT, ...STORED })).toEqual(allRefused(STORED));
	});
});

const IMPORTS = "tools/verify/lib/imports.ts";

// Each rule, a change that takes it out of a copy of the library, and the modules only it refuses.
const RULES: readonly (readonly [
	rule: string,
	from: string,
	to: string,
	files: Readonly<Record<string, string>>,
])[] = [
	[
		"a namespace's member is read by a string key",
		'(tokens[at + 1]?.value ?? "") : keyIn(at);',
		'(tokens[at + 1]?.value ?? "") : "";',
		written(only(CALLED, "git-key.ts", "capture-key.ts"), ALIAS),
	],
	[
		"a pattern of a namespace binds what it takes",
		" && bind(value.space, name),",
		",",
		written(only(CALLED, "git-pattern.ts", "capture-pattern-as.ts"), ALIAS),
	],
	[
		"a name taken from a namespace isn't handed on",
		"!handed.some((own) => own.name === name.local) && bind(",
		"bind(",
		written(only(UNREAD, "git-whole-handed.ts", "capture-whole-default.ts"), STATUS),
	],
	[
		"a call before a block or a colon is a declaration only among members",
		"return leads && bodied && holdsMembers(tokens, openerBefore(tokens, k));",
		"return leads && bodied;",
		written(only(DECLARED, "git-block.ts", "capture-case-comma.ts"), ALIAS),
	],
	[
		"a private member named function declares nothing",
		'const member = memberDot(tokens, word - 1) || isPunct(tokens[word - 1], "#");',
		"const member = memberDot(tokens, word - 1);",
		written(only(DECLARED, "git-private-function.ts", "capture-private-function.ts"), ALIAS),
	],
	[
		"another binding of the runner's name turns nothing off",
		"if (value === undefined || returns) continue;",
		"if (value === undefined || returns || (bindingAt(k) >= 0 && !imported(tokens, bindingAt(k)))) continue;",
		written(only(SHADOWED, "git-function.ts", "capture-class.ts"), ALIAS),
	],
	[
		"a comma's last place is no runner's name",
		'const grouped = tokens.slice(ref.start, start).some((token) => isPunct(token, ","));',
		"const grouped = false;",
		written(only(UNREAD, "git-comma.ts", "capture-comma.ts"), STATUS),
	],
	[
		"a runner that takes a value of its caller's is handed to nothing",
		"(!takes && plainUse(tokens, ref))",
		"plainUse(tokens, ref)",
		written(only(UNREAD, "git-argument.ts", "capture-shorthand.ts", "git-parameter.ts"), STATUS),
	],
	[
		"a pattern's default value is no name it binds",
		'if (at !== from && !named && !(isPunct(tokens[from], ".") && at === from + 3)) return false;',
		"",
		written(only(UNREAD, "git-pattern-list.ts", "capture-pattern-object.ts"), STATUS),
	],
	[
		"a mock's member hands on the mock",
		'return name === "mock" || mockCalls(tokens, start, at);',
		"return true;",
		written(only(UNREAD, "git-mocked-cleared.test.ts", "capture-mocked-cleared.test.ts"), STATUS),
	],
	[
		"a JSX element's name is a mention",
		"options.jsx === true ? text.matchAll(ELEMENT_NAME) : []",
		"[]",
		Object.fromEntries(Object.entries(ELEMENTS).slice(0, 3)),
	],
];

describe("the reader of a runner's mentions, each rule taken out of a copy of the library", () => {
	it.each(RULES)(
		"%s",
		async (_rule, from, to, files) => {
			expect(await refused(files)).toEqual(allRefused(files));
			expect(await refused(files, libraryCopy(copies, { file: IMPORTS, from, to }))).toEqual([]);
		},
		60_000,
	);

	it("a call is read past what wraps its callee, and refused unread without that", async () => {
		const files = written(only(CALLED, "git-group.ts", "capture-cast.ts"), STATUS);
		const [from, to] = ["callAfter(tokens, chained(ref.end));", "callAfter(tokens, end);"];
		expect(await refused(files)).toEqual([]);
		expect(await refused(files, libraryCopy(copies, { file: IMPORTS, from, to }))).toEqual(
			allRefused(files),
		);
	}, 60_000);
});
