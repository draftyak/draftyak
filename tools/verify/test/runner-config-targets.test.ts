// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the samples are module text with templates.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runnerSettings } from "../lib/imports.ts";
import { allRefused, type Library, libraryCopy, moduleRefusals } from "./module-check.ts";
import type { LibraryChange, TempRepo } from "./temp-repo.ts";

// The members a runner config sets otherwise than by a plain =: as targets of assignment patterns
// and of loop heads, by compound and update operators, and past casts and parentheses.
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

// What the settings reader can't place in a text, as "key why".
const unplaced = (text: string): string[] =>
	runnerSettings(text).unplaced.map(({ call, why }) => `${call} ${why}`);

// A runner config outside any package that holds `statement`.
const config = (statement: string): string =>
	`const made = "a";\nconst config: any = { resolve: {}, test: {} };\n${statement}\nexport default config;\n`;

// A statement, the key it sets, and what the reader can't place in it.
type Row = readonly [statement: string, key: string, unplaced: readonly string[]];
const expectRows = (rows: readonly Row[]): void => {
	for (const [text, key, items] of rows) {
		expect([text, runnerSettings(text).keys.includes(key), unplaced(text)]).toEqual([
			text,
			true,
			items,
		]);
	}
};

const CACHE = ["fsModuleCache unread"];

describe("a runner config's member set otherwise than by a plain assignment", () => {
	it("reads a target of an assignment pattern by its key, set to a value it can't place", () => {
		expectRows([
			["[o.test.fsModuleCache] = [true];", "fsModuleCache", CACHE],
			['({ on: o.test["fsModuleCache"] } = { on: true });', "fsModuleCache", CACHE],
			["({ a: [, { b: o.test.dir }], c } = made);", "dir", ["dir unread"]],
			['[...o.test.setupFiles] = ["./gen/x.ts"];', "setupFiles", ["setupFiles computed"]],
			["[o.test] = [{}];", "test", ["test unread"]],
			["({ ...o.test } = made);", "test", ["test unread"]],
			["[o.build.outDir] = [out];", "outDir", ["outDir unread"]],
			["[o.plugins[0].load] = [hook];", "load", ["load unread"]],
			["[o.test.typecheck.enabled] = [true];", "enabled", ["enabled unread"]],
			["[(o.test as any).env] = [{}];", "env", ["env unread"]],
			["[(o.test.fsModuleCache)] = [true];", "fsModuleCache", CACHE],
			["[o.test!.fsModuleCache] = [true];", "fsModuleCache", CACHE],
			["[(<any>o.test.fsModuleCache), a] = [true];", "fsModuleCache", CACHE],
			["[a = 1, o.test.fsModuleCache!] = [0, true];", "fsModuleCache", CACHE],
			["({ in: o.test.fsModuleCache } = made);", "fsModuleCache", CACHE],
			["run(on ? made() : [o.test.fsModuleCache] = [true]);", "fsModuleCache", CACHE],
			["count--\n[o.test.fsModuleCache] = [true];", "fsModuleCache", CACHE],
			["count++\n[o.test.fsModuleCache] = [true];", "fsModuleCache", CACHE],
			["run(a, [o.test.fsModuleCache] = [true]);", "fsModuleCache", CACHE],
			["run({ a, b: [o.test.fsModuleCache] = [true] });", "fsModuleCache", CACHE],
			["[made(a = 1).test.fsModuleCache] = [true];", "fsModuleCache", CACHE],
			["[<() => void>o.test.fsModuleCache] = [true];", "fsModuleCache", CACHE],
			["[made`${a = 1}`.test.fsModuleCache] = [true];", "fsModuleCache", CACHE],
			// Refused by their keys.
			["[o.resolve.alias] = [{}];", "alias", []],
			["[o.root] = [here];", "root", []],
		]);
		expect(unplaced("[o.test[key]] = [true];")).toEqual(["key unread"]);
		expect(unplaced("list[o.test] = 1;")).toEqual(["key unread"]);
		expect(runnerSettings("[o.test.dir, a] = [at(), 1];").unplaced).toEqual([
			{ call: "dir", why: "unread", tokens: "dir , a ] = [ at ( ) , 1 ]" },
		]);
		expect(runnerSettings('[plugin["load"]] = [hook];').unplaced).toEqual([
			{ call: "load", why: "unread", tokens: 'plugin [ "load" ] ] = [ hook ]' },
		]);
	});

	it("reads the target of a for-of, for-in or for-await head the same", () => {
		expectRows([
			["for (o.test.fsModuleCache of [true]);", "fsModuleCache", CACHE],
			['for (o.test["pool"] in pools);', "pool", ["pool computed"]],
			["for await (o.test.fsModuleCache of list);", "fsModuleCache", CACHE],
			["for (o.test of [{}]);", "test", ["test unread"]],
			["for ([o.test.fsModuleCache] of list);", "fsModuleCache", CACHE],
			["for ([o.test.pool] in pools);", "pool", ["pool computed"]],
			["for ({ of: o.test.fsModuleCache } of list);", "fsModuleCache", CACHE],
			["for ((o.test.fsModuleCache as any) of list);", "fsModuleCache", CACHE],
			["for (o.test.fsModuleCache as any in made);", "fsModuleCache", CACHE],
			['for (of["fsModuleCache"] of list);', "fsModuleCache", CACHE],
			["for (each of [o.test.fsModuleCache] = [true]);", "fsModuleCache", CACHE],
			["for (each as Set<any> of [o.test.fsModuleCache] = [true]);", "fsModuleCache", CACHE],
		]);
		expect(unplaced("for (o.test[key] of [true]);")).toEqual(["key unread"]);
	});

	it("reads a member a compound or an update operator sets the same", () => {
		const compound = ["+", "-", "*", "/", "%", "**", "<<", ">>", ">>>", "&", "|", "^"];
		expectRows([
			...compound.map((mark): Row => [`o.test.fsModuleCache ${mark}= 1;`, "fsModuleCache", CACHE]),
			['o.test["setupFiles"] += "./gen/x.ts";', "setupFiles", ["setupFiles computed"]],
			["o.test.fsModuleCache++;", "fsModuleCache", CACHE],
			['o.test["fsModuleCache"]--;', "fsModuleCache", CACHE],
			["++o.test.fsModuleCache;", "fsModuleCache", CACHE],
			["run(--(o.test.fsModuleCache as any));", "fsModuleCache", CACHE],
			["if (++o.test.fsModuleCache != 1) run();", "fsModuleCache", CACHE],
			["if (++o.test.fsModuleCache < 1) run();", "fsModuleCache", CACHE],
			["++o.test.fsModuleCache\nrun();", "fsModuleCache", CACHE],
			["++new Box<Test>(o).test.fsModuleCache;", "fsModuleCache", CACHE],
			["++<any>o.test.fsModuleCache;", "fsModuleCache", CACHE],
			["++class A extends B { static o = o; }.o.fsModuleCache;", "fsModuleCache", CACHE],
			["++function made() { return o; }().test.fsModuleCache;", "fsModuleCache", CACHE],
			["++async function made() {}.o.fsModuleCache;", "fsModuleCache", CACHE],
			["++this.#o.test!.fsModuleCache;", "fsModuleCache", CACHE],
			["++made`x`.test.fsModuleCache;", "fsModuleCache", CACHE],
			["++made<Test>`x`.test.fsModuleCache;", "fsModuleCache", CACHE],
			["++o.test.fsModuleCache\n!run();", "fsModuleCache", CACHE],
			['++o.test.fsModuleCache\n"x";', "fsModuleCache", CACHE],
		]);
		expect(unplaced("o.test[key] += 1;\n++o.test[key];")).toEqual(["key unread", "key unread"]);
	});

	it("reads a member assigned past casts, assertions and parentheses with its value", () => {
		expectRows([
			["(o.test.fsModuleCache) = true;", "fsModuleCache", CACHE],
			["(o.test.fsModuleCache as any) ||= true;", "fsModuleCache", CACHE],
			["o.test.fsModuleCache! = true;", "fsModuleCache", CACHE],
			["(o.test.fsModuleCache satisfies any) = true;", "fsModuleCache", CACHE],
			["(o.test.fsModuleCache as typeof of) = true;", "fsModuleCache", CACHE],
			['yield["fsModuleCache"] = true;', "fsModuleCache", CACHE],
			['await["fsModuleCache"] = true;', "fsModuleCache", CACHE],
			['(o.test["setupFiles"]) = "./setup.ts";', "setupFiles", []],
		]);
		expect(runnerSettings('(o.test.setupFiles) = "./setup.ts";').values).toEqual([
			{ key: "setupFiles", value: "./setup.ts" },
		]);
		expect(unplaced("(o.test[key]) = true;")).toEqual(["key unread"]);
	});

	it("reports a target with a default as one it can't read, whatever its key", () => {
		for (const text of [
			'[o.test.setupFiles = "./setup.ts"] = made;',
			'({ a: o.test["setupFiles"] = "./setup.ts" } = made);',
			'[(o.test.setupFiles) = "./setup.ts"] = made;',
			'for ([[o.test.setupFiles = "./setup.ts"] = []] of made);',
			"[o.count = 1] = made;",
		]) {
			expect([text, unplaced(text)]).toEqual([text, ["key unread"]]);
		}
	});

	it("passes other members' targets, defaults, types and members only read", () => {
		const rows: readonly (readonly [string, readonly string[]])[] = [
			["[o.count, o.other] = [1, 2];\nfor (o.count of [1]);", ["count", "other", "count"]],
			["o.count += 1;\no.count++;\n--(o.count);", ["count", "count", "count"]],
			["for (const each of list) counts.passed++;", ["passed"]],
			["[a = o.test.dir, b = [o.test]] = made;", []],
			["({ a: b = o.test.dir } = made);", ["a"]],
			["({ a, ...options } = made);\n[b, ...include] = made;", ["a"]],
			["const { a, ...options } = made;", ["a"]],
			["const [a = o.test.dir] = made;", []],
			["if (o.test.dir in made) run();\nconst has = [o.test.dir in made, o.test];", []],
			["for (const each of o.test.include) run(each);", []],
			["for (const { a } of [o.test, o.dir]) run(a);", ["a"]],
			["for (let i = 0, all = o.test; i < all; i++) run([o.dir]);", []],
			["void (o.test != a || o.test! == a || o.test >= a);", []],
			["while (++i < list.length) if (most > list[i]) run(o.test);", []],
			["++i\nrun(o.test, o.dir);", []],
			["o.test\n++i;", []],
			["i++\n(o.test);", []],
			["if ((++i < n) > (o.test)) run();", []],
			["for (o.count = 1; o.count < 3; o.count++) run();", ["count", "count"]],
			["for (; o.test in made; ) run();", []],
			["for (const each in o.test in made) run(each);", []],
			["for ({ a } in o.test in made) run(a);", ["a"]],
			["[o.tag`${o.count = 1}`.name] = [made];", ["count", "name"]],
			['let t: { a: string; b: Config["test"] } = made;', []],
			["void (made as (options: { test: string; mode: string }) => string);", []],
			["function as(options: { test: string; mode: string }) {}", []],
			['const f = ({ a }: { b?: Config["test"] } = {}) => a;', ["a"]],
			['function f(a: number, [b]: [Config["test"]] = made) {}', []],
			['function f(a: Base & { b: Config["test"] } = made) {}', []],
			['let t: Base | { b: Config["test"] } = made;', []],
			['const t: [Config["test"]] = made;', []],
			['let t: [Config["test"]] = made;', []],
			['var t: [Config["test"]] = made;', []],
			["function* g() {\n\tyield [o.test, o.dir];\n}", []],
		];
		for (const [text, keys] of rows) {
			const settings = runnerSettings(text);
			expect([text, settings.keys, settings.unplaced]).toEqual([text, keys, []]);
		}
	});

	it("reads a slash after a member in parentheses as one it can't settle, and sets no member by it", () => {
		const settings = runnerSettings("if (o.test.dir) /=x/.exec(name);");
		expect(settings.keys).toEqual([]);
		expect(settings.unplaced).toEqual([{ call: "/", why: "unread", tokens: "/=x/" }]);
	});

	it("keeps one item for a pattern that binds an env by default", () => {
		const text = "const { probe = run, waitMs = 2_000, env = process.env } = options;";
		const settings = runnerSettings(text);
		expect(settings.keys).toEqual([]);
		expect(unplaced(text)).toEqual(["env unread"]);
	});

	it("refuses a runner config, or a module it loads, that sets a member so", async () => {
		const forms = {
			a: "[config.test.fsModuleCache] = [true];",
			b: "({ on: config.test.fsModuleCache } = { on: true });",
			c: '[config.test["fsModuleCache"] = true] = [];',
			d: "for (config.test.fsModuleCache of [true]);",
			e: 'for (config.test.pool in { "./gen/pool.mjs": 0 });',
			f: "config.test.fsModuleCache |= 1;",
			g: "++config.test.fsModuleCache;",
			h: "(config.test.fsModuleCache as any) = true;",
			i: "[config.resolve.alias] = [{ x: made }];",
			j: "[config.test[made]] = [true];",
			k: "[config.mode] = [made];",
		};
		const files: Record<string, string> = {};
		for (const [name, statement] of Object.entries(forms)) {
			files[`${name}/vitest.config.ts`] = config(statement);
		}
		const loaded = {
			"m/vitest.config.ts": 'import { shared } from "./settings.ts";\nexport default shared;\n',
			"m/settings.ts":
				"export const shared: any = { test: {} };\nfor (shared.test.fsModuleCache of [true]);\n",
		};
		const plain = {
			"p/vitest.config.ts": config("[config.name, config.count] = [made, made];"),
			"q/vitest.config.ts": config("for (config.name of [made]) config.count += config.test.a;"),
		};
		expect(await refused({ ...files, ...loaded, ...plain })).toEqual(
			[...Object.keys(files), "m/vitest.config.ts"].map((file) => `${file}: unsupported`).sort(),
		);
	}, 60_000);
});

const change = (from: string, to: string): LibraryChange => ({
	file: "tools/verify/lib/imports.ts",
	from,
	to,
});

// Each rule: its text in lib/imports.ts and what replaces it in a copy, a statement, whether the
// check passes a runner config that holds it and the copy's refuses it, or the reverse, and the
// other text that holds the rule, taken out with it.
const RULES: readonly (readonly [string, string, string, string, boolean, LibraryChange?])[] = [
	[
		"a pattern's and a head's target is read",
		"const target = targetedTo >= 0;",
		"const target = false;",
		"[config.test.fsModuleCache] = [true];",
		false,
	],
	[
		"a target with a default is refused",
		"if (key === null || (equals && target)) unread(k, until);",
		"if (key === null) unread(k, until);",
		"[config.count = 1] = [];",
		false,
	],
	[
		"a default's own value is no target",
		'else if (isPunct(token, "=") && !isPunct(tokens[k + 1], ">")) return -1;',
		"",
		"let first;\n[first = config.test.fsModuleCache] = [];",
		true,
	],
	[
		"an in outside a for head sets nothing",
		'return clause && isName(tokens[lead], "for") ? argumentsOf(tokens, open).close : -1;',
		"return clause ? argumentsOf(tokens, open).close : -1;",
		"if (config.test.fsModuleCache in config) config.count = 1;",
		true,
	],
	[
		"a type before an = is no pattern",
		"const assignment = typeAt(tokens, open) ? -1 : valueEnd(tokens, past + 1);",
		"const assignment = valueEnd(tokens, past + 1);",
		'let type: { a: Config["fsModuleCache"] } = config;',
		true,
		change("const types = typePositions(tokens);", "const types = new Set<number>();"),
	],
	[
		"a tagged template before a target is passed over",
		'if (token?.type === "value" && token.value === "`") {',
		"if (false) {",
		"[config.tag`${config.count = 1}`.fsModuleCache] = [true];",
		false,
	],
	[
		"a compound operator sets",
		"COMPOUND.test(text.slice(tokens[after]?.start ?? text.length));",
		"false;",
		"config.test.fsModuleCache |= 1;",
		false,
	],
	[
		"an update operator after a member sets it",
		'(["++", "--"].some((mark) => isPunct(tokens[after], mark)) && endsValue(tokens, after)) ||',
		"",
		"config.test.fsModuleCache++;",
		false,
	],
	[
		"an update operator before a member sets it",
		"if (update && !endsValue(tokens, k, true)) operandEnds(tokens, k, operands);",
		"",
		"++config.test.fsModuleCache;",
		false,
	],
	[
		"an assignment past a cast sets",
		"if (target || (equals ? word || after > end + 1 : changed)) {",
		"if (target || (equals ? word : changed)) {",
		"(config.test.fsModuleCache as any) = true;",
		false,
	],
	[
		"a variable named yield holds members",
		'["yield", "await"].some((each) => isName(tokens[k - 1], each));',
		"false;",
		'yield["fsModuleCache"] = true;',
		false,
	],
	[
		"a variable named of holds members in a for head",
		'const named = isName(before, "of") && !headBefore(tokens, at - 1);',
		"const named = false;",
		'for (of["fsModuleCache"] of [true]);',
		false,
	],
	[
		"a pattern starts on the line after an update",
		'if (isPunct(before, "++") || isPunct(before, "--")) return false;',
		"",
		"config.count++\n[config.name] = [made];",
		true,
	],
];

describe("mutations: a copy without each rule takes its row the other way", () => {
	it.for(RULES)("%s", { timeout: 60_000 }, async ([, from, to, statement, passes, other]) => {
		const files = { "a/vitest.config.ts": config(statement) };
		const [real, mutated] = passes ? [[], allRefused(files)] : [allRefused(files), []];
		expect(await refused(files)).toEqual(real);
		const changes = [change(from, to), ...(other === undefined ? [] : [other])];
		expect(await refused(files, libraryCopy(copies, ...changes))).toEqual(mutated);
	});
});
