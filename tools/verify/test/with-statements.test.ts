import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { scanModule } from "../lib/imports.ts";
import { capture } from "../lib/spawn.ts";
import {
	allRefused,
	CHILD_REQUIRE,
	importsCopy,
	type Library,
	moduleRefusals,
} from "./module-check.ts";
import { type TempRepo, tempRepo } from "./temp-repo.ts";

// A with statement in each block a statement can stand in: its body's names read its object's
// members in place of the bindings the module check reads. A method named with is none.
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

const unplaced = (text: string): string[] =>
	scanModule(text).unplaced.map(({ call, why }) => `${call}:${why}`);

// Each block, @ the with statement in it, which Node reaches: on is true, off() does nothing and
// count is a number.
const BLOCKS = [
	"L: { @ }",
	"L: M: { @ }",
	"L: { M: { @ } }",
	"if (on) L: { @ }",
	"off()\nL: { @ }",
	"count = on ? 1 : 2\nL: { @ }",
	"let: { @ }",
	"switch (1) { case 1: { @ } }",
	"switch (1) { case 0: case 1: { @ } }",
	"switch (1) { case (1): { @ } }",
	"switch (1) { case on ? 1 : 2: { @ } }",
	"switch (on) { case on ?? 2: { @ } }",
	"switch (1) { case off(), 1: { @ } }",
	"switch (1) { case 0: off()\ncase 1: { @ } }",
	"switch (1) { case 1: L: { @ } }",
	"switch (1) { default: { @ } }",
	"switch (1) { case 0: off()\ndefault: { @ } }",
	"try { none(); } catch { @ }",
	"count\n{ @ }",
	"'a'\n{ @ }",
	"1\n{ @ }",
	"seen[0]\n{ @ }",
	"count++\n{ @ }",
	"debugger\n{ @ }",
	"for (;;) { if (!on) break\n{ @ }\nbreak; }",
	"L: for (;;) { if (!on) break L\n{ @ }\nbreak; }",
	"for (let n = 0; n < 1; n++) { if (!on) continue\n{ @ } }",
	"(function () { if (!on) return\n{ @ } })();",
	"[...(function* () { yield\n{ @ } })()];",
];

// Methods and properties named with, @ a method: of an object, a class or a type.
const MEMBERS = [
	"const o = { @ };",
	"const o = { a: { @ } };",
	"const o = { default: { @ } };",
	"const o = { case: { @ } };",
	"const o = on ? 1 : { @ };",
	"const o = on ? count ? 1 : 2 : { @ };",
	"const o = on ?? count ? 1 : { @ };",
	"switch (1) { case 1: count = on ? 1 : { @ }; }",
	"function f() { return { a: { @ } }; }",
	"class A { @ }",
	"class A\n{ @ }",
	"let q: { with(a: string): number };",
	"let q = 1, r: { with(a: string): number };",
	"declare function f(): { with(a: string): number };",
	"const o = { with: 1 };",
	"const o = { a: { with: off(1) } };",
	"const o = [1].with(0, 2);",
];

const inside = (block: string, statement: string): string => block.replace("@", () => statement);
const METHOD = "with(a) { return a; }";

describe("a with statement in each block a statement can stand in", () => {
	it("refuses one after a label, a case, a default and a catch with no name, and in a block on a line of its own", () => {
		for (const block of BLOCKS) {
			const text = inside(block, "with (own) off(name);");
			expect([text, unplaced(text)]).toEqual([text, ["with:unread"]]);
		}
	});

	it("passes a method and a property named with", () => {
		for (const member of MEMBERS) {
			const text = inside(member, METHOD);
			expect([text, unplaced(text)]).toEqual([text, []]);
		}
	});

	it("Node reads its object's members in each", async () => {
		const forms = BLOCKS.map((block) =>
			inside(block, 'with ({ name: "theirs" }) seen.push(name);'),
		);
		const repo = tempRepo();
		repos.push(repo);
		repo.write(
			"forms.cjs",
			`const seen = [], name = "ours", on = true;\nlet count = 0;\nfunction off() {}\n${forms.join("\n")}\nconsole.log(JSON.stringify(seen));\n`,
		);
		const run = await capture(
			{ command: process.execPath, args: [path.join(repo.dir, "forms.cjs")] },
			{ cwd: repo.dir },
		);
		expect([run.code, run.stdout.trim()]).toEqual([0, JSON.stringify(BLOCKS.map(() => "theirs"))]);
	}, 120_000);
});

// Modules whose child is Node, by the with statement's object, and ps where the check reads it.
const blocks = (name: string, ...forms: readonly string[]): Record<string, string> =>
	Object.fromEntries(
		forms.map((form, at) => [
			`p/test/${name}-${at}.cjs`,
			`${CHILD_REQUIRE}const bin = "ps";\n${inside(form, 'with ({ bin: process.execPath }) spawnSync(bin, ["--no-warnings", "./gen/x.mjs"]);')}\n`,
		]),
	);

// Each rule: its text in lib/imports.ts, what replaces it in a copy, and the modules it refuses,
// which the copy passes.
const RULES: readonly (readonly [string, string, string, Readonly<Record<string, string>>])[] = [
	[
		"a label's, a case's or a default's colon starts a block",
		'if (isPunct(before, ":")) return endsLabel(tokens, open - 1);',
		'if (isPunct(before, ":")) return false;',
		blocks(
			"colon",
			"L: { @ }",
			"L: M: { @ }",
			"switch (1) { case 1: { @ } }",
			"switch (1) { default: { @ } }",
		),
	],
	[
		"a case ends at its own colon, whatever its value ends with",
		"if (colons === 0) return true;",
		"if (false) return true;",
		blocks("case", "switch (1) { case 1: { @ } }", "switch (1) { case (1): { @ } }"),
	],
	[
		"a conditional in a case's value has a colon of its own",
		'else if (isPunct(token, ":")) colons++;',
		'else if (isPunct(token, ":")) void 0;',
		blocks("conditional", "switch (1) { case bin ? 1 : 2: { @ } }"),
	],
	[
		"a ?? is no conditional",
		'else if (isPunct(token, "?") && isPunct(tokens[k - 1], "?")) k--;',
		"else if (false) k--;",
		blocks("nullish", "switch (bin) { case bin ?? 2: { @ } }"),
	],
	[
		"a catch with no name has a block",
		' || isName(before, "catch")) return true;',
		") return true;",
		blocks("catch", "try { none(); } catch { @ }"),
	],
	[
		"a { on a line of its own after a value opens a block",
		"return ended && tokens[open]?.line === true && !classBody(tokens, open);",
		"return false;",
		blocks("line", "bin\n{ @ }", "'a'\n{ @ }", "bin[0]\n{ @ }"),
	],
	[
		"so does one after a word that ends its statement there",
		'const ended = before?.type !== "punct" || endsValue(tokens, open - 1);',
		"const ended = endsValue(tokens, open - 1);",
		blocks("word", "debugger\n{ @ }", "L: for (;;) { if (!bin) break L\n{ @ }\nbreak; }"),
	],
];

// Each guard of a method named with: its text, what replaces it in a copy that takes the method for
// a statement, and the module it passes, by its place in MEMBERS.
const GUARDS: readonly (readonly [string, string, string, string])[] = [
	[
		"an object's key is no label",
		'if (outer >= 0 && !(isPunct(tokens[outer], "{") && holdsStatements(tokens, outer))) return false;',
		"",
		"const o = { a: { @ } };",
	],
	[
		"a conditional's colon ends no label",
		"if (colons === 0) return false;",
		"",
		"switch (1) { case 1: count = on ? 1 : { @ }; }",
	],
	[
		"a declared name before its type is no label",
		'return tokens[at - 1]?.type === "name" && !declared;',
		'return tokens[at - 1]?.type === "name";',
		"let q: { with(a: string): number };",
	],
	[
		"a class's body holds no statements",
		"return ended && tokens[open]?.line === true && !classBody(tokens, open);",
		"return ended && tokens[open]?.line === true;",
		"class A\n{ @ }",
	],
];

describe("mutations: each rule taken out lets the statements it refuses through, and each guard refuses a method", () => {
	const methodOf = (member: string, at: number): Record<string, string> => ({
		[`p/test/method-${at}.cts`]: `${inside(member, METHOD)}\n`,
	});

	it("the check refuses each rule's modules and passes each guard's", async () => {
		const files = Object.assign({}, ...RULES.map(([, , , own]) => own)) as Record<string, string>;
		const methods = Object.assign({}, ...GUARDS.map(([, , , member], at) => methodOf(member, at)));
		expect(await refused({ ...files, ...methods })).toEqual(allRefused(files));
	}, 120_000);

	it.each(RULES)(
		"%s",
		async (_rule, from, to, files) => {
			expect(await refused(files, importsCopy(copies, from, to))).toEqual([]);
		},
		120_000,
	);

	it.each(GUARDS.map((guard, at) => [...guard, at] as const))(
		"%s",
		async (_guard, from, to, member, at) => {
			const files = methodOf(member, at);
			expect(await refused(files, importsCopy(copies, from, to))).toEqual(allRefused(files));
		},
		120_000,
	);
});
