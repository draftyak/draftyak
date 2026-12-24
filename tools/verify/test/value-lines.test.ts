import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scannerCopy } from "./module-check.ts";
import { refusals } from "./scan-check.ts";

// A declared value that a line of its own starting with in or instanceof goes on with: what the name
// holds is the whole of it, not the words before the line.

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const FILE = "a.mts";
const CHILD =
	'import { execFileSync } from "node:child_process";\nimport { fileURLToPath } from "node:url";\nconst placed = fileURLToPath(new URL("./x.mjs", import.meta.url));\n';

// Each name's value, what the line may give in its place, and the use that takes it.
const NAMES: readonly (readonly [before: string, value: string, other: string, use: string])[] = [
	[CHILD, "process.execPath", '"sh"', "execFileSync(p, [placed]);"],
	["", '"SAFE"', '"NODE_OPTIONS"', 'process.env[p] = "--import ./gen/x.mjs";'],
];
const texts = (rest: (other: string) => string, names = NAMES): string[] =>
	names.flatMap(([before, value, other, use]) =>
		["const p", "const p: any"].map(
			(name) => `${before}const o: any = {};\n${name} = ${value}${rest(other)}\n${use}\n`,
		),
	);
const ON = [
	...texts((other) => `\nin o || ${other};`),
	...texts((other) => `\ninstanceof Object || ${other}`),
	...texts((other) => `\n// on\n\tin o || ${other};`),
];
// A program that goes on after its type, on the next line or on its own.
const TYPES = ["as any", "satisfies string", "as string | number", "as Map<string, 1>"];
const typed = (rest: string): string[] =>
	TYPES.flatMap((type) => texts((other) => ` ${type}${rest}${other};`, NAMES.slice(0, 1)));
const PAST = ["\nin o || ", " in o || ", "\ninstanceof Object || ", " || ", " < 1 || ", " ? 1 : "];

describe("a value that goes on with in or instanceof on the next line", () => {
	it("is refused as the whole value it is", () => {
		expect(ON.filter((text) => refusals(text, FILE).length === 0)).toEqual([]);
	});

	it("ends at the line where another statement starts", () => {
		const ends = [...texts(() => ""), ...texts(() => ";"), ...texts(() => "\nvoid (0 in o);")];
		expect(ends.filter((text) => refusals(text, FILE).length > 0)).toEqual([]);
	});

	it("passes unread without the rule", () => {
		const copy = scannerCopy(
			copies,
			'const goesOn = isName(token, "in") || isName(token, "instanceof");',
			"const goesOn = false;",
		);
		expect(ON.filter((text) => refusals(text, FILE, copy).length > 0)).toEqual([]);
	});
});

describe("a program that goes on after its type", () => {
	it("is refused as the whole value it is", () => {
		expect(PAST.flatMap(typed).filter((text) => refusals(text, FILE).length === 0)).toEqual([]);
	});

	it("ends at its type otherwise", () => {
		const types = ["as any", "satisfies string", "as unknown as string", "as typeof o.in"];
		const ends = types.flatMap((type) => texts(() => ` ${type}\nvoid (0 in o);`));
		expect(ends.filter((text) => refusals(text, FILE).length > 0)).toEqual([]);
	});

	it("passes unread without the rule", () => {
		const copy = scannerCopy(
			copies,
			"if (!typeAlone(tokens, cast + 1, to)) return [UNPLACED_PROGRAM];",
			"",
		);
		expect(PAST.flatMap(typed).filter((text) => refusals(text, FILE, copy).length > 0)).toEqual([]);
	});
});
