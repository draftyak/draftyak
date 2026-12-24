// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the samples are module text with templates.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runnerSettings } from "../lib/imports.ts";
import { allRefused, importsCopy, type Library, moduleRefusals } from "./module-check.ts";
import type { TempRepo } from "./temp-repo.ts";

// A runner config's test.typecheck, by which Vitest runs tsc, set by a member, an alias or a call
// rather than in the config's literal, spelled with escapes, or given a value but false or a literal.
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

// A backslash, so escapes reach the reader as source text.
const bs = "\\";

// What the settings reader can't place in a text, as "key why".
const unplaced = (text: string): string[] =>
	runnerSettings(text).unplaced.map(({ call, why }) => `${call} ${why}`);

const expectRows = (rows: readonly (readonly [string, readonly string[]])[]): void => {
	for (const [text, items] of rows) expect([text, unplaced(text)]).toEqual([text, items]);
};

// A config whose test.typecheck is `value`.
const valued = (value: string): string => `export default { test: { typecheck: ${value} } };`;

// A runner config outside any package that holds `statement`.
const config = (statement: string): string =>
	`const made: any = { enabled: true };\nconst config: any = { test: {} };\n${statement}\nexport default config;\n`;

const WHOLE = ["typecheck unread"];
const ENABLED = ["enabled unread"];

describe("a runner config's typecheck set outside its literal", () => {
	it("reads a member set below it by its key, whatever its value or its object's name", () => {
		expectRows([
			["o.test.typecheck.enabled = true;", ENABLED],
			['o.test.typecheck["enabled"] = false;', ENABLED],
			['o["test"]["typecheck"]["only"] = !1;', ["only unread"]],
			["o.test.typecheck.enabled ||= on;", ENABLED],
			[`o.test.typecheck.${bs}u0065nabled = true;`, ENABLED],
			[`o.test.typecheck["en${bs}x61bled"] = true;`, ENABLED],
			["[o.test.typecheck.enabled] = [true];", ENABLED],
			["for (o.test.typecheck.enabled of [true]);", ENABLED],
			["(o.test.typecheck.enabled as any) = true;", ENABLED],
			["const checks = o.test.typecheck;\nchecks.build = true;", ["build unread"]],
			['const { test } = o;\ntest.typecheck.tsconfig = "./cfg.json";', ["tsconfig unread"]],
			["const { typecheck: checks } = o.test;\nchecks.exclude = [];", WHOLE],
			["o.test.typecheck[key] = true;", ["key unread"]],
			['o.test.typecheck["en" + "abled"] = true;', ["key unread"]],
			["o.test.typecheck.exclude = [name];", []],
			["if (o.test.typecheck) o.test.typecheck.exclude = [...excluded];", []],
			["o.coverage = { enabled: false };", []],
		]);
	});

	it("reads it set whole by a member as the literal's key is read", () => {
		expectRows([
			['o.test["typecheck"] = { enabled: true };', ENABLED],
			["o.test.typecheck ??= { enabled: true };", ENABLED],
			["o.test.typecheck ||= options;", WHOLE],
			["o.test.typecheck &&= { ...options };", WHOLE],
			[`o.test.typ${bs}u{65}check = options;`, WHOLE],
			[`o.test["${bs}x74ypecheck"] = options;`, WHOLE],
			["[o.test.typecheck] = [options];", WHOLE],
			["(o.test.typecheck as any) = options;", WHOLE],
			['o.test["typecheck"] = { exclude: [] };', []],
			["o.test.typecheck = false;", []],
			["o.test.typecheck ??= {};", []],
		]);
	});

	it("takes false or one literal for its value, with no spread and none of the keys that run tsc", () => {
		expectRows([
			...["false", "{}", "{ exclude: [], ignoreSourceErrors: true }"].map(
				(value) => [valued(value), []] as const,
			),
			...["true", '"on"', "1", "[]", "null", "undefined", "(false)", "false || options"].map(
				(value) => [valued(value), WHOLE] as const,
			),
			...["options", "o.typecheck", "made()", "new Checks()", "on ? {} : options"].map(
				(value) => [valued(value), WHOLE] as const,
			),
			...["function () {}", "() => {}", "{ ...options }", "{ ...{ exclude: [] } }"].map(
				(value) => [valued(value), WHOLE] as const,
			),
			[valued("class { static enabled = true; }"), WHOLE],
			...["false", "false || true", "!false"].map(
				(value) => [valued(`{ enabled: ${value} }`), ENABLED] as const,
			),
			[valued("{ enabled: true, enabled: false }"), [...ENABLED, ...ENABLED]],
			[valued(`{ ${bs}u0065nabled: true }`), ENABLED],
			[valued("{ [key]: true }"), ["key unread"]],
		]);
	});

	it("reads its methods, a generator's among them", () => {
		expectRows([
			[valued("{ enabled() {} }"), ENABLED],
			[valued("{ *enabled() {} }"), ENABLED],
			[valued("{ exclude: [], async *enabled() {} }"), ENABLED],
			[valued("{ *[key]() {} }"), ["key unread"]],
			["export default { test: { typecheck() {} } };", WHOLE],
			["export default { test: { *typecheck() {} } };", WHOLE],
			["export default { a: 2 * test, b: 3 * typecheck };", []],
		]);
	});

	it("refuses the calls that set its keys unseen, by any name they are reached by", () => {
		expectRows([
			["Object.assign(o.test.typecheck, options);", ["assign unread"]],
			['Object["assign"](o.test, made);', ["Object unread", "assign unread"]],
			["Object[name](o.test, made);", ["Object unread"]],
			["const { assign } = Object;", ["assign unread", "Object unread"]],
			["const all = [Object];", ["Object unread"]],
			["o.test = Object.create(null, made);", ["test unread", "Object unread"]],
			['const more = Object.groupBy([1], () => "ena" + "bled");', ["groupBy unread"]],
			['globalThis["Reflect"].set(o.test, name, options);', ["Reflect unread"]],
			["o.test.__defineGetter__(name, () => options);", ["__defineGetter__ unread"]],
			['o.test["__defineSetter__"](name, run);', ["__defineSetter__ unread"]],
			["const made = new Proxy({}, handler);", ["Proxy proxy"]],
			["Object.keys(o.test.typecheck);\nObject.entries(o).map(run);", []],
			['const steps = ["create", "keys"];', []],
		]);
	});

	it("reads what a template's substitution sets, at any depth, and leaves a redirecting name there to that name's rule", () => {
		expectRows([
			["const name = `${(o.test.typecheck.enabled = true)}`;", ENABLED],
			["const name = `${(o.test.typecheck = options)}`;", WHOLE],
			["const name = `a${`b${run({ typecheck: options })}`}`;", WHOLE],
			["const name = `${o.test.typecheck.enabled} ${on ? { exclude } : o.test}`;", []],
			["const name = `${(o.resolve.alias = x)}`;\no.resolve.alias = x;", ["alias unread"]],
		]);
	});

	it("refuses a runner config by each of those forms", async () => {
		const statements = [
			"config.test.typecheck.enabled = false;",
			'config.test["typecheck"] = { enabled: true };',
			"config.test.typecheck ??= made;",
			`config.test.typ${bs}u0065check = made;`,
			`config.test["${bs}x74ypecheck"] = made;`,
			"Object.assign(config.test.typecheck, made);",
			"const { typecheck: checks } = config.test;\nchecks.exclude = [];",
			"config.test.typecheck = {};\nconst checks = config.test.typecheck;\nchecks.enabled = true;",
			"config.test.typecheck = { ...made };",
			"config.test.typecheck = true;",
			"config.test.typecheck = { *enabled() {} };",
			'globalThis["Reflect"].set(config.test, "type" + "check", made);',
			"const name = `${(config.test.typecheck = made)}`;",
		];
		const files = Object.fromEntries(
			statements.map((statement, k) => [`c${k}/vitest.config.ts`, config(statement)]),
		);
		const passing = {
			"p/vitest.config.ts": config("config.test.typecheck = false;"),
			"q/vitest.config.ts": config(
				'config.test["typecheck"] = {};\nconfig.test.typecheck.exclude = ["gen/a.ts"];',
			),
		};
		expect(await refused({ ...files, ...passing })).toEqual(allRefused(files));
	}, 60_000);
});

// Each rule: its text in lib/imports.ts and what replaces it in a copy, a statement, and whether the
// check passes a runner config that holds it and the copy's refuses it, or the reverse.
const RULES: readonly (readonly [string, string, string, string, boolean])[] = [
	[
		"typecheck may be false",
		'const off = end === start + 1 && isName(tokens[start], "false");',
		"const off = false;",
		"config.test.typecheck = false;",
		true,
	],
	[
		"typecheck may be no other word",
		'const off = end === start + 1 && isName(tokens[start], "false");',
		'const off = end === start + 1 && tokens[start]?.type === "name";',
		"config.test.typecheck = made;",
		false,
	],
	[
		"typecheck may be nothing that starts with false",
		'const off = end === start + 1 && isName(tokens[start], "false");',
		'const off = isName(tokens[start], "false");',
		"config.test.typecheck = false || made;",
		false,
	],
	[
		"a logical assignment sets it",
		"if (logical === undefined || !isPunct(next, logical)) return false;",
		"if (next !== undefined) return false;",
		"config.test.typecheck ??= made;",
		false,
	],
	[
		"a bracket write sets it",
		"settle(key, k, value, valueEnd(tokens, value));\n\t\t\t\t\tif",
		"if",
		'config.test["typecheck"] = made;',
		false,
	],
	[
		"an escape in a name is decoded",
		"const cooked = escaped(text, j);\n\t\t\t\t\tname += cooked.text;",
		"const cooked = escaped(text, j);\n\t\t\t\t\tname += text.slice(j, cooked.end);",
		`config.test.typ${bs}u0065check = made;`,
		false,
	],
	[
		"an escape in a string is decoded",
		"const cooked = escaped(text, j);\n\t\t\tvalue += cooked.text;",
		"const cooked = escaped(text, j);\n\t\t\tvalue += text.slice(j, cooked.end);",
		`config.test["type${bs}x63heck"] = made;`,
		false,
	],
	[
		"a method named typecheck is refused",
		'else if (key === "typecheck") typecheckKey(key, k, methodEnd(tokens, k));',
		"",
		"const more = { typecheck() {} };",
		false,
	],
	[
		"a generator method's name is a key",
		'const star = isPunct(tokens[k - 1], "*") ? (isName(tokens[k - 2], "async") ? 2 : 1) : 0;',
		"const star = 0;",
		"config.test.typecheck = { *enabled() {} };",
		false,
	],
	[
		"an async generator method's name is a key",
		'const star = isPunct(tokens[k - 1], "*") ? (isName(tokens[k - 2], "async") ? 2 : 1) : 0;',
		'const star = isPunct(tokens[k - 1], "*") ? 1 : 0;',
		"config.test.typecheck = { async *enabled() {} };",
		false,
	],
	[
		"a template's substitutions are read",
		"const inside = k < substituted;",
		"const inside = false;\n\t\tif (k < substituted) continue;",
		"const name = `${(config.test.typecheck = made)}`;",
		false,
	],
	[
		"what a pattern's template assigns is no target of the pattern",
		'isPunct(token, "${") || isPunct(token, ";")',
		'isPunct(token, ";")',
		"[config.tag`${config.count = 1}`.name] = [made];",
		true,
	],
	[
		"Object's assign is refused",
		'"fromEntries", "assign"],',
		'"fromEntries"],',
		"Object.assign(config.test.typecheck, made);",
		false,
	],
	[
		"a setter's name in a string is refused",
		'const spelled = token.type === "string" && word !== null && UNSEEN_SETTERS.has(word);',
		"const spelled = false;",
		'globalThis["Reflect"].set(config.test, "type" + "check", made);',
		false,
	],
	[
		"Object is read only through a named member",
		'(called?.type !== "name" || isName(called, "create"));',
		'isName(called, "create");',
		"const all = Object;",
		false,
	],
	[
		"Object's create is refused",
		'(called?.type !== "name" || isName(called, "create"));',
		'called?.type !== "name";',
		"const more = Object.create(null, made);",
		false,
	],
	[
		"Object's groupBy is refused",
		'\t"groupBy",\n',
		"",
		'const more = Object.groupBy([1], () => "ena" + "bled");',
		false,
	],
	[
		"__defineGetter__ and __defineSetter__ are refused",
		'\t...["__defineGetter__", "__defineSetter__"],\n',
		"",
		'config.test.__defineGetter__("type" + "check", () => made);',
		false,
	],
];

describe("mutations: a copy without each rule takes its row the other way", () => {
	it.each(RULES)(
		"%s",
		async (_rule, from, to, statement, passes) => {
			const files = { "a/vitest.config.ts": config(statement) };
			const [real, mutated] = passes ? [[], allRefused(files)] : [allRefused(files), []];
			expect(await refused(files)).toEqual(real);
			expect(await refused(files, importsCopy(copies, from, to))).toEqual(mutated);
		},
		60_000,
	);
});
