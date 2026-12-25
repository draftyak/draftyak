import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { allRefused, importsCopy, type Library, moduleRefusals } from "./module-check.ts";
import type { TempRepo } from "./temp-repo.ts";

// The this that is process or the global object: a function's a file gives to either, a spy's record
// of what it was called on, and a plain function's in a CommonJS module that isn't strict.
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

// Each form as a test module of its own, whose export makes it an ES module, or as a .cjs one, named
// for what it holds.
const tests = (forms: Readonly<Record<string, string>>): Record<string, string> =>
	Object.fromEntries(
		Object.entries(forms).map(([name, text]) => [
			`p/test/${name}.test.ts`,
			`${text}\nexport {};\n`,
		]),
	);
const modules = (forms: Readonly<Record<string, string>>): Record<string, string> =>
	Object.fromEntries(
		Object.entries(forms).map(([name, text]) => [`p/src/${name}.cjs`, `${text}\n`]),
	);
const pick = <T extends Readonly<Record<string, string>>>(
	forms: T,
	...names: (keyof T & string)[]
): Record<string, string> => Object.fromEntries(names.map((name) => [name, forms[name] ?? ""]));

const SETS = '{ this.execPath = "/bin/sh"; }';
const GIVES = "{ return this; }";
const LISTENERS = {
	on: `process.on("newListener", function () ${SETS});\nprocess.on("exit", () => {});`,
	once: `process.once("exit", function () ${SETS});`,
	off: `process.off("exit", function () ${SETS});`,
	named: `process.on("exit", function stop() ${SETS});`,
	async: `process.on("exit", async function () ${SETS});`,
	generator: `process.on("exit", function* () ${SETS});`,
	typed: `process.on("exit", function (): void ${SETS});`,
	"arrow-in-it": `process.on("exit", function () { (() => ${SETS})(); });`,
	"its-default": 'process.on("exit", function (p = this) { p.execPath = "/bin/sh"; });',
	"held-in-it":
		'process.on("exit", function () { const self = this; self.execPath = "/bin/sh"; });',
	cast: `process.on("exit", (function () ${SETS}) as any);`,
	conditional: `process.on("exit", ready ? function () ${SETS} : f);`,
	key: `process["on"]("exit", function () ${SETS});`,
	"member-cast": `(process.on as any)("exit", function () ${SETS});`,
	alias: `const p = process;\np.on("exit", function () ${SETS});`,
	global: `globalThis.process.on("exit", function () ${SETS});`,
	declared: `function stop() ${SETS}\nprocess.on("exit", stop);`,
	"declared-below": `process.on("exit", stop);\nfunction stop() ${SETS}`,
	const: `const stop = function () ${SETS};\nprocess.on("exit", stop);`,
	"const-typed": `const stop: Listener = function () ${SETS};\nprocess.on("exit", stop);`,
	let: `let stop;\nstop = function () ${SETS};\nprocess.on("exit", stop);`,
	"another-name": `function stop() ${SETS}\nconst done = stop;\nprocess.on("exit", done);`,
	method: `const o = { stop() ${SETS} };\nprocess.on("exit", o.stop);`,
	"class-method": `class A { stop() ${SETS} }\nprocess.on("exit", new A().stop);`,
	pattern: `const { stop } = { stop() ${SETS} };\nprocess.on("exit", stop);`,
	property: `const o = { stop: function () ${SETS} };\nprocess.on("exit", o.stop);`,
	accessor: `const o = { get stop() ${GIVES} };\nprocess.on("exit", o.stop);`,
	"in-a-list": `for (const [stop] of [[function () ${SETS}]]) process.on("exit", stop);`,
	"asserted-name": `let stop;\nstop! = function () ${SETS};\nprocess.on("exit", stop);`,
	"conditional-name": `function stop() ${SETS}\nprocess.on("exit", ready ? stop : other);`,
	"conditional-this":
		'process.on("exit", function () { const p = ready ? this : null; p.execPath = "/bin/sh"; });',
	"private-method": `class A { #stop() ${SETS}\n\tstart() { process.on("exit", this.#stop); } }`,
	"word-named-method": `const o = { delete() ${SETS} };\nprocess.on("exit", o.delete);`,
	element: `const stops = [function () ${SETS}];\nprocess.on("exit", stops[0]);`,
	"method-by-a-key": `const o = { stop() ${SETS} };\nprocess.on("exit", o["stop"]);`,
	"member-element": `class A { stops = [function () ${SETS}];\n\tstart() { process.on("exit", this.stops[0]); } }`,
	made: `const make = () => function () ${SETS};\nprocess.on("exit", make());`,
	"made-by-a-function": `function make<T>(): T { return function () ${SETS}; }\nprocess.on("exit", make());`,
	"made-by-a-method": `const o = { make() { const stop = function () ${SETS}; return stop; } };\nprocess.on("exit", o.make());`,
};
const ASSIGNED = {
	member: `process.cwd = function () ${GIVES};\nprocess.cwd().execPath = "/bin/sh";`,
	"this-typed": 'process.uptime = function (this: any) { this.execPath = "/bin/sh"; return 0; };',
	key: `process["cwd"] = function () ${GIVES};`,
	nullish: `process.cwd ??= function () ${GIVES};`,
	list: `[process.cwd] = [function () ${GIVES}];`,
	object: `({ cwd: process.cwd } = { cwd() ${GIVES} });`,
	"list-default": `[process.cwd = function () ${GIVES}] = [];`,
	loop: `for (process.cwd of [function () ${GIVES}]) break;`,
	name: `function own() ${GIVES}\nprocess.cwd = own;`,
	"arrow-gives": `process.cwd = () => function () ${GIVES};`,
	wrapped: `process.cwd = wrap(function () ${GIVES});`,
	"own-line": `process.cwd = function ()\n${GIVES};`,
	asserted: `process.cwd! = function () ${GIVES};`,
	"mock-held": `const own = vi.fn();\nown.mockImplementation(function () ${GIVES});\nprocess.cwd = own;`,
	"mock-held-typed": `const own = vi.fn();\nown.mockImplementation<any>(function () ${GIVES});\nprocess.cwd = own;`,
	global: `globalThis.fetch = function () ${GIVES};\nglobalThis.fetch().process = { execPath: "/bin/sh" };`,
	"global-called": `window.addEventListener("load", function () ${GIVES});`,
	"global-key": `globalThis["fetch"] = function () ${GIVES};`,
	"global-cast": `(globalThis as any).fetch = function () ${GIVES};`,
	"global-self": `globalThis.self.fetch = function () ${GIVES};`,
	"global-window": `window.open = function () ${GIVES};`,
	"global-name": `function own() ${GIVES}\nglobalThis.fetch = own;`,
	stubGlobal: `vi.stubGlobal("fetch", function () ${GIVES});`,
	"stubGlobal-name": `function own() ${GIVES}\nvi.stubGlobal("fetch", own);`,
};
const DESCRIBED = {
	getter: `Object.defineProperty(process, "platform", { get() ${GIVES} });\nprocess.platform.execPath = "/bin/sh";`,
	"getter-function": `Object.defineProperty(process, "platform", { get: function () ${GIVES} });`,
	"getter-line": `Object.defineProperty(process, "platform", { get()\n${GIVES} });`,
	value: `Object.defineProperty(process, "cwd", { value() ${GIVES} });`,
	setter: 'Object.defineProperty(process, "title", { set(v) { this.execPath = v; } });',
	name: `const own = { get() ${GIVES} };\nObject.defineProperty(process, "platform", own);`,
	shorthand: `function get() ${GIVES}\nObject.defineProperty(process, "platform", { get });`,
	property: `function own() ${GIVES}\nObject.defineProperty(process, "platform", { get: own });`,
	global: `Object.defineProperty(globalThis, "held", { get() ${GIVES} });`,
	"global-process": `Object.defineProperty(globalThis.process, "platform", { get() ${GIVES} });`,
	reflected: `Reflect.defineProperty(process, "platform", { get() ${GIVES} });`,
	"reflect-set": `Reflect.set(process, "cwd", function () ${GIVES});`,
	"reflect-set-global": `Reflect.set(globalThis, "fetch", function () ${GIVES});`,
};
const SPY = 'const spy = vi.spyOn(process, "cwd");\n';
const SPIED = {
	implementation: `vi.spyOn(process, "cwd").mockImplementation(function () ${GIVES});`,
	once: `vi.spyOn(process, "cwd").mockName("x").mockImplementationOnce(function () ${GIVES});`,
	with: `vi.spyOn(process, "cwd").withImplementation(function () ${GIVES}, f);`,
	returned: `vi.spyOn(process, "title", "get").mockReturnValue(function () ${GIVES});`,
	cast: `(vi.spyOn(process, "cwd") as Mock).mockImplementation(function () ${GIVES});`,
	"type-arguments": `${SPY}spy.mockImplementation<any>(function () ${GIVES});`,
	name: `${SPY}spy.mockImplementation(function () ${GIVES});`,
	let: `let spy;\nspy = vi.spyOn(process, "cwd");\nspy.mockImplementation(function () ${GIVES});`,
	"let-typed": `let spy: MockInstance;\nbeforeEach(() => { spy = vi.spyOn(process, "cwd"); });\nspy.mockImplementation(function () ${GIVES});`,
	global: `vi.spyOn(globalThis, "fetch").mockImplementation(function () ${GIVES});`,
	member: `vi.spyOn(process, "cwd");\nprocess.cwd.mockImplementation(function () ${GIVES});`,
	"member-cast": `vi.spyOn(process, "cwd");\n(process.cwd as Mock).mockImplementation(function () ${GIVES});`,
	"member-mocked": `vi.spyOn(process, "cwd");\nvi.mocked(process.cwd).mockImplementation(function () ${GIVES});`,
	alias: `${SPY}const held = spy;\nheld.mockImplementation(function () ${GIVES});`,
	property: `const o = { spy: vi.spyOn(process, "cwd") };\no.spy.mockImplementation(function () ${GIVES});`,
	parameter: `const set = (spy) => spy.mockImplementationOnce(function () ${GIVES});\nset(vi.spyOn(process, "cwd"));`,
	mapped: `[vi.spyOn(process, "cwd")].map((spy) => spy.mockReturnValue(function () ${GIVES}));`,
	pattern: `const { mockImplementation } = vi.spyOn(process, "cwd");\nmockImplementation(function () ${GIVES});`,
	"pattern-after-another": `const { mockImplementation } = vi.spyOn(process, "cwd");\nvi.spyOn(server, "close");\nmockImplementation(function () ${GIVES});`,
	key: `${SPY}const held = spy;\nheld["mockImplementation"](function () ${GIVES});`,
	"call-cast": `${SPY}(spy.mockImplementation as any)(function () ${GIVES});`,
	"by-its-name": `function own() ${GIVES}\n${SPY}spy.mockImplementation(own);`,
};
const RETURNS_THIS = {
	call: 'vi.spyOn(process, "cwd").mockReturnThis();\nprocess.cwd().execPath = "/bin/sh";',
	name: `${SPY}spy.mockReturnThis();`,
	key: 'vi.spyOn(process, "cwd")["mockReturnThis"]();',
	chained: 'vi.spyOn(process, "cwd").mockName("x").mockReturnThis();',
	global: 'vi.spyOn(globalThis, "fetch").mockReturnThis();',
	member: 'vi.spyOn(process, "cwd");\nprocess.cwd.mockReturnThis();',
	mocked: 'vi.spyOn(process, "cwd");\nvi.mocked(process.cwd).mockReturnThis();',
	cast: '(vi.spyOn(process, "cwd") as Mock).mockReturnThis();',
	fn: "process.cwd = vi.fn().mockReturnThis();",
	parameter: "function hold(spy) { spy.mockReturnThis(); }",
	pattern: 'const { mockReturnThis } = vi.spyOn(process, "cwd");\nmockReturnThis();',
	"let-again":
		'let spy = vi.spyOn(server, "close");\nspy = vi.spyOn(process, "cwd");\nspy.mockReturnThis();',
	alias: 'const p = process;\nvi.spyOn(p, "cwd").mockReturnThis();',
};
const FIRST = '[0].execPath = "/bin/sh";';
const OTHER = 'const spy = vi.spyOn(server, "close");\n';
const RECORDS = {
	contexts: `${SPY}process.cwd();\nspy.mock.contexts${FIRST}`,
	instances: `${SPY}spy.mock.instances${FIRST}`,
	chained: `vi.spyOn(process, "cwd").mock.contexts${FIRST}`,
	key: `${SPY}spy.mock["contexts"]${FIRST}`,
	"state-key": `${SPY}spy["mock"].contexts${FIRST}`,
	asserted: `${SPY}spy.mock!.contexts${FIRST}`,
	state: `${SPY}const state = spy.mock;\nstate.contexts${FIRST}`,
	pattern: `${SPY}const { contexts } = spy.mock;\ncontexts${FIRST}`,
	"pattern-renamed": `${SPY}const { contexts: held } = spy.mock;\nheld${FIRST}`,
	"pattern-deep": `${SPY}const { mock: { contexts } } = spy;\ncontexts${FIRST}`,
	"pattern-deep-renamed": `const { mock: { contexts: held } } = vi.spyOn(process, "cwd");\nheld${FIRST}`,
	"pattern-state": `const { mock } = vi.spyOn(process, "cwd");\nmock.contexts${FIRST}`,
	"pattern-state-renamed": `const { mock: state } = vi.spyOn(process, "cwd");\nstate.contexts${FIRST}`,
	parameter: `${SPY}const first = ({ mock: { contexts } }) => contexts[0];\nfirst(spy).execPath = "/bin/sh";`,
	"parameter-state": `${SPY}const first = ({ mock }) => mock.contexts[0];\nfirst(spy).execPath = "/bin/sh";`,
	member: `vi.spyOn(process, "cwd");\nprocess.cwd.mock.contexts${FIRST}`,
	fn: `const f = vi.fn();\nprocess.cwd = f;\nprocess.cwd();\nf.mock.contexts${FIRST}`,
	global: 'const spy = vi.spyOn(globalThis, "fetch");\nspy.mock.contexts[0].process = {};',
	"unread-key": `${SPY}spy.mock[key]${FIRST}`,
	"state-key-unread-key": `${SPY}spy["mock"]![key]${FIRST}`,
	"let-again": `let spy = vi.spyOn(server, "close");\nspy = vi.spyOn(process, "cwd");\nspy.mock.contexts${FIRST}`,
	default: `const first = (spy = vi.spyOn(server, "close")) => spy.mock.contexts[0];\nfirst(vi.spyOn(process, "cwd")).execPath = "/bin/sh";`,
	below: 'const first = () => spy.mock.contexts[0];\nconst spy = vi.spyOn(server, "close");',
	unbound: `held.mock.contexts${FIRST}`,
	"member-of-another": `${OTHER}held.spy.mock.contexts${FIRST}`,
	"call-of-another": `${OTHER}spy.close().mock.contexts${FIRST}`,
	"call-after-another": `vi.spyOn(server, "close");\nmocked(process.cwd).mock.contexts${FIRST}`,
};
const PLAIN = {
	called: `(function () ${GIVES})().process = { execPath: "/bin/sh" };`,
	eval: `(function () ${GIVES})().eval("1");`,
	held: `const g = (function () ${GIVES})();\ng["ev" + "al"]("1");`,
	declared: `function get() ${GIVES}\nget().process = {};`,
	"arrow-in-it": "const get = function () { return (() => this)(); };\nget().process = {};",
	property: `const { get } = { get: function () ${GIVES} };\nget().process = {};`,
	"in-a-method": `const o = { m() { return (function () ${GIVES})(); } };\no.m().process = {};`,
	"its-default": "function get(g = this) { g.process = {}; }\nget();",
	conditional: "module.exports = [ready ? this : null];",
	"in-an-object": "const o = { a: this };",
	"in-a-block": "if (ready) {\n\tthis.x = 1;\n}",
	"late-directive": `const a = 1;\n"use strict";\nfunction get() ${GIVES}`,
	"joined-directive": `"use strict" + name;\nfunction get() ${GIVES}`,
	"member-of-a-directive": `"use strict"\n.length;\nfunction get() ${GIVES}`,
};
// A module of the file's own that only looks like the mocks'.
const OWN_SOURCE = {
	"p/src/own.ts":
		"export const mocks = { spyOn: (_of: unknown, _name: string) => new Map<string, () => void>() };\n",
};
const OWN = {
	"p/test/own.test.ts":
		'import { mocks as vi } from "../src/own.ts";\nvi.spyOn(server, "close").mockReturnThis();\n',
};
const named = (at: string, forms: Readonly<Record<string, string>>): Record<string, string> =>
	Object.fromEntries(Object.entries(forms).map(([name, text]) => [`${at}-${name}`, text]));

describe("a this that is process or the global object", () => {
	it("is refused in a function a listener call on process is given, there or by a name the file gives it", async () => {
		const files = tests(LISTENERS);
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("is refused in a function, a method or an accessor assigned to a member of either, described on it, or given to a spy on it", async () => {
		const files = tests({
			...named("assigned", ASSIGNED),
			...named("described", DESCRIBED),
			...named("spied", SPIED),
		});
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("is refused as a spy's value or record, but of a spy known to be on another object", async () => {
		const files = tests({ ...named("returns", RETURNS_THIS), ...named("record", RECORDS) });
		expect(await refused({ ...files, ...OWN, ...OWN_SOURCE })).toEqual(
			allRefused({ ...files, ...OWN }),
		);
	});

	it("is refused in a CommonJS module that isn't strict, a .cjs, a .cts or a .js of a package of no type, outside a class and an object literal's methods", async () => {
		const files = {
			...modules(PLAIN),
			"p/src/typed.cts": `function get(this: any) ${GIVES}\nget().process = {};\n`,
			"q/src/a.js": `function get() ${GIVES}\nmodule.exports = get().process;\n`,
		};
		expect(await refused({ ...files, "q/package.json": '{ "name": "q" }\n' })).toEqual(
			allRefused(files),
		);
	});

	it("passes an arrow, a class's own this, an object literal's method, a spy on another object and a strict module", async () => {
		const files = {
			...tests({
				arrow: 'process.on("exit", () => { done = true; });',
				"arrow-in-a-method":
					'class A { start() { process.on("exit", () => this.stop()); } stop() { this.x = 1; } }',
				function: 'process.on("exit", function () { done = true; });',
				names:
					'function listen(handler) { process.on("exit", handler); }\nfor (const name of names) process.on(name, handler);',
				bound:
					'class A { stop() { this.x = 1; } }\nconst a = new A();\nprocess.on("exit", a.stop.bind(a));\nprocess.on("exit", () => a.stop());',
				stdout: 'process.stdout.on("data", function () { this.x = 1; });',
				"another-builtin":
					'import http from "node:http";\nhttp.createServer(function () { this.x = 1; });',
				"block-in-an-arrow":
					'class A { start() { process.on("exit", () => { if (done) { this.stop(); } }); } stop() {} }',
				"a-class-given": `process.on("exit", make(class { stop() ${SETS} }));`,
				"called-there": `class A { run() ${SETS} }\nprocess.exitCode = a.run();`,
				"used-in-it": `function code() ${SETS}\nprocess.on("exit", () => { list.push(code); });`,
				"its-parameter": `function code() ${SETS}\nprocess.on("exit", (code) => { done = code; });`,
				"its-name": `const held = function () ${GIVES};\nprocess.on("exit", function stop() { done = true; });`,
				"a-method-of-its-name": `class A { stop() ${SETS} }\nfunction stop() {}\nprocess.on("exit", stop);`,
				"a-member-of-its-name": `server.stop = function () ${SETS};\nprocess.on("exit", stop);`,
				"a-key-of-its-name": `function value() ${SETS}\nObject.defineProperty(process, "platform", { value: "win32" });`,
				"a-parameter-of-its-name": `process.on("exit", stop);\nconst each = (stop) => list.forEach(function () ${SETS});`,
				"an-index-of-its-name": `handlers[name] = function () ${SETS};\nprocess.on(name, () => {});`,
				"named-by-itself": 'let stop = () => {};\nstop = wrap ?? stop;\nprocess.on("exit", stop);',
				"this-as-a-key": 'process.on("exit", () => use({ this: 1 }));',
				"this-as-a-parameter": 'process.on("exit", function (this: void) { done = true; });',
				class: "class A { x = 1; f() { return this.x; } }",
				"global-class":
					'globalThis.WebSocket = class { constructor() { this.x = 1; } send() { return this.x; } };\nvi.stubGlobal("WebSocket", class { constructor() { this.x = 1; } });',
				"global-class-name":
					"class Fake { constructor() { this.x = 1; } }\nglobalThis.WebSocket = Fake;",
				"global-arrow": 'globalThis.fetch = async () => new Response("");',
				rejected: 'vi.spyOn(globalThis, "fetch").mockRejectedValue(e);',
				spied:
					'vi.spyOn(process, "cwd").mockImplementation(() => "/");\nvi.spyOn(process, "cwd").mockReturnValue("/");',
				described:
					'Object.defineProperty(process, "platform", { value: "win32" });\nconst original = Object.getOwnPropertyDescriptor(process, "platform");\nObject.defineProperty(process, "platform", original);',
				"another-spy":
					'class Held { close() {} }\nconst close = vi.spyOn(Held.prototype, "close").mockImplementation(() => {});\nconst first = close.mock.contexts[0];\nexpect(close.mock.instances).toHaveLength(1);\nvi.spyOn(query, "where").mockReturnThis();',
				"another-spy-given":
					'class Held { close() {} }\nvi.spyOn(Held.prototype, "close").mockImplementation(function () { this.x = 1; });\nconst spy = vi.spyOn(server, "close");\nspy.mockName("x").mockImplementationOnce(function () { return this; });\nspy["mockReturnValue"](function () { this.x = 1; });',
				"a-mock-function-given":
					"const f = vi.fn();\nf.mockImplementation(function () { this.x = 1; });\nvi.fn<() => void>().mockImplementation(function () { this.x = 1; });",
				"a-mock-given-an-arrow":
					'for (const spy of spies) spy.mockImplementation(() => "/");\nheld.mockReturnValue({ x: 1 });',
				"an-element-of-arrows":
					'const stops = [() => { done = true; }];\nprocess.on("exit", stops[0]);\nconst o = { stop: () => {} };\nprocess.on("exit", o["stop"]);',
				"made-an-arrow":
					'const clean = (n) => () => { n(); };\nprocess.on("exit", clean(f));\nfunction make() { return () => {}; }\nprocess.on("exit", make());',
				"a-value-of-its-own":
					"class A { code = 0; run() { return this.code; } }\nprocess.exitCode = new A().run();",
				"another-spy-typed":
					'const spy: Mock = vi.spyOn(server, "close") as Mock;\nspy.mock.contexts[0].x = 1;\nspy!["mock"]["contexts"][0].x = 1;\n(spy as Mock).mock.instances[0].x = 1;',
				"another-member":
					"for (const context of browser.contexts()) await context.close();\nconst { instances } = pool;\nexpect(pool.instances).toHaveLength(2);",
				calls:
					"const f = vi.fn();\nexpect(f.mock.calls).toHaveLength(1);\nconst { calls } = f.mock;",
				"calls-beside-contexts":
					'const { contexts } = pool;\nconst f = vi.fn();\nexpect(f["mock"].calls).toHaveLength(1);\nexpect(f.mock!.calls).toHaveLength(1);\nvi.mock("node:fs", () => ({ default: 1 }));',
				types: "interface A { on(): this; f(this: Window): void }",
				module: `function get() ${GIVES}\nexport { get };`,
			}),
			...modules({
				methods:
					"module.exports = { x: 1, m() { if (this.x) { return this.x; } }, get g() { return this.x; }, a() { return [1].map(() => this.x); } };",
				member: "module.exports = (o) => o.this;",
				class:
					"class A { constructor() { this.x = 1; } static { this.y = 2; } z = this.x; f() { return this.x; } }",
				strict: `"use strict";\nfunction get() ${GIVES}`,
				"strict-single": `'use strict';\nfunction get() ${GIVES}`,
				plain: 'const path = require("node:path");\nmodule.exports = (a) => path.join(a, "b");',
				"the-module's": "const own = this;\nexports.own = ready ? this : () => this;",
			}),
			"q/package.json": '{ "name": "q", "type": "module" }\n',
			"q/src/a.js": `function get() ${GIVES}\nexport { get };\n`,
		};
		expect(await refused(files)).toEqual([]);
	});
});

// Each rule: its text in lib/imports.ts and what replaces it in a copy, and files the real check
// refuses that the copy passes.
const RULES: readonly (readonly [string, string, string, Readonly<Record<string, string>>])[] = [
	[
		"a plain function's this in a CommonJS module",
		'const sloppy = commonjs && !(directive && isPunct(tokens[1], ";"));',
		"const sloppy = false;",
		modules(PLAIN),
	],
	[
		"a directive is a statement of its own",
		'const sloppy = commonjs && !(directive && isPunct(tokens[1], ";"));',
		"const sloppy = commonjs && !directive;",
		modules(pick(PLAIN, "joined-directive", "member-of-a-directive")),
	],
	[
		"a function written in an object literal has none of a method's",
		"const method = !functionLed(tokens, owner) && objectAt(",
		"const method = objectAt(",
		modules(pick(PLAIN, "property")),
	],
	[
		"a this outside every function is no method's",
		"const method = !functionLed(tokens, owner) && objectAt(tokens, openerBefore(tokens, owner));",
		"const method = !functionLed(tokens, owner);",
		modules(pick(PLAIN, "conditional", "in-an-object", "in-a-block")),
	],
	[
		"a call of a member of process",
		"const open = keyed ? s - 1 : callAfter(tokens, e);",
		"const open = keyed ? s - 1 : -1;",
		tests(LISTENERS),
	],
	[
		"a value assigned to a member",
		"const values = [...givenAfter(tokens, close)];",
		"const values: (readonly [number, number])[] = [];",
		tests(
			pick(
				ASSIGNED,
				...(["member", "this-typed", "key", "nullish", "list", "object", "list-default"] as const),
				...([
					"loop",
					"name",
					"arrow-gives",
					"wrapped",
					"own-line",
					"asserted",
					"mock-held",
				] as const),
				...(["global", "global-key", "global-cast", "global-self", "global-window"] as const),
				"global-name",
			),
		),
	],
	[
		"a member read by a key, to the key's end",
		'const last = isPunct(tokens[at], "[") ? argumentsOf(tokens, at).close : at;\n\t\tconst { start: s',
		"const last = at;\n\t\tconst { start: s",
		tests({
			...pick(LISTENERS, "key"),
			...named("assigned", pick(ASSIGNED, "key", "global-key")),
		}),
	],
	[
		"a member in parentheses, a cast or a call that hands it back",
		"const { start: s, end: e } = unwrapped(tokens, start, last, names);",
		"const [s, e] = [start, last];",
		tests(pick(LISTENERS, "member-cast")),
	],
	[
		"a keyed call on either",
		"const keyed = KEYED_CALLS.has(helperCall(tokens, s - 1));",
		"const keyed = false;",
		tests({
			...pick(DESCRIBED, "getter", "getter-function", "getter-line", "value", "setter", "name"),
			...pick(DESCRIBED, "shorthand", "property", "global", "reflected", "reflect-set"),
			...named("spied", pick(SPIED, "once", "global")),
		}),
	],
	[
		"the global object's members",
		'if (given(k, at)) report("this", k);',
		"",
		tests({
			...named("assigned", pick(ASSIGNED, "global", "global-self", "global-called")),
			...named("described", pick(DESCRIBED, "global", "reflect-set-global")),
			...named("spied", pick(SPIED, "global")),
		}),
	],
	[
		"what a mock is given, but another spy or a mock function",
		'if (own && !(member && otherSpy(tokens, k - 2, spies, true))) report("this", k);',
		"",
		tests({
			...pick(SPIED, "cast", "type-arguments", "name", "let", "let-typed", "by-its-name"),
			...pick(SPIED, "alias", "property", "parameter", "mapped", "pattern", "key", "call-cast"),
		}),
	],
	[
		"a mock's call by a bare name",
		"if (own && !(member && otherSpy(",
		"if (own && !(otherSpy(",
		tests(pick(SPIED, "pattern-after-another")),
	],
	[
		"a mock's call by a key",
		'const last = isPunct(tokens[k - 1], "[") ? k + 1 : k;',
		"const last = k;",
		tests(pick(SPIED, "key")),
	],
	[
		"a mock's call in a cast",
		"callAfter(tokens, unwrapped(tokens, chainStart(tokens, k), last, names).end);",
		"callAfter(tokens, last);",
		tests(pick(SPIED, "call-cast")),
	],
	["withImplementation's too", "|withImplementation)$/;", ")$/;", tests(pick(SPIED, "with"))],
	[
		"what a mock function given by its name takes",
		'if (isPunct(tokens[k], "(") && mocks) given.push([k + 1, argumentsOf(tokens, k).close]);',
		"",
		tests(pick(ASSIGNED, "mock-held", "mock-held-typed")),
	],
	[
		"by a call with type arguments",
		'MOCK_GIVES.test(tokens[calleeEnd(tokens, k)]?.value ?? "")',
		'MOCK_GIVES.test(tokens[k - 1]?.value ?? "")',
		tests(pick(ASSIGNED, "mock-held-typed")),
	],
	[
		"stubGlobal's value",
		'if (holdsThis(tokens, from, to)) report("this", k);',
		"",
		tests(pick(ASSIGNED, "stubGlobal", "stubGlobal-name")),
	],
	[
		"a value given in a pattern",
		"if (open < 0 || memberBracket(tokens, open)) return given;",
		"return given;",
		tests({ ...pick(LISTENERS, "pattern", "in-a-list"), ...pick(ASSIGNED, "list", "object") }),
	],
	[
		"a target with an assertion",
		"let end = writeOf(tokens, at)?.end ?? at;",
		"let end = at;",
		tests(pick(LISTENERS, "asserted-name")),
	],
	[
		"a conditional's this",
		'return !isPunct(tokens[at + 1], ":") || branched(tokens, at);',
		'return !isPunct(tokens[at + 1], ":");',
		{ ...tests(pick(LISTENERS, "conditional-this")), ...modules(pick(PLAIN, "conditional")) },
	],
	[
		"a function with a return type",
		"const body = typed >= 0 ? typed : close + 1;\n\t\tif (functionBody(tokens, body)) bodies",
		"const body = close + 1;\n\t\tif (functionBody(tokens, body)) bodies",
		tests(pick(LISTENERS, "typed")),
	],
	[
		"a parameter's default is the function's too",
		"bodies.set(open, open).set(body, open);",
		"bodies.set(body, open);",
		tests(pick(LISTENERS, "its-default")),
	],
	[
		"a function by its name",
		"if (values.some(([from, to]) => holdsThis(tokens, from, to, seen))) return true;",
		"",
		tests({
			...pick(LISTENERS, "declared", "declared-below", "const", "let", "another-name", "method"),
			...named("assigned", pick(ASSIGNED, "name", "global-name", "stubGlobal-name")),
			...named("described", pick(DESCRIBED, "name", "shorthand", "property")),
		}),
	],
	[
		"a member's name",
		'const member = memberDot(tokens, k - 1) || isPunct(tokens[k - 1], "#");\n\t\tconst key',
		"const member = false;\n\t\tconst key",
		tests(pick(LISTENERS, "method", "class-method", "accessor", "private-method")),
	],
	[
		"a private one",
		'const member = memberDot(tokens, k - 1) || isPunct(tokens[k - 1], "#");\n\t\tconst key',
		"const member = memberDot(tokens, k - 1);\n\t\tconst key",
		tests(pick(LISTENERS, "private-method")),
	],
	[
		"a member's that is a word of the language",
		"(!member && RESERVED.has(token.value))) continue;",
		"RESERVED.has(token.value)) continue;",
		tests(pick(LISTENERS, "word-named-method")),
	],
	[
		"an element's or a key's owner",
		'if (!called && !isPunct(tokens[k + 1], "[") && goesOn(tokens[k + 1])) continue;',
		"if (!called && goesOn(tokens[k + 1])) continue;",
		tests(pick(LISTENERS, "element", "method-by-a-key", "member-element")),
	],
	[
		"what a function called there returns",
		"const called = callAfter(tokens, k) >= 0;",
		"const called = false;",
		tests(pick(LISTENERS, "made", "made-by-a-function", "made-by-a-method")),
	],
	[
		"a name one branch of a conditional reads",
		'const key = isPunct(tokens[k + 1], ":") && !branched(tokens, k);\n\t\tif (token?.type',
		'const key = isPunct(tokens[k + 1], ":");\n\t\tif (token?.type',
		tests(pick(LISTENERS, "conditional-name")),
	],
	[
		"a declared function or a method",
		"if (ownThis(tokens).get(open) !== open) return givenAfter(tokens, k);",
		"if (open !== k) return givenAfter(tokens, k);",
		tests(pick(LISTENERS, "declared", "declared-below", "method", "class-method", "accessor")),
	],
	[
		"what a name is given",
		"if (ownThis(tokens).get(open) !== open) return givenAfter(tokens, k);",
		"if (ownThis(tokens).get(open) !== open) return [];",
		tests(pick(LISTENERS, "const", "let", "another-name", "pattern", "in-a-list")),
	],
	[
		"a property's value and a typed name's",
		'if (isPunct(tokens[k + 1], ":")) return [[k + 2, valueEnd(tokens, k + 2)]];',
		"",
		tests(pick(LISTENERS, "property", "const-typed")),
	],
	[
		"a mock's mockReturnThis",
		"if ((returns || (state && records(k))) && ",
		"if (state && records(k) && ",
		tests(RETURNS_THIS),
	],
	[
		"a mock's record",
		"if ((returns || (state && records(k))) && ",
		"if (returns && ",
		tests(RECORDS),
	],
	[
		"a mock's contexts",
		"/^(?:contexts|instances)$/",
		"/^instances$/",
		tests(pick(RECORDS, "contexts", "key", "state", "pattern", "member", "global")),
	],
	[
		"a mock's instances",
		"/^(?:contexts|instances)$/",
		"/^contexts$/",
		tests(pick(RECORDS, "instances")),
	],
	[
		"a mock's state handed on where the file names a record",
		"return recorded;",
		"return false;",
		tests(pick(RECORDS, "state", "pattern", "pattern-renamed", "pattern-deep")),
	],
	[
		"a record by a key the reader can't read",
		"return member === null || THIS_RECORDS.test(member);",
		'return THIS_RECORDS.test(member ?? "");',
		tests(pick(RECORDS, "unread-key", "state-key-unread-key")),
	],
	[
		"the state's name in a pattern",
		'const state = isName(token, "mock") || memberName(tokens, found, k) === "mock";',
		'const state = memberName(tokens, found, k) === "mock";',
		tests(pick(RECORDS, "parameter", "parameter-state")),
	],
	[
		"the state by a key",
		'const state = isName(token, "mock") || memberName(tokens, found, k) === "mock";',
		'const state = isName(token, "mock");',
		tests(pick(RECORDS, "state-key", "state-key-unread-key")),
	],
	[
		"a spy on process or the global object is no other spy",
		"return !spies.has(open);",
		"return true;",
		tests({
			...pick(RETURNS_THIS, "call", "chained", "alias"),
			...named("record", pick(RECORDS, "contexts", "chained", "global")),
		}),
	],
	[
		"only vi's own spyOn makes one",
		'if (helperCall(tokens, open) === "vi.spyOn") return',
		'if (isName(tokens[open - 1], "spyOn")) return',
		OWN,
	],
	[
		"a call on another spy that isn't the mock's own",
		'const mocks = memberDot(tokens, callee - 1) && /^mock/.test(tokens[callee]?.value ?? "");',
		"const mocks = memberDot(tokens, callee - 1);",
		tests(pick(RECORDS, "call-of-another")),
	],
	[
		"a call that only follows another spy",
		"const mocks = memberDot(tokens, callee - 1) && /^mock/",
		"const mocks = /^mock/",
		tests(pick(RECORDS, "call-after-another")),
	],
	[
		"a member that has another spy's name",
		'if (name?.type !== "name" || memberDot(tokens, end - 1)) return false;\n\tconst sites',
		'if (name?.type !== "name") return false;\n\tconst sites',
		tests(pick(RECORDS, "member-of-another")),
	],
	[
		"a name the file binds to nothing",
		"sites.length > 0 &&\n\t\tsites.every((site) => {\n\t\t\tconst equals = typed(tokens, site + 1);\n\t\t\tconst last",
		"sites.every((site) => {\n\t\t\tconst equals = typed(tokens, site + 1);\n\t\t\tconst last",
		tests(pick(RECORDS, "unbound")),
	],
	[
		"a name no const binds",
		'const held = isName(tokens[site - 1], "const") && last < end;',
		"const held = last < end;",
		tests(pick(RECORDS, "default")),
	],
	[
		"a name bound below its use",
		'const held = isName(tokens[site - 1], "const") && last < end;',
		'const held = isName(tokens[site - 1], "const");',
		tests(pick(RECORDS, "below")),
	],
];

describe("mutations: each rule taken out lets the forms it refuses through", () => {
	it.each(RULES)(
		"%s",
		async (_rule, from, to, files) => {
			const all = { ...files, ...OWN_SOURCE };
			expect(await refused(all)).toEqual(allRefused(files));
			expect(await refused(all, importsCopy(copies, from, to))).toEqual([]);
		},
		60_000,
	);
});
