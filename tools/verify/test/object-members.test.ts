import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { allRefused, importsCopy, type Library, moduleRefusals } from "./module-check.ts";
import type { TempRepo } from "./temp-repo.ts";

// The members every object has that hand it, its prototype or its constructor on, or set a key of
// it by a call, read of the global object, of process and of either environment.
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

const MEMBERS = [
	...["valueOf", "constructor", "__proto__", "__defineGetter__", "__defineSetter__"],
	...["__lookupGetter__", "__lookupSetter__"],
];
const OBJECTS = [
	["global", "globalThis"],
	["process", "process"],
	["env", "process.env"],
	["meta", "import.meta.env"],
] as const;
// Each member of each object: called, only read, and called by a string key.
const EACH = Object.fromEntries(
	OBJECTS.flatMap(([at, object]) =>
		MEMBERS.flatMap((name) => [
			[`${at}-${name}-call`, `${object}.${name}("a", f);`],
			[`${at}-${name}-read`, `const held = ${object}.${name};`],
			[`${at}-${name}-key`, `${object}["${name}"]("a", f);`],
		]),
	),
);

const NODE_OPTIONS = '.NODE_OPTIONS = "--require ./gen/x.cjs";';
const GLOBAL = {
	written: 'globalThis.valueOf().process = { execPath: "/bin/sh" };',
	"written-cast": '(globalThis.valueOf() as any).process = { execPath: "/bin/sh" };',
	eval: "globalThis.valueOf().eval(\"import('./gen/x.mjs')\");",
	getter: 'globalThis.__defineGetter__("process", () => ({ execPath: "/bin/sh" }));',
	looked: 'globalThis.__lookupGetter__("process")().execPath = "/bin/sh";',
	cast: "(globalThis as any).valueOf().process = {};",
	asserted: "globalThis!.valueOf().process = {};",
	optional: "globalThis?.valueOf().process.kill(1);",
	"optional-call": "globalThis.valueOf?.().process.kill(1);",
	self: "globalThis.self.valueOf().process = {};",
	window: "window.valueOf().process = {};",
	template: "globalThis[`valueOf`]().process = {};",
	compared: "const same = globalThis.valueOf === other;",
	tagged: "globalThis.valueOf`x`.process = {};",
};
// Each member taken off the global object by a keyed call.
const KEYED = Object.fromEntries(
	MEMBERS.flatMap((name) => [
		[`${name}-reflected`, `const hand = Reflect.get(globalThis, "${name}");`],
		[`${name}-spied`, `vi.spyOn(globalThis, "${name}");`],
	]),
);
const ENV = {
	written: `process.env.valueOf()${NODE_OPTIONS}`,
	assigned: 'Object.assign(process.env.valueOf(), { NODE_OPTIONS: "--require ./gen/x.cjs" });',
	"constant-key": `const key = "valueOf";\nprocess.env[key]()${NODE_OPTIONS}`,
	template: `process.env[\`valueOf\`]()${NODE_OPTIONS}`,
	cast: `(process.env as any).valueOf()${NODE_OPTIONS}`,
	asserted: `process.env!.valueOf()${NODE_OPTIONS}`,
	optional: "process.env?.valueOf().NODE_OPTIONS;",
	"optional-call": "process.env.valueOf?.().NODE_OPTIONS;",
	global: `globalThis.process.env.valueOf()${NODE_OPTIONS}`,
	alias: `const env = process.env;\nenv.valueOf()${NODE_OPTIONS}`,
	imported: `import { env } from "node:process";\nenv.valueOf()${NODE_OPTIONS}`,
	"in-a-pattern": `const { env } = process;\nenv.valueOf()${NODE_OPTIONS}`,
	parameter: `function fill(env = process.env) {\n\tenv.valueOf()${NODE_OPTIONS}\n}`,
	given: `function fill(env) {\n\tenv.valueOf()${NODE_OPTIONS}\n}\nfill(process.env);`,
};
const META = {
	written: `import.meta.env.valueOf()${NODE_OPTIONS}`,
	"constant-key": `const key = "valueOf";\nimport.meta.env[key]()${NODE_OPTIONS}`,
	cast: `(import.meta.env as any).valueOf()${NODE_OPTIONS}`,
	asserted: `import.meta.env!.valueOf()${NODE_OPTIONS}`,
	optional: "import.meta.env?.valueOf().NODE_OPTIONS;",
	alias: `const env = import.meta.env;\nenv.valueOf()${NODE_OPTIONS}`,
};
const named = (at: string, forms: Readonly<Record<string, string>>): Record<string, string> =>
	Object.fromEntries(Object.entries(forms).map(([name, text]) => [`${at}-${name}`, text]));

describe("a member every object has, on the global object, process and either environment", () => {
	it("is refused on each of them by its name and by a string key, called or not", async () => {
		const files = tests(EACH);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("is refused past a cast, an assertion, an optional chain and an alias, whatever its value is used for", async () => {
		const files = tests({
			...named("global", { ...GLOBAL, ...KEYED }),
			...named("env", ENV),
			...named("meta", META),
		});
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("is refused as a name a pattern takes, as Reflect.get's key and through a let", async () => {
		const files = tests({
			alias: "const g = globalThis;\ng.valueOf().process = {};",
			pattern: "const { valueOf: hand } = globalThis;",
			"pattern-proto": "const { __proto__: held } = globalThis;\nheld.process = {};",
			"pattern-string": 'const { "valueOf": hand } = globalThis;',
			"process-pattern": "const { valueOf: hand } = process;",
			"process-pattern-env": `const { env: { __proto__: held } } = process;\nheld${NODE_OPTIONS}`,
			"process-pattern-key": `const { env: { ["__proto__"]: held } } = process;\nheld${NODE_OPTIONS}`,
			"process-reflected": 'const hand = Reflect.get(process, "valueOf");',
			"env-let": `let env = process.env;\nenv.valueOf()${NODE_OPTIONS}`,
			"env-pattern": `const { __proto__: held } = process.env;\nheld${NODE_OPTIONS}`,
			"env-held": "const hand = process.env.valueOf;\nhand.call(process.env);",
			"env-reflected": 'const hand = Reflect.get(process.env, "valueOf");',
			"meta-pattern": `const { __proto__: held } = import.meta.env;\nheld${NODE_OPTIONS}`,
			"meta-pattern-env": `const { env: { __proto__: held } } = import.meta;\nheld${NODE_OPTIONS}`,
			"meta-key": `import.meta["env"].valueOf()${NODE_OPTIONS}`,
		});
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("passes the members that hand nothing on, another object's own, and the plain reads", async () => {
		const files = tests({
			fetch: "await globalThis.fetch(url);",
			env: "const ci = process.env.CI;\nconst value = process.env[name]?.trim();",
			meta: "const mode = import.meta.env.MODE;",
			own: 'const has = process.env.hasOwnProperty("CI");\nconst same = process.env["hasOwnProperty"]("CI");',
			enumerable:
				'const has = process.env.propertyIsEnumerable("CI");\nconst of = process.env.isPrototypeOf(other);',
			text: "const text = process.env.toString();\nconst local = process.env.toLocaleString();",
			"global-own":
				'const has = globalThis.hasOwnProperty("fetch");\nconst text = globalThis.toString();',
			"meta-own": 'const has = import.meta.env.hasOwnProperty("MODE");',
			typeof: "const has = typeof globalThis.valueOf;\nconst same = other === globalThis.valueOf;",
			"another-object":
				"const n = amount.valueOf();\nconst window = dom.window;\nconst w = window.valueOf();",
		});
		expect(await refused(files)).toEqual([]);
	});
});

// Each rule: its text in lib/imports.ts and what replaces it in a copy, and forms the real check
// refuses that the copy passes.
const RULES: readonly (readonly [string, string, string, Readonly<Record<string, string>>])[] = [
	[
		"the global object's, by its name, a key or a keyed call",
		'const GLOBAL_CODE = new Set(["eval", "Function", ...OBJECT_MEMBERS]);',
		'const GLOBAL_CODE = new Set(["eval", "Function"]);',
		{
			...GLOBAL,
			...pick(KEYED, "valueOf-reflected", "valueOf-spied"),
			...pick(EACH, "global-valueOf-call", "global-valueOf-read", "global-valueOf-key"),
		},
	],
	[
		"process.env's",
		'&& handsOn(read)) {\n\t\t\treport("env", read.at);',
		'&& false) {\n\t\t\treport("env", read.at);',
		{ ...ENV, ...pick(EACH, "env-valueOf-call", "env-valueOf-read", "env-valueOf-key") },
	],
	[
		"import.meta.env's",
		'&& handsOn(read)) {\n\t\t\treport("import.meta.env", read.at);',
		'&& false) {\n\t\t\treport("import.meta.env", read.at);',
		{ ...META, ...pick(EACH, "meta-valueOf-call", "meta-valueOf-read", "meta-valueOf-key") },
	],
	[
		"a constant key's value names it too",
		'const keys = keyed ? keyValues(at, argumentsOf(tokens, at).close) : [name ?? ""];',
		'const keys = [name ?? ""];',
		{ ...pick(ENV, "constant-key"), ...named("meta", pick(META, "constant-key")) },
	],
	[
		"each of the seven",
		'...["valueOf", "constructor", "__proto__", "__defineGetter__", "__defineSetter__"],\n\t...["__lookupGetter__", "__lookupSetter__"],',
		'"valueOf",',
		pick(KEYED, ...MEMBERS.slice(1).map((name) => `${name}-spied`)),
	],
];

describe("mutations: each rule taken out lets the forms it refuses through", () => {
	it.each(RULES)(
		"%s",
		async (_rule, from, to, forms) => {
			const files = tests(forms);
			expect(await refused(files)).toEqual(allRefused(files));
			expect(await refused(files, importsCopy(copies, from, to))).toEqual([]);
		},
		60_000,
	);
});
