// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the samples are module text with templates.
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as imports from "../lib/imports.ts";
import { allRefused, moduleRefusals } from "./module-check.ts";
import { mutatedLibrary, type TempRepo } from "./temp-repo.ts";

type Imports = typeof imports;

// A member read by a computed key. One whose key spells a name that reaches a prototype or the
// Function constructor is read as that member; one whose key the reader can't read may be any, so
// it is refused where its value is written or run in place.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

// The folder that holds this file's mutated copies of the gate's library.
let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// Node's own loader, which holds far less of a copy than Vitest's module runner.
const load = createRequire(import.meta.url);

type Rows = readonly (readonly [label: string, text: string])[];
// Samples by their labels, each with what the scanner refuses in it, joined by commas.
type Samples = readonly (readonly [label: string, text: string, calls: string])[];

const refused = (rows: Rows): Samples => rows.map(([label, text]) => [label, text, "[computed]"]);
const passed = (rows: Rows): Samples => rows.map(([label, text]) => [label, text, ""]);

// The labels of the samples a scanner reads otherwise.
function wrong(lib: Imports, samples: Samples): string[] {
	const calls = (text: string): string => {
		const unread = lib.scanModule(`${text}\n`).unplaced.filter(({ why }) => why === "unread");
		return [...new Set(unread.map(({ call }) => call))].join();
	};
	return samples.filter(([, text, want]) => calls(text) !== want).map(([label]) => label);
}

// A sample inside a function whose parameters the reader can't read.
const inside = (body: string): string =>
	`async function g(o: any, k: string, n: any, c: boolean) { ${body} }`;

// Keys the reader can't read there.
const KEYS: Rows = [
	["a parameter", "k"],
	["a member", "n.k"],
	["a call's result", "n()"],
	["a conditional", 'c ? "constructor" : "a"'],
	["a fallback", 'k ?? "a"'],
	["a template with a substitution", "`con${k}`"],
	["a joined list", '["con", "structor"].join("")'],
	["a join with a name it can't read", '"con" + k'],
	["a list", '["constructor"]'],
	["a name no declaration binds", "missing"],
	["a conditional with arithmetic", 'c ? "constructor" : n - 1'],
	["a fallback with arithmetic", "k || n - 1"],
	["a guard with arithmetic", "n - 1 && k"],
	["a sequence with arithmetic", "n - 1, k"],
	["another member of Symbol", "Symbol.x"],
	["a symbol's description", 'Symbol("constructor").description!'],
];

// Each place that writes or runs a member's value, with the member o[k].
const USES: Rows = [
	["a member written", "o[k].x = 1;"],
	["a string key written", 'o[k]["x"] = 1;'],
	["a computed key written", "o[k][n] = 1;"],
	["an operator's assignment", "o[k].x += 1;"],
	["a logical assignment", "o[k].x ??= 1;"],
	["an update after the member", "o[k].x++;"],
	["an update before it", "++o[k].x;"],
	["an update before it on a line of its own", "n\n++\no[k].x;"],
	["a decrement before it", "--o[k].x;"],
	["a delete", "delete o[k].x;"],
	["an optional member's delete", "delete o[k]?.x;"],
	["an array pattern's target", "[o[k].x] = [1];"],
	["an object pattern's target", "({ a: o[k].x } = { a: 1 });"],
	["a for-of head's target", "for (o[k].x of [1]) n();"],
	["a for-in head's target", "for (o[k].x in { a: 1 }) n();"],
	["a member of an asserted value", "o[k]!.x = 1;"],
	["an asserted target", "o[k].x! = 1;"],
	["a member of a cast value", "(o[k] as any).x = 1;"],
	["a cast target", "(o[k].x as any) = 1;"],
	["a group", "(o[k]).x = 1;"],
	["a sequence", "(0, o[k]).x = 1;"],
	["a fallback", "(o[k] ?? {}).x = 1;"],
	["a conditional", "(c ? o[k] : {}).x = 1;"],
	["an assignment's value", "(n.p = o[k]).x = 1;"],
	["a logical assignment's value", "(o[k] ??= {}).x = 1;"],
	["an or assignment's value", "(o[k] ||= {}).x = 1;"],
	["an and assignment's value", "(o[k] &&= n).x = 1;"],
	["a case's statement", "switch (n) { case 1: o[k].x = 1; }"],
	["a label's statement", "a: o[k].x = 1;"],
	["a conditional's branch", "c ? n(1) : o[k].x = 1;"],
	["an object literal's value", "n({ a: o[k].x = 1 });"],
	["an awaited group", "(await o[k]).x = 1;"],
	["Object.assign", "Object.assign(o[k], { x: 1 });"],
	["Object.assign by a string key", 'Object["assign"](o[k], { x: 1 });'],
	["Object.assign of a cast value", "Object.assign(o[k] as any, { x: 1 });"],
	["Object.assign with type arguments", "Object.assign<any, any>(o[k], { x: 1 });"],
	["Object.assign, optional past a blank", "Object.assign?. (o[k], { x: 1 });"],
	["Object.defineProperty", 'Object.defineProperty(o[k], "x", { value: 1 });'],
	["Object.defineProperties", "Object.defineProperties(o[k], { x: { value: 1 } });"],
	["Object.setPrototypeOf", "Object.setPrototypeOf(o[k], n);"],
	["Reflect.set", 'Reflect.set(o[k], "x", 1);'],
	["Reflect.defineProperty", 'Reflect.defineProperty(o[k], "x", { value: 1 });'],
	["Reflect.deleteProperty", 'Reflect.deleteProperty(o[k], "x");'],
	["Reflect.setPrototypeOf", "Reflect.setPrototypeOf(o[k], n);"],
	["vi.spyOn", 'vi.spyOn(o[k], "x");'],
	["a call", 'o[k]("x");'],
	["an optional call", 'o[k]?.("x");'],
	["an optional call past a blank", 'o[k]?. ("x");'],
	["an asserted value's call", 'o[k]!("x");'],
	["a call with type arguments", 'o[k]<{ a: string; b?: () => n[] | -1 }, "c">("x");'],
	["a cast value's call", '(o[k] as any)("x");'],
	["new", 'new o[k]("x");'],
	["new without arguments", "new o[k];"],
	["new of a group", "new (o[k] as any);"],
	["a template's tag", "o[k]`x`;"],
	["a tag with type arguments", "o[k]<string>`x`;"],
	["call", 'o[k].call(null, "x");'],
	["an optional call of call", 'o[k]?.call(null, "x");'],
	["call by a string key", 'o[k]["call"](null, "x");'],
	["call's own call", 'o[k].call.call(o[k], null, "x");'],
	["apply", 'o[k].apply(null, ["x"]);'],
	["bind", "const f = o[k].bind(null);"],
	["Reflect.apply", 'Reflect.apply(o[k], null, ["x"]);'],
	["Reflect.construct", 'Reflect.construct(o[k], ["x"]);'],
];
const PLACES = refused(USES.map(([label, body]) => [label, inside(body)]));

// The other values a member may be read from.
const OWNERS = refused([
	["a group", inside("(o as any)[k].x = 1;")],
	["a literal", inside("([] as any)[k].x = 1;")],
	["a call's result", inside('n()[k]("x");')],
	["a call's result, updated", inside("++n<string>(1)[k].x;")],
	["a keyed member, updated", inside("++n[0][k].x;")],
	["a member past a !, constructed", inside("new n.a![k];")],
	["a call's member in a group, constructed", inside("new (n()[k] as any);")],
	["another keyed member", inside('o[k][n]("x");')],
	["a member past ?. and a blank", inside("o?. [k].x = 1;")],
	["this", 'class A { t(k: string) { this[k]("x"); } }'],
	["a private member", "class A { #t: any; m(k: string) { ++this.#t[k].x; } }"],
	["a name get, before a block", inside('get[k]("x")\n{ n(); }')],
	["a member before a block in a case", inside('switch (n) { case 1: { o[k]("x")\n{ n(); } } }')],
	["super", 'class A extends B { m(k: string) { super[k]("x"); } }'],
	["a namespace import", 'import * as all from "./x.ts"; function g(k: string) { all[k]("x"); }'],
]);

// Uses of a member by a key the reader can't read that write and run nothing of its value.
const OTHERS = passed([
	["the member itself", inside("o[k] = 1; o[k] ??= []; o[k]++; delete o[k];")],
	["a method of its value", inside("o[k].push(1); (o[k] ?? []).push(1); new o[k].Foo();")],
	["a write a level deeper", inside("o[k].a.b = 1;")],
	["a read", inside("const x = o[k].x; return o[k];")],
	["an instance's member", inside("return new F()[k];")],
	["a comparison", inside("return o[k] === 1 || o[k].x == null || o[k] != 2 || o[k].x !== 3;")],
	["a comparison by <", inside("if (o[k].a < o.b) return n; if (n > (2)) return o;")],
	["comparisons by < and >", inside("return [o[k] < 5 && n > (3), o[k] < 5 || n > (3)];")],
	[
		"arithmetic compared",
		inside(
			"return [[o[k] < n * 2, n > (3)], [o[k] < n + 1, n > (3)], [o[k] < n / 2, n > (3)], [o[k] < n % 2, n > (3)], [o[k] < n - 1, n > (3)]];",
		),
	],
	["a comparison before another declarator", inside("const x = o[k] < 5, y = n > (3);")],
	["a comparison before another statement", inside("const x = o[k] < 5; return n > (3);")],
	["a comparison in other brackets", inside("if (o[k] < 5) n(o > (3));")],
	["typeof", inside('return typeof o[k] === "string" || typeof o[k].x === "string";')],
	["in", inside("return o[k].x in n;")],
	["an argument of another call", inside("n(o[k]); n(o[k].x, o[k]); Object.assign({}, o[k]);")],
	[
		"a list or an object that holds it",
		inside("n([o[k]].length = 0); ({ a: o[k] } as any).x = 1;"),
	],
	["a group that gives another value", inside("(o[k] === n ? n : o).x = 1; (() => o[k])();")],
	["a string on the next line", inside('const x = o[k]\n"a".at(0);')],
	["the head of a statement", inside("if (o[k]) (n as any)(1); while (o[k]) [n.a, n.b] = n();")],
	["a parameter's default", "const g = (o: any, k: string, p = o[k]) => p;"],
	["a type", "function g(x: T[K]): T[K][] { return new Map<T[K], string>() as T[K]; }"],
	["a member of a type", 'const x: { a: T[K]["b"]; c: { d: T[K]["e"] } } = y;'],
	["a type parameter's constraint", 'const x: { [M in K]: { p: T[M]["p"] } } = { a: 1 };'],
	[
		"a method's computed name",
		"class A { static [n()](a: any) { return a; } async [n()](): Promise<void> {} get [n()]() { return 1; } } const a = { async [n()]() {}, get [n()]() { return 1; } };",
	],
	["an abstract method's computed name", "abstract class A { protected abstract [n()](): void; }"],
]);

// Keys the reader reads as names that reach a prototype or the Function constructor, with what each
// is refused for.
const NAMED: Samples = [
	[
		"a joined const",
		'const k = "__pro" + "to__"; ({} as any)[k].execArgv = ["--import=./gen/x.mjs"];',
		"__proto__",
	],
	[
		"two consts",
		'const a = "constructor", b = "prototype"; const o: any = make(); o[a][b].execArgv = [];',
		"constructor,prototype",
	],
	[
		"a const called",
		'const k = "constructor"; const f: any = make; f[k]("return 1")();',
		"constructor",
	],
	["a template", "const k = `__proto__`; make()[k].x = 1;", "__proto__"],
	["a const's alias", 'const a = "__proto__"; const k = a; make()[k].x = 1;', "__proto__"],
	["a join of consts", 'const a = "__pro", b = `to__`; make()[a + b].x = 1;', "__proto__"],
	["an annotated const", 'const k: string = "__proto__"; make()[k].x = 1;', "__proto__"],
	["a cast const", 'const k = "__proto__" as const; make()[k].x = 1;', "__proto__"],
	["a string past ?. and a blank", 'make()?. ["__proto__"].x = 1;', "__proto__"],
	[
		"a join with a let of a number and a string",
		'let k: any = 1; k = "or"; make()["construct" + k]("return 1")();',
		"constructor",
	],
	["a let assigned it", 'let k = "a"; k = "constructor"; make()[k]("return 1")();', "constructor"],
	[
		"a let given it by ??=",
		'let k: any = "a"; k ??= "constructor"; make()[k]("return 1")();',
		"constructor",
	],
	[
		"a let given it by ||=",
		'let k: any = "a"; k ||= "constructor"; make()[k]("return 1")();',
		"constructor",
	],
	[
		"a let given it by &&=",
		'let k: any = "a"; k &&= "constructor"; make()[k]("return 1")();',
		"constructor",
	],
	[
		"a let that may hold it",
		'let k = "__proto__"; k = input(); make()[k].x = 1;',
		"__proto__,[computed]",
	],
	[
		"a const before a line with ++",
		'const k = "constructor"\n++n\nmake()[k]("return 1")();',
		"constructor",
	],
	[
		"a const before a line with --",
		'const k = "constructor"\n--n\nmake()[k]("return 1")();',
		"constructor",
	],
	[
		"a const before a line with ~",
		'const k = "constructor"\n~n\nmake()[k]("return 1")();',
		"constructor",
	],
	[
		"a const before a line with !",
		'const k = "constructor"\n!n - 1\nmake()[k]("return 1")();',
		"constructor",
	],
	[
		"a const before a line with a block",
		'const k = "constructor"\n{ f(); }\n- 1\nmake()[k]("return 1")();',
		"constructor",
	],
	[
		"a const before a line with a decorator",
		'const k = "constructor"\n@f class A {}\n- 1\nmake()[k]("return 1")();',
		"constructor",
	],
	[
		"a let's value before a line with ++",
		'let k = "a"\nk = "constructor"\n++n\nmake()[k]("return 1")();',
		"constructor",
	],
	[
		"a joined const's value held",
		'const k = "__pro" + "to__"; const p = make()[k]; p.x = 1;',
		"prototype",
	],
	[
		"a const's value held",
		'const k = "constructor"; const F = make()[k]; F("return 1")();',
		"constructor",
	],
	["a pattern's string", 'const { "__proto__": p } = make(); p.x = 1;', "prototype"],
	["a pattern's const", 'const k = "__proto__"; const { [k]: p } = make(); p.x = 1;', "prototype"],
	["an annotated pattern's", 'const { "__proto__": p }: any = make(); p.x = 1;', "prototype"],
	["an assigned pattern's", 'let p: any; ({ ["__proto__"]: p } = make()); p.x = 1;', "prototype"],
	[
		"a pattern's prototype of a class of the global object's",
		'const { "prototype": p } = Array; p.x = 1;',
		"prototype",
	],
	["a pattern's constructor", 'const { "constructor": F } = make; F("return 1")();', "constructor"],
	[
		"a pattern's constructor, compared",
		'const { "constructor": F } = make; f(F === Object);',
		"constructor",
	],
	["Reflect.get's constructor", 'Reflect.get(make, "constructor")("return 1")();', "constructor"],
	[
		"Reflect.get's constructor held",
		'const F = Reflect.get(make, "constructor"); f(F === Object);',
		"constructor",
	],
	["Reflect.get's const", 'const k = "__proto__"; Reflect.get(make(), k).x = 1;', "__proto__"],
	[
		"a descriptor's const",
		'const k = "constructor"; const d = Object.getOwnPropertyDescriptor(make(), k);',
		"Object.getOwnPropertyDescriptor",
	],
];
const NAMED_READS = passed([
	[
		"a constructor compared, its type and its name",
		'const k = "constructor"; f(o[k] === Object, typeof o[k], o[k].name, Reflect.get(o, "constructor").name);',
	],
	["a prototype compared", 'const k = "__proto__"; f(o[k] === null, Reflect.get(o, k) === null);'],
	[
		"a prototype held and compared",
		'const k = "__proto__"; const p = o[k]; const q = Reflect.get(o, k); f(p === null, q === null);',
	],
	[
		"a prototype a pattern takes, compared",
		'const k = "__proto__"; const { [k]: p } = o; f(p === null);',
	],
	[
		"the prototype of a class of the file's own",
		'class C {} const k = "prototype"; C[k].x = 1; Reflect.get(C, k).x = 1; const { [k]: p } = C; p.x = 1;',
	],
	[
		"an object literal's keys",
		'const o = { "__proto__": null, ["constructor"]: f, "prototype": 1 };',
	],
]);

// Keys the reader reads as no such name, each with a use that writes and one that runs its value.
const BOUNDED = passed([
	["a string", 'function g(o: any) { o["a"].x = 1; o["a"]("x"); }'],
	["a template", "function g(o: any) { o[`a`].x = 1; o[`a`](1); }"],
	["a const", 'const k = "a"; function g(o: any) { o[k].x = 1; o[k](1); }'],
	["a join", 'const k = "a" + "b"; function g(o: any) { o[k].x = 1; o[k](1); }'],
	["a const before a block", 'const k = "a"\n{ f(); }\nfunction g(o: any) { o[k](1); }'],
	["a number", "function g(o: any) { o[0].x = 1; o[-1](1); }"],
	["a const number", "const n = 3; function g(o: any) { o[n].x = 1; o[n - 1](1); }"],
	["a loop counter", "function g(o: any) { for (let i = 0; i < 2; i++) { o[i].x = 1; o[i](1); } }"],
	["an update on the line before", "function g(o: any, k: any) { let n = 0; n++\n o[k].x; }"],
	[
		"a let a pattern's default reads past a !",
		'const o: any = make(); let k = "a", a; [a = k!] = []; o[k](1);',
	],
	[
		"a counter's sum",
		"function g(o: any) { for (let i = 0; i < 2; i += 1) { o[i].x = 1; o[i + 1](1); } }",
	],
	[
		"arithmetic",
		"function g(o: any) { o[o.length - 1].x = 1; o[+o.n](1); o[o.n * 2](1); o[o.n / 2](1); o[o.n % 2](1); }",
	],
	[
		"arithmetic on bits and by updates",
		"function g(o: any, n: number) { o[n ^ 1](1); o[~n](1); o[n++](1); o[--n](1); }",
	],
	[
		"a string joined with a number",
		'function g(o: any) { for (let i = 2; i > 0; i--) o["x" + i](1); }',
	],
	[
		"a number an operator changes",
		"function g(o: any) { for (let i = 9; i > 0; i -= o.n) o[i](1); }",
	],
	["a regular expression", "function g(o: any) { o[/x/](1); }"],
	["a well-known symbol", "function g(o: any) { o[Symbol.iterator]().next(); }"],
	["a symbol", 'const s = Symbol("x"); function g(o: any) { o[s].x = 1; }'],
	["a registered symbol", 'function g(o: any) { o[Symbol.for("x")].x = 1; }'],
	["a let assigned strings", 'function g(o: any) { let k = "a"; if (o.b) k = "b"; o[k](1); }'],
	["a let compared", 'function g(o: any) { let k = "a"; if (k != o.b) k = "b"; o[k](1); }'],
	[
		"a let given by logical operators",
		'function g(o: any) { let k: any = "a"; k ??= "b"; k ||= "c"; k &&= "d"; o[k](1); }',
	],
	[
		"a let declared alone",
		'function g(o: any) { let k: string; if (o.b) k = "b"; else k = "c"; o[k](1); }',
	],
	[
		"a name another function binds and assigns",
		'function f(k: any) { k = 1; } function g(o: any) { const k = "a"; o[k](1); }',
	],
	[
		"a member of the same name, written through a cast",
		'function g(o: any) { const k = "a"; (o.k as any) = 1; o[k](1); }',
	],
	[
		"two loops' name",
		'function g(o: any) { for (const k of ["a"]) { o[k](1); } for (const k of o.b) { f(k); } }',
	],
	[
		"a const a pattern's key reads",
		'const k = "a"; function g(o: any) { const { [k]: p, ...rest } = o; o[k](1); }',
	],
	["a list looped over", 'function g(o: any) { for (const k of ["a", "b"] as const) o[k](1); }'],
	["a list looped over by let", 'function g(o: any) { for (let k of ["a", "b"]) o[k](1); }'],
	["a const list", 'const ks = ["a", "b"]; function g(o: any) { for (const k of ks) o[k].x = 1; }'],
	[
		"a const list another spreads",
		'const a = ["a"] as const; const b = [...a, "b"] as const; function g(o: any) { for (const k of b) o[k](1); }',
	],
	[
		"a const list a call is given, whose type forbids a change",
		'const ks = ["a"] as const; run(ks, 1); function g(o: any) { for (const k of ks) o[k](1); }',
	],
	[
		"a const list read elsewhere",
		'const ks = ["a"]; f(ks.length, ks[0], ks.includes("a"), Object.keys(ks), { ks: 1 }); expect(ks).toEqual(["a"]); function g(o: any) { for (const k of ks) o[k](1); }',
	],
	[
		"a const list beside another of its name",
		'function f(ks: any) { ks.push(1); } function g(o: any) { const ks = ["a"]; for (const k of ks) o[k](1); }',
	],
	[
		"a list's callback",
		'function g(o: any) { ["a"].map((k) => o[k](1)); ["a"].forEach(async (k) => o[k](1)); }',
	],
	["a list's bare callback", 'function g(o: any) { ["a"].map(k => o[k](1)); }'],
	[
		"a test table",
		'import { it } from "vitest"; it.each(["a", "b"] as const)("x %s", (k) => { o[k](1); });',
	],
	[
		"a const list in a test table",
		'import { it } from "vitest"; const ks = ["a"]; it.each(ks)("%s", (k) => { o[k](1); });',
	],
	[
		"a global test table",
		'describe.each(["a"])("x %s", (k) => { o[k](1); }); test.each(["a"])("%s", (k) => o[k](1));',
	],
	[
		"a literal's keys",
		"const all = { a: 1, b: 2 }; function g(o: any) { for (const k of Object.keys(all)) o[k](1); }",
	],
	[
		"a literal's keys in place",
		"function g(o: any) { for (const k of Object.keys({ a: 1 })) o[k](1); }",
	],
	[
		"a literal's keys by for-in",
		"const all = { a: 1 }; function g(o: any) { for (const k in all) o[k](1); }",
	],
	[
		"a literal's entries",
		"const all = { a: 1 }; function g(o: any) { for (const [k] of Object.entries(all)) o[k](1); }",
	],
	[
		"a literal's entries' callback",
		'const all = { a: "b" }; const o: any = make(); Object.entries(all).map(([k, v]) => [k, () => Reflect.apply(o[k], undefined, [1])]);',
	],
	["the owner's own keys", "function g(o: any) { for (const k of Object.keys(o)) o[k](1); }"],
	[
		"the owner's own keys, beside a delete",
		"function g(o: any, p: any) { delete p.a; for (const k of Object.keys(o)) o[k](1); }",
	],
	[
		"an import's and a function's own keys",
		'import { o } from "./o.ts"; function f() {} for (const k in o) o[k](1); for (const j in f) f[j](1);',
	],
	["the owner's own keys by for-in", "function g(o: any) { for (const k in o) o[k].x = 1; }"],
	[
		"the owner's own entries",
		"function g(o: any) { for (const [k, v] of Object.entries(o)) o[k].x = 1; }",
	],
	[
		"the owner's own keys' callback",
		"function g(o: any) { Object.keys(o).forEach((k) => o[k](1)); }",
	],
	[
		"the owner's own keys in a test table",
		'import { it } from "vitest"; const o: any = (() => ({ a: f }))(); it.each(Object.keys(o))("x %s", (k) => { o[k]?.(1); });',
	],
]);

// Keys taken from a list, a table or an object that may hold any name, each used on another object.
const LISTS = refused([
	[
		"a list that holds one",
		'const o: any = make(); for (const k of ["a", "constructor"]) o[k](1);',
	],
	[
		"a const list that holds one",
		'const ks = ["a", "constructor"] as const; const o: any = make(); for (const k of ks) o[k](1);',
	],
	[
		"a list with an element it can't read",
		'const o: any = make(); for (const k of ["a", input()]) o[k](1);',
	],
	[
		"a list with a spread it can't read",
		'const o: any = make(); for (const k of ["a", ...input()]) o[k](1);',
	],
	[
		"a list joined with another",
		'const o: any = make(); for (const k of ["a"].concat(input())) o[k](1);',
	],
	["a parameter's list", "function g(ks: string[], o: any) { for (const k of ks) o[k](1); }"],
	["a let list", 'let ks = ["a"]; const o: any = make(); for (const k of ks) o[k](1);'],
	[
		"an exported list",
		'export const ks = ["a"]; const o: any = make(); for (const k of ks) o[k](1);',
	],
	[
		"a list an export clause names",
		'const ks = ["a"]; export { ks }; const o: any = make(); for (const k of ks) o[k](1);',
	],
	[
		"a list pushed to",
		'const ks = ["a"]; ks.push(input()); const o: any = make(); for (const k of ks) o[k](1);',
	],
	[
		"a list written by index",
		'const ks = ["a"]; ks[0] = input(); const o: any = make(); for (const k of ks) o[k](1);',
	],
	[
		"a list changed by a method in brackets",
		'const ks = ["a"]; ks["push"](input()); const o: any = make(); for (const k of ks) o[k](1);',
	],
	[
		"a list a callback is handed",
		'const ks = ["a"]; ks.forEach((k, n, all) => fill(all)); const o: any = make(); for (const k of ks) o[k](1);',
	],
	[
		"a list a call is given",
		'const ks = ["a"]; fill(ks); const o: any = make(); for (const k of ks) o[k](1);',
	],
	[
		"a list a method is given",
		'const ks = ["a"]; f.fill(ks); const o: any = make(); for (const k of ks) o[k](1);',
	],
	[
		"a list a call is given through a cast",
		'const ks = ["a"] as const; fill(ks as any); const o: any = make(); for (const k of ks) o[k](1);',
	],
	[
		"a list a conditional hands on",
		'const ks = ["a"]; fill(input() ? ks : []); const o: any = make(); for (const k of ks) o[k](1);',
	],
	[
		"a list with an alias",
		'const ks = ["a"]; const all = ks; all.push(input()); const o: any = make(); for (const k of ks) o[k](1);',
	],
	[
		"a loop's let assigned",
		'const o: any = make(); for (let k of ["a"]) { k = input(); o[k](1); }',
	],
	[
		"a let assigned what it can't read",
		'const o: any = make(); let k = "a"; k = input(); o[k](1);',
	],
	["a let appended to", 'const o: any = make(); let k = "a"; k += "b"; o[k](1);'],
	[
		"a let a loop's head assigns",
		'const o: any = make(); let k = "a"; while ((k = input())) { f(); } o[k](1);',
	],
	[
		"a let a switch's head assigns",
		'const o: any = make(); let k = "a"; switch ((k = input())) { default: f(); } o[k](1);',
	],
	["a let a pattern assigns", 'const o: any = make(); let k = "a"; [k = "b"] = input(); o[k](1);'],
	[
		"a let a call's argument assigns",
		'const o: any = make(); let k = "a"; function g() { f(1, k = input()); } o[k](1);',
	],
	[
		"a let assigned through a cast",
		'const o: any = make(); let k = "a"; (k as any) = input(); o[k](1);',
	],
	["a let assigned past a !", 'const o: any = make(); let k = "a"; k! = input(); o[k](1);'],
	[
		"a let a pattern's default assigns through a cast",
		'const o: any = make(); let k = "a", a; [a = (k as any) = input()] = []; o[k](1);',
	],
	[
		"a later declarator with a type",
		'const k = "a"; function g(o: any) { const a = 1, k: string = input(); o[k](1); }',
	],
	[
		"a later pattern with a type",
		'const k = "a"; function g(o: any) { const a = 1, [k]: string[] = input(); o[k](1); }',
	],
	[
		"a var a block declares",
		'const k = "a"; function g(o: any) { if (o.a) { var k: any = input(); } o[k](1); }',
	],
	[
		"a var a block's pattern declares",
		'const k = "a"; function g(o: any) { if (o.a) { var { k } = input(); } o[k](1); }',
	],
	[
		"a const that goes on with in",
		'const k = "a"\nin input() ? "constructor" : "b"; const o: any = make(); o[k](1);',
	],
	[
		"a const that goes on with instanceof",
		'const k = "a"\ninstanceof input() ? "constructor" : "b"; const o: any = make(); o[k](1);',
	],
	[
		"a const that goes on with a !=",
		'const a = "b"; const k = a\n!= input() ? "constructor" : "b"; const o: any = make(); o[k](1);',
	],
	[
		"an arrow's parameter past a line with instanceof",
		'const k = "a"; const g = (o: any, k: any) => k\ninstanceof String && o[k as any](1);',
	],
	[
		"an arrow's parameter in a template's line",
		'const k = "a"; const g = (o: any, k: any) => f\n`${o[k](1)}`;',
	],
	["a yield with arithmetic", "function* g(o: any): any { o[yield 4 - 1](1); }"],
	["a declared let", "declare let k: string; const o: any = make(); o[k](1);"],
	["a declared const", "declare const k: string; const o: any = make(); o[k](1);"],
	[
		"another object's keys",
		"function g(o: any, p: any) { for (const k of Object.keys(p)) o[k](1); }",
	],
	["another object's keys by for-in", "function g(o: any, p: any) { for (const k in p) o[k](1); }"],
	[
		"the keys of the owner's member",
		"function g(o: any) { for (const k of Object.keys(o.p)) o[k](1); }",
	],
	[
		"a shadowed owner's keys",
		"const o: any = make(); for (const k of Object.keys(o)) { const o: any = make(); o[k](1); }",
	],
	[
		"another object's member named as the owner",
		"function g(o: any, p: any) { for (const k of Object.keys(o)) p.o[k](1); }",
	],
	[
		"an unbound owner's keys, shadowed",
		"for (const k of Object.keys(all)) { const all: any = make(); all[k](1); }",
	],
	[
		"the owner's keys after a delete",
		"const o: any = make(); for (const k of Object.keys(o)) { delete o[k]; o[k](1); }",
	],
	[
		"the keys of a literal that holds one",
		'const all = { a: 1, "constructor": 2 }; const o: any = make(); for (const k of Object.keys(all)) o[k](1);',
	],
	[
		"the keys of a literal joined with others",
		"const all = { a: 1 }; const o: any = make(); for (const k of Object.keys(all).concat(input())) o[k](1);",
	],
	[
		"the keys of a literal with a spread",
		"const all = { a: 1, ...input() }; const o: any = make(); for (const k of Object.keys(all)) o[k](1);",
	],
	[
		"the keys of a literal written to",
		"const all: any = { a: 1 }; all[input()] = 1; const o: any = make(); for (const k of Object.keys(all)) o[k](1);",
	],
	[
		"the values of a literal's entries",
		'const all = { a: "constructor" }; const o: any = make(); Object.entries(all).map(([k, v]) => o[v](1));',
	],
	[
		"the keys an Object of the file's own gives",
		'import { Object } from "./o.ts"; const all = { a: 1 }; const o: any = make(); for (const k of Object.keys(all)) o[k](1);',
	],
	["a callback's second parameter", 'const o: any = make(); ["a"].map((v, i, all) => o[all](1));'],
	["a list with a hole", 'const o: any = make(); [, "a"].find((k = "constructor") => o[k](1));'],
	[
		"a function's own parameter",
		'const o: any = make(); ["a"].map(function (this: any, k = input()) { o[k](1); });',
	],
	[
		"a later argument's parameter",
		'const o: any = make(); ["a"].map((v) => v, (k: any) => o[k](1));',
	],
	["reduce's callback", 'const o: any = make(); ["a"].reduce((k) => o[k](1), "constructor");'],
	["another object's method's callback", "const o: any = make(); input().map((k) => o[k](1));"],
	[
		"a test table that holds one",
		'import { it } from "vitest"; const o: any = make(); it.each(["constructor"])("%s", (k) => { o[k](1); });',
	],
	[
		"a table of another name's",
		'const o: any = make(); missing.each(["a"])("%s", (k: any) => { o[k](1); });',
	],
	[
		"a test's context",
		'import { it } from "vitest"; const o: any = make(); it.skipIf(["a"])("x", (k: any) => { o[k](1); });',
	],
	[
		"a table of another module's",
		'import { it } from "./it.ts"; const o: any = make(); it.each(["a"])("%s", (k) => { o[k](1); });',
	],
	[
		"a table's second parameter",
		'import { it } from "vitest"; const o: any = make(); it.each([["a", "constructor"]])("%s", (a, k) => { o[k](1); });',
	],
	[
		"a list that spreads itself",
		'const ks = [...ks, "a"]; const o: any = make(); for (const k of ks) o[k](1);',
	],
]);

// An object literal a const alone holds, whose member a call by any key runs: a function it holds,
// or one of Object's own.
const HELD = passed([
	["a call", "const all = { a: f, b() {} }; function g(k: string) { all[k](1); new all[k](1); }"],
	[
		"an annotated literal",
		'const all: Readonly<Record<string, (n: any) => number>> = { a: (n) => 1, "b-c": () => 2 }; function g(k: string) { return all[k]?.(1) ?? 1; }',
	],
	[
		"a literal as const",
		"const all = { a: (x: any) => x } as const; function g(n: any) { return all[n.kind](1); }",
	],
	[
		"its accessors and async methods",
		"const all: any = { async a() {}, get b() { return f; }, *c() {} }; function g(k: string) { all[k](1); }",
	],
	[
		"a const in a function",
		"function g(n: any) { const all: any = { a: () => 1 }; return all[n.name]?.() ?? 2; }",
	],
	[
		"a literal whose method has a line with ++",
		"const all = { a() {\n++n;\n} }; function g(k: string) { all[k](1); }",
	],
	[
		"a literal read elsewhere",
		'const all: any = { a: f }; f(all.a, typeof all, all === f, Object.keys(all), Object.hasOwn(all, "a")); expect(all).toEqual({}); function g(k: string) { all[k](1); }',
	],
	[
		"a key its owner is shown to hold",
		"function g(o: any, k: string) { if (Object.hasOwn(o, k) && o[k](1)) return 1; }",
	],
	[
		"a key shown to be held, in parentheses",
		"function g(o: any, k: string) { return Object.hasOwn(o, k) && !(o[k]?.(1)); }",
	],
	[
		"a key shown to be held, in a statement",
		"function g(o: any, k: string) { Object.hasOwn(o, k) && o[k](1); }",
	],
	[
		"a key shown to be held, after another",
		"function g(o: any, k: string) { f(); Object.hasOwn(o, k) && o[k](1); if (f()) {} f() && Object.hasOwn(o, k) && o[k](1); }",
	],
	[
		"a key shown to be held, after a block",
		"function g(o: any, k: string) { if (f()) { f(); } Object.hasOwn(o, k) && o[k](1); }",
	],
]);
const UNHELD = refused([
	["a member written", "const all: any = { a: {} }; function g(k: string) { all[k].x = 1; }"],
	[
		"a member's call",
		'const all: any = { a() {} }; function g(k: string) { all[k].call(null, "x"); }',
	],
	["a tag", "const all: any = { a() {} }; function g(k: string) { all[k]`x`; }"],
	[
		"an exported literal",
		"export const all: any = { a() {} }; function g(k: string) { all[k](1); }",
	],
	[
		"a literal an export clause names",
		"const all: any = { a() {} }; export { all }; function g(k: string) { all[k](1); }",
	],
	[
		"a literal exported as default",
		"const all: any = { a() {} }; export default all; function g(k: string) { all[k](1); }",
	],
	["a let literal", "let all: any = { a() {} }; function g(k: string) { all[k](1); }"],
	[
		"a literal with a spread",
		"const all: any = { a() {}, ...input() }; function g(k: string) { all[k](1); }",
	],
	[
		"a literal with a computed key",
		"const all: any = { [n]: 1 }; function g(k: string) { all[k](1); }",
	],
	["a new object", "const all: any = new F(); function g(k: string) { all[k](1); }"],
	[
		"a member of a literal",
		"const all: any = { a: make() }.a; function g(k: string) { all[k](1); }",
	],
	[
		"a literal with a constructor",
		"const all: any = { a() {}, constructor: f }; function g(k: string) { all[k](1); }",
	],
	[
		"a literal with a constructor's getter",
		"const all: any = { get constructor() { return f; } }; function g(k: string) { all[k](1); }",
	],
	[
		"a literal with a constructor's async method",
		"const all: any = { async constructor() {} }; function g(k: string) { all[k](1); }",
	],
	[
		"a literal with a prototype",
		"const all: any = { __proto__: f }; function g(k: string) { all[k](1); }",
	],
	[
		"a literal with a member written",
		"const all: any = { a() {} }; all.b = f; function g(k: string) { all[k](1); }",
	],
	[
		"a literal with a member deleted",
		"const all: any = { a() {} }; delete all.a; function g(k: string) { all[k](1); }",
	],
	[
		"a literal given to a call",
		"const all: any = { a() {} }; fill(all); function g(k: string) { all[k](1); }",
	],
	[
		"a literal given to a call as const",
		"const all = { a() {} } as const; fill(all); function g(k: string) { all[k](1); }",
	],
	[
		"a literal with a getter defined",
		'const all: any = { a() {} }; all.__defineGetter__("constructor", f); function g(k: string) { all[k](1); }',
	],
	[
		"a literal with an alias",
		"const all: any = { a() {} }; const p = all; p.b = f; function g(k: string) { all[k](1); }",
	],
	[
		"a shadowed literal",
		"const all: any = { a() {} }; function g(all: any, k: string) { all[k](1); }",
	],
	["a list", "const all: any = [f]; function g(k: string) { all[k](1); }"],
	[
		"a held key's member written",
		"function g(o: any, k: string) { Object.hasOwn(o, k) && (o[k].x = 1); }",
	],
	["a key not held", "function g(o: any, k: string) { !Object.hasOwn(o, k) && o[k](1); }"],
	["a key held or not", "function g(o: any, k: string) { Object.hasOwn(o, k) || o[k](1); }"],
	[
		"a held key's answer compared",
		"function g(o: any, k: string) { return false === Object.hasOwn(o, k) && o[k](1); }",
	],
	["a held key joined", "function g(o: any, k: string) { Object.hasOwn(o, k) && o[k + f()](1); }"],
	["a key another call checks", "function g(o: any, k: string) { o.has(o, k) && o[k](1); }"],
	[
		"another key held",
		"function g(o: any, k: string, j: string) { Object.hasOwn(o, j) && o[k](1); }",
	],
	[
		"another object's key held",
		"function g(o: any, p: any, k: string) { Object.hasOwn(p, k) && o[k](1); }",
	],
	[
		"another object's member held",
		"function g(o: any, k: string) { Object.hasOwn(o, k) && o.p[k](1); }",
	],
	[
		"a key an Object of the file's own holds",
		'import { Object } from "./o.ts"; function g(o: any, k: string) { Object.hasOwn(o, k) && o[k](1); }',
	],
]);

// Keyed calls whose key the reader can't read, with the call each is refused for.
const CALLED: Samples = [
	["Reflect.get's value called", inside('Reflect.get(o, k)("x");'), "Reflect.get"],
	["Reflect.get's value written", inside("Reflect.get(o, k).x = 1;"), "Reflect.get"],
	[
		"Reflect.get by a list that holds one",
		'const o: any = make(); for (const k of ["a", "constructor"]) Reflect.get(o, k)(1);',
		"Reflect.get",
	],
	[
		"a descriptor's value called",
		inside('Object.getOwnPropertyDescriptor(o, k)!.value("x");'),
		"Object.getOwnPropertyDescriptor",
	],
	[
		"a descriptor's value written",
		inside("Object.getOwnPropertyDescriptor(o, k)?.value.x = 1;"),
		"Object.getOwnPropertyDescriptor",
	],
	[
		"a descriptor's value called through a cast",
		inside('(Object.getOwnPropertyDescriptor(o, k) as any).value("x");'),
		"Object.getOwnPropertyDescriptor",
	],
	[
		"a descriptor's value written through parentheses",
		inside("(Reflect.getOwnPropertyDescriptor(o, k)!).value.x = 1;"),
		"Reflect.getOwnPropertyDescriptor",
	],
	[
		"a descriptor's getter called",
		inside("Reflect.getOwnPropertyDescriptor(o, k)!.get!.call(o).x = 1;"),
		"Reflect.getOwnPropertyDescriptor",
	],
];
const CALLED_READS = passed([
	[
		"Reflect.get's value held",
		inside('const v = Reflect.get(o, k, n); return typeof v === "function" ? v.bind(o) : v;'),
	],
	[
		"Reflect.get by a key it reads",
		'function g(o: any) { for (const k of ["a", "b"]) Reflect.get(o, k)(1); }',
	],
	[
		"a descriptor read",
		inside(
			"return [Object.getOwnPropertyDescriptor(o, k), Object.getOwnPropertyDescriptor(o, n)?.value];",
		),
	],
	[
		"a descriptor read through a cast",
		inside("return (Object.getOwnPropertyDescriptor(o, k) as any).value === 1;"),
	],
]);

describe("a member by a computed key", () => {
	it.each(KEYS)("refuses %s in each place that writes or runs the member's value", (_, key) => {
		const samples = PLACES.map(([label, text, calls]): Samples[number] => [
			label,
			text.replaceAll("o[k]", () => `o[${key}]`),
			calls,
		]);
		expect(wrong(imports, samples)).toEqual([]);
	});

	it.each<[string, Samples]>([
		["refuses such a key of any other value", OWNERS],
		["passes such a key where the member's value is neither written nor run", OTHERS],
		["reads a key that spells one of the names as that member", NAMED],
		["passes a member of those names that is only read", NAMED_READS],
		["passes a key that spells none of them", BOUNDED],
		["refuses a key from a list, a table or an object that may hold any name", LISTS],
		["passes a call of a member its owner holds", HELD],
		["refuses a member its owner may not hold, and any other use of one it holds", UNHELD],
		["refuses what a keyed call gives by such a key, written or run in place", CALLED],
		["passes a keyed call whose value is only read", CALLED_READS],
	])("%s", (_, samples) => {
		expect(wrong(imports, samples)).toEqual([]);
	});

	it("is refused by the module check, by each key that spells a name and one that can't be read", async () => {
		const files = {
			"p/test/joined.test.ts":
				'const k = "__pro" + "to__";\n({} as any)[k].execArgv = ["--import=./gen/x.mjs"];\n',
			"p/test/consts.test.ts":
				'const a = "constructor", b = "prototype";\nconst o: any = {};\no[a][b].execArgv = ["--import=./gen/x.mjs"];\n',
			"p/test/called.test.ts":
				'const c = "constructor";\nconst f: any = () => 1;\nf[c]("return process")();\n',
			"p/test/unread.test.ts":
				"const o: any = {};\nfor (const [k, v] of Object.entries(JSON.parse(text))) Object.assign(o[k], v);\n",
		};
		expect(await moduleRefusals(repos, files)).toEqual(allRefused(files));
	});

	it("reads the prototype of a class another file exports as that file makes it", async () => {
		const files = {
			"p/test/write.test.ts":
				'import { A } from "../lib/a.ts";\nconst k = "prototype";\nA[k].x = 1;\n',
			"p/test/get.test.ts":
				'import { A } from "../lib/a.ts";\nconst k = "prototype";\nReflect.get(A, k).x = 1;\n',
			"p/test/pattern.test.ts":
				'import { A } from "../lib/a.ts";\nconst k = "prototype";\nconst { [k]: p } = A;\np.x = 1;\n',
		};
		const own = await moduleRefusals(repos, { ...files, "p/lib/a.ts": "export class A {}\n" });
		expect(own).toEqual([]);
		const made = { ...files, "p/lib/a.ts": "export const A = Object;\n" };
		expect(await moduleRefusals(repos, made)).toEqual(allRefused(made));
	});
});

// Each rule: its text in lib/imports.ts, what replaces it in a copy, and samples the copy reads
// otherwise, by their table and labels.
const RULES: readonly (readonly [string, string, string, Samples, readonly string[]])[] = [
	[
		"a member used in place",
		'if (use !== "called" || !held) report("[computed]", open);',
		"",
		PLACES,
		["a member written", "a call"],
	],
	[
		"a write of a member of the value",
		"const written = !inType(start) && memberWritten(tokens, e);",
		"const written = false;",
		PLACES,
		["a member written"],
	],
	[
		"an asserted target",
		'return isPunct(tokens[at], "!") && isPunct(next, "=") && tokens[at]?.end === next?.start;',
		'return isPunct(tokens[at], "!");',
		PLACES,
		["an asserted target"],
	],
	[
		"an update before the member",
		"const updated = updates(tokens, start - 1);",
		"const updated = false;",
		PLACES,
		["an update before it"],
	],
	["a delete", "return written || deleted(tokens, member)", "return written", PLACES, ["a delete"]],
	[
		"a for-in head's target",
		'if ((isName(next, "of") || isName(next, "in")) && next?.head === true) return "looped";',
		'if (isName(next, "of") && next?.head === true) return "looped";',
		PLACES,
		["a for-in head's target"],
	],
	[
		"a call",
		'if (call >= 0) return isPunct(tokens[call], "(") ? "called" : "written";',
		'if (call >= 0) return isPunct(tokens[call], "(") ? null : "written";',
		PLACES,
		["a call"],
	],
	[
		"a template's tag",
		'if (call >= 0) return isPunct(tokens[call], "(") ? "called" : "written";',
		'if (call >= 0) return isPunct(tokens[call], "(") ? "called" : null;',
		PLACES,
		["a template's tag"],
	],
	[
		"new",
		'if (isName(tokens[start - 1], "new") && (start !== first || fresh)) return "called";',
		"",
		PLACES,
		["new without arguments", "new of a group"],
	],
	[
		".call",
		'["call", "apply", "bind"].includes(name ?? "")',
		'["apply", "bind"].includes(name ?? "")',
		PLACES,
		["call", "call by a string key"],
	],
	[
		".apply",
		'["call", "apply", "bind"].includes(name ?? "")',
		'["call", "bind"].includes(name ?? "")',
		PLACES,
		["apply"],
	],
	[
		".bind",
		'["call", "apply", "bind"].includes(name ?? "")',
		'["call", "apply"].includes(name ?? "")',
		PLACES,
		["bind"],
	],
	[
		"a method of .call",
		"(again || taken(member + 1) >= 0)",
		"taken(member + 1) >= 0",
		PLACES,
		["call's own call"],
	],
	[
		"the keyed setters",
		"...[...KEYED_SETTERS, ...ENVIRONMENT_SETTERS],",
		"...ENVIRONMENT_SETTERS,",
		PLACES,
		["Reflect.deleteProperty", "vi.spyOn"],
	],
	[
		"the setters of an object's members",
		"...[...KEYED_SETTERS, ...ENVIRONMENT_SETTERS],",
		"...KEYED_SETTERS,",
		PLACES,
		["Object.assign", "Object.defineProperties"],
	],
	[
		"Object.setPrototypeOf",
		'...["Object.setPrototypeOf", "Reflect.setPrototypeOf", "Reflect.apply", "Reflect.construct"],',
		'...["Reflect.setPrototypeOf", "Reflect.apply", "Reflect.construct"],',
		PLACES,
		["Object.setPrototypeOf"],
	],
	[
		"Reflect.setPrototypeOf",
		'...["Object.setPrototypeOf", "Reflect.setPrototypeOf", "Reflect.apply", "Reflect.construct"],',
		'...["Object.setPrototypeOf", "Reflect.apply", "Reflect.construct"],',
		PLACES,
		["Reflect.setPrototypeOf"],
	],
	[
		"Reflect.apply",
		'...["Object.setPrototypeOf", "Reflect.setPrototypeOf", "Reflect.apply", "Reflect.construct"],',
		'...["Object.setPrototypeOf", "Reflect.setPrototypeOf", "Reflect.construct"],',
		PLACES,
		["Reflect.apply"],
	],
	[
		"Reflect.construct",
		'...["Object.setPrototypeOf", "Reflect.setPrototypeOf", "Reflect.apply", "Reflect.construct"],',
		'...["Object.setPrototypeOf", "Reflect.setPrototypeOf", "Reflect.apply"],',
		PLACES,
		["Reflect.construct"],
	],
	[
		"a setter by a string key",
		'const key = isPunct(tokens[callee], "]") ? callee - 1 : callee;\n\t\t\t\tconst setter',
		"const key = callee;\n\t\t\t\tconst setter",
		PLACES,
		["Object.assign by a string key"],
	],
	[
		"a group that gives the value",
		"[start, end] = [open, close];",
		"return null;",
		PLACES,
		["a group", "a fallback", "a conditional"],
	],
	[
		"a logical assignment that gives it",
		"return logical && within(from, equals - 3)[1] === last;",
		"return false;",
		PLACES,
		["a logical assignment's value"],
	],
	[
		"a blank after ?. and before a call",
		'dotAt(at) && tokens[at + 1]?.type !== "name" ? at + 1 : at;',
		"at;",
		PLACES,
		["an optional call past a blank"],
	],
	[
		"a blank after ?. and before a bracket",
		"} else if (dotAt(k - 1)) computedMember(k, end, k - 2);\n\t\t\telse if (!plainKey",
		"} else if (!plainKey",
		OWNERS,
		["a member past ?. and a blank"],
	],
	[
		"type arguments before a call",
		"const next = types < 0 ? after : types + 1;",
		"const next = after;",
		PLACES,
		["a call with type arguments", "a tag with type arguments"],
	],
	[
		"a ! after the value",
		'while (isPunct(tokens[end + 1], "!") && !isPunct(tokens[end + 2], "=")) end++;\n\t\t\tconst call',
		"const call",
		PLACES,
		["a member of an asserted value", "an asserted value's call"],
	],
	[
		"a statement's head is no parameter list",
		"if (statementHead(tokens, open)) return -1;",
		"",
		BOUNDED,
		["a loop counter"],
	],
	[
		"a member of a new object isn't constructed",
		'&& (start !== first || fresh)) return "called";',
		') return "called";',
		OTHERS,
		["an instance's member"],
	],
	[
		"a member of a type isn't written",
		"const written = !inType(start) && memberWritten(tokens, e);",
		"const written = memberWritten(tokens, e);",
		OTHERS,
		["a member of a type", "a type parameter's constraint"],
	],
	[
		"an in that is no for head's",
		'if ((isName(next, "of") || isName(next, "in")) && next?.head === true) return "looped";',
		'if (isName(next, "of") || isName(next, "in")) return "looped";',
		OTHERS,
		["in"],
	],
	[
		"a method's computed name",
		"if (use === null || methodName(open, close)) return;",
		"if (use === null) return;",
		OTHERS,
		["a method's computed name"],
	],
	[
		"an abstract method's computed name",
		'return params >= 0 && (body || lead === "abstract");',
		"return params >= 0 && body;",
		OTHERS,
		["an abstract method's computed name"],
	],
	[
		"a < whose > stands in other brackets compares",
		"if (close < 0 || openerBefore(tokens, close) !== outer) return -1;",
		"if (close < 0) return -1;",
		OTHERS,
		["a comparison in other brackets"],
	],
	[
		"a < before arithmetic compares",
		'if (["+", "*", "/", "%", "^", "~", "!", "++", "--"].includes(token.value)) return -1;',
		"",
		OTHERS,
		["arithmetic compared"],
	],
	[
		"a < before && or || compares",
		'if (["&", "|"].some((mark) => isPunct(token, mark) && isPunct(next, mark))) return -1;',
		"",
		OTHERS,
		["comparisons by < and >"],
	],
	[
		"a < before an assignment compares",
		'if (token.value === "=" && !isPunct(next, ">")) return -1;',
		"",
		OTHERS,
		["a comparison before another declarator"],
	],
	[
		"a < before a difference compares",
		'if (token.value === "-" && endsValue(tokens, k - 1)) return -1;',
		"",
		OTHERS,
		["arithmetic compared"],
	],
	[
		"a < before a statement's end compares",
		'if (token.value === ";" && openerBefore(tokens, k) === outer) return -1;',
		"",
		OTHERS,
		["a comparison before another statement"],
	],
	[
		"a key that spells a name, read as that member",
		'for (const name of new Set(named)) {\n\t\t\tif (name === "constructor") {\n\t\t\t\tif (!constructorRead(tokens, close, start)) report(name, open);',
		'for (const name of new Set<string>()) {\n\t\t\tif (name === "constructor") {\n\t\t\t\tif (!constructorRead(tokens, close, start)) report(name, open);',
		NAMED,
		["a joined const", "a const called"],
	],
	[
		"__proto__ and prototype by such a key",
		"origin = foreign ? originOf(last) : null;\n\t\t\tcheck(name, open, start, close);",
		"origin = foreign ? originOf(last) : null;",
		NAMED,
		["a joined const"],
	],
	[
		"constructor by such a key",
		"if (!constructorRead(tokens, close, start)) report(name, open);",
		"",
		NAMED,
		["a const called"],
	],
	[
		"the names a join spells",
		"return { words, named: words.filter((word) => INHERITED.has(word)), number: false };",
		"return { words, named: [], number: false };",
		NAMED,
		["a joined const's value held"],
	],
	["a join", "if (start === s && plus < 0) return UNREAD;", "return UNREAD;", BOUNDED, ["a join"]],
	[
		"the names a string spells",
		"return { words: [word], named: INHERITED.has(word) ? [word] : [], number: false };",
		"return { words: [word], named: [], number: false };",
		NAMED,
		["a const's value held"],
	],
	[
		"the prototype of a class of the file's own",
		"if (foreign && ownClass(last)) continue;",
		"",
		NAMED_READS,
		["the prototype of a class of the file's own"],
	],
	[
		"a constructor only compared or named",
		"if (!constructorRead(tokens, close, start)) report(name, open);",
		"report(name, open);",
		NAMED_READS,
		["a constructor compared, its type and its name"],
	],
	[
		"a pattern's key",
		'if (named.length === 0 || !isPunct(tokens[open], "{")) return;',
		"return;",
		NAMED,
		["a pattern's string", "a pattern's const"],
	],
	[
		"a pattern's computed key",
		"if (pattern) patternRead(k, end + 2, keys.spelling(k + 1, end - 1, -1).named);",
		"",
		NAMED,
		["a pattern's const"],
	],
	[
		"a pattern's string key",
		"patternRead(k, close + 1, keys.spelling(k, k, -1).named);",
		"",
		NAMED,
		["a pattern's string"],
	],
	[
		"a pattern's constructor",
		'if (name === "constructor") {\n\t\t\t\treport(name, at);\n\t\t\t\tcontinue;\n\t\t\t}\n\t\t\tconst taken',
		"const taken",
		NAMED,
		["a pattern's constructor, compared"],
	],
	[
		"a pattern's prototype of a class of the file's own",
		"if (foreign && ownClass(taken)) continue;",
		"",
		NAMED_READS,
		["the prototype of a class of the file's own"],
	],
	[
		"a key of an object literal is no pattern's",
		"if (pattern < 0) return;",
		"",
		NAMED_READS,
		["an object literal's keys"],
	],
	[
		"the names a keyed call's key spells",
		"for (const key of new Set(named)) {",
		"for (const key of new Set<string>()) {",
		NAMED,
		["Reflect.get's const", "a descriptor's const"],
	],
	[
		"a keyed call's constructor",
		"else if (!constructorRead(tokens, close, start)) report(key, at);",
		"",
		NAMED,
		["Reflect.get's constructor"],
	],
	[
		"a keyed call's prototype of a class of the file's own",
		'if (key === "prototype" && ownClass(owner) && !builtin(owner)) continue;',
		"",
		NAMED_READS,
		["the prototype of a class of the file's own"],
	],
	[
		"a keyed call's key the reader can't read",
		"if (usedInPlace(start, value, false) !== null) report(callee, at);",
		"",
		CALLED,
		["Reflect.get's value called", "a descriptor's value called"],
	],
	[
		"what a descriptor holds",
		'const held = ["value", "get"].includes(tokens[value + 2]?.value ?? "");',
		"const held = false;",
		CALLED,
		["a descriptor's value called", "a descriptor's getter called"],
	],
	[
		"a descriptor past parentheses and casts",
		"({ start, end: value } = unwrapped(tokens, start, close, names));",
		'while (isPunct(tokens[value + 1], "!")) value++;',
		CALLED,
		[
			"a descriptor's value called through a cast",
			"a descriptor's value written through parentheses",
		],
	],
	[
		"a descriptor's getter",
		'const held = ["value", "get"].includes(tokens[value + 2]?.value ?? "");',
		'const held = ["value"].includes(tokens[value + 2]?.value ?? "");',
		CALLED,
		["a descriptor's getter called"],
	],
	[
		"the names a list holds",
		"if (words?.every((word) => !INHERITED.has(word) || named.includes(word)) === true) return;\n\t\tconst use",
		"if (words !== null) return;\n\t\tconst use",
		LISTS,
		["a list that holds one"],
	],
	[
		"each binding of a name",
		"words: read.every(({ words }) => words !== null)",
		"words: read.some(({ words }) => words !== null)",
		LISTS,
		["a let assigned what it can't read"],
	],
	[
		"a name's assignments",
		"return [...declared, ...assigned];",
		"return declared;",
		LISTS,
		["a let assigned what it can't read"],
	],
	[
		"only the bindings that hold there",
		"const declared = all.filter(({ block }) => holds(block, at));",
		"const declared = all.filter(({ block }) => block !== null);",
		BOUNDED,
		["a name another function binds and assigns"],
	],
	[
		"a pattern's assignment",
		'if (open >= 0 && !isPunct(tokens[open], "(") && !blockAt(tokens, open)) return UNREAD;',
		"",
		LISTS,
		["a let a pattern assigns"],
	],
	[
		"an operator's assignment",
		'return operator !== "+" || value.number ? NUMBER : UNREAD;',
		"return NUMBER;",
		LISTS,
		["a let appended to"],
	],
	[
		"an assignment past a cast or a !",
		"writtenPast(tokens, k) ||\n\t\t\timported(tokens, k) ||\n\t\t\townDeclaration(tokens, k) ||",
		"imported(tokens, k) ||\n\t\t\townDeclaration(tokens, k) ||",
		LISTS,
		["a let assigned through a cast", "a let assigned past a !"],
	],
	[
		"an assignment past a !",
		'return isPunct(tokens[at], "!") && isPunct(next, "=") && tokens[at]?.end === next?.start;',
		'return isPunct(tokens[at], "!");',
		LISTS,
		["a let assigned past a !"],
	],
	[
		"a value that goes on with a template on the next line",
		'isName(tokens[end], "instanceof") ||\n\t\t\ttext[tokens[end]?.start ?? -1] === "`"',
		'isName(tokens[end], "instanceof")',
		LISTS,
		["an arrow's parameter in a template's line"],
	],
	[
		"a line that no value goes on with",
		"if (level && breaksLine(tokens, k)) return [from, k - 1];",
		"",
		NAMED,
		["a const before a line with ++", "a const before a line with a block"],
	],
	[
		"a != that goes on with a value",
		'if (isPunct(token, "!") && isPunct(tokens[at + 1], "=")) return false;',
		"",
		LISTS,
		["a const that goes on with a !="],
	],
	[
		"a line in brackets of the value's own",
		"if (level && breaksLine(tokens, k)) return [from, k - 1];",
		"if (breaksLine(tokens, k)) return [from, k - 1];",
		HELD,
		["a literal whose method has a line with ++"],
	],
	[
		"a pattern's key binds nothing",
		'const key = lead && isPunct(tokens[end + 1], ":");',
		"const key = false;",
		BOUNDED,
		["a const a pattern's key reads"],
	],
	[
		"a declarator with a type is no pattern's key",
		'return !key || !isPunct(tokens[openerBefore(tokens, start)], "{") || declaredAt(end);',
		'return !key || !isPunct(tokens[openerBefore(tokens, start)], "{");',
		LISTS,
		["a later declarator with a type"],
	],
	[
		"a declared name",
		'const bare = isName(lead, "let") && !isName(tokens[at - 2], "declare");',
		'const bare = isName(lead, "let") || isName(lead, "const");',
		LISTS,
		["a declared let", "a declared const"],
	],
	[
		"a list no const holds",
		"if (only === undefined || declared?.fixed !== true) return null;",
		"if (only === undefined || declared === null) return null;",
		LISTS,
		["a let list"],
	],
	[
		"an exported list",
		'const fixed = target.keyword === "const" && !target.exported;',
		'const fixed = target.keyword === "const";',
		LISTS,
		["an exported list"],
	],
	[
		"a list the file doesn't only read",
		"return kept(only.at, list, readonly) ? declared.value : null;",
		"return declared.value;",
		LISTS,
		["a list pushed to", "a list with an alias"],
	],
	[
		"a list written by index",
		"if (memberWritten(tokens, last) || deleted(tokens, last)) return false;",
		"",
		LISTS,
		["a list written by index"],
	],
	[
		"a list's method in brackets",
		"if (bracket) return !keyedChange(tokens, name === null ? null : [name], last);",
		"if (bracket) return true;",
		LISTS,
		["a list changed by a method in brackets"],
	],
	[
		"a list's method that isn't a read",
		'return ARRAY_READS.has(name ?? "") && !handsArray(tokens, at);',
		"return true;",
		LISTS,
		["a list pushed to"],
	],
	[
		"a list its own callback is handed",
		'return ARRAY_READS.has(name ?? "") && !handsArray(tokens, at);',
		'return ARRAY_READS.has(name ?? "");',
		LISTS,
		["a list a callback is handed"],
	],
	[
		"a literal's __defineGetter__",
		'if (!list) return name?.startsWith("__") !== true;',
		"if (!list) return true;",
		UNHELD,
		["a literal with a getter defined"],
	],
	[
		"a list a call is given",
		'if (index > 0 || !member) return index === 0 && isName(tokens[open - 1], "expect");',
		"if (index > 0 || !member) return true;",
		LISTS,
		["a list a call is given"],
	],
	[
		"a list a method is given",
		'return isName(tokens[open - 1], "each") || PROTOTYPE_READS.has(callee);',
		"return true;",
		LISTS,
		["a list a method is given"],
	],
	[
		"a list with an alias",
		"if (index < 0) return false;",
		"if (index < 0) return true;",
		LISTS,
		["a list with an alias"],
	],
	[
		"a list a call is given through a cast",
		"if (readonly && !ref.wrapped) return true;",
		"if (readonly) return true;",
		LISTS,
		["a list a call is given through a cast"],
	],
	[
		"a literal as const that a call is given",
		'const readonly = list && isName(tokens[last], "const") && isName(tokens[last - 1], "as");',
		'const readonly = isName(tokens[last], "const") && isName(tokens[last - 1], "as");',
		UNHELD,
		["a literal given to a call as const"],
	],
	[
		"another object's keys",
		"if (one === undefined || one.at !== there?.at || others.length + more.length > 0) return UNREAD;",
		"if (one === undefined || others.length + more.length > 0) return UNREAD;",
		LISTS,
		["another object's keys"],
	],
	[
		"another object's member named as the owner",
		"const same = s === e && lone(s) && lone(owner);",
		"const same = s === e;",
		LISTS,
		["another object's member named as the owner"],
	],
	[
		"the owner's keys after a delete",
		"return taken ? UNREAD : NAMELESS;",
		"return NAMELESS;",
		LISTS,
		["the owner's keys after a delete"],
	],
	[
		"an Object of the file's own",
		'const lists = isName(tokens[s], "Object") && !own.has("Object") && isPunct(tokens[s + 3], "(");',
		'const lists = isName(tokens[s], "Object") && isPunct(tokens[s + 3], "(");',
		LISTS,
		["the keys an Object of the file's own gives"],
	],
	[
		"a parameter of a later argument",
		"from === start && functionAt(tokens, from, to)",
		"functionAt(tokens, from, to)",
		LISTS,
		["a later argument's parameter"],
	],
	[
		"reduce's callback",
		"if (index === 0 && ARRAY_CALLBACKS.get(member) === 2) {",
		"if (index === 0 && ARRAY_CALLBACKS.has(member)) {",
		LISTS,
		["reduce's callback"],
	],
	[
		"a test table of another module's",
		'const test = ["it", "test", "describe"].includes(runner) && vitest;',
		'const test = ["it", "test", "describe"].includes(runner);',
		LISTS,
		["a table of another module's"],
	],
	[
		"a literal that holds one of the names",
		"return keys?.every((key) => !INHERITED.has(key)) === true;",
		"return keys !== null;",
		UNHELD,
		["a literal with a constructor"],
	],
	[
		"a held member that isn't only called",
		'if (use !== "called" || !held) report("[computed]", open);',
		'if (!held) report("[computed]", open);',
		UNHELD,
		["a member written", "a tag"],
	],
	[
		"hasOwn's answer, taken as it is",
		'callee === "Object.hasOwn" &&\n\t\t\talone &&',
		'callee === "Object.hasOwn" &&',
		UNHELD,
		["a key not held"],
	],
	[
		"hasOwn of an Object of the file's own",
		'alone &&\n\t\t\t!own.has("Object") &&',
		"alone &&",
		UNHELD,
		["a key an Object of the file's own holds"],
	],
	[
		"hasOwn of the owner",
		"same(owner, value) &&\n\t\t\tsame(key, name)",
		"same(key, name)",
		UNHELD,
		["another object's key held"],
	],
	[
		"hasOwn of the key",
		"same(owner, value) &&\n\t\t\tsame(key, name)",
		"same(owner, value)",
		UNHELD,
		["another key held"],
	],
	[
		"hasOwn before &&",
		'const both = isPunct(tokens[k], "&") && isPunct(tokens[k - 1], "&") && close === key + 1;',
		"const both = close === key + 1;",
		UNHELD,
		["a key held or not"],
	],
	[
		"a number",
		'if (token.type === "value") return NUMBER;',
		'if (token.type === "value") return UNREAD;',
		BOUNDED,
		["a number"],
	],
	[
		"arithmetic",
		'if (level(["-", "*", "/", "%", "^", "~", "++", "--"]) >= 0 || isPunct(token, "+"))\n\t\t\treturn NUMBER;',
		"",
		BOUNDED,
		["arithmetic"],
	],
	[
		"a join with a number",
		"if (parts.some(({ number }) => number)) return NUMBER;",
		"",
		BOUNDED,
		["a string joined with a number"],
	],
	[
		"an update",
		"? NUMBER\n\t\t\t\t\t: UNREAD;",
		"? UNREAD\n\t\t\t\t\t: UNREAD;",
		BOUNDED,
		["a loop counter"],
	],
	[
		"a number an operator changes",
		'return operator !== "+" || value.number ? NUMBER : UNREAD;',
		"return UNREAD;",
		BOUNDED,
		["a number an operator changes"],
	],
	[
		"a well-known symbol",
		'if (dot && e === s + 2 && SYMBOLS.has(tokens[e]?.value ?? "")) return NAMELESS;',
		"",
		BOUNDED,
		["a well-known symbol"],
	],
	[
		"a symbol",
		'if (isPunct(tokens[call], "(") && argumentsOf(tokens, call).close === e) return NAMELESS;',
		"",
		BOUNDED,
		["a symbol"],
	],
	[
		"a registered symbol",
		'const call = dot && isName(tokens[s + 2], "for") ? s + 3 : s + 1;',
		"const call = s + 1;",
		BOUNDED,
		["a registered symbol"],
	],
	[
		"a let declared alone",
		"return bare ? NAMELESS : parameter(at, owner);",
		"return parameter(at, owner);",
		BOUNDED,
		["a let declared alone"],
	],
	[
		"a logical assignment",
		'if (["", "??", "||", "&&"].includes(operator)) return value;',
		'if ([""].includes(operator)) return value;',
		NAMED,
		["a let given it by ??=", "a let given it by ||=", "a let given it by &&="],
	],
	[
		"a for-of head",
		'if (isName(tokens[after], "of")) return elements(after + 1, close - 1, owner, pairs);',
		"",
		BOUNDED,
		["a list looped over"],
	],
	[
		"a for-in head",
		'if (isName(tokens[after], "in")) return listed(after + 1, close - 1, owner);',
		"",
		BOUNDED,
		["a literal's keys by for-in"],
	],
	[
		"a list literal",
		'if (!pairs && isPunct(tokens[s], "[") && argumentsOf(tokens, s).close === e) {',
		"if (s > e) {",
		BOUNDED,
		["a list looped over"],
	],
	[
		"a list's spread",
		"? elements(start + 3, end - 1, owner, false)",
		"? UNREAD",
		BOUNDED,
		["a const list another spreads"],
	],
	[
		"a const list",
		"return once(value[0], owner, () => elements(...value, owner, false));",
		"return UNREAD;",
		BOUNDED,
		["a const list"],
	],
	[
		"a list as const that a call is given",
		"if (readonly && !ref.wrapped) return true;",
		"",
		BOUNDED,
		["a const list a call is given, whose type forbids a change"],
	],
	[
		"a list's callback",
		"return elements(valueStart(callee - 2), callee - 2, owner, pairs);",
		"return UNREAD;",
		BOUNDED,
		["a list's callback"],
	],
	[
		"a test table",
		"return rows === undefined ? UNREAD : elements(rows[0], rows[1] - 1, owner, false);",
		"return UNREAD;",
		BOUNDED,
		["a test table"],
	],
	[
		"a global test table",
		'every(({ at: site }) => importOf(site)?.source === "vitest");',
		'some(({ at: site }) => importOf(site)?.source === "vitest");',
		BOUNDED,
		["a global test table"],
	],
	[
		"a literal's keys",
		"if (keys !== null) return { words: keys, named: [], number: false };",
		"",
		BOUNDED,
		["a literal's keys"],
	],
	[
		"the owner's own keys",
		"return taken ? UNREAD : NAMELESS;",
		"return UNREAD;",
		BOUNDED,
		["the owner's own keys"],
	],
	[
		"a literal's entries",
		'if (!lists || !isName(tokens[s + 2], pairs ? "entries" : "keys")) return UNREAD;',
		'if (!lists || !isName(tokens[s + 2], "keys")) return UNREAD;',
		BOUNDED,
		["a literal's entries"],
	],
	[
		"a member of a literal the file holds",
		"const held = keys.literal(owner) || guarded(last, open + 1, close);",
		"const held = guarded(last, open + 1, close);",
		HELD,
		["a call", "an annotated literal"],
	],
	[
		"a member its owner is shown to hold",
		"const held = keys.literal(owner) || guarded(last, open + 1, close);",
		"const held = keys.literal(owner);",
		HELD,
		["a key its owner is shown to hold"],
	],
	[
		"a string",
		"const word = wordAt(tokens, found, s);\n\t\t\tif (word === null) return UNREAD;",
		"return UNREAD;",
		BOUNDED,
		["a const"],
	],
	[
		"an accessor's name",
		'const accessor = ["async", "get", "set"].includes(tokens[start]?.value ?? "");',
		"const accessor = false;",
		UNHELD,
		["a literal with a constructor's getter"],
	],
	[
		"a generator's name",
		'if (isPunct(tokens[k], "*")) k++;\n\t\t\treturn tokens[k]?.type === "value"',
		'return tokens[k]?.type === "value"',
		HELD,
		["its accessors and async methods"],
	],
	[
		"a list a read is given",
		'return isName(tokens[open - 1], "each") || PROTOTYPE_READS.has(callee);',
		'return isName(tokens[open - 1], "each");',
		BOUNDED,
		["a const list read elsewhere"],
	],
	[
		"a list a test expects",
		'if (index > 0 || !member) return index === 0 && isName(tokens[open - 1], "expect");',
		"if (index > 0 || !member) return false;",
		BOUNDED,
		["a const list read elsewhere"],
	],
	[
		"a const list in a test table",
		'return isName(tokens[open - 1], "each") || PROTOTYPE_READS.has(callee);',
		"return PROTOTYPE_READS.has(callee);",
		BOUNDED,
		["a const list in a test table"],
	],
	[
		"a bare callback",
		"const params = alone ? at : pairs ? at - 2 : at - 1;",
		"const params = pairs ? at - 2 : at - 1;",
		BOUNDED,
		["a list's bare callback"],
	],
	[
		"an async callback",
		'const start = isName(tokens[params - 1], "async") ? params - 1 : params;',
		"const start = params;",
		BOUNDED,
		["a list's callback"],
	],
];

// The samples two rules read, each rule as its text and what is left of it.
const TWICE: readonly (readonly [
	string,
	readonly (readonly [string, string])[],
	readonly string[],
])[] = [
	[
		"a later declarator with a type",
		[
			['if (isPunct(tokens[last + 1], ":") && declaredAt(last)) return true;', ""],
			["if (annotated && (!first || using)) typed.set(at, token.value);", ""],
		],
		["a later declarator with a type", "a later pattern with a type"],
	],
	[
		"a value that goes on with in on the next line",
		[
			[
				'isName(tokens[end], "in") ||\n\t\t\tisName(tokens[end], "instanceof") ||',
				'isName(tokens[end], "instanceof") ||',
			],
			[
				'const goesOn = isName(token, "in") || isName(token, "instanceof");',
				'const goesOn = isName(token, "instanceof");',
			],
		],
		["a const that goes on with in"],
	],
	[
		"a value that goes on with instanceof on the next line",
		[
			[
				'isName(tokens[end], "in") ||\n\t\t\tisName(tokens[end], "instanceof") ||',
				'isName(tokens[end], "in") ||',
			],
			[
				'const goesOn = isName(token, "in") || isName(token, "instanceof");',
				'const goesOn = isName(token, "in");',
			],
		],
		["a const that goes on with instanceof", "an arrow's parameter past a line with instanceof"],
	],
];

describe("mutations: each rule taken out changes what the reader says of its samples", () => {
	const samplesOf = (table: Samples, labels: readonly string[]): Samples =>
		labels.map((label) => {
			const found = table.find(([name]) => name === label);
			if (found === undefined) throw new Error(`no sample ${label}`);
			return found;
		});
	const copyWith = (texts: readonly (readonly [string, string])[]): Imports => {
		const file = "tools/verify/lib/imports.ts";
		const changes = texts.map(([from, to]) => ({ file, from, to }));
		const at = mutatedLibrary(copies, changes);
		return load(fileURLToPath(at("tools/verify/lib/imports.ts"))) as Imports;
	};

	it.each(RULES)(
		"%s",
		(_rule, from, to, table, labels) => {
			const samples = samplesOf(table, labels);
			expect(wrong(imports, samples)).toEqual([]);
			expect(wrong(copyWith([[from, to]]), samples)).toEqual(labels);
		},
		30_000,
	);

	it.each(TWICE)(
		"%s, by either of two rules",
		(_rule, texts, labels) => {
			const samples = samplesOf(LISTS, labels);
			expect(wrong(imports, samples)).toEqual([]);
			expect(wrong(copyWith(texts), samples)).toEqual(labels);
		},
		30_000,
	);
});
