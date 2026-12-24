import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { allRefused, importsCopy, type Library, moduleRefusals } from "./module-check.ts";
import type { TempRepo } from "./temp-repo.ts";

// A delete from process.env, which takes a variable away from every process started after it, read
// as a write of the variable.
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

type Files = Readonly<Record<string, string>>;

const SAFE = 'const K = "SAFE_NAME";\n';
// The key is the parameter's, which binds the constant's name again.
const REST = `${SAFE}const drop = (...K) => {\n\tdelete process.env[K];\n};\ndrop("NODE_OPTIONS");\n`;

const DELETED: Files = {
	"p/test/dotted.test.ts": "delete process.env.NODE_OPTIONS;\n",
	"p/test/string.test.ts": 'delete process.env["NODE_OPTIONS"];\n',
	"p/test/const.test.ts": 'const K = "NODE_OPTIONS";\ndelete process.env[K];\n',
	"p/test/computed.test.ts":
		"export function drop(k: string): void {\n\tdelete process.env[k];\n}\n",
	"p/test/keys.test.ts": "for (const k of Object.keys(process.env)) delete process.env[k];\n",
	"p/test/pattern.test.ts": "const { env } = process;\ndelete env.NODE_OPTIONS;\n",
	"p/test/import.test.ts": 'import { env } from "node:process";\ndelete env.LD_PRELOAD;\n',
	"p/test/parentheses.test.ts": "delete (process.env.NODE_OPTIONS);\n",
	"p/test/rest.test.ts": REST,
	"p/src/rest.ts": REST,
	"p/lib/rest.cjs": REST,
};
const CAST: Files = {
	"p/test/as.test.ts": "delete (process.env.NODE_OPTIONS as any);\n",
	"p/test/satisfies.test.ts": "delete (process.env.NODE_OPTIONS satisfies string | undefined);\n",
};
// Types that go on past a conditional's ? and :, and past a line end.
const CONDITIONAL_CAST: Files = {
	"p/test/conditional.test.ts": "delete (process.env.NODE_OPTIONS as A extends B ? any : any);\n",
	"p/test/satisfied.test.ts":
		"delete (process.env.NODE_OPTIONS satisfies A extends B ? any : any);\n",
};
const LINE_CAST: Files = {
	"p/test/operator.test.ts": "delete (process.env.NODE_OPTIONS as keyof\n\tA);\n",
};
const LONG_CAST: Files = { ...CONDITIONAL_CAST, ...LINE_CAST };
const CAST_TWICE: Files = {
	"p/test/twice.test.ts": "delete <any><unknown>process.env.NODE_OPTIONS;\n",
	"p/test/twice-inside.test.ts": "delete (<any><unknown>process.env.NODE_OPTIONS);\n",
};
const ASSERTED: Files = {
	"p/test/asserted.test.ts": "delete (process.env.NODE_OPTIONS!);\n",
};
// Vitest's import.meta.env hands a delete to process.env.
const META: Files = {
	"p/test/meta.test.ts": "delete import.meta.env.HOME;\n",
	"p/test/meta-key.test.ts": 'delete import.meta.env["NODE_OPTIONS"];\n',
};

describe("a delete from process.env", () => {
	it("is refused for a variable that loads, by any spelling, and by a key the check can't read", async () => {
		const files = { ...DELETED, ...CAST, ...LONG_CAST, ...CAST_TWICE, ...ASSERTED, ...META };
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("passes for a variable that loads nothing, from a copy, and by a method of that name", async () => {
		const files = {
			"q/test/dotted.test.ts": "delete process.env.SAFE_NAME;\n",
			"q/test/const.test.ts": `${SAFE}delete process.env[K];\n`,
			"q/test/copy.test.ts":
				"const copy = { ...process.env };\ndelete copy.NODE_OPTIONS;\ndelete copy[name()];\n",
			"q/test/method.test.ts": "seen.delete(process.env.NODE_OPTIONS);\n",
		};
		expect(await refused(files)).toEqual([]);
	});
});

// Each rule: its text in lib/imports.ts and what replaces it in a copy, and files the real check
// refuses that the copy passes.
const RULES: readonly (readonly [string, string, string, Files])[] = [
	[
		"a delete from process.env is a write",
		"if (!memberWritten(tokens, last) && !deleted(tokens, last)) continue;",
		"if (!memberWritten(tokens, last)) continue;",
		{ ...DELETED, ...CAST, ...LONG_CAST, ...CAST_TWICE, ...ASSERTED },
	],
	[
		"a delete from import.meta.env is a write",
		'if (memberWritten(tokens, last) || deleted(tokens, last)) report("import.meta.env", read.at);',
		'if (memberWritten(tokens, last)) report("import.meta.env", read.at);',
		META,
	],
	[
		"a delete reads past as and satisfies in its parentheses",
		'else if (isName(next, "as") || isName(next, "satisfies")) end = castEnd(tokens, end + 2) - 1;',
		"else if (false) {}",
		{ ...CAST, ...LONG_CAST },
	],
	[
		"a cast in a delete's parentheses runs past a line end in its type",
		"end = castEnd(tokens, end + 2) - 1;",
		"end = typeEnd(tokens, end + 2) - 1;",
		LINE_CAST,
	],
	[
		"a cast in a delete's parentheses runs past its conditional's ? and :",
		'if (isName(token, "extends")) conditional = true;',
		"",
		CONDITIONAL_CAST,
	],
	[
		"a delete reads past each <T> before the member",
		"if (cast >= 0 && !endsValue(tokens, cast - 1)) start = cast;",
		'if (cast >= 0 && !endsValue(tokens, cast - 1) && !isPunct(tokens[cast - 1], ">")) start = cast;',
		CAST_TWICE,
	],
	[
		"a delete reads past a ! in its parentheses",
		'if (isPunct(next, "!") && !differs(tokens, end + 1)) end++;\n\t\telse if (isName(next, "as")',
		'if (isName(next, "as")',
		ASSERTED,
	],
];

describe("mutations: each rule taken out lets the rows it refuses through", () => {
	it.each(RULES)(
		"%s",
		async (_rule, from, to, files) => {
			expect(await refused(files)).toEqual(allRefused(files));
			expect(await refused(files, importsCopy(copies, from, to))).toEqual([]);
		},
		60_000,
	);
});
