import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reservedWord } from "../../../reserved-tests.ts";
import { type ModDecl, type RustPath, readRust } from "../lib/rust-source.ts";
import { type LibraryChange, mutatedLibrary, scrub, word } from "./temp-repo.ts";

// The Rust lexer on synthetic sources. Reserved words are built at run time and compared values
// are scrubbed, so a failure never prints one.
const w = word();

// The folder that holds this file's mutated copies of the gate's library.
let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// The reader from a copy of the gate's library with `changes` made.
async function copyWith(
	changes: readonly LibraryChange[],
): Promise<typeof import("../lib/rust-source.ts")> {
	const at = mutatedLibrary(copies, changes);
	return (await import(
		at("tools/verify/lib/rust-source.ts")
	)) as typeof import("../lib/rust-source.ts");
}
const READER_FILE = "tools/verify/lib/rust-source.ts";
const strings = (text: string): readonly string[] => readRust(text).strings;
const cfgNames = (text: string): readonly string[] => readRust(text).cfgNames;
// A backslash, so Rust escapes reach the lexer as source text.
const bs = "\\";
const scrubbed = (values: readonly string[]): string[] => values.map(scrub);
const named = (values: readonly string[]): boolean[] =>
	values.map((value) => reservedWord.test(value));
// A cfg_attr path ends in ?.
const listed = (paths: readonly RustPath[]): string =>
	paths.map(({ value, conditional }) => (conditional ? `${value}?` : value)).join(",");
const described = (decls: readonly ModDecl[]): string[] =>
	decls.map(({ name, inline, paths, parents }) => {
		const around = parents.map((parent) => `${parent.name}(${listed(parent.paths)})`).join("/");
		return scrub(`${name} ${inline ? "inline" : "file"} in [${around}] at [${listed(paths)}]`);
	});

describe("string literals", () => {
	it("reads plain strings with their escapes decoded", () => {
		const hex = `${w.slice(0, 1)}${bs}x${w.charCodeAt(1).toString(16)}${w.slice(2)}`;
		const text = [
			'let a = "plain";',
			`let b = "tab${bs}there";`,
			`let c = "${hex}";`,
			`let d = "${bs}u{73}${bs}u{6_9}de";`,
			`let e = "joined ${bs}`,
			'          line";',
			`let f = "q${bs}"q";`,
		].join("\n");
		const values = strings(text);
		expect(scrubbed(values)).toEqual([
			"plain",
			"tab\there",
			"<reserved>",
			"side",
			"joined line",
			'q"q',
		]);
		expect(named(values)).toEqual([false, false, true, false, false, false]);
	});

	it("reads raw strings, whatever their number of hashes", () => {
		const text = [
			`let a = r"C:${bs}raw${bs}path";`,
			'let b = r#"say "hi""#;',
			'let c = r##"a "# b"##;',
			`let d = include_str!(r#"../${w}/v.json"#);`,
			'let e = r"plain";',
		].join("\n");
		const values = strings(text);
		expect(scrubbed(values)).toEqual([
			`C:${bs}raw${bs}path`,
			'say "hi"',
			'a "# b',
			"../<reserved>/v.json",
			"plain",
		]);
		expect(named(values)).toEqual([false, false, false, true, false]);
	});

	it("reads byte strings, raw byte strings and C strings", () => {
		const hex = `${w.slice(0, 1)}${bs}x${w.charCodeAt(1).toString(16)}${w.slice(2)}`;
		const text = [
			`let a = b"${w}-bytes";`,
			`let b = br"raw-${w}";`,
			`let c = br#"hash "${word("_")}""#;`,
			`let d = b"${hex}";`,
			`let e = c"c-${word("-")}";`,
			`let f = cr#"craw-${w}"#;`,
			'let g = b"plain";',
		].join("\n");
		const values = strings(text);
		expect(scrubbed(values)).toEqual([
			"<reserved>-bytes",
			"raw-<reserved>",
			'hash "<reserved>"',
			"<reserved>",
			"c-<reserved>",
			"craw-<reserved>",
			"plain",
		]);
		expect(named(values)).toEqual([true, true, true, true, true, true, false]);
	});

	it("never reads a string in a comment, nested block comments included", () => {
		const text = [
			`// "line-${w}"`,
			`/* outer /* "inner" */ "still a comment ${w}" */`,
			`/// "doc ${w}"`,
			'//! "inner doc"',
			'let a = "real";',
			'/* unclosed "tail"',
		].join("\n");
		expect(scrubbed(strings(text))).toEqual(["real"]);
	});

	it("never takes a char literal's quote for a string, and reads lifetimes and labels as names", () => {
		const text = [
			"fn f<'a>(x: &'a str) -> char {",
			`    let q = '"';`,
			`    let e = '${bs}'';`,
			`    let u = '${bs}u{22}';`,
			`    let b = b'"';`,
			"    'outer: loop { break 'outer; }",
			'    let s = "real";',
			"    q",
			"}",
			"impl<'de> X<'de> for Y { const S: &'static str = \"static\"; }",
			"fn g<'r#a>() {}",
		].join("\n");
		expect(strings(text)).toEqual(["real", "static"]);
	});

	it("adds the text concat! makes of literal pieces", () => {
		const text = [
			`const P: &str = concat!("../", "${w.slice(0, 2)}", "${w.slice(2)}", "/x.rs");`,
			`const Q: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/", concat!("${w.slice(0, 2)}", '${w.slice(2, 3)}'), "${w.slice(3)}");`,
			'const R: &str = concat!("solo");',
		].join("\n");
		const values = strings(text);
		expect(named(values).filter(Boolean).length).toBe(2);
		expect(scrubbed(values)).toEqual([
			"../<reserved>/x.rs",
			"../",
			w.slice(0, 2),
			w.slice(2),
			"/x.rs",
			"/<reserved>",
			"CARGO_MANIFEST_DIR",
			"/",
			w.slice(0, 3),
			w.slice(0, 2),
			w.slice(3),
			"solo",
		]);
	});
});

describe("cfg names", () => {
	it("gives every name in a cfg position: attributes, cfg! in each delimiter, a bare cfg group, cfg_attr's predicate and nested cfgs, and cfg_select! and cfg_match! predicates", () => {
		const text = [
			'#![cfg(feature = "a")]',
			"#[cfg(all(unix, not(b)))]",
			"mod m;",
			"#[std::cfg(c)]",
			"fn f() -> bool { cfg!(d) || std::cfg![e] || cfg!{g} }",
			"gated!(cfg(h), fn i() {});",
			'#[cfg_attr(j, derive(Debug), cfg(k), cfg_attr(l, doc = "inert"))]',
			"struct S;",
			"cfg_select! {",
			"    n => { fn o() {} }",
			'    feature = "p" => { fn q() {} }',
			"    _ => {}",
			"}",
			"const R: u8 = cfg_select! { s => 1, _ => 2 };",
			"cfg_match! {",
			"    cfg(t) => { fn u() {} }",
			"    _ => {}",
			"}",
		].join("\n");
		expect(cfgNames(text)).toEqual([
			"feature",
			"a",
			"all",
			"unix",
			"not",
			"b",
			"c",
			"d",
			"e",
			"g",
			"h",
			"j",
			"k",
			"l",
			"n",
			"feature",
			"p",
			"_",
			"s",
			"_",
			"cfg",
			"t",
			"_",
		]);
	});

	it("reads cfg_if! conditions, cfg_select! arms, and cfgs that run across lines", () => {
		const text = [
			"cfg_if::cfg_if! {",
			'    if #[cfg(feature = "reserved")] {',
			"        mod gated;",
			"    } else {",
			"        mod plain;",
			"    }",
			"}",
			"cfg_select! {",
			"    reserved_select => { fn f() {} }",
			"    _ => { fn reserved_body() {} }",
			"}",
			"#[cfg(",
			"    any(",
			"        windows,",
			'        feature = "reserved_multi"',
			"    )",
			")]",
			"fn g() {}",
		].join("\n");
		expect(cfgNames(text)).toEqual([
			"feature",
			"reserved",
			"reserved_select",
			"_",
			"any",
			"windows",
			"feature",
			"reserved_multi",
		]);
	});

	it("reads the rustc-cfg and rustc-check-cfg lines a build script prints, with the print's arguments", () => {
		const text = [
			"fn main() {",
			'    println!("cargo:rustc-cfg=reserved");',
			'    println!("cargo::rustc-check-cfg=cfg(reserved_check)");',
			'    println!("cargo::rustc-cfg={}", "reserved_arg");',
			'    println!("cargo:rustc-cfg=tokio_unstable");',
			'    println!("cargo:rustc-env=NOTE=reserved");',
			'    let note = "reserved for later";',
			"}",
		].join("\n");
		expect(cfgNames(text)).toEqual([
			"=reserved",
			"=cfg(reserved_check)",
			"=reserved_arg",
			"reserved_arg",
			"=tokio_unstable",
		]);
	});

	it("reads no name from comments, strings, other attributes, cfg_attr's attributes but its cfgs, or a method, path call or function named cfg", () => {
		const text = [
			'#[cfg(feature = "preserved")]',
			"#[cfg(unreserved)]",
			"// #[cfg(reserved)]",
			"/* cfg!(reserved) */",
			'let s = "#[cfg(reserved)]";',
			"fn reserved() {}",
			'#[doc = "reserved"]',
			'#[cfg_attr(docsrs, doc = "reserved for later")]',
			'#[cfg_attr(feature = "serde", serde(rename = "reserved"))]',
			"struct X;",
			"fn g(c: C) { c.cfg(reserved_bytes); Config::cfg(reserved_path); }",
			"fn cfg(reserved_param: u8) {}",
			'let t = cfg_select! { unix => "reserved text", _ => "x" };',
		].join("\n");
		expect(cfgNames(text)).toEqual([
			"feature",
			"preserved",
			"unreserved",
			"docsrs",
			"feature",
			"serde",
			"unix",
			"_",
		]);
	});

	it("counts each cfg position whose cfg is chosen elsewhere: a $, and a build script's directive with a named placeholder, a placeholder a variable fills, a prefix kept in a constant or printed in pieces, or a placeholder outside a macro call", () => {
		const unknown = (text: string): number => readRust(text).cfgUnknown;
		const rows = [
			"macro_rules! m { ($c:meta) => { #[cfg($c)] fn f() {} }; }",
			"macro_rules! m { ($c:ident) => { fn f() -> bool { cfg!($c) } }; }",
			"macro_rules! m { ($c:meta) => { #[cfg_attr($c, derive(Debug))] struct S; }; }",
			"macro_rules! m { ($c:meta) => { cfg_select! { $c => {} _ => {} } }; }",
			'fn main() { let n = "x"; println!("cargo:rustc-cfg={n}"); }',
			'fn main() { let n = "x"; println!("cargo:rustc-cfg={}", n); }',
			'fn main() { let n = "x"; println!("cargo:rustc-check-cfg=cfg({})", n.trim()); }',
			'const P: &str = "cargo:rustc-cfg=";',
			'fn main() { print!("cargo::rustc-cfg="); println!("x"); }',
			'const D: &str = "cargo:rustc-cfg={}";',
			'fn main() { let d = ("cargo:rustc-cfg={}", "x"); }',
		];
		// A macro's cfg word counts too.
		expect(rows.map(unknown)).toEqual([2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1]);
	});

	// cfg positions a macro may fill: a bare cfg, cfg_attr, cfg_select or cfg_match passed to a macro,
	// whose body makes it an attribute's or a macro's name, or written in a macro's definition, and a
	// macro called by a metavariable's name.
	const FILLED = [
		"macro_rules! gate { ($k:ident) => { #[$k(on)] fn f() {} }; }\ngate!(cfg);",
		"gate!(cfg on);",
		"gate!(cfg_attr [on, allow(x)]);",
		"gate!(cfg_select);",
		"gate!(cfg_match);",
		"gate!(cfg_attr!(on));",
		"macro_rules! m { ($k:tt) => { #[cfg $k] fn f() {} }; }",
		"macro_rules! ask { ($m:ident) => { $m!(on) }; }",
	];

	it("counts each cfg position a macro may fill: a bare cfg, cfg_attr, cfg_select or cfg_match in a macro's arguments or definition, and a macro called by a metavariable's name", () => {
		const unknown = (text: string): number => readRust(text).cfgUnknown;
		expect(FILLED.map(unknown)).toEqual(FILLED.map(() => 1));
	});

	it("reads a cfg group in a macro's arguments whatever comes before it and counts its word, and leaves #[$attribute], a metavariable named cfg, $a != $b and cfg outside macros alone", () => {
		const rows = [
			"gate!(.cfg(on));",
			"gate!(cfg(on));",
			"gate!(cfg!(on));",
			"m!(cfg_select! { on => {} _ => {} });",
			"macro_rules! m { ($cfg:ident) => { #[$cfg(on)] fn f() {} }; }",
		];
		expect(rows.map((row) => [readRust(row).cfgUnknown, ...cfgNames(row)])).toEqual([
			[1, "on"],
			[1, "on"],
			[1, "on"],
			[1, "on", "_"],
			[0, "on"],
		]);
		const alone = [
			"macro_rules! m { ($a:meta) => { #[$a] fn f() {} }; }",
			"macro_rules! s { ($n:ident, { $($(#[$attribute:meta])* $f:ident: $t:ty),* }) => { struct $n { $($(#[$attribute])* $f: $t),* } }; }",
			"fn f(c: C) { let cfg = c.cfg(on); }",
			"macro_rules! ne { ($a:expr, $b:expr) => { $a != $b }; }\npub fn f() -> bool { ne!(1, 2) }",
		];
		expect(alone.map((row) => [readRust(row).cfgUnknown, ...cfgNames(row)])).toEqual([
			[0],
			[0],
			[0],
			[0],
		]);
	});

	it("mutation: from a copy that skips a cfg word no rule reads, gate!(cfg) counts nothing", async () => {
		const copy = await copyWith([
			{ file: READER_FILE, from: "if (placed && !metavariable) unknown += 1;", to: "" },
		]);
		expect(FILLED.slice(0, -1).map((text) => copy.readRust(text).cfgUnknown)).toEqual(
			FILLED.slice(0, -1).map(() => 0),
		);
	});

	// A cfg or cfg_attr word a macro takes apart from the group after it, which it drops, rebuilding
	// the attribute with another name: in a call's arguments, and in a call one definition makes.
	const APART = [
		"macro_rules! gate { ($k:ident $g:tt $n:ident) => { #[$k($n)] pub fn hidden() {} }; }\ngate!(cfg (x) reserved);",
		"macro_rules! gate { ($k:ident $g:tt $n:ident) => { #[$k(not($n), cfg(any()))] pub fn hidden() {} }; }\ngate!(cfg_attr (x, allow(dead_code)) reserved);",
		"macro_rules! inner { ($k:ident $g:tt $n:ident) => { #[$k($n)] pub fn hidden() {} }; }\nmacro_rules! outer { ($n:ident) => { inner!(cfg (x) $n); }; }\nouter!(reserved);",
	];

	it("counts a cfg or cfg_attr word in a macro's arguments or definition whatever follows it, as the macro may drop its group", () => {
		expect(APART.map((text) => readRust(text).cfgUnknown > 0)).toEqual([true, true, true]);
	});

	it("mutation: from a copy that counts a cfg word in a macro only where no group or ! follows it, the word taken apart from its group counts nothing", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "if (placed && !metavariable) unknown += 1;",
				to: "else if (macro < 0 && select < 0 && placed && !metavariable) unknown += 1;",
			},
		]);
		expect(APART.map((text) => copy.readRust(text).cfgUnknown)).toEqual([0, 0, 0]);
	});

	it("mutation: from a copy that counts $name! without its delimiter, $a != $b counts", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: 'const call = isPunct(tree.tokens[at + 2], "!") && tree.tokens[at + 3]?.kind === "open";',
				to: 'const call = isPunct(tree.tokens[at + 2], "!");',
			},
		]);
		const text =
			"macro_rules! ne { ($a:expr, $b:expr) => { $a != $b }; }\npub fn f() -> bool { ne!(1, 2) }";
		expect(readRust(text).cfgUnknown).toBe(0);
		expect(copy.readRust(text).cfgUnknown).toBe(1);
	});

	it("mutation: from a copy that skips a macro called by a metavariable's name, $m!(on) counts nothing", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: 'if (isPunct(item, "$") && tree.tokens[at + 1]?.kind === "ident" && call) unknown += 1;',
				to: "",
			},
		]);
		expect(copy.readRust(FILLED.at(-1) ?? "").cfgUnknown).toBe(0);
	});

	it("mutation: from a copy that reads a cfg group in a macro's arguments only where no . comes before it, gate!(.cfg(on)) names nothing", async () => {
		const copy = await copyWith([
			{ file: READER_FILE, from: "(placed || !called(tree, at))", to: "!called(tree, at)" },
		]);
		expect(copy.readRust("gate!(.cfg(on));").cfgNames).toEqual([]);
	});

	it("counts a cfg directive whose key one print starts and another finishes, and leaves other keys alone", () => {
		const unknown = (text: string): number => readRust(text).cfgUnknown;
		const split = [
			'fn main() { print!("cargo:rustc-"); println!("cfg=x"); }',
			'fn main() { print!("cargo::r"); println!("ustc-check-cfg=cfg(x)"); }',
			'const K: &str = "cargo:RUSTC-C";',
			'fn main() { print!("cargo:rustc-che"); println!("ck-cfg=cfg(x)"); }',
		];
		expect(split.map(unknown)).toEqual([1, 1, 1, 1]);
		const whole = [
			'fn main() { println!("cargo:rustc-env=X=1"); }',
			'fn main() { println!("cargo::rerun-if-changed=build.rs"); }',
		];
		expect(whole.map(unknown)).toEqual([0, 0]);
	});

	// Directives this reader can't spell: a key a format placeholder fills, a print of a bare cargo:
	// or cargo::, which the next print goes on with, and a value that a print without a line end, an
	// argument or a constant leaves open.
	const UNSPELLED = [
		'fn main() { println!("cargo:{}{}", "rustc-", "cfg=x"); }',
		'fn main() { println!("cargo::{}", key); }',
		'fn main() { print!("cargo:"); print!("rustc-"); println!("cfg=x"); }',
		'fn main() { print!("cargo::"); println!("rustc-check-cfg=cfg(x)"); }',
		'fn main() { print!("cargo:rustc-cfg=res"); println!("x"); }',
		'fn main() { write!(out, "cargo:rustc-cfg=res"); }',
		'fn main() { println!("{}{}", "cargo:rustc-cfg=res", "x"); }',
		'const D: &str = "cargo:rustc-cfg=res";',
	];

	it("counts a directive this reader can't spell: a key a placeholder fills, a print of a bare cargo: or cargo::, and a value a print without a line end leaves open", () => {
		const unknown = (text: string): number => readRust(text).cfgUnknown;
		expect(UNSPELLED.map(unknown)).toEqual(UNSPELLED.map(() => 1));
		const ended = [
			'fn main() { println!("cargo:rustc-env=TRIPLE={triple}"); }',
			'fn main() { print!("cargo:rustc-cfg=x\n"); }',
			'fn main() { writeln!(out, "cargo:rustc-cfg=x"); }',
			'fn main() { eprintln!("cargo:rustc-check-cfg=cfg(x)"); }',
		];
		expect(ended.map(unknown)).toEqual([0, 0, 0, 0]);
	});

	it("mutation: from a copy that skips a placeholder in a directive's key, cargo:{} counts nothing", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "let unread = splitKey(value) || filledKey(value);",
				to: "let unread = splitKey(value);",
			},
		]);
		expect(UNSPELLED.slice(0, 2).map((text) => copy.readRust(text).cfgUnknown)).toEqual([0, 0]);
	});

	it("mutation: from a copy that reads a bare cargo: as no key, the print after it counts nothing", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "return BUILD_CFG_KEYS.some(started);",
				to: 'return rest !== "" && BUILD_CFG_KEYS.some(started);',
			},
		]);
		expect(UNSPELLED.slice(2, 4).map((text) => copy.readRust(text).cfgUnknown)).toEqual([0, 0]);
	});

	it("mutation: from a copy that takes every directive as ending its line, the value print! leaves open counts nothing", async () => {
		const copy = await copyWith([
			{ file: READER_FILE, from: "|| !ended(group, first, rest)", to: "" },
		]);
		expect(UNSPELLED.slice(4).map((text) => copy.readRust(text).cfgUnknown)).toEqual([0, 0, 0, 0]);
	});

	it("mutation: from a copy that reads no key split across prints, cargo:rustc- counts nothing", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "let unread = splitKey(value) || filledKey(value);",
				to: "let unread = filledKey(value);",
			},
		]);
		const text = 'fn main() { print!("cargo:rustc-"); println!("cfg=x"); }';
		expect(readRust(text).cfgUnknown).toBe(1);
		expect(copy.readRust(text).cfgUnknown).toBe(0);
	});

	// Directives after a complete one in the same text, each left empty or open there: in a
	// constant's concat! that a piece finishes, past its cfg's start too, in a raw string past a real
	// line break, in print! and in a constant, each before the print that finishes it, and in a
	// print's own concat!.
	const LATER = [
		'const S: &str = concat!("cargo::rustc-cfg=x\\ncargo::rustc-cfg=", stringify!(on));\nfn main() { println!("{}", S); }',
		'const S: &str = concat!("cargo::rustc-cfg=x\\ncargo::rustc-cfg=y", stringify!(_on));\nfn main() { println!("{}", S); }',
		'const S: &str = concat!(r"cargo::rustc-cfg=x\ncargo::rustc-cfg=", stringify!(on));\nfn main() { println!("{}", S); }',
		'fn main() { print!("cargo::rustc-cfg=x\\ncargo::rustc-cfg="); println!("on"); }',
		'const S: &str = "cargo::rustc-cfg=x\\ncargo::rustc-cfg=";\nfn main() { println!("{}{}", S, "on"); }',
		'fn main() { println!(concat!("cargo::rustc-cfg=x\\ncargo::rustc-check-cfg=", stringify!(on))); }',
	];

	it("counts each directive of a text, a later one that an earlier complete line comes before among them", () => {
		const unknown = (text: string): number => readRust(text).cfgUnknown;
		expect(LATER.map(unknown)).toEqual(LATER.map(() => 1));
		const complete = [
			'fn main() { println!("cargo::rustc-cfg=x\\ncargo::rustc-cfg=y"); }',
			'const S: &str = "cargo::rustc-cfg=x\\ncargo::rustc-check-cfg=cfg(y)\\n";',
		];
		expect(complete.map(unknown)).toEqual([0, 0]);
	});

	it("mutation: from a copy that reads only a text's first directive, the later ones left empty or open count nothing", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "const starts = [0, ...keys.map((key) => key.index + key[0].length)];",
				to: "const starts = [0];",
			},
		]);
		expect(LATER.map((text) => copy.readRust(text).cfgUnknown)).toEqual(LATER.map(() => 0));
	});

	// Directives whose value is empty before a line end the text holds or a print ends: in println!,
	// later in println!, in a constant whose line end trim_end drops before the next print finishes
	// the value, and later in a writeln! into a String that print! prints trimmed.
	const EMPTY = [
		'fn main() { println!("cargo::rustc-cfg="); }',
		'fn main() { println!("cargo::rustc-cfg=x\\ncargo::rustc-cfg="); }',
		'const K: &str = "cargo::rustc-cfg=\\n";\nfn main() { print!("{}", K.trim_end()); println!("on"); }',
		'use std::fmt::Write;\nfn main() {\n    let mut s = String::new();\n    writeln!(s, "cargo::rustc-cfg=x\\ncargo::rustc-cfg=").unwrap();\n    print!("{}", s.trim_end());\n    println!("on");\n}',
	];

	it("counts a directive whose value is empty before its line end, which a print may drop or finish", () => {
		expect(EMPTY.map((text) => readRust(text).cfgUnknown)).toEqual(EMPTY.map(() => 1));
	});

	// Each copy's change, and the rows only the empty-value rule counts that it lets through.
	const EMPTY_COPIES: readonly (readonly [string, string, string, readonly number[]])[] = [
		[
			"reads no value as empty",
			"directiveValues(rest).some(({ value }) => /^=?$/.test(value.trim()));",
			"false;",
			[0, 1, 2, 3],
		],
		[
			"reads only the first directive's value as empty",
			"directiveValues(rest).some(({ value }) => /^=?$/.test(value.trim()));",
			"directiveValues(rest).slice(0, 1).some(({ value }) => /^=?$/.test(value.trim()));",
			[1, 3],
		],
		[
			"reads a key's = with nothing after it as a value",
			"/^=?$/.test(value.trim())",
			"/^$/.test(value.trim())",
			[0, 1, 2, 3],
		],
	];

	it.each(EMPTY_COPIES)(
		"mutation: from a copy that %s, the rows it no longer counts pass",
		async (_label, from, to, rows) => {
			const copy = await copyWith([{ file: READER_FILE, from, to }]);
			const counted = EMPTY.map((_text, row) => (rows.includes(row) ? 0 : 1));
			expect(EMPTY.map((text) => copy.readRust(text).cfgUnknown)).toEqual(counted);
		},
	);

	it("names a directive whose placeholders literals fill as the print makes it, and reads escaped braces as braces", () => {
		const text = [
			"fn main() {",
			'    println!("cargo:rustc-cfg={}", "tokio_unstable");',
			'    println!("cargo:rustc-cfg={0}_{1}", "a", 0x2_0);',
			'    println!("cargo:rustc-cfg=x{{y}}");',
			'    println!("cargo:rustc-env=X={}", name);',
			"}",
		].join("\n");
		expect(readRust(text).cfgUnknown).toBe(0);
		expect(cfgNames(text)).toEqual(["=tokio_unstable", "tokio_unstable", "=a_32", "a", "=x{y}"]);
	});

	// Directives whose cfg name literals split between the format string and the arguments, filled
	// in turn, by number, and past a writer; and those whose placeholder these checks can't fill.
	const PIECES = [
		'fn main() { println!("cargo:rustc-cfg=on{}", "_split"); }',
		'fn main() { println!("cargo:rustc-cfg={}{}", "on", "_split"); }',
		'fn main() { println!("cargo::rustc-cfg={1}{0}", "_split", "on"); }',
		'fn main() { writeln!(o, "cargo:rustc-cfg=on{}", "_split").unwrap(); }',
	];

	it("reads a directive's cfg as the print makes it from literal pieces, and counts one whose placeholder it can't fill", () => {
		expect(PIECES.map((text) => [readRust(text).cfgUnknown, cfgNames(text)[0]])).toEqual(
			PIECES.map(() => [0, "=on_split"]),
		);
		const unfilled = [
			'fn main() { println!("cargo:rustc-cfg={:?}", "on"); }',
			'fn main() { println!("cargo:rustc-cfg=x{}", 1.5); }',
			'fn main() { println!("cargo:rustc-cfg={1}", "on"); }',
			'fn main() { println!("cargo:rustc-cfg={x}", x = "on"); }',
		];
		expect(unfilled.map((text) => readRust(text).cfgUnknown)).toEqual([1, 1, 1, 1]);
	});

	// Directives whose format string names a variable inline, which no literal fills: one that finishes
	// the cfg after a literal piece, and one before a numbered argument a literal fills.
	const INLINE = [
		'fn main() { let x = "erved"; println!("cargo:rustc-cfg=res{x}"); }',
		'fn main() { let x = "res"; println!("cargo:rustc-cfg={x}{0}", "erved"); }',
	];

	it("counts a directive whose format string names a variable inline, after a literal piece or before a numbered argument a literal fills", () => {
		expect(INLINE.map((text) => readRust(text).cfgUnknown)).toEqual([1, 1]);
	});

	it("mutation: from a copy that fills a missing argument with nothing, the inline name after a literal piece counts nothing", async () => {
		const copy = await copyWith([
			{ file: READER_FILE, from: "if (filling === undefined) unfilled = true;", to: "" },
		]);
		expect(copy.readRust(INLINE[0] ?? "").cfgUnknown).toBe(0);
	});

	it("mutation: from a copy that fills an inline name with the next argument, the name before a numbered argument counts nothing", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: 'const index = hole === "" ? next++ : /^\\d+$/.test(hole) ? Number(hole) : -1;',
				to: "const index = /^\\d+$/.test(hole) ? Number(hole) : next++;",
			},
		]);
		expect(copy.readRust(INLINE[1] ?? "").cfgUnknown).toBe(0);
	});

	it("mutation: from a copy that reads a filled directive's cfg as written, the pieces name only themselves", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: ": made.slice(printedKey.index + printedKey[0].length);",
				to: ": written;",
			},
		]);
		expect(PIECES.map((text) => copy.readRust(text).cfgNames.includes("=on_split"))).toEqual([
			false,
			false,
			false,
			false,
		]);
	});

	it("mutation: from a copy that skips $ in cfg positions, a cfg metavariable counts only as the macro's cfg word", async () => {
		const copy = await copyWith([
			{ file: READER_FILE, from: 'else if (isPunct(item, "$")) unknown += 1;', to: "" },
		]);
		const text = "macro_rules! m { ($c:meta) => { #[cfg($c)] fn f() {} }; }";
		expect(readRust(text).cfgUnknown).toBe(2);
		expect(copy.readRust(text).cfgUnknown).toBe(1);
	});

	it("mutation: from a copy that reads cfg_select! arm bodies as names, an expression arm's value counts", async () => {
		const copy = await copyWith([
			{ file: READER_FILE, from: "names(at, body);", to: "names(at, end);" },
		]);
		const text = 'let s = cfg_select! { unix => "reserved text", _ => "x" };';
		expect(cfgNames(text)).toEqual(["unix", "_"]);
		expect(copy.readRust(text).cfgNames).toContain("reserved text");
	});

	it("mutation: from a copy that reads cfg_attr's whole list, its doc string counts", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "names(open + 1, seek(tree, open + 1, end, comma));",
				to: "names(open + 1, end);",
			},
		]);
		const text = '#[cfg_attr(docsrs, doc = "reserved for later")]\nstruct X;\n';
		expect(cfgNames(text)).toEqual(["docsrs"]);
		expect(copy.readRust(text).cfgNames).toContain("reserved for later");
	});
});

describe("doc tests", () => {
	const marks = (text: string): readonly string[] => readRust(text).unsupported;
	const fence = "```";
	const tick = "`";
	const nbsp = String.fromCharCode(0xa0);
	const ls = String.fromCharCode(0x2028);
	const inc = 'assert_eq!(include_str!("secret.txt").trim_end(), "unchecked text");';
	const docLines = (lines: readonly string[]): string =>
		`${lines.map((line) => `///${line}`).join("\n")}\npub fn f() {}\n`;
	const docAttributes = (lines: readonly string[]): string =>
		`${lines.map((line) => `#[doc = "${line.replaceAll('"', `${bs}"`)}"]`).join("\n")}\npub fn f() {}\n`;
	// A Rust string literal that holds `text`.
	const literal = (text: string): string =>
		`"${text.replaceAll(bs, `${bs}${bs}`).replaceAll('"', `${bs}"`).replaceAll("\n", `${bs}n`)}"`;
	const refused = (rows: readonly string[]): void => {
		expect(rows.map(marks)).toEqual(rows.map(() => ["doc-test"]));
	};
	const passed = (rows: readonly string[], reader: typeof readRust): void => {
		expect(rows.map((text) => reader(text).unsupported)).toEqual(rows.map(() => []));
	};
	// Copies of the reader without the doc-test mark, and with one half of the test dropped.
	const WITHOUT_MARK: readonly LibraryChange[] = [
		{ file: READER_FILE, from: 'if (test) unsupported.push("doc-test");', to: "" },
	];
	const HALVES = "linesOf(text).some((line) => FENCE_LIKE.test(line) || indentedLine(line));";
	const WITHOUT_FENCES: readonly LibraryChange[] = [
		{ file: READER_FILE, from: HALVES, to: "linesOf(text).some((line) => indentedLine(line));" },
		{ file: READER_FILE, from: "if (FENCE_LIKE.test(line)) return true;", to: "" },
	];
	const WITHOUT_INDENTED: readonly LibraryChange[] = [
		{ file: READER_FILE, from: HALVES, to: "linesOf(text).some((line) => FENCE_LIKE.test(line));" },
	];

	// A doc test in each kind of doc text: //! and /*! */, /// and /** */, a doc attribute, a cfg_attr's
	// doc that a concat! of literals makes, and an indented one.
	const KINDS = [
		`//! ${fence}\n//! #![cfg(feature = "inner-line")]\n//! ${fence}\n`,
		'/*!\n * ~~~text\n * const A: &str = "inner-block";\n * ~~~\n */\n',
		`/// ${fence}rust,no_run\n/// #[cfg(feature = "outer-line")]\n/// fn f() {}\n/// ${fence}\npub fn g() {}\n`,
		`/**\n * ${fence}\n * #[cfg(feature = "outer-block")]\n * fn h() {}\n * ${fence}\n */\npub fn i() {}\n`,
		`#[doc = "${fence}${bs}ncfg!(attribute_cfg);${bs}n${fence}"]\npub fn j() {}\n`,
		`#[cfg_attr(docsrs, doc = concat!("${fence}${bs}n", "const C: &str = ${bs}"joined${bs}";${bs}n", "${fence}"))]\npub fn k() {}\n`,
		'/// Prose before.\n///\n///     const B: &str = "indented";\npub fn g() {}\n',
	];

	it("marks a doc text that holds a fence-like line or an indented code line doc-test, of every kind, and reads none of its code", () => {
		refused(KINDS);
		const reading = readRust(KINDS.join("\n"));
		expect(reading.unsupported).toEqual(["doc-test"]);
		expect(reading.cfgNames).toEqual(["docsrs"]);
		expect(reading.strings.filter((value) => /inner-block|indented|outer/.test(value))).toEqual([]);
		expect([reading.mods, reading.includes, reading.cfgUnknown]).toEqual([[], [], 0]);
	});

	it("marks the same doc texts with CRLF line ends", () => {
		refused(KINDS.map((text) => text.replaceAll("\n", "\r\n")));
	});

	it("leaves doc prose alone: a backtick run a backtick follows, three blanks past the marker, //// and /*** comments, plain comments and a plain concat! doc", () => {
		const text = [
			'/// Prose with "a quoted" word, cfg(prose_cfg), mod prose; and include!("prose.rs").',
			"/// ```not` a fence but a code span, as a backtick in the info string makes it",
			"/// mod prose_two;",
			"///   Three blanks past the marker.",
			"/// - A list item, ~~ two tildes and `` two backticks.",
			"//// ```",
			"//// #[cfg(four_slashes)]",
			"//// ```",
			"/*** ```",
			"#[cfg(three_stars)]",
			"``` */",
			"/**/",
			"// ```",
			"// #[cfg(plain_comment)]",
			"// ```",
			"/* ```",
			"#[cfg(plain_block)]",
			"``` */",
			'#[doc = concat!("plain ", "text")]',
			`#[doc = concat!("${fence}", " a${tick}")]`,
			"#[doc(hidden)]",
			"fn f() {}",
		].join("\n");
		expect([marks(text), readRust(text).cfgNames]).toEqual([[], []]);
	});

	// Doc tests whose fences these checks paired before, as rustdoc's Markdown reader does or
	// otherwise: a list item line inside a fence opened on the bare line; a fence a list item or a
	// block quote opens, which their end closes; one an HTML block or a footnote pairs; one rustdoc's
	// unindent brings within three blanks, and one past a shorter fence; one a list item's
	// continuation line opens, as comments and as doc attributes; one a tab after > or a no-break space
	// keeps from closing; an info string that holds a line separator; a block comment line whose star
	// rustc keeps; and prose read as code past a fence, which a comment, a string or a group runs
	// through.
	const prose = (opens: string, code: readonly string[], closes: string): string =>
		docLines([
			" ~~~",
			" ~~~",
			` A ${opens} in prose.`,
			" - ~~~",
			"   ~~~",
			"   ~~~",
			"      ~~~",
			"   ~~~",
			...code.map((line) => `   ${line}`),
			"   ~~~",
			"   ~~~",
			` A ${closes} in prose.`,
		]);
	const FENCES = [
		docLines([" ```", ' let s = "', " - ```", ' ";', " #[cfg(past_a_list_line)]", " ```"]),
		docLines([" - ```", "   let x = 1;", "", " The list ends.", "", " ```", " ```"]),
		docLines([
			" > ```",
			" > let x = 1;",
			" Past the quote.",
			" ```",
			" #[cfg(past_a_quote)]",
			" ```",
		]),
		docLines([" - ```", "   let x = 1;", " ```", " #[cfg(reopened)]", " ```"]),
		docLines([" ```", " - ```", ""]),
		docLines([" - ```", "   let x = 1;", "", " The list ends."]),
		docLines([" <div>", " ```", " </div>", "", " ```", " #[cfg(past_html)]", " ```"]),
		docLines([" [^1]: A note.", "", " ```", " let x = 1;", " ```", " #[cfg(past_a_note)]"]),
		docLines([" - Fails if it's missing.", "", " ```", " let x = 1;", " ```"]),
		docLines([" ````", " ```", ' #[cfg(feature = "long")]', " ````"]),
		docLines(["> -\t~~~", `>   ${inc}`, ">   ~~~", "> ~~~"]),
		docLines([" ~~~", ' let _s = "', ` ~~~${nbsp}`, ' ";', ` ${inc}`, " ~~~", " ~~~"]),
		docLines([" - ~~~", ` ${nbsp}`, "   ~~~", ` ${inc}`, " ~~~", " ~~~"]),
		docLines([` ~~~${ls}`, " y", " ~~~", " ~~~", ` ${inc}`, " ~~~", " ~~~"]),
		`/**\n * ~~~\n * let _s = "\n *~~~\n * ";\n * ${inc}\n * ~~~\n * ~~~\n */\npub fn f() {}\n`,
		["/**", " *```", ' *#[cfg(feature = "starred")]', " *```", " */", "fn f() {}"].join("\n"),
		docLines([" ```", ' let s = "one', ' two";', " ```"]),
		docLines(["    ```", ' #[cfg(feature = "unindented")]', "    ```"]),
		docAttributes([">\t~~~", '> let _s = "', ">\t  ~~~", '> ";', `> ${inc}`, "> ~~~", "> ~~~"]),
		prose("/*", [inc], "*/"),
		prose('"', [inc], '"'),
		prose("pub(", ['#[path = "secret.rs"]', "mod x;", "x::hi();"], ")"),
	];

	it("marks a doc text whatever its fences' pairing: list items, block quotes, HTML, footnotes, tabs, no-break spaces, line separators, a block comment's kept stars and prose past a fence", () => {
		refused(FENCES);
	});

	// Doc tests that hold the forms these checks refused in doc code before: a module, #[path] and
	// include!, an include of a constant, a module in a function or a macro's body, a renamed
	// include, an inner #![path] and a character that starts no token; doc code whose cfg a macro's
	// caller or a build script's directive chooses; and an inline module.
	const test = (code: string): string => `/// ${fence}\n${code}/// ${fence}\npub fn f() {}\n`;
	const FORMS = [
		test("/// mod m;\n"),
		test('/// #[path = "x"]\n/// mod m {}\n'),
		test('/// include!("x.rs");\n'),
		test('/// const T: &str = include_str!("t.txt");\n'),
		`//! ${fence}\n//! mod m;\n//! ${fence}\n`,
		test('/// const P: &str = "x.rs";\n/// include!(P);\n'),
		test("/// fn g() { mod m; }\n"),
		test("/// macro_rules! m { () => { mod x; } }\n"),
		test('/// use std::include as inc;\n/// inc!("x.rs");\n'),
		`//! ${fence}\n//! #![path = "x"]\n//! ${fence}\n`,
		test(`/// mod${nbsp}m;\n`),
		test("/// macro_rules! on { ($n:ident) => { #[cfg($n)] fn f() {} }; }\n/// on!(x);\n"),
		test(
			'/// fn main() {\n///     let name = "x";\n///     println!("cargo:rustc-cfg={name}");\n/// }\n',
		),
		test("/// mod m { fn f() {} }\n"),
	];

	it("marks a doc test whatever its code holds, and reads none of it", () => {
		refused(FORMS);
		const readings = FORMS.map(readRust);
		expect(readings.map(({ includes, mods, cfgUnknown }) => [includes, mods, cfgUnknown])).toEqual(
			FORMS.map(() => [[], [], 0]),
		);
	});

	// Doc tests an item's outer docs and the inner docs at the start of its body make, as rustdoc joins
	// them: an inline module, functions with their qualifiers, an impl, a trait and extern blocks; with
	// a brace group in an impl's generic arguments, a function's return type or a const parameter's
	// default, or a const block among them, before the body; a block quote's fence that the next line
	// ends; and a const's outer docs that the inner docs in its block go on with.
	const joined = (outer: readonly string[], item: string, inner: readonly string[]): string =>
		[
			...outer.map((line) => `///${line}`),
			`${item} {`,
			...inner.map((line) => `    //!${line}`),
			"}",
		].join("\n");
	const shifted = [
		" >\t~~~",
		" > macro_rules! eat { ($($t:tt)*) => {} }",
		" > eat! {",
		" >\t  ~~~",
	];
	const shiftedInner = [" > }", ` > ${inc}`, " > ~~~", " > ~~~"];
	const separated = [` ~~~${ls}`, " y", " ~~~", " ~~~"];
	const JOINS = [
		...[
			"pub mod m",
			"pub(crate) async unsafe fn f()",
			"impl<T: Fn() -> u8> S<T> where T: Copy",
			"pub unsafe trait T: Sized",
			"pub const fn f()",
			'pub extern "C" fn f()',
			'pub unsafe extern "C" fn f()',
			'extern "C"',
			'unsafe extern "C"',
		].map((item) => joined([` ${fence}`], item, [" #[cfg(joined)]", " fn g() {}", ` ${fence}`])),
		joined([" <div>"], 'extern "C"', [` ${fence}`, "", ` ${fence}`, ` ${inc}`, ` ${fence}`]),
		joined(shifted, "impl S<{ 3 }>", shiftedInner),
		joined(shifted, "pub fn f() -> S<{ 3 }>", shiftedInner),
		joined(shifted, "pub trait T<const N: usize = { 3 }>", shiftedInner),
		joined(separated, "impl S<{ 1 }>", [` ${inc}`]),
		joined(separated, "pub fn f() -> S<{ 1 }>", [` ${inc}`]),
		[
			"/// Docs:",
			"///",
			"///     let s = include_str!",
			"impl S<{",
			"    /// One.",
			"    const G: usize = 1;",
			"    G",
			"}> {",
			'    //!     ("secret.txt");',
			'    //!     assert_eq!(s.trim_end(), "unchecked text");',
			"}",
		].join("\n"),
		joined([" > ~~~", " Past the quote.", " ~~~"], "impl S<{ 3 }>", [` ${inc}`, " ~~~", " ~~~"]),
		[
			`/// ${fence}`,
			"pub const C: () = {",
			'    //! include!("x.rs");',
			`    //! ${fence}`,
			"};",
		].join("\n"),
		[
			"/// Docs:",
			"///",
			"///     let s = include_str!",
			"pub const C: () = {",
			'    //!     ("x.txt");',
			"};",
		].join("\n"),
	];

	it("marks an item's outer docs and the inner docs at the start of its body, whatever comes between them", () => {
		refused(JOINS);
		expect(marks(joined([" Docs."], "impl S<{ 3 }>", [" More docs."]))).toEqual([]);
	});

	// Doc runs a macro may join with doc text anywhere: a definition's doc attributes for the item it
	// is given, ending with an indented code line, or holding fences these checks paired and rustdoc
	// leaves open; a call's docs that end with one, which the definition's inner docs go on with, an
	// unrelated item between them and none; a call's HTML block, which the definition's fences follow;
	// a call's block quote fences; a call of a macro defined elsewhere; and docs right before a
	// definition's closing brace.
	const make = (inner: readonly string[], between: string, call: readonly string[]): string =>
		[
			"macro_rules! make {",
			"    ($(#[$m:meta])*) => {",
			"        $(#[$m])*",
			"        pub fn f() {",
			...inner.map((line) => `            //!${line}`),
			"        }",
			"    };",
			"}",
			between,
			"make! {",
			...call.map((line) => `    ///${line}`),
			"}",
		].join("\n");
	const wrap = (docs: readonly string[]): string =>
		[
			"macro_rules! wrap {",
			"    ($i:item) => {",
			...docs.map((line) => `        #[doc = "${line}"]`),
			"        $i",
			"    };",
			"}",
		].join("\n");
	const tail = ['      ("secret.txt").trim_end(), "unchecked text");'];
	const MACROS = [
		wrap(["Docs:", "", "    let s = include_str!"]),
		wrap([">\t~~~", "> macro_rules! eat { ($($t:tt)*) => {} }", "> eat! {", ">\t  ~~~"]),
		`${wrap([`~~~${bs}u{2028}`, "y", "~~~", "~~~"])}\nwrap! {\n    /// ${inc}\n    pub fn f() {}\n}\n`,
		make(tail, "/// Unrelated.\npub fn g() {}", [" Text.", "", "     assert_eq!(include_str!"]),
		make(tail, "", [" Text.", "", "     assert_eq!(include_str!"]),
		make([` ${fence}`, "", ` ${fence}`, ` ${inc}`, ` ${fence}`, ` ${fence}`], "", [" <div>"]),
		["wrap! {", "    pub mod x {", '        //!     ("secret.txt");', "    }", "}"].join("\n"),
		[
			"wrap! {",
			"    /// > }",
			`    /// > ${inc}`,
			"    /// > ~~~",
			"    /// > ~~~",
			"    pub fn f() {}",
			"}",
		].join("\n"),
		["other::make! {", "    /// Text.", "    ///", "    ///     assert_eq!(include_str!", "}"].join(
			"\n",
		),
		["macro_rules! m {", "    () => {};", "    ///     let s = include_str!", "}"].join("\n"),
	];

	it("marks a doc run in a macro's definition or a macro call's arguments as it marks any other", () => {
		refused(MACROS);
		expect(marks(make([" More text."], "", [" Text.", "", " More."]))).toEqual([]);
	});

	// Indented doc tests: one a blank line runs through, one past a tab after a block quote's marker
	// and one past a tab after a list item's, one past lone carriage returns in a doc attribute, one
	// split across a block quote's lines, one in a block comment whose stars rustc keeps, as a line
	// holds none, one a string in prose before it runs into, two blocks of plain code, one a
	// fence-like comment line runs through, and two past an ordered list item's marker, 1. and 3).
	const INDENTED = [
		docLines([" Docs:", "", "     let s = include_str!", "", '     ("secret.txt");']),
		docLines([` >\t  ${inc}`]),
		docLines([` -\t   ${inc}`]),
		`#[doc = "Docs:${bs}r${bs}r    ${inc.replaceAll('"', `${bs}"`)}"]\npub fn f() {}\n`,
		docLines([" > Docs:", " >", " >     let s = include_str", ' >     !("secret.txt");']),
		`/**\n*Docs\n\n    *&${inc}\n*/\npub fn f() {}\n`,
		docLines([" Docs:", '     a " in prose', "", `     ${inc}`]),
		docLines([" Docs:", "", "     let s = 1;", "", "     let t = 2;", " More docs."]),
		docLines([" Docs:", "", "     #[cfg(", "     // ~~~", "     reserved)]", "     fn main() {}"]),
		docLines([` 1.     ${inc}`]),
		docLines([" Text", "", ` 3)     ${inc}`]),
	];

	it("marks an indented code line as written or past a container's marker: through blank lines, past a tab after a marker, at a lone carriage return, and with a block comment's kept stars", () => {
		refused(INDENTED);
	});

	// Doc texts that a doc = value makes, inside an attribute or not, a macro call's arguments among
	// them: a concat! whose literals split a fence, a cfg_attr's doc, an attribute macro's doc =
	// argument, and a macro's meta argument, plain, indented or a concat! of literals; and values these
	// checks can't read: include_str! on the crate or an item, by any spelling, CARGO_MANIFEST_DIR
	// included, a README with no code block among them, env!, and a macro's argument.
	const DOC_VALUES = [
		`#[doc = concat!("${tick}${tick}", "${tick}${bs}n${inc.replaceAll('"', `${bs}"`)}${bs}n${tick}${tick}", "${tick}")]\npub fn f() {}\n`,
		`#[cfg_attr(docsrs, doc = "~~~${bs}n${inc.replaceAll('"', `${bs}"`)}${bs}n~~~")]\npub fn f() {}\n`,
		`#[documented(doc = "~~~${bs}nlet x = 1;${bs}n~~~")]\npub fn f() {}\n`,
		`documented!(doc = ${literal(`~~~\n${inc}\n~~~`)});\n`,
		`documented!(doc = ${literal(`${fence}\n${inc}\n${fence}`)}, pub fn f() {});\n`,
		`documented!(doc = ${literal(`Text.\n\n    ${inc}`)}, pub fn f() {});\n`,
		`documented!(doc = concat!("~~", ${literal(`~\n${inc}\n`)}, "~~", "~"), pub fn f() {});\n`,
		`documented!(doc = ${literal("Text.\n    let x = 1;")}, pub fn f() {});\n`,
	];
	const UNREAD_VALUES = [
		'#![doc = include_str!("../README.md")]\n',
		'#[doc = include_str!("docs/f.md")]\npub fn f() {}\n',
		'#![doc = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/README.md"))]\n',
		'#[doc = ::core::include_str! {"docs/f.md"}]\npub fn f() {}\n',
		'#[cfg_attr(docsrs, doc = std::include_str!("../README.md"))]\npub struct S;\n',
		'#![doc = env!("CARGO_PKG_DESCRIPTION")]\n',
		"macro_rules! d { ($t:expr) => { #[doc = $t] fn f() {} }; }\n",
		'documented!(doc = include_str!("docs/f.md"), pub fn f() {});\n',
	];

	it("reads a doc = value anywhere as doc text, a concat! by the text it makes, and marks one it can't read doc-value", () => {
		refused(DOC_VALUES);
		expect(UNREAD_VALUES.map(marks)).toEqual(UNREAD_VALUES.map(() => ["doc-value"]));
		const readme = readRust(UNREAD_VALUES[0] ?? "");
		expect(readme.includes.map((item) => `${item.macro} ${item.from} ${item.value}`)).toEqual([
			"include_str file ../README.md",
		]);
	});

	// Texts in a macro call's arguments that the macro may make doc text of: a string holding a fence,
	// an indented line after a blank line or a heading, a concat! whose literals split a fence, one deep
	// in a call's group, and a call of a macro defined elsewhere; and the same lines where no code block
	// starts: an indented line a paragraph goes on with, or the first line, as in a format string; a
	// concat! outside a call's arguments; and a concat! whose own text holds no fence. Code indented
	// past a block quote's or list item's marker starts a block on any line, as the container
	// interrupts a paragraph: past >, - and 1. after a paragraph line, and past > on a text's first
	// line; and so does code an empty ordered item holds, as its line is no paragraph text.
	const CONTAINED = [
		`documented!(${literal(`Text\n>     ${inc}`)}, pub fn f() {});\n`,
		`documented!(${literal(`Text\n-     ${inc}`)}, pub fn f() {});\n`,
		`documented!(${literal(`Text\n1.     ${inc}`)}, pub fn f() {});\n`,
		`documented!(${literal(`>     ${inc}`)}, pub fn f() {});\n`,
	];
	const EMPTY_ITEM = `documented!(${literal(`1.\n       ${inc}`)}, pub fn f() {});\n`;
	const ARGUMENTS = [
		`documented!(${literal(`${fence}\n${inc}\n${fence}`)}, pub fn f() {});\n`,
		`documented!(${literal(`Text.\n\n    ${inc}`)}, pub fn f() {});\n`,
		`documented!(${literal(`# Docs\n\t${inc}`)}, pub fn f() {});\n`,
		`documented!(concat!("~~", ${literal(`~\n${inc}\n~~`)}, "~"), pub fn f() {});\n`,
		`documented!(pub fn f() { g(${literal(`~~~\n${inc}\n~~~`)}) });\n`,
		`other::documented! { ${literal(`Text.\n\n\t${inc}`)} }\n`,
		...CONTAINED,
		EMPTY_ITEM,
	];
	const UNSTARTED = [
		`fn f() -> String { format!(${literal('skip = [\n    "syn",\n]')}) }\n`,
		`fn f(items: &str) -> String { format!(${literal("    {items}")}) }\n`,
		`fn f() { assert!(g(${literal("const x = 1;\n\tframe();")})); }\n`,
		`const S: &str = concat!("~~", "~");\nconst T: &str = "${fence}";\n`,
		`fn f() { documented!(concat!("${fence}", " a${tick}")); }\n`,
	];

	it("marks a string or concat! in a macro call's arguments that opens a doc test in itself, and leaves one that opens none alone", () => {
		refused(ARGUMENTS);
		expect(UNSTARTED.map(marks)).toEqual(UNSTARTED.map(() => []));
	});

	it("mutation: from a copy without the doc-test mark, every doc test passes", async () => {
		const copy = await copyWith(WITHOUT_MARK);
		passed(
			[
				...KINDS,
				...FENCES,
				...FORMS,
				...JOINS,
				...MACROS,
				...INDENTED,
				...DOC_VALUES,
				...ARGUMENTS,
			],
			copy.readRust,
		);
	});

	it("mutation: from a copy that reads no fence-like line as a doc test, those that hold no indented line pass", async () => {
		const copy = await copyWith(WITHOUT_FENCES);
		const fenced = [
			...KINDS.slice(0, 6),
			...FENCES.slice(0, 14),
			...JOINS.slice(0, 10),
			JOINS[13] ?? "",
			JOINS[16] ?? "",
			ARGUMENTS[0] ?? "",
			ARGUMENTS[3] ?? "",
		];
		passed(fenced, copy.readRust);
		expect(copy.readRust(INDENTED[0] ?? "").unsupported).toEqual(["doc-test"]);
	});

	it("mutation: from a copy that reads no indented line as a doc test, the indented ones pass", async () => {
		const copy = await copyWith(WITHOUT_INDENTED);
		passed(
			[KINDS[6] ?? "", ...INDENTED.slice(0, 8), JOINS[15] ?? "", MACROS[0] ?? ""],
			copy.readRust,
		);
		expect(copy.readRust(FENCES[0] ?? "").unsupported).toEqual(["doc-test"]);
	});

	it("mutation: from a copy that looks for an indented line only as written, those past a container's marker pass", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "const indentedLine = (line: string): boolean => contents(line).some(codePart);",
				to: "const indentedLine = (line: string): boolean => [line].some(codePart);",
			},
		]);
		passed([INDENTED[1] ?? "", INDENTED[2] ?? "", INDENTED[4] ?? ""], copy.readRust);
	});

	it("mutation: from a copy that reads no ordered list item's marker as a container, the indented code past 1. and 3) passes", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "(?:[-+*]|\\d{1,9}[.)])(?=[ \\t])",
				to: "(?:[-+*])(?=[ \\t])",
			},
		]);
		passed(INDENTED.slice(9, 11), copy.readRust);
	});

	// Indented doc tests past a footnote definition's label, which opens a container as a block quote
	// does: a label before a block quote, a list item or an ordered item, before > and two tabs, inside
	// a block quote or a list item, with no blank after its colon, and with an escaped bracket in it;
	// as doc attributes, a doc = value and a macro's argument, on its first line or after a paragraph
	// line. And past a task list item's [ ], [x] or [X]: before a block quote, a list item or the code
	// itself, after a footnote's label, as doc attributes and in a macro's argument.
	const NOTES = [
		docLines([" Docs.", "", ` [^n]: >     ${inc}`]),
		docLines([" Docs.", "", ` [^n]: -     ${inc}`]),
		docLines([" Docs.", "", ` [^n]: 1.     ${inc}`]),
		docLines([" Docs.", "", ` [^n]: >\t\t${inc}`]),
		docLines([" Docs.", "", ` > [^n]: >     ${inc}`]),
		docLines([" Docs.", "", ` - [^n]: >     ${inc}`]),
		docLines([" Docs.", "", ` [^n]:>     ${inc}`]),
		docLines([" Docs.", "", ` [^a${bs}]b]: >     ${inc}`]),
		docAttributes(["Docs.", "", `[^n]: >     ${inc}`]),
		`documented!(doc = ${literal(`Docs.\n\n[^n]: >     ${inc}`)}, pub fn f() {});\n`,
		`documented!(${literal(`[^n]: >     ${inc}`)}, pub fn f() {});\n`,
		`documented!(${literal(`Text\n[^n]: >     ${inc}`)}, pub fn f() {});\n`,
	];
	const TASKS = [
		docLines([" Docs.", "", ` - [ ] >     ${inc}`]),
		docLines([" Docs.", "", ` - [x] >     ${inc}`]),
		docLines([" Docs.", "", ` 1. [X] >     ${inc}`]),
		docLines([" Docs.", "", ` - [ ]     ${inc}`]),
		docLines([" Docs.", "", ` * [ ] -     ${inc}`]),
		docLines([" Docs.", "", ` [^n]: - [ ] >     ${inc}`]),
		docAttributes(["Docs.", "", `- [ ] >     ${inc}`]),
		`documented!(${literal(`Text\n- [ ] >     ${inc}`)}, pub fn f() {});\n`,
	];

	it("marks indented code past a footnote definition's label or a task list item's marker doc-test, in doc comments, doc attributes, a doc = value and a macro's argument, and leaves a footnote of prose and a label split across lines alone", () => {
		refused([...NOTES, ...TASKS]);
		const prose = [
			docLines([" Docs.", "", ` [^n]: A note, ${inc}`]),
			docLines([" Docs.", "", " [^a", ` b]: >     ${inc}`]),
		];
		expect(prose.map(marks)).toEqual([[], []]);
	});

	it("mutation: from a copy that reads no footnote definition's label as a container, the code past one passes", async () => {
		const copy = await copyWith([
			{ file: READER_FILE, from: "|\\[\\^(?:\\\\.|[^\\\\\\]])*\\]:", to: "" },
		]);
		passed(NOTES, copy.readRust);
	});

	it("mutation: from a copy that reads no task list item's marker as a container, the code past one passes", async () => {
		const copy = await copyWith([{ file: READER_FILE, from: "|\\[[ xX]\\]", to: "" }]);
		passed(TASKS, copy.readRust);
	});

	it("mutation: from a copy that drops a whole tab after a container's marker, the indented code past it passes", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: 'text = after.replace("\\t", "   ");',
				to: "text = after.slice(1);",
			},
		]);
		passed(INDENTED.slice(1, 3), copy.readRust);
	});

	it("mutation: from a copy that splits doc lines only at LF, the code past lone carriage returns passes", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "const linesOf = (text: string): string[] => text.split(/\\r\\n|\\r|\\n/);",
				to: 'const linesOf = (text: string): string[] => text.split("\\n");',
			},
		]);
		passed([INDENTED[3] ?? ""], copy.readRust);
	});

	it("mutation: from a copy that reads a block comment only without its stars, the code a kept star indents passes", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "({ text, raw }) => holdsDocTest(text) || (raw !== undefined && holdsDocTest(raw)),",
				to: "({ text }) => holdsDocTest(text),",
			},
		]);
		passed([INDENTED[5] ?? ""], copy.readRust);
	});

	it("mutation: from a copy that skips line doc comments, their doc tests pass", async () => {
		const copy = await copyWith([
			{ file: READER_FILE, from: "docs.push({ text: text.slice(at + 3, end) });", to: "" },
		]);
		passed([KINDS[0] ?? "", KINDS[2] ?? "", ...FENCES.slice(0, 4)], copy.readRust);
	});

	it("mutation: from a copy that reads doc = only as a doc attribute's own value, the others pass", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "const assigned = (at: number): boolean =>",
				to: 'const assigned = (at: number): boolean => isOpen(tree.tokens[at - 1], "[") &&',
			},
		]);
		passed([DOC_VALUES[1] ?? "", DOC_VALUES[2] ?? "", DOC_VALUES[7] ?? ""], copy.readRust);
		expect(copy.readRust(UNREAD_VALUES[7] ?? "").unsupported).toEqual([]);
		expect(copy.readRust(DOC_VALUES[0] ?? "").unsupported).toEqual(["doc-test"]);
	});

	it("mutation: from a copy that marks a doc = value it can't read only in an attribute, the macro argument's passes", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "else if (attributes.has(at) || called || within(bodies, at))",
				to: "else if (attributes.has(at))",
			},
		]);
		expect(copy.readRust(UNREAD_VALUES[7] ?? "").unsupported).toEqual([]);
		expect(copy.readRust(UNREAD_VALUES[1] ?? "").unsupported).toEqual(["doc-value"]);
	});

	it("mutation: from a copy that reads no macro call's arguments as doc text, those doc tests pass", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "const made = called || within(bodies, at);",
				to: "const made = within(bodies, at);",
			},
		]);
		passed(ARGUMENTS, copy.readRust);
	});

	it("mutation: from a copy that reads each literal of a concat! alone, the fence its literals split passes", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "if (!made || inCall(tree, at, CONCAT)) return;",
				to: "if (!made) return;",
			},
			{ file: READER_FILE, from: "opensDocTest(concatText(tree, group, 0).text)", to: "false" },
		]);
		passed([ARGUMENTS[3] ?? ""], copy.readRust);
	});

	it("mutation: from a copy that reads an indented line in a macro's argument only past a blank line, the one past a heading passes", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "!indentedLine(before) && !PARAGRAPH.test(before)",
				to: '!indentedLine(before) && before.trim() === ""',
			},
		]);
		passed([ARGUMENTS[2] ?? ""], copy.readRust);
	});

	it("mutation: from a copy that reads code past a container's marker in a macro's argument as any indented line, the code a block quote or a list item starts after a paragraph or on the first line passes", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "if (contents(line).slice(1).some(codePart)) return true;",
				to: "",
			},
		]);
		passed(CONTAINED, copy.readRust);
	});

	it("mutation: from a copy that reads an ordered item's opening line as paragraph text, the code an empty item holds passes", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "const PARAGRAPH = /^ {0,3}(?!\\d{1,9}[.)](?:[ \\t]|$))[\\p{L}\\p{N}\"'({]/u;",
				to: "const PARAGRAPH = /^ {0,3}[\\p{L}\\p{N}\"'({]/u;",
			},
		]);
		passed([EMPTY_ITEM], copy.readRust);
	});

	// Doc text a macro may make that no literal in a call's arguments holds: a fence a concat! piece
	// makes, stringify! of tildes or another macro's backtick, in a call's arguments and in a
	// definition; a run of tildes stringify! prints as a fence before an item's own docs; and a
	// macro whose definition holds the text, as a fence, as an indented block or as a fence a concat!
	// of literals splits. And a concat! whose other pieces are env! values, a definition's plain text,
	// and two tildes, which these checks leave alone.
	const backticks = `macro_rules! tick { () => { "${tick}" }; }\n`;
	const PIECES = [
		`other::documented!(concat!(stringify!(~~~), ${literal(`\n${inc}\n`)}, stringify!(~~~)), pub fn f() {});\n`,
		`${backticks}other::documented!(concat!("${tick}${tick}", tick!(), ${literal(`\n${inc}\n${tick}${tick}`)}, tick!()), pub fn f() {});\n`,
		`${backticks}macro_rules! text { () => { concat!("${tick}${tick}", tick!(), ${literal(`\n${inc}\n${tick}${tick}`)}, tick!()) }; }\nother::documented!(text!(), pub fn f() {});\n`,
	];
	const TILDES = `other::documented!(stringify!(~~~),\n    /// ${inc}\n    pub fn f() {});\n`;
	const DEFINED = [
		`macro_rules! text { () => { ${literal(`~~~\n${inc}\n~~~`)} }; }\nother::documented!(text!(), pub fn f() {});\n`,
		`macro_rules! text { () => { ${literal(`Text\n\n    ${inc}`)} }; }\nother::documented!(text!(), pub fn f() {});\n`,
		`macro_rules! text { () => { concat!("~~", ${literal(`~\n${inc}\n~~`)}, "~") }; }\nother::documented!(text!(), pub fn f() {});\n`,
	];
	const UNMADE = [
		`other::documented!(concat!(env!("CARGO_PKG_NAME"), " ", option_env!("X")), pub fn f() {});\n`,
		'macro_rules! name { () => { "plain text" }; }\nother::documented!(name!(), pub fn f() {});\n',
		"const S: &str = stringify!(~~);\n",
	];

	it("marks a concat! whose pieces it can't read, a run of tildes and doc text in a macro's definition doc-test, and leaves env! pieces, plain text and two tildes alone", () => {
		refused([...PIECES, TILDES, ...DEFINED]);
		expect(UNMADE.map(marks)).toEqual(UNMADE.map(() => []));
	});

	it("mutation: from a copy that tests a concat! only by its literal pieces' text, the fence another macro's piece makes passes", async () => {
		const copy = await copyWith([
			{ file: READER_FILE, from: "!knownPieces(tree, group, 0) || ", to: "" },
		]);
		passed(PIECES.slice(1), copy.readRust);
	});

	it("mutation: from a copy that reads no run of tildes as a fence, the one stringify! prints passes", async () => {
		const copy = await copyWith([
			{ file: READER_FILE, from: "test ||= tree.tokens.some((_, at) => tildes(at));", to: "" },
		]);
		passed([TILDES], copy.readRust);
	});

	it("mutation: from a copy that reads no macro's definition as doc text, the text a definition holds passes", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "const made = called || within(bodies, at);",
				to: "const made = called;",
			},
		]);
		passed([...DEFINED, PIECES[2] ?? ""], copy.readRust);
	});
});

describe("module declarations", () => {
	it("reads every mod declaration, inline ones and r# names, with the inline modules around it", () => {
		const text = [
			"mod plain;",
			"pub(crate) mod r#match;",
			`mod ${w}_cases;`,
			"pub mod outer {",
			"    mod inner;",
			"    mod nested {",
			"        mod deep;",
			"    }",
			"    mod after;",
			"}",
			`mod r#${w} {}`,
			"fn f() {",
			"    mod in_fn {}",
			"}",
			"// mod commented;",
			'const S: &str = "mod in_string;";',
			"mod last;",
		].join("\n");
		expect(described(readRust(text).mods)).toEqual([
			"plain file in [] at []",
			"match file in [] at []",
			"<reserved>_cases file in [] at []",
			"outer inline in [] at []",
			"inner file in [outer()] at []",
			"nested inline in [outer()] at []",
			"deep file in [outer()/nested()] at []",
			"after file in [outer()] at []",
			"<reserved> inline in [] at []",
			"in_fn inline in [] at []",
			"last file in [] at []",
		]);
	});

	it("reads #[path] on a module, plain or inside cfg_attr, and on the modules around it", () => {
		const text = [
			'#[path = "other/x.rs"]',
			"mod y;",
			'#[cfg_attr(unix, path = "unix/z.rs")]',
			'#[cfg_attr(windows, path = "windows/z.rs")]',
			"mod z;",
			'#[path = "thread_files"]',
			"mod thread {",
			'    #[path = "tls.rs"]',
			"    mod local_data;",
			"}",
			'#[path = "spaced.rs"]',
			"/// docs between the attribute and the module",
			"#[allow(dead_code)]",
			"pub mod spaced;",
			'#[path = "dropped.rs"]',
			"fn not_a_module() {}",
			"mod plain;",
			`#[path = concat!("../", "${w}", "/m.rs")]`,
			"mod joined;",
		].join("\n");
		expect(described(readRust(text).mods)).toEqual([
			"y file in [] at [other/x.rs]",
			"z file in [] at [unix/z.rs?,windows/z.rs?]",
			"thread inline in [] at [thread_files]",
			"local_data file in [thread(thread_files)] at [tls.rs]",
			"spaced file in [] at [spaced.rs]",
			"plain file in [] at []",
			"joined file in [] at [../<reserved>/m.rs]",
		]);
	});
});

describe("identifiers in NFC", () => {
	// An e and a combining acute accent, which rustc reads as the one precomposed letter.
	const decomposed = `cafe${String.fromCharCode(0x301)}`;
	const composed = decomposed.normalize("NFC");
	const rows = [
		`mod ${decomposed};`,
		`mod ${decomposed} {\n    mod x;\n}`,
		`mod r#${decomposed} {}`,
	].join("\n");

	it("reads a module's name in NFC, an r# name too, as rustc does", () => {
		expect(composed).not.toBe(decomposed);
		expect(described(readRust(rows).mods)).toEqual([
			`${composed} file in [] at []`,
			`${composed} inline in [] at []`,
			`x file in [${composed}()] at []`,
			`${composed} inline in [] at []`,
		]);
	});

	it("mutation: from a copy that keeps an identifier as written, the decomposed name names other files", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: 'const identName = (written: string): string => written.normalize("NFC");',
				to: "const identName = (written: string): string => written;",
			},
		]);
		expect(copy.readRust(rows).mods.map(({ name }) => name)).toEqual([
			decomposed,
			decomposed,
			"x",
			decomposed,
		]);
	});
});

describe("attributes written unsafe(…)", () => {
	const marks = (text: string): readonly string[] => readRust(text).unsupported;
	const WRAPPED = [
		'#[unsafe(path = "gen/hidden.rs")]\nmod m;',
		'#[cfg_attr(unix, unsafe(path = "gen/hidden.rs"))]\nmod m;',
		'#![unsafe(debugger_visualizer(natvis_file = "x.natvis"))]',
		'#[cfg_attr(windows, unsafe(debugger_visualizer(gdb_script_file = "x.py")))]\nmod m {}',
	];

	it("reads unsafe(…) as the attribute inside it, marking a path or a debugger visualizer there, at the top level and inside cfg_attr", () => {
		expect(WRAPPED.map(marks)).toEqual(WRAPPED.map(() => ["path-attribute"]));
		const plain = [
			"#[unsafe(no_mangle)]\npub fn f() {}",
			'#[unsafe(export_name = "x")]\npub fn f() {}',
		];
		expect(plain.map(marks)).toEqual([[], []]);
	});

	it("mutation: from a copy that reads unsafe(…) by its own name, the path inside it marks nothing", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: 'if (group && isName(tree.tokens[at], "unsafe"))',
				to: "if (group && false)",
			},
		]);
		expect(WRAPPED.slice(0, 2).map((text) => copy.readRust(text).unsupported)).toEqual([[], []]);
		// The word marks a visualizer wherever it is.
		expect(WRAPPED.slice(2).map((text) => copy.readRust(text).unsupported)).toEqual([
			["path-attribute"],
			["path-attribute"],
		]);
	});
});

describe("modules declared unsafe", () => {
	it("keeps a #[path] across unsafe before mod, which rustc reads before it refuses the form", () => {
		const text = [
			'#[path = "gen/hidden.rs"]',
			"unsafe mod a;",
			'#[path = "inner"]',
			"pub unsafe mod b {",
			"    mod c;",
			"}",
			'#[path = "dropped.rs"]',
			"unsafe fn f() {}",
			"mod d;",
		].join("\n");
		expect(described(readRust(text).mods)).toEqual([
			"a file in [] at [gen/hidden.rs]",
			"b inline in [] at [inner]",
			"c file in [b(inner)] at []",
			"d file in [] at []",
		]);
	});
});

describe("conditional #[path] values", () => {
	it("marks #[path] values from cfg_attr as conditional, on a module and on the inline modules around it", () => {
		const text = [
			'#[cfg_attr(unix, path = "unix_files")]',
			'#[cfg_attr(windows, cfg_attr(x86, path = "win_files"))]',
			"mod outer {",
			'    #[path = "fixed"]',
			"    mod middle {",
			'        #[cfg_attr(test, path = "mock.rs")]',
			'        #[path = "real.rs"]',
			"        mod inner;",
			"    }",
			"}",
			'#[cfg_attr(docsrs, doc = "path", serde(path = "not_a_module.rs"))]',
			"mod plain;",
		].join("\n");
		expect(described(readRust(text).mods)).toEqual([
			"outer inline in [] at [unix_files?,win_files?]",
			"middle inline in [outer(unix_files?,win_files?)] at [fixed]",
			"inner file in [outer(unix_files?,win_files?)/middle(fixed)] at [mock.rs?,real.rs]",
			"plain file in [] at []",
		]);
	});
});

describe("include literals", () => {
	it("reads include!, include_str! and include_bytes! literals, and concat! of literals", () => {
		const text = [
			'include!("gen/a.rs");',
			'const B: &str = include_str!("b.txt");',
			'static C: &[u8] = include_bytes!(r"c.bin");',
			'const D: &str = std::include_str!("d.txt",);',
			'#[doc = include_str!("../README.md")]',
			"struct Docs;",
			'const E: &str = include_str!(concat!("e/", "f.txt"));',
			`const F: &str = include_str!("../../${w}/v.json");`,
			'include!(concat!(env!("OUT_DIR"), "/generated.rs"));',
			"const G: &str = include_str!(PATH);",
			'// include_str!("commented.txt")',
			`const H: &str = "include_str!(${bs}"in-a-string.txt${bs}")";`,
		].join("\n");
		expect(readRust(text).unsupported).toEqual(["include-argument", "doc-value"]);
		const includes = readRust(text).includes.map(
			(item) => `${item.macro} ${item.from} ${item.value}`,
		);
		expect(scrubbed(includes)).toEqual([
			"include file gen/a.rs",
			"include_str file b.txt",
			"include_bytes file c.bin",
			"include_str file d.txt",
			"include_str file ../README.md",
			"include_str file e/f.txt",
			"include_str file ../../<reserved>/v.json",
			"include out-dir /generated.rs",
		]);
	});

	it("reads concat!(env!(…), …) for CARGO_MANIFEST_DIR and OUT_DIR, with the literal pieces after it as the tail", () => {
		const text = [
			'include!(concat!(env!("CARGO_MANIFEST_DIR"), "/gen/", "a.rs"));',
			`const B: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "${bs}${bs}b.txt",));`,
			'const C: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/c", ".bin"));',
			'const D: &str = include_str!(concat!(env!("OUT_DIR"), "/../d.txt"));',
		].join("\n");
		const reading = readRust(text);
		expect(reading.includes.map((item) => `${item.macro} ${item.from} ${item.value}`)).toEqual([
			"include manifest /gen/a.rs",
			`include_str manifest ${bs}b.txt`,
			"include_bytes out-dir /c.bin",
			"include_str out-dir /../d.txt",
		]);
		expect(reading.unsupported).toEqual([]);
	});

	// rustc's concat! prints an integer by its value in decimal, so a prefix, an underscore, a leading
	// zero and a suffix drop out, and a minus sign stays; and a float as it is written, but for its
	// underscores and suffix. A binary float, which rustc refuses, isn't read.
	const NUMBERED = [
		'const A: &str = include_str!(concat!("../gen/a", 0x1, ".txt"));',
		'const B: &str = include_str!(concat!("../gen/b", 1u8, ".txt"));',
		'const C: &str = include_str!(concat!("../gen/c", 1_0, ".txt"));',
		'const D: &str = include_str!(concat!("../gen/d", 007, ".txt"));',
		'const E: &str = include_str!(concat!("../gen/e", -0x3, ".txt"));',
		'const F: &[u8] = include_bytes!(concat!("../gen/f", 0b1_1, ".bin"));',
		'include!(concat!(env!("CARGO_MANIFEST_DIR"), "/gen/g", 0o7, ".rs"));',
		'include!(concat!(env!("OUT_DIR"), "/h", 2usize, ".rs"));',
		'const N: &str = include_str!(concat!("../gen/n", 18446744073709551615u64, ".txt"));',
	];
	const FLOATED = [
		'const I: &str = include_str!(concat!("../gen/i", 1_0.5, ".txt"));',
		'const J: &str = include_str!(concat!("../gen/j", 2f32, ".txt"));',
		'const K: &str = include_str!(concat!("../gen/k", 007_f64, ".txt"));',
		'const L: &str = include_str!(concat!("../gen/l", 1_0e1_0, ".txt"));',
	];
	const read = (row: string): string[] => [
		...readRust(row).includes.map((item) => `${item.macro} ${item.from} ${item.value}`),
		...readRust(row).unsupported,
	];

	it("reads a concat! number piece as rustc prints it, an integer by its value in decimal and a float as written without its underscores or suffix, in a literal include and in a tail", () => {
		expect(NUMBERED.map(read)).toEqual([
			["include_str file ../gen/a1.txt"],
			["include_str file ../gen/b1.txt"],
			["include_str file ../gen/c10.txt"],
			["include_str file ../gen/d7.txt"],
			["include_str file ../gen/e-3.txt"],
			["include_bytes file ../gen/f3.bin"],
			["include manifest /gen/g7.rs"],
			["include out-dir /h2.rs"],
			["include_str file ../gen/n18446744073709551615.txt"],
		]);
		expect(FLOATED.map(read)).toEqual([
			["include_str file ../gen/i10.5.txt"],
			["include_str file ../gen/j2.txt"],
			["include_str file ../gen/k007.txt"],
			["include_str file ../gen/l10e10.txt"],
		]);
		const binary = 'const M: &str = include_str!(concat!("../gen/m", 0b1f32, ".txt"));';
		expect(read(binary)).toEqual(["include-argument"]);
	});

	it("mutation: from a copy that joins a number piece as written, each include names a file rustc doesn't read", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: 'const number = item.kind === "number" ? concatNumber(item) : null;',
				to: 'const number = item.kind === "number" ? item.text : null;',
			},
		]);
		const copied = (row: string): string[] =>
			copy.readRust(row).includes.map((item) => `${item.macro} ${item.from} ${item.value}`);
		expect([...NUMBERED, ...FLOATED].map(copied)).toEqual([
			["include_str file ../gen/a0x1.txt"],
			["include_str file ../gen/b1u8.txt"],
			["include_str file ../gen/c1_0.txt"],
			["include_str file ../gen/d007.txt"],
			["include_str file ../gen/e-0x3.txt"],
			["include_bytes file ../gen/f0b1_1.bin"],
			["include manifest /gen/g0o7.rs"],
			["include out-dir /h2usize.rs"],
			["include_str file ../gen/n18446744073709551615u64.txt"],
			["include_str file ../gen/i1_0.5.txt"],
			["include_str file ../gen/j2f32.txt"],
			["include_str file ../gen/k007_f64.txt"],
			["include_str file ../gen/l1_0e1_0.txt"],
		]);
	});

	it("mutation: from a copy that prints an integer piece through a JavaScript number, the one above 2^53 names a file rustc doesn't read", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "BigInt(integer[1]).toString()",
				to: "String(Number(integer[1]))",
			},
		]);
		const row = NUMBERED.at(-1) ?? "";
		expect(read(row)).toEqual(["include_str file ../gen/n18446744073709551615.txt"]);
		expect(copy.readRust(row).includes.map((item) => item.value)).toEqual([
			"../gen/n18446744073709552000.txt",
		]);
	});

	it("marks every other include argument unsupported: a constant, a macro call, stringify!, another env!, option_env! and two arguments", () => {
		const rows = [
			"const A: &str = include_str!(PATH);",
			'const B: &str = include_str!(my_path!("x"));',
			"const C: &str = include_str!(stringify!(x.txt));",
			'const D: &str = include_str!(concat!(env!("HOME"), "/x.txt"));',
			'const E: &str = include_str!(concat!(option_env!("OUT_DIR"), "/x.txt"));',
			'const F: &str = include_str!(concat!(env!("OUT_DIR"), env!("X")));',
			'const G: &str = include_str!("a.txt", "b.txt");',
			"const H: &str = include_str!();",
			'const I: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "x.txt"));',
			'const J: &str = include_str!(concat!("x/", env!("OUT_DIR")));',
			'const K: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR", "m"), "/x.txt"));',
			'include!(concat!(env!("OUT_DIR")));',
			'include!(concat!("frag", ".rs"), "second");',
			'const L: &str = include_str!(concat!("data", ".txt"), "second");',
		];
		expect(rows.map((row) => readRust(row).unsupported)).toEqual(
			rows.map(() => ["include-argument"]),
		);
		expect(rows.map((row) => readRust(row).includes)).toEqual(rows.map(() => []));
	});

	it("mutation: from a copy without the unsupported branch, an include of a constant reads as nothing", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: 'if (argument === null) unsupported.push("include-argument");',
				to: "if (argument === null) return;",
			},
		]);
		const text = "const T: &str = include_str!(PATH);";
		expect(readRust(text).unsupported).toEqual(["include-argument"]);
		const read = copy.readRust(text);
		expect([read.includes, read.unsupported]).toEqual([[], []]);
	});

	it("mutation: from a copy that reads a concat! first argument whatever follows it, the include of a second argument's file reads as the concat!'s", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "if (group < 0 || closeOf(tree, group) !== last - 1) return null;",
				to: "if (group < 0) return null;",
			},
		]);
		const text = 'include!(concat!("frag", ".rs"), "second");';
		const read = copy.readRust(text);
		expect([read.includes, read.unsupported]).toEqual([
			[{ macro: "include", from: "file", value: "frag.rs" }],
			[],
		]);
	});
});

describe("forms that name a file where this reader can't place it", () => {
	const marks = (text: string): readonly string[] => readRust(text).unsupported;

	it("marks a mod, mod $name, #[path] or include in a macro_rules! or macro body unsupported", () => {
		const rows = [
			"macro_rules! mods { ($n:ident) => { mod $n; }; }",
			"macro_rules! m { () => { mod fixed; }; }",
			'macro_rules! m { () => { #[path = "x.rs"] mod x {} }; }',
			'macro_rules! m { () => { #[cfg_attr(unix, path = "x.rs")] mod x {} }; }',
			'macro_rules! m { () => { const T: &str = include_str!("t.txt"); }; }',
			"macro_rules! m { ($p:expr) => { include!($p); }; }",
			"macro m($n:ident) { mod $n; }",
			'macro m { () => { include!("x.rs"); } }',
		];
		expect(rows.map(marks)).toEqual(rows.map(() => ["macro-definition"]));
		const passed = 'macro_rules! m { ($(#[$a:meta])*) => { $(#[$a])* fn f() -> &str { "x" } }; }';
		expect(marks(passed)).toEqual([]);
	});

	it("marks a file module in a block or a macro call's arguments, an inner #![path] and a #[path] value it can't read unsupported", () => {
		const rows: readonly (readonly [string, string])[] = [
			["fn f() {\n    mod in_fn;\n}", "nested-module"],
			["const C: () = {\n    mod in_const;\n};", "nested-module"],
			["impl S {\n    fn f() {\n        mod deep;\n    }\n}", "nested-module"],
			["cfg_if::cfg_if! {\n    if #[cfg(unix)] {\n        mod unix;\n    }\n}", "nested-module"],
			["fn f() {\n    mod inline {\n        mod below;\n    }\n}", "nested-module"],
			['#![path = "x"]', "path-attribute"],
			['mod m {\n    #![path = "x"]\n}', "path-attribute"],
			['#![cfg_attr(unix, path = "x")]', "path-attribute"],
			["#[path = P]\nmod m;", "path-attribute"],
			['#[cfg_attr(unix, path = concat!("a", B))]\nmod m;', "path-attribute"],
			["#[path]\nmod m;", "path-attribute"],
		];
		expect(rows.map(([text]) => marks(text))).toEqual(rows.map(([, mark]) => [mark]));
		expect(["fn f() {\n    mod in_fn {}\n}", "mod outer {\n    mod inner;\n}"].map(marks)).toEqual([
			[],
			[],
		]);
	});

	it("marks a renamed include or cfg macro and a debugger visualizer unsupported", () => {
		const rows: readonly (readonly [string, string])[] = [
			["use std::include_str as read;", "renamed-macro"],
			["use std::{include as inc, vec};", "renamed-macro"],
			["pub use core::cfg as condition;", "renamed-macro"],
			["use std::cfg_select as pick;", "renamed-macro"],
			['#![debugger_visualizer(natvis_file = "x.natvis")]', "path-attribute"],
			['#![debugger_visualizer(gdb_script_file = "x.py")]', "path-attribute"],
			['#![cfg_attr(windows, debugger_visualizer(natvis_file = "x.natvis"))]', "path-attribute"],
		];
		expect(rows.map(([text]) => marks(text))).toEqual(rows.map(([, mark]) => [mark]));
		expect(["use std::include_str;", "use std::include_str as include_str;"].map(marks)).toEqual([
			[],
			[],
		]);
	});

	// Macros defined, or imported by a use item, under a name this reader takes for rustc's own; and
	// imports of std's, core's and alloc's own macros, and such names elsewhere, which leave rustc's
	// in place.
	const SHADOWED = [
		'macro_rules! concat { ($($t:tt)*) => { "../gen/x.txt" }; }',
		'macro_rules! env { ($e:literal) => { ".." }; }',
		"macro_rules! r#option_env { () => {}; }",
		'macro_rules! wrap { () => { macro_rules! include_str { ($p:expr) => { "" }; } }; }',
		'macro concat($($t:tt)*) { "../gen/x.txt" }',
		"use redirect as concat;",
		"use std::env::var as env;",
		"use other::concat;",
		"use crate::macros::{cfg, other};",
		"pub use self::option_env;",
		"use ::other::include;",
		"use $crate::concat;",
		'macro_rules! println { ($a:literal, $b:literal) => { std::println!("{}{}", $a, $b) }; }',
		"macro_rules! write { ($($t:tt)*) => {}; }",
		"macro_rules! format_args { ($($t:tt)*) => {}; }",
		"use other::println;",
		"use other::concat as concat;",
		"use other::{fs, concat};",
	];
	const LEFT = [
		"use alloc::format;",
		"use std::{env, fs, thread};",
		"use std::{\n    env,\n    fs,\n};",
		"use ::core::concat;",
		"use std::concat as concat;",
		"use std::env::{self, var};",
		"use std::{io::{self, Read}, env};",
		"fn env() {}\nconst C: () = {\n    let concat = 1;\n};",
		"macro_rules! concatenate { () => {}; }",
		"fn f() -> impl Sized + use<> {\n    let env = 1;\n    env\n}",
	];

	it("marks a macro defined or imported under a name this reader takes for rustc's own, and leaves std's, core's and alloc's own alone", () => {
		expect(SHADOWED.map(marks)).toEqual(SHADOWED.map(() => ["shadowed-macro"]));
		expect(LEFT.map(marks)).toEqual(LEFT.map(() => []));
	});

	// Each form's own line, and the rows only it marks.
	const SHADOW_FORMS: readonly (readonly [string, string, readonly number[]])[] = [
		[
			"a macro_rules! name",
			'if (rules && trusted(tree.tokens[at + 2])) unsupported.push("shadowed-macro");',
			[0, 1, 2, 3, 12, 13, 14],
		],
		[
			"a macro item's name",
			'if (trusted(tree.tokens[defined])) unsupported.push("shadowed-macro");',
			[4],
		],
		["an alias", 'if (!same) unsupported.push("shadowed-macro");', [5, 6, 16]],
		[
			"an import from another path",
			'if (!own(usePath(tree, at, name))) unsupported.push("shadowed-macro");',
			[7, 8, 9, 10, 11, 15, 17],
		],
	];

	it.each(SHADOW_FORMS)(
		"mutation: from a copy that reads no macro bound to such a name by %s, that form passes",
		async (_label, from, rows) => {
			const copy = await copyWith([{ file: READER_FILE, from, to: "" }]);
			for (const row of rows) {
				const text = SHADOWED[row] ?? "";
				expect([text, marks(text)]).toEqual([text, ["shadowed-macro"]]);
				expect([text, copy.readRust(text).unsupported]).toEqual([text, []]);
			}
		},
	);

	it("mutation: from a copy that trusts no print or format macro by name, those a crate defines or imports pass", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: ', "option_env", ...FORMATS, ...WRITES]);',
				to: ', "option_env"]);',
			},
		]);
		const prints = SHADOWED.slice(12, 16);
		expect(prints.map(marks)).toEqual(prints.map(() => ["shadowed-macro"]));
		expect(prints.map((text) => copy.readRust(text).unsupported)).toEqual(prints.map(() => []));
	});

	it("mutation: from a copy that takes no alloc path for alloc's own, the import of alloc's format! is marked", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: 'const OWN_CRATES = new Set(["std", "core", "alloc"]);',
				to: 'const OWN_CRATES = new Set(["std", "core"]);',
			},
		]);
		expect(marks("use alloc::format;")).toEqual([]);
		expect(copy.readRust("use alloc::format;").unsupported).toEqual(["shadowed-macro"]);
	});

	it("mutation: from a copy that leaves every alias to the name it imports alone, the alias from another path passes", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "const same = imported?.text === bound?.text && own(usePath(tree, at, name - 2));",
				to: "const same = imported?.text === bound?.text;",
			},
		]);
		const text = "use other::concat as concat;";
		expect(marks(text)).toEqual(["shadowed-macro"]);
		expect(copy.readRust(text).unsupported).toEqual([]);
		expect(copy.readRust("use other::concat as include;").unsupported).toEqual(["shadowed-macro"]);
	});

	it("mutation: from a copy that takes no name closing a use group for an import, the one from another path passes", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: '|| isPunct(next, ",") || next?.kind === "close") {',
				to: '|| isPunct(next, ",")) {',
			},
		]);
		const text = "use other::{fs, concat};";
		expect(marks(text)).toEqual(["shadowed-macro"]);
		expect(copy.readRust(text).unsupported).toEqual([]);
		expect(copy.readRust("use other::{concat, fs};").unsupported).toEqual(["shadowed-macro"]);
	});

	// Macro definitions whose name this reader can't read: a name that isn't an identifier, and a
	// definition a macro makes, in its call's arguments or its own definition, under the name its
	// caller gives; and #[macro_use] on an extern crate, plain, with a list or inside cfg_attr, or in a
	// macro call's arguments, where a macro may put it on one, and on one with a visibility's group.
	const UNNAMED = [
		"macro_rules! $n { () => {} }",
		"macro_rules! { () => {} }",
		"macro $n() {}",
		"make! { macro_rules! joined { () => {} } }",
		"macro_rules! outer { () => { macro_rules! inner { () => {} } }; }",
		'mod core {\n    macro_rules! make {\n        ($n:ident) => {\n            macro_rules! $n { ("a", "b") => { "../gen/x.txt" }; }\n            pub(crate) use $n;\n        };\n    }\n    make!(concat);\n}\nuse core::concat;',
		"#[macro_use]\nextern crate other;",
		"#[macro_use(concat)]\n#[allow(unused)]\npub extern crate other;",
		"#[cfg_attr(unix, macro_use)]\nextern crate other;",
		"put!(#[macro_use]);",
		"#[macro_use]\npub(crate) extern crate other;",
		"#[macro_use]\npub(in crate) extern crate other;",
	];
	// The same words where they bind no macro from elsewhere.
	const NAMED = [
		"#[macro_use]\nmod macros;",
		"extern crate other;",
		"macro_rules! joined { () => {} }\nmake!(joined);",
		"#[macro_use]\nfn f() {}",
	];

	it("marks a macro definition whose name it can't read, and #[macro_use] on an extern crate or where a macro may put it on one", () => {
		expect(UNNAMED.map(marks)).toEqual(UNNAMED.map(() => ["shadowed-macro"]));
		expect(NAMED.map(marks)).toEqual(NAMED.map(() => []));
	});

	// Each check's change, and the rows only it marks.
	const UNNAMED_FORMS: readonly (readonly [string, string, string, readonly number[]])[] = [
		[
			"takes any name for an identifier",
			'(tree.tokens[named]?.kind !== "ident" || made(at))',
			"made(at)",
			[0, 1, 2],
		],
		[
			"reads a definition a macro makes as written there",
			'(tree.tokens[named]?.kind !== "ident" || made(at))',
			'(tree.tokens[named]?.kind !== "ident")',
			[3, 4],
		],
		[
			"reads no #[macro_use]",
			'imports ||= isName(tree.tokens[name], "macro_use");',
			"",
			[6, 7, 8, 9, 10, 11],
		],
		[
			"reads #[macro_use] only on an extern crate",
			"if (imports && (made(at) || externCrate(",
			"if (imports && (externCrate(",
			[9],
		],
		[
			"reads no visibility's group before an extern crate",
			'if (isOpen(tree.tokens[at], "(")) at = closeOf(tree, at) + 1;',
			"",
			[10, 11],
		],
	];

	it.each(UNNAMED_FORMS)(
		"mutation: from a copy that %s, the rows only that check marks pass",
		async (_label, from, to, rows) => {
			const copy = await copyWith([{ file: READER_FILE, from, to }]);
			for (const row of rows) {
				const text = UNNAMED[row] ?? "";
				expect([text, marks(text)]).toEqual([text, ["shadowed-macro"]]);
				expect([text, copy.readRust(text).unsupported]).toEqual([text, []]);
			}
		},
	);

	it("mutation: from a copy that marks nothing in macro bodies, mods!(hidden) passes", async () => {
		const copy = await copyWith([
			{ file: READER_FILE, from: 'if (!inline) unsupported.push("macro-definition");', to: "" },
		]);
		const text = "macro_rules! mods { ($n:ident) => { mod $n; }; }\nmods!(hidden);\n";
		expect(marks(text)).toEqual(["macro-definition"]);
		expect(copy.readRust(text).unsupported).toEqual([]);
	});

	it("mutation: from a copy that reads modules in blocks and macro arguments as top-level ones, the fn-body module passes", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "const level = group < 0 || enclosing.at(-1)?.open === group;",
				to: "const level = true;",
			},
		]);
		const text = "fn f() {\n    mod hidden;\n}\n";
		expect(marks(text)).toEqual(["nested-module"]);
		expect(copy.readRust(text).unsupported).toEqual([]);
	});

	it("mutation: from a copy that ignores use trees, the renamed include passes", async () => {
		const copy = await copyWith([
			{ file: READER_FILE, from: "renames(tree, unsupported);", to: "" },
		]);
		const text = 'use std::include_str as read;\nconst T: &str = read!("t.txt");\n';
		expect(marks(text)).toEqual(["renamed-macro"]);
		expect(copy.readRust(text).unsupported).toEqual([]);
	});
});

describe("attributes a macro's definition builds", () => {
	const marks = (text: string): readonly string[] => readRust(text).unsupported;
	// Attributes a macro's definition builds from its arguments: a path a meta argument gives, at the
	// top, inside cfg_attr and inside unsafe(…), in macro_rules! and in a macro item; a path and a value
	// two arguments give; and $crate's path.
	const PATHS = [
		"macro_rules! documented { ($m:meta, $i:item) => { #[$m] $i }; }",
		"macro_rules! documented { ($m:meta) => { #[$m] pub fn f() {} }; }",
		"macro_rules! documented { ($m:meta) => { #[cfg_attr(all(), $m)] pub fn f() {} }; }",
		"macro_rules! documented { ($m:meta) => { #[unsafe($m)] pub fn f() {} }; }",
		"macro_rules! put { ($m:meta) => { #[$m] pub mod x {} }; }",
		"macro documented($m:meta) { #[$m] pub fn f() {} }",
		"macro_rules! documented { ($a:ident $b:literal $i:item) => { #[$a = $b] $i }; }",
		"macro_rules! m { () => { #[$crate::x] pub fn f() {} }; }",
	];
	// Doc attributes it builds otherwise than doc = and a literal: an = and a value two arguments give,
	// inside cfg_attr too, doc(hidden) and a bare doc.
	const DOCS = [
		"macro_rules! documented { ($e:tt $l:literal $i:item) => { #[doc $e $l] $i }; }",
		"macro_rules! m { ($e:tt) => { #[cfg_attr(docsrs, doc $e)] pub fn f() {} }; }",
		"macro_rules! m { () => { #[doc(hidden)] pub fn f() {} }; }",
		"macro_rules! m { () => { #[doc] pub fn f() {} }; }",
	];
	// What a macro's call writes as attributes, which these checks read at the call: a lone
	// metavariable a matcher captures as #[$name:meta], at the top and inside cfg_attr; attributes
	// written out in full; and doc(hidden) outside a macro.
	const LEFT = [
		"macro_rules! s { ($(#[$attribute:meta])* $name:ident) => { $(#[$attribute])* pub struct $name; }; }",
		"macro_rules! s { ($(#[$attribute:meta])* $name:ident) => { $(#[cfg_attr(unix, $attribute)])* pub struct $name; }; }",
		'macro_rules! m { () => { #[doc = "plain"] #[inline] #[derive(Debug)] pub struct S; }; }',
		"#[doc(hidden)]\npub fn f() {}",
	];

	it("marks an attribute whose path a metavariable gives in a macro's definition macro-definition, and a doc attribute it builds otherwise than doc = and a literal doc-value, and leaves a captured #[$name:meta] alone", () => {
		expect(PATHS.map(marks)).toEqual(PATHS.map(() => ["macro-definition"]));
		expect(DOCS.map(marks)).toEqual(DOCS.map(() => ["doc-value"]));
		expect(LEFT.map(marks)).toEqual(LEFT.map(() => []));
		// A capture of another fragment isn't the attribute a call writes: the matcher's and the
		// transcriber's attributes are both refused.
		const tt = "macro_rules! s { ($(#[$a:tt])* $name:ident) => { $(#[$a])* pub struct $name; }; }";
		expect(marks(tt)).toEqual(["macro-definition", "macro-definition"]);
	});

	it("mutation: from a copy that reads no metavariable path, the attributes its arguments give pass", async () => {
		const copy = await copyWith([
			{ file: READER_FILE, from: 'if (isPunct(tree.tokens[at], "$")) {', to: "if (false) {" },
		]);
		expect(PATHS.map((text) => copy.readRust(text).unsupported)).toEqual(PATHS.map(() => []));
	});

	it("mutation: from a copy that reads no doc path in a macro's definition, the doc attributes it builds pass", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: 'else if (isName(tree.tokens[at], "doc") && !isPunct(tree.tokens[at + 1], "="))',
				to: "else if (false)",
			},
		]);
		expect(DOCS.map((text) => copy.readRust(text).unsupported)).toEqual(DOCS.map(() => []));
	});

	// A meta argument's path in an arm whose own matcher doesn't capture it, though another's does: in a
	// second macro, a second arm, a macro inside the transcriber, and a macro item's second arm; and the
	// capture a macro item's one arm makes, which is its own.
	const ARMS = [
		"macro_rules! s { ($(#[$m:meta])* $name:ident) => { $(#[$m])* pub struct $name; }; }\nmacro_rules! documented { ($m:meta) => { #[$m] pub fn f() {} }; }",
		"macro_rules! s {\n    ($(#[$m:meta])* $name:ident) => { $(#[$m])* pub struct $name; };\n    ($m:meta) => { #[$m] pub fn f() {} };\n}",
		"macro_rules! outer { ($(#[$m:meta])*) => { macro_rules! inner { ($m:meta) => { #[$m] pub fn f() {} }; } }; }",
		"macro s { ($(#[$m:meta])*) => { $(#[$m])* pub fn f() {} }, ($m:meta) => { #[$m] pub fn g() {} } }",
	];
	// The macro inside a transcriber is one a macro makes, which marks the source too.
	const MADE_IN_ARMS = [[], [], ["shadowed-macro"], []];

	it("takes a #[$name:meta] capture only for the arm whose matcher makes it", () => {
		expect(ARMS.map(marks)).toEqual(MADE_IN_ARMS.map((made) => [...made, "macro-definition"]));
		expect(marks("macro s($(#[$m:meta])* $name:ident) { $(#[$m])* pub struct $name; }")).toEqual(
			[],
		);
	});

	it("mutation: from a copy that takes a capture from any arm, the paths other arms' captures name pass", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "capture.name === name && holds(arm.matcher, capture.at)",
				to: "capture.name === name",
			},
		]);
		expect(ARMS.map((text) => copy.readRust(text).unsupported)).toEqual(MADE_IN_ARMS);
	});

	it("mutation: from a copy that leaves every lone metavariable path alone, a meta argument's path passes", async () => {
		const copy = await copyWith([
			{ file: READER_FILE, from: "captured(name.text, at)", to: "true" },
		]);
		expect(PATHS.slice(0, 6).map((text) => copy.readRust(text).unsupported)).toEqual(
			PATHS.slice(0, 6).map(() => []),
		);
	});
});

describe("the debugger_visualizer word", () => {
	const marks = (text: string): readonly string[] => readRust(text).unsupported;
	// A debugger visualizer a macro may build from the word: in a call's arguments, in a definition,
	// with its group from the call, and the word as any other name.
	const WORDS = [
		'put!(debugger_visualizer(gdb_script_file = "vis.py"));',
		'macro_rules! put { () => { #[debugger_visualizer(natvis_file = "x.natvis")] pub mod x {} }; }',
		'macro_rules! put { ($a:tt) => { #[debugger_visualizer $a] pub mod x {} }; }\nput!((natvis_file = "x.natvis"));',
		"pub fn debugger_visualizer() {}",
		"use r#debugger_visualizer as v;",
	];
	// The word in doc text, which these checks don't read as code: rustdoc compiles it in a doc test,
	// past a group prose opens too, so the doc-test refusal takes it.
	const DOC_WORDS = [
		[
			"/// ~~~",
			"/// ~~~",
			"/// A pub( in prose.",
			"/// - ~~~",
			"///   ~~~",
			"///   ~~~",
			"///      ~~~",
			"///   ~~~",
			'///   #[debugger_visualizer(gdb_script_file = "vis.py")]',
			"///   mod x {}",
			"///   ~~~",
			"///   ~~~",
			"/// A ) in prose.",
			"pub fn f() {}",
		].join("\n"),
		[
			`/// ~~~${String.fromCharCode(0x2028)}`,
			"/// Use pub(",
			"/// ~~~",
			"/// ~~~",
			'/// #[debugger_visualizer(natvis_file = "secret.natvis")]',
			"/// mod m {}",
			"/// ~~~",
			"/// )",
			"/// ~~~",
			"pub fn f() {}",
		].join("\n"),
	];

	it("marks the word wherever it is in code, as a macro may build the attribute from it, and leaves it alone in a string or a comment", () => {
		expect(WORDS.map(marks)).toEqual(WORDS.map(() => ["path-attribute"]));
		const built =
			'macro_rules! put { ($m:meta) => { #[$m] pub mod x {} }; }\nput!(debugger_visualizer(gdb_script_file = "vis.py"));';
		expect(marks(built)).toEqual(["path-attribute", "macro-definition"]);
		const plain =
			'const S: &str = "debugger_visualizer";\n// debugger_visualizer\n/// debugger_visualizer\nfn f() {}';
		expect(marks(plain)).toEqual([]);
		expect(DOC_WORDS.map(marks)).toEqual(DOC_WORDS.map(() => ["doc-test"]));
	});

	it("mutation: from a copy that marks the word only as an attribute's name, the call's argument, the function and the import pass", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: 'if (tree.tokens.some((item) => isName(item, "debugger_visualizer"))) {',
				to: 'if (tree.tokens.some((item, at) => isName(item, "debugger_visualizer") && isOpen(tree.tokens[at - 1], "["))) {',
			},
		]);
		const named = [WORDS[0] ?? "", WORDS[3] ?? "", WORDS[4] ?? ""];
		expect(named.map((text) => copy.readRust(text).unsupported)).toEqual([[], [], []]);
	});

	it("mutation: from a copy without the doc-test mark, the word in doc text passes", async () => {
		const copy = await copyWith([
			{ file: READER_FILE, from: 'if (test) unsupported.push("doc-test");', to: "" },
		]);
		expect(DOC_WORDS.map((text) => copy.readRust(text).unsupported)).toEqual([[], []]);
	});
});

describe("text rustc would refuse", () => {
	it("reads as far as it goes without failing", () => {
		const broken = `let a = "open\nmod x;\n#[cfg(feature = "reserved"\nfn f(' ' ${bs}`;
		expect(() => readRust(broken)).not.toThrow();
		expect(strings(`#!/usr/bin/env run-cargo-script\nlet a = "after";`)).toEqual(["after"]);
		expect(cfgNames("#![cfg(reserved)]\nfn main() {}")).toEqual(["reserved"]);
		const bom = String.fromCharCode(0xfeff);
		expect(cfgNames(`${bom}#![cfg(reserved)]`)).toEqual(["reserved"]);
	});
});

describe("blanks, and characters that start no token", () => {
	const char = (code: number): string => String.fromCharCode(code);
	const fence = "```";
	// The blanks rustc reads that JavaScript's \s doesn't, and the line and paragraph separators.
	const BLANKS: readonly (readonly [string, number])[] = [
		["a next-line character", 0x85],
		["a left-to-right mark", 0x200e],
		["a right-to-left mark", 0x200f],
		["a line separator", 0x2028],
		["a paragraph separator", 0x2029],
	];

	it.each(BLANKS)(
		"reads %s as a blank, as rustc does, after mod, include!, include_str!, cfg, cfg! and doc",
		(_label, code) => {
			const c = char(code);
			const text = [
				`mod${c}evil;`,
				`#[cfg${c}(on)]`,
				"fn f() {}",
				`include${c}!("x.rs");`,
				`const T: &str = include_str${c}!("t.txt");`,
				`fn g() -> bool { cfg${c}!(off) }`,
				`#[doc${c}= "${fence}${bs}ncfg!(in_doc);${bs}n${fence}"]`,
				"fn h() {}",
			].join("\n");
			const reading = readRust(text);
			expect(described(reading.mods)).toEqual(["evil file in [] at []"]);
			expect(reading.cfgNames).toEqual(["on", "off"]);
			expect(reading.includes.map((item) => `${item.macro} ${item.value}`)).toEqual([
				"include x.rs",
				"include_str t.txt",
			]);
			// The doc attribute past the blank holds a doc test.
			expect(reading.unsupported).toEqual(["doc-test"]);
		},
	);

	it.each(BLANKS)(
		"reads %s as a blank on each side of #[path]'s words, and ends no string or comment at it",
		(_label, code) => {
			const c = char(code);
			const attribute = readRust(`#[${c}path${c}=${c}"x.rs"${c}]\nmod m;`);
			expect(described(attribute.mods)).toEqual(["m file in [] at [x.rs]"]);
			expect(attribute.unsupported).toEqual([]);
			const text = `const S: &str = "${c}mod s;";\n// ${c}mod l;\n/* ${c}mod b; */\nmod m;`;
			const inside = readRust(text);
			expect(described(inside.mods)).toEqual(["m file in [] at []"]);
			expect(inside.strings).toEqual([`${c}mod s;`]);
			expect(inside.unsupported).toEqual([]);
		},
	);

	it.each(BLANKS)(
		"mutation: from a copy that takes %s for no blank, mod, #[path] and include! past it name nothing",
		async (_label, code) => {
			const table = "0x20, 0x85, 0x200e, 0x200f, 0x2028, 0x2029,";
			const to = table.replace(` 0x${code.toString(16)},`, "");
			const copy = await copyWith([{ file: READER_FILE, from: table, to }]);
			const c = char(code);
			const text = `mod${c}evil;\n#[path${c}= "x.rs"]\nmod m;\ninclude${c}!("y.rs");`;
			const named = (read: typeof readRust): string[] => {
				const { mods, includes } = read(text);
				return [...described(mods), ...includes.map(({ value }) => `include ${value}`)];
			};
			expect(named(readRust)).toEqual([
				"evil file in [] at []",
				"m file in [] at [x.rs]",
				"include y.rs",
			]);
			expect(named(copy.readRust)).toEqual(["m file in [] at []"]);
		},
	);

	// Blanks to JavaScript that rustc reports as unknown tokens and reads past: a no-break space, an
	// ideographic space and a byte order mark past the start; and a backslash, a backtick and a
	// fullwidth semicolon, which rustc takes for a semicolon once it has reported it.
	const STRAYS: readonly (readonly [string, string])[] = [
		["a no-break space", `mod${char(0xa0)}evil;`],
		["an ideographic space", `mod evil${char(0x3000)};`],
		["a byte order mark past the start", `fn f() {}${char(0xfeff)}`],
		["a backslash", `const A: u8 = 1 ${bs} 2;`],
		["a backtick", "const A: u8 = `1`;"],
		["a fullwidth semicolon", `mod evil${char(0xff1b)}`],
	];

	it.each(STRAYS)("marks %s outside a literal or comment unsupported", (_label, text) => {
		expect(readRust(text).unsupported).toEqual(["unknown-token"]);
	});

	it("leaves such a character alone in a string, a char literal or a comment", () => {
		const nbsp = char(0xa0);
		const rows = [
			`const S: &str = "${nbsp}${bs}${bs}";`,
			`const C: char = '${nbsp}';`,
			`const B: char = '${bs}${bs}';`,
			`// ${nbsp}\nfn f() {}`,
			`/* ${bs} \` */`,
		];
		expect(rows.map((row) => readRust(row).unsupported)).toEqual(rows.map(() => []));
	});

	it("mutation: from a copy that reads blanks as JavaScript does, a module after a left-to-right mark names nothing", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "const isBlank = (char: string): boolean => BLANKS.has(char.charCodeAt(0));",
				to: "const isBlank = (char: string): boolean => /^\\s$/u.test(char);",
			},
		]);
		const text = `mod${char(0x200e)}evil;`;
		expect(described(readRust(text).mods)).toEqual(["evil file in [] at []"]);
		expect(copy.readRust(text).mods).toEqual([]);
	});

	it("mutation: from a copy that takes any other character for a token of its own, a no-break space marks nothing", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: 'PUNCTUATION.has(char) ? delimiter(char) : "unknown"',
				to: "delimiter(char)",
			},
		]);
		const text = `mod${char(0xa0)}evil;`;
		expect(readRust(text).unsupported).toEqual(["unknown-token"]);
		expect(copy.readRust(text).unsupported).toEqual([]);
	});
});

describe("forms rustc reads otherwise, or by the crate's edition", () => {
	const marks = (text: string): readonly string[] => readRust(text).unsupported;
	const BOM = String.fromCharCode(0xfeff);
	// Each form's rows: a #! first line that isn't an inner attribute, which rustc skips as a shebang
	// whatever follows its #!, a doc comment and a comment before [ among them; a frontmatter fence
	// past blanks or a shebang line, which rustc skips to its closing fence; and a C string, which
	// rustc reads as one from edition 2021 on and as a name and a string before that. Each row's
	// double quotes pair up, so no string this reader reads runs to the text's end.
	const SHEBANGS = [
		"#!/usr/bin/env run-it\nmod hidden;",
		'#!/** */[doc = r#"\nmod hidden;\npub const X: &str = include_str!("../gen/x.txt");\n// "#]',
		"#! // a comment\n[allow(unused)]\nmod hidden;",
		`${BOM}#!x\nmod hidden;`,
	];
	const FRONTMATTERS = [
		'---\nx = "\n---\nmod hidden;\ncompile_error!(include_str!("../gen/x.txt"));\n// "',
		"\n  ---cargo\n[package]\n---\nmod hidden;",
		`${BOM}---\nx = 1\n---\nmod hidden;`,
	];
	const C_STRINGS = [
		'macro_rules! eat { ($($t:tt)*) => {}; }\neat!(cr#" ");\nmod hidden;\n// "#);',
		'const C: &core::ffi::CStr = c"x";',
		'const C: &core::ffi::CStr = cr"x";',
	];
	// The forms these checks read as rustc does: an inner attribute after #! and blanks, dashes
	// past the start, and byte and raw strings.
	const READ = [
		"#![allow(unused)]\nmod m;",
		"#!\n[allow(unused)]\nmod m;",
		`${BOM}#! [allow(unused)]`,
		"// ---\nmod m;",
		"fn f() -> i32 {\n    1 - --2\n}",
		'const B: &[u8] = b"x";\nconst R: &str = r#"x"#;\nconst BR: &[u8] = br"x";',
	];

	it("marks a #! first line that isn't an inner attribute, a frontmatter fence and a C string lexical-form, and leaves the forms it reads as rustc does alone", () => {
		for (const rows of [SHEBANGS, FRONTMATTERS, C_STRINGS]) {
			expect(rows.map(marks)).toEqual(rows.map(() => ["lexical-form"]));
		}
		expect(READ.map(marks)).toEqual(READ.map(() => []));
	});

	const LEXICAL_FORMS: readonly (readonly [string, string, readonly string[]])[] = [
		["a #! first line", 'if (shebangLine(text)) unsupported.push("lexical-form");', SHEBANGS],
		[
			"a frontmatter fence",
			'if (frontmatter(text)) unsupported.push("lexical-form");',
			FRONTMATTERS,
		],
		[
			"a C string",
			'if (tree.tokens.some(({ cString }) => cString === true)) unsupported.push("lexical-form");',
			C_STRINGS,
		],
	];

	it.each(LEXICAL_FORMS)(
		"mutation: from a copy that reads %s as this reader reads it, its rows pass",
		async (_label, from, rows) => {
			const copy = await copyWith([{ file: READER_FILE, from, to: "" }]);
			expect(rows.map((text) => copy.readRust(text).unsupported)).toEqual(rows.map(() => []));
		},
	);

	it("mutation: from a copy that marks no #! line, a frontmatter fence past a shebang line is still marked, and from one that also looks for it at the text's start alone, it passes", async () => {
		const text = "#!/usr/bin/env run-it\n\n-----\n-----\nmod hidden;";
		const shebang = {
			file: READER_FILE,
			from: 'if (shebangLine(text)) unsupported.push("lexical-form");',
			to: "",
		};
		const fence = await copyWith([shebang]);
		const start = await copyWith([
			shebang,
			{ file: READER_FILE, from: "if (shebangLine(text)) at = lineEnd(text, at);", to: "" },
		]);
		expect(marks(text)).toEqual(["lexical-form", "lexical-form"]);
		expect(fence.readRust(text).unsupported).toEqual(["lexical-form"]);
		expect(start.readRust(text).unsupported).toEqual([]);
	});

	// rustc reads a quote that starts no lifetime as a char literal up to the next quote, whatever it
	// holds, and goes on past the error: so a double quote inside one opens no string for it, while
	// this reader would read one to the next double quote. The rows: a char literal of two code points
	// holding a double quote, its first a dash or a blank; b' with a letter or a double quote first;
	// a lifetime a quote follows ('ab'); an escaped char literal whose sixteenth character is an
	// escaped quote; and a string and a raw string that run to the text's end, where rustc stops.
	const EAT = "macro_rules! eat { ($($t:tt)*) => {}; }\n";
	const QUOTES = [
		`const _: char = '-"'; mod hidden; // "`,
		`const _: char = ' "'; mod hidden; // "`,
		`${EAT}eat!(b'a"'); mod hidden; // "`,
		`${EAT}eat!(b'"a'); mod hidden; // "`,
		`${EAT}eat!('ab'x'-"'); mod hidden; // "`,
		`${EAT}eat!('${bs}a${bs}a${bs}a${bs}a${bs}a${bs}ax${bs}'-"'); mod hidden; // "`,
		'const S: &str = "x;\nmod hidden;',
		'const S: &str = r#"x";\nmod hidden;',
	];
	// Quotes this reader reads as rustc does: lifetimes and labels, char and byte literals, escaped
	// ones among them, and byte ranges.
	const QUOTES_READ = [
		"fn f<'a>(x: &'a str) -> &'static str { 'outer: loop { break 'outer x; } }",
		`const C: [char; 6] = ['a', '${bs}'', '"', '${bs}u{41}', '${bs}u{10_FFFF}', '${bs}n'];`,
		`fn f(c: char, b: u8) -> bool { matches!(c, 'a'..='z') && (b'0'..=b'9').contains(&b) && b != b'${bs}'' }`,
		"fn f<'r#a>(x: &'r#a str) -> &'r#a str { x }",
	];

	it("marks a quote rustc reads as a char literal's start where this reader reads none, and a literal that runs to the text's end, lexical-form", () => {
		expect(QUOTES.map(marks)).toEqual(
			QUOTES.map((_text, row) =>
				row === 5 ? ["unknown-token", "lexical-form"] : ["lexical-form"],
			),
		);
		expect(QUOTES_READ.map(marks)).toEqual(QUOTES_READ.map(() => []));
	});

	// Each rule's change, and the rows only it marks.
	const QUOTE_RULES: readonly (readonly [string, readonly LibraryChange[], readonly number[]])[] = [
		[
			"reads a lone quote",
			[
				{
					file: READER_FILE,
					from: `tokens.push(misreadIf(token("punct", "'"), true));`,
					to: `tokens.push(token("punct", "'"));`,
				},
			],
			[0, 1, 3],
		],
		[
			"reads a lifetime a quote follows",
			[{ file: READER_FILE, from: `byte || text.charAt(end) === "'"`, to: "byte" }],
			[4],
		],
		[
			"reads b' as a lifetime's start",
			[
				{
					file: READER_FILE,
					from: `byte || text.charAt(end) === "'"`,
					to: `text.charAt(end) === "'"`,
				},
			],
			[2],
		],
		[
			"takes an escaped char literal that the limit ends",
			[
				{
					file: READER_FILE,
					from: "if (char.closed) {",
					to: `if (text.charAt(char.end - 1) === "'" && char.end <= limit) {`,
				},
			],
			[5],
		],
		[
			"reads a literal that runs to the text's end",
			[
				{
					file: READER_FILE,
					from: "return { value, end: limit, closed: false, misread: limit === text.length };",
					to: "return { value, end: limit, closed: false, misread: false };",
				},
				{
					file: READER_FILE,
					from: "end: text.length, closed: false, misread: true }",
					to: "end: text.length, closed: false, misread: false }",
				},
			],
			[6, 7],
		],
	];

	it.each(QUOTE_RULES)(
		"mutation: from a copy that %s as this reader did, the rows only that rule marks pass",
		async (_label, changes, rows) => {
			const copy = await copyWith(changes);
			for (const row of rows) {
				const text = QUOTES[row] ?? "";
				expect([text, copy.readRust(text).unsupported]).toEqual([text, []]);
			}
		},
	);

	// rustc ends a literal at its next quote whatever a \u{ escape holds, reads a name right after a
	// quoted literal as its suffix, and from edition 2024 on reads # and a double quote as a reserved
	// string's start, whose suffix comes after its closing #s. The rows: a \u{ escape whose } comes
	// only past its string's quote, and past its char literal's; a name after a string, a char and a
	// raw string, each opening a raw string for this reader; and a reserved string with a suffix.
	const ENDS = [
		`${EAT}eat!("${bs}u{"); mod hidden; eat!("}");`,
		`const _: char = '${bs}u{';mod h;//x'\nfn f() {}`,
		`${EAT}eat!("x"r#"a"); mod hidden; //"#);`,
		`${EAT}eat!('a'r#"x"); mod hidden; //"#);`,
		`${EAT}eat!(r"x"r#"a"); mod hidden; //"#);`,
		`${EAT}eat!(#"x"#r#"a"); mod hidden; //"#);`,
	];
	const reading = (text: string) => {
		const { unsupported, mods } = readRust(text);
		return { unsupported, mods: mods.map(({ name }) => name) };
	};

	it("marks a \\u{ escape whose } comes past its literal's quote, a name right after a quoted literal and a reserved string lexical-form, and reads the escape's literal to that quote", () => {
		expect(ENDS.map(reading)).toEqual([
			{ unsupported: ["lexical-form"], mods: ["hidden"] },
			{ unsupported: ["lexical-form"], mods: ["h"] },
			...ENDS.slice(2).map(() => ({ unsupported: ["lexical-form"], mods: [] })),
		]);
		expect(QUOTES_READ.map(marks)).toEqual(QUOTES_READ.map(() => []));
	});

	// Each rule's change, and the readings of the rows only it marks in that copy.
	const END_RULES: readonly (readonly [
		string,
		LibraryChange,
		readonly (readonly [number, readonly string[]])[],
	])[] = [
		[
			"reads a \\u{ escape to a } past its quote",
			{
				file: READER_FILE,
				from: "if (close < 0 || (quoted >= 0 && quoted < close)) {",
				to: "if (close < 0) {",
			},
			[[0, []]],
		],
		[
			"marks no \\u{ escape past its quote",
			{ file: READER_FILE, from: "misread = true;", to: "" },
			[[0, ["hidden"]]],
		],
		[
			"reads no suffix after a quoted literal",
			{
				file: READER_FILE,
				from: "tokens[tokens.length - 1] = misreadIf(last, startsIdent(codePoint(text, at)));",
				to: "",
			},
			[
				[2, []],
				[3, []],
				[4, []],
			],
		],
		[
			"reads # and a double quote as two tokens",
			{
				file: READER_FILE,
				from: `const guarded = char === "#" && text.charAt(at + 1) === '"';`,
				to: "const guarded = false;",
			},
			[[5, []]],
		],
	];

	it.each(END_RULES)(
		"mutation: from a copy that %s, the rows only that rule marks pass",
		async (_label, change, rows) => {
			const copy = await copyWith([change]);
			for (const [row, mods] of rows) {
				const text = ENDS[row] ?? "";
				const { unsupported, mods: found } = copy.readRust(text);
				expect([text, unsupported, found.map(({ name }) => name)]).toEqual([text, [], mods]);
			}
		},
	);

	// rustc reads a number whose exponent has no digit (an e or E after its digits or a fraction's,
	// then a sign or none) with the name after it as one number, its suffix that name, where a reader
	// that stops at the sign opens a raw string there. The rows: a decimal number, a fraction and an
	// octal number, each before r#" or br#" with a module and an include past it; a binary number and
	// a hex fraction before r#"; a decimal number before a raw string with no #, whose end a plain
	// string's escape moves; and an exponent with no sign.
	const EXPONENTS = [
		`${EAT}eat!(1e+r#"x"); mod hidden; pub const X: &str = include_str!("../gen/x.txt"); //"#);`,
		`${EAT}eat!(1.5E-br#"x"); mod hidden; pub const X: &str = include_str!("../gen/x.txt"); //"#);`,
		`${EAT}eat!(0o7e-r#"x"); mod hidden; pub const X: &str = include_str!("../gen/x.txt"); //"#);`,
		`${EAT}eat!(0b1e+r#"x"); mod hidden; //"#);`,
		`${EAT}eat!(0x1.5e+r#"x"); mod hidden; //"#);`,
		`${EAT}eat!(1e+r"x${bs}"); "); mod hidden; //");`,
		`${EAT}eat!(1e); mod hidden;`,
	];
	// Numbers this reader reads as rustc does: exponents with digits, past a sign or underscores, and
	// hex digits that hold an e.
	const EXPONENTS_READ = [
		"const A: f64 = 1e5 + 1.5E-3 + 2e+7_f64 + 1_000.5e1_0 + 1e_5;\nconst B: u32 = 0x1E + 0b1 + 0o7;",
	];
	const numbered = (reader: typeof readRust, text: string) => {
		const { unsupported, mods, includes } = reader(text);
		return { unsupported, mods: mods.map(({ name }) => name), includes: includes.length };
	};
	const HIDDEN = { mods: [], includes: 0 };
	// A module and an include a row names past its number, as rustc reads them.
	const past = (text: string) => ({
		mods: ["hidden"],
		includes: text.includes("include_str") ? 1 : 0,
	});
	// The line that reads a number, and the end an earlier reader took for one: its letters, digits
	// and underscores, with a . and a digit and more of them, wherever rustc ends its suffix.
	const NUMBER_LINE = "const number = numberLiteral(text, at);";
	const MERGED_END = String.raw`at + (/^[0-9A-Za-z_]+(?:\.[0-9][0-9A-Za-z_]*)?/.exec(text.slice(at))?.[0].length ?? 1)`;

	it("marks a number whose exponent has no digit lexical-form, reads on past its suffix as rustc does, and leaves the numbers it reads as rustc does alone", () => {
		expect(EXPONENTS.map((text) => numbered(readRust, text))).toEqual(
			EXPONENTS.map((text) => ({ unsupported: ["lexical-form"], ...past(text) })),
		);
		expect(EXPONENTS_READ.map(marks)).toEqual(EXPONENTS_READ.map(() => []));
	});

	it("mutation: from a copy that stops at the exponent's sign again with no mark, the modules and includes those numbers hide pass", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: NUMBER_LINE,
				to: `const number = { end: ${MERGED_END}, emptyExponent: false };`,
			},
		]);
		expect(EXPONENTS.map((text) => numbered(copy.readRust, text))).toEqual([
			...EXPONENTS.slice(0, -1).map(() => ({ unsupported: [], ...HIDDEN })),
			{ unsupported: [], mods: ["hidden"], includes: 0 },
		]);
	});

	it("mutation: from a copy that reads no octal base, the module and include past the octal number's exponent pass", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: '(base === "b" || base === "o" || base === "x")',
				to: '(base === "b" || base === "x")',
			},
		]);
		const octal = EXPONENTS.filter((text) => text.includes("(0o"));
		expect(octal.map((text) => numbered(copy.readRust, text))).toEqual([
			{ unsupported: [], ...HIDDEN },
		]);
	});

	// rustc ends a number at its suffix's end, or right after its exponent's digits, so a . there
	// starts a token of its own and the number after it is one of its own, with its own exponent.
	// The rows each hold such a second number whose exponent has no digit: after a suffix, after a
	// 0X that is no base (rustc reads X1 as a suffix) and after an exponent's digits, each before r#"
	// with a module and an include past it; and after a suffix past an exponent, a hex number's
	// suffix and a binary number's, and before br#".
	const NEXT_NUMBERS = [
		`${EAT}eat!(1u8.5e+r#"x"); mod hidden; pub const X: &str = include_str!("../gen/x.txt"); //"#);`,
		`${EAT}eat!(0X1.5e+r#"x"); mod hidden; pub const X: &str = include_str!("../gen/x.txt"); //"#);`,
		`${EAT}eat!(1e5.5e+r#"x"); mod hidden; pub const X: &str = include_str!("../gen/x.txt"); //"#);`,
		`${EAT}eat!(1e5x.5e+r#"x"); mod hidden; //"#);`,
		`${EAT}eat!(0x1g.5e+r#"x"); mod hidden; //"#);`,
		`${EAT}eat!(0b1u8.5E-r#"x"); mod hidden; //"#);`,
		`${EAT}eat!(1u8.5e-br#"x"); mod hidden; //"#);`,
	];
	// Such second numbers that this reader reads as rustc does: with an exponent's digit, with none,
	// and a tuple field's index after another.
	const NEXT_READ = [
		`${EAT}eat!(1u8.5e+5 1e5.5); mod hidden;`,
		"fn f(t: ((u8, u8), u8)) -> u8 { t.0.1 }",
	];

	it("marks a number whose exponent has no digit lexical-form where it follows another's suffix or exponent past a dot, and reads past both as rustc does", () => {
		expect(NEXT_NUMBERS.map((text) => numbered(readRust, text))).toEqual(
			NEXT_NUMBERS.map((text) => ({ unsupported: ["lexical-form"], ...past(text) })),
		);
		expect(NEXT_READ.map((text) => numbered(readRust, text))).toEqual([
			{ unsupported: [], mods: ["hidden"], includes: 0 },
			{ unsupported: [], ...HIDDEN },
		]);
	});

	it("mutation: from a copy that reads a number on past its suffix or exponent again, the modules and includes the next number hides pass", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: NUMBER_LINE,
				to: `const number = { ...numberLiteral(text, at), end: ${MERGED_END} };`,
			},
		]);
		expect(NEXT_NUMBERS.map((text) => numbered(copy.readRust, text))).toEqual(
			NEXT_NUMBERS.map(() => ({ unsupported: [], ...HIDDEN })),
		);
	});

	// A byte string's end that rustc reads otherwise: a \u{ escape whose } comes only past its quote,
	// where rustc ends the literal, and a literal that runs to the text's end, where rustc stops.
	const BYTE_ENDS = [
		`${EAT}eat!(b"${bs}u{"); mod hidden; eat!("}");`,
		`${EAT}eat!(b"x); mod hidden;`,
	];

	it("marks a byte string whose \\u{ escape's } comes past its quote, or that runs to the text's end, lexical-form", () => {
		expect(BYTE_ENDS.map(reading)).toEqual([
			{ unsupported: ["lexical-form"], mods: ["hidden"] },
			{ unsupported: ["lexical-form"], mods: [] },
		]);
	});

	it("mutation: from a copy that drops the mark of a literal its letters prefix, those byte strings pass", async () => {
		const copy = await copyWith([
			{
				file: READER_FILE,
				from: "tokens.push(misreadIf(prefixed(name, quoted.value), quoted.misread));",
				to: "tokens.push(prefixed(name, quoted.value));",
			},
		]);
		const found = BYTE_ENDS.map((text) => {
			const { unsupported, mods } = copy.readRust(text);
			return { unsupported, mods: mods.map(({ name }) => name) };
		});
		expect(found).toEqual([
			{ unsupported: [], mods: ["hidden"] },
			{ unsupported: [], mods: [] },
		]);
	});
});
