import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scannerCopy } from "./module-check.ts";
import { refusals, type Scanner } from "./scan-check.ts";

// A value that goes on after a cast's type: what stands before the as may not be what it gives.

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// Each value as the name of a variable a file sets, and as what it loads.
const named = (...values: readonly string[]): string[] =>
	values.map((value) => `const p = ${value};\nprocess.env[p] = "x";`);
const loaded = (...values: readonly string[]): string[] =>
	values.map((value) => `void import(${value});`);

const VALUES = [
	...named(
		'"SAFE" as any || "NODE_OPTIONS"',
		'"SAFE" satisfies string && "NODE_OPTIONS"',
		'("SAFE" as "SAFE" | "b" && "NODE_OPTIONS")',
		'"SAFE" as any, q = 1, r: any = "SAFE" as any && "NODE_OPTIONS";\nprocess.env[r] = "x"',
		'("SAFE" as any, "NODE_OPTIONS")',
		'"SAFE" as unknown as string || "NODE_OPTIONS"',
	),
	...loaded(
		'"./a.mjs" as any && "./gen/x.mjs"',
		'"./a.mjs" as string + "/../gen/x.mjs"',
		'("./a.mjs" as any, "./gen/x.mjs")',
	),
];
const ARGUED = [
	...named('"SAFE" as Extract<"SAFE" | "b", string> && "NODE_OPTIONS"'),
	...loaded('"./a.mjs" as Map<string, Map<string, 1>> && "./gen/x.mjs"'),
];
// A line that goes on with the value above it.
const WORDS = named(
	'"SAFE" as any\nin {} || "NODE_OPTIONS"',
	'"SAFE" as any\ninstanceof Object || "NODE_OPTIONS"',
);
const MARKS = named('"SAFE" as any\n|| "NODE_OPTIONS"');
const REFUSED = [...VALUES, ...ARGUED, ...WORDS, ...MARKS];
const PASSED = [
	...named(
		'"SAFE"',
		'"SAFE" as any',
		'"SAFE" as const',
		'("SAFE" as unknown as string)',
		'"SAFE" as "SAFE" | "b"',
		'"SAFE" as { a: "SAFE" }["a"]',
		'"SAFE" satisfies Array<string>[number]',
		'"SAFE" as any, q = 1 || 2',
	),
	...loaded('"./a.mjs" as any', '"./a.mjs" satisfies string'),
];
const CHAINED = named(
	'"SAFE" as unknown as string',
	'("SAFE" as unknown as string)',
	'"SAFE" as unknown satisfies string',
);
const TYPES = named(
	'"SAFE" as (a: 1, b: 2) => void',
	'"SAFE" as <T>(a: T) => T',
	'"SAFE" as abstract new () => A',
	'"SAFE" as Array<(a: 1, b: 2) => void>',
	'"SAFE" as { a: 1, b: 2 }',
	'"SAFE" as -1',
);
// A declaration without a ;, which the next line's name ends.
const OPEN = [
	'const p = "SAFE" as { a: "SAFE" }\nprocess.env[p] = "x";',
	'const p = "SAFE" as Array<string>\nprocess.env[p] = "x";',
];
const CUT = [
	...named('"SAFE" as Extract<"SAFE" | "b", string>', '"SAFE" as Extract<"SAFE", string>, q = 1'),
	...loaded('"./a.mjs" as Map<string, number>', '"./a.mjs" as Map<string, Map<string, 1>>'),
];

const refusedOf = (texts: readonly string[], scanner?: Scanner): string[] =>
	texts.filter((text) => refusals(text, "a.mts", scanner).length > 0);

// Each rule: its text in lib/imports.ts and what replaces it in a copy, the texts refused that the
// copy passes, and the texts passed that the copy refuses.
const LAST = 'return end === to || (next?.line === true && next.type === "name");';
const RULES: readonly (readonly [string, string, string, readonly string[], readonly string[]])[] =
	[
		[
			"the value before the cast alone isn't read",
			"if (cast >= 0) return castEnds(tokens, cast, to) ? shapeOf(tokens, from, cast) : COMPUTED;",
			"if (cast >= 0) return shapeOf(tokens, from, cast);",
			REFUSED,
			[],
		],
		[
			"a type is read to its end",
			"const end = endOfType(tokens, cast + 1);",
			"const end = cast + 2;",
			[],
			[...TYPES, ...CUT, ...OPEN],
		],
		[
			"a comma in a type's arguments doesn't end the value",
			"if (end > to) return endsAfter(tokens, end - 1);",
			"if (end > to) return false;",
			[],
			CUT,
		],
		[
			"what follows such arguments does",
			"if (end > to) return endsAfter(tokens, end - 1);",
			"if (end > to) return true;",
			ARGUED,
			[],
		],
		[
			"another cast may follow",
			'if (isName(next, "as") || isName(next, "satisfies")) return castEnds(tokens, end, to);',
			"",
			[],
			CHAINED,
		],
		[
			"an in or an instanceof goes on with the line above",
			'if (isName(next, "in") || isName(next, "instanceof")) return false;',
			"",
			WORDS,
			[],
		],
		["a mark does too", LAST, "return end === to || next?.line === true;", MARKS, []],
		["any other name ends it", LAST, "return end === to;", [], OPEN],
	];

describe("a value that goes on after a cast's type", () => {
	it("is refused as a variable's name and as what is loaded", () => {
		expect(refusedOf(REFUSED)).toEqual(REFUSED);
	});

	it("passes where the type ends it", () => {
		expect(refusedOf([...PASSED, ...CUT, ...CHAINED, ...TYPES, ...OPEN])).toEqual([]);
	});
});

describe("mutations: each rule taken out lets a value through or refuses a type", () => {
	it.each(RULES)("%s", (_label, from, to, missed, over) => {
		const copy = scannerCopy(copies, from, to);
		expect(refusedOf(missed, copy)).toEqual([]);
		expect(refusedOf(over, copy)).toEqual(over);
	});
});
