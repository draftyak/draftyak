import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ALLOWED_CRATES, type PinnedFile, type ReservedCrate } from "../lib/allowed.ts";
import { GATE_CHECKS, type GateCheck, gateWith, LEFTOVER_STOP_LINE } from "../lib/gate.ts";
import type { GitRunner } from "../lib/listing.ts";
import { judgePins } from "../lib/pins.ts";
import { Checkout } from "../lib/safe-fs.ts";
import { STOP_LINE } from "../reserved-tripwire.ts";
import { GATE_TREE } from "./gate-run.ts";
import {
	fixtureFactory,
	gitEnvOf,
	readerSpy,
	scrub,
	spawnSpy,
	type TempRepo,
	tempRepo,
	word,
} from "./temp-repo.ts";

// A reserved Rust crate (ALLOWED_CRATES) in a Cargo workspace, and the one ordinary Rust file that may
// use it, on synthetic checkouts. Reserved words are built at run time and every compared path is
// scrubbed.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

const w = word();
const NAME = `x-${w}`;
const CRATE = `crates/${NAME}/`;
const IDENT = `x_${w.replaceAll("-", "_")}`;
// NAME in a TOML string that spells it otherwise: its first reserved letter as an escape, and the word
// split where a line ends.
const BACKSLASH = String.fromCharCode(92);
const ESCAPED = `x-${BACKSLASH}u00${w.charCodeAt(0).toString(16)}${w.slice(1)}`;
const SPLIT = `x-${w.slice(0, 2)}${BACKSLASH}\n${w.slice(2)}`;
const CRATES: readonly ReservedCrate[] = [
	{ root: CRATE, dependencies: { base: "../base", serde: ["derive"], json: [] } },
];
const PAGE = "docs/roadmap/m7.md";
const APP = "apps/h/src-tauri/";
const USER_FILE = `${APP}src/admin/modules.rs`;
const USER_TEXT = `use ${IDENT}::sign;\n\npub fn all() -> u8 {\n    sign("${w}")\n}\n`;
const sha256 = (bytes: string): string => createHash("sha256").update(bytes).digest("hex");
const pin = (more: Partial<PinnedFile> = {}): PinnedFile => ({
	on: "m7",
	file: USER_FILE,
	sha256: sha256(USER_TEXT),
	root: CRATE,
	name: NAME,
	...more,
});

const MANIFEST = `[package]
name = "${NAME}"
version = "0.0.0"
edition = "2024"
rust-version = "1.95"
license = "Apache-2.0"
publish = false

[dependencies]
base = { path = "../base" }
serde = { version = "=1.0.230", features = ["derive"] }
json = "=1.0.157"
`;
const PATH_LINE = `${NAME} = { path = "../../../crates/${NAME}" }`;
const app = (...lines: readonly string[]): string =>
	[
		"[package]",
		'name = "desktop"',
		'version = "0.0.0"',
		'edition = "2024"',
		'workspace = "../../../crates"',
		"",
		"[dependencies]",
		'base = { path = "../../../crates/base" }',
		...lines,
		"",
	].join("\n");
const workspace = (...members: readonly string[]): string =>
	`[workspace]\nmembers = [${members.map((name) => `"${name}"`).join(", ")}]\nresolver = "3"\n`;
const locked = (name: string, dependencies: readonly string[] = [], more = ""): string =>
	[
		"[[package]]",
		`name = "${name}"`,
		'version = "0.0.0"',
		...(more === "" ? [] : [more]),
		...(dependencies.length === 0
			? []
			: ["dependencies = [", ...dependencies.map((item) => ` "${item}",`), "]"]),
		"",
	].join("\n");
const lockfile = (...packages: readonly string[]): string =>
	["version = 4", "", ...packages].join("\n");
const OWN_LOCK = locked(NAME, ["base", "json", "serde"]);

const TREE: Readonly<Record<string, string>> = {
	...GATE_TREE,
	"vitest.shared.ts": fixtureFactory,
	"rust-toolchain.toml": '[toolchain]\nchannel = "1.95.0"\n',
	"crates/Cargo.toml": workspace("base", NAME, "../apps/h/src-tauri"),
	"crates/Cargo.lock": lockfile(locked("base"), locked("desktop", ["base"]), OWN_LOCK),
	"crates/base/Cargo.toml": '[package]\nname = "base"\nversion = "0.0.0"\nedition = "2024"\n',
	"crates/base/src/lib.rs": "pub fn base() -> u8 {\n    1\n}\n",
	[`${CRATE}Cargo.toml`]: MANIFEST,
	[`${CRATE}src/lib.rs`]: `pub mod sign;\n\npub use sign::sign;\n\npub const KIND: &str = "${w}";\n`,
	[`${CRATE}src/sign.rs`]: "pub fn sign(name: &str) -> u8 {\n    name.len() as u8\n}\n",
	[`${CRATE}tests/sign.rs`]: `use ${IDENT}::sign;\n\nmod common;\n\nconst OWN: &str = include_str!("../Cargo.toml");\nconst SPEC: &str = "../../packages/p-${w}/spec";\n\n#[test]\nfn it_signs() {\n    assert_eq!(sign("a"), 1);\n}\n`,
	[`${CRATE}tests/common/mod.rs`]: "pub fn helper() {}\n",
	"apps/h/package.json": '{ "name": "h", "type": "module" }\n',
	[`${APP}Cargo.toml`]: app(),
	[`${APP}src/lib.rs`]: "pub mod admin;\n",
	[`${APP}src/admin.rs`]: "pub fn admin() {}\n",
};
// TREE with the app connected to the crate through the pinned file.
const CONNECTED: Readonly<Record<string, string>> = {
	[PAGE]: "m7\n",
	"crates/Cargo.lock": lockfile(locked("base"), locked("desktop", ["base", NAME]), OWN_LOCK),
	[`${APP}Cargo.toml`]: app(PATH_LINE),
	[`${APP}src/admin.rs`]: "pub mod modules;\n",
	[USER_FILE]: USER_TEXT,
};

interface Listed {
	readonly repo: TempRepo;
	readonly git: GitRunner;
}

// TREE with `files` changed (null leaves one out), every one in the index but those `untracked`.
function checkout(
	files: Readonly<Record<string, string | null>> = {},
	untracked: readonly string[] = [],
): Listed {
	const repo = tempRepo();
	repos.push(repo);
	const index: string[] = [];
	for (const [file, text] of Object.entries({ ...TREE, ...files })) {
		if (text === null) continue;
		repo.write(file, text);
		if (!untracked.includes(file)) index.push(`100644 ${"0".repeat(40)} 0\t${file}\0`);
	}
	const { git } = spawnSpy((_command, args) => {
		if (args.includes("rev-parse")) return { code: 0, stdout: repo.dir };
		if (args.includes("-s")) return { code: 0, stdout: index.join("") };
		return {
			code: 0,
			stdout: args.includes("-o") ? untracked.map((rel) => `${rel}\0`).join("") : "",
		};
	});
	return { repo, git };
}

// The checks that read Rust and Cargo files or the list; the whole gate where a case asks for it.
const RUST: readonly GateCheck[] = [
	"tree-rules",
	"refs-rust",
	"refs-cargo",
	"scan-cargo",
	"pinned-files",
];

interface Options {
	readonly checks?: readonly GateCheck[];
	readonly pins?: readonly PinnedFile[];
	readonly crates?: readonly ReservedCrate[];
	readonly names?: boolean;
}

async function run({ repo, git }: Listed, options: Options = {}) {
	const spy = readerSpy(repo.dir);
	const answer = await gateWith(options.checks ?? RUST, {
		root: repo.dir,
		names: options.names ?? true,
		env: gitEnvOf(repo),
		fs: spy.fs,
		git,
		allowedRoots: [`packages/p-${w}/`],
		crates: options.crates ?? CRATES,
		allowedDocs: [],
		pinnedFiles: options.pins ?? [],
	});
	return { lines: answer.lines, ok: answer.ok, opens: spy.opens };
}

// The paths the gate refuses, each with its kind where a check gives one.
async function gate(listed: Listed, options: Options = {}): Promise<readonly string[]> {
	const { lines, ok } = await run(listed, options);
	if (ok) return [];
	const stops = [STOP_LINE, LEFTOVER_STOP_LINE];
	return lines
		.filter((line) => !stops.includes(line))
		.flatMap((line) => scrub(line.slice(line.lastIndexOf(": ") + 2)).split(", "))
		.sort();
}
const refused = (files: Readonly<Record<string, string | null>>, options: Options = {}) =>
	gate(checkout(files), options);
const [crateAt, manifestAt] = [scrub(CRATE), scrub(`${CRATE}Cargo.toml`)];

describe("a reserved Rust crate", () => {
	it("passes the whole gate, read as ordinary Rust, while nothing else uses it", async () => {
		const { ok, opens } = await run(checkout(), { checks: GATE_CHECKS });
		expect(ok).toBe(true);
		expect([...new Set(opens)].filter((rel) => rel.startsWith(crateAt)).sort()).toEqual(
			["Cargo.toml", "src/lib.rs", "src/sign.rs", "tests/common/mod.rs", "tests/sign.rs"].map(
				(file) => `${crateAt}${file}`,
			),
		);
	});

	it("passes the whole gate with the app's one pinned file, dependency and lock entry", async () => {
		const { ok, lines } = await run(checkout(CONNECTED), { checks: GATE_CHECKS, pins: [pin()] });
		expect(ok ? [] : lines.map(scrub)).toEqual([]);
	});

	it("is refused in every place without its entry", async () => {
		const found = await refused({}, { crates: [] });
		expect(found).toContain("crates/Cargo.toml");
		expect(found).toContain("crates/Cargo.lock");
		expect(found.filter((item) => item === manifestAt)).toHaveLength(2);
	});

	it("isn't due: the entry alone passes, and no other file may name the crate then", async () => {
		const gone = Object.fromEntries(
			Object.keys(TREE)
				.filter((file) => file.startsWith(CRATE))
				.map((file) => [file, null]),
		);
		const without = {
			...gone,
			"crates/Cargo.toml": workspace("base", "../apps/h/src-tauri"),
			"crates/Cargo.lock": lockfile(locked("base"), locked("desktop", ["base"])),
		};
		expect(await refused(without)).toEqual([]);
		// The workspace still lists it, and the lockfile still holds it.
		expect(await refused(gone)).toEqual(["crates/Cargo.lock", "crates/Cargo.toml"]);
	});

	it("names no path of the crate in a log, a leftover's among them", async () => {
		const listed = checkout({ [`${CRATE}src/lib.rs`]: `pub mod sign;\npub mod left;\n` });
		listed.repo.write(`${CRATE}src/left.rs`, "pub fn left() {}\n");
		const { ok, lines } = await run(listed, { names: false });
		expect(ok).toBe(false);
		expect(lines.filter((line) => line.includes(w) || line.includes("left.rs"))).toEqual([]);
		expect(await gate(listed)).toEqual([scrub(`${CRATE}src/left.rs (unlisted)`)]);
	});

	it("is scanned as Cargo scans it: a build script or a test that git ignores is refused", async () => {
		for (const file of ["build.rs", "tests/more.rs"]) {
			const listed = checkout();
			listed.repo.write(`${CRATE}${file}`, "");
			expect(await gate(listed)).toEqual([scrub(`${CRATE}${file} (unlisted)`)]);
		}
	});

	it("depends on a crate whose Cargo.toml is listed", async () => {
		const base = "crates/base/Cargo.toml";
		const listed = checkout({
			[base]: null,
			"crates/base/src/lib.rs": null,
			"crates/Cargo.toml": workspace(NAME),
			"crates/Cargo.lock": lockfile(OWN_LOCK),
			[`${APP}Cargo.toml`]: null,
		});
		listed.repo.write(base, TREE[base] ?? "");
		expect(await gate(listed)).toContain(`${base} (unlisted)`);
	});

	it("is led into by Rust and Cargo files alone", async () => {
		const file = "apps/h/src/index.ts";
		const text = `export const at = new URL("../../../${CRATE}src/lib.rs", import.meta.url);\n`;
		expect(await refused({ [file]: text }, { checks: ["refs-modules"] })).toContain(
			scrub(`${CRATE}src/lib.rs (reserved)`),
		);
	});

	it("passes where a project emits, and a leftover of a reserved name in it doesn't", async () => {
		const compilerOptions = {
			module: "esnext",
			moduleResolution: "bundler",
			types: [],
			rewriteRelativeImportExtensions: true,
			tsBuildInfoFile: ".cache/h.tsbuildinfo",
		};
		const listed = checkout({
			"apps/h/tsconfig.json": JSON.stringify({ compilerOptions, include: ["src"] }),
			"apps/h/src/index.ts": "export const a = 1;\n",
		});
		const options: Options = { checks: ["refs-config"] };
		expect(await gate(listed, options)).toEqual([]);
		listed.repo.write(`${CRATE}src/${IDENT}.rs`, "");
		expect(await gate(listed, options)).toEqual([scrub(`${CRATE}src/${IDENT}.rs (reserved)`)]);
	});

	it("comes from the list where no roots are given, and is none beside other roots", () => {
		const { repo } = checkout();
		expect(new Checkout(repo.dir).crates).toBe(ALLOWED_CRATES);
		expect(new Checkout(repo.dir, undefined, { allowedRoots: [] }).crates).toEqual([]);
	});

	it("is judged by itself where the list holds two", async () => {
		const name = `a-${w}`;
		const root = `crates/${name}/`;
		const crates = [...CRATES, { root, dependencies: {} }];
		const files = {
			...CONNECTED,
			"crates/Cargo.toml": workspace("base", NAME, name, "../apps/h/src-tauri"),
			"crates/Cargo.lock": lockfile(
				locked(name),
				locked("base"),
				locked("desktop", ["base", NAME]),
				OWN_LOCK,
			),
			[`${root}Cargo.toml`]: `[package]\nname = "${name}"\nversion = "0.0.0"\n\n[dependencies]\n`,
			[`${root}src/lib.rs`]: "",
		};
		const options = { crates, pins: [pin()] };
		expect(await refused(files, options)).toEqual([]);
		expect(await refused({ ...files, [`${root}build.rs`]: "" }, options)).toEqual([scrub(root)]);
		// The app's pinned file is for the first alone.
		const both = app(PATH_LINE, PATH_LINE.replaceAll(NAME, name));
		expect(await refused({ ...files, [`${APP}Cargo.toml`]: both }, options)).toEqual([
			`${APP}Cargo.toml`,
		]);
	});

	it("passes what cargo built of it in its workspace, and no other leftover by its name", async () => {
		// A project that emits has the gate look at every file git doesn't list.
		const listed = checkout({
			"packages/a/tsconfig.json": '{ "compilerOptions": { "types": [] }, "include": ["src"] }\n',
			"packages/a/src/a.ts": "export const a = 1;\n",
		});
		listed.repo.write(`crates/target/debug/deps/lib${IDENT}-1f.rmeta`, "");
		listed.repo.write(`crates/target/debug/.fingerprint/${NAME}-1f/dep-lib`, "");
		expect(await gate(listed, { checks: GATE_CHECKS })).toEqual([]);
		listed.repo.write(`crates/out/${IDENT}.d`, "");
		expect(await gate(listed, { checks: GATE_CHECKS })).toEqual([
			scrub(`crates/out/${IDENT}.d (reserved)`),
		]);
	});
});

describe("what a reserved crate's folder may hold", () => {
	it.each([
		["a build script", "build.rs"],
		["a program", "src/main.rs"],
		["a program of its own name", "src/bin/tool.rs"],
		["a test that is a folder of its own", "tests/deep/main.rs"],
		["an example", "examples/show.rs"],
		["a benchmark", "benches/speed.rs"],
		["a lockfile", "Cargo.lock"],
		["a clippy config", "clippy.toml"],
		["a rustfmt config", "src/rustfmt.toml"],
		["a Cargo config", ".cargo/config.toml"],
		["a toolchain file", "rust-toolchain.toml"],
		["a module of another language", "src/tool.ts"],
		["a test's data", "tests/data.json"],
		["a source in upper case", "src/Other.rs"],
		["an example in a folder named tests", "examples/tests/main.rs"],
		["a copy of a source", "src/sign.rs.orig"],
		["a source with a hyphen", "src/more-signs.rs"],
		["a source with a dot", "src/sign.more.rs"],
	])("refuses the folder for %s", async (_label, file) => {
		const text = file.endsWith(".rs") || file.endsWith(".ts") ? "" : "\n";
		expect(await refused({ [`${CRATE}${file}`]: text })).toContain(crateAt);
	});

	it.each([
		["a second reserved name", `src/${w}.rs`],
		["the crate's own name", `src/${IDENT}.rs`],
	])("refuses a source with %s by its path, in both rules for names", async (_label, file) => {
		const found = await refused({ [`${CRATE}${file}`]: "" });
		expect(found.filter((item) => item === scrub(`${CRATE}${file}`))).toHaveLength(2);
	});

	it.each([
		["in another case", `crates/X-${w}/`],
		["with a longer name", `crates/${NAME}-more/`],
		["deeper down", `apps/h/${CRATE}`],
	])("refuses a file in a folder like it %s, in both rules for names", async (_label, folder) => {
		const file = `${folder}src/more.rs`;
		const found = await refused({ [file]: "" });
		expect(found.filter((item) => item === scrub(file))).toHaveLength(2);
	});

	it("refuses the folder without its library, and with its files not in the index", async () => {
		const lib = `${CRATE}src/lib.rs`;
		expect(await refused({ [lib]: null })).toEqual([crateAt]);
		expect(await gate(checkout({}, [lib]))).toEqual([crateAt]);
		expect(await gate(checkout({}, [`${CRATE}Cargo.toml`]))).toContain(crateAt);
		const build = `${CRATE}build.rs`;
		expect(await gate(checkout({ [build]: "" }, [build]))).toContain(crateAt);
	});

	it("refuses a crate entry that is no reserved folder below one other", async () => {
		for (const root of ["crates/other/", `${w}/`, `crates/a/${NAME}/`, `crates/${NAME}`]) {
			const crates = [{ root, dependencies: {} }];
			expect(await refused({}, { crates })).toContain(scrub(root));
		}
	});
});

describe("a reserved crate's Cargo.toml", () => {
	const manifest = (text: string) => refused({ [`${CRATE}Cargo.toml`]: text });
	const depends = (line: string): string => `${MANIFEST}${line}\n`;
	const fact = (line: string): string => MANIFEST.replace("publish = false", line);
	const licence = (name: string): string => MANIFEST.replace("Apache-2.0", name);

	it("may take other versions, no default features and fewer of the listed ones", async () => {
		const text = MANIFEST.replace(
			'"=1.0.230", features = ["derive"]',
			'"2", default-features = false',
		);
		expect(await manifest(text)).toEqual([]);
	});

	it.each([
		["another name", MANIFEST.replace(`"${NAME}"`, '"other"')],
		["a crate that isn't listed", depends('net = "=1.0.0"')],
		["a crate by the name of an object's own member", depends('constructor = "=1.0.0"')],
		["a feature beside a listed one", MANIFEST.replace('["derive"]', '["derive", "rc"]')],
		[
			"a crate as the workspace gives it",
			MANIFEST.replace('json = "=1.0.157"', "json = { workspace = true }"),
		],
		["tests that Cargo doesn't look for", fact("autotests = false")],
		["another workspace", fact('workspace = "../base"')],
		[
			"features that are no list",
			MANIFEST.replace('json = "=1.0.157"', 'json = { version = "1", features = "raw" }'),
		],
		["no package table", MANIFEST.slice(MANIFEST.indexOf("[dependencies]"))],
		[
			"a listed crate's name for another one",
			MANIFEST.replace('json = "=1.0.157"', 'json = { version = "1", package = "net" }'),
		],
		[
			"a feature that isn't listed",
			MANIFEST.replace('json = "=1.0.157"', 'json = { version = "1", features = ["raw"] }'),
		],
		[
			"an optional dependency",
			MANIFEST.replace('json = "=1.0.157"', 'json = { version = "1", optional = true }'),
		],
		[
			"an installed crate by a path",
			MANIFEST.replace('json = "=1.0.157"', 'json = { path = "../base" }'),
		],
		["a crate of this repository by a version", MANIFEST.replace('{ path = "../base" }', '"1"')],
		["one by another path", MANIFEST.replace('"../base"', '"../../crates/base"')],
		["one with features", MANIFEST.replace('"../base" }', '"../base", features = ["x"] }')],
		["a build script", fact('build = "src/sign.rs"')],
		["a linked library", fact('links = "z"')],
		["a workspace of its own", `${MANIFEST}\n[workspace]\n`],
		["a compile-time library", `${MANIFEST}\n[lib]\nproc-macro = true\n`],
		["a program", `${MANIFEST}\n[[bin]]\nname = "tool"\npath = "src/sign.rs"\n`],
		["a feature", `${MANIFEST}\n[features]\nmore = []\n`],
		["build dependencies", `${MANIFEST}\n[build-dependencies]\njson = "1"\n`],
		["test dependencies", `${MANIFEST}\n[dev-dependencies]\njson = "1"\n`],
		["a platform's dependencies", `${MANIFEST}\n[target.'cfg(unix)'.dependencies]\njson = "1"\n`],
		["no dependencies table", MANIFEST.slice(0, MANIFEST.indexOf("\n[dependencies]"))],
		["text that isn't TOML", `${MANIFEST}\n[`],
	])("refuses the folder for %s", async (_label, text) => {
		expect(await manifest(text)).toContain(crateAt);
	});

	it("holds the crate's name once, and no other reserved word", async () => {
		expect(await manifest(licence(w))).toEqual([manifestAt]);
		expect(await manifest(licence(NAME))).toEqual([manifestAt]);
		expect(await manifest(`# ${w}\n${MANIFEST}`)).toEqual([manifestAt]);
		expect(await manifest(licence(ESCAPED))).toEqual([manifestAt]);
	});

	it("keeps the word reserved out of it, as every Cargo file does", async () => {
		expect(await manifest(licence("reserved"))).toEqual([manifestAt]);
	});

	it("is refused for a [lib] table once, not for src/<name>.rs too", async () => {
		expect(await manifest(`${MANIFEST}\n[lib]\nproc-macro = true\n`)).toEqual([crateAt]);
	});
});

describe("a reserved crate's sources", () => {
	it("may hold no cfg by a reserved word", async () => {
		const file = `${CRATE}src/sign.rs`;
		const text = `#[cfg(feature = "${w}")]\npub fn more() {}\n`;
		expect(await refused({ [file]: `${TREE[file]}${text}` })).toEqual([scrub(file)]);
	});

	it("name only listed files, and none in a reserved folder outside the crate", async () => {
		const file = `${CRATE}src/sign.rs`;
		const more = (line: string) => refused({ [file]: `${line}\n${TREE[file]}` });
		expect(await more(`const V: &str = include_str!("../../../packages/p-${w}/v.json");`)).toEqual([
			scrub(`packages/p-${w}/v.json (reserved)`),
		]);
		expect(await more('include!("../../outside.txt");')).toEqual([scrub(`${file} (unsupported)`)]);
		expect(await more('const L: &str = include_str!("../../../../up.txt");')).toEqual([
			scrub(`${file} (outside)`),
		]);
	});

	it("are read where one includes another", async () => {
		const [file, part] = [`${CRATE}src/sign.rs`, `${CRATE}src/part.rs`];
		const files = { [file]: `include!("part.rs");\n${TREE[file]}`, [part]: "fn part() {}\n" };
		expect(await refused(files)).toEqual([]);
		expect(await refused({ ...files, [part]: "mod deeper;\n" })).toEqual([
			scrub(`${file} (unsupported)`),
		]);
	});
});

describe("who may name a reserved crate", () => {
	const rust = "crates/base/src/lib.rs";

	it.each([
		["a path to it", `pub fn base() -> u8 {\n    ${IDENT}::sign("a")\n}\n`],
		["an extern crate", `extern crate ${IDENT} as other;\n`],
		["a raw name", `use r#${IDENT}::sign;\n`],
		["a name in a macro's arguments", `call!(${IDENT}::sign);\n`],
		[
			"a name in a macro's definition",
			`macro_rules! m {\n    () => {\n        ${IDENT}::sign\n    };\n}\n`,
		],
		["a string", `pub const NAME: &str = "${NAME}";\n`],
	])("no other Rust file: %s", async (_label, text) => {
		expect(await refused({ [rust]: text })).toEqual([rust]);
	});

	it("leaves comments alone", async () => {
		expect(await refused({ [rust]: `// ${IDENT}\n/* ${NAME} */\nfn f() {}\n` })).toEqual([]);
	});

	it.each<[string, string]>([
		["twice", workspace("base", NAME, NAME, "../apps/h/src-tauri")],
		["as another member", workspace("base", `./${NAME}`, "../apps/h/src-tauri")],
		["in a comment too", `# ${NAME}\n${TREE["crates/Cargo.toml"]}`],
		["a second time by an escape", workspace("base", NAME, ESCAPED, "../apps/h/src-tauri")],
		[
			"as an excluded folder",
			workspace("base", "../apps/h/src-tauri").replace(
				"resolver",
				`exclude = ["${NAME}"]\nresolver`,
			),
		],
		[
			"as a shared dependency",
			`${TREE["crates/Cargo.toml"]}\n[workspace.dependencies]\n${NAME} = { path = "${NAME}" }\n`,
		],
	])("the workspace's Cargo.toml as one member, not %s", async (_label, text) => {
		expect(await refused({ "crates/Cargo.toml": text })).toContain("crates/Cargo.toml");
	});

	it.each<[string, readonly string[]]>([
		["from a registry", [locked(NAME, [], 'source = "registry+https://example.com/index"')]],
		["twice", [OWN_LOCK, OWN_LOCK]],
		["with a package that depends on it", [OWN_LOCK, locked("other", [NAME])]],
		["with the app depending on it and no pinned file", [OWN_LOCK, locked("desktop", [NAME])]],
		["only as a dependency", [locked("desktop", [NAME])]],
		["with a dependency on it by an escape", [OWN_LOCK, locked("desktop", [ESCAPED])]],
	])("the workspace's Cargo.lock as its own package, not %s", async (_label, packages) => {
		const text = lockfile(locked("base"), ...packages);
		expect(await refused({ "crates/Cargo.lock": text })).toEqual(["crates/Cargo.lock"]);
	});

	it("no Cargo.toml without a pinned file, and no config", async () => {
		const lock = `${APP}Cargo.lock`;
		expect(await refused({ [lock]: lockfile(OWN_LOCK) })).toEqual([lock]);
		const files = { [`${APP}Cargo.toml`]: app(PATH_LINE) };
		expect(await refused(files)).toEqual([`${APP}Cargo.toml`]);
		expect(await refused({ "crates/deny.toml": `[bans]\nskip = ["${NAME}"]\n` })).toEqual([
			"crates/deny.toml",
		]);
	});

	it.each([
		["its library as another crate's", `\n[lib]\npath = "../${ESCAPED}/src/lib.rs"\n`],
		["a path over two lines", `\n[lib]\npath = """../${SPLIT}/src/lib.rs"""\n`],
		[
			"a dependency by another name",
			`\n[dependencies]\nplain = { path = "../${ESCAPED}", package = "${ESCAPED}" }\n`,
		],
		["a key", `\n[dependencies]\n"${ESCAPED}" = "1"\n`],
	])("no Cargo.toml in another spelling: %s", async (_label, text) => {
		const file = "crates/base/Cargo.toml";
		expect(await refused({ [file]: `${TREE[file]}${text}` })).toContain(file);
	});

	it("no module of another language", async () => {
		const file = "apps/h/src/index.ts";
		const text = `export const args = ["test", "-p", "${NAME}"] as const;\n`;
		expect(await refused({ [file]: text }, { checks: ["tree-rules"] })).toEqual([file]);
	});
});

describe("the one Rust file pinned for a reserved crate", () => {
	const connected = (
		files: Readonly<Record<string, string | null>> = {},
		pins: readonly PinnedFile[] = [pin()],
	) => refused({ ...CONNECTED, ...files }, { pins });

	it("lifts nothing once it changes", async () => {
		expect(await connected({ [USER_FILE]: `// More.\n${USER_TEXT}` })).toEqual([
			`${APP}Cargo.toml`,
			USER_FILE,
			`${USER_FILE} (changed)`,
			"crates/Cargo.lock",
		]);
	});

	it("is due once its branch is here, and is refused before that", async () => {
		expect(await refused({ [PAGE]: "m7\n" }, { pins: [pin()] })).toEqual([
			`${USER_FILE} (missing)`,
		]);
		expect(await refused({}, { pins: [pin()] })).toEqual([]);
		expect(await connected({ [PAGE]: null })).toContain(`${USER_FILE} (early)`);
	});

	it("needs the crate, and a listed Cargo.toml that holds it in its src", async () => {
		const judge = (tracked: readonly string[], entry = pin()): readonly string[] => {
			const { repo } = checkout({ ...CONNECTED, [entry.file]: USER_TEXT });
			const at = new Checkout(repo.dir, undefined, { allowedRoots: [], crates: CRATES });
			const { held, links, sources, refused: found } = judgePins(at, [PAGE, ...tracked], [entry]);
			expect([held, links]).toEqual([[], []]);
			return [
				...sources.map(({ file, manifest }) => `${file} in ${manifest}`),
				...found.map(({ rel, kind }) => `${scrub(rel)} (${kind})`),
			];
		};
		const all = [USER_FILE, `${APP}Cargo.toml`, `${CRATE}Cargo.toml`];
		expect(judge(all)).toEqual([`${USER_FILE} in ${APP}Cargo.toml`]);
		expect(judge(all.slice(0, 2))).toEqual([`${manifestAt} (package)`]);
		expect(judge([USER_FILE, `${CRATE}Cargo.toml`])).toEqual([`${USER_FILE} (package)`]);
		expect(judge([...all, `${APP}src/Cargo.toml`])).toEqual([`${USER_FILE} (package)`]);
		const own = pin({ file: "crates/base/src/user.rs" });
		expect(judge([own.file, "crates/base/Cargo.toml", `${CRATE}Cargo.toml`], own)).toEqual([
			`${own.file} in crates/base/Cargo.toml`,
		]);
	});

	it.each<[string, Partial<PinnedFile>]>([
		["a file of another language", { file: "apps/h/src/modules.ts" }],
		["a test", { file: `${APP}src/admin/tests.rs` }],
		["a program's folder", { file: `${APP}src/bin/tool.rs` }],
		["one with a src folder of its own", { file: `${APP}src/bin/src/tool.rs` }],
		["a file outside a src folder", { file: `${APP}build.rs` }],
		["a reserved file", { file: `${CRATE}src/sign.rs` }],
		["a file outside apps and crates", { file: "packages/h/src/modules.rs" }],
		["a path from a folder above", { file: `x/${USER_FILE}` }],
		["a file in upper case", { file: `${APP}src/admin/Other.rs` }],
		["a file with a hyphen", { file: `${APP}src/admin/more-modules.rs` }],
		["a copy of a source", { file: `${USER_FILE}.orig` }],
		["another name than the folder's", { name: `y-${w}` }],
		["a package's name", { name: `@x/${NAME}` }],
		["a folder that is no crate's", { root: `crates/y-${w}/`, name: `y-${w}` }],
		["a hash of another form", { sha256: "0" }],
	])("is no entry with %s", async (_label, more) => {
		const entry = pin(more);
		const found = await connected({ [entry.file]: USER_TEXT }, [entry]);
		expect(found).toContain(scrub(`${entry.file} (entry)`));
	});

	it.each<[string, readonly string[]]>([
		["a second time", [PATH_LINE, "", "[dev-dependencies]", PATH_LINE]],
		["with a feature", [PATH_LINE.replace(" }", ', features = ["x"] }')]],
		["by another path", [PATH_LINE.replace("../../../", "../../../crates/../")]],
		["under another name", [`other = { path = "../../../crates/${NAME}", package = "${NAME}" }`]],
		["for tests alone", ["", "[dev-dependencies]", PATH_LINE]],
		["for a build script", ["", "[build-dependencies]", PATH_LINE]],
		["in a feature too", [PATH_LINE, "", "[features]", `more = ["dep:${NAME}"]`]],
		["in a comment too", [PATH_LINE, `# ${NAME}`]],
		["after a blank", [` ${PATH_LINE}`]],
		["before a comment", [`${PATH_LINE} # More.`]],
		[
			"for tests by an escape too",
			[
				PATH_LINE,
				"",
				"[dev-dependencies]",
				`"${ESCAPED}" = { path = "../../../crates/${ESCAPED}" }`,
			],
		],
	])("lets the app depend on the crate in one line, not %s", async (_label, lines) => {
		expect(await connected({ [`${APP}Cargo.toml`]: app(...lines) })).toContain(`${APP}Cargo.toml`);
	});

	it("reads that line in a checkout with other line ends too", async () => {
		const crlf = app(PATH_LINE).replaceAll("\n", `${String.fromCharCode(13)}\n`);
		expect(await connected({ [`${APP}Cargo.toml`]: crlf })).toEqual([]);
	});

	it("lets no other package or file use the crate", async () => {
		const other = "crates/base/Cargo.toml";
		expect(
			await connected({
				[other]: `${TREE[other]}\n[dependencies]\n${NAME} = { path = "../${NAME}" }\n`,
			}),
		).toEqual([other]);
		expect(
			await connected({ [`${APP}src/lib.rs`]: `pub mod admin;\n\nuse ${IDENT}::sign;\n` }),
		).toEqual([`${APP}src/lib.rs`]);
		const lock = lockfile(locked("base", [NAME]), locked("desktop", ["base", NAME]), OWN_LOCK);
		expect(await connected({ "crates/Cargo.lock": lock })).toEqual(["crates/Cargo.lock"]);
	});

	it.each<[string, readonly string[]]>([
		["without the crate's package", [locked("desktop", ["base", NAME])]],
		[
			"for a package from a registry",
			[
				locked("desktop", ["base", NAME], 'source = "registry+https://example.com/index"'),
				OWN_LOCK,
			],
		],
		[
			"with the name in another place",
			[locked("desktop", ["base", NAME]), OWN_LOCK, locked("z", [], `checksum = "${NAME}"`)],
		],
	])(
		"lets the workspace's Cargo.lock hold the app's dependency, not %s",
		async (_label, packages) => {
			const lock = lockfile(locked("base"), ...packages);
			expect(await connected({ "crates/Cargo.lock": lock })).toEqual(["crates/Cargo.lock"]);
		},
	);
});
