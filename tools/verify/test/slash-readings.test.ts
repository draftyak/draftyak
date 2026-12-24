import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { moduleOptions, scanModule } from "../lib/imports.ts";
import { capture } from "../lib/spawn.ts";
import { gateRefusals } from "./gate-run.ts";
import { libraryCopy, moduleRefusals } from "./module-check.ts";
import { type LibraryChange, type TempRepo, tempRepo } from "./temp-repo.ts";

// A slash the token before it can't settle: after of in a for head, a postfix ++ or --, type
// arguments or a word after a spread's dots, with or without a run of !, and one in a hashbang
// after byte order marks. A module that the two readings read differently is left open.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// The kinds of module a form is written in; the form, with @v for an export's name and @load for
// the call that loads a file; and how the scanner reads it: open, or with the load seen.
type Form = readonly [string, string, "open" | "seen"];

// Node loads the file in each form below, but in the .cts one after two byte order marks only where
// an import() loads the module.
const SPREAD: readonly Form[] = [
	["cjs cts mjs mts", '@v = {...void /"/} / @load / 1;\n', "open"],
	["cjs", '@v = [...typeof /"/] / @load / 1;\n', "seen"],
	["cts", '@v = [...\ntypeof /"/] / @load / 1;\n', "seen"],
	["mjs", '@v = Math.max(...typeof /"/) / @load / 1;\n', "seen"],
	["cts", "@v = [...typeof /\\//] / @load / 1;\n", "seen"],
];
const MARKS: readonly Form[] = [
	["cts mts", "\uFEFF\uFEFF#!/*\n@v = @load;\n// */\n", "seen"],
	["mts", "\uFEFF\uFEFF#!`\n@v = @load;\n// `\n", "seen"],
	["mts", "\uFEFF\uFEFF#!/*\nvar x = 2;\n@v = x!/*c*//@load/1;\n", "seen"],
];
const OF: readonly Form[] = [
	["cjs cts mjs mts", "var of = 2;\nfor (var z = of / @load / 1;;) break;\n", "open"],
	["cjs mjs", "var of = 2;\nvar v;\nfor (v = of / @load / 1; ;) break;\n", "open"],
	["cjs", "var of = 2;\nfor (; of / @load / 1;) break;\n", "open"],
	["cjs", "var of = 2;\nfor (var z in of / @load / 1) ;\n", "open"],
	["mts", "var of = [2];\nfor (var z of of / @load / 1 ? [] : []) ;\n", "open"],
	["cjs", "var of = 2;\nfor (var q = () => of / @load / 1;;) { q(); break; }\n", "open"],
	["cjs", "var of = 2;\n@v = ({ for(a = of / @load / 1) { return a; } }).for();\n", "open"],
	["cjs", "var of = 2;\nfor (var z = of\n/ @load / 1;;) break;\n", "open"],
	["mjs", "var of = 2;\nfor await (var z of [of / @load / 1]) ;\n", "open"],
	["cjs", "var o\\u0066 = 2;\nfor (var z = o\\u0066 / @load / 1;;) break;\n", "open"],
	["cts mts", "var of = 2;\nfor (var z = of! / @load / 1;;) break;\n", "open"],
	["cts", "var of = 2;\nfor (var z = of!! / @load / 1;;) break;\n", "open"],
	["mts", "var of = 2;\nvar v;\nfor (v = of ! / @load / 1; ;) break;\n", "open"],
];
const STEPPED: readonly Form[] = [
	["cjs cts", "var yield = 2;\n@v = yield++ / @load / 1;\n", "open"],
	["cjs mjs mts", "var of = 2;\nfor (var z = of++ / @load / 1;;) break;\n", "open"],
	["cjs", "var await = 2;\n@v = await-- / @load / 1;\n", "open"],
	["cts", "var yield = 2;\n@v = yield!++ / @load / 1;\n", "open"],
	["mts", "var of = 2;\nfor (var z = of!++ / @load / 1;;) break;\n", "open"],
	["mts", "var async = 2;\n@v = async as void++ / @load / 1;\n", "open"],
	["mts", "var async = 2;\n@v = async as {}++ / @load / 1;\n", "open"],
	["mts", "var async = 2;\n@v = async as Array<any>++ / @load / 1;\n", "open"],
];
const TYPED: readonly Form[] = [
	["cts mts", "var async = 2;\n@v = async as Array<any>! / @load / 1;\n", "open"],
];
const ASSERTED: readonly Form[] = [
	["cts", "var yield = 2;\n@v = yield!! / @load / 1;\n", "open"],
	["cts", "var yield = 2;\n@v = yield! / @load / 1;\n", "open"],
	["cts mts", "@v = {}! / @load / 1;\n", "open"],
	["mts", "@v = class {}! / @load / 1;\n", "open"],
	["mts", "(async function () { await\n{}! / @load / 1 })();\n", "open"],
	["mts", "var async = 2;\n@v = async as {}! / @load / 1;\n", "open"],
	["cts mts", "var async = 2;\n@v = async as void! / @load / 1;\n", "open"],
	["mts", "var async = 2;\n@v = async as () => void ! / @load / 1;\n", "open"],
];
const LOADING = [...SPREAD, ...MARKS, ...OF, ...STEPPED, ...TYPED, ...ASSERTED];

// A pattern after one of those tokens, which reads both ways too; and a slash after a ) or a
// member's name, a pattern after a word and a hashbang, each with one reading.
const SETTLED: readonly Form[] = [
	["cjs", "for (var x of /'/.exec(\"'\")) @load;\n", "open"],
	["cts", "for (var x of !/'/.test(\"'\") ? [] : []) @load;\n", "open"],
	["cts", "function* g() { yield !/'/.test(\"'\"), @load; }\n", "open"],
	["cts", "if (1) {} !/'/.test(\"'\") && @load;\n", "open"],
	["cts", "@v = void !/'/.test(\"'\") || @load;\n", "open"],
	["cts", "@v = 1 > !/'/.test(\"'\") || @load;\n", "open"],
	["cjs", "function* g() { yield ++/'/.lastIndex, @load; }\n", "open"],
	["mjs", "var of = 2;\nfor (var z = (of) / @load / 1;;) break;\n", "seen"],
	["mts", "var of = 2;\nfor (var z = (of)! / @load / 1;;) break;\n", "seen"],
	["cts", "var yield = 2;\n@v = (yield)!! / @load / 1;\n", "seen"],
	["mts", "@v = ({})! / @load / 1;\n", "seen"],
	["mts", "var async = 2;\n@v = (async as void)! / @load / 1;\n", "seen"],
	["mts", "var async = 2;\n@v = (async as Array<any>)! / @load / 1;\n", "seen"],
	["cts", "var yield = 2;\n@v = (yield)++ / @load / 1;\n", "seen"],
	["cjs", "var o = {};\n@v = {...o.void / @load / 1};\n", "seen"],
	["mjs", "@v = { a: typeof /'/.test(\"'\"), b: @load };\n", "seen"],
	["mts", "\uFEFF#!/*\n@v = @load;\n// */\n", "seen"],
	["cts", "\uFEFF\uFEFF#!x\n@v = @load;\n", "seen"],
];

// Each form as the first kind of module it is written in alone.
const oneKind = (forms: readonly (Form | undefined)[]): Form[] =>
	forms.flatMap((form) =>
		form === undefined ? [] : [[form[0].replace(/ .*/, ""), form[1], form[2]] as const],
	);

interface Row {
	// The module and the file it loads, below their folder.
	readonly file: string;
	readonly target: string;
	readonly text: string;
	readonly read: "open" | "seen";
}

// Each form in each of its kinds, as a module of its own that loads a file of its own, or the one
// `given` names: a CommonJS module with require(), an ES one with import().
function rowsOf(forms: readonly Form[], given?: string): Row[] {
	return forms
		.flatMap(([kinds, form, read]) => kinds.split(" ").map((kind) => ({ kind, form, read })))
		.map(({ kind, form, read }, at) => {
			const name = String(at).padStart(2, "0");
			const script = kind.startsWith("c");
			const target = `gen/${name}.${script ? "cjs" : "mjs"}`;
			const load = `${script ? "require" : "import"}(${given ?? `"./${target}"`})`;
			const text = form
				.replace("@v", script ? "exports.v" : "export const v")
				.replace("@load", load);
			return { file: `${name}.${kind}`, target, text, read };
		});
}

// How the scanner reads a row's module, decoded from its bytes as the gate decodes it.
function reading({ file, target, text }: Row): "open" | "seen" | "hidden" {
	const read = scanModule(new TextDecoder().decode(Buffer.from(text)), moduleOptions(file));
	if (read.open) return "open";
	const loads = read.literals.filter(({ kind }) => kind === "require" || kind === "dynamic");
	return loads.some(({ value }) => value === `./${target}`) ? "seen" : "hidden";
}

const modules = (dir: string, rows: readonly Row[]): Record<string, string> =>
	Object.fromEntries(rows.map(({ file, text }) => [`${dir}/${file}`, text]));
const targets = (dir: string, rows: readonly Row[]): Record<string, string> =>
	Object.fromEntries(rows.map(({ target }) => [`${dir}/${target}`, ""]));

describe("the scanner on a slash the token before it can't settle", () => {
	it("leaves a module open whose readings differ, and sees the load where they agree", () => {
		for (const row of [...rowsOf(LOADING), ...rowsOf(SETTLED)]) {
			expect([row.file, row.text, reading(row)]).toEqual([row.file, row.text, row.read]);
		}
	});

	it("Node runs the loads", async () => {
		// A form of each kind of place.
		const first = [SPREAD[0], MARKS[1], OF[0], STEPPED[0], TYPED[0]];
		const repo = tempRepo();
		repos.push(repo);
		for (const { file, target, text } of rowsOf(oneKind(first))) {
			const marker = path.join(repo.outside, `${file}-loaded`);
			const lead = target.endsWith(".cjs")
				? 'const { writeFileSync } = require("node:fs");'
				: 'import { writeFileSync } from "node:fs";';
			repo.write(file, text);
			repo.write(target, `${lead}\nwriteFileSync(${JSON.stringify(marker)}, "x");\n`);
			const run = await capture(
				{ command: process.execPath, args: [path.join(repo.dir, file)] },
				{ cwd: repo.dir },
			);
			expect([file, text, run.code, existsSync(marker)]).toEqual([file, text, 0, true]);
		}
	}, 120_000);
});

describe("the gate on a slash the token before it can't settle", () => {
	const dir = "packages/a/src";
	it("refuses each module that reads two ways, and each file git doesn't list that one loads", async () => {
		const rows = rowsOf(oneKind(LOADING));
		const refused = rows.map(({ file, target, read }) =>
			read === "open" ? `${dir}/${file} (unparsable)` : `${dir}/${target} (unlisted)`,
		);
		expect(await gateRefusals(repos, modules(dir, rows), targets(dir, rows))).toEqual(
			refused.sort(),
		);
	}, 120_000);

	it("passes a listed file's load after a slash with one reading, and refuses a pattern's module that reads two ways", async () => {
		const seen = rowsOf(SETTLED.filter(([, , read]) => read === "seen"));
		const listed = { ...modules(dir, seen), ...targets(dir, seen) };
		expect(await gateRefusals(repos, listed)).toEqual([]);
		const open = rowsOf(SETTLED.filter(([, , read]) => read === "open"));
		expect(await gateRefusals(repos, { ...modules(dir, open), ...targets(dir, open) })).toEqual(
			open.map(({ file }) => `${dir}/${file} (unparsable)`),
		);
	}, 120_000);
});

const change = (from: string, to: string): LibraryChange => ({
	file: "tools/verify/lib/imports.ts",
	from,
	to,
});

// Each rule: its text in lib/imports.ts, what replaces it in a copy, and the forms that hide a load
// the check can't read from the copy, and not from the real check. Where another text refuses the
// same forms, the copy takes it out too.
const RULES: readonly (readonly [string, string, string, readonly Form[], LibraryChange?])[] = [
	[
		"a name after a spread's dots isn't a member's",
		'const dotted = slash ? memberDot(tokens, at - 1) : isPunct(tokens[at - 1], ".");',
		'const dotted = isPunct(tokens[at - 1], ".");',
		SPREAD,
	],
	[
		"a hashbang stands after byte order marks",
		"/^\\uFEFF*$/.test(text.slice(0, i))",
		"i === 0",
		MARKS,
	],
	[
		"of in a for head may be a name",
		'const headed = isName(before, "of") && before?.head === true;',
		"const headed = false;",
		OF,
	],
	[
		"a ++ or -- with no run of ! after it may be a postfix one",
		'const counted = ["++", "--"].some((mark) => isPunct(before, mark));',
		'const counted = asserted < tokens.length - 1 && ["++", "--"].some((mark) => isPunct(before, mark));',
		STEPPED,
		change(
			'const UNSETTLED_BEFORE: ReadonlySet<string> = new Set(["}", ")", "]", "++", "--"]);',
			'const UNSETTLED_BEFORE: ReadonlySet<string> = new Set(["}", ")", "]"]);',
		),
	],
	[
		"a run of ! may stand after type arguments",
		'const typed = isPunct(before, ">") && !isPunct(tokens[asserted - 1], "=");',
		'const typed = isPunct(tokens.at(-1), ">") && !isPunct(tokens.at(-2), "=");',
		TYPED,
	],
];

describe("mutations: each rule taken out lets the forms it refuses through", () => {
	it.for(RULES)("%s", { timeout: 120_000 }, async ([, from, to, forms, other]) => {
		const rows = rowsOf(forms, "name");
		const refused = rows.map(
			({ file, read }) => `p/src/${file}: ${read === "open" ? "unparsable" : "unsupported"}`,
		);
		const files = modules("p/src", rows);
		expect(await moduleRefusals(repos, files)).toEqual(refused);
		const changes = [change(from, to), ...(other === undefined ? [] : [other])];
		expect(await moduleRefusals(repos, files, libraryCopy(copies, ...changes))).toEqual([]);
	});
});
