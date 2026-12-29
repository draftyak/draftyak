import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scanModule } from "../lib/imports.ts";
import { scannerCopy } from "./module-check.ts";
import { refusals } from "./scan-check.ts";

// Vitest hands a mock factory a function that loads the mocked module: a call of it is read as
// vi.importActual of that module.

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const CHILD = '"node:child_process"';
const ACTUAL = `vi.importActual<any>(${CHILD})`;
const EVIL = 'execFileSync("/bin/sh", ["-c", "x"])';
const READ = 'execFileSync("git", ["status"])';

const mocked = (factory: string, module = CHILD, fn = "mock"): string =>
	`import { vi } from "vitest";\nvi.${fn}(${module}, ${factory});\n`;
// A factory with the loader as its parameter, and what it does with a call of it.
const loading = (body: (load: string) => string): string =>
	`async (importOriginal) => ${body("importOriginal<any>()")}`;

// What a factory may do with the module it loads.
const BODIES: readonly (readonly [string, (load: string) => string])[] = [
	[
		"a call on the namespace",
		(load) => `{\n\tconst cp = await ${load};\n\tcp.${EVIL};\n\treturn cp;\n}`,
	],
	[
		"a name destructured",
		(load) => `{\n\tconst { execFileSync } = await ${load};\n\t${EVIL};\n\treturn {};\n}`,
	],
	[
		"one renamed",
		(load) =>
			`{\n\tconst { execFileSync: run } = await ${load};\n\trun("/bin/sh", ["-c", "x"]);\n\treturn {};\n}`,
	],
	["a member of the call", (load) => `({ out: (await ${load}).${EVIL} })`],
	[
		"a wrap that forwards",
		(load) =>
			`{\n\tconst cp = await ${load};\n\treturn { ...cp, execFileSync: (...words: any[]) => cp.execFileSync(...words) };\n}`,
	],
	[
		"a function handed on",
		(load) => `{\n\tconst cp = await ${load};\n\treturn { spawn: vi.fn(cp.spawn) };\n}`,
	],
	["a nested object", (load) => `({ default: { ...(await ${load}), spawn: vi.fn() } })`],
	[
		"a nested function's object",
		(load) => `{\n\tconst load = async () => ({ ...(await ${load}) });\n\treturn load();\n}`,
	],
	["the object's own member", (load) => `({ ...(await ${load}) }).${EVIL}`],
	["the promise", (load) => `${load}.then((cp) => cp.${EVIL})`],
	[
		"a call the reader reads",
		(load) => `{\n\tconst cp = await ${load};\n\tcp.${READ};\n\treturn {};\n}`,
	],
];

// The other ways to write the parameter, each around the same evil call.
const CALLED = `{ const cp = await load(); cp.${EVIL}; return {}; }`;
const PARAMETERS: readonly string[] = [
	`async (load) => ${CALLED}`,
	`async load => ${CALLED}`,
	`async (load: () => Promise<any>) => ${CALLED}`,
	`async (load?: any) => ${CALLED}`,
	`async (load = never) => ${CALLED}`,
	`async (load): Promise<object> => ${CALLED}`,
	`async (load, state = {}) => ${CALLED}`,
	`async function (load) ${CALLED}`,
	`async function factory(this: unknown, load: any) ${CALLED}`,
];

// The uses of the parameter that aren't a call of it.
const OTHER_USES: readonly string[] = [
	"(load) => go(load)",
	"async (load) => { const again = load; return (await again()).default; }",
	"async (load) => { state.load = load; return {}; }",
	"async (load) => ({ load })",
	"async (load) => (c ? load : never)()",
	"async (load) => (load)()",
	"async (load) => load.call(null)",
	"async (load) => load(1)",
	"async (load) => ({ ...(await [load][0]()) })",
	"async (load) => { const f = (g) => g(); return f(load); }",
	"async (...given) => given[0]()",
	"async ({ call }) => call()",
	"async function () { return arguments[0](); }",
];

// The factories that give the module back as it is, whole or spread into their own object.
const GIVEN: readonly string[] = [
	"async (load) => ({ ...(await load()), spawn: vi.fn() })",
	`async (load) => ({ ...(await load<typeof import(${CHILD})>()), spawn: vi.fn() })`,
	"async (load) => ({ spawn: vi.fn(), ...(await load()) })",
	"async load => ({ ...(await load()), spawn: vi.fn() })",
	"async (load): Promise<object> => ({ ...(await load()), spawn: vi.fn() })",
	"async (load) => ({ ...((await load()) as object), spawn: vi.fn() }) as any",
	"async (load) => { spawned(); return { ...(await load()), spawn: vi.fn() }; }",
	"async (load) => { if (c) return { ...(await load()), spawn: vi.fn() }; return load(); }",
	"async function (load) { return { ...(await load()), spawn: vi.fn() }; }",
	"async (load) => await load()",
	"(load) => load()",
	"async (load) => ({ ...(await load()), load: 1, exec: state.load })",
];

describe("the load a mock factory is handed", () => {
	it("is read as vi.importActual of the mocked module", () => {
		for (const fn of ["mock", "doMock"]) {
			for (const [label, body] of BODIES) {
				const actual = refusals(mocked(`async () => ${body(ACTUAL)}`, CHILD, fn));
				expect([label, refusals(mocked(loading(body), CHILD, fn))]).toEqual([label, actual]);
				expect([label, actual.length > 0]).toEqual([label, !body("").includes(READ)]);
			}
		}
	});

	it("is read whatever the parameter is written as", () => {
		for (const factory of PARAMETERS) {
			expect([factory, refusals(mocked(factory))]).toEqual([factory, ["execFileSync:unread"]]);
		}
	});

	it("is read where the mock names its module by import()", () => {
		const module = `import(${CHILD})`;
		const none = refusals(mocked("() => ({})", module));
		for (const factory of [`async (load) => ${CALLED}`, "(load) => go(load)"]) {
			const refused = refusals(mocked(factory, module));
			expect([factory, refused.length]).toEqual([factory, none.length + 1]);
		}
		const relative = "async (load) => { const m = await load(); m.go(); return m; }";
		expect(refusals(mocked(relative, 'import("./m.ts")'))).toEqual([]);
	});

	it("is refused where the factory uses it in any other way, for a module that can start code", () => {
		for (const factory of OTHER_USES) {
			expect([factory, refusals(mocked(factory))]).toEqual([factory, ["child_process:unread"]]);
			for (const module of ['"node:fs"', '"./m.ts"', '"zod"']) {
				expect([factory, module, refusals(mocked(factory, module))]).toEqual([factory, module, []]);
			}
		}
		const other = (module: string): string[] =>
			refusals(mocked("(load) => go(load)", `"node:${module}"`));
		for (const module of ["cluster", "inspector", "module", "repl", "worker_threads"]) {
			expect(other(module)).toEqual([`${module}:unread`]);
		}
		// A mock of node:process is refused itself too.
		expect(other("process").toSorted()).toEqual(["mock:unread", "process:unread"]);
	});

	it("may be given back, whole or spread into the object the factory gives back", () => {
		for (const factory of GIVEN) {
			expect([factory, refusals(mocked(factory))]).toEqual([factory, []]);
		}
	});

	it("may be used in any way where the module can start no code", () => {
		const factory = `async (load) => { const fs = await load(); fs.openSync("a"); return { ...fs, readFileSync: vi.fn(fs.readFileSync) }; }`;
		expect(refusals(mocked(factory, '"node:fs"'))).toEqual([]);
		expect(refusals(mocked("() => ({ spawn: vi.fn() })"))).toEqual([]);
	});

	it("is the inner mock's where one factory holds another", () => {
		const nested = (outer: string, inner: string, name: string): string[] =>
			refusals(
				mocked(
					`async (load) => {\n\tvi.doMock(${inner}, async (${name}) => { const cp = await load(); cp.${EVIL}; return {}; });\n\treturn {};\n}`,
					outer,
				),
			);
		expect(nested(CHILD, '"./m.ts"', "other")).toEqual(["execFileSync:unread"]);
		expect(nested('"./m.ts"', CHILD, "load")).toEqual(["execFileSync:unread"]);
		expect(nested(CHILD, '"./m.ts"', "load")).toEqual(["child_process:unread"]);
	});

	it("leaves the module's literals and each use's text as they are written", () => {
		const text = mocked("async (load) => go(await load(), load)", `import(${CHILD})`);
		const { literals, unplaced } = scanModule(text);
		expect(literals.map(({ kind, value }) => `${kind}:${value}`)).toEqual([
			"static:vitest",
			"dynamic:node:child_process",
		]);
		expect(unplaced.map(({ tokens }) => tokens)).toContain("go ( await load ( ) , load )");
	});

	it("passes unread without the reading", () => {
		const unread = scannerCopy(
			copies,
			"const tokens = originalLoads(scanned.tokens, found, written);",
			"const tokens = scanned.tokens;",
		);
		for (const [label, body] of BODIES) {
			expect([label, refusals(mocked(loading(body)), "a.mts", unread)]).toEqual([label, []]);
		}
		for (const factory of [...PARAMETERS, ...OTHER_USES]) {
			expect([factory, refusals(mocked(factory), "a.mts", unread)]).toEqual([factory, []]);
		}
	});
});
