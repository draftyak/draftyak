import { describe, expect, it } from "vitest";
import { scanModule } from "../lib/imports.ts";

// A test module's change to the argument list it starts a child with, between the list's literal
// and the start: the reader reads the list as that literal only where nothing may change it.
const LEAD =
	'import { spawnSync } from "node:child_process";\nconst args: string[] = ["status", "--short", "x"];\n';
const START = 'spawnSync("git", args);\n';
const REFUSED = ["spawnSync:unread"];

// The uses the reader can't place in a test module that makes `change` to the list.
const unplaced = (change: string): string[] =>
	scanModule(`${LEAD}${change}${START}`).unplaced.map(({ call, why }) => `${call}:${why}`);

// Each member call that changes the list, with its arguments.
const CHANGES: readonly (readonly [string, string])[] = [
	["unshift", '"-c", "alias.x=!node ./gen/x.cjs"'],
	["splice", '0, 1, "-c", "alias.x=!node ./gen/x.cjs"'],
	["forEach", '(_, i, a) => {\n\ta[i] = "-c";\n}'],
];

describe("a member of an argument list called by a key the reader can't read, with type arguments", () => {
	it("reads a call with type arguments, after ?. or not, as a change", () => {
		for (const [member, given] of CHANGES) {
			for (const call of [`<string>(${given})`, `?.<string>(${given})`]) {
				const change = `const k = "${member}";\nargs[k]${call};\n`;
				expect([change, unplaced(change)]).toEqual([change, REFUSED]);
			}
		}
	});

	it("reads one after a non-null assertion or parentheses, with nested type arguments, and an optional call spaced from its (, as a change", () => {
		for (const change of [
			'const k = "unshift";\nargs[k]!<string>("-c", "alias.x=!node ./gen/x.cjs");\n',
			'const k = "unshift";\n(args[k])<string>("-c", "alias.x=!node ./gen/x.cjs");\n',
			'const k = "unshift";\nargs[k]<Array<string>[number]>("-c", "alias.x=!node ./gen/x.cjs");\n',
			'const k = "unshift";\nargs[k]?. ("-c", "alias.x=!node ./gen/x.cjs");\n',
		]) {
			expect([change, unplaced(change)]).toEqual([change, REFUSED]);
		}
	});

	it("still reads a string key's call with type arguments and a dotted one as a change, and a comparison as none", () => {
		for (const change of [
			'args["splice"]<string>(0, 1, "-c", "alias.x=!node ./gen/x.cjs");\n',
			'args.unshift<string>("-c", "alias.x=!node ./gen/x.cjs");\n',
			'const k = "unshift";\nargs[k]("-c", "alias.x=!node ./gen/x.cjs");\n',
		]) {
			expect([change, unplaced(change)]).toEqual([change, REFUSED]);
		}
		const compared = 'const k = 0;\nexport const less = args[k] < "a" && "b" > "c";\n';
		expect(unplaced(compared)).toEqual([]);
	});

	it("reads a tag with type arguments as a call, and a string after a comparison's > as none", () => {
		for (const change of [
			'const k = "unshift";\nargs[k]<string>`-c`;\n',
			'const k = "reverse";\nargs[k]<string>``;\n',
			'const k = "splice";\nargs[k]!<number>`0`;\n',
			'const k = "shift";\n(args[k])<string>`x`;\n',
		]) {
			expect([change, unplaced(change)]).toEqual([change, REFUSED]);
		}
		const compared = 'const k = 1;\nexport const order = args[k] < "a" > "b";\n';
		expect(unplaced(compared)).toEqual([]);
	});
});

describe("a delete of an argument list's element past casts", () => {
	it("reads a delete past as, satisfies, ! as, two casts and a <T> cast, in parentheses, as a change", () => {
		for (const change of [
			"delete (args[0] as string | undefined);\n",
			"delete (args[0] satisfies unknown);\n",
			"delete (args[0]! as string);\n",
			"delete ((args[0] as unknown) as string);\n",
			"delete (args[0] as unknown as string);\n",
			"delete ((args[0] as string)!);\n",
			"delete (args[0]!!);\n",
			"delete (<string>args[0]);\n",
		]) {
			expect([change, unplaced(change)]).toEqual([change, REFUSED]);
		}
	});

	it("reads one of process.execArgv or process.argv past a cast as a change too", () => {
		for (const [member, text] of [
			["execArgv", "delete (process.execArgv[0] as string);\n"],
			["argv", "delete (process.argv[1] as string);\n"],
		] as const) {
			const uses = scanModule(text).unplaced.map(({ call, why }) => `${call}:${why}`);
			expect([text, uses]).toEqual([text, [`${member}:unread`]]);
		}
	});

	it("reads an object's member deleted past a cast, and an element read past one, as no change to the list", () => {
		for (const change of [
			'const opts: { cwd?: string } = { cwd: "." };\ndelete (opts.cwd as string | undefined);\n',
			"export const first = (args[0] as string).length;\n",
			"export const name = String(<string>args[0]);\n",
		]) {
			expect([change, unplaced(change)]).toEqual([change, []]);
		}
	});
});
