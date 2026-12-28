import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { reservedWord } from "../../../reserved-tests.ts";
import { type ScanCheck, scan, Walks } from "../lib/discovery.ts";
import { listCheckout, listedSet, packageDirs } from "../lib/listing.ts";
import { Checkout, type FsOps, fold, nodeFs } from "../lib/safe-fs.ts";
import { workspacePackages } from "../reserved-tripwire.ts";
import {
	gitEnvOf,
	type LibraryChange,
	mutatedLibrary,
	readerSpy,
	scrub,
	type TempRepo,
	tempRepo,
	word,
} from "./temp-repo.ts";

// The folders tools scan, on synthetic repositories: names and kinds only. The reader spy refuses
// every open of an ignored file or of one outside the repository, and no scan may try one.
// Compared paths are scrubbed.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

const w = word();
const root = `spikes/zz-${w}/`;
// The allowed root's own files, so its folder exists; no scan lists them.
const held = { [`${root}package.json`]: "{}", [`${root}src/x.ts`]: "" };
// Whether a scan listed a folder inside the allowed root.
const listedInside = (readdirs: readonly string[]): boolean =>
	readdirs.some((rel) => rel.startsWith(scrub(root)));
// biome-ignore lint/suspicious/noTemplateCurlyInString: tsconfig's template variable for a project's folder.
const CONFIG_DIR = "${configDir}";

// The folder that holds this file's mutated copies of the gate's library.
let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// The modules a scan runs on: the real library's, or a mutated copy's, whose objects never meet
// the real ones.
interface Library {
	readonly scan: typeof scan;
	readonly Walks: typeof Walks;
	readonly listCheckout: typeof listCheckout;
	readonly listedSet: typeof listedSet;
	readonly packageDirs: typeof packageDirs;
	readonly workspacePackages: typeof workspacePackages;
	readonly Checkout: typeof Checkout;
	readonly fold: typeof fold;
	readonly nodeFs: FsOps;
}

const REAL: Library = {
	scan,
	Walks,
	listCheckout,
	listedSet,
	packageDirs,
	workspacePackages,
	Checkout,
	fold,
	nodeFs,
};

// A copy of the gate's library with `changes` made, each module loaded from the copy's own files.
async function copyWith(changes: readonly LibraryChange[]): Promise<Library> {
	const at = mutatedLibrary(copies, changes);
	const discovery = (await import(
		at("tools/verify/lib/discovery.ts")
	)) as typeof import("../lib/discovery.ts");
	const listing = (await import(
		at("tools/verify/lib/listing.ts")
	)) as typeof import("../lib/listing.ts");
	const tripwire = (await import(
		at("tools/verify/reserved-tripwire.ts")
	)) as typeof import("../reserved-tripwire.ts");
	const safe = (await import(
		at("tools/verify/lib/safe-fs.ts")
	)) as typeof import("../lib/safe-fs.ts");
	return {
		scan: discovery.scan,
		Walks: discovery.Walks,
		listCheckout: listing.listCheckout,
		listedSet: listing.listedSet,
		packageDirs: listing.packageDirs,
		workspacePackages: tripwire.workspacePackages,
		Checkout: safe.Checkout,
		fold: safe.fold,
		nodeFs: safe.nodeFs,
	};
}

interface Tree {
	readonly files?: Readonly<Record<string, string>>;
	readonly ignored?: Readonly<Record<string, string>>;
	// After the files: links at paths below the repository, to folders below it.
	readonly junctions?: Readonly<Record<string, string>>;
	// Files in the folder beside the repository, which "../outside/" from its root reaches.
	readonly outside?: Readonly<Record<string, string>>;
	// The repository folder's own name.
	readonly name?: string;
}

const WORKSPACE = { "pnpm-workspace.yaml": "packages:\n  - pkgs/*\n  - spikes/*\n" };

// In file texts, <IN> stands for the repository's absolute path and <OUT> for the folder beside
// it, with / separators; <UP> is <IN> in upper case, and <NFC> is <IN> in NFC.
function placed(repo: TempRepo, text: string): string {
	const forward = (dir: string): string => dir.split(path.sep).join("/");
	return text
		.replaceAll("<IN>", forward(repo.dir))
		.replaceAll("<UP>", forward(repo.dir).toUpperCase())
		.replaceAll("<NFC>", forward(repo.dir).normalize("NFC"))
		.replaceAll("<OUT>", forward(repo.outside));
}

function fixture(tree: Tree): TempRepo {
	const repo = tempRepo(tree.name === undefined ? {} : { name: tree.name });
	repos.push(repo);
	for (const [file, text] of Object.entries({ ...WORKSPACE, ...tree.files }))
		repo.write(file, placed(repo, text));
	repo.commit();
	const ignored = Object.keys(tree.ignored ?? {});
	if (ignored.length > 0) repo.ignore(...ignored);
	for (const [file, text] of Object.entries(tree.ignored ?? {})) repo.write(file, text);
	for (const [file, target] of Object.entries(tree.junctions ?? {}))
		repo.link(file, target, "junction");
	for (const [file, text] of Object.entries(tree.outside ?? {})) {
		const at = path.join(repo.outside, ...file.split("/"));
		mkdirSync(path.dirname(at), { recursive: true });
		writeFileSync(at, text);
	}
	return repo;
}

// What one scan refuses, as "path: kind", and the folders it listed. `platform` asks for that
// platform's reading of names and paths, whatever the host: the host's file system still answers
// the lookups. `library` runs the scan: the real one, or a mutated copy.
async function scanned(
	tree: Tree,
	check: ScanCheck,
	platform?: NodeJS.Platform,
	library: Library = REAL,
): Promise<{ refused: string[]; readdirs: string[] }> {
	const repo = fixture(tree);
	const { listing } = await library.listCheckout(repo.dir, { env: gitEnvOf(repo) });
	if (listing === null) throw new Error("no listing");
	const ignored = new Set(Object.keys(tree.ignored ?? {}));
	const spy = readerSpy(
		repo.dir,
		(rel) => ignored.has(rel) || reservedWord.test(rel) || path.isAbsolute(rel),
		library.nodeFs,
	);
	const checkout = new library.Checkout(repo.dir, spy.fs, { allowedRoots: [root] });
	const listed = library.listedSet(listing);
	const isListed = (rel: string): boolean => listed.has(library.fold(rel));
	const files = [...listing.entries.map((entry) => entry.path), ...listing.untracked].filter(
		(rel) => !reservedWord.test(rel) && checkout.kindOf(rel) === "file",
	);
	const text = (rel: string): string | null => {
		const got = isListed(rel) ? checkout.readText(rel) : "unreadable";
		return got === "unreadable" ? null : got;
	};
	const packages = library.packageDirs(checkout, listing);
	const input = {
		checkout,
		listed: isListed,
		files,
		text,
		allowedRoots: [root],
		packages,
		workspace: library.workspacePackages(packages.dirs, text),
		walks: new library.Walks(checkout, [root]),
		...(platform === undefined ? {} : { platform }),
	};
	const result = library.scan(check, input);
	expect(spy.refused).toEqual([]);
	expect(spy.readdirs.filter((dir) => path.isAbsolute(dir))).toEqual([]);
	return {
		refused: result.refused.map(({ rel, kind }) => scrub(`${rel}: ${kind}`)),
		readdirs: spy.readdirs,
	};
}

const refused = async (
	tree: Tree,
	check: ScanCheck,
	platform?: NodeJS.Platform,
	library: Library = REAL,
): Promise<string[]> => (await scanned(tree, check, platform, library)).refused;

describe("walks", () => {
	const foldsCase = process.platform === "win32" || process.platform === "darwin";

	// Elsewhere another spelling is another path, which is missing here.
	it("serves a folder below a walked one whatever spelling the platform folds to it", () => {
		const repo = fixture({ files: { "pkgs/a/src/x.ts": "", "pkgs/a/src/y.ts": "" } });
		const spy = readerSpy(repo.dir);
		const walks = new Walks(new Checkout(repo.dir, spy.fs), [root]);
		expect(walks.below("pkgs").kind).toBe("dir");
		const listed = [...spy.readdirs];
		const entries = (base: string): string[] =>
			walks.below(base).entries.map(({ rel, kind }) => `${rel}: ${kind}`);
		const found = foldsCase ? ["pkgs/a/src/x.ts: file", "pkgs/a/src/y.ts: file"] : [];
		expect([walks.below("pkgs/A/src").kind, entries("pkgs/A/src")]).toEqual([
			foldsCase ? "dir" : "missing",
			found,
		]);
		expect([walks.below("PKGS").kind, entries("PKGS").length]).toEqual(
			foldsCase ? ["dir", 4] : ["missing", 0],
		);
		expect(spy.readdirs).toEqual(listed);
	});
});

describe("scan-cargo", () => {
	const crate = {
		"c/Cargo.toml": '[package]\nname = "c"\n',
		"c/src/lib.rs": "",
		"c/tests/ok.rs": "",
	};

	it("passes a crate whose targets are all listed, and never walks target/", async () => {
		const ignored = { "c/target/debug/build/x/out/gen.rs": "", "c/target/x.rs": "" };
		const { refused: found, readdirs } = await scanned({ files: crate, ignored }, "scan-cargo");
		expect(found).toEqual([]);
		expect(readdirs.some((rel) => rel.startsWith("c/target"))).toBe(false);
	});

	it("scans a crate whose manifest is spelled in another case", async () => {
		const files = { "c/CARGO.TOML": '[package]\nname = "c"\n', "c/src/lib.rs": "" };
		const ignored = { "c/build.rs": "", "c/tests/x.rs": "" };
		// On the host's own reading, then on each platform's by name.
		for (const platform of [undefined, "linux", "win32", "darwin"] as const) {
			expect([platform, await refused({ files, ignored }, "scan-cargo", platform)]).toEqual([
				platform,
				["c/build.rs: unlisted", "c/tests/x.rs: unlisted"],
			]);
		}
	});

	// A backslash is part of a name on Linux and macOS, where Cargo matches another folder than the
	// walk does. Each platform's reading is asked for by name, so every host proves all three.
	it("refuses a workspace whose glob member or exclude holds a backslash off Windows, and walks it as Windows reads it", async () => {
		const files = {
			"w/Cargo.toml": '[workspace]\nmembers = ["crates\\\\*"]\n',
			"x/Cargo.toml": '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates\\\\skip"]\n',
			"y/Cargo.toml": '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/skip"]\n',
		};
		const ignored = { "w/crates/a/Cargo.toml": "" };
		const walked = ["w/crates/a/Cargo.toml: unlisted"];
		const both = ["w/Cargo.toml: unsupported", ...walked, "x/Cargo.toml: unsupported"];
		expect(await refused({ files, ignored }, "scan-cargo", "linux")).toEqual(both);
		expect(await refused({ files, ignored }, "scan-cargo", "darwin")).toEqual(both);
		expect(await refused({ files, ignored }, "scan-cargo", "win32")).toEqual(walked);
		expect(await refused({ files, ignored }, "scan-cargo")).toEqual(
			process.platform === "win32" ? walked : both,
		);
	});

	it("refuses ignored auto-targets: tests, binaries, examples and benches, *.rs and */main.rs", async () => {
		const ignored = {
			"c/tests/x.rs": "",
			"c/src/bin/x.rs": "",
			"c/src/bin/y/main.rs": "",
			"c/examples/x.rs": "",
			"c/benches/x.rs": "",
			"c/tests/deep/other.rs": "",
		};
		expect(await refused({ files: crate, ignored }, "scan-cargo")).toEqual([
			"c/src/bin/x.rs: unlisted",
			"c/src/bin/y/main.rs: unlisted",
			"c/tests/x.rs: unlisted",
			"c/benches/x.rs: unlisted",
			"c/examples/x.rs: unlisted",
		]);
	});

	it("refuses an ignored build.rs, unless [package] build is false or names a script", async () => {
		const ignored = { "c/build.rs": "", "f/build.rs": "", "p/build.rs": "" };
		const files = {
			...crate,
			"f/Cargo.toml": '[package]\nname = "f"\nbuild = false\n',
			"p/Cargo.toml": '[package]\nname = "p"\nbuild = "tools/build.rs"\n',
		};
		expect(await refused({ files, ignored }, "scan-cargo")).toEqual(["c/build.rs: unlisted"]);
	});

	it("refuses an ignored .cargo config, toolchain file or parent manifest, in the crate's folder or above it", async () => {
		const files = { "w/c/Cargo.toml": '[package]\nname = "c"\n', "w/c/src/lib.rs": "" };
		const ignored = {
			"w/c/.cargo/config.toml": "",
			"w/.cargo/config": "",
			"rust-toolchain.toml": "",
			"w/c/rust-toolchain": "",
			"w/Cargo.toml": "",
		};
		expect(await refused({ files, ignored }, "scan-cargo")).toEqual([
			"w/c/.cargo/config.toml: unlisted",
			"w/c/rust-toolchain: unlisted",
			"w/Cargo.toml: unlisted",
			"w/.cargo/config: unlisted",
			"rust-toolchain.toml: unlisted",
		]);
	});

	it("refuses an ignored clippy or rustfmt config in the crate's folder or above it, and leaves a listed one alone", async () => {
		const files = {
			"w/c/Cargo.toml": '[package]\nname = "c"\n',
			"w/c/src/lib.rs": "",
			"w/c/rustfmt.toml": 'edition = "2024"\n',
		};
		const ignored = {
			"w/c/clippy.toml": "",
			"w/.clippy.toml": "",
			".rustfmt.toml": "",
			"w/rustfmt.toml": "",
		};
		expect(await refused({ files, ignored }, "scan-cargo")).toEqual([
			"w/c/clippy.toml: unlisted",
			"w/.clippy.toml: unlisted",
			"w/rustfmt.toml: unlisted",
			".rustfmt.toml: unlisted",
		]);
	});

	// rustfmt looks for its config from each file it formats, up to the root.
	const formatted = {
		files: {
			"c/Cargo.toml": '[package]\nname = "c"\n',
			"c/src/lib.rs": "",
			"c/src/net/wire.rs": "",
		},
		ignored: { "c/src/net/rustfmt.toml": "", "c/src/.rustfmt.toml": "" },
	};

	it("refuses an ignored rustfmt config in a Rust source's own folder or one above it", async () => {
		expect(await refused(formatted, "scan-cargo")).toEqual([
			"c/src/.rustfmt.toml: unlisted",
			"c/src/net/rustfmt.toml: unlisted",
		]);
	});

	it("mutation: from a copy without the clippy and rustfmt names, the ignored configs pass", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: 'const CLIPPY_CONFIGS = ["clippy.toml", ".clippy.toml"];\nconst RUSTFMT_CONFIGS = ["rustfmt.toml", ".rustfmt.toml"];',
				to: "const CLIPPY_CONFIGS: string[] = [];\nconst RUSTFMT_CONFIGS: string[] = [];",
			},
		]);
		expect(await refused(formatted, "scan-cargo")).toHaveLength(2);
		expect(await refused(formatted, "scan-cargo", undefined, copy)).toEqual([]);
	});

	it("refuses a junction in a target folder, and a .cargo folder that is one", async () => {
		const repo = { files: { ...crate, "elsewhere/x.rs": "" } };
		const tree = { ...repo, junctions: { "c/tests/linked": "elsewhere", "c/.cargo": "elsewhere" } };
		const found = await refused(tree, "scan-cargo");
		expect(found).toEqual([
			"c/tests/linked: link",
			"c/.cargo/config: link",
			"c/.cargo/config.toml: link",
		]);
	});

	it("refuses an ignored crate a workspace's glob members match, outside its excludes", async () => {
		const files = {
			"Cargo.toml": '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/skip"]\n',
		};
		const ignored = { "crates/a/Cargo.toml": "", "crates/skip/Cargo.toml": "" };
		expect(await refused({ files, ignored }, "scan-cargo")).toEqual([
			"crates/a/Cargo.toml: unlisted",
		]);
	});

	// A glob member that ends in **, which Cargo's glob matches against every folder below its base.
	const deepGlob = {
		files: { "Cargo.toml": '[workspace]\nmembers = ["crates/**"]\n' },
		ignored: { "crates/x/Cargo.toml": "", "crates/x/lib.rs": "", "crates/x/y/Cargo.toml": "" },
	};

	it("refuses an ignored crate a glob member that ends in ** matches, at any depth below its base", async () => {
		expect(await refused(deepGlob, "scan-cargo")).toEqual([
			"crates/x/Cargo.toml: unlisted",
			"crates/x/y/Cargo.toml: unlisted",
		]);
	});

	it("mutation: from a copy that matches a closing ** only as a prefix, the ignored crates pass", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: 'result = (pattern === "**" && go(i + 1, j)) || prefix;',
				to: "result = prefix;",
			},
		]);
		expect(await refused(deepGlob, "scan-cargo", undefined, copy)).toEqual([]);
	});

	// An exclude whose folder a member's path starts, which Cargo keeps as a member: the workspace's
	// own folder, a folder above the crate, and an absolute member, which these checks take to start
	// every path. With only the glob member, the exclude leaves the crate out.
	const heldExclude = (members: string) => ({
		files: {
			"Cargo.toml": `[package]\nname = "root"\n\n[workspace]\nmembers = ${members}\nexclude = ["crates/x"]\n`,
			"src/lib.rs": "",
			"crates/Cargo.toml": '[package]\nname = "c"\n\n[lib]\npath = "lib.rs"\n',
			"crates/lib.rs": "",
		},
		ignored: { "crates/x/Cargo.toml": "", "crates/x/src/lib.rs": "" },
	});
	const HOLDING = ['[".", "crates/*"]', '["crates", "crates/*"]', '["<IN>", "crates/*"]'];

	it("refuses an ignored crate that an exclude names where a member's path starts its folder's, as Cargo keeps it a member, on the host and the platform values linux, win32 and darwin", async () => {
		for (const platform of [undefined, "linux", "win32", "darwin"] as const) {
			for (const members of HOLDING) {
				expect([
					platform,
					members,
					await refused(heldExclude(members), "scan-cargo", platform),
				]).toEqual([platform, members, ["crates/x/Cargo.toml: unlisted"]]);
			}
			expect([
				platform,
				await refused(heldExclude('["crates/*"]'), "scan-cargo", platform),
			]).toEqual([platform, []]);
		}
	});

	it("mutation: from a copy that leaves out every excluded folder, the crates the members hold pass", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "if (!excluded.has(rel) || heldByMember(rel))",
				to: "if (!excluded.has(rel))",
			},
		]);
		for (const members of HOLDING) {
			expect([members, await refused(heldExclude(members), "scan-cargo", undefined, copy)]).toEqual(
				[members, []],
			);
		}
	});

	it("mutation: from a copy that reads an absolute member as a relative one, the crate it holds passes", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: 'absolutePath(value.replaceAll("\\\\", "/")) || driveRelative(value)\n\t\t\t? null',
				to: "false\n\t\t\t? null",
			},
		]);
		const tree = heldExclude('["<IN>", "crates/*"]');
		expect(await refused(tree, "scan-cargo", undefined, copy)).toEqual([]);
	});

	// The same for a workspace below the root, whose folder each member's path starts from: a member
	// naming the folder above the excluded crate, written plain, with a trailing or doubled slash, or
	// after ./, which Cargo reads without its empty and . parts; and one written with a backslash,
	// which Windows reads as a separator.
	const heldBelow = (members: string) => ({
		files: {
			"w/Cargo.toml": `[workspace]\nmembers = ${members}\nexclude = ["crates/x"]\n`,
			"w/crates/Cargo.toml": '[package]\nname = "c"\n\n[lib]\npath = "lib.rs"\n',
			"w/crates/lib.rs": "",
		},
		ignored: { "w/crates/x/Cargo.toml": "", "w/crates/x/src/lib.rs": "" },
	});
	const BELOW = [
		'["crates", "crates/*"]',
		'["crates/", "crates/*"]',
		'["crates//", "crates/*"]',
		'["./crates/", "crates/*"]',
	];
	const BACKSLASHED = ['["crates\\\\", "crates/*"]', '[".\\\\crates", "crates/*"]'];
	const heldCrate = ["w/crates/x/Cargo.toml: unlisted"];

	it("refuses an ignored crate that an exclude names where a member's path starts its folder's, in a workspace below the root, its member with empty parts too, on the host and the platform values linux, win32 and darwin", async () => {
		for (const platform of [undefined, "linux", "win32", "darwin"] as const) {
			for (const members of BELOW) {
				expect([
					platform,
					members,
					await refused(heldBelow(members), "scan-cargo", platform),
				]).toEqual([platform, members, heldCrate]);
			}
			expect([platform, await refused(heldBelow('["crates/*"]'), "scan-cargo", platform)]).toEqual([
				platform,
				[],
			]);
		}
	});

	it("refuses an ignored crate a member written with a backslash holds on Windows, where Cargo splits it there, on the host and the platform value win32", async () => {
		for (const members of BACKSLASHED) {
			expect([members, await refused(heldBelow(members), "scan-cargo", "win32")]).toEqual([
				members,
				heldCrate,
			]);
			expect([members, await refused(heldBelow(members), "scan-cargo")]).toEqual([
				members,
				process.platform === "win32" ? heldCrate : [],
			]);
		}
	});

	// Each part of a member's reading, as a copy without it reads the member, and the rows it lets
	// through on the platform value win32.
	const MEMBER_PARTS: readonly (readonly [string, string, string, readonly string[]])[] = [
		[
			"starts a member's path at the root, not the workspace's folder",
			'...(dir === "" ? [] : dir.split("/")),',
			"",
			[...BELOW, ...BACKSLASHED],
		],
		[
			"keeps a member's empty parts",
			'.filter((part) => part !== "" && part !== ".")',
			'.filter((part) => part !== ".")',
			BELOW.slice(1),
		],
		[
			"splits a member at / only",
			"...value.split(separator).filter(",
			'...value.split("/").filter(',
			BACKSLASHED,
		],
	];

	it.each(MEMBER_PARTS)(
		"mutation: from a copy that %s, the crates those members hold pass",
		async (_label, from, to, rows) => {
			const copy = await copyWith([{ file: "tools/verify/lib/discovery.ts", from, to }]);
			for (const members of rows) {
				const tree = heldBelow(members);
				expect([members, await refused(tree, "scan-cargo", "win32")]).toEqual([members, heldCrate]);
				expect([members, await refused(tree, "scan-cargo", "win32", copy)]).toEqual([members, []]);
			}
		},
	);

	// Cargo compares an exclude with a member's path exactly on every platform, so one in another case
	// leaves the crate a member.
	const excludeCase = {
		files: { "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/Vendor"]\n' },
		ignored: { "crates/vendor/Cargo.toml": "" },
	};

	it("refuses an ignored crate whose folder an exclude names in another case, as Cargo compares excludes exactly, on the host and the platform values win32 and darwin", async () => {
		for (const platform of [undefined, "win32", "darwin"] as const) {
			expect([platform, await refused(excludeCase, "scan-cargo", platform)]).toEqual([
				platform,
				["crates/vendor/Cargo.toml: unlisted"],
			]);
		}
	});

	it("mutation: from a copy that folds an exclude as Windows compares names, the ignored crate passes", async () => {
		const file = "tools/verify/lib/discovery.ts";
		const copy = await copyWith([
			{
				file,
				from: 'return typeof rel === "string" ? [rel] : [];',
				to: 'return typeof rel === "string" ? [fold(rel, "win32")] : [];',
			},
			{ file, from: "!excluded.has(rel)", to: '!excluded.has(fold(rel, "win32"))' },
		]);
		expect(await refused(excludeCase, "scan-cargo", undefined, copy)).toEqual([]);
	});

	// Excludes that hold a .. part, which Cargo keeps when it compares an exclude with a member's
	// path, so each leaves the crate a member; and . and doubled slashes, which it drops.
	const parentExcludes = ["x/../crates/vendor", "crates/vendor/../vendor", "crates/vendor/x/.."];
	const dropped = ["./crates/vendor", "crates//vendor", "crates/./vendor", "crates/vendor/"];
	const excludeTree = (value: string) => ({
		files: {
			"Cargo.toml": `[workspace]\nmembers = ["crates/*"]\nexclude = ["${value}"]\n`,
			"crates/a/Cargo.toml": '[package]\nname = "a"\n',
		},
		ignored: { "crates/vendor/Cargo.toml": "", "crates/vendor/src/lib.rs": "" },
	});

	it("refuses an ignored crate that an exclude with a .. part names, as Cargo leaves it a member, and leaves out one . and empty parts name, on the host and the platform values linux, win32 and darwin", async () => {
		for (const platform of [undefined, "linux", "win32", "darwin"] as const) {
			for (const value of parentExcludes) {
				expect([
					platform,
					value,
					await refused(excludeTree(value), "scan-cargo", platform),
				]).toEqual([platform, value, ["crates/vendor/Cargo.toml: unlisted"]]);
			}
			for (const value of dropped) {
				expect([
					platform,
					value,
					await refused(excludeTree(value), "scan-cargo", platform),
				]).toEqual([platform, value, []]);
			}
		}
	});

	it("mutation: from a copy that resolves an exclude's .. parts, the ignored crate passes", async () => {
		const copy = await copyWith([
			{ file: "tools/verify/lib/discovery.ts", from: "if (parent(value)) return [];", to: "" },
		]);
		for (const value of parentExcludes) {
			expect([value, await refused(excludeTree(value), "scan-cargo", undefined, copy)]).toEqual([
				value,
				[],
			]);
		}
	});

	// An absolute exclude: the checkout's path exactly, as Cargo compares it, which leaves the crate
	// out, and the same in another case, which Cargo doesn't take for the root.
	const absoluteExclude = (spelling: string) => ({
		files: {
			"Cargo.toml": `[workspace]\nmembers = ["crates/*"]\nexclude = ["${spelling}/crates/vendor"]\n`,
			"crates/a/Cargo.toml": '[package]\nname = "a"\n',
		},
		ignored: { "crates/vendor/Cargo.toml": "", "crates/vendor/src/lib.rs": "" },
	});
	const ABSOLUTE_REFUSED = ["Cargo.toml: unsupported", "crates/vendor/Cargo.toml: unlisted"];

	it("leaves out the crate an absolute exclude names when it spells the checkout's path exactly, and refuses one that spells it in another case, as Cargo compares excludes exactly, on the host and the platform values linux, win32 and darwin", async () => {
		for (const platform of [undefined, "linux", "win32", "darwin"] as const) {
			expect([platform, await refused(absoluteExclude("<IN>"), "scan-cargo", platform)]).toEqual([
				platform,
				[],
			]);
			expect([platform, await refused(absoluteExclude("<UP>"), "scan-cargo", platform)]).toEqual([
				platform,
				ABSOLUTE_REFUSED,
			]);
		}
	});

	it("mutation: from a copy that compares an absolute exclude with the root as Windows compares names, the crate it names in another case passes", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "rootParts.every((part, at) => parts[at] === part)",
				to: 'rootParts.every((part, at) => fold(parts[at] ?? "", "win32") === fold(part, "win32"))',
			},
		]);
		for (const platform of ["win32", "darwin"] as const) {
			expect([
				platform,
				await refused(absoluteExclude("<UP>"), "scan-cargo", platform, copy),
			]).toEqual([platform, []]);
		}
	});

	// Excludes that hold a .. part between backslashes, which Windows reads as separators: Cargo there
	// keeps the .. part and so leaves the crate a member. Elsewhere a backslash is part of a name, and
	// the manifest is refused.
	const backslashed = [
		"crates\\x\\..\\vendor",
		"crates/x\\..\\vendor",
		"crates\\vendor\\..\\vendor",
	];
	const literalExclude = (value: string) => ({
		files: {
			"Cargo.toml": `[workspace]\nmembers = ["crates/*"]\nexclude = ['${value}']\n`,
			"crates/a/Cargo.toml": '[package]\nname = "a"\n',
		},
		ignored: { "crates/vendor/Cargo.toml": "", "crates/vendor/src/lib.rs": "" },
	});

	it("refuses an ignored crate that an exclude with a .. part between backslashes names, as Cargo on Windows leaves it a member, on the host and the platform values linux, win32 and darwin", async () => {
		const windows = ["crates/vendor/Cargo.toml: unlisted"];
		const elsewhere = ["Cargo.toml: unsupported"];
		for (const value of backslashed) {
			for (const platform of [undefined, "linux", "win32", "darwin"] as const) {
				const read = platform ?? process.platform;
				expect([
					value,
					platform,
					await refused(literalExclude(value), "scan-cargo", platform),
				]).toEqual([value, platform, read === "win32" ? windows : elsewhere]);
			}
		}
	});

	it("mutation: from a copy that splits an exclude at / only, the crate a backslashed .. part names passes on Windows", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: 'const separator = platform === "win32" ? /[\\\\/]/ : "/";',
				to: 'const separator = "/";',
			},
		]);
		for (const value of backslashed) {
			expect([value, await refused(literalExclude(value), "scan-cargo", "win32", copy)]).toEqual([
				value,
				[],
			]);
		}
	});

	// Cargo's glob walk follows a link at the glob's base and at any level it matches.
	const linkedBase = {
		files: {
			"Cargo.toml": '[workspace]\nmembers = ["vendor/*"]\n',
			"elsewhere/x/Cargo.toml": '[package]\nname = "x"\n',
		},
		junctions: { vendor: "elsewhere" },
	};

	it("refuses a glob member whose base or a middle level is a junction, and leaves a missing base alone", async () => {
		const files = {
			...linkedBase.files,
			"w/Cargo.toml": '[workspace]\nmembers = ["crates/*/*"]\n',
			"w/crates/real/a/Cargo.toml": '[package]\nname = "a"\n',
			"m/Cargo.toml": '[workspace]\nmembers = ["missing/*"]\n',
		};
		const junctions = { ...linkedBase.junctions, "w/crates/linked": "elsewhere" };
		expect(await refused({ files, junctions }, "scan-cargo")).toEqual([
			"vendor: link",
			"w/crates/linked: link",
		]);
	});

	it("refuses a linked base as a link: a junction on Windows, a folder symlink on Linux and macOS", async () => {
		for (const platform of [undefined, "linux", "win32", "darwin"] as const) {
			expect([platform, await refused(linkedBase, "scan-cargo", platform)]).toEqual([
				platform,
				["vendor: link"],
			]);
		}
	});

	it("mutation: from a copy that skips a linked base, vendor/* passes", async () => {
		const copy = await copyWith([
			{ file: "tools/verify/lib/discovery.ts", from: "run.candidates.refuse(at, kind);", to: "" },
		]);
		expect(await refused(linkedBase, "scan-cargo")).toEqual(["vendor: link"]);
		expect(await refused(linkedBase, "scan-cargo", undefined, copy)).toEqual([]);
	});

	it("refuses the manifest whose glob member can reach into the allowed root, without listing it", async () => {
		const ignored = { [`${root}c/Cargo.toml`]: "" };
		const files = {
			...held,
			"Cargo.toml": '[workspace]\nmembers = ["spikes/*"]\n',
			"w/Cargo.toml": '[workspace]\nmembers = ["../spikes/*/c"]\n',
			"y/Cargo.toml": '[workspace]\nmembers = ["../spikes/s*"]\n',
		};
		const reaching = await scanned({ files, ignored }, "scan-cargo");
		expect(reaching.refused).toEqual(["Cargo.toml: reserved", "w/Cargo.toml: reserved"]);
		expect(listedInside(reaching.readdirs)).toBe(false);
		// A base inside the root, with no walk above it before.
		const inside = { ...held, "x/Cargo.toml": `[workspace]\nmembers = ["../spikes/zz-${w}/*"]\n` };
		const based = await scanned({ files: inside, ignored }, "scan-cargo");
		expect(based.refused).toEqual(["x/Cargo.toml: reserved"]);
		expect(listedInside(based.readdirs)).toBe(false);
	});

	// A glob member whose base is a folder inside the allowed root, which a walk from there would
	// list: only the refusal before walking keeps the scan out of it.
	const belowAllowed = {
		files: { ...held, "x/Cargo.toml": `[workspace]\nmembers = ["../${root}crates/*"]\n` },
		ignored: { [`${root}crates/a/Cargo.toml`]: "" },
	};

	it("refuses the manifest whose glob member's base lies inside the allowed root before walking it, listing nothing there", async () => {
		const found = await scanned(belowAllowed, "scan-cargo");
		expect(found.refused).toEqual(["x/Cargo.toml: reserved"]);
		expect(listedInside(found.readdirs)).toBe(false);
	});

	it("mutation: from a copy that walks on after that refusal, the scan lists a folder inside the allowed root", async () => {
		const refusal = 'if (run.allowed(at)) {\n\t\t\trun.candidates.refuse(manifest, "reserved");';
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: `${refusal}\n\t\t\tcontinue;\n\t\t}`,
				to: `${refusal}\n\t\t}`,
			},
		]);
		const found = await scanned(belowAllowed, "scan-cargo", undefined, copy);
		expect(found.refused).toEqual(["x/Cargo.toml: reserved"]);
		expect(listedInside(found.readdirs)).toBe(true);
	});

	it("refuses the manifest whose glob member reaches into node_modules or .git", async () => {
		const files = {
			"Cargo.toml": '[workspace]\nmembers = ["vendor/*/*"]\n',
			"vendor/a/b/Cargo.toml": '[package]\nname = "b"\n',
			"w/Cargo.toml": '[workspace]\nmembers = ["x/.git/*"]\n',
		};
		const ignored = { "vendor/node_modules/c/Cargo.toml": "" };
		expect(await refused({ files, ignored }, "scan-cargo")).toEqual([
			"Cargo.toml: unsupported",
			"w/Cargo.toml: unsupported",
		]);
		// Windows and macOS read Node_Modules as node_modules.
		const folded = { files: { "y/Cargo.toml": '[workspace]\nmembers = ["x/Node_Modules/*"]\n' } };
		for (const platform of ["win32", "darwin"] as const) {
			expect([platform, await refused(folded, "scan-cargo", platform)]).toEqual([
				platform,
				["y/Cargo.toml: unsupported"],
			]);
		}
		// Linux reads it as another folder, which the walk enters there; a host that folds names
		// doesn't enter it, so there it is refused whatever the platform.
		expect(await refused(folded, "scan-cargo", "linux")).toEqual(
			process.platform === "linux" ? [] : ["y/Cargo.toml: unsupported"],
		);
	});

	// Classes Cargo's glob and the scan's expression would read apart, or that the expression can't
	// hold: an empty one, an unclosed one, a ] read as the class's end, ends out of order or not ASCII.
	const UNREADABLE_CLASSES = [
		"crates/[z-a]*",
		"crates/[]x]*",
		"crates/[!]x]*",
		"crates/[]*",
		"crates/[ab*",
		`crates/[a-${String.fromCharCode(0xe9)}]*`,
	];
	const classMember = (member: string): Tree => ({
		files: { "w/Cargo.toml": `[workspace]\nmembers = [${JSON.stringify(member)}]\n` },
	});

	it("refuses a glob member with a class it can't read, never throwing", async () => {
		for (const member of UNREADABLE_CLASSES) {
			expect([member, await refused(classMember(member), "scan-cargo")]).toEqual([
				member,
				["w/Cargo.toml: unsupported"],
			]);
		}
	});

	it("the class refusal is the same for the platform values linux, win32 and darwin", async () => {
		for (const platform of ["linux", "win32", "darwin"] as const) {
			for (const member of UNREADABLE_CLASSES) {
				expect([
					platform,
					member,
					await refused(classMember(member), "scan-cargo", platform),
				]).toEqual([platform, member, ["w/Cargo.toml: unsupported"]]);
			}
		}
	});

	it("matches a plain class and a negated one as Cargo's glob does", async () => {
		const files = { "Cargo.toml": '[workspace]\nmembers = ["crates/[a-m]*", "crates/[!x]*"]\n' };
		const ignored = {
			"crates/alpha/Cargo.toml": "",
			"crates/xray/Cargo.toml": "",
			"crates/zulu/Cargo.toml": "",
		};
		expect(await refused({ files, ignored }, "scan-cargo")).toEqual([
			"crates/alpha/Cargo.toml: unlisted",
			"crates/zulu/Cargo.toml: unlisted",
		]);
	});

	it("mutation: from a copy without the class check, the scan throws", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "if (!parts.every(readableClasses)) {",
				to: "if (parts.length < 0) {",
			},
		]);
		const tree = classMember("crates/[z-a]*");
		expect(await refused(tree, "scan-cargo")).toEqual(["w/Cargo.toml: unsupported"]);
		await expect(refused(tree, "scan-cargo", undefined, copy)).rejects.toThrow(SyntaxError);
	});

	it("refuses a workspace whose glob member starts from a drive's own working folder", async () => {
		const files = {
			"w/Cargo.toml": '[workspace]\nmembers = ["C:crates/*"]\n',
			"x/Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n',
		};
		expect(await refused({ files }, "scan-cargo")).toEqual(["w/Cargo.toml: outside"]);
	});

	it("refuses a workspace whose glob member leaves the checkout, and follows an absolute one below the root", async () => {
		const files = {
			"v/Cargo.toml": '[workspace]\nmembers = ["<IN>/crates/*"]\n',
			"w/Cargo.toml": '[workspace]\nmembers = ["../../outside/*"]\n',
			"x/Cargo.toml": '[workspace]\nmembers = ["<OUT>/*"]\n',
			"y/Cargo.toml": '[workspace]\nmembers = ["**/../../*"]\n',
		};
		const ignored = { "crates/a/Cargo.toml": "" };
		const outside = { "c/Cargo.toml": '[package]\nname = "c"\n' };
		expect(await refused({ files, ignored, outside }, "scan-cargo")).toEqual([
			"crates/a/Cargo.toml: unlisted",
			"w/Cargo.toml: outside",
			"x/Cargo.toml: outside",
			"y/Cargo.toml: outside",
		]);
	});

	// The root spelled in upper case is the checkout's own folder on Windows and macOS, and another
	// folder on Linux; a decomposed root spelled in NFC is its own folder on macOS only. Cargo compares
	// an exclude with a member's path as written, so an absolute exclude spelled so refuses the manifest
	// on every platform.
	it("compares an absolute glob member with the root on the platform it is asked for, and refuses an absolute exclude that spells the root otherwise", async () => {
		const ignored = { "crates/a/Cargo.toml": "", "crates/skip/Cargo.toml": "" };
		const walked = ["crates/a/Cargo.toml: unlisted", "crates/skip/Cargo.toml: unlisted"];
		const rows: readonly (readonly [string | undefined, string, NodeJS.Platform, boolean])[] = [
			[undefined, "<UP>", "win32", true],
			[undefined, "<UP>", "linux", false],
			["e\u0301x", "<NFC>", "darwin", true],
			["e\u0301x", "<NFC>", "win32", false],
		];
		for (const [name, spelling, platform, inside] of rows) {
			const at = name === undefined ? {} : { name };
			const member = {
				...at,
				ignored,
				files: { "w/Cargo.toml": `[workspace]\nmembers = ["${spelling}/crates/*"]\n` },
			};
			const exclude = {
				...at,
				ignored,
				files: {
					"Cargo.toml": `[workspace]\nmembers = ["crates/*"]\nexclude = ["${spelling}/crates/skip"]\n`,
				},
			};
			expect([
				platform,
				spelling,
				await refused(member, "scan-cargo", platform),
				await refused(exclude, "scan-cargo", platform),
			]).toEqual([
				platform,
				spelling,
				inside ? walked : ["w/Cargo.toml: outside"],
				["Cargo.toml: unsupported", ...walked],
			]);
		}
	});

	// Linux finds a name in its own case only; Windows and macOS find a file in another case too.
	const foldsCase = process.platform === "win32" || process.platform === "darwin";

	// Targets with no path: a named [lib] and [[bin]] and a [[bench]], whose legacy src/<name>.rs
	// Cargo takes; a [[bin]] with a path, which names none; and one whose name climbs out of src,
	// which refuses the manifest.
	const legacy: Tree = {
		files: {
			"c/Cargo.toml": [
				'[package]\nname = "c"',
				'[lib]\nname = "core_impl"',
				'[[bin]]\nname = "tool"',
				'[[bin]]\nname = "pathed"\npath = "src/main.rs"',
				'[[bin]]\nname = "../up"',
				'[[bench]]\nname = "speed"',
			].join("\n\n"),
			"c/src/main.rs": "",
		},
		ignored: {
			"c/src/core_impl.rs": "",
			"c/src/tool.rs": "",
			"c/src/bench.rs": "",
			"c/src/pathed.rs": "",
		},
	};

	it("refuses an ignored file at Cargo's legacy target paths, and names none for a target with a path", async () => {
		expect(await refused(legacy, "scan-cargo")).toEqual([
			"c/src/core_impl.rs: unlisted",
			"c/src/tool.rs: unlisted",
			"c/Cargo.toml: unsupported",
			"c/src/bench.rs: unlisted",
		]);
	});

	// A [lib] with no name takes the package's, with - as _, also where the table is spelled
	// [project]; a [[bin]]'s name needn't be ASCII. Each in a package of its own, the second and the
	// third one's table spelled [project].
	const cafe = `caf${String.fromCharCode(0xe9)}`;
	const unnamed: Tree = {
		files: {
			"c/Cargo.toml": '[package]\nname = "foo-bar"\n\n[lib]\ndoctest = false\n',
			"d/Cargo.toml": `[project]\nname = "d"\n\n[[bin]]\nname = "${cafe}"\n`,
			"e/Cargo.toml": '[project]\nname = "e-x"\n\n[lib]\ndoctest = false\n',
		},
		ignored: { "c/src/foo_bar.rs": "", [`d/src/${cafe}.rs`]: "", "e/src/e_x.rs": "" },
	};

	it("names the legacy path of a [lib] with no name from its package's name, and of a [[bin]] whose name isn't ASCII", async () => {
		expect(await refused(unnamed, "scan-cargo")).toEqual([
			"c/src/foo_bar.rs: unlisted",
			`d/src/${cafe}.rs: unlisted`,
			"e/src/e_x.rs: unlisted",
		]);
	});

	it("mutation: from a copy that takes an unnamed [lib]'s name from [package] only, the [project] library's file passes", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: '?? tableAt(toml, "project");\n\tconst crate',
				to: ";\n\tconst crate",
			},
		]);
		expect(await refused(unnamed, "scan-cargo", undefined, copy)).toEqual([
			"c/src/foo_bar.rs: unlisted",
			`d/src/${cafe}.rs: unlisted`,
		]);
	});

	it("mutation: from a copy that names a [lib]'s legacy path by its own name only, the unnamed library's file passes", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "...named(toml.lib, crate),",
				to: "...named(toml.lib),",
			},
		]);
		expect(await refused(unnamed, "scan-cargo", undefined, copy)).toEqual([
			`d/src/${cafe}.rs: unlisted`,
		]);
	});

	// Cargo joins a pathless target's name into src/<name>.rs: a separator or a colon there names a
	// file in another folder, or a Windows file's stream.
	const unplaced: Tree = {
		files: {
			"w/Cargo.toml": '[package]\nname = "w"\n\n[[bin]]\nname = "../up"\n',
			"x/Cargo.toml": '[package]\nname = "x"\n\n[[bin]]\nname = "a\\\\b"\n',
			"y/Cargo.toml": '[package]\nname = "y"\n\n[lib]\nname = "C:y"\n',
		},
		ignored: { "w/up.rs": "" },
	};
	const UNPLACED = [
		"w/Cargo.toml: unsupported",
		"x/Cargo.toml: unsupported",
		"y/Cargo.toml: unsupported",
	];

	it("refuses a manifest whose pathless target's name holds a separator or a colon", async () => {
		expect(await refused(unplaced, "scan-cargo")).toEqual(UNPLACED);
	});

	it("the target name refusal is the same for the platform values linux, win32 and darwin", async () => {
		for (const platform of ["linux", "win32", "darwin"] as const) {
			expect([platform, await refused(unplaced, "scan-cargo", platform)]).toEqual([
				platform,
				UNPLACED,
			]);
		}
	});

	it("mutation: from a copy without the legacy names, src/tool.rs passes", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "for (const name of legacyTargets(toml))",
				to: "for (const name of legacyTargets({}))",
			},
		]);
		expect(await refused(legacy, "scan-cargo")).toContain("c/src/tool.rs: unlisted");
		expect(await refused(legacy, "scan-cargo", undefined, copy)).toEqual([]);
	});

	it("names the legacy path as written; the host's kind check finds another case where the file system ignores it", async () => {
		const tree = {
			files: { "c/Cargo.toml": '[package]\nname = "c"\n\n[[bin]]\nname = "Tool"\n' },
			ignored: { "c/src/tool.rs": "" },
		};
		expect(await refused(tree, "scan-cargo")).toEqual(foldsCase ? ["c/src/Tool.rs: unlisted"] : []);
	});

	it("refuses an ignored Cargo.lock beside a manifest, and leaves a tracked or missing one alone", async () => {
		const files = {
			"c/Cargo.toml": '[package]\nname = "c"\n',
			"t/Cargo.toml": '[package]\nname = "t"\n',
			"t/Cargo.lock": "version = 4\n",
			"m/Cargo.toml": "[workspace]\nmembers = []\n",
		};
		const ignored = { "c/Cargo.lock": "version = 4\n" };
		expect(await refused({ files, ignored }, "scan-cargo")).toEqual(["c/Cargo.lock: unlisted"]);
	});

	const lockfile = {
		files: { "c/Cargo.toml": '[package]\nname = "c"\n' },
		ignored: { "c/Cargo.lock": "" },
	};

	it("mutation: from a copy without the lockfile name, the ignored lockfile passes", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: 'run.candidates.file(join(dir, "Cargo.lock"));',
				to: "",
			},
		]);
		expect(await refused(lockfile, "scan-cargo")).toEqual(["c/Cargo.lock: unlisted"]);
		expect(await refused(lockfile, "scan-cargo", undefined, copy)).toEqual([]);
	});

	it("takes cargo.lock for Cargo.lock where the file system ignores case", async () => {
		const tree = { ...lockfile, ignored: { "c/cargo.lock": "" } };
		expect(await refused(tree, "scan-cargo")).toEqual(foldsCase ? ["c/Cargo.lock: unlisted"] : []);
	});
});

describe("scan-tsc", () => {
	const project = (tsconfig: object, more: Readonly<Record<string, string>> = {}) => ({
		"pkgs/a/package.json": "{}",
		"pkgs/a/tsconfig.json": JSON.stringify(tsconfig),
		"pkgs/a/src/index.ts": "",
		...more,
	});

	it("refuses an ignored module below an include folder, and a junction there", async () => {
		const files = project({ include: ["**/*.ts"] }, { "elsewhere/x.ts": "" });
		const tree = {
			files,
			ignored: { "pkgs/a/src/gen.ts": "" },
			junctions: { "pkgs/a/linked": "elsewhere" },
		};
		expect(await refused(tree, "scan-tsc")).toEqual([
			"pkgs/a/linked: link",
			"pkgs/a/src/gen.ts: unlisted",
		]);
	});

	it("takes a tsconfig.json spelled in another case as a project too", async () => {
		const files = {
			"pkgs/a/package.json": "{}",
			"pkgs/a/TSConfig.json": "{}",
			"pkgs/a/src/index.ts": "",
		};
		const ignored = { "pkgs/a/src/gen.ts": "" };
		expect(await refused({ files, ignored }, "scan-tsc")).toEqual(["pkgs/a/src/gen.ts: unlisted"]);
	});

	// A base that sets include is a project tsc may build on its own, so its include is judged at
	// its own folder too.
	const shared = {
		files: {
			"pkgs/a/package.json": "{}",
			"pkgs/a/tsconfig.shared.json": JSON.stringify({ include: ["../../../outside/**/*.ts"] }),
			"pkgs/a/tsconfig.json": JSON.stringify({
				extends: "./tsconfig.shared.json",
				include: ["src"],
			}),
			"pkgs/a/src/index.ts": "",
		},
		outside: { "a.ts": "" },
	};

	it("judges a config that sets include as a project of its own, also when another extends it", async () => {
		expect(await refused(shared, "scan-tsc")).toEqual(["pkgs/a/tsconfig.shared.json: outside"]);
	});

	it("judges a config that sets include as a project of its own, once a copy takes only tsconfig.json", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/reserved-tripwire.ts",
				from: 'return json?.object.some(([key]) => key === "include" || key === "files") ?? false;',
				to: "return false;",
			},
		]);
		expect(await refused(shared, "scan-tsc")).toEqual(["pkgs/a/tsconfig.shared.json: outside"]);
		expect(await refused(shared, "scan-tsc", undefined, copy)).toEqual([]);
	});

	it("leaves out what tsc leaves out: excludes, node_modules, dot folders, other extensions and the default outDir", async () => {
		const files = project({ include: ["src"], exclude: ["src/skipped"] });
		const ignored = {
			"pkgs/a/src/skipped/x.ts": "",
			"pkgs/a/src/node_modules/x.ts": "",
			"pkgs/a/src/.hidden/x.ts": "",
			"pkgs/a/src/x.js": "",
			"pkgs/a/other/x.ts": "",
		};
		expect(await refused({ files, ignored }, "scan-tsc")).toEqual([]);
		const out = project({ compilerOptions: { outDir: "dist" } });
		expect(
			await refused(
				{ files: out, ignored: { "pkgs/a/dist/x.d.ts": "", "pkgs/a/y.ts": "" } },
				"scan-tsc",
			),
		).toEqual(["pkgs/a/y.ts: unlisted"]);
	});

	// An exclude that ends in **, which leaves out the folder it names with everything below it, and a
	// file beside that folder, which it doesn't.
	const doubleStar = {
		files: project({ include: ["**/*"], exclude: ["**/gen/**"] }),
		ignored: { "pkgs/a/gen/x.ts": "", "pkgs/a/src/gen/deep/y.ts": "", "pkgs/a/src/z.ts": "" },
	};

	it("leaves out the folder an exclude that ends in ** names, with everything below it, as tsc does", async () => {
		expect(await refused(doubleStar, "scan-tsc")).toEqual(["pkgs/a/src/z.ts: unlisted"]);
	});

	it("mutation: from a copy that matches a closing ** only as a prefix, the files the exclude leaves out are refused", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: 'result = (pattern === "**" && go(i + 1, j)) || prefix;',
				to: "result = prefix;",
			},
		]);
		expect(await refused(doubleStar, "scan-tsc", undefined, copy)).toEqual([
			"pkgs/a/gen/x.ts: unlisted",
			"pkgs/a/src/z.ts: unlisted",
			"pkgs/a/src/gen/deep/y.ts: unlisted",
		]);
	});

	it("counts .js and .mjs files with allowJs, and only top-level ones for a top-level pattern", async () => {
		const files = project({ include: ["*.mjs", "src/**/*"], compilerOptions: { allowJs: true } });
		const ignored = {
			"pkgs/a/top.mjs": "",
			"pkgs/a/deep/x.mjs": "",
			"pkgs/a/src/x.js": "",
			"pkgs/a/src/y.cjs": "",
		};
		expect(await refused({ files, ignored }, "scan-tsc")).toEqual([
			"pkgs/a/top.mjs: unlisted",
			"pkgs/a/src/x.js: unlisted",
			"pkgs/a/src/y.cjs: unlisted",
		]);
	});

	// tsc takes checkJs for allowJs where no layer sets allowJs, through extends too.
	const checkJs = (tsconfig: object, more: Readonly<Record<string, string>> = {}): Tree => ({
		files: project(tsconfig, more),
		ignored: { "pkgs/a/src/gen.js": "", "pkgs/a/src/gen.mjs": "" },
	});

	it("counts .js files with checkJs where no layer sets allowJs, and none where one sets it false", async () => {
		const alone = checkJs({ include: ["src"], compilerOptions: { checkJs: true } });
		const based = checkJs(
			{ extends: "./tsconfig.base.json", include: ["src"] },
			{ "pkgs/a/tsconfig.base.json": JSON.stringify({ compilerOptions: { checkJs: true } }) },
		);
		const off = checkJs({ include: ["src"], compilerOptions: { checkJs: true, allowJs: false } });
		const picked = ["pkgs/a/src/gen.js: unlisted", "pkgs/a/src/gen.mjs: unlisted"];
		expect(await refused(alone, "scan-tsc")).toEqual(picked);
		expect(await refused(based, "scan-tsc")).toEqual(picked);
		expect(await refused(off, "scan-tsc")).toEqual([]);
	});

	it("counts .js files where allowJs or checkJs holds a value but false, which only widens the scan", async () => {
		const picked = ["pkgs/a/src/gen.js: unlisted", "pkgs/a/src/gen.mjs: unlisted"];
		const text = checkJs({ include: ["src"], compilerOptions: { checkJs: "true" } });
		const unset = checkJs({ include: ["src"], compilerOptions: { allowJs: null, checkJs: true } });
		expect(await refused(text, "scan-tsc")).toEqual(picked);
		expect(await refused(unset, "scan-tsc")).toEqual(picked);
	});

	it("mutation: from a copy that reads allowJs alone, checkJs picks up no .js file", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: 'const js = setting("allowJs", true) ?? setting("checkJs", true);',
				to: 'const js = setting("allowJs", true);',
			},
		]);
		const tree = checkJs({ include: ["src"], compilerOptions: { checkJs: true } });
		expect(await refused(tree, "scan-tsc")).toEqual([
			"pkgs/a/src/gen.js: unlisted",
			"pkgs/a/src/gen.mjs: unlisted",
		]);
		expect(await refused(tree, "scan-tsc", undefined, copy)).toEqual([]);
	});

	it("takes include and exclude through extends, at the config that sets them", async () => {
		const files = {
			"base/tsconfig.base.json": JSON.stringify({
				include: ["../pkgs/a/src/**/*.ts"],
				exclude: ["../pkgs/a/src/out"],
			}),
			...project({ extends: "../../base/tsconfig.base.json" }),
		};
		const ignored = { "pkgs/a/src/x.ts": "", "pkgs/a/src/out/y.ts": "" };
		expect(await refused({ files, ignored }, "scan-tsc")).toEqual(["pkgs/a/src/x.ts: unlisted"]);
	});

	// A chain of `length` extended configs below pkgs/<dir>, each tsconfig.<n>.json extending the next.
	const chain = (dir: string, length: number): Record<string, string> => {
		const files: Record<string, string> = {
			[`pkgs/${dir}/tsconfig.json`]: JSON.stringify({ extends: "./tsconfig.1.json" }),
		};
		for (let at = 1; at < length; at++) {
			files[`pkgs/${dir}/tsconfig.${at}.json`] = JSON.stringify({
				extends: `./tsconfig.${at + 1}.json`,
			});
		}
		files[`pkgs/${dir}/tsconfig.${length}.json`] = "{}";
		return files;
	};

	it("refuses a project whose extends chain takes a form the scan doesn't follow, a cycle or a 17th config", async () => {
		const files = {
			// A list, and a package name.
			"pkgs/a/tsconfig.json": JSON.stringify({ extends: ["./tsconfig.base.json"] }),
			"pkgs/a/tsconfig.base.json": "{}",
			"pkgs/b/tsconfig.json": JSON.stringify({ extends: "@scope/tsconfig/tsconfig.json" }),
			// Two configs that extend each other, and a chain of 17 extended configs.
			"pkgs/c/tsconfig.json": JSON.stringify({ extends: "../d/tsconfig.json" }),
			"pkgs/d/tsconfig.json": JSON.stringify({ extends: "../c/tsconfig.json" }),
			...chain("e", 17),
			// A listed base whose name isn't a tsconfig's, one that doesn't parse, and an ignored one.
			"pkgs/f/tsconfig.json": JSON.stringify({ extends: "./base.json" }),
			"pkgs/f/base.json": "{}",
			"pkgs/g/tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json" }),
			"pkgs/g/tsconfig.base.json": "{ nope",
			"pkgs/h/tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json" }),
		};
		const ignored = {
			...Object.fromEntries([..."abcdefgh"].map((dir) => [`pkgs/${dir}/src/gen.ts`, ""])),
			"pkgs/h/tsconfig.base.json": "{}",
		};
		expect(await refused({ files, ignored }, "scan-tsc")).toEqual(
			[..."abcdefgh"].map((dir) => `pkgs/${dir}/tsconfig.json: unsupported`),
		);
		// One config fewer: the chain is read, and the project scanned.
		const sixteen = { files: chain("e", 16), ignored: { "pkgs/e/src/gen.ts": "" } };
		expect(await refused(sixteen, "scan-tsc")).toEqual(["pkgs/e/src/gen.ts: unlisted"]);
	});

	// A project whose extends names a config that isn't there: tsc reads no layer from it, so the
	// project is scanned from its own settings.
	const missingBase = {
		files: {
			"pkgs/a/tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json" }),
			"pkgs/a/src/index.ts": "",
		},
		ignored: { "pkgs/a/src/gen.ts": "" },
	};

	it("scans a project whose extends target is missing as one that reads no layer there", async () => {
		expect(await refused(missingBase, "scan-tsc")).toEqual(["pkgs/a/src/gen.ts: unlisted"]);
	});

	it("mutation: from a copy that takes a missing extends target for a chain it can't follow, the project is refused unscanned", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/references.ts",
				from: 'if (kind === "missing") return [];',
				to: 'if (kind === "missing") return "broken";',
			},
		]);
		expect(await refused(missingBase, "scan-tsc", undefined, copy)).toEqual([
			"pkgs/a/tsconfig.json: unsupported",
		]);
	});

	it("refuses a project whose base is spelled in another case than its listed file", async () => {
		const files = {
			"pkgs/a/tsconfig.json": JSON.stringify({ extends: "./TSConfig.base.json" }),
			"pkgs/a/tsconfig.base.json": "{}",
		};
		const ignored = { "pkgs/a/src/gen.ts": "" };
		for (const platform of ["win32", "linux"] as const) {
			expect([platform, await refused({ files, ignored }, "scan-tsc", platform)]).toEqual([
				platform,
				["pkgs/a/tsconfig.json: unsupported"],
			]);
		}
	});

	it("refuses a project whose include leaves the checkout, absolute or climbing, and follows an absolute one below the root", async () => {
		const files = {
			"pkgs/a/package.json": "{}",
			"pkgs/a/tsconfig.json": JSON.stringify({ include: ["src", "../../../outside/x/**/*.ts"] }),
			"pkgs/b/package.json": "{}",
			"pkgs/b/tsconfig.json": JSON.stringify({ include: ["<OUT>/x/*.ts"] }),
			"pkgs/c/package.json": "{}",
			"pkgs/c/tsconfig.json": JSON.stringify({
				include: ["<IN>/pkgs/c/src/**/*.ts"],
				exclude: ["../../../outside"],
			}),
			"pkgs/d/tsconfig.json": JSON.stringify({ include: ["../../../repo/pkgs/d/*.ts"] }),
			"pkgs/c/src/index.ts": "",
		};
		const ignored = { "pkgs/a/src/gen.ts": "", "pkgs/c/src/gen.ts": "" };
		const outside = { "x/a.ts": "" };
		expect(await refused({ files, ignored, outside }, "scan-tsc")).toEqual([
			"pkgs/a/tsconfig.json: outside",
			"pkgs/a/src/gen.ts: unlisted",
			"pkgs/b/tsconfig.json: outside",
			"pkgs/c/src/gen.ts: unlisted",
			"pkgs/d/tsconfig.json: outside",
		]);
	});

	// The root spelled in upper case is the checkout's own folder on Windows, and another folder on
	// Linux.
	it("compares an absolute include with the root on the platform it is asked for", async () => {
		const files = project({ include: ["<UP>/pkgs/a/src/**/*.ts"] });
		const ignored = { "pkgs/a/src/gen.ts": "" };
		for (const [platform, want] of [
			["win32", ["pkgs/a/src/gen.ts: unlisted"]],
			["linux", ["pkgs/a/tsconfig.json: outside"]],
		] as const) {
			expect([platform, await refused({ files, ignored }, "scan-tsc", platform)]).toEqual([
				platform,
				want,
			]);
		}
	});

	it("refuses a project whose include starts from a drive's own working folder, and drops such an exclude", async () => {
		const files = {
			"pkgs/a/package.json": "{}",
			"pkgs/a/tsconfig.json": JSON.stringify({ include: ["src", "C:x/**/*.ts"] }),
			"pkgs/a/src/index.ts": "",
			"pkgs/b/package.json": "{}",
			"pkgs/b/tsconfig.json": JSON.stringify({ include: ["src"], exclude: ["C:src"] }),
			"pkgs/b/src/index.ts": "",
		};
		const ignored = { "pkgs/b/src/gen.ts": "" };
		expect(await refused({ files, ignored }, "scan-tsc")).toEqual([
			"pkgs/a/tsconfig.json: outside",
			"pkgs/b/src/gen.ts: unlisted",
		]);
	});

	it("refuses a project whose include reaches an allowed root, and still never lists inside it", async () => {
		const files = {
			"spikes/tsconfig.json": JSON.stringify({ include: ["**/*.ts"] }),
			"spikes/s1/a.ts": "",
			...held,
		};
		const tree = { files, ignored: { [`${root}src/y.ts`]: "", "spikes/s1/b.ts": "" } };
		const { refused: found, readdirs } = await scanned(tree, "scan-tsc");
		expect(found).toEqual(["spikes/tsconfig.json: reserved", "spikes/s1/b.ts: unlisted"]);
		expect(listedInside(readdirs)).toBe(false);
	});

	const include = (...patterns: string[]): string => JSON.stringify({ include: patterns });
	// Each project whose include, or missing include, takes tsc into the allowed root, and what the
	// scan refuses for it.
	const REACHES: readonly (readonly [
		string,
		Readonly<Record<string, string>>,
		readonly string[],
	])[] = [
		[
			"its parent folder from a spike",
			{ "spikes/a/tsconfig.json": include("..") },
			["spikes/a/tsconfig.json: reserved"],
		],
		[
			"the root from a spike",
			{ "spikes/a/tsconfig.json": include("../..") },
			["spikes/a/tsconfig.json: reserved"],
		],
		[
			"its parent folder with a slash",
			{ "spikes/a/tsconfig.json": include("src", "../") },
			["spikes/a/tsconfig.json: reserved"],
		],
		[
			"a glob over its parent folder's folders",
			{ "spikes/a/tsconfig.json": include("../*/src") },
			["spikes/a/tsconfig.json: reserved"],
		],
		[
			"the allowed root's parent by name from a package",
			{ "pkgs/a/tsconfig.json": include("../../spikes") },
			["pkgs/a/tsconfig.json: reserved"],
		],
		[
			"the allowed root's parent by name from the root",
			{ "tsconfig.json": include("spikes") },
			["tsconfig.json: reserved"],
		],
		[
			"every folder from the root",
			{ "tsconfig.json": include("**/*") },
			["tsconfig.json: reserved"],
		],
		[
			"its own folder above the allowed root",
			{ "spikes/tsconfig.json": include(".") },
			["spikes/tsconfig.json: reserved"],
		],
		[
			"no include above the allowed root",
			{ "spikes/tsconfig.json": "{}" },
			["spikes/tsconfig.json: reserved"],
		],
		["no include in the root", { "tsconfig.json": "{}" }, ["tsconfig.json: reserved"]],
		[
			"the allowed root's own folder",
			{ "spikes/a/tsconfig.json": include(`../zz-${w}/src`) },
			["spikes/a/tsconfig.json: reserved"],
		],
		[
			"a base's include, at the base, which is a project too",
			{
				"spikes/a/tsconfig.json": JSON.stringify({ extends: "../b/tsconfig.base.json" }),
				"spikes/b/tsconfig.base.json": include(".."),
			},
			["spikes/a/tsconfig.json: reserved", "spikes/b/tsconfig.base.json: reserved"],
		],
		[
			"a root base's include from each project's folder",
			{
				"spikes/a/tsconfig.json": JSON.stringify({ extends: "../../tsconfig.base.json" }),
				"tsconfig.base.json": include(`${CONFIG_DIR}/..`),
			},
			["spikes/a/tsconfig.json: reserved", "tsconfig.base.json: outside"],
		],
	];

	it.each(REACHES)(
		"refuses a project whose include reaches an allowed root: %s",
		async (_label, files, want) => {
			const { refused: found, readdirs } = await scanned(
				{ files: { ...held, ...files } },
				"scan-tsc",
			);
			expect(found).toEqual(want);
			expect(listedInside(readdirs)).toBe(false);
		},
	);

	it("leaves a project alone whose include stays beside the allowed root", async () => {
		const files = {
			...held,
			"spikes/s1/tsconfig.json": "{}",
			"spikes/s1/a.ts": "",
			"spikes/a/tsconfig.json": include("../s1/**/*.ts"),
		};
		expect(await refused({ files }, "scan-tsc")).toEqual([]);
	});

	// On Linux an include that spells the allowed root's folder in another case reaches another
	// folder, for tsc as for the scan; rule 6 counts it everywhere.
	it("refuses an include naming the allowed root's folder in another case where the file system ignores case", async () => {
		const files = { ...held, "spikes/a/tsconfig.json": include(`../ZZ-${w}/src`) };
		const folds = process.platform === "win32" || process.platform === "darwin";
		expect(await refused({ files }, "scan-tsc")).toEqual(
			folds ? ["spikes/a/tsconfig.json: reserved"] : [],
		);
	});

	// Each project the scan can't read in the forms it follows, with an ignored module it would
	// otherwise refuse.
	const UNREAD: readonly (readonly [string, string, string])[] = [
		["an include with .. after **", include("src/**/../x"), "unsupported"],
		["an include that ends in **", include("src/**"), "unsupported"],
		["an include that is a string", JSON.stringify({ include: ".." }), "unsupported"],
		["an include that is null", JSON.stringify({ include: null }), "unsupported"],
		[
			"an exclude that is a string",
			JSON.stringify({ include: ["src"], exclude: "dist" }),
			"unsupported",
		],
		["a tsconfig.json that doesn't parse", "{ include: [] }", "unparsable"],
	];

	it.each(UNREAD)("refuses a project the scan can't read: %s", async (_label, config, kind) => {
		const files = { "pkgs/a/package.json": "{}", "pkgs/a/tsconfig.json": config };
		const ignored = { "pkgs/a/src/gen.ts": "", "pkgs/a/gen.ts": "" };
		expect(await refused({ files, ignored }, "scan-tsc")).toEqual([
			`pkgs/a/tsconfig.json: ${kind}`,
		]);
	});

	it(`refuses a project whose ${CONFIG_DIR} is written anywhere but at a value's start`, async () => {
		const files = {
			"pkgs/a/tsconfig.json": include(`src/${CONFIG_DIR}`),
			"pkgs/b/tsconfig.json": include(`${CONFIG_DIR.toUpperCase()}/src`),
			"pkgs/c/tsconfig.json": include(`${CONFIG_DIR}/src`),
		};
		const ignored = Object.fromEntries([..."abc"].map((dir) => [`pkgs/${dir}/src/gen.ts`, ""]));
		expect(await refused({ files, ignored }, "scan-tsc")).toEqual([
			"pkgs/a/tsconfig.json: unsupported",
			"pkgs/b/tsconfig.json: unsupported",
			"pkgs/c/src/gen.ts: unlisted",
		]);
	});

	it("refuses a project whose include or exclude holds a backslash, a .git part or a %, on every platform", async () => {
		const backslash = String.fromCharCode(92);
		const files = {
			"pkgs/a/tsconfig.json": include(`src${backslash}gen`),
			"pkgs/b/tsconfig.json": include(".git/hooks/*.ts"),
			"pkgs/c/tsconfig.json": include("src/%41"),
			"pkgs/d/tsconfig.json": JSON.stringify({ include: ["src"], exclude: [`src${backslash}gen`] }),
		};
		const ignored = Object.fromEntries([..."abcd"].map((dir) => [`pkgs/${dir}/src/gen/x.ts`, ""]));
		for (const platform of ["win32", "linux"] as const) {
			expect([platform, await refused({ files, ignored }, "scan-tsc", platform)]).toEqual([
				platform,
				[..."abcd"].map((dir) => `pkgs/${dir}/tsconfig.json: unsupported`),
			]);
		}
	});

	it("refuses a project whose include reaches an allowed root, once a copy prunes it silently again", async () => {
		const discovery = "tools/verify/lib/discovery.ts";
		const pruned = await copyWith([
			{
				file: discovery,
				from: 'if (owner !== undefined) this.candidates.refuse(owner, "reserved");',
				to: "",
			},
			{
				file: discovery,
				from: "if (allowed && owner !== undefined && picker.descend(rel)) {",
				to: "if (false) {",
			},
		]);
		for (const [label, files, want] of REACHES) {
			const tree = { files: { ...held, ...files } };
			const unreserved = want.filter((item) => !item.endsWith(": reserved"));
			expect([label, await refused(tree, "scan-tsc")]).toEqual([label, want]);
			expect([label, await refused(tree, "scan-tsc", undefined, pruned)]).toEqual([
				label,
				unreserved,
			]);
		}
		// A second copy drops an include pattern tsc rejects again.
		const dropped = await copyWith([
			{
				file: discovery,
				from: 'if (spec === null) return "unsupported";',
				to: "if (spec === null) continue;",
			},
		]);
		const files = { "pkgs/a/package.json": "{}", "pkgs/a/tsconfig.json": include("src/**/../x") };
		expect(await refused({ files }, "scan-tsc")).toEqual(["pkgs/a/tsconfig.json: unsupported"]);
		expect(await refused({ files }, "scan-tsc", undefined, dropped)).toEqual([]);
	});

	it("walks every non-dot folder below a default include, and leaves a base config without include alone", async () => {
		const files = {
			"tsconfig.base.json": "{}",
			"pkgs/b/tsconfig.json": "{}",
			"pkgs/b/package.json": "{}",
		};
		const ignored = { "pkgs/b/deep/er/x.ts": "", "elsewhere/x.ts": "" };
		expect(await refused({ files, ignored }, "scan-tsc")).toEqual([
			"pkgs/b/deep/er/x.ts: unlisted",
		]);
	});
});

describe("scan-vitest", () => {
	const pkg = {
		"pkgs/a/package.json": "{}",
		"pkgs/a/vitest.config.ts": "",
		"pkgs/a/test/ok.test.ts": "",
	};

	it("refuses an ignored test file a tier glob matches, in dot folders too, and an ignored config", async () => {
		const ignored = {
			"pkgs/a/test/x.test.ts": "",
			"pkgs/a/test/z.test.tsx": "",
			"pkgs/a/.hidden/y.heavy.test.ts": "",
			"pkgs/a/vitest.config.mts": "",
			"pkgs/a/test/helper.ts": "",
		};
		expect(await refused({ files: pkg, ignored }, "scan-vitest")).toEqual([
			"pkgs/a/vitest.config.mts: unlisted",
			"pkgs/a/.hidden/y.heavy.test.ts: unlisted",
			"pkgs/a/test/x.test.ts: unlisted",
			"pkgs/a/test/z.test.tsx: unlisted",
		]);
	});

	it("refuses an ignored config spelled in another case, which Windows and macOS load by name", async () => {
		const ignored = { "pkgs/a/Vite.Config.mts": "" };
		expect(await refused({ files: pkg, ignored }, "scan-vitest")).toEqual([
			"pkgs/a/Vite.Config.mts: unlisted",
		]);
	});

	// A runner config named in upper case: scan-vitest reads each name it tests as anyCase does, in a
	// package folder, below one and in a folder a projects glob names, and the name a file a projects
	// glob matches must have takes the i flag.
	const UPPER = {
		files: {
			...pkg,
			"pkgs/a/vitest.config.ts":
				'export default { test: { projects: ["../../e2e", "../../cfg/*.TS"] } };\n',
			"pkgs/u/package.json": "{}",
			"cfg/VITEST.CONFIG.TS": "export default {};\n",
		},
		ignored: {
			"pkgs/u/VITEST.CONFIG.TS": "",
			"pkgs/u/sub/VITEST.CONFIG.TS": "",
			"e2e/VITEST.CONFIG.TS": "",
		},
	};
	const UPPER_REFUSED = [
		"pkgs/u/VITEST.CONFIG.TS: unlisted",
		"pkgs/u/sub/VITEST.CONFIG.TS: unlisted",
		"e2e/VITEST.CONFIG.TS: unlisted",
	];
	// A listed runner config named in mixed case, whose include glob is walked as any config's.
	const MIXED = {
		files: {
			"pkgs/m/package.json": "{}",
			"pkgs/m/Vitest.Config.ts": 'export default { test: { include: ["gen/**/*.spec.ts"] } };\n',
		},
		ignored: { "pkgs/m/gen/x.spec.ts": "" },
	};

	it("refuses an ignored VITEST.CONFIG.TS in a package folder, below one and in a folder a projects glob names, and takes a listed one a projects glob matches as a runner config", async () => {
		expect(await refused(UPPER, "scan-vitest")).toEqual(UPPER_REFUSED);
	});

	it("walks the include glob of a listed runner config named in mixed case", async () => {
		expect(await refused(MIXED, "scan-vitest")).toEqual(["pkgs/m/gen/x.spec.ts: unlisted"]);
	});

	it("mutations: each runner config name test that reads a name as written in a copy lets its fixture through", async () => {
		const CASES: readonly (readonly [string, string, Tree, readonly string[]])[] = [
			[
				"if (RUNNER_CONFIG.test(anyCase(baseOf(rel)))) run.candidates.file(rel);",
				"if (RUNNER_CONFIG.test(baseOf(rel))) run.candidates.file(rel);",
				UPPER,
				["pkgs/u/sub/VITEST.CONFIG.TS: unlisted"],
			],
			[
				"(below(rel) && RUNNER_CONFIG.test(name)) ||",
				"(below(rel) && RUNNER_CONFIG.test(baseOf(rel))) ||",
				UPPER,
				["pkgs/u/VITEST.CONFIG.TS: unlisted", "e2e/VITEST.CONFIG.TS: unlisted"],
			],
			[
				"(?:[cm]?[jt]s|json)$/i;",
				"(?:[cm]?[jt]s|json)$/;",
				UPPER,
				[
					"pkgs/u/VITEST.CONFIG.TS: unlisted",
					"pkgs/u/sub/VITEST.CONFIG.TS: unlisted",
					"cfg/VITEST.CONFIG.TS: unsupported",
					"e2e/VITEST.CONFIG.TS: unlisted",
				],
			],
			[
				"if (!RUNNER_CONFIG.test(anyCase(baseOf(file))) || run.allowed(file)) continue;",
				"if (!RUNNER_CONFIG.test(baseOf(file)) || run.allowed(file)) continue;",
				MIXED,
				[],
			],
		];
		for (const [from, to, tree, found] of CASES) {
			const copy = await copyWith([{ file: "tools/verify/lib/discovery.ts", from, to }]);
			expect([from, await refused(tree, "scan-vitest", undefined, copy)]).toEqual([from, found]);
		}
	});

	it("refuses an ignored Biome config in a package folder or below it, in any case, which Biome takes from each folder it scans", async () => {
		const ignored = { "pkgs/a/biome.json": "{}", "pkgs/a/src/.Biome.JSONC": "{}" };
		expect(await refused({ files: pkg, ignored }, "scan-vitest")).toEqual([
			"pkgs/a/biome.json: unlisted",
			"pkgs/a/src/.Biome.JSONC: unlisted",
		]);
	});

	// A deep glob's package folder, a/b/c/x, with every folder above it, and one in spikes/.
	const deepPackage = {
		"pnpm-workspace.yaml": "packages:\n  - pkgs/*\n  - spikes/*\n  - a/b/c/*\n",
		"a/b/c/x/package.json": "{}",
		"spikes/s/package.json": "{}",
	};

	it("refuses an ignored runner config of any extension in a folder above a package folder", async () => {
		const ignored = {
			"spikes/vitest.config.mts": "",
			"a/b/vitest.config.ts": "",
			"a/b/c/vite.config.js.mjs": "",
		};
		expect(await refused({ files: deepPackage, ignored }, "scan-vitest")).toEqual([
			"a/b/vitest.config.ts: unlisted",
			"a/b/c/vite.config.js.mjs: unlisted",
			"spikes/vitest.config.mts: unlisted",
		]);
	});

	it("lets vite.config.js.mjs through only in a copy with the old extension list", async () => {
		const tree = { files: deepPackage, ignored: { "a/b/c/vite.config.js.mjs": "" } };
		expect(await refused(tree, "scan-vitest")).toEqual(["a/b/c/vite.config.js.mjs: unlisted"]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "RUNNER_CONFIG.test(anyCase(baseOf(rel)))",
				to: "/^(?:(?:vitest|vite)\\.config|vitest\\.workspace)\\.(?:[cm]?[jt]s|json)$/i.test(baseOf(rel))",
			},
		]);
		expect(await refused(tree, "scan-vitest", undefined, copy)).toEqual([]);
	});

	it("refuses an ignored tsconfig.json below a package folder in any case, and leaves the package folder's own to the tool-configs check", async () => {
		const ignored = {
			"pkgs/a/src/tsconfig.json": "{}",
			"pkgs/a/test/fixtures/JSConfig.json": "{}",
			"pkgs/a/tsconfig.json": "{}",
		};
		expect(await refused({ files: pkg, ignored }, "scan-vitest")).toEqual([
			"pkgs/a/src/tsconfig.json: unlisted",
			"pkgs/a/test/fixtures/JSConfig.json: unlisted",
		]);
	});

	it("lets it through in a copy whose picker leaves the tsconfig names out", async () => {
		const tree = { files: pkg, ignored: { "pkgs/a/src/tsconfig.json": "{}" } };
		expect(await refused(tree, "scan-vitest")).toEqual(["pkgs/a/src/tsconfig.json: unlisted"]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: '(below(rel) && (TSCONFIGS.has(name) || (name === "package.json" && !typed(rel))))',
				to: '(below(rel) && name === "package.json" && !typed(rel))',
			},
		]);
		expect(await refused(tree, "scan-vitest", undefined, copy)).toEqual([]);
	});

	// Windows and macOS open a.test.ts.SNAP, PACKAGE.JSON, .ENV.local and POSTCSS.CONFIG.JS when
	// Vitest and Vite ask for the lower-case names.
	const cased = {
		files: pkg,
		ignored: {
			"pkgs/a/test/__snapshots__/a.test.ts.SNAP": "exports[`a 1`] = `1`;\n",
			"pkgs/a/src/PACKAGE.JSON": '{ "postcss": { "plugins": { "./p.cjs": {} } } }\n',
			"pkgs/a/src/.ENV.local": "X=1\n",
			"pkgs/a/src/POSTCSS.CONFIG.JS": "module.exports = {};\n",
		},
	};
	const casedRefused = [
		"pkgs/a/src/.ENV.local: file",
		"pkgs/a/src/PACKAGE.JSON: unlisted",
		"pkgs/a/src/POSTCSS.CONFIG.JS: file",
		"pkgs/a/test/__snapshots__/a.test.ts.SNAP: unlisted",
	];

	it("refuses an ignored snapshot file, package.json, .env file or PostCSS config spelled in another case below a package folder, on every platform", async () => {
		expect((await refused(cased, "scan-vitest")).toSorted()).toEqual(casedRefused);
	});

	it("lets each through in a copy that reads its name as written", async () => {
		const copies: readonly (readonly [string, string, string])[] = [
			['name.endsWith(".snap") ||', 'baseOf(rel).endsWith(".snap") ||', "a.test.ts.SNAP"],
			[
				'(below(rel) && (TSCONFIGS.has(name) || (name === "package.json" && !typed(rel))))',
				'(below(rel) && (TSCONFIGS.has(name) || (baseOf(rel) === "package.json" && !typed(rel))))',
				"PACKAGE.JSON",
			],
			[
				"(POSTCSS_CONFIG(name) || ENV_FILE(name))",
				"(POSTCSS_CONFIG(name) || ENV_FILE(baseOf(rel)))",
				".ENV.local",
			],
			[
				"(POSTCSS_CONFIG(name) || ENV_FILE(name))",
				"(POSTCSS_CONFIG(baseOf(rel)) || ENV_FILE(name))",
				"POSTCSS.CONFIG.JS",
			],
		];
		for (const [from, to, name] of copies) {
			const copy = await copyWith([{ file: "tools/verify/lib/discovery.ts", from, to }]);
			expect([name, (await refused(cased, "scan-vitest", undefined, copy)).toSorted()]).toEqual([
				name,
				casedRefused.filter((item) => !item.includes(`/${name}: `)),
			]);
		}
	});

	// The install makes node_modules in the package folder alone; Node and Vite would resolve a
	// package from one below it first.
	it("refuses a node_modules entry of any kind below a package folder in any case, and leaves the package folder's own alone", async () => {
		const ignored = {
			"pkgs/a/node_modules/x/index.js": "",
			"pkgs/a/src/node_modules/x/index.js": "",
			"pkgs/a/test/NODE_MODULES/x/index.js": "",
			"pkgs/a/lib/node_modules": "",
		};
		expect(await refused({ files: pkg, ignored }, "scan-vitest")).toEqual([
			"pkgs/a/lib/node_modules: file",
			"pkgs/a/src/node_modules: dir",
			"pkgs/a/test/NODE_MODULES: dir",
		]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "return below(rel) && !built(rel);",
				to: "return false;",
			},
		]);
		expect(await refused({ files: pkg, ignored }, "scan-vitest", undefined, copy)).toEqual([]);
	});

	// Babel and browserslist read their configs from a module's folder up, so below a package folder
	// too, where a listed module may set Vite's root.
	const BABEL = [
		"babel.config.json",
		"babel.config.cjs",
		".babelrc",
		".babelrc.mjs",
		".babelignore",
		".browserslistrc",
		"browserslist",
	];
	const babel = {
		files: {
			...pkg,
			...Object.fromEntries(BABEL.map((name) => [`pkgs/a/src/${name}`, "{}\n"])),
			"pkgs/a/.babelrc": "{}\n",
		},
		ignored: { "pkgs/a/test/fixtures/.BabelRC.JSON": "{}\n", "pkgs/a/test/BrowsersList/x": "" },
	};
	const babelRefused = [
		...BABEL.map((name) => `pkgs/a/src/${name}: file`),
		"pkgs/a/test/BrowsersList: dir",
		"pkgs/a/test/fixtures/.BabelRC.JSON: file",
	].toSorted();

	it("refuses every Babel and browserslist config name below a package folder, in any case and of any kind, listed or not, and leaves the package folder's own to the tool-configs check", async () => {
		expect((await refused(babel, "scan-vitest")).toSorted()).toEqual(babelRefused);
	});

	it("lets them through in a copy whose scan-vitest refuses none below a package folder", async () => {
		const below = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "if (below(rel) && BABEL_CONFIG(name)) return true;",
				to: "",
			},
		]);
		expect(await refused(babel, "scan-vitest", undefined, below)).toEqual([]);
	});

	// Each test of a name in lib/listing.ts, and the entries that only it refuses.
	const babelNames: readonly (readonly [string, readonly string[]])[] = [
		['name.startsWith("babel.config.")', ["src/babel.config.json", "src/babel.config.cjs"]],
		[
			'name.startsWith(".babelrc")',
			["src/.babelrc", "src/.babelrc.mjs", "test/fixtures/.BabelRC.JSON"],
		],
		['name === ".babelignore"', ["src/.babelignore"]],
		['name === ".browserslistrc"', ["src/.browserslistrc"]],
		['name === "browserslist"', ["src/browserslist", "test/BrowsersList"]],
	];

	it.each(babelNames)(
		"lets through only what %s takes in a copy that drops it",
		async (from, dropped) => {
			const copy = await copyWith([{ file: "tools/verify/lib/listing.ts", from, to: "false" }]);
			const kept = babelRefused.filter(
				(item) => !dropped.some((rel) => item.startsWith(`pkgs/a/${rel}: `)),
			);
			expect((await refused(babel, "scan-vitest", undefined, copy)).toSorted()).toEqual(kept);
		},
	);

	// Vitest's mocker loads a file of a __mocks__ folder in place of the module of its name: from the
	// root for a package, beside the module for a file.
	const mocks = {
		files: { ...pkg, "pkgs/b/package.json": "{}", "pkgs/a/__mocks__/listed.js": "" },
		ignored: {
			"pkgs/a/__mocks__/zod.js": "",
			"pkgs/a/src/__mocks__/b.ts": "",
			"pkgs/a/src/deep/__mocks__/x/y.js": "",
			"pkgs/b/__MOCKS__/zod.js": "",
		},
	};
	const mocksRefused = [
		"pkgs/a/__mocks__/zod.js: unlisted",
		"pkgs/a/src/__mocks__/b.ts: unlisted",
		"pkgs/a/src/deep/__mocks__/x/y.js: unlisted",
		"pkgs/b/__MOCKS__/zod.js: unlisted",
	];

	it("refuses an unlisted file in a __mocks__ folder in or below a package folder, at any depth and in any case, and passes a listed one", async () => {
		expect((await refused(mocks, "scan-vitest")).toSorted()).toEqual(mocksRefused);
	});

	it("lets them through in a copy whose scans take no __mocks__ folder", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: '.some((part) => anyCase(part) === "__mocks__");',
				to: '.some((part) => anyCase(part) === "never");',
			},
		]);
		expect(await refused(mocks, "scan-vitest", undefined, copy)).toEqual([]);
	});

	it("refuses a junction anywhere in a package folder, and never walks the allowed root", async () => {
		const files = { ...pkg, "elsewhere/z.test.ts": "", [`${root}package.json`]: "{}" };
		const tree = {
			files,
			junctions: { "pkgs/a/test/linked": "elsewhere" },
			ignored: { [`${root}x.test.ts`]: "" },
		};
		const { refused: found, readdirs } = await scanned(tree, "scan-vitest");
		expect(found).toEqual(["pkgs/a/test/linked: link"]);
		expect(readdirs.some((rel) => rel.startsWith(scrub(root)))).toBe(false);
	});

	// A package whose config's own include takes .spec.ts files, which the tier walk doesn't.
	const spec = {
		...pkg,
		"pkgs/a/vitest.config.ts": 'export default { test: { include: ["gen/**/*.spec.ts"] } };\n',
	};

	// A package whose include globs match dot-named files and folders, which Vitest's walk takes.
	const DOTTED = {
		"pkgs/d/package.json": "{}",
		"pkgs/d/vitest.config.ts":
			'export default { test: { include: ["src/*.spec.ts", "src/*/a.spec.ts"] } };\n',
	};
	const DOTTED_IGNORED = { "pkgs/d/src/.x.spec.ts": "", "pkgs/d/src/.h/a.spec.ts": "" };

	it("walks a runner config's own include glob and refuses an ignored match", async () => {
		const files = {
			...spec,
			"pkgs/b/package.json": "{}",
			"pkgs/b/vitest.config.ts":
				'import { shared } from "./shared.ts";\nexport default { ...shared };\n',
			"pkgs/b/shared.ts":
				'export const shared = { test: { includeSource: ["src/{x,deep/y}.ts"], benchmark: { include: ["bench/*.bench.ts"] } } };\n',
			"pkgs/c/package.json": "{}",
			"pkgs/c/vitest.config.ts": 'export default { test: { include: ["out/**"] } };\n',
			...DOTTED,
		};
		const ignored = {
			"pkgs/a/gen/deep/x.spec.ts": "",
			"pkgs/a/gen/x.ts": "",
			"pkgs/b/src/x.ts": "",
			"pkgs/b/src/deep/y.ts": "",
			"pkgs/b/bench/a.bench.ts": "",
			"pkgs/c/out/a.js": "",
			"pkgs/c/out/deep/b.js": "",
			...DOTTED_IGNORED,
		};
		expect(await refused({ files, ignored }, "scan-vitest")).toEqual([
			"pkgs/a/gen/deep/x.spec.ts: unlisted",
			"pkgs/b/src/x.ts: unlisted",
			"pkgs/b/src/deep/y.ts: unlisted",
			"pkgs/b/bench/a.bench.ts: unlisted",
			"pkgs/c/out/a.js: unlisted",
			"pkgs/c/out/deep/b.js: unlisted",
			"pkgs/d/src/.x.spec.ts: unlisted",
			"pkgs/d/src/.h/a.spec.ts: unlisted",
		]);
	});

	it("refuses a listed match of a runner config's include or includeSource glob of a type no reader reads as code, which Vitest runs as a test module", async () => {
		const files = {
			...pkg,
			"pkgs/a/vitest.config.ts":
				'export default { test: { include: ["test/**/*.md"], includeSource: ["src/**/*.md"] } };\n',
			"pkgs/a/test/a.md": 'import "../gen/x.mjs";\n',
			"pkgs/a/src/b.md": 'import "../gen/x.mjs";\n',
			"pkgs/e/package.json": "{}",
			"pkgs/e/vitest.config.ts": 'export default { test: { include: ["test/**"] } };\n',
			"pkgs/e/test/a.test.ts": "export {};\n",
			"pkgs/e/test/payload": 'import "../gen/x.mjs";\n',
		};
		expect(await refused({ files }, "scan-vitest")).toEqual([
			"pkgs/a/test/a.md: unsupported",
			"pkgs/a/src/b.md: unsupported",
			"pkgs/e/test/payload: unsupported",
		]);
	});

	it("takes a projects glob's folders as config folders and refuses a matched config of another name", async () => {
		const files = {
			...pkg,
			"pkgs/a/vitest.config.ts": 'export default { test: { projects: ["proj/*", "cfg/*.ts"] } };\n',
			"pkgs/a/proj/p1/README.md": "",
			"pkgs/a/cfg/vitest.config.ts": "export default {};\n",
			"pkgs/a/cfg/other.ts": "export default {};\n",
		};
		const ignored = { "pkgs/a/proj/p1/vitest.config.ts": "" };
		expect(await refused({ files, ignored }, "scan-vitest")).toEqual([
			"pkgs/a/proj/p1/vitest.config.ts: unlisted",
			"pkgs/a/cfg/other.ts: unsupported",
		]);
	});

	// Packages whose config reads its globs from a module two imports down, as each spike's config
	// does through the spike kit and vitest.shared.ts.
	const deep = (dir: string, settings: string): Readonly<Record<string, string>> => ({
		[`${dir}/package.json`]: "{}",
		[`${dir}/vitest.config.ts`]:
			'import { shared } from "./vitest.shared.ts";\nexport default shared;\n',
		[`${dir}/vitest.shared.ts`]:
			'import { base } from "./vitest.base.ts";\nexport const shared = { ...base };\n',
		[`${dir}/vitest.base.ts`]: `export const base = { test: ${settings} };\n`,
	});
	const DEEP = {
		...pkg,
		...deep("pkgs/e", '{ include: ["gen/**/*.spec.ts", "test/**/*.test.ts"] }'),
		...deep("pkgs/f", '{ include: ["test/**/*.test.ts"], includeSource: ["gen/**/*.ts"] }'),
		...deep("pkgs/g", '{ projects: ["gen"] }'),
		...deep("pkgs/h", '{ projects: ["gen/*"] }'),
		...deep("pkgs/i", '{ projects: ["../../e2e"] }'),
	};
	const DEEP_IGNORED = {
		"pkgs/e/gen/b.spec.ts": "",
		"pkgs/f/gen/x.ts": "if (import.meta.vitest) {}\nexport {};\n",
		"pkgs/g/gen/vitest.config.ts": "",
		"pkgs/h/gen/p/vitest.config.ts": "",
		// Outside every package folder, so no package folder's picks reach it.
		"e2e/vitest.config.ts": "",
	};

	it("walks the include, includeSource and projects globs a module two imports down sets", async () => {
		expect(await refused({ files: DEEP, ignored: DEEP_IGNORED }, "scan-vitest")).toEqual([
			"pkgs/g/gen/vitest.config.ts: unlisted",
			"pkgs/h/gen/p/vitest.config.ts: unlisted",
			"pkgs/e/gen/b.spec.ts: unlisted",
			"pkgs/f/gen/x.ts: unlisted",
			"e2e/vitest.config.ts: unlisted",
		]);
	});

	it("mutations: a module two imports down left unread in a copy lets its globs' matches through", async () => {
		const tree = { files: DEEP, ignored: DEEP_IGNORED };
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "const helpers = configClosure(config, file, scanModule(text).literals).slice(1);",
				to: "const helpers = configClosure(config, file, scanModule(text).literals).slice(1, 2);",
			},
		]);
		// The runner configs below a package folder stay refused by the package folders' own picks; the
		// one outside them, which only the projects glob two imports down names, goes through.
		expect(await refused(tree, "scan-vitest", undefined, copy)).toEqual([
			"pkgs/g/gen/vitest.config.ts: unlisted",
			"pkgs/h/gen/p/vitest.config.ts: unlisted",
		]);
	});

	it("leaves exclude globs and negated include globs unwalked", async () => {
		const files = {
			...pkg,
			"pkgs/a/vitest.config.ts":
				'export default { test: { include: ["test/**/*.test.ts", "!out/**"], exclude: ["out/**"], coverage: { exclude: ["dist/**"] } } };\n',
		};
		const ignored = { "pkgs/a/out/a.js": "", "pkgs/a/dist/b.js": "" };
		expect(await refused({ files, ignored }, "scan-vitest")).toEqual([]);
	});

	it("matches an include glob without case on every platform", async () => {
		const files = {
			...pkg,
			"pkgs/a/vitest.config.ts": 'export default { test: { include: ["**/*.Spec.ts"] } };\n',
		};
		const ignored = { "pkgs/a/a.spec.ts": "" };
		for (const platform of ["win32", "linux"] as const) {
			expect([platform, await refused({ files, ignored }, "scan-vitest", platform)]).toEqual([
				platform,
				["pkgs/a/a.spec.ts: unlisted"],
			]);
		}
	});

	it("mutations: the include walk removed from a copy lets its fixture through", async () => {
		const tree = { files: spec, ignored: { "pkgs/a/gen/x.spec.ts": "" } };
		expect(await refused(tree, "scan-vitest")).toEqual(["pkgs/a/gen/x.spec.ts: unlisted"]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "vitestGlob(input, run, dirOf(file), value, project, projects);",
				to: "void project;",
			},
		]);
		expect(await refused(tree, "scan-vitest", undefined, copy)).toEqual([]);
	});

	it("mutations: an include match of any type taken in a copy lets its fixture through", async () => {
		const tree = {
			files: {
				...pkg,
				"pkgs/a/vitest.config.ts": 'export default { test: { include: ["test/**/*.md"] } };\n',
				"pkgs/a/test/a.md": 'import "../gen/x.mjs";\n',
			},
		};
		expect(await refused(tree, "scan-vitest")).toEqual(["pkgs/a/test/a.md: unsupported"]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "if (project ? PROJECT_CONFIG.test(baseOf(rel)) : SCANNED_MODULE.test(baseOf(rel)))",
				to: "if (project ? PROJECT_CONFIG.test(baseOf(rel)) : true)",
			},
		]);
		expect(await refused(tree, "scan-vitest", undefined, copy)).toEqual([]);
	});

	it("refuses an include match the module reader doesn't read as a module, JSON and CSS among them, in any case", async () => {
		// The docblock word that names a test environment, built so this file names none.
		const environment = ["@vitest", "environment gen"].join("-");
		const tree = {
			files: {
				...pkg,
				"pkgs/a/vitest.config.ts":
					'export default { test: { include: ["test/**/*.json", "test/**/*.css", "test/**/*.TS"] } };\n',
				"pkgs/a/test/a.json": `{ "note": "${environment}" }\n`,
				"pkgs/a/test/b.css": `/* ${environment} */\n`,
				"pkgs/a/test/c.TS": 'import "../gen/x.mjs";\n',
			},
		};
		expect(await refused(tree, "scan-vitest")).toEqual([
			"pkgs/a/test/a.json: unsupported",
			"pkgs/a/test/b.css: unsupported",
			"pkgs/a/test/c.TS: unsupported",
		]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "const SCANNED_MODULE = /\\.[cm]?[jt]sx?$/;",
				to: "const SCANNED_MODULE = /\\.(?:[cm]?[jt]sx?|json|css)$/i;",
			},
		]);
		expect(await refused(tree, "scan-vitest", undefined, copy)).toEqual([]);
	});

	it("mutations: dot names left out of the include walk in a copy let their fixture through", async () => {
		const tree = { files: { ...pkg, ...DOTTED }, ignored: DOTTED_IGNORED };
		expect(await refused(tree, "scan-vitest")).toEqual([
			"pkgs/d/src/.x.spec.ts: unlisted",
			"pkgs/d/src/.h/a.spec.ts: unlisted",
		]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: ': new RegExp(namePattern(part, true).source, "is"),',
				to: ': new RegExp(namePattern(part, false).source, "is"),',
			},
		]);
		expect(await refused(tree, "scan-vitest", undefined, copy)).toEqual([]);
	});
});

describe("scan-pnpm", () => {
	it("refuses an ignored package folder below a workspace glob, and a junction package folder", async () => {
		const files = { "pkgs/a/package.json": "{}", "elsewhere/package.json": "{}" };
		const tree = {
			files,
			ignored: { "spikes/s9/package.json": "{}" },
			junctions: { "pkgs/j": "elsewhere" },
		};
		expect(await refused(tree, "scan-pnpm")).toEqual([
			"pkgs/j: link",
			"spikes/s9/package.json: unlisted",
		]);
	});
});

describe("scan-verify", () => {
	it("refuses an ignored step or profile, and leaves its tests and declarations alone", async () => {
		const files = { "tools/verify/steps/ok.ts": "", "tools/verify/profiles/ok.ts": "" };
		const ignored = {
			"tools/verify/steps/x.ts": "",
			"tools/verify/profiles/x.ts": "",
			"tools/verify/steps/x.test.ts": "",
			"tools/verify/steps/x.d.ts": "",
		};
		expect(await refused({ files, ignored }, "scan-verify")).toEqual([
			"tools/verify/steps/x.ts: unlisted",
			"tools/verify/profiles/x.ts: unlisted",
		]);
	});
});

describe("scan-prefetch", () => {
	it("refuses an ignored prefetch.ts and a junction spike folder, and leaves the allowed root alone", async () => {
		const files = {
			"spikes/s1/prefetch.ts": "",
			"spikes/s2/README.md": "",
			"elsewhere/prefetch.ts": "",
		};
		const tree = {
			files: { ...files, [`${root}package.json`]: "{}" },
			ignored: { "spikes/s2/prefetch.ts": "", [`${root}prefetch.ts`]: "" },
			junctions: { "spikes/j": "elsewhere" },
		};
		expect(await refused(tree, "scan-prefetch")).toEqual([
			"spikes/j: link",
			"spikes/s2/prefetch.ts: unlisted",
		]);
	});
});

describe("scan-biome", () => {
	const files = {
		"pkgs/a/package.json": "{}",
		"elsewhere/x.md": "",
		[`${root}package.json`]: "{}",
	};

	it("refuses an ignored nested Biome config in any folder and in any case, and a junction outside the package folders, never walking the allowed root", async () => {
		const tree = {
			files,
			ignored: {
				"docs/biome.json": "{}",
				".github/x/Biome.JSONC": "{}",
				[`${root}biome.json`]: "{}",
			},
			junctions: { "docs/linked": "elsewhere" },
		};
		const { refused: found, readdirs } = await scanned(tree, "scan-biome");
		expect(found).toEqual([
			".github/x/Biome.JSONC: unlisted",
			"docs/biome.json: unlisted",
			"docs/linked: link",
		]);
		expect(readdirs.some((rel) => rel.startsWith(scrub(root)))).toBe(false);
	});

	// biome-root holds the root's Biome configs, a link among them.
	it("leaves a root entry of a Biome config's name to biome-root, and refuses one elsewhere", async () => {
		const tree = {
			files,
			junctions: { "biome.json": "elsewhere", "docs/biome.json": "elsewhere" },
		};
		expect(await refused(tree, "scan-biome")).toEqual(["docs/biome.json: link"]);
	});

	// The configs in a package folder are scan-vitest's, those in the folders between are tool-configs',
	// the root's are biome-root's, and Biome never scans node_modules.
	it("passes a listed nested Biome config", async () => {
		const tree = {
			files: {
				...files,
				"docs/x/biome.json": "{}",
				"spikes/sched-clock/package.json": "{}",
				"spikes/sched-clock/grit-check/biome.json": "{}",
			},
			ignored: { "pkgs/a/src/biome.json": "{}", "spikes/biome.json": "{}", "biome.jsonc": "{}" },
			junctions: { node_modules: "elsewhere" },
		};
		expect(await refused(tree, "scan-biome")).toEqual([]);
	});

	it("refuses an ignored Biome.JSON on every platform", async () => {
		for (const platform of ["linux", "win32", "darwin"] as const) {
			const tree = { files, ignored: { "docs/Biome.JSON": "{}" } };
			expect([platform, await refused(tree, "scan-biome", platform)]).toEqual([
				platform,
				["docs/Biome.JSON: unlisted"],
			]);
		}
	});

	// Biome leaves out only the folders named exactly node_modules and .git. A node_modules folder
	// outside the package folders is refused itself, in any spelling, whatever it holds.
	it("refuses an ignored Biome config in a folder named .git in another case, and a folder named node_modules in any case, on every platform", async () => {
		for (const platform of ["linux", "win32", "darwin"] as const) {
			const other = {
				files,
				ignored: { "docs/Node_Modules/biome.json": "{}", "docs/.GIT/biome.json": "{}" },
			};
			expect([platform, await refused(other, "scan-biome", platform)]).toEqual([
				platform,
				["docs/Node_Modules: dir", "docs/.GIT/biome.json: unlisted"],
			]);
			const exact = { files, ignored: { "docs/node_modules/biome.json": "{}" } };
			expect([platform, await refused(exact, "scan-biome", platform)]).toEqual([
				platform,
				["docs/node_modules: dir"],
			]);
		}
	});

	// The install makes node_modules in the root and each package folder alone; Node and Vite would
	// resolve a package from one anywhere else first. tool-configs holds those in the folders between
	// and in and above a runner config's folder.
	const modulesTree = {
		files: { ...files, "tools/x/vite.config.ts": "", "elsewhere/y/x.md": "" },
		ignored: {
			"node_modules/x/index.js": "",
			"pkgs/a/node_modules/x/index.js": "",
			"pkgs/node_modules/x/index.js": "",
			"tools/node_modules/x/index.js": "",
			"tools/x/node_modules/x/index.js": "",
			"docs/node_modules/x/index.js": "",
			".github/NODE_MODULES": "",
		},
		junctions: { "elsewhere/node_modules": "elsewhere/y" },
	};

	// Vite's transform takes compiler options from the tsconfig.json nearest a module, and Vite and
	// Node resolve a module's own package name through the exports of the nearest package.json,
	// wherever the module lies. tool-configs holds those of the root and the folders between, and the
	// package.json of a runner config's folder and the folders above it.
	const nearestTree = {
		files: {
			...files,
			"docs/helper/view.tsx": "",
			"tools/x/vite.config.ts": "",
			".github/pnpm-js/package.json": "{}",
		},
		ignored: {
			"docs/helper/tsconfig.json": "{}",
			"docs/tsconfig.json": "{}",
			"docs/helper2/package.json": "{}",
			"docs/JSConfig.json": "{}",
			".github/x/PACKAGE.JSON": "{}",
			"tools/x/tsconfig.json": "{}",
			"tools/x/package.json": "{}",
			"tools/package.json": "{}",
			"tsconfig.json": "{}",
			"pkgs/tsconfig.json": "{}",
			"pkgs/package.json": "{}",
		},
	};
	const nearestRefused = [
		".github/x/PACKAGE.JSON: unlisted",
		"docs/JSConfig.json: unlisted",
		"docs/helper/tsconfig.json: unlisted",
		"docs/helper2/package.json: unlisted",
		"docs/tsconfig.json: unlisted",
		"tools/x/tsconfig.json: unlisted",
	];
	const sorted = async (...args: Parameters<typeof refused>): Promise<string[]> =>
		(await refused(...args)).toSorted();

	it("refuses an unlisted tsconfig.json, jsconfig.json or package.json in any case outside the root, the package folders and the folders between, a runner config's folder for a tsconfig among them, and passes a listed one, on every platform", async () => {
		for (const platform of ["linux", "win32", "darwin"] as const) {
			expect([platform, await sorted(nearestTree, "scan-biome", platform)]).toEqual([
				platform,
				nearestRefused,
			]);
		}
	});

	it("lets them through in a copy whose scan-biome picks no tsconfig name, and in one that picks no package.json", async () => {
		const file = "tools/verify/lib/discovery.ts";
		const tsconfigs = await copyWith([
			{
				file,
				from: "if (TSCONFIGS.has(name)) return !own.has(fold(dirOf(rel)));",
				to: "if (TSCONFIGS.has(name)) return false;",
			},
		]);
		expect(await sorted(nearestTree, "scan-biome", undefined, tsconfigs)).toEqual(
			nearestRefused.filter((item) => !/(?:ts|js)config\.json:/i.test(item)),
		);
		const manifests = await copyWith([
			{
				file,
				from: 'return name === "package.json" && !held.has(fold(dirOf(rel)));',
				to: "return false;",
			},
		]);
		expect(await sorted(nearestTree, "scan-biome", undefined, manifests)).toEqual(
			nearestRefused.filter((item) => !/package\.json:/i.test(item)),
		);
	});

	// The root's __mocks__ folder serves a run started there, and one beside a module serves that
	// module, wherever it lies; no other check holds them.
	const mocksOutside = {
		files: { ...files, "docs/__mocks__/listed.js": "" },
		ignored: {
			"__mocks__/zod.js": "",
			"pkgs/__mocks__/zod.js": "",
			"docs/helper/__Mocks__/view.js": "",
			"node_modules/x/__mocks__/y.js": "",
		},
	};

	it("refuses an unlisted file in a __mocks__ folder in any case outside the package folders, the root and the folders between among them, and passes a listed one", async () => {
		expect((await refused(mocksOutside, "scan-biome")).toSorted()).toEqual([
			"__mocks__/zod.js: unlisted",
			"docs/helper/__Mocks__/view.js: unlisted",
			"pkgs/__mocks__/zod.js: unlisted",
		]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "\t\t\tif (mocked(rel)) return true;\n",
				to: "",
			},
		]);
		expect(await refused(mocksOutside, "scan-biome", undefined, copy)).toEqual([]);
	});

	it("refuses a node_modules entry of any kind and in any case outside the root, the package folders, the folders between and the runner configs' folders and those above them", async () => {
		expect(await refused(modulesTree, "scan-biome")).toEqual([
			".github/NODE_MODULES: file",
			"docs/node_modules: dir",
			"elsewhere/node_modules: link",
		]);
	});

	it("lets them through in a copy whose scan-biome refuses no node_modules entry, and refuses those beside and above a runner config too in one that leaves those folders out", async () => {
		const none = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: '(name === "node_modules" || BABEL_CONFIG(name)) && !held',
				to: '(name === "never" || BABEL_CONFIG(name)) && !held',
			},
		]);
		expect(await refused(modulesTree, "scan-biome", undefined, none)).toEqual([]);
		const runners = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "pnpmFolders([...input.packages.dirs, ...runners])",
				to: "pnpmFolders(input.packages.dirs)",
			},
		]);
		expect(await refused(modulesTree, "scan-biome", undefined, runners)).toEqual([
			".github/NODE_MODULES: file",
			"docs/node_modules: dir",
			"elsewhere/node_modules: link",
			"tools/node_modules: dir",
			"tools/x/node_modules: dir",
		]);
	});

	// Babel and browserslist read their configs from a module's folder up, wherever it lies.
	// tool-configs holds those of the root, the package folders, the folders between and the runner
	// configs' folders and those above them, and scan-vitest those below a package folder.
	const babelTree = {
		files: {
			...files,
			"tools/x/vite.config.ts": "",
			"tools/x/.babelrc": "{}",
			"docs/x/.browserslistrc": "defaults",
		},
		ignored: {
			".babelrc": "{}",
			"pkgs/.babelrc": "{}",
			"pkgs/a/.babelrc": "{}",
			"pkgs/a/src/.babelrc": "{}",
			"tools/babel.config.json": "{}",
			"tools/x/browserslist": "defaults",
			"docs/.babelrc.json": "{}",
			"docs/x/Babel.Config.MJS": "",
			".github/x/.BabelIgnore/y": "",
			"elsewhere/BROWSERSLIST": "defaults",
		},
	};
	const babelRefused = [
		".github/x/.BabelIgnore: dir",
		"docs/.babelrc.json: file",
		"docs/x/.browserslistrc: file",
		"docs/x/Babel.Config.MJS: file",
		"elsewhere/BROWSERSLIST: file",
	];

	it("refuses every Babel and browserslist config name, of any kind and in any case, listed or not, outside the root, the package folders, the folders between and the runner configs' folders and those above them, on every platform", async () => {
		for (const platform of ["linux", "win32", "darwin"] as const) {
			expect([platform, await sorted(babelTree, "scan-biome", platform)]).toEqual([
				platform,
				babelRefused,
			]);
		}
	});

	it("lets them through in a copy whose scan-biome refuses no Babel or browserslist name, and refuses those beside and above a runner config too in one that leaves those folders out", async () => {
		const none = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: '(name === "node_modules" || BABEL_CONFIG(name)) && !held',
				to: 'name === "node_modules" && !held',
			},
		]);
		expect(await refused(babelTree, "scan-biome", undefined, none)).toEqual([]);
		const runners = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "pnpmFolders([...input.packages.dirs, ...runners])",
				to: "pnpmFolders(input.packages.dirs)",
			},
		]);
		expect(await sorted(babelTree, "scan-biome", undefined, runners)).toEqual(
			[
				...babelRefused,
				"tools/babel.config.json: file",
				"tools/x/.babelrc: file",
				"tools/x/browserslist: file",
			].toSorted(),
		);
	});
});
