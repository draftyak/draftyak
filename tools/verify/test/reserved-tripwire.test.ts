// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the samples are module text with templates.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reservedWord, tierFiles, workspaceGlobs } from "../../../reserved-tests.ts";
import * as allowed from "../lib/allowed.ts";
import { literals } from "../lib/imports.ts";
import { judgePins } from "../lib/pins.ts";
import { Checkout, inCrate } from "../lib/safe-fs.ts";
import { capture } from "../lib/spawn.ts";
import {
	ALLOWED_DOCS,
	ALLOWED_ROOTS,
	checkLine,
	type IndexEntry,
	isObject,
	type Json,
	type JsonObject,
	PINNED_FILES,
	type Problems,
	parseJson,
	pinnedReaches,
	pointersOf,
	STOP_LINE,
	TRIPWIRE_RULES,
	type TreeInput,
	type TripwireKind,
	type TsconfigFollow,
	tripwire,
	tripwireLines,
	tsconfigLayers,
	tsconfigProjects,
	tsSetting,
} from "../reserved-tripwire.ts";
import { type LibraryChange, mutatedLibrary } from "./temp-repo.ts";

// The tree rules on synthetic trees. The reserved words are built here, so this file never spells
// one; titles and assertion values never hold one, and compared values are scrubbed of them and of
// the reserved spike's number, so a failure prints only neutral labels.
const repo = path.resolve(import.meta.dirname, "..", "..", "..");
const word = ["si", "wc"].join("");

// Each character of `text` written as a legacy octal escape (base 8) or as a code point escape
// longer than 64 characters (base 16).
const escapedEach = (text: string, base: 8 | 16): string =>
	[...text]
		.map((c) => (c.codePointAt(0) ?? 0).toString(base))
		.map((code) => (base === 8 ? `\\${code}` : `\\u{${"0".repeat(70)}${code}}`))
		.join("");
const parts = ["dynamic", "agent"];
const spikeNumber = ["s0", "7"].join("");
const reservedText = new RegExp(`${word}|${spikeNumber}[-_]|${parts.join("[-_]")}`, "gi");
const scrub = (text: string): string => text.replace(reservedText, "<reserved>");

// The folder that holds this file's mutated copies of the gate's library.
let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// Compares as JSON; a failure prints both sides scrubbed.
function same(actual: unknown, expected: unknown): void {
	const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
	expect(a === b ? "same" : `${scrub(a)}\n  is not\n${scrub(b)}`).toBe("same");
}

// A carriage return, U+2028 and U+2029, built so this file holds none of them.
const CR = String.fromCharCode(13);
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
// rustc's other blanks that JavaScript's \s doesn't take: next line and the two direction marks.
const NEL = String.fromCharCode(0x85);
const LRM = String.fromCharCode(0x200e);
const RLM = String.fromCharCode(0x200f);

// The tree rules from a copy of the gate's library with `changes` made, loaded from the copy's own
// files.
async function copyWith(
	changes: readonly LibraryChange[],
): Promise<typeof import("../reserved-tripwire.ts")> {
	const at = mutatedLibrary(copies, changes);
	return (await import(
		at("tools/verify/reserved-tripwire.ts")
	)) as typeof import("../reserved-tripwire.ts");
}
const TRIPWIRE_FILE = "tools/verify/reserved-tripwire.ts";

// An object's keys in order, or undefined for anything else.
const keysOf = (json: Json | undefined): string[] | undefined =>
	isObject(json) ? json.object.map(([key]) => key) : undefined;

// The fixture's allowed root and document. Its workspace lists pkgs/*, which holds an ordinary
// package a and the allowed root; nothing in the root is ever read.
const root = `pkgs/zz-${word}/`;
const doc = `docs/notes/${word}.md`;
const base: Readonly<Record<string, string>> = {
	"pnpm-workspace.yaml": "packages:\n  - pkgs/*\n",
	"package.json": '{ "name": "fixture", "private": true }\n',
	"pkgs/a/package.json": '{ "name": "a" }\n',
	"pkgs/a/src/index.ts": 'import { b } from "./b.ts";\n\nexport const a = b;\n',
	"pkgs/a/src/b.ts": "export const b = 1;\n",
	[`${root}package.json`]: "",
	[`${root}src/index.ts`]: "",
	[doc]: "",
};

interface Tree {
	// Tracked regular files, with their text.
	readonly files?: Readonly<Record<string, string>>;
	// Untracked files git doesn't ignore, with their text.
	readonly untracked?: Readonly<Record<string, string>>;
	// Tracked entries with another mode, and tracked files missing from the working tree.
	readonly modes?: Readonly<Record<string, string>>;
	readonly unreadable?: readonly string[];
	readonly roots?: readonly string[];
	readonly docs?: readonly string[];
	// Base files to leave out.
	readonly without?: readonly string[];
	// How a listed path is spelled on disk.
	readonly spelling?: (rel: string) => string | null;
	// The pinned files held and the links they allow.
	readonly pins?: TreeInput["pins"];
}

interface Fixture extends TreeInput {
	readonly reads: string[];
}

const inRoot = (file: string, roots: readonly string[]): boolean =>
	roots.some((dir) => file.toLowerCase().startsWith(dir.toLowerCase()));

function fixture(tree: Tree = {}): Fixture {
	const files: Record<string, string> = Object.fromEntries(
		Object.entries({ ...base, ...tree.files }).filter(([file]) => !tree.without?.includes(file)),
	);
	const loose: Record<string, string> = { ...tree.untracked };
	const roots = tree.roots ?? [root];
	const reads: string[] = [];
	const entries: IndexEntry[] = [
		...Object.keys(files).map((file) => ({ mode: "100644", path: file })),
		...Object.entries(tree.modes ?? {}).map(([file, mode]) => ({ mode, path: file })),
	];
	return {
		entries,
		untracked: Object.keys(loose),
		allowedRoots: roots,
		allowedDocs: tree.docs ?? [doc],
		...(tree.spelling === undefined ? {} : { spelling: tree.spelling }),
		...(tree.pins === undefined ? {} : { pins: tree.pins }),
		reads,
		text: (rel) => {
			reads.push(rel);
			// The reader spy: a rule that asks for a reserved or allowed-root file fails the test.
			if (reservedWord.test(rel) || inRoot(rel, roots)) throw new Error("a reserved file was read");
			if (tree.unreadable?.includes(rel)) return "unreadable";
			return files[rel] ?? loose[rel] ?? "absent";
		},
	};
}

// How much each rule found: no path, so nothing reserved, reaches a failure message. `run` is the
// real tripwire, or a mutated copy's.
function counts(
	tree: Tree = {},
	run: (input: TreeInput) => Problems = tripwire,
): Partial<Record<TripwireKind, number>> {
	return Object.fromEntries(
		Object.entries(run(fixture(tree)).found)
			.filter(([, items]) => items.length > 0)
			.map(([kind, items]) => [kind, items.length]),
	);
}

describe("the fixture tree", () => {
	it("is clean, and every file read is an ordinary one, read once", () => {
		const input = fixture();
		const problems = tripwire(input);
		expect(tripwireLines(problems, false)).toEqual([]);
		expect(problems.gitExit).toBe(null);
		expect(problems.checked).toEqual({ paths: 8, untracked: 0, cargo: 0, rust: 0, modules: 5 });
		expect(input.reads.some((file) => reservedWord.test(file))).toBe(false);
		expect(new Set(input.reads).size).toBe(input.reads.length);
	});
});

describe("G1: reserved paths outside the allowed set", () => {
	it("permits the allowed root's files, the allowed documents, and words split other ways", () => {
		const files = {
			[`${root}test/a.test.ts`]: "",
			[`${root}notes/plan.md`]: "",
			[`pkgs/p/${parts.join("")}.ts`]: "",
			[`pkgs/p/${parts.join(".")}.ts`]: "",
			[`pkgs/p/${parts.join(" ")}.ts`]: "",
		};
		expect(counts({ files, untracked: { [`${root}new.ts`]: "" } })).toEqual({});
	});

	it.each([
		["a reserved file name in a package's folder", `pkgs/p/src/x-${word}.ts`],
		["a reserved folder holding a plain file", `pkgs/p/${word}/plain.ts`],
		["a reserved file name at a package's top", `pkgs/p/x-${word}.ts`],
		["shared data outside every package", `spec/vectors/${word}-l2/a.json`],
		["a document that isn't an allowed one", `docs/${word}.md`],
		["a test at the repository's top", `${word}/a.test.ts`],
		["a sibling folder that starts like the allowed root", `pkgs/zz-${word}-x/a.ts`],
		["the allowed root's folder in another case", `pkgs/ZZ-${word}/a.ts`],
		["the allowed root in upper case", `PKGS/ZZ-${word.toUpperCase()}/a.ts`],
		["the word in upper case", `pkgs/p/X-${word.toUpperCase()}.ts`],
		["the underscore spelling", `pkgs/p/${parts.join("_")}.ts`],
		["the hyphen spelling", `pkgs/p/${parts.join("-")}/a.ts`],
		["a name that extends an allowed document's", `docs/notes/${word}-x.md`],
		["an allowed document's name in another folder", `docs/other/${word}.md`],
		["the word in upper case inside the allowed root", `${root}X-${word.toUpperCase()}.ts`],
	])("counts %s", (_label, file) => {
		expect(counts({ files: { [file]: "" } })).toEqual({ G1: 1 });
	});

	it("counts an untracked file git doesn't ignore", () => {
		expect(counts({ untracked: { [`pkgs/p/src/x-${word}.ts`]: "" } })).toEqual({ G1: 1 });
	});

	// Biome's negations match the spelling on disk, which a folder renamed in another case changes
	// on Windows and macOS while the index keeps the lower-case one.
	const upperDoc = (rel: string): string | null =>
		rel === doc ? `docs/notes/${word.toUpperCase()}.md` : rel;

	it("counts a reserved path whose spelling on disk isn't lower-case", () => {
		expect(counts({ spelling: upperDoc })).toEqual({ G1: 1 });
		const upperRoot = (rel: string): string | null =>
			rel.startsWith(root) ? `pkgs/ZZ-${word.toUpperCase()}/${rel.slice(root.length)}` : rel;
		expect(counts({ spelling: upperRoot })).toEqual({ G1: 2 });
		// Where the spelling on disk isn't known, the index's goes alone.
		expect(counts({ spelling: () => null })).toEqual({});
	});

	it("the first test in a copy without the spelling clause", async () => {
		const at = mutatedLibrary(copies, [
			{
				file: "tools/verify/reserved-tripwire.ts",
				from: "(disk === null || lowerCaseReserved(disk))",
				to: "true",
			},
		]);
		const copy = (await import(
			at("tools/verify/reserved-tripwire.ts")
		)) as typeof import("../reserved-tripwire.ts");
		expect(copy.tripwire(fixture({ spelling: upperDoc })).found.G1).toEqual([]);
	});
});

describe("G2: reserved Rust and Cargo names", () => {
	it("leaves ordinary Rust and Cargo files and the root's other files alone", () => {
		const files = {
			"pkgs/r/Cargo.toml": '[package]\nname = "r"\n',
			"pkgs/r/src/lib.rs": "pub fn r() {}\n",
			"pkgs/r/.cargo/config.toml": "[build]\njobs = 2\n",
			"rust-toolchain.toml": '[toolchain]\nchannel = "stable"\n',
			[`${root}src/rust-notes.md`]: "",
		};
		expect(counts({ files })).toEqual({});
	});

	it.each([
		["a Cargo manifest in the allowed root", `${root}rust/Cargo.toml`],
		["a Rust source in the allowed root", `${root}src/x.rs`],
		["a lower-case manifest", `${root}rust/cargo.toml`],
		["a Cargo.lock", `${root}rust/Cargo.lock`],
		["an upper-case Rust extension", `${root}build.RS`],
		[
			"a Rust extension spelled with a long s, which upper-cases to .RS",
			`${root}build.r${String.fromCodePoint(0x17f)}`,
		],
		["anything in a .cargo folder", `${root}.cargo/config.toml`],
		["a toolchain file", `${root}rust-toolchain.toml`],
	])("counts %s, without reading it", (_label, file) => {
		const input = fixture({ files: { [file]: "[features]\nreserved = []\n" } });
		const { found } = tripwire(input);
		same(found.G2, [file]);
		expect(found.G1.length + found.G3.length).toBe(0);
		expect(input.reads.includes(file)).toBe(false);
	});

	it("counts reserved Rust outside the roots under both rules", () => {
		expect(counts({ files: { [`pkgs/r/src/x_${word}.rs`]: "" } })).toEqual({ G1: 1, G2: 1 });
	});
});

// G3's rows: a reserved feature defined, enabled or required, in a key or a string value.
const G3_ROWS: readonly (readonly [string, string])[] = [
	["a feature key", "[features]\nreserved = []\n"],
	["a feature name ending in it", "[features]\nx-reserved = []\n"],
	["a feature name holding it after an underscore", "[features]\nmaintainer_reserved = []\n"],
	["a capitalised feature", "[features]\nReserved = []\n"],
	[
		"a path dependency's inline features",
		'[dependencies]\np = { path = "../p", features = ["reserved"] }\n',
	],
	[
		"a dependency table's multi-line features",
		'[dependencies.p]\npath = "../p"\nfeatures = [\n  "serde",\n  "reserved",\n]\n',
	],
	["default features enabling it", '[features]\ndefault = ["p/reserved"]\n'],
	["a neutral feature enabling it", '[features]\nall = ["p?/reserved"]\n'],
	[
		"a workspace dependency's features",
		'[workspace.dependencies]\np = { path = "crates/p", features = ["reserved-live"] }\n',
	],
	[
		"a target dependency's features",
		`[target.'cfg(unix)'.dependencies]\np = { version = "1", features = ["reserved"] }\n`,
	],
	["a test's required-features", '[[test]]\nname = "m"\nrequired-features = ["reserved"]\n'],
];

// G3's rows that the reading of keys and values at a word start adds, each counted once.
const G3_FORMS: readonly (readonly [string, string])[] = [
	["a digit before the word", "[features]\nx9reserved = []\n"],
	["a capital after a lower-case letter", "[features]\nfooReserved = []\n"],
	["a table header's key", '[dependencies.reserved-x]\nversion = "1"\n'],
	["a Cargo file it can't parse, by its text", "[features\nreserved = []\n"],
];

// A Cargo manifest that G3 leaves alone: the letters inside another word, in a description, a
// feature's name and a list's strings, and the word itself only in a comment.
const G3_LEFT_ALONE = [
	'[package]\nname = "r"\ndescription = "Keeps state preserved across runs"',
	'[features]\nunreserved = []\npreserved = ["p/preserved"]',
	'# all = ["p/reserved"]',
	"",
].join("\n\n");

describe('G3: "reserved" in Cargo files', () => {
	const manifest = (text: string) => counts({ files: { "pkgs/r/Cargo.toml": text } });

	it("leaves a manifest without it alone", () => {
		expect(
			manifest('[package]\nname = "r"\n\n[features]\ndefault = []\nserde = ["dep:serde"]\n'),
		).toEqual({});
	});

	it('leaves "preserved", a description, an unreserved feature and a comment alone', () => {
		expect(manifest(G3_LEFT_ALONE)).toEqual({});
	});

	it("reads a Cargo file with CRLF line ends the same", () => {
		const crlf = (text: string): string => text.replaceAll("\n", `${CR}\n`);
		for (const [label, text] of [...G3_ROWS, ...G3_FORMS]) {
			expect([label, manifest(crlf(text))]).toEqual([label, { G3: 1 }]);
		}
		expect(manifest(crlf(G3_LEFT_ALONE))).toEqual({});
	});

	it("mutation: from a copy that reads a Cargo file's whole text, a comment and preserved count", async () => {
		const copy = await copyWith([
			{
				file: TRIPWIRE_FILE,
				from: "cargoWords(text).some((value) => RESERVED_AT_START.test(value))",
				to: "/reserved/i.test(text)",
			},
		]);
		const tree = { files: { "pkgs/r/Cargo.toml": G3_LEFT_ALONE } };
		expect(counts(tree)).toEqual({});
		expect(counts(tree, copy.tripwire)).toEqual({ G3: 1 });
	});

	it.each([...G3_ROWS, ...G3_FORMS])("counts %s", (_label, text) => {
		expect(manifest(text)).toEqual({ G3: 1 });
	});

	it("reads every Cargo manifest, wherever it sits", () => {
		const text = "[features]\nreserved = []\n";
		const files = { "pkgs/s05-like/rust/Cargo.toml": text, "apps/app/src-tauri/Cargo.toml": text };
		expect(counts({ files })).toEqual({ G3: 2 });
	});

	it("reads .cargo configs and deny.toml too", () => {
		const files = {
			".cargo/config.toml": `[build]\nrustflags = ["--cfg", 'feature="reserved"']\n`,
			"pkgs/r/.cargo/config": '[alias]\nt = "test --features reserved"\n',
			"deny.toml": '[graph]\nfeatures = ["p/reserved"]\n',
			".cargo/deny.toml": '[graph]\nfeatures = ["q/reserved"]\n',
		};
		expect(counts({ files })).toEqual({ G3: 4 });
	});
});

// G4's rows that the old reader missed, each counted once.
const G4_FORMS: readonly (readonly [string, string])[] = [
	["a cfg_select! arm", "cfg_select! {\n    reserved => { fn f() {} }\n    _ => {}\n}\n"],
	[
		"a cfg_select! feature arm",
		'cfg_select! {\n    feature = "reserved" => { fn f() {} }\n    _ => {}\n}\n',
	],
	["a cfg_match! arm", "cfg_match! {\n    cfg(reserved) => { fn f() {} }\n    _ => {}\n}\n"],
	[
		"an expression arm's predicate",
		"const ON: bool = cfg_select! { reserved => true, _ => false };\n",
	],
	["cfg! with brackets", 'fn f() -> bool {\n    cfg![feature = "reserved"]\n}\n'],
	["cfg! with braces", "fn f() -> bool {\n    cfg!{reserved}\n}\n"],
	["a capital after a lower-case letter", "#[cfg(fooReserved)]\nmod m;\n"],
	["a digit before the word", "#[cfg(x9reserved)]\nmod m;\n"],
	["a cfg group passed to a macro", "gated!(cfg(reserved), fn f() {});\n"],
	[
		"a cfg metavariable in a macro body",
		"macro_rules! gated {\n    ($cfg:meta) => {\n        #[cfg($cfg)]\n        fn f() {}\n    };\n}\n",
	],
	[
		"a rustc-cfg line with a named placeholder",
		'fn main() {\n    let name = "x";\n    println!("cargo:rustc-cfg={name}");\n}\n',
	],
	[
		"a rustc-cfg placeholder filled by a variable",
		'fn main() {\n    let name = "x";\n    println!("cargo:rustc-cfg={}", name);\n}\n',
	],
	[
		"a rustc-cfg prefix kept in a constant",
		'const PREFIX: &str = "cargo:rustc-cfg=";\nfn main() {\n    println!("{PREFIX}x");\n}\n',
	],
	[
		"a rustc-cfg line joined by concat!",
		'fn main() {\n    println!(concat!("cargo:rustc", "-cfg=reserved"));\n}\n',
	],
	[
		"a rustc-cfg key two prints split",
		'fn main() {\n    print!("cargo:rustc-");\n    println!("cfg=reserved");\n}\n',
	],
	[
		"a rustc-cfg key format arguments fill",
		'fn main() {\n    println!("cargo:{}{}", "rustc-", "cfg=reserved");\n}\n',
	],
	[
		"a rustc-cfg key after a print of a bare cargo:",
		'fn main() {\n    print!("cargo:");\n    print!("rustc-");\n    println!("cfg=reserved");\n}\n',
	],
	[
		"a rustc-cfg value two prints split",
		'fn main() {\n    print!("cargo:rustc-cfg=res");\n    println!("erved");\n}\n',
	],
	[
		"a rustc-cfg value a literal argument finishes",
		'fn main() {\n    println!("cargo:rustc-cfg=res{}", "erved");\n}\n',
	],
	[
		"a rustc-cfg value two literal arguments make",
		'fn main() {\n    println!("cargo:rustc-cfg={}{}", "res", "erved");\n}\n',
	],
	[
		"a rustc-cfg value numbered arguments make",
		'fn main() {\n    println!("cargo::rustc-cfg={1}{0}", "erved", "res");\n}\n',
	],
	[
		"a rustc-cfg value a writer's literal argument finishes",
		'use std::io::Write;\nfn main() {\n    let mut o = std::io::stdout();\n    writeln!(o, "cargo:rustc-cfg=res{}", "erved").unwrap();\n}\n',
	],
	[
		"a rustc-check-cfg key two prints split inside its own part",
		'fn main() {\n    print!("cargo:rustc-che");\n    println!("ck-cfg=cfg(reserved)");\n}\n',
	],
	[
		"a bare cfg passed to a macro whose body makes it an attribute's name",
		"macro_rules! gate { ($k:ident) => { #[$k(reserved)] pub fn hidden() {} }; }\ngate!(cfg);\npub fn visible() { hidden() }\n",
	],
	[
		"a cfg and its name passed to a macro in pieces",
		"macro_rules! gate { ($k:ident $n:ident) => { #[$k($n)] pub fn hidden() {} }; }\ngate!(cfg reserved);\npub fn visible() { hidden() }\n",
	],
	[
		"a macro called by a metavariable's name",
		"macro_rules! ask { ($m:ident) => { $m!(reserved) }; }\n",
	],
	[
		"a bare cfg in a macro's definition",
		"macro_rules! gate { ($p:tt) => { #[cfg $p] fn f() {} }; }\n",
	],
	[
		"a cfg a macro takes apart from its group",
		"macro_rules! gate { ($k:ident $g:tt $n:ident) => { #[$k($n)] pub fn hidden() {} }; }\ngate!(cfg (x) reserved);\npub fn visible() { hidden() }\n",
	],
	[
		"a cfg_attr a macro takes apart from its group",
		"macro_rules! gate { ($k:ident $g:tt $n:ident) => { #[$k(not($n), cfg(any()))] pub fn hidden() {} }; }\ngate!(cfg_attr (x, allow(dead_code)) reserved);\npub fn visible() { hidden() }\n",
	],
	[
		"a cfg a macro's definition passes apart from its group",
		"macro_rules! inner { ($k:ident $g:tt $n:ident) => { #[$k($n)] pub fn hidden() {} }; }\nmacro_rules! outer { ($n:ident) => { inner!(cfg (x) $n); }; }\nouter!(reserved);\npub fn visible() { hidden() }\n",
	],
	["a cfg attribute after a next-line character", `#[cfg${NEL}(reserved)]\nmod m;\n`],
	["a cfg attribute after a left-to-right mark", `#[cfg${LRM}(reserved)]\nmod m;\n`],
	["a cfg attribute after a right-to-left mark", `#[cfg${RLM}(reserved)]\nmod m;\n`],
	["cfg! after a next-line character", `fn f() -> bool {\n    cfg${NEL}!(reserved)\n}\n`],
	["cfg! after a left-to-right mark", `fn f() -> bool {\n    cfg${LRM}!(reserved)\n}\n`],
	["cfg! after a right-to-left mark", `fn f() -> bool {\n    cfg${RLM}!(reserved)\n}\n`],
	[
		"a rustc-cfg value an inline name finishes",
		'fn main() {\n    let x = "erved";\n    println!("cargo:rustc-cfg=res{x}");\n}\n',
	],
	[
		"a rustc-cfg value an inline name starts before a numbered argument",
		'fn main() {\n    let x = "res";\n    println!("cargo:rustc-cfg={x}{0}", "erved");\n}\n',
	],
	[
		"a cfg a macro's meta argument gives",
		"macro_rules! gate { ($m:meta) => { #[$m] pub fn hidden() {} }; }\ngate!(cfg(reserved));\npub fn visible() { hidden() }\n",
	],
	[
		"a rustc-cfg value a concat! makes past a line end, its word after a float piece",
		'fn main() {\n    println!(concat!("cargo::rustc-cfg=x\\ncargo::rustc-cfg=y", 2f32, "res", "erved"));\n}\n',
	],
	[
		"a rustc-cfg value a concat! makes past a line end, its word after a hex integer piece",
		'fn main() {\n    println!(concat!("cargo::rustc-cfg=x\\ncargo::rustc-cfg=y", 0xa, "res", "erved"));\n}\n',
	],
	[
		"a rustc-cfg value a constant's concat! leaves open after an earlier directive line",
		'const S: &str = concat!("cargo::rustc-cfg=x\\ncargo::rustc-cfg=", stringify!(reserved));\nfn main() {\n    println!("{}", S);\n}\n',
	],
	[
		"a rustc-cfg value a constant's concat! leaves open past its start, after an earlier directive line",
		'const S: &str = concat!("cargo::rustc-cfg=x\\ncargo::rustc-cfg=y", stringify!(_reserved));\nfn main() {\n    println!("{}", S);\n}\n',
	],
	[
		"a rustc-cfg value a raw string leaves open after a line break and an earlier directive line",
		'const S: &str = concat!(r"cargo::rustc-cfg=x\ncargo::rustc-cfg=", stringify!(reserved));\nfn main() {\n    println!("{}", S);\n}\n',
	],
	[
		"a rustc-cfg value print! leaves open after an earlier directive line",
		'fn main() {\n    print!("cargo::rustc-cfg=x\\ncargo::rustc-cfg=");\n    println!("reserved");\n}\n',
	],
	[
		"a rustc-cfg value a constant leaves open after an earlier directive line",
		'const S: &str = "cargo::rustc-cfg=x\\ncargo::rustc-cfg=";\nfn main() {\n    println!("{}{}", S, "reserved");\n}\n',
	],
	[
		"a rustc-cfg key a constant ends with after an earlier directive line",
		'const K: &str = "cargo::rustc-cfg=x\\ncargo::rustc-cfg=";\n',
	],
	[
		"a rustc-cfg value print! leaves open after an earlier directive line, for a variable's print",
		'fn main() {\n    let w = "x9reserved";\n    print!("cargo::rustc-cfg=x\\ncargo::rustc-cfg=");\n    println!("{}", w);\n}\n',
	],
	[
		"a rustc-cfg value a print's concat! leaves open after an earlier directive line",
		'fn main() {\n    println!(concat!("cargo::rustc-cfg=x\\ncargo::rustc-cfg=", stringify!(x9reserved)));\n}\n',
	],
	[
		"a rustc-cfg value a constant leaves empty before a line end that trim_end drops",
		'const K: &str = "cargo::rustc-cfg=\\n";\nfn main() {\n    print!("{}", K.trim_end());\n    println!("x9reserved");\n}\n',
	],
	[
		"a later rustc-cfg value println! leaves empty",
		'fn main() {\n    println!("cargo::rustc-cfg=x\\ncargo::rustc-cfg=");\n}\n',
	],
	[
		"a later rustc-cfg value a writeln! into a String leaves empty, printed trimmed",
		'use std::fmt::Write;\nfn main() {\n    let mut s = String::new();\n    writeln!(s, "cargo::rustc-cfg=x\\ncargo::rustc-cfg=").unwrap();\n    print!("{}", s.trim_end());\n    println!("x9reserved");\n}\n',
	],
];

// Ordinary Rust that G4 leaves alone: the plain word, comments, strings, other cfgs, and the parts
// of a cfg_attr, a method or function named cfg and a cfg_select! arm that set no cfg.
const G4_LEFT_ALONE = [
	'#[cfg(feature = "serde")]',
	"mod m;",
	'#[cfg(not(feature = "unreserved"))]',
	"fn g() {}",
	'// #[cfg(feature = "reserved")]',
	"/* #[cfg(reserved)] /* nested */ still a comment */",
	"fn name_is_preserved() -> &'static str {",
	"    let quote = '\"';",
	'    let _ = (quote, "#[cfg(feature = \\"reserved\\")]");',
	'    "reserved characters"',
	"}",
	"fn main() {",
	'    println!("cargo::rustc-cfg=serde");',
	'    println!("cargo:rustc-cfg={}", "tokio_unstable");',
	"}",
	'#[cfg_attr(docsrs, doc = "reserved for later")]',
	'#[cfg_attr(feature = "serde", serde(rename = "reserved"))]',
	"#[cfg_attr(test, allow(reserved_prefix))]",
	"struct S;",
	"fn h(c: C) {",
	"    c.cfg(reserved_bytes);",
	'    let s = cfg_select! { unix => "reserved text", _ => "x" };',
	"}",
	"macro_rules! ne { ($a:expr, $b:expr) => { $a != $b }; }",
].join("\n");

const G4_ROWS: readonly (readonly [string, string])[] = [
	["a feature in #[cfg]", '#[cfg(feature = "reserved")]\nmod m;\n'],
	["a feature in cfg!", 'fn f() -> bool {\n    cfg!(feature = "x-reserved")\n}\n'],
	[
		"a build script's rustc-cfg line",
		'fn main() {\n    println!("cargo::rustc-cfg=feature=\\"reserved\\"");\n}\n',
	],
	["a cfg_attr", '#[cfg_attr(feature = "reserved", derive(Debug))]\nstruct S;\n'],
	[
		"a cfg_if! arm",
		'cfg_if::cfg_if! {\n    if #[cfg(feature = "reserved")] {\n        mod m;\n    } else {\n        mod n;\n    }\n}\n',
	],
	[
		"a build script's rustc-check-cfg line",
		'fn main() {\n    println!("cargo::rustc-check-cfg=cfg(reserved)");\n}\n',
	],
	["a cfg across lines", '#[cfg(all(\n    unix,\n    feature = "reserved",\n))]\nmod m;\n'],
	["a custom cfg", "#[cfg(reserved)]\nmod m;\n"],
	["an inner attribute", '#![cfg(feature = "reserved")]\n'],
	["a raw string in a cfg", '#[cfg(feature = r"maintainer_reserved")]\nmod m;\n'],
	[
		"a rustc-cfg value passed as an argument",
		'fn main() {\n    println!("cargo:rustc-cfg={}", "reserved");\n}\n',
	],
	...G4_FORMS,
];

describe("G4: cfgs named reserved in ordinary Rust", () => {
	const source = (text: string, file = "pkgs/r/src/lib.rs") => counts({ files: { [file]: text } });

	it("leaves the plain word, comments, strings and other cfgs alone", () => {
		expect(source(G4_LEFT_ALONE)).toEqual({});
	});

	it.each(G4_ROWS)("counts %s", (_label, text) => {
		expect(source(text)).toEqual({ G4: 1 });
	});

	it("counts a reserved word in a feature, or as a cfg of its own, under G4 and G5", () => {
		expect(source(`#[cfg(feature = "zz-${word}")]\nfn f() {}\n`)).toEqual({ G4: 1, G5: 1 });
		expect(source(`#[cfg(${word})]\nfn f() {}\n`)).toEqual({ G4: 1, G5: 1 });
	});

	it("counts the same G4 rows in a source with CRLF line ends", () => {
		const crlf = (text: string): string => text.replaceAll("\n", `${CR}\n`);
		for (const [label, text] of G4_ROWS) {
			expect([label, source(crlf(text))]).toEqual([label, { G4: 1 }]);
		}
		expect(source(crlf(G4_LEFT_ALONE))).toEqual({});
	});

	it("mutation: from a copy that reads the word only after a non-letter-or-digit, x9reserved is missed", async () => {
		const copy = await copyWith([
			{ file: TRIPWIRE_FILE, from: "(?<![A-Za-z])[Rr]", to: "(?<![\\p{L}\\p{N}])[Rr]" },
		]);
		const tree = { files: { "pkgs/r/src/lib.rs": "#[cfg(x9reserved)]\nmod m;\n" } };
		expect(counts(tree)).toEqual({ G4: 1 });
		expect(counts(tree, copy.tripwire)).toEqual({});
	});

	it("mutation: from a copy that fills a missing argument with nothing, the directive an inline name finishes is missed", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/rust-source.ts",
				from: "if (filling === undefined) unfilled = true;",
				to: "",
			},
		]);
		const tree = {
			files: {
				"pkgs/r/build.rs":
					'fn main() {\n    let x = "erved";\n    println!("cargo:rustc-cfg=res{x}");\n}\n',
			},
		};
		expect(counts(tree)).toEqual({ G4: 1 });
		expect(counts(tree, copy.tripwire)).toEqual({});
	});

	it("mutation: from a copy that fills an inline name with the next argument, the directive it starts is missed", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/rust-source.ts",
				from: 'const index = hole === "" ? next++ : /^\\d+$/.test(hole) ? Number(hole) : -1;',
				to: "const index = /^\\d+$/.test(hole) ? Number(hole) : next++;",
			},
		]);
		const tree = {
			files: {
				"pkgs/r/build.rs":
					'fn main() {\n    let x = "res";\n    println!("cargo:rustc-cfg={x}{0}", "erved");\n}\n',
			},
		};
		expect(counts(tree)).toEqual({ G4: 1 });
		expect(counts(tree, copy.tripwire)).toEqual({});
	});

	it("mutation: from a copy that reads blanks as JavaScript does, a cfg after a left-to-right mark is missed", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/rust-source.ts",
				from: "const isBlank = (char: string): boolean => BLANKS.has(char.charCodeAt(0));",
				to: "const isBlank = (char: string): boolean => /^\\s$/u.test(char);",
			},
		]);
		const tree = { files: { "pkgs/r/src/lib.rs": `#[cfg${LRM}(reserved)]\nmod m;\n` } };
		expect(counts(tree)).toEqual({ G4: 1 });
		expect(counts(tree, copy.tripwire)).toEqual({});
	});
});

// G5's rows that the old reader missed, each counted once.
const G5_FORMS: readonly (readonly [string, string, string])[] = [
	[
		"a name split across concat! pieces",
		"src/lib.rs",
		`const V: &str = concat!("zz-${word.slice(0, 2)}", "${word.slice(2)}");\n`,
	],
	[
		"a doc = string a macro's meta argument gives",
		"src/lib.rs",
		`macro_rules! documented { ($m:meta, $i:item) => { #[$m] $i }; }\ndocumented!(doc = "zz-${word}", pub fn f() {});\n`,
	],
];

describe("G5: reserved words in ordinary Rust strings and Cargo values", () => {
	const escaped = `${word.slice(0, 1)}\\x${word.charCodeAt(1).toString(16)}${word.slice(2)}`;

	it("counts a name that holds a reserved word, in any case and as a raw one", () => {
		const names = [`x_${word}::f()`, `X${word.toUpperCase()}`, `r#x_${word}`, `m!(x_${word})`];
		for (const name of names) {
			const text = `fn f() {\n    ${name};\n}\n`;
			expect(counts({ files: { "pkgs/r/src/lib.rs": text } })).toEqual({ G5: 1 });
		}
	});

	it("leaves a reserved word in Rust comments alone", () => {
		const text = `// see zz-${word}\n/// zz-${word}\n/* zz-${word} */\nfn f() {}\n`;
		expect(counts({ files: { "pkgs/r/src/lib.rs": text } })).toEqual({});
	});

	it.each<readonly [string, string, string]>([
		[
			"an include_str! path",
			"src/lib.rs",
			`const V: &str = include_str!("../../zz-${word}/v.json");\n`,
		],
		...G5_FORMS,
		["a raw string", "src/lib.rs", `const V: &str = r#"zz-${word}"#;\n`],
		["a byte string", "src/lib.rs", `const V: &[u8] = b"zz-${word}";\n`],
		["a raw byte string", "src/lib.rs", `const V: &[u8] = br"zz-${word}";\n`],
		["an escaped spelling", "build.rs", `const V: &str = "zz-${escaped}";\n`],
		["a Cargo path", "Cargo.toml", `[dependencies]\nx = { path = "../zz-${word}/x" }\n`],
		["a Cargo.lock", "Cargo.lock", `[[package]]\nname = "zz-${word}"\nversion = "1.0.0"\n`],
		["a .cargo config", ".cargo/config.toml", `[env]\nX = "zz-${word}"\n`],
		["a deny.toml", "deny.toml", `[bans]\nskip = ["zz-${word}"]\n`],
		[
			"a rust-toolchain.toml path",
			"rust-toolchain.toml",
			`[toolchain]\npath = "../zz-${word}/tc"\n`,
		],
		["a plain rust-toolchain file", "rust-toolchain", `../zz-${word}/tc\n`],
	])("counts %s", (_label, file, text) => {
		expect(counts({ files: { [`pkgs/r/${file}`]: text } })).toEqual({ G5: 1 });
	});

	it("counts the same G5 rows in a source with CRLF line ends", () => {
		const rows = [
			["a raw string", `const V: &str = r#"zz-${word}"#;\nfn f() {}\n`],
			["an escaped spelling", `const V: &str = "zz-${escaped}";\nfn f() {}\n`],
			...G5_FORMS.map(([label, , text]) => [label, `${text}fn f() {}\n`]),
		];
		for (const [label, text = ""] of rows) {
			const crlf = text.replaceAll("\n", `${CR}\n`);
			expect([label, counts({ files: { "pkgs/r/src/lib.rs": crlf } })]).toEqual([label, { G5: 1 }]);
		}
	});

	it("reads a toolchain file with the Cargo text rules, as rustup follows its path", () => {
		const toolchain = { "rust-toolchain.toml": '[toolchain]\nchannel = "stable"\n' };
		const input = fixture({ files: toolchain });
		const problems = tripwire(input);
		expect(input.reads.includes("rust-toolchain.toml")).toBe(true);
		expect(problems.checked.cargo).toBe(1);
		expect(tripwireLines(problems, false)).toEqual([]);
		expect(counts({ files: { "rust-toolchain": "[toolchain]\nreserved = 1\n" } })).toEqual({
			G3: 1,
		});
	});
});

describe("G6: ordinary files pointing at reserved paths", () => {
	describe("in modules", () => {
		const module = (text: string) => counts({ files: { "pkgs/a/src/x.ts": text } });

		it("leaves plain strings, data, comments, regular expressions and computed parts alone", () => {
			const text = [
				'import { b } from "./b.ts";',
				'import type { T } from "../../kit/src/t.ts";',
				`const data = ["pkgs/zz-${word}/notes.md"];`,
				`const label = "pkg-${word}";`,
				`// import { x } from "../../zz-${word}/x.ts";`,
				`const pattern = /from "\\.\\.\\/zz-${word}"/;`,
				"const computed = `../${label}/x.ts`;",
				'const load = createRequire(import.meta.url);\nload("pkg-plain");',
				"export { b, computed, data, label, load, pattern };",
			].join("\n");
			expect(module(text)).toEqual({});
		});

		it("leaves globs that stay inside the package alone, whatever their syntax", () => {
			const text = [
				'import.meta.glob("./!(skip)/*.ts");',
				'import.meta.glob("./[[:alpha:]]*/*.ts");',
				'import.meta.glob("./{a..c}/*.ts");',
				'import.meta.glob("./{x,y}/**/*.ts");',
			].join("\n");
			expect(module(text)).toEqual({});
		});

		it.each([
			["a static import", `import { x } from "../../zz-${word}/x.ts";`],
			["a re-export", `export * from "../../zz-${word}/x.ts";`],
			["a side-effect import of a reserved package", `import "pkg-${word}";`],
			["a type-only import", `import type { X } from "pkg-${word}";`],
			["a dynamic import", `await import("../../zz-${word}/x.ts");`],
			["require", `require("../../zz-${word}/x.cjs");`],
			["an octal-escaped reserved package", `require("pkg-${escapedEach(word, 8)}");`],
			["a long code point escaped reserved package", `require("pkg-${escapedEach(word, 16)}");`],
			[
				"a function from createRequire",
				`import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nload("pkg-${word}");`,
			],
			["createRequire called in place", `createRequire(import.meta.url)("pkg-${word}");`],
			["require.resolve", `require.resolve("pkg-${word}");`],
			["an aliased require", `const load = require;\nload("pkg-${word}");`],
			["import.meta.resolve", `import.meta.resolve("pkg-${word}");`],
			["new URL against the module", `new URL("pkg-${word}/v.json", import.meta.url);`],
			[
				"a new URL value without ./ into the allowed root by wildcard",
				'new URL("x/../../../zz-*/v.json", import.meta.url);',
			],
			["a triple-slash reference", `/// <reference path="../../zz-${word}/x.d.ts" />`],
			[
				"a bare triple-slash path into the allowed root by wildcard",
				'/// <reference path="x/../../../zz-*/x.d.ts" />',
			],
			["a relative path in any call", `readFileSync("../../zz-${word}/v.json");`],
			["a relative glob reaching the root unnamed", 'import.meta.glob("../../zz-*/src/*.ts");'],
			["an extglob that could match the root's folder", 'import.meta.glob("../../!(a)/x.ts");'],
			["a POSIX class that could match it", 'import.meta.glob("../../zz-[[:alpha:]]*/x.ts");'],
			["a brace range that could match it", 'import.meta.glob("../../{y..z}z-*/x.ts");'],
		])("counts %s", (_label, text) => {
			expect(module(text)).toEqual({ G6: 1 });
		});

		it("counts an import into the allowed root between JSX text that reads as code", () => {
			const text =
				'export const a = <p>`</p>;\nawait import("../../zz-*/x.ts");\nexport const b = <p>`</p>;\n';
			expect(counts({ files: { "pkgs/a/src/x.tsx": text } })).toEqual({ G6: 1 });
		});

		it("reads untracked modules too", () => {
			const untracked = { "pkgs/a/src/new.ts": `import "../../zz-${word}/x.ts";\n` };
			expect(counts({ untracked })).toEqual({ G6: 1 });
		});

		// A backslash read as a separator, as Windows, tsc and the URL parser read it.
		const backslash = `require(${JSON.stringify("..\\..\\zz-*\\x.cjs")});\n`;

		it("counts a backslash specifier into the allowed root by wildcard, and a relative other literal spelled with backslashes", () => {
			const other = `export const p = ${JSON.stringify("..\\..\\zz-*\\v.json")};\n`;
			for (const text of [backslash, other])
				expect([text, module(text)]).toEqual([text, { G6: 1 }]);
		});

		it("counts a bare triple-slash path, a new URL without ./, a declare module and a constant loaded by name into the allowed root", () => {
			for (const text of [
				'/// <reference path="x/../../../zz-*/x.d.ts" />\nexport {};\n',
				'export const u = new URL("x/../../../zz-*/v.json", import.meta.url);\n',
				'declare module "../../zz-*/x.js" {}\nexport {};\n',
				'const p = "../../zz-*/x.ts";\nexport const m = await import(p);\n',
				'/** @type {import("../../zz-*/x.js").T} */\nexport const j = 1;\n',
				'export const m = await import(flag ? "./a.ts" : ("../../zz-*/x.ts") as string);\n',
				'vi.mock("../../zz-*/x.ts");\n',
				'new Worker(new URL("../../zz-*/w.js", import.meta.url));\n',
			]) {
				expect([text, module(text)]).toEqual([text, { G6: 1 }]);
			}
		});

		it("mutations: the backslash reading removed from a copy loses its fixture", async () => {
			const tree = { files: { "pkgs/a/src/x.ts": backslash } };
			expect(counts(tree)).toEqual({ G6: 1 });
			const base = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
			try {
				const at = mutatedLibrary(base, [
					{
						file: "tools/verify/lib/imports.ts",
						from: 'const text = value.replaceAll("\\\\", "/");',
						to: "const text = value;",
					},
				]);
				const copy = (await import(
					at("tools/verify/reserved-tripwire.ts")
				)) as typeof import("../reserved-tripwire.ts");
				expect(copy.tripwire(fixture(tree)).found.G6).toEqual([]);
			} finally {
				rmSync(base, { recursive: true, force: true, maxRetries: 5 });
			}
		});
	});

	describe("in Vitest and Vite configs", () => {
		const setup = `export default { test: { setupFiles: ["test/zz-${word}-setup.ts"] } };\n`;
		// Pointers no reader can follow, which count as reaching the allowed root: nine two-way brace
		// groups (512 alternatives), and a climb after **.
		const include = (glob: string): string =>
			`export default { test: { include: ["${glob}"] } };\n`;
		const braces = [
			"pkgs/a/vitest.config.ts",
			include(`../zz-*/${"{a,b}".repeat(9)}.test.ts`),
		] as const;
		const climb = ["pkgs/a/vitest.config.ts", include("**/../../zz-*/test/*.test.ts")] as const;

		it("leaves package-relative strings and globs alone, and a module's plain string", () => {
			const config = `import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { include: ["${tierFiles.unit}"], setupFiles: ["./test/setup.ts"], exclude: ["**/node_modules/**"] } });\n`;
			expect(
				counts({ files: { "pkgs/a/vitest.config.ts": config, "pkgs/a/src/setup.ts": setup } }),
			).toEqual({});
		});

		it.each([
			["a setup file named for a reserved word", "pkgs/a/vitest.config.ts", setup],
			[
				"an alias into the allowed root by glob",
				"pkgs/a/vite.config.mts",
				'export default { resolve: { alias: { x: "../zz-*/src" } } };\n',
			],
			[
				"a test glob in a config at the repository's top",
				"vitest.config.ts",
				`export default { test: { include: ["${tierFiles.unit}"] } };\n`,
			],
			["a workspace list", "vitest.workspace.ts", 'export default ["pkgs/*"];\n'],
			["a brace pattern past 256 alternatives that reaches the root by wildcard", ...braces],
			["a climb after **", ...climb],
		])("counts %s", (_label, file, text) => {
			expect(counts({ files: { [file]: text } })).toEqual({ G6: 1 });
		});

		it("mutations: G6's fail-closed branches removed from a copy lose their fixtures", async () => {
			const base = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
			try {
				for (const [from, [file, text]] of [
					["if (alternatives === null) return roots.length > 0;", braces],
					["if (target === null) return roots.length > 0;", climb],
				] as const) {
					const tree = { files: { [file]: text } };
					expect(counts(tree)).toEqual({ G6: 1 });
					const at = mutatedLibrary(base, [
						{
							file: "tools/verify/reserved-tripwire.ts",
							from,
							to: from.replace(/return .*;$/, "return false;"),
						},
					]);
					const copy = (await import(
						at("tools/verify/reserved-tripwire.ts")
					)) as typeof import("../reserved-tripwire.ts");
					expect([from, copy.tripwire(fixture(tree)).found.G6]).toEqual([from, []]);
				}
			} finally {
				rmSync(base, { recursive: true, force: true, maxRetries: 5 });
			}
		});

		// A dotless i upper-cases to I. No supported file system opens it for an i (NTFS's upcase table
		// keeps the two apart); it is read as Vitest's name to be safe.
		it("reads a config spelled with a dotless i as Vitest's, which upper-cases to the same name", () => {
			const name = `v${String.fromCharCode(0x131)}test.config.ts`;
			expect(counts({ files: { [`pkgs/a/${name}`]: setup } })).toEqual({ G6: 1 });
		});
	});

	describe("in package.json", () => {
		const manifest = (fields: Record<string, unknown>) =>
			counts({ files: { "pkgs/a/package.json": JSON.stringify({ name: "a", ...fields }) } });

		it("leaves package-relative entries, scripts, specs and other fields alone", () => {
			const fields = {
				description: `talks about zz-${word}`,
				main: "./src/index.ts",
				exports: { ".": "./src/index.ts", "./b": { import: "./src/b.ts" } },
				bin: { a: "./bin/a.mjs" },
				scripts: { test: "node ../kit/run.ts", lint: "biome check .", build: "tsc -b" },
				dependencies: { "@x/kit": "workspace:*", local: "link:../kit" },
			};
			expect(manifest(fields)).toEqual({});
		});

		it.each([
			["main", { main: `../zz-${word}/index.ts` }],
			["a jsnext:main into the allowed root", { "jsnext:main": "../zz-*/index.js" }],
			["a jsnext into the allowed root", { jsnext: "../zz-*/index.js" }],
			["an export's target by glob", { exports: { "./x": { import: "../zz-*/x.ts" } } }],
			["an import map", { imports: { "#x": `../zz-${word}/x.ts` } }],
			["a bin", { bin: { tool: `../zz-${word}/bin.mjs` } }],
			["a script's path", { scripts: { test: `node ../zz-${word}/run.ts` } }],
			["a script's glob", { scripts: { test: "vitest run --dir ../zz-*" } }],
			["a dependency's name", { dependencies: { [`pkg-${word}`]: "1.0.0" } }],
			["a bundled dependency's name", { bundledDependencies: [`pkg-${word}`] }],
			[
				"a peer's name in its meta",
				{ peerDependenciesMeta: { [`pkg-${word}`]: { optional: true } } },
			],
			["a link spec", { devDependencies: { x: `link:../zz-${word}` } }],
			["a file spec by glob", { optionalDependencies: { x: "file:../zz-*" } }],
		])("counts %s", (_label, fields) => {
			expect(manifest(fields)).toEqual({ G6: 1 });
		});

		// pnpm drops a local spec's protocol with the slashes before a dot, and turns backslashes into
		// slashes.
		const NORMALISED = [
			"workspace:../zz-*",
			"workspace:..\\zz-*",
			"link:/../zz-*",
			"file://./../zz-*",
		];

		it("counts a workspace: path spec whose normalised path reaches the allowed root by glob", () => {
			for (const spec of NORMALISED) {
				expect([spec, manifest({ dependencies: { x: spec } })]).toEqual([spec, { G6: 1 }]);
			}
		});

		it("the same test in a copy that drops only the protocol", async () => {
			const at = mutatedLibrary(copies, [
				{
					file: "tools/verify/reserved-tripwire.ts",
					from: '\t\t\t.replace(/^(?:file|link|workspace):\\/*([A-Z]:)/i, "$1")\n\t\t\t.replace(/^(?:file|link|workspace):(?:\\/*([~./]))?/, "$1");',
					to: '\t\t\t.replace(/^(?:file|link|workspace):/, "");',
				},
			]);
			const copy = (await import(
				at("tools/verify/reserved-tripwire.ts")
			)) as typeof import("../reserved-tripwire.ts");
			const counted = NORMALISED.map((spec) => {
				const text = JSON.stringify({ name: "a", dependencies: { x: spec } });
				return copy.tripwire(fixture({ files: { "pkgs/a/package.json": text } })).found.G6.length;
			});
			expect(counted).toEqual([1, 1, 0, 0]);
		});
	});

	describe("in tsconfig", () => {
		const tsconfig = (text: string) => counts({ files: { "pkgs/a/tsconfig.json": text } });

		it("leaves package-relative keys alone, and reads comments and trailing commas", () => {
			const text = [
				"{",
				"  // The shared settings.",
				'  "extends": "../../tsconfig.base.json",',
				'  "compilerOptions": {',
				'    "baseUrl": ".",',
				'    "paths": { "x": ["./node_modules/x/index.d.ts"] },',
				'    "types": ["node"],',
				'    "tsBuildInfoFile": "${configDir}/.cache/tsconfig.tsbuildinfo",',
				"  },",
				'  "include": ["**/*.ts"],',
				`  "exclude": ["../zz-*", "pkg-${word}"],`,
				'  /* project references */ "references": [{ "path": "../kit" }],',
				"}",
			].join("\n");
			expect(tsconfig(text)).toEqual({});
		});

		it.each([
			["a relative extends", { extends: `../zz-${word}/tsconfig.json` }],
			["a package extends", { extends: `pkg-${word}/tsconfig.json` }],
			["an include glob", { include: ["../zz-*/src"] }],
			["files", { files: [`../zz-${word}/x.ts`] }],
			["a reference", { references: [{ path: `../zz-${word}` }] }],
			["paths by glob", { compilerOptions: { paths: { "x/*": ["../zz-*/src/*"] } } }],
			[
				"paths at baseUrl",
				{ compilerOptions: { baseUrl: "..", paths: { "x/*": ["zz-*/src/*"] } } },
			],
			["rootDirs", { compilerOptions: { rootDirs: ["../zz-*"] } }],
			["typeRoots", { compilerOptions: { typeRoots: [`../zz-${word}/types`] } }],
			["an outDir", { compilerOptions: { outDir: `../zz-${word}/dist` } }],
			[
				"a tsBuildInfoFile",
				{ compilerOptions: { tsBuildInfoFile: `../zz-${word}/x.tsbuildinfo` } },
			],
			["types", { compilerOptions: { types: [`pkg-${word}`] } }],
			["a types path by glob", { compilerOptions: { types: ["../zz-*/types"] } }],
			[
				"paths from its own folder whatever baseUrl says",
				{ compilerOptions: { baseUrl: "sub", paths: { "x/*": ["../zz-*/src/*"] } } },
			],
		])("counts %s", (_label, value) => {
			expect(tsconfig(JSON.stringify(value))).toEqual({ G6: 1 });
		});

		// A glob's literal part meets an allowed root's folder as anyCase reads both: a long s or a
		// dotless i upper-cases to the folder's letters.
		it("counts an include glob into an allowed root's folder spelled with a long s or a dotless i", () => {
			const spikes = `spikes/zz-${word}/`;
			const folders = [
				"spikes",
				`${String.fromCharCode(0x17f)}pikes`,
				`sp${String.fromCharCode(0x131)}kes`,
			];
			for (const folder of folders) {
				const include = [`../../${folder}/zz-*/**/*.ts`];
				const files = {
					"pnpm-workspace.yaml": "packages:\n  - pkgs/*\n  - spikes/*\n",
					[`${spikes}package.json`]: "",
					[`${spikes}src/index.ts`]: "",
					"pkgs/a/tsconfig.json": JSON.stringify({ include }),
				};
				expect([folder, counts({ files, roots: [root, spikes] })]).toEqual([folder, { G6: 1 }]);
			}
		});

		// A part with a wildcard is matched as anyCase reads it too: a long s, a dotless i or the
		// Kelvin sign there reads as the folder's letter.
		const spikes = `spikes/zz-${word}/`;
		const wildcards = [
			"spike*",
			`${String.fromCharCode(0x17f)}pike*`,
			`sp${String.fromCharCode(0x131)}ke*`,
			`spi${String.fromCharCode(0x212a)}e*`,
		];
		const throughPart = (part: string): Readonly<Record<string, string>> => ({
			"pnpm-workspace.yaml": "packages:\n  - pkgs/*\n  - spikes/*\n",
			[`${spikes}package.json`]: "",
			[`${spikes}src/index.ts`]: "",
			"pkgs/a/tsconfig.json": JSON.stringify({ include: [`../../${part}/zz-*/**/*.ts`] }),
		});

		it("counts an include glob into an allowed root's folder through a wildcard part spelled with a long s, a dotless i or the Kelvin sign", () => {
			for (const part of wildcards) {
				const found = counts({ files: throughPart(part), roots: [root, spikes] });
				expect([part, found]).toEqual([part, { G6: 1 }]);
			}
		});

		it("the same test in a copy that matches a wildcard part as written", async () => {
			const file = "tools/verify/reserved-tripwire.ts";
			const at = mutatedLibrary(copies, [
				{
					file,
					from: "const [pattern, name] = [anyCase(given), anyCase(folder)];",
					to: "const [pattern, name] = [given, anyCase(folder)];",
				},
				{
					file,
					from: "if (!/[*?[]/.test(pattern)) return pattern === name;",
					to: "if (!/[*?[]/.test(pattern)) return anyCase(pattern) === name;",
				},
			]);
			const copy = (await import(at(file))) as typeof import("../reserved-tripwire.ts");
			const counted = wildcards.map((part) => {
				const tree = fixture({ files: throughPart(part), roots: [root, spikes] });
				return copy.tripwire(tree).found.G6.length;
			});
			expect(counted).toEqual([1, 0, 0, 0]);
		});

		// tsc reads an include whose last part has no dot or wildcard as that folder and everything
		// below it, and reads a project that no layer gives include or files from its own folder down.
		const FOLDERS: readonly (readonly [string, string, object, "folder" | "project"])[] = [
			["an include of its parent folder", "pkgs/a/tsconfig.json", { include: [".."] }, "folder"],
			[
				"an include of the root from a package",
				"pkgs/a/tsconfig.json",
				{ include: ["../.."] },
				"folder",
			],
			[
				"an include of its parent folder with a slash",
				"pkgs/a/tsconfig.json",
				{ include: ["src", "../"] },
				"folder",
			],
			[
				"an include naming the allowed root's parent folder",
				"tools/x/tsconfig.json",
				{ include: ["src", "../../pkgs"] },
				"folder",
			],
			[
				"an include of its own folder above the allowed root",
				"pkgs/tsconfig.json",
				{ include: ["."] },
				"folder",
			],
			["no include above the allowed root", "pkgs/tsconfig.json", {}, "project"],
			["no include in the root", "tsconfig.json", {}, "project"],
			[
				"an include of the allowed root's parent from the root",
				"tsconfig.json",
				{ include: ["pkgs"] },
				"folder",
			],
		];

		it.each(FOLDERS)("counts %s", (_label, file, value) => {
			expect(counts({ files: { [file]: JSON.stringify(value) } })).toEqual({ G6: 1 });
		});

		it("leaves a package's own folder and a project with no include in a package folder alone", () => {
			expect(tsconfig("{}")).toEqual({});
			expect(tsconfig(JSON.stringify({ include: ["."] }))).toEqual({});
		});

		it.each(FOLDERS)(
			"counts %s, until a copy drops the folder reading or the project pass",
			async (_label, file, value, reading) => {
				const copy = await copyWith([
					reading === "folder"
						? {
								file: TRIPWIRE_FILE,
								from: "at(dir, key)(includeGlob(dir, text))",
								to: "at(dir, key)(text)",
							}
						: {
								file: TRIPWIRE_FILE,
								from: 'if (reach("**/*", dirOf(project), "tsconfig:include")) add("G6", project);',
								to: "",
							},
				]);
				const tree = { files: { [file]: JSON.stringify(value) } };
				expect(counts(tree)).toEqual({ G6: 1 });
				expect(counts(tree, copy.tripwire)).toEqual({});
			},
		);

		// The glob's literal part spells the root's folder in another case and names no reserved word,
		// so only the case-blind match counts it.
		it("counts an include naming the root's folder in another case, on every platform", () => {
			expect(tsconfig(JSON.stringify({ include: [`../ZZ-${word}/src`] }))).toEqual({ G6: 1 });
			expect(tsconfig(JSON.stringify({ include: ["../ZZ-*/src"] }))).toEqual({ G6: 1 });
		});

		it("counts a base's leading ${configDir} at each project that extends it", () => {
			const extended = (base: object) =>
				counts({
					files: {
						"tsconfig.base.json": JSON.stringify(base),
						"pkgs/a/tsconfig.json": JSON.stringify({ extends: "../../tsconfig.base.json" }),
					},
				});
			expect(extended({ include: ["${configDir}/.."] })).toEqual({ G6: 1 });
			// From the base's own folder this one would reach the allowed root; from the project's it
			// doesn't, and the base, which sets neither include nor files, is no project.
			expect(extended({ compilerOptions: { typeRoots: ["${configDir}/pkgs/zz-*"] } })).toEqual({});
		});
	});

	describe("in turbo.json", () => {
		const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
		// Shaped like the repository's: hashing inputs and env names may name anything, and globs
		// stay inside the package that runs the task.
		const rootTurbo = {
			$schema: "./node_modules/turbo/schema.json",
			cacheDir: ".turbo/cache",
			globalDependencies: ["pkgs/*/package.json"],
			globalEnv: ["pkgs/*"],
			globalPassThroughEnv: ["pkgs/*"],
			tasks: {
				build: {
					dependsOn: ["^build"],
					outputs: ["dist/**", "!dist/cache/**", "**/*.tsbuildinfo"],
				},
				test: {
					dependsOn: ["a#build", "//#lint", "^build"],
					inputs: [
						"$TURBO_DEFAULT$",
						"$TURBO_ROOT$/pkgs/*/ci.json",
						"$TURBO_ROOT$/pkgs/*/**/Cargo.toml",
					],
					env: ["../*"],
					passThroughEnv: ["../*"],
					cache: false,
				},
				dev: { with: ["a#watch"], persistent: true },
				"//#lint": { outputs: [".cache/lint/**"] },
				"a#build": { outputs: ["dist/**"] },
			},
		};
		const packageTurbo = {
			$schema: "../../node_modules/turbo/schema.json",
			extends: ["//"],
			tasks: {
				test: { inputs: ["$TURBO_DEFAULT$", "$TURBO_ROOT$/pkgs/*/x"], outputs: ["coverage/**"] },
			},
		};
		const withTask = (task: string, config: unknown): string =>
			json({ ...rootTurbo, tasks: { ...rootTurbo.tasks, [task]: config } });

		it("leaves inputs, env names, the schema and package-relative globs alone", () => {
			const files = { "turbo.json": json(rootTurbo), "pkgs/a/turbo.json": json(packageTurbo) };
			expect(counts({ files })).toEqual({});
		});

		it.each([
			[
				"an output into the root from $TURBO_ROOT$",
				withTask("build", { outputs: [`$TURBO_ROOT$/pkgs/zz-${word}/**`] }),
			],
			[
				"an output glob anchored at $TURBO_ROOT$",
				withTask("build", { outputs: ["$TURBO_ROOT$/pkgs/*/x"] }),
			],
			[
				"a sibling's output glob from every package",
				withTask("build", { outputs: ["../zz-*/**"] }),
			],
			["a root task's output glob", withTask("//#build", { outputs: ["pkgs/*/dist/**"] })],
			[
				"dependsOn a package that isn't an ordinary one",
				withTask("test", { dependsOn: ["seven#build"] }),
			],
			["dependsOn a reserved package", withTask("test", { dependsOn: [`zz-${word}#build`] })],
			["with a package that isn't an ordinary one", withTask("dev", { with: ["seven#dev"] })],
			["a task of a package that isn't an ordinary one", withTask("seven#build", { cache: false })],
			["any other task key", withTask("build", { extra: ["../zz-*/y"] })],
			["any other top-level key", json({ ...rootTurbo, futureKey: "pkgs/zz-*/x" })],
			["a cacheDir into the root", json({ ...rootTurbo, cacheDir: "pkgs/zz-*/cache" })],
			["an extends at the top", json({ ...rootTurbo, extends: ["other"] })],
		])("counts %s", (_label, text) => {
			expect(counts({ files: { "turbo.json": text } })).toEqual({ G6: 1 });
		});

		it.each([
			[
				"a sibling's output glob",
				{ ...packageTurbo, tasks: { build: { outputs: ["../zz-*/**"] } } },
			],
			["an extends other than the root", { ...packageTurbo, extends: ["//", "other"] }],
		])("counts %s in a package's turbo.json", (_label, value) => {
			const files = { "turbo.json": json(rootTurbo), "pkgs/a/turbo.json": json(value) };
			expect(counts({ files })).toEqual({ G6: 1 });
		});

		it("refuses turbo.jsonc by name, without reading it", () => {
			const input = fixture({ files: { "turbo.jsonc": "{}", "pkgs/a/turbo.jsonc": "{}" } });
			expect(tripwire(input).found.G6).toEqual(["pkgs/a/turbo.jsonc", "turbo.jsonc"]);
			expect(input.reads.filter((file) => file.endsWith(".jsonc"))).toEqual([]);
		});

		// A long s upper-cases to S. NTFS keeps it apart from an s; case-insensitive APFS is taken to
		// fold names as Unicode does, which reads one as the other (untested on macOS). Refused either
		// way.
		it("refuses a turbo.jsonc spelled with a long s, which upper-cases to the same name", () => {
			const name = `turbo.j${String.fromCharCode(0x17f)}onc`;
			const input = fixture({ files: { [`pkgs/a/${name}`]: "{}" } });
			expect(tripwire(input).found.G6).toEqual([`pkgs/a/${name}`]);
			expect(input.reads.includes(`pkgs/a/${name}`)).toBe(false);
		});
	});

	describe("in HTML", () => {
		const page = (text: string) => counts({ files: { "pkgs/a/index.html": text } });

		it("leaves page-relative and absolute URLs alone", () => {
			const text =
				'<!doctype html>\n<link rel="stylesheet" href="./style.css">\n<script type="module" src="/src/main.ts"></script>\n<a href="https://example.com/x">x</a>\n';
			expect(page(text)).toEqual({});
		});

		it.each([
			["a script", `<script type="module" src="../zz-${word}/main.ts"></script>`],
			["a stylesheet by glob", "<link rel='stylesheet' href='../zz-*/x.css'>"],
			["an unquoted image", `<img src=../zz-${word}/a.png>`],
			[
				"a script after a title that holds a comment opener",
				`<title><!--</title>\n<script type="module" src="../zz-${word}/main.ts"></script>\n<title>--></title>`,
			],
		])("counts %s", (_label, text) => {
			expect(page(text)).toEqual({ G6: 1 });
		});

		it("counts an inline module script and an import map target into the allowed root, and a character-referenced src", () => {
			for (const text of [
				'<script type="module">import "../zz-*/x.js";</script>',
				'<script type="importmap">{ "imports": { "x": "../zz-*/x.js" } }</script>',
				'<img src="../zz-&#42;/x.png" alt="">',
				'<img srcset="./a.png 1x, ../zz-*/b.png 2x" alt="">',
				'<div style="background: url(../zz-*/c.png)"></div>',
				"<style>.a { background: url(../zz-*/d.png); }</style>",
			]) {
				expect([text, page(text)]).toEqual([text, { G6: 1 }]);
			}
		});

		it("leaves a commented-out reference alone, and counts a page whose comment is still open at its end as one it can't read", () => {
			expect(page(`<!-- <script src="../zz-${word}/x.js"></script> -->\n`)).toEqual({});
			expect(page("<p>x</p>\n<!-- open\n")).toEqual({ G10a: 1 });
		});
	});

	describe("in CSS", () => {
		const style = (text: string) => counts({ files: { "pkgs/a/src/a.css": text } });

		it("leaves web URLs, folder-relative files and comments alone", () => {
			const text = [
				'@import "./b.css";',
				".a { background: url(img/a.png), url(https://example.com/zz-x.png); }",
				`/* .b { background: url(../../zz-${word}/x.png); } */`,
			].join("\n");
			expect(style(text)).toEqual({});
		});

		it.each([
			["a url() into the allowed root by wildcard", ".a { background: url(../../zz-*/x.png); }"],
			["an @import naming a reserved word", `@import "../../zz-${word}/x.css";`],
			["a root-relative url() from the folder", ".a { background: url(/../../zz-*/x.png); }"],
			["an @IMPORT in upper case into the allowed root by wildcard", '@IMPORT "../../zz-*/x.css";'],
		])("counts %s", (_label, text) => {
			expect(style(text)).toEqual({ G6: 1 });
		});

		it("counts a stylesheet whose comment is still open at its end as one it can't read", () => {
			expect(style(".a { color: red; }\n/* open\n")).toEqual({ G10a: 1 });
		});
	});

	it("counts a file once, however many pointers it holds", () => {
		const text = `import "../../zz-${word}/a.ts";\nimport "../../zz-${word}/b.ts";\n`;
		expect(counts({ files: { "pkgs/a/src/x.ts": text } })).toEqual({ G6: 1 });
	});
});

describe("G7: the allowed set", () => {
	const rootFiles = [`${root}package.json`, `${root}src/index.ts`];

	it("lets an allowed root or document be absent", () => {
		expect(counts({ without: [...rootFiles, doc] })).toEqual({});
	});

	it.each([
		[
			"an allowed root with files but no tracked package.json",
			{ without: [`${root}package.json`] },
		],
		[
			"an allowed root whose package.json isn't tracked",
			{ without: [`${root}package.json`], untracked: { [`${root}package.json`]: "" } },
		],
		[
			"an allowed root outside the workspace globs",
			{ files: { "pnpm-workspace.yaml": "packages:\n  - other/*\n" } },
		],
		[
			"an allowed root two levels below its glob",
			{
				roots: [`pkgs/a/zz-${word}/`],
				without: rootFiles,
				files: { [`pkgs/a/zz-${word}/package.json`]: "" },
			},
		],
		["an allowed root that isn't reserved-named", { roots: ["pkgs/plain/"], without: rootFiles }],
		["an allowed document outside docs/", { docs: [`spec/${word}.md`], without: [doc] }],
		[
			"an allowed document that isn't Markdown",
			{ docs: [`docs/notes/${word}.ts`], without: [doc] },
		],
		["an allowed document that climbs out", { docs: [`docs/../${word}.md`], without: [doc] }],
	])("counts %s", (_label, tree: Tree) => {
		expect(counts(tree)).toEqual({ G7: 1 });
	});

	it("counts an allowed root without its trailing slash, whose files are then strays", () => {
		expect(counts({ roots: [root.slice(0, -1)] })).toEqual({ G1: 2, G7: 1 });
	});

	it.each([
		["no packages: list", { files: { "pnpm-workspace.yaml": "minimumReleaseAge: 1\n" } }],
		["no workspace file", { without: ["pnpm-workspace.yaml"] }],
	])("counts a workspace with %s, and the root it can't place", (_label, tree: Tree) => {
		const { found } = tripwire(fixture(tree));
		same(found.G7, [root, "pnpm-workspace.yaml"].toSorted());
	});

	describe("reads pnpm-workspace.yaml as reserved-tests.ts does", () => {
		const made: string[] = [];
		afterAll(() => {
			for (const dir of made) rmSync(dir, { recursive: true, force: true });
		});

		it.each([
			["the approved form", "packages:\n  - pkgs/*\n  - tools/*\n\nminimumReleaseAge: 1440\n"],
			[
				"CRLF lines, comments and trailing spaces",
				"\uFEFFpackages:\r\n  - pkgs/*  \r\n  # later\r\n\r\n  - solo\r\n",
			],
			["a list without pkgs/*", "packages:\n  - tools/*\n  - solo\n"],
			["no packages: key", "minimumReleaseAge: 1\n"],
			["an empty list", "packages:\n\nminimumReleaseAge: 1\n"],
			["a flow list", "packages: [pkgs/*]\n"],
			["a list at the key's own indent", "packages:\n- pkgs/*\n"],
			["a deeper indent", "packages:\n    - pkgs/*\n"],
			["a tab indent", "packages:\n\t- pkgs/*\n"],
			["a quoted glob", "packages:\n  - 'pkgs/*'\n"],
			["an entry with a comment", "packages:\n  - pkgs/* # all\n"],
			["a negated glob", "packages:\n  - pkgs/*\n  - '!pkgs/x'\n"],
			["a recursive glob", "packages:\n  - pkgs/**\n"],
			["a parent folder", "packages:\n  - ../pkgs/*\n"],
			["a second packages: key", "packages:\n  - pkgs/*\npackages:\n  - tools/*\n"],
			["a lone carriage return", "packages:\r  - pkgs/*\n"],
			["a key inside the list", "packages:\n  - pkgs/*\n  extra: 1\n"],
		])("%s", (_label, text) => {
			const dir = mkdtempSync(path.join(tmpdir(), "draftyak-tripwire-workspace-"));
			made.push(dir);
			writeFileSync(path.join(dir, "pnpm-workspace.yaml"), text);
			let helper: string;
			try {
				helper = workspaceGlobs(dir).includes("pkgs/*") ? "places the root" : "lacks pkgs/*";
			} catch {
				helper = "unreadable";
			}
			const g7 = counts({ files: { "pnpm-workspace.yaml": text } }).G7;
			const rules = g7 === undefined ? "places the root" : g7 === 1 ? "lacks pkgs/*" : "unreadable";
			expect(rules).toBe(helper);
		});
	});
});

describe("G8a: tracked links and submodules", () => {
	it("leaves executable files alone", () => {
		expect(counts({ modes: { "pkgs/a/bin/run.sh": "100755" } })).toEqual({});
	});

	it.each([
		["a symlink", "pkgs/a/src/link.ts", "120000"],
		["a submodule", "pkgs/a/vendor", "160000"],
		["a symlink inside the allowed root", `${root}src/link.ts`, "120000"],
	])("counts %s, without reading it", (_label, file, mode) => {
		const input = fixture({ modes: { [file]: mode } });
		same(tripwire(input).found.G8a, [file]);
		expect(input.reads.includes(file)).toBe(false);
	});
});

describe("G9: lockfile lines", () => {
	const lockfile = (importers: string, packages = ""): string =>
		`lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\n${importers}\npackages:\n${packages}`;
	const own = `  pkgs/zz-${word}:\n    dependencies:\n      y:\n        specifier: 1.0.0\n        version: 1.0.0\n`;
	const plain =
		"  pkgs/a:\n    dependencies:\n      '@x/kit':\n        specifier: workspace:*\n        version: link:../kit\n";
	const lines = (text: string, file = "pnpm-lock.yaml") => counts({ files: { [file]: text } });

	it.each([
		["its plain form", own],
		["a quoted key", `  'pkgs/zz-${word}':\n    dependencies: {}\n`],
		["an empty importer", `  pkgs/zz-${word}: {}\n`],
	])("leaves the allowed root's own importer key alone, in %s", (_label, importer) => {
		expect(lines(lockfile(`${plain}\n${importer}`))).toEqual({});
	});

	it("counts another importer's link into the allowed root", () => {
		const linked = `  pkgs/a:\n    dependencies:\n      x:\n        specifier: link:../zz-${word}\n        version: link:../zz-${word}\n`;
		expect(lines(lockfile(`${linked}\n${own}`))).toEqual({ G9: 2 });
	});

	it("counts another importer's line that names a reserved package", () => {
		const named = `  pkgs/a:\n    dependencies:\n      pkg-${word}:\n        specifier: 1.0.0\n        version: 1.0.0\n`;
		expect(lines(lockfile(`${named}\n${own}`))).toEqual({ G9: 1 });
	});

	it("counts the root's key outside importers: and in another lockfile", () => {
		const outside = `\n  pkgs/zz-${word}:\n    resolution: {integrity: sha512-x}\n`;
		expect(lines(lockfile(plain, outside))).toEqual({ G9: 1 });
		expect(lines(lockfile(own), "pkgs/a/pnpm-lock.yaml")).toEqual({ G9: 1 });
	});

	it("names each counted line by its number", () => {
		const named = `  pkgs/a:\n    dependencies:\n      pkg-${word}:\n        specifier: 1.0.0\n`;
		const { found } = tripwire(fixture({ files: { "pnpm-lock.yaml": lockfile(named) } }));
		same(found.G9, ["pnpm-lock.yaml:9"]);
	});
});

describe("G6 and G9: what a pinned file connects", () => {
	const name = `@x/held-${word}`;
	const file = "pkgs/a/src/held.ts";
	const pins = {
		held: [{ file, root, name, specifiers: [`${name}/x`] }],
		links: [{ importer: "pkgs/a", name, link: `../zz-${word}` }],
	};
	const manifest = (json: unknown, dir = "pkgs/a") => ({
		[`${dir}/package.json`]: JSON.stringify(json),
	});
	const lockfile = (importer: string, field: string, spec: string, link: string, own = name) => ({
		"pnpm-lock.yaml": `lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\n  ${importer}:\n    ${field}:\n      '${own}':\n        specifier: ${spec}\n        version: link:${link}\n\npackages:\n`,
	});

	// Each with the pins and without them.
	it.each<[string, Readonly<Record<string, string>>, object, object]>([
		[
			"the file's import() of its package",
			{ [file]: `export const load = () => import("${name}/x");\n` },
			{},
			{ G6: 1 },
		],
		[
			"the package's name in the dependencies of the package that holds the file",
			manifest({ dependencies: { [name]: "workspace:*", y: "1.0.0" } }),
			{},
			{ G6: 1 },
		],
		[
			"the lines of that link in the root lockfile",
			lockfile("pkgs/a", "dependencies", "workspace:*", `../zz-${word}`),
			{},
			{ G9: 2 },
		],
		[
			"the package's folder name in the list itself",
			{ "tools/verify/lib/allowed.ts": `export const ROOTS = ["zz-${word}/"];\n` },
			{},
			{},
		],
	])("lets through %s", (_label, files, held, without) => {
		expect(counts({ files, pins })).toEqual(held);
		expect(counts({ files })).toEqual(without);
	});

	it.each<[string, Readonly<Record<string, string>>, object]>([
		["another module of the package", { [file]: `void import("${name}/y");\n` }, { G6: 1 }],
		["a static import of it", { [file]: `import { x } from "${name}/x";\n` }, { G6: 1 }],
		["a re-export of it", { [file]: `export { x } from "${name}/x";\n` }, { G6: 1 }],
		["a require of it", { [file]: `require("${name}/x");\n` }, { G6: 1 }],
		["a path into its folder", { [file]: `void import("../../zz-${word}/x.ts");\n` }, { G6: 1 }],
		["a longer name than its own", { [file]: `void import("${name}/xy");\n` }, { G6: 1 }],
		["its import() in another file", { "pkgs/a/src/x.ts": `import("${name}/x");\n` }, { G6: 1 }],
		[
			"the name in a dev dependency",
			manifest({ devDependencies: { [name]: "workspace:*" } }),
			{ G6: 1 },
		],
		[
			"the name under another spec",
			manifest({ dependencies: { [name]: "workspace:^" } }),
			{ G6: 1 },
		],
		[
			"the name as a script",
			manifest({ dependencies: {}, scripts: { x: `node ${name}` } }),
			{ G6: 1 },
		],
		["another name", manifest({ dependencies: { [`@x/y-${word}`]: "workspace:*" } }), { G6: 1 }],
		[
			"another package's dependency",
			manifest({ dependencies: { [name]: "workspace:*" } }, "pkgs/b"),
			{ G6: 1 },
		],
		[
			"another importer's link",
			lockfile("pkgs/b", "dependencies", "workspace:*", `../zz-${word}`),
			{ G9: 2 },
		],
		[
			"the link under another field",
			lockfile("pkgs/a", "devDependencies", "workspace:*", `../zz-${word}`),
			{ G9: 2 },
		],
		[
			"the link with another spec",
			lockfile("pkgs/a", "dependencies", "workspace:^", `../zz-${word}`),
			{ G9: 2 },
		],
		[
			"the link to another folder",
			lockfile("pkgs/a", "dependencies", "workspace:*", `../y-${word}`),
			{ G9: 2 },
		],
		[
			"a link by another name",
			lockfile("pkgs/a", "dependencies", "workspace:*", `../zz-${word}`, `@x/y-${word}`),
			{ G9: 2 },
		],
	])("still counts %s", (_label, files, found) => {
		expect(counts({ files, pins })).toEqual(found);
		expect(counts({ files })).toEqual(found);
	});

	it("lets the link's lines through in the root lockfile alone, whatever its line ends, below the importer's own field", () => {
		const lines = (at: string): string =>
			`${at}'${name}':\n${at}  specifier: workspace:*\n${at}  version: link:../zz-${word}\n`;
		const start = "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\n";
		const y = "    dependencies:\n      y:\n        specifier: 1.0.0\n        version: 1.0.0\n\n";
		const own = `${start}  pkgs/a:\n    dependencies:\n${lines("      ")}\npackages:\n`;
		for (const [path, text, found] of [
			["pnpm-lock.yaml", own, {}],
			["pnpm-lock.yaml", own.replaceAll("\n", "\r\n"), {}],
			["docs/pnpm-lock.yaml", own, { G9: 2 }],
			// Without a field, after an importer that has one.
			["pnpm-lock.yaml", `${start}  pkgs/b:\n${y}  pkgs/a:\n${lines("      ")}`, { G9: 2 }],
			// Under a key that is no importer's, after the one that may have them.
			[
				"pnpm-lock.yaml",
				`${start}  pkgs/a: {}\n\n  ? pkgs/b\n  :\n    dependencies:\n${lines("      ")}`,
				{ G9: 2 },
			],
			// Outside the importers, below none and below a key of the importer's name.
			["pnpm-lock.yaml", `${start}  pkgs/a:\n${y}packages:\n${lines("      ")}`, { G9: 2 }],
			[
				"pnpm-lock.yaml",
				`${start}packages:\n\n  pkgs/a:\n    dependencies:\n${lines("      ")}`,
				{ G9: 2 },
			],
		] as const) {
			const files = { [path]: text };
			expect([text, counts({ files, pins })]).toEqual([text, found]);
			expect([text, counts({ files })]).toEqual([text, { G9: 2 }]);
		}
	});

	it("counts a reserved package's folder name in a string of any other module, once one is connected", () => {
		for (const [other, text] of [
			["pkgs/a/src/allowed.ts", `export const ROOTS = ["zz-${word}/"];\n`],
			["pkgs/a/src/ids.ts", `export const IDS = ["x", "zz-${word}"];\n`],
			["pkgs/a/src/ids.ts", `export const at = \`plugins/ZZ-${word.toUpperCase()}/src\`;\n`],
			["pkgs/a/test/ids.test.ts", `expect(ids).toEqual(["zz-${word}"]);\n`],
		] as const) {
			const files = { [other]: text };
			expect([other, counts({ files, pins })]).toEqual([other, { G6: 1 }]);
			expect([other, counts({ files })]).toEqual([other, {}]);
		}
		const files = { "pkgs/a/src/ids.ts": `// zz-${word}\nexport const id = "zz-x";\n` };
		expect(counts({ files, pins })).toEqual({});
	});
});

describe("pinnedReaches: a file a pinned one leads to", () => {
	const roots = [root, `pkgs/yy-${word}/`];
	const at = (file: string): string => `${root}${file}`;

	it.each([
		["a path in its package", "src/a.ts", 'import "./b.ts";\n'],
		["its package's folder by path", "src/a.ts", `import "../../zz-${word}/src/b.ts";\n`],
		["a path into another allowed root", "src/a.ts", `import "../../yy-${word}/src/b.ts";\n`],
		[
			"an ordinary path and an ordinary name",
			"src/a.ts",
			'import "../../a/src/b.ts";\nimport "y";\n',
		],
		["the word in plain text", "src/a.ts", `export const title = "The ${word} plan";\n`],
		[
			"a tsconfig that extends one in it",
			"tsconfig.json",
			`{ "extends": "../zz-${word}/base.json" }\n`,
		],
		["its own name in its package.json", "package.json", `{ "name": "@x/zz-${word}" }\n`],
		["a stylesheet's URL in it", "src/a.css", `@import url("../../zz-${word}/b.css");\n`],
		["its own folder, without a file", "src/a.ts", `import "../../zz-${word}";\n`],
		["a page's script in it", "src/a.html", `<script src="../../zz-${word}/b.js"></script>\n`],
		["a file no reader reads", "src/a.sql", `-- @x/yy-${word}\n`],
	])("names no reserved package by %s", (_label, file, text) => {
		expect(pinnedReaches(at(file), text, roots)).toBe(false);
	});

	it.each([
		["a reserved package's name", "src/a.ts", `import "@x/zz-${word}/b";\n`],
		["a vendor's package of a reserved name", "src/a.ts", `import "@${word}/sdk";\n`],
		["a reserved path outside the allowed roots", "src/a.ts", `import "../../xx-${word}/b.ts";\n`],
		["a path past a root's own name", "src/a.ts", `import "../../zz-${word}-x/b.ts";\n`],
		["an absolute path", "src/a.ts", `import "/pkgs/zz-${word}/src/b.ts";\n`],
		[
			"a glob that also leaves them",
			"src/a.ts",
			`import.meta.glob("../../{zz,xx}-${word}/*.ts");\n`,
		],
		[
			"a reserved dependency",
			"package.json",
			`{ "dependencies": { "@x/yy-${word}": "workspace:*" } }\n`,
		],
		[
			"a tsconfig that extends one outside",
			"tsconfig.json",
			`{ "extends": "../xx-${word}/base.json" }\n`,
		],
		["a page's script outside", "src/a.html", `<script src="../../xx-${word}/b.js"></script>\n`],
		["a stylesheet's URL outside", "src/a.css", `@import url("../../xx-${word}/b.css");\n`],
		["an absolute URL", "src/a.css", `@import url("/pkgs/zz-${word}/b.css");\n`],
		["a path with backslashes", "src/a.ts", `import "..\\..\\xx-${word}\\b.ts";\n`],
		["a glob that climbs", "src/a.ts", `import.meta.glob("./**/../../xx-${word}/*.ts");\n`],
		[
			"a runner config's folder",
			"vitest.config.ts",
			`export default { test: { dir: "../xx-${word}/a" } };\n`,
		],
		[
			"a runner config's absolute one",
			"vitest.config.ts",
			`export default { test: { dir: "/var/${word}/a" } };\n`,
		],
		[
			"a tsconfig's folder placeholder",
			"tsconfig.json",
			`{ "include": ["\${configDir}/../xx-${word}/a.ts"] }\n`,
		],
	])("names one by %s", (_label, file, text) => {
		expect(pinnedReaches(at(file), text, roots)).toBe(true);
	});
});

describe("G10: failing closed", () => {
	it("passes a tracked file the working tree doesn't hold, which the gate checks itself", () => {
		expect(counts({ modes: { "pkgs/a/src/gone.ts": "100644" } })).toEqual({});
	});

	it.each([
		["a Cargo manifest", { files: { "pkgs/r/Cargo.toml": "" }, unreadable: ["pkgs/r/Cargo.toml"] }],
		["a module", { unreadable: ["pkgs/a/src/b.ts"] }],
		["a manifest that doesn't parse", { files: { "pkgs/a/package.json": '{ "name": ' } }],
		[
			"a package.json whose string holds a raw line feed",
			{ files: { "pkgs/a/package.json": '{ "name": "a", "description": "two\nlines" }\n' } },
		],
		["a tsconfig that doesn't parse", { files: { "pkgs/a/tsconfig.json": "{ include: [] }" } }],
		[
			"a tsconfig whose // comment a lone carriage return ends",
			{ files: { "pkgs/a/tsconfig.json": `{ // the sources${CR}"include": [".."]\n}\n` } },
		],
		["a turbo.json that isn't an object", { files: { "turbo.json": "[]" } }],
		[
			"a turbo.json that gives a key twice",
			{ files: { "turbo.json": '{ "tasks": {}, "tasks": { "x": {} } }\n' } },
		],
		[
			"a turbo.json whose // comment U+2028 ends",
			{ files: { "turbo.json": `{ // the tasks${LS}"tasks": {}\n}\n` } },
		],
		["an index mode git never writes", { modes: { "pkgs/a/src/odd.ts": "100664" } }],
	])("counts %s it can't read", (_label, tree: Tree) => {
		expect(counts(tree)).toEqual({ G10a: 1 });
	});

	it("counts a module whose scan ends inside a template or a block comment", () => {
		for (const [file, text] of [
			["pkgs/a/src/x.ts", "export const t = `open;\n"],
			["pkgs/a/src/x.ts", "export const t = `${open;\n"],
			["pkgs/a/src/x.ts", "export {};\n/* open\n"],
			["pkgs/a/vitest.config.ts", "export default `open;\n"],
		] as const) {
			expect([file, text, counts({ files: { [file]: text } })]).toEqual([file, text, { G10a: 1 }]);
		}
		expect(counts({ files: { "pkgs/a/src/x.ts": "export const t = `${`in`}`;\n" } })).toEqual({});
	});

	it("counts a module that reads two ways where the token before a slash can't settle it", () => {
		const text = 'exports.v = {} / require("../../zz-x/a.cjs") / 1;\n';
		expect(counts({ files: { "pkgs/a/src/x.cjs": text } })).toEqual({ G10a: 1 });
		const typed =
			'function f<T>(): number { return 1; }\nexport const v = f<string> / import("../../zz-x/a.js") / 1;\n';
		expect(counts({ files: { "pkgs/a/src/y.ts": typed } })).toEqual({ G10a: 1 });
	});

	it("counts an unreadable workspace file, and the root it can't place", () => {
		expect(counts({ unreadable: ["pnpm-workspace.yaml"] })).toEqual({ G7: 1, G10a: 1 });
	});

	it.each([
		["the index", 128, "entries"],
		["the untracked files", 127, "untracked"],
	] as const)("checks nothing when listing %s fails", (_label, code, list) => {
		const input = fixture({ files: { [`pkgs/p/x-${word}.ts`]: "" } });
		const failed = { gitExit: code };
		const problems = tripwire(
			list === "entries" ? { ...input, entries: failed } : { ...input, untracked: failed },
		);
		expect(input.reads.length).toBe(0);
		expect(tripwireLines(problems, true)).toEqual([
			`reserved tripwire: git exited ${code}; nothing was checked`,
			STOP_LINE,
		]);
	});
});

// Each rule's own fixture, which only that rule counts.
const ONLY: readonly (readonly [TripwireKind, string, Tree])[] = [
	["G1", "a document that isn't an allowed one", { files: { [`docs/${word}.md`]: "" } }],
	["G2", "a Rust source in the allowed root", { files: { [`${root}src/x.rs`]: "" } }],
	["G3", "a Cargo feature key", { files: { "pkgs/r/Cargo.toml": "[features]\nreserved = []\n" } }],
	["G4", "a custom cfg", { files: { "pkgs/r/src/lib.rs": "#[cfg(reserved)]\nmod m;\n" } }],
	[
		"G5",
		"a raw string in ordinary Rust",
		{ files: { "pkgs/r/src/lib.rs": `const V: &str = r#"zz-${word}"#;\n` } },
	],
	[
		"G6",
		"a static import into the allowed root",
		{ files: { "pkgs/a/src/x.ts": `import { x } from "../../zz-${word}/x.ts";\n` } },
	],
	["G7", "an allowed document outside docs/", { docs: [`spec/${word}.md`], without: [doc] }],
	["G8a", "a tracked symlink", { modes: { "pkgs/a/src/link.ts": "120000" } }],
	[
		"G9",
		"another importer's line that names a reserved package",
		{
			files: {
				"pnpm-lock.yaml": `lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\n  pkgs/a:\n    dependencies:\n      pkg-${word}:\n        specifier: 1.0.0\n        version: 1.0.0\n\npackages:\n`,
			},
		},
	],
	["G10a", "a module it can't read", { unreadable: ["pkgs/a/src/b.ts"] }],
];

describe("mutations: each rule removed lets its own fixture through", () => {
	const ruled = (
		tree: Tree,
		rules: readonly TripwireKind[],
	): Partial<Record<TripwireKind, number>> =>
		Object.fromEntries(
			Object.entries(tripwire({ ...fixture(tree), rules }).found)
				.filter(([, items]) => items.length > 0)
				.map(([kind, items]) => [kind, items.length]),
		);

	it("runs every rule, in order, unless told otherwise", () => {
		expect(TRIPWIRE_RULES).toEqual(["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8a", "G9", "G10a"]);
		expect(ONLY.map(([kind]) => kind)).toEqual(TRIPWIRE_RULES);
		for (const [, , tree] of ONLY) expect(ruled(tree, TRIPWIRE_RULES)).toEqual(counts(tree));
	});

	it.each(ONLY)("%s: %s", (kind, _label, tree) => {
		expect(counts(tree)).toEqual({ [kind]: 1 });
		expect(
			ruled(
				tree,
				TRIPWIRE_RULES.filter((rule) => rule !== kind),
			),
		).toEqual({});
	});

	it.each(G3_FORMS)("G3 removed lets %s through", (_label, text) => {
		const tree = { files: { "pkgs/r/Cargo.toml": text } };
		expect(counts(tree)).toEqual({ G3: 1 });
		expect(
			ruled(
				tree,
				TRIPWIRE_RULES.filter((rule) => rule !== "G3"),
			),
		).toEqual({});
	});

	it.each(G4_FORMS)("G4 removed lets %s through", (_label, text) => {
		const tree = { files: { "pkgs/r/src/lib.rs": text } };
		expect(counts(tree)).toEqual({ G4: 1 });
		expect(
			ruled(
				tree,
				TRIPWIRE_RULES.filter((rule) => rule !== "G4"),
			),
		).toEqual({});
	});

	it.each(G5_FORMS)("G5 removed lets %s through", (_label, file, text) => {
		const tree = { files: { [`pkgs/r/${file}`]: text } };
		expect(counts(tree)).toEqual({ G5: 1 });
		expect(
			ruled(
				tree,
				TRIPWIRE_RULES.filter((rule) => rule !== "G5"),
			),
		).toEqual({});
	});

	it("still leaves an unreadable workspace file to G10a, not G7, with G10a removed", () => {
		const tree: Tree = { unreadable: ["pnpm-workspace.yaml"] };
		expect(counts(tree)).toEqual({ G7: 1, G10a: 1 });
		expect(
			ruled(
				tree,
				TRIPWIRE_RULES.filter((rule) => rule !== "G10a"),
			),
		).toEqual({ G7: 1 });
	});
});

describe("tripwire lines", () => {
	it("prints one pinned line per rule in rule order, then the stop line once, naming nothing", () => {
		const x = ["x"];
		const problems: Problems = {
			found: {
				G10a: x,
				G9: ["x:1"],
				G8a: x,
				G7: x,
				G6: x,
				G5: x,
				G4: x,
				G3: x,
				G2: x,
				G1: x,
			},
			gitExit: 3,
			checked: { paths: 0, untracked: 0, cargo: 0, rust: 0, modules: 0 },
		};
		expect(tripwireLines(problems, false)).toEqual([
			"reserved tripwire: 1 path(s) name a reserved word outside the allowed reserved roots, or spell it in upper case",
			"reserved tripwire: 1 Rust or Cargo file(s) have a reserved name outside the allowed reserved crates; no other reserved Rust may land, in an allowed root or elsewhere",
			'reserved tripwire: 1 Cargo file(s) contain "reserved"; no Cargo feature whose name contains it may be defined or enabled',
			'reserved tripwire: 1 Rust source(s) use a cfg named "reserved" or by a reserved word, or one this check can\'t name',
			"reserved tripwire: 1 ordinary Rust or Cargo file(s) name a reserved word in a string, a name or a Cargo value",
			"reserved tripwire: 1 ordinary file(s) point at a reserved path or into an allowed reserved root",
			"reserved tripwire: 1 allowed reserved root(s), crate(s) or document(s) fail the integrity check",
			"reserved tripwire: 1 tracked symlink(s) or submodule(s); none may be tracked",
			"reserved tripwire: 1 lockfile line(s) link a reserved package into an ordinary one",
			"reserved tripwire: 1 file(s) or folder(s) couldn't be read; nothing about them was checked",
			"reserved tripwire: git exited 3; nothing was checked",
			"reserved tripwire: stopped before anything was built or tested. Reserved code may sit only in the allowed reserved roots, and no Rust or Cargo may use a reserved name or feature, until that code has its own reviewed gating design; every listed file, every file one of them names and every file a tool would pick up from a folder it scans must be a regular, listed file of this checkout, inside real folders. Don't open the files or follow the links: send this log's path to the reserved files' maintainer.",
		]);
	});

	it("names what each rule found only when asked", () => {
		const stray = `pkgs/p/x-${word}.ts`;
		const files = {
			[stray]: "",
			"pkgs/a/src/x.ts": `import "../../zz-${word}/x.ts";\n`,
			"pkgs/r/Cargo.toml": `[features]\nreserved = ["zz-${word}"]\n`,
		};
		const problems = tripwire(fixture({ files }));
		const plain = tripwireLines(problems, false);
		expect(plain.length).toBe(5);
		expect(plain.filter((line) => reservedWord.test(line) || /[\\/]/.test(line)).length).toBe(0);
		const named = tripwireLines(problems, true);
		same(named.slice(0, 4), [
			`${plain[0]}: ${stray}`,
			`${plain[1]}: pkgs/r/Cargo.toml`,
			`${plain[2]}: pkgs/r/Cargo.toml`,
			`${plain[3]}: pkgs/a/src/x.ts`,
		]);
		expect(named.at(-1)).toBe(STOP_LINE);
	});

	it("prints the gate's success line with its own prefix and every count", () => {
		const counts = { paths: 6, untracked: 5, folders: 4, cargo: 3, rust: 2, modules: 1 };
		expect(checkLine(counts)).toBe(
			"reserved check: 6 path(s), 5 untracked file(s), 4 folder(s), 3 Cargo file(s), 2 Rust source(s) and 1 module(s) and config(s) checked, with their folders, references and scanned folders; no problem found in them",
		);
	});
});

describe("parseJson", () => {
	// A config whose first key follows a // comment that `end` ends.
	const commented = (end: string): string => `{ // the sources${end}"include": ["src"]\n}\n`;

	it("ends a // comment at a line feed, a carriage return and line feed or the end of the text, and refuses one that a lone carriage return, U+2028 or U+2029 ends", () => {
		expect(keysOf(parseJson(commented("\n")))).toEqual(["include"]);
		expect(keysOf(parseJson(commented(`${CR}\n`)))).toEqual(["include"]);
		expect(keysOf(parseJson('{ "include": ["src"] } // the end'))).toEqual(["include"]);
		expect([CR, LS, PS].map((end) => keysOf(parseJson(commented(end))))).toEqual([
			undefined,
			undefined,
			undefined,
		]);
	});

	it("keeps a key that a // comment ended by U+2028 hides, once the refusal is removed from a copy", async () => {
		const copy = await copyWith([
			{
				file: TRIPWIRE_FILE,
				from: "if (LONE_END.test(text.slice(end, end + 2))) throw new Unparsable();",
				to: "",
			},
		]);
		expect(keysOf(parseJson(commented(LS)))).toBe(undefined);
		expect(keysOf(copy.parseJson(commented(LS)))).toEqual(["include"]);
	});

	it("refuses a string that holds a raw line break, and reads escaped ones", () => {
		const breaks = ["\n", CR, LS, PS];
		const raw = breaks.map((end) => keysOf(parseJson(`{ "a": "x${end}", "include": ["src"] }`)));
		expect(raw).toEqual([undefined, undefined, undefined, undefined]);
		const escaped = ["\\n", "\\r", "\\u2028", "\\u2029"].map((end) =>
			parseJson(`{ "a": "x${end}", "include": ["src"] }`),
		);
		expect(escaped.map(keysOf)).toEqual(breaks.map(() => ["a", "include"]));
		expect(escaped.map((json) => (isObject(json) ? json.object[0]?.[1] : null))).toEqual(
			breaks.map((end) => `x${end}`),
		);
	});

	it("reads a second key after a raw line feed in a string, once the refusal is removed from a copy", async () => {
		const copy = await copyWith([
			{ file: TRIPWIRE_FILE, from: "if (LINE_BREAK.test(c)) throw new Unparsable();", to: "" },
		]);
		const text = '{ "a": "x\n", "include": ["src"] }';
		expect(keysOf(parseJson(text))).toBe(undefined);
		expect(keysOf(copy.parseJson(text))).toEqual(["a", "include"]);
	});

	it("refuses a key given twice in one object, nested too, and reads one key in two objects", () => {
		const twice = [
			'{ "include": ["a"], "include": ["b"] }',
			'{ "compilerOptions": { "outDir": "a", "strict": true, "outDir": "b" } }',
			'{ "main": "a.js", "\\u006dain": "b.js" }',
		];
		expect(twice.map((text) => parseJson(text))).toEqual([undefined, undefined, undefined]);
		expect(keysOf(parseJson('{ "a": { "x": 1 }, "b": { "x": 2 } }'))).toEqual(["a", "b"]);
	});

	it("keeps both entries of a key given twice, once the refusal is removed from a copy", async () => {
		const copy = await copyWith([
			{ file: TRIPWIRE_FILE, from: "if (keys.has(key)) throw new Unparsable();", to: "" },
		]);
		const text = '{ "include": ["a"], "include": ["b"] }';
		expect(keysOf(parseJson(text))).toBe(undefined);
		expect(keysOf(copy.parseJson(text))).toEqual(["include", "include"]);
	});
});

// Each config's object by file, parsed as the gate parses it; null for any other file.
const objects =
	(configs: Readonly<Record<string, unknown>>) =>
	(rel: string): JsonObject | null => {
		const json = Object.hasOwn(configs, rel) ? parseJson(JSON.stringify(configs[rel])) : undefined;
		return isObject(json) ? json : null;
	};

describe("tsconfigProjects", () => {
	it("takes tsconfig.json in any case and another tsconfig*.json that sets include or files, and no base without them or jsconfig.json", () => {
		const configs = {
			"tsconfig.json": {},
			"a/TSConfig.json": {},
			"b/tsconfig.build.json": { include: ["src"] },
			"b/tsconfig.shared.json": { include: ["src"] },
			"b/tsconfig.json": { extends: "./tsconfig.shared.json" },
			"c/tsconfig.test.json": { files: ["x.ts"] },
			"tsconfig.base.json": {},
			"jsconfig.json": { include: ["src"] },
			"d/tsconfig.lint.json": { compilerOptions: { include: ["src"] } },
		};
		same(tsconfigProjects(Object.keys(configs), objects(configs)), [
			"tsconfig.json",
			"a/TSConfig.json",
			"b/tsconfig.build.json",
			"b/tsconfig.shared.json",
			"b/tsconfig.json",
			"c/tsconfig.test.json",
		]);
	});

	it("reads a name as anyCase does: spelled with a long s, which upper-cases to an S, tsconfig.json is a project, and from a copy whose anyCase only lower-cases it isn't", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/safe-fs.ts",
				from: 'return fold(name, platform).normalize("NFC").toUpperCase().toLowerCase();',
				to: "return fold(name, platform).toLowerCase();",
			},
		]);
		const long = `a/t${String.fromCharCode(0x17f)}config.json`;
		const files = [long, "b/tsconfig.json"];
		same(
			tsconfigProjects(files, () => null),
			files,
		);
		same(
			copy.tsconfigProjects(files, () => null),
			["b/tsconfig.json"],
		);
	});
});

describe("tsconfigLayers", () => {
	// A string extends names one config, a list each of its strings; anything else is refused.
	const follow: TsconfigFollow = (_file, value) => {
		if (value === undefined) return [];
		if (typeof value === "string") return [value];
		return Array.isArray(value) && value.every((item) => typeof item === "string")
			? value
			: "broken";
	};
	const read = (configs: Readonly<Record<string, unknown>>, project: string) => {
		const { layers, broken } = tsconfigLayers(project, objects(configs), follow);
		return { files: layers.map(({ file }) => file), broken };
	};

	it("reads the bases first and the project last, each once, and takes a setting from the last layer that sets it", () => {
		const configs = {
			"p/tsconfig.json": { extends: ["base.json", "mid.json"], include: ["src"] },
			"base.json": { compilerOptions: { outDir: "a", strict: true }, include: ["all"] },
			"mid.json": { extends: "base.json", compilerOptions: { outDir: "b" } },
		};
		const { layers, broken } = tsconfigLayers("p/tsconfig.json", objects(configs), follow);
		same(
			layers.map(({ file, dir }) => [file, dir]),
			[
				["base.json", ""],
				["mid.json", ""],
				["p/tsconfig.json", "p"],
			],
		);
		expect(broken).toBe(false);
		const setting = (key: string, options?: boolean) => {
			const found = tsSetting(layers, key, options);
			return found === null ? null : [found.layer.file, found.value];
		};
		same(
			[setting("outDir", true), setting("strict", true), setting("include"), setting("files")],
			[["mid.json", "b"], ["base.json", true], ["p/tsconfig.json", ["src"]], null],
		);
		// A config it can't read is left out.
		same(read({ "p/tsconfig.json": { extends: "gone.json" } }, "p/tsconfig.json"), {
			files: ["p/tsconfig.json"],
			broken: false,
		});
	});

	it("marks a cycle, a 17th extended config and a form follow refuses broken", () => {
		const cycle = { "a.json": { extends: "b.json" }, "b.json": { extends: "a.json" } };
		same(read(cycle, "a.json"), { files: ["b.json", "a.json"], broken: true });
		const chain = (length: number) =>
			Object.fromEntries(
				Array.from({ length: length + 1 }, (_, at) => [
					`c${at}.json`,
					at < length ? { extends: `c${at + 1}.json` } : {},
				]),
			);
		same(read(chain(16), "c0.json"), {
			files: Array.from({ length: 17 }, (_, at) => `c${16 - at}.json`),
			broken: false,
		});
		same(read(chain(17), "c0.json"), {
			files: Array.from({ length: 17 }, (_, at) => `c${16 - at}.json`),
			broken: true,
		});
		same(read({ "a.json": { extends: 5 } }, "a.json"), { files: ["a.json"], broken: true });
	});
});

describe("the pointers rule 6 reads, for the gate's reference checks", () => {
	it("gives each pointer with its anchor and field, and reads nothing it isn't given", () => {
		const module = 'import "./a.ts";\nconst b = import("../b.ts");\nconst c = "./c.json";\n';
		same(pointersOf("pkgs/p/src/m.ts", module), [
			{ value: "./a.ts", anchor: "pkgs/p/src", field: "module:bare" },
			{ value: "../b.ts", anchor: "pkgs/p/src", field: "module:dynamic" },
			{ value: "./c.json", anchor: "pkgs/p/src", field: "module:other" },
		]);
		same(pointersOf("pkgs/p/vitest.config.ts", 'export default { root: "x" };\n'), [
			{ value: "x", anchor: "pkgs/p", field: "config" },
		]);
		same(pointersOf("pkgs/p/index.html", '<script src="/main.ts?v=1"></script>\n'), [
			{ value: "/main.ts?v=1", anchor: null, field: "html" },
			{ value: "main.ts", anchor: "pkgs/p", field: "html" },
		]);
		const manifest =
			'{ "main": "m.js", "dependencies": { "x": "file:../x", "y": "1", "z": "workspace:*", "h": "~/h", "n": "npm:n@1" } }';
		same(pointersOf("pkgs/p/package.json", manifest), [
			{ value: "m.js", anchor: "pkgs/p", field: "manifest:main" },
			{ value: "x", anchor: null, field: "manifest:name" },
			{ value: "../x", anchor: "pkgs/p", field: "manifest:local" },
			{ value: "y", anchor: null, field: "manifest:name" },
			{ value: "1", anchor: null, field: "manifest:registry" },
			{ value: "z", anchor: null, field: "manifest:name" },
			{ value: "workspace:*", anchor: null, field: "manifest:workspace" },
			{ value: "h", anchor: null, field: "manifest:name" },
			{ value: "~/h", anchor: null, field: "manifest:local" },
			{ value: "n", anchor: null, field: "manifest:name" },
			{ value: "npm:n@1", anchor: null, field: "manifest:unsupported" },
		]);
		// refs-config reads a tsconfig key by key, not through these pointers.
		const tsconfig =
			'{ "extends": "../base.json", "references": [{ "path": "../q" }], "compilerOptions": { "typeRoots": ["./types"] } }';
		expect(pointersOf("pkgs/p/tsconfig.json", tsconfig)).toBe(null);
		expect(pointersOf("pkgs/p/package.json", "{ not json")).toBe("unparsable");
		expect(pointersOf("pkgs/p/src/m.ts", "const t = `open")).toBe("unparsable");
		expect(pointersOf("pkgs/p/vite.config.ts", "/* open")).toBe("unparsable");
		expect(pointersOf("pkgs/p/notes.md", "./a.ts")).toBe(null);
		expect(pointersOf("turbo.json", "{}")).toBe(null);
	});

	it("gives a runner config's loading forms their module kinds, and its other strings the config field", () => {
		const config =
			'import { s } from "./shared.ts";\nexport default { ...s, test: { setupFiles: ["./setup.ts"] } };\n';
		same(pointersOf("pkgs/p/vitest.config.ts", config), [
			{ value: "./shared.ts", anchor: "pkgs/p", field: "module:static" },
			{ value: "./setup.ts", anchor: "pkgs/p", field: "config" },
		]);
	});
});

describe("the reserved-tripwire.ts module", () => {
	const file = path.join(repo, "tools", "verify", "reserved-tripwire.ts");

	it("re-exports the allowed set itself", () => {
		expect([
			ALLOWED_ROOTS === allowed.ALLOWED_ROOTS,
			ALLOWED_DOCS === allowed.ALLOWED_DOCS,
			PINNED_FILES === allowed.PINNED_FILES,
		]).toEqual([true, true, true]);
		const spike = `${spikeNumber}-${word}`;
		same(
			[...ALLOWED_ROOTS, ...ALLOWED_DOCS],
			[
				`apps/hub-${word}/`,
				`packages/fakes-${word}/`,
				`packages/protocol-${word}/`,
				`packages/web-${word}/`,
				`plugins/ai-responses-${word}/`,
				`spikes/${spike}/`,
				`docs/roadmap/m7-${word}.md`,
				`docs/runbooks/m7-${word}.md`,
				`docs/adr/0009-${spike}-sign-in-with-chatgpt.md`,
			],
		);
	});

	it("loads only node: built-ins and files the gate checks before loading them", () => {
		const loaded = literals(readFileSync(file, "utf8"))
			.filter(({ kind }) => kind !== "type" && kind !== "other")
			.map(({ value }) => value);
		same(loaded, [
			"node:path",
			"../../reserved-tests.ts",
			"./lib/imports.ts",
			"./lib/rust-source.ts",
			"./lib/safe-fs.ts",
			"./lib/allowed.ts",
		]);
	});

	it("runs nothing when imported", async () => {
		const load = `await import(${JSON.stringify(pathToFileURL(file).href)}); console.log("loaded");`;
		const result = await capture(
			{ command: process.execPath, args: ["--input-type=module", "--eval", load] },
			{ cwd: repo },
		);
		expect([result.code, result.stdout.trim(), result.stderr]).toEqual([0, "loaded", ""]);
	});

	it.each([[[]], [["--names"]]])(
		"refuses to run as a command (%j), pointing at the gate",
		async (args) => {
			const result = await capture(
				{ command: process.execPath, args: [file, ...args] },
				{ cwd: repo },
			);
			expect([result.code, result.stdout, result.stderr.trim()]).toEqual([
				2,
				"",
				"reserved-tripwire.ts: a module, not a command; run node tools/verify/gate.ts",
			]);
		},
	);
});

describe("the repository's own tree", () => {
	it("has nothing reserved outside the allowed set, and the rules read no reserved file", async () => {
		const git = (args: readonly string[]) =>
			capture({ command: "git", args: ["-c", "core.fsmonitor=false", ...args] }, { cwd: repo });
		const [index, others] = await Promise.all([
			git(["ls-files", "-z", "-s"]),
			git(["ls-files", "-z", "-o", "--exclude-standard"]),
		]);
		expect([index.code, others.code]).toEqual([0, 0]);
		const entries = index.stdout
			.split("\0")
			.filter(Boolean)
			.map((record): IndexEntry => {
				const tab = record.indexOf("\t");
				return { mode: record.slice(0, record.indexOf(" ")), path: record.slice(tab + 1) };
			});
		let refused = 0;
		const problems = tripwire({
			entries,
			untracked: others.stdout.split("\0").filter(Boolean),
			allowedRoots: ALLOWED_ROOTS,
			allowedDocs: ALLOWED_DOCS,
			crates: allowed.ALLOWED_CRATES,
			pins: judgePins(
				new Checkout(repo),
				entries.map((entry) => entry.path),
			),
			text: (rel) => {
				const own = inCrate(allowed.ALLOWED_CRATES, rel);
				if (!own && (reservedWord.test(rel) || inRoot(rel, ALLOWED_ROOTS))) {
					refused++;
					return "absent";
				}
				try {
					return readFileSync(path.join(repo, rel), "utf8");
				} catch (error) {
					return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable";
				}
			},
		});
		// Counts only: the paths are the repository's own, reserved ones included.
		expect(refused).toBe(0);
		expect(tripwireLines(problems, false)).toEqual([]);
		const { paths, cargo, rust, modules } = problems.checked;
		expect([paths > 500, cargo > 0, rust > 0, modules > 300]).toEqual([true, true, true, true]);
	}, 300_000);
});
