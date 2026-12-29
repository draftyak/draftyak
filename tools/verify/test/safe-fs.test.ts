import {
	chmodSync,
	constants,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runtimeSpecifiers } from "../lib/imports.ts";
import {
	anyCase,
	Checkout,
	type FsOps,
	fold,
	type Kind,
	nodeFs,
	type Stat,
	TEXT_LIMIT,
} from "../lib/safe-fs.ts";
import {
	canLink,
	mutatedLibrary,
	ownRepo,
	readerSpy,
	scrub,
	shortAlias,
	type TempRepo,
	type TempRepoOptions,
	tempRepo,
	word,
} from "./temp-repo.ts";

// The checked filesystem layer on fixture repositories. Reserved words are built at run time, and
// every compared path is scrubbed of them, so a failure prints neither a word nor a fixture path.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

// safe-fs.ts's Checkout from a copy of the library with one text replaced.
async function checkoutWith(from: string, to: string): Promise<typeof Checkout> {
	const copied = mutatedLibrary(copies, [{ file: "tools/verify/lib/safe-fs.ts", from, to }]);
	const copy = (await import(
		copied("tools/verify/lib/safe-fs.ts")
	)) as typeof import("../lib/safe-fs.ts");
	return copy.Checkout;
}

// The folder that holds this file's mutated copies of the gate's library.
let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

function fixture(
	files: Readonly<Record<string, string>> = {},
	options?: TempRepoOptions,
): TempRepo {
	const repo = tempRepo(options);
	repos.push(repo);
	for (const [file, content] of Object.entries(files)) repo.write(file, content);
	return repo;
}

const w = word();
const windows = process.platform === "win32";
const foldsCase = windows || process.platform === "darwin";
const symlinks = canLink("file") && canLink("dir");
const NO_SYMLINKS =
	"file and folder symlinks need Developer Mode or elevation on this Windows host";

const kinds = (checkout: Checkout, rels: readonly string[]): string[] =>
	rels.map((rel) => scrub(`${rel}: ${checkout.kindOf(rel)}`));
const record =
	(visits: string[]) =>
	(rel: string, kind: Kind): void => {
		visits.push(scrub(`${rel}: ${kind}`));
	};
const unreadable = (rels: readonly string[]): string[] => rels.map(() => "unreadable");

const withFs = (overrides: Partial<FsOps>, inner: FsOps = nodeFs): FsOps => ({
	...inner,
	...overrides,
});
const fail = (code: string, message = "injected failure"): never => {
	throw Object.assign(new Error(message), { code });
};
const samePath = (a: string, b: string): boolean => fold(a) === fold(b);
// `stat` with some fields or answers changed.
const changed = (stat: Stat, change: Partial<Stat>): Stat => ({
	dev: stat.dev,
	ino: stat.ino,
	nlink: stat.nlink,
	size: stat.size,
	isFile: () => stat.isFile(),
	isDirectory: () => stat.isDirectory(),
	isSymbolicLink: () => stat.isSymbolicLink(),
	...change,
});
// Listings without link flags, so only lstat can tell a link.
const unflagged = withFs({
	readdir: (dir) =>
		nodeFs.readdir(dir).map((entry) => ({ name: entry.name, isSymbolicLink: () => false })),
});
const flagging = (...names: string[]): FsOps =>
	withFs({
		readdir: (dir) =>
			nodeFs
				.readdir(dir)
				.map((entry) =>
					names.includes(entry.name) ? { name: entry.name, isSymbolicLink: () => true } : entry,
				),
	});

describe("kinds", () => {
	it("names a file, a folder, the root, and paths that are missing or below a file", () => {
		const repo = fixture({ "pkgs/a/x.ts": "export {};\n" });
		const checkout = new Checkout(repo.dir);
		const rels = [
			"",
			"pkgs",
			"pkgs/a",
			"pkgs/a/x.ts",
			"pkgs/a/y.ts",
			"pkgs/b/y.ts",
			"pkgs/a/x.ts/y",
		];
		expect(kinds(checkout, rels)).toEqual([
			": dir",
			"pkgs: dir",
			"pkgs/a: dir",
			"pkgs/a/x.ts: file",
			"pkgs/a/y.ts: missing",
			"pkgs/b/y.ts: missing",
			"pkgs/a/x.ts/y: missing",
		]);
	});

	it("reads a junction on the way, and every path below it, as a link and never lists it", () => {
		const repo = fixture({ "pkgs/a/real/x.ts": "", "pkgs/b/src/x.ts": "" });
		repo.link("pkgs/a/src", "pkgs/a/real", "junction");
		const spy = readerSpy(repo.dir);
		const checkout = new Checkout(repo.dir, spy.fs);
		expect(kinds(checkout, ["pkgs/a/src/x.ts", "pkgs/a/src", "pkgs/b/src/x.ts"])).toEqual([
			"pkgs/a/src/x.ts: link",
			"pkgs/a/src: link",
			"pkgs/b/src/x.ts: file",
		]);
		expect(spy.readdirs).toEqual(["", "pkgs", "pkgs/a", "pkgs/b", "pkgs/b/src"]);
		expect(spy.opens).toEqual([]);
	});

	it("stops at a junction at the top of a path, listing nothing below the root", () => {
		const repo = fixture({ "elsewhere/a/src/x.ts": "" });
		repo.link("pkgs", "elsewhere", "junction");
		const spy = readerSpy(repo.dir);
		const checkout = new Checkout(repo.dir, spy.fs);
		expect(kinds(checkout, ["pkgs/a/src/x.ts"])).toEqual(["pkgs/a/src/x.ts: link"]);
		expect(spy.readdirs).toEqual([""]);
		expect(kinds(checkout, ["elsewhere/a/src/x.ts"])).toEqual(["elsewhere/a/src/x.ts: file"]);
	});

	it("reads both names of a hard-linked file as hard links, and a junction named like a file as a link", () => {
		const root = `pkgs/zz-${w}/`;
		const repo = fixture({ "pkgs/a/x.ts": "x", [`${root}held.ts`]: "held", "pkgs/b/y.ts": "y" });
		repo.hardlink("pkgs/a/copy.ts", `${root}held.ts`);
		repo.link("pkgs/a/j.ts", "pkgs/b", "junction");
		const rels = [
			"pkgs/a/x.ts",
			"pkgs/a/copy.ts",
			`${root}held.ts`,
			"pkgs/a/j.ts",
			"pkgs/a/j.ts/y.ts",
		];
		expect(kinds(new Checkout(repo.dir), rels)).toEqual([
			"pkgs/a/x.ts: file",
			"pkgs/a/copy.ts: hardlink",
			"pkgs/zz-<reserved>/held.ts: hardlink",
			"pkgs/a/j.ts: link",
			"pkgs/a/j.ts/y.ts: link",
		]);
	});

	it("reads file and folder symlinks as links, a dangling one too", (ctx) => {
		ctx.skip(!symlinks, NO_SYMLINKS);
		const repo = fixture({ "pkgs/a/x.ts": "x", "pkgs/b/y.ts": "y" });
		repo.link("pkgs/a/l.ts", "pkgs/a/x.ts", "file");
		repo.link("pkgs/a/d", "pkgs/b", "dir");
		repo.link("pkgs/a/gone.ts", path.join(repo.outside, "none.ts"), "file");
		const rels = ["pkgs/a/l.ts", "pkgs/a/d", "pkgs/a/d/y.ts", "pkgs/a/gone.ts", "pkgs/a/x.ts"];
		expect(kinds(new Checkout(repo.dir), rels)).toEqual([
			"pkgs/a/l.ts: link",
			"pkgs/a/d: link",
			"pkgs/a/d/y.ts: link",
			"pkgs/a/gone.ts: link",
			"pkgs/a/x.ts: file",
		]);
	});

	it("takes a listing's reparse flag over lstat, as Windows flags reparse points lstat calls files", () => {
		const repo = fixture({ "pkgs/a/x.ts": "x", "pkgs/a/sub/y.ts": "y" });
		const spy = readerSpy(repo.dir, undefined, flagging("x.ts", "sub"));
		const checkout = new Checkout(repo.dir, spy.fs);
		expect(kinds(checkout, ["pkgs/a/x.ts", "pkgs/a/sub", "pkgs/a/sub/y.ts"])).toEqual([
			"pkgs/a/x.ts: link",
			"pkgs/a/sub: link",
			"pkgs/a/sub/y.ts: link",
		]);
		expect(checkout.readText("pkgs/a/x.ts")).toBe("unreadable");
		expect(spy.opens).toEqual([]);
		expect(spy.readdirs).toEqual(["", "pkgs", "pkgs/a"]);
		expect(kinds(new Checkout(repo.dir), ["pkgs/a/x.ts", "pkgs/a/sub/y.ts"])).toEqual([
			"pkgs/a/x.ts: file",
			"pkgs/a/sub/y.ts: file",
		]);
	});

	it("tells a junction from lstat when the listing carries no flag", () => {
		const repo = fixture({ "pkgs/a/real/x.ts": "x", "pkgs/a/x.ts": "x" });
		repo.link("pkgs/a/j", "pkgs/a/real", "junction");
		const spy = readerSpy(repo.dir, undefined, unflagged);
		expect(
			kinds(new Checkout(repo.dir, spy.fs), ["pkgs/a/j", "pkgs/a/j/x.ts", "pkgs/a/x.ts"]),
		).toEqual(["pkgs/a/j: link", "pkgs/a/j/x.ts: link", "pkgs/a/x.ts: file"]);
		expect(spy.readdirs).toEqual(["", "pkgs", "pkgs/a"]);
	});

	it("tells a file symlink from lstat when the listing carries no flag", (ctx) => {
		ctx.skip(!symlinks, NO_SYMLINKS);
		const repo = fixture({ "pkgs/a/x.ts": "x" });
		repo.link("pkgs/a/l.ts", "pkgs/a/x.ts", "file");
		expect(kinds(new Checkout(repo.dir, unflagged), ["pkgs/a/l.ts", "pkgs/a/x.ts"])).toEqual([
			"pkgs/a/l.ts: link",
			"pkgs/a/x.ts: file",
		]);
	});

	it("reads a folder whose real path isn't its path as a redirect, and everything below it", () => {
		const repo = fixture({ "pkgs/a/x.ts": "x", "pkgs/b/x.ts": "x" });
		const folder = path.join(repo.dir, "pkgs", "a");
		const redirected = withFs({
			realpath: (file) =>
				samePath(file, folder) ? path.join(repo.dir, "pkgs", "elsewhere") : nodeFs.realpath(file),
		});
		const checkout = new Checkout(repo.dir, redirected);
		expect(kinds(checkout, ["pkgs/a/x.ts", "pkgs/a", "pkgs/b/x.ts"])).toEqual([
			"pkgs/a/x.ts: redirect",
			"pkgs/a: redirect",
			"pkgs/b/x.ts: file",
		]);
		expect(checkout.readText("pkgs/a/x.ts")).toBe("unreadable");
	});

	it("reads a file whose real path isn't its path as a redirect", () => {
		const repo = fixture({ "pkgs/a/x.ts": "x", "pkgs/a/y.ts": "y" });
		const file = path.join(repo.dir, "pkgs", "a", "x.ts");
		const redirected = withFs({
			realpath: (p) =>
				samePath(p, file) ? path.join(repo.dir, "pkgs", "a", "y.ts") : nodeFs.realpath(p),
		});
		expect(kinds(new Checkout(repo.dir, redirected), ["pkgs/a/x.ts", "pkgs/a/y.ts"])).toEqual([
			"pkgs/a/x.ts: redirect",
			"pkgs/a/y.ts: file",
		]);
	});

	it("reads a short (8.3) name, which no listing holds, as a redirect", () => {
		const repo = fixture({ "pkgs/longfoldername/x.ts": "x" });
		const alias = path.join(repo.dir, "pkgs", "LONGFO~1");
		const long = path.join(repo.dir, "pkgs", "longfoldername");
		const resolve = (file: string): string =>
			fold(file).startsWith(fold(alias)) ? `${long}${file.slice(alias.length)}` : file;
		const shortNames = withFs({
			lstat: (file) => nodeFs.lstat(resolve(file)),
			realpath: (file) => nodeFs.realpath(resolve(file)),
		});
		const rels = ["pkgs/LONGFO~1/x.ts", "pkgs/LONGFO~1", "pkgs/longfoldername/x.ts"];
		expect(kinds(new Checkout(repo.dir, shortNames), rels)).toEqual([
			"pkgs/LONGFO~1/x.ts: redirect",
			"pkgs/LONGFO~1: redirect",
			"pkgs/longfoldername/x.ts: file",
		]);
	});

	it("reads a real 8.3 alias of a folder in the checkout as a redirect, and opens nothing through it", (ctx) => {
		ctx.skip(!windows, "8.3 aliases exist only on Windows");
		const repo = fixture({ "pkgs/longfoldername/x.ts": "x" });
		const alias = shortAlias(path.join(repo.dir, "pkgs", "longfoldername"));
		// The temp folder's volume must make short names: a null here fails the test, never skips it.
		expect(alias).not.toBe(null);
		const short = path.basename(alias ?? "");
		expect(short.includes("~")).toBe(true);
		const spy = readerSpy(repo.dir);
		const checkout = new Checkout(
			alias === null ? repo.dir : path.dirname(path.dirname(alias)),
			spy.fs,
		);
		expect(samePath(checkout.root, repo.dir)).toBe(true);
		const rels = [`pkgs/${short}/x.ts`, `pkgs/${short}`, "pkgs/longfoldername/x.ts"];
		expect(rels.map((rel) => checkout.kindOf(rel))).toEqual(["redirect", "redirect", "file"]);
		expect(checkout.readText(`pkgs/${short}/x.ts`)).toBe("unreadable");
		expect(checkout.walk(`pkgs/${short}`, () => true)).toBe("redirect");
		expect(spy.opens).toEqual([]);
	});

	it("finds a path spelled in another case only where the platform ignores case", () => {
		const repo = fixture({ "pkgs/a/x.ts": "x" });
		const checkout = new Checkout(repo.dir);
		expect(checkout.kindOf("PKGS/A/X.TS")).toBe(foldsCase ? "file" : "missing");
		expect(checkout.readText("PKGS/A/X.TS")).toBe(foldsCase ? "x" : "unreadable");
	});

	// Elsewhere another spelling is another path, which is missing below the root's own listing.
	it("answers another spelling of a checked path from what it already listed, where the platform folds case", () => {
		const repo = fixture({ "pkgs/a/x.ts": "x" });
		const lstats: string[] = [];
		const counted = withFs({
			lstat: (file) => {
				lstats.push(file);
				return nodeFs.lstat(file);
			},
		});
		const spy = readerSpy(repo.dir, undefined, counted);
		const checkout = new Checkout(repo.dir, spy.fs);
		expect(checkout.kindOf("pkgs/a/x.ts")).toBe("file");
		const checked = lstats.length;
		expect(checkout.kindOf("PKGS/A/X.TS")).toBe(foldsCase ? "file" : "missing");
		expect(lstats.length - checked).toBe(foldsCase ? 0 : 1);
		expect(checkout.walk("PKGS/A", () => true)).toBe(foldsCase ? "dir" : "missing");
		expect(spy.readdirs).toEqual(["", "pkgs", "pkgs/a"]);
	});

	// A case-sensitive folder (Windows' per-folder flag, a case-sensitive macOS volume) can hold two
	// names the platform otherwise reads as one: its listing gives both, as this one does. Where the
	// host doesn't fold case, both names are real files and folders.
	const twice = (): { repo: TempRepo; fs: FsOps } => {
		const repo = fixture({ "pkgs/a/x.ts": "x", "pkgs/a/sub/y.ts": "y", "pkgs/a/z.ts": "z" });
		if (!foldsCase) {
			repo.write("pkgs/a/X.ts", "X");
			repo.write("pkgs/a/SUB/y.ts", "Y");
		}
		const folder = path.join(repo.dir, "pkgs", "a");
		const fs = withFs({
			readdir: (dir) => {
				const entries = nodeFs.readdir(dir);
				if (!samePath(dir, folder)) return entries;
				const held = new Set(entries.map((entry) => entry.name));
				const more = ["X.ts", "SUB"].filter((name) => !held.has(name));
				return [...entries, ...more.map((name) => ({ name, isSymbolicLink: () => false }))];
			},
		});
		return { repo, fs };
	};
	const TWICE = ["pkgs/a/x.ts", "pkgs/a/X.ts", "pkgs/a/sub/y.ts", "pkgs/a/SUB/y.ts"];

	it("reads two names of one folder that fold to one key as unreadable, in a lookup and a walk, where the host folds case", () => {
		const { repo, fs } = twice();
		const spy = readerSpy(repo.dir, undefined, fs);
		const checkout = new Checkout(repo.dir, spy.fs);
		const kind = foldsCase ? "unreadable" : "file";
		expect(kinds(checkout, [...TWICE, "pkgs/a/z.ts"])).toEqual([
			...TWICE.map((rel) => `${rel}: ${kind}`),
			"pkgs/a/z.ts: file",
		]);
		expect(TWICE.map((rel) => checkout.readText(rel))).toEqual(
			foldsCase ? unreadable(TWICE) : ["x", "X", "y", "Y"],
		);
		const visits: string[] = [];
		expect(checkout.walk("pkgs/a", record(visits))).toBe("dir");
		expect(visits).toEqual(
			foldsCase
				? [
						"pkgs/a/SUB: unreadable",
						"pkgs/a/X.ts: unreadable",
						"pkgs/a/sub: unreadable",
						"pkgs/a/x.ts: unreadable",
						"pkgs/a/z.ts: file",
					]
				: [
						"pkgs/a/SUB: dir",
						"pkgs/a/X.ts: file",
						"pkgs/a/sub: dir",
						"pkgs/a/x.ts: file",
						"pkgs/a/z.ts: file",
						"pkgs/a/SUB/y.ts: file",
						"pkgs/a/sub/y.ts: file",
					],
		);
		// Nothing below a name held twice is listed or opened.
		const below = (rel: string): boolean => /^pkgs\/a\/sub(?:\/|$)/i.test(rel);
		expect([spy.readdirs.some(below), spy.opens.length > 0]).toEqual([!foldsCase, !foldsCase]);
	});

	it("the same listing through a copy whose folder listings record no name held twice", async () => {
		const at = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/safe-fs.ts",
				from: "if (links.has(name)) folded.add(name);",
				to: "",
			},
		]);
		const copy = (await import(
			at("tools/verify/lib/safe-fs.ts")
		)) as typeof import("../lib/safe-fs.ts");
		const { repo, fs } = twice();
		const checkout = new copy.Checkout(repo.dir, fs);
		expect(kinds(checkout, TWICE)).toEqual(TWICE.map((rel) => `${rel}: file`));
	});

	// Names NTFS keeps apart in an ordinary folder that fold reads as one: the Kelvin sign and k, the
	// ohm sign and omega, the angstrom sign and a with a ring, capital and small sharp s, and capital I
	// with a dot and i with a combining dot.
	const char = (...codes: number[]): string => String.fromCodePoint(...codes);
	const NTFS_TWINS: readonly (readonly [string, string])[] = [
		[`${char(0x212a)}ey.ts`, "key.ts"],
		[`${char(0x2126)}.ts`, `${char(0x3c9)}.ts`],
		[`${char(0x212b)}.ts`, `${char(0xe5)}.ts`],
		[`${char(0x1e9e)}.ts`, `${char(0xdf)}.ts`],
		[`${char(0x130)}.ts`, `${char(0x69, 0x307)}.ts`],
	];

	// Each pair made on the disk itself. On Windows neither name of a pair is checked; on Linux, where
	// fold keeps every name, they are two files. A macOS volume decides by its own folding whether
	// both names can exist, so it isn't asked.
	it.skipIf(process.platform === "darwin")(
		"reads two names NTFS keeps apart on the real disk, which fold reads as one, as unreadable on Windows",
		() => {
			const files: Record<string, string> = {};
			for (const [at, [twin, name]] of NTFS_TWINS.entries()) {
				files[`pkgs/p${at}/${twin}`] = "twin";
				files[`pkgs/p${at}/${name}`] = "name";
			}
			const repo = fixture(files);
			for (const at of NTFS_TWINS.keys()) {
				expect(readdirSync(path.join(repo.dir, "pkgs", `p${at}`)).length).toBe(2);
			}
			const spy = readerSpy(repo.dir);
			const checkout = new Checkout(repo.dir, spy.fs);
			const rels = Object.keys(files);
			const kind = windows ? "unreadable" : "file";
			expect(kinds(checkout, rels)).toEqual(rels.map((rel) => `${rel}: ${kind}`));
			const visits: string[] = [];
			expect(checkout.walk("pkgs", record(visits))).toBe("dir");
			const found = visits.filter((visit) => !visit.endsWith(": dir"));
			expect(found.toSorted()).toEqual(rels.map((rel) => `${rel}: ${kind}`).toSorted());
			expect(rels.map((rel) => checkout.readText(rel))).toEqual(
				windows ? unreadable(rels) : rels.map((rel) => files[rel]),
			);
			expect(spy.opens.length).toBe(windows ? 0 : rels.length);
		},
	);

	it("gives a path's spelling on disk from the listings it already made, and null where a name is missing, held twice or not yet listed", () => {
		const repo = fixture({ "pkgs/A/x.ts": "x" });
		const spy = readerSpy(repo.dir);
		const checkout = new Checkout(repo.dir, spy.fs);
		expect(checkout.spelling("pkgs/A/x.ts")).toBe(null);
		expect(checkout.kindOf("pkgs/A/x.ts")).toBe("file");
		const listed = [...spy.readdirs];
		expect(checkout.spelling("pkgs/A/x.ts")).toBe("pkgs/A/x.ts");
		expect(checkout.spelling("PKGS/a/X.TS")).toBe(foldsCase ? "pkgs/A/x.ts" : null);
		expect(checkout.spelling("pkgs/A/y.ts")).toBe(null);
		expect([spy.readdirs, spy.opens]).toEqual([listed, []]);
		const doubled = twice();
		const both = new Checkout(doubled.repo.dir, doubled.fs);
		expect(both.kindOf("pkgs/a/z.ts")).toBe("file");
		expect([both.spelling("pkgs/a/x.ts"), both.spelling("pkgs/a/z.ts")]).toEqual([
			foldsCase ? null : "pkgs/a/x.ts",
			"pkgs/a/z.ts",
		]);
	});

	it("reads anything but a file, a folder or a link as special, with nothing below it", () => {
		const repo = fixture({ "pkgs/a/fifo": "", "pkgs/a/x.ts": "x" });
		const fifo = path.join(repo.dir, "pkgs", "a", "fifo");
		const special = withFs({
			lstat: (file) => {
				const stat = nodeFs.lstat(file);
				return samePath(file, fifo) ? changed(stat, { isFile: () => false }) : stat;
			},
		});
		const checkout = new Checkout(repo.dir, special);
		expect(kinds(checkout, ["pkgs/a/fifo", "pkgs/a/fifo/x", "pkgs/a/x.ts"])).toEqual([
			"pkgs/a/fifo: special",
			"pkgs/a/fifo/x: missing",
			"pkgs/a/x.ts: file",
		]);
		expect(checkout.readText("pkgs/a/fifo")).toBe("unreadable");
	});

	it("reads a failing lstat, realpath or listing as unreadable, never as missing", () => {
		const files = {
			"pkgs/a/x.ts": "x",
			"pkgs/b/x.ts": "x",
			"pkgs/c/x.ts": "x",
			"pkgs/d/x.ts": "x",
		};
		const repo = fixture(files);
		const at = (...parts: string[]): string => path.join(repo.dir, ...parts);
		const failing = withFs({
			lstat: (file) =>
				samePath(file, at("pkgs", "a", "x.ts")) ? fail("EACCES") : nodeFs.lstat(file),
			realpath: (file) =>
				samePath(file, at("pkgs", "b", "x.ts")) ? fail("EPERM") : nodeFs.realpath(file),
			readdir: (dir) => (samePath(dir, at("pkgs", "c")) ? fail("EACCES") : nodeFs.readdir(dir)),
		});
		const rels = ["pkgs/a/x.ts", "pkgs/b/x.ts", "pkgs/c/x.ts", "pkgs/c/none.ts", "pkgs/d/x.ts"];
		expect(kinds(new Checkout(repo.dir, failing), [...rels, "pkgs/d/none.ts"])).toEqual([
			"pkgs/a/x.ts: unreadable",
			"pkgs/b/x.ts: unreadable",
			"pkgs/c/x.ts: unreadable",
			"pkgs/c/none.ts: unreadable",
			"pkgs/d/x.ts: file",
			"pkgs/d/none.ts: missing",
		]);
	});

	// A name its folder's listing holds, but which lstat or realpath then calls missing: the tree
	// changed after the listing, or a seam answers otherwise. Neither missing nor checked.
	const missingLater = (repo: TempRepo, code: string): FsOps => {
		const at = (...parts: string[]): string => path.join(repo.dir, ...parts);
		return withFs({
			lstat: (file) => (samePath(file, at("pkgs", "a", "x.ts")) ? fail(code) : nodeFs.lstat(file)),
			realpath: (file) =>
				samePath(file, at("pkgs", "b", "x.ts")) ? fail(code) : nodeFs.realpath(file),
		});
	};
	const LATER = ["pkgs/a/x.ts", "pkgs/b/x.ts", "pkgs/a/none.ts"];

	it("reads a listed name whose lstat or realpath says missing as unreadable, and only an unlisted one as missing", () => {
		const repo = fixture({ "pkgs/a/x.ts": "x", "pkgs/b/x.ts": "x" });
		for (const code of ["ENOENT", "ENOTDIR"]) {
			expect([code, ...kinds(new Checkout(repo.dir, missingLater(repo, code)), LATER)]).toEqual([
				code,
				"pkgs/a/x.ts: unreadable",
				"pkgs/b/x.ts: unreadable",
				"pkgs/a/none.ts: missing",
			]);
		}
	});

	it("reads such a listed name as missing once a missing answer counts whether listed or not", async () => {
		const Copied = await checkoutWith(
			'seen(flagged === undefined && isMissing(error) ? "missing" : "unreadable")',
			'seen(isMissing(error) ? "missing" : "unreadable")',
		);
		const repo = fixture({ "pkgs/a/x.ts": "x", "pkgs/b/x.ts": "x" });
		for (const code of ["ENOENT", "ENOTDIR"]) {
			const found = LATER.map((rel) => new Copied(repo.dir, missingLater(repo, code)).kindOf(rel));
			expect([code, found]).toEqual([code, ["missing", "missing", "missing"]]);
		}
	});

	// Found by lstat and realpath, with the same real path, but not in its folder's listing: hidden
	// by a seam, or made after the folder was listed.
	const hiding = withFs({
		readdir: (dir) => nodeFs.readdir(dir).filter((entry) => entry.name !== "hidden.ts"),
	});

	it("reads a name its folder's listing doesn't hold as unreadable, though lstat and realpath find it", () => {
		const repo = fixture({ "pkgs/hidden.ts": "h", "pkgs/a/x.ts": "x" });
		const hidden = new Checkout(repo.dir, hiding);
		expect([hidden.kindOf("pkgs/hidden.ts"), hidden.readText("pkgs/hidden.ts")]).toEqual([
			"unreadable",
			"unreadable",
		]);
		const late = new Checkout(repo.dir);
		expect(late.kindOf("pkgs/a/x.ts")).toBe("file");
		repo.write("pkgs/a/late.ts", "late");
		expect([late.kindOf("pkgs/a/late.ts"), late.readText("pkgs/a/late.ts")]).toEqual([
			"unreadable",
			"unreadable",
		]);
	});

	it("reads and opens such a name once a name missing from the listing is let through", async () => {
		const Copied = await checkoutWith('if (flagged === undefined) return seen("unreadable");', "");
		const repo = fixture({ "pkgs/hidden.ts": "h" });
		const hidden = new Copied(repo.dir, hiding);
		expect([hidden.kindOf("pkgs/hidden.ts"), hidden.readText("pkgs/hidden.ts")]).toEqual([
			"file",
			"h",
		]);
	});

	it("reads chmod 000 files and folders as unreadable", (ctx) => {
		const root = process.getuid?.() === 0;
		ctx.skip(windows || root, "chmod 000 denies reads only on POSIX, and not to root");
		const repo = fixture({ "pkgs/a/x.ts": "x", "pkgs/b/y.ts": "y" });
		const folder = path.join(repo.dir, "pkgs", "a");
		const file = path.join(repo.dir, "pkgs", "b", "y.ts");
		chmodSync(folder, 0o000);
		chmodSync(file, 0o000);
		try {
			const checkout = new Checkout(repo.dir);
			expect(kinds(checkout, ["pkgs/a/x.ts", "pkgs/a/none.ts", "pkgs/b/y.ts"])).toEqual([
				"pkgs/a/x.ts: unreadable",
				"pkgs/a/none.ts: unreadable",
				"pkgs/b/y.ts: file",
			]);
			expect(checkout.readText("pkgs/b/y.ts")).toBe("unreadable");
			expect(checkout.walk("pkgs/a", () => true)).toBe("unreadable");
		} finally {
			chmodSync(folder, 0o755);
			chmodSync(file, 0o644);
		}
	});

	it("answers unreadable, without a call, for anything but a plain path below the root", () => {
		const repo = fixture({ "a/b.ts": "b" });
		const spy = readerSpy(repo.dir);
		const checkout = new Checkout(repo.dir, spy.fs);
		const odd = [
			"../a/b.ts",
			"a/../a/b.ts",
			"./a/b.ts",
			"a/./b.ts",
			"a//b.ts",
			"/a/b.ts",
			"a/b.ts/",
		];
		const windowsOdd = [
			"a\\b.ts",
			"a/b.ts:stream",
			"a/b.ts.",
			"a/b.ts ",
			"a/con",
			"a/NUL.txt",
			"a/b?.ts",
		];
		const rels = [...odd, "a/b\0.ts", ...(windows ? windowsOdd : [])];
		expect(rels.map((rel) => checkout.kindOf(rel))).toEqual(unreadable(rels));
		expect(rels.map((rel) => checkout.readText(rel))).toEqual(unreadable(rels));
		expect([...spy.opens, ...spy.readdirs]).toEqual([]);
		expect(checkout.readText("a/b.ts")).toBe("b");
	});

	it("measures from the checkout's real folder, so a link above the root is fine", () => {
		const repo = fixture({ "pkgs/a/x.ts": "x" });
		const via = path.join(path.dirname(repo.dir), "via");
		symlinkSync(repo.dir, via, "junction");
		const checkout = new Checkout(via);
		expect(samePath(checkout.root, repo.dir)).toBe(true);
		expect([checkout.kindOf("pkgs/a/x.ts"), checkout.readText("pkgs/a/x.ts")]).toEqual([
			"file",
			"x",
		]);
	});

	it("answers unreadable for everything when the root isn't a folder or can't be resolved", () => {
		const repo = fixture({ "x.ts": "x" });
		const unresolvable = undefined as unknown as string;
		for (const root of [path.join(repo.dir, "none"), path.join(repo.dir, "x.ts"), unresolvable]) {
			const checkout = new Checkout(root);
			const answers = [
				checkout.kindOf(""),
				checkout.kindOf("x.ts"),
				checkout.readText("x.ts"),
				checkout.walk("", () => true),
				checkout.realpathOf("x.ts"),
				checkout.kindOutside(repo.outside),
			];
			expect(answers).toEqual(answers.map(() => "unreadable"));
		}
	});
});

describe("checked reads", () => {
	it("reads a regular file of the checkout, dropping a BOM from the text but not from the bytes", () => {
		const bom = String.fromCharCode(0xfeff);
		const repo = fixture({
			"pkgs/a/x.ts": "export const a = 1;\n",
			"pkgs/a/b.json": `${bom}{"a":1}`,
		});
		const spy = readerSpy(repo.dir);
		const checkout = new Checkout(repo.dir, spy.fs);
		expect(checkout.readText("pkgs/a/x.ts")).toBe("export const a = 1;\n");
		expect(checkout.readText("pkgs/a/b.json")).toBe('{"a":1}');
		const bytes = checkout.readBytes("pkgs/a/b.json");
		expect(bytes === "unreadable" ? bytes : [...bytes.slice(0, 4)]).toEqual([
			0xef, 0xbb, 0xbf, 0x7b,
		]);
		expect(spy.opens).toEqual(["pkgs/a/x.ts", "pkgs/a/b.json", "pkgs/a/b.json"]);
	});

	it("never opens a reserved-named path or one in an allowed root, in any case", () => {
		const root = "pkgs/zz-held/";
		const repo = fixture({
			[`pkgs/a/x-${w}.ts`]: "x",
			[`pkgs/a/${word("_")}/y.ts`]: "y",
			[`pkgs/a/${word("-")}.ts`]: "z",
			[`${root}src/a.ts`]: "a",
			[`${root}package.json`]: "{}",
			"pkgs/a/plain.ts": "plain",
		});
		const spy = readerSpy(repo.dir);
		const checkout = new Checkout(repo.dir, spy.fs, { allowedRoots: [root] });
		const held = [
			`pkgs/a/x-${w}.ts`,
			`pkgs/a/X-${w.toUpperCase()}.ts`,
			`pkgs/a/${word("_")}/y.ts`,
			`pkgs/a/${word("-")}.ts`,
			`${root}src/a.ts`,
			`${root}package.json`,
			"PKGS/ZZ-HELD/src/a.ts",
		];
		expect(held.map((rel) => checkout.readText(rel))).toEqual(unreadable(held));
		expect(held.map((rel) => checkout.readBytes(rel))).toEqual(unreadable(held));
		expect(spy.opens).toEqual([]);
		expect(kinds(checkout, [`pkgs/a/x-${w}.ts`, `${root}src/a.ts`])).toEqual([
			"pkgs/a/x-<reserved>.ts: file",
			"pkgs/zz-held/src/a.ts: file",
		]);
		expect(checkout.readText("pkgs/a/plain.ts")).toBe("plain");
		expect(spy.opens).toEqual(["pkgs/a/plain.ts"]);
	});

	it("reads ordinary files of a checkout whose own folder name holds a reserved word", () => {
		const repo = fixture(
			{ "pkgs/a/x.ts": "x", [`pkgs/a/${w}.ts`]: "y" },
			{ name: `checkout-${w}` },
		);
		const checkout = new Checkout(repo.dir);
		expect([checkout.readText("pkgs/a/x.ts"), checkout.readText(`pkgs/a/${w}.ts`)]).toEqual([
			"x",
			"unreadable",
		]);
	});

	it("never opens node_modules or .git contents", () => {
		const repo = fixture({
			"node_modules/m/index.js": "m",
			"pkgs/a/node_modules/m/index.js": "m",
			"pkgs/a/x.ts": "x",
		});
		const spy = readerSpy(repo.dir);
		const checkout = new Checkout(repo.dir, spy.fs);
		const held = [
			"node_modules/m/index.js",
			"pkgs/a/node_modules/m/index.js",
			".git/HEAD",
			".git/config",
			...(foldsCase ? ["Node_Modules/m/index.js", ".GIT/HEAD"] : []),
		];
		expect(held.map((rel) => checkout.readText(rel))).toEqual(unreadable(held));
		expect(spy.opens).toEqual([]);
		expect(checkout.readText("pkgs/a/x.ts")).toBe("x");
	});

	it("opens nothing but a regular file with one link, reached through real folders", () => {
		const repo = fixture({ "pkgs/a/plain.ts": "p", "pkgs/a/orig.ts": "o", "pkgs/b/y.ts": "y" });
		repo.hardlink("pkgs/a/copy.ts", "pkgs/a/orig.ts");
		repo.link("pkgs/a/j", "pkgs/b", "junction");
		const folder = path.join(repo.dir, "pkgs", "b");
		const redirected = withFs({
			realpath: (file) =>
				samePath(file, folder) ? path.join(repo.dir, "pkgs", "c") : nodeFs.realpath(file),
		});
		const spy = readerSpy(repo.dir, undefined, redirected);
		const checkout = new Checkout(repo.dir, spy.fs);
		const refused = [
			"pkgs/a/copy.ts",
			"pkgs/a/orig.ts",
			"pkgs/a/j/y.ts",
			"pkgs/a/j",
			"pkgs/b/y.ts",
			"pkgs/a/none.ts",
			"pkgs/a",
			"",
		];
		expect(refused.map((rel) => checkout.readText(rel))).toEqual(unreadable(refused));
		expect(spy.opens).toEqual([]);
		expect(checkout.readText("pkgs/a/plain.ts")).toBe("p");
		expect(spy.opens).toEqual(["pkgs/a/plain.ts"]);
	});

	it("opens no file symlink", (ctx) => {
		ctx.skip(!symlinks, NO_SYMLINKS);
		const repo = fixture({ "pkgs/a/plain.ts": "p" });
		repo.link("pkgs/a/l.ts", "pkgs/a/plain.ts", "file");
		const spy = readerSpy(repo.dir);
		expect(new Checkout(repo.dir, spy.fs).readText("pkgs/a/l.ts")).toBe("unreadable");
		expect(spy.opens).toEqual([]);
	});

	it("refuses a descriptor that isn't the file the kind check saw", () => {
		const repo = fixture({ "pkgs/a/x.ts": "x", "pkgs/a/other.ts": "other" });
		const other = path.join(repo.dir, "pkgs", "a", "other.ts");
		const swapped = withFs({ open: (_file, flags) => nodeFs.open(other, flags) });
		const fstat = (change: (stat: Stat) => Partial<Stat>): FsOps =>
			withFs({
				fstat: (fd) => {
					const stat = nodeFs.fstat(fd);
					return changed(stat, change(stat));
				},
			});
		const variants = [
			swapped,
			fstat((stat) => ({ ino: stat.ino + 1n })),
			fstat((stat) => ({ dev: stat.dev + 1n })),
			fstat(() => ({ nlink: 2n })),
			fstat(() => ({ isFile: () => false })),
		];
		const answers = variants.map((fs) => new Checkout(repo.dir, fs).readText("pkgs/a/x.ts"));
		expect(answers).toEqual(variants.map(() => "unreadable"));
		expect(new Checkout(repo.dir).readText("pkgs/a/x.ts")).toBe("x");
	});

	it("refuses a NUL byte, more than 8 MiB, and a file that grows past that while it's read", () => {
		const repo = fixture({
			"a/zero.ts": "a\0b",
			"a/max.txt": "x".repeat(TEXT_LIMIT),
			"a/over.txt": "x".repeat(TEXT_LIMIT + 1),
			"a/small.txt": "small",
		});
		const checkout = new Checkout(repo.dir);
		expect(TEXT_LIMIT).toBe(8 * 1024 * 1024);
		const answers = ["a/zero.ts", "a/over.txt", "a/max.txt"].map((rel) => checkout.readText(rel));
		expect(answers.map((text) => (text === "unreadable" ? text : text.length))).toEqual([
			"unreadable",
			"unreadable",
			TEXT_LIMIT,
		]);
		const stale = new Checkout(
			repo.dir,
			withFs({ fstat: (fd) => changed(nodeFs.fstat(fd), { size: 5n }) }),
		);
		expect([stale.readText("a/over.txt"), stale.readText("a/small.txt")]).toEqual([
			"unreadable",
			"small",
		]);
	});

	it("reads a failing open, fstat or read as unreadable, never as empty text", () => {
		const repo = fixture({ "pkgs/a/x.ts": "x", "pkgs/a/empty.ts": "" });
		const variants = [
			withFs({ open: () => fail("EACCES") }),
			withFs({ fstat: () => fail("EBADF") }),
			withFs({ read: () => fail("EIO") }),
			withFs({ read: () => -1 }),
			withFs({ read: (_fd, _buffer, _offset, length) => length + 1 }),
		];
		const answers = variants.map((fs) => new Checkout(repo.dir, fs).readText("pkgs/a/x.ts"));
		expect(answers).toEqual(variants.map(() => "unreadable"));
		const checkout = new Checkout(repo.dir);
		expect([checkout.readText("pkgs/a/x.ts"), checkout.readText("pkgs/a/empty.ts")]).toEqual([
			"x",
			"",
		]);
	});

	// O_NOFOLLOW and O_NONBLOCK where the platform has them: Linux and macOS do, Windows has neither
	// and checks the descriptor's identity instead.
	const optional = (name: string): number =>
		(constants as unknown as Readonly<Record<string, number | undefined>>)[name] ?? 0;
	const READ = constants.O_RDONLY | optional("O_NOFOLLOW") | optional("O_NONBLOCK");
	const opened = (checkout: typeof Checkout, root: string): number[] => {
		const flags: number[] = [];
		const recording = withFs({
			open: (file, how) => {
				flags.push(how);
				return nodeFs.open(file, how);
			},
		});
		expect(new checkout(root, recording).readText("a.ts")).toBe("a");
		return flags;
	};

	it("opens read-only, not following a link and not blocking, where the platform has those flags", () => {
		const repo = fixture({ "a.ts": "a" });
		expect(opened(Checkout, repo.dir)).toEqual([READ]);
		const posix = !windows;
		expect([optional("O_NOFOLLOW") !== 0, optional("O_NONBLOCK") !== 0]).toEqual([posix, posix]);
	});

	it("opens with read-only alone once the other flags are left out, which only Windows reads the same", async () => {
		const Copied = await checkoutWith(
			'const READ_FLAGS = constants.O_RDONLY | optionalFlag("O_NOFOLLOW") | optionalFlag("O_NONBLOCK");',
			"const READ_FLAGS = constants.O_RDONLY;",
		);
		const repo = fixture({ "a.ts": "a" });
		expect(opened(Copied, repo.dir)).toEqual([constants.O_RDONLY]);
		expect(constants.O_RDONLY === READ).toBe(windows);
	});

	it("lets no error object or message out", () => {
		const repo = fixture({ "pkgs/a/x.ts": "x", "pkgs/m/package.json": "{}" });
		const marker = `injected-${w}`;
		const raise = (): never => fail("EACCES", marker);
		const throwing: FsOps = {
			lstat: raise,
			realpath: raise,
			readdir: raise,
			open: raise,
			fstat: raise,
			read: raise,
			close: raise,
		};
		const variants = [
			throwing,
			withFs({ open: raise }),
			withFs({ fstat: raise }),
			withFs({ read: raise }),
			withFs({ close: raise }),
		];
		const answers = variants.flatMap((fs) => {
			const checkout = new Checkout(repo.dir, fs, { allowedRoots: ["pkgs/m/"] });
			return [
				checkout.kindOf("pkgs/a/x.ts"),
				checkout.readText("pkgs/a/x.ts"),
				checkout.openAllowedManifest("pkgs/m/package.json"),
				checkout.walk("pkgs", () => true),
				checkout.realpathOf("pkgs/a/x.ts"),
				checkout.kindOutside(repo.outside),
			];
		});
		expect(scrub(JSON.stringify(answers)).includes("injected")).toBe(false);
		// A close that fails after a full read loses nothing.
		expect(answers.slice(-5, -3)).toEqual(["x", "{}"]);
	});
});

describe("walks", () => {
	it("visits names and kinds below a folder, never listing a link, node_modules or .git", () => {
		const repo = fixture({
			"pkgs/a/x.ts": "",
			"pkgs/a/sub/y.ts": "",
			"pkgs/a/node_modules/m/index.js": "",
			"pkgs/a/.git/HEAD": "",
			"pkgs/a/orig.ts": "",
			"pkgs/b/z.ts": "",
		});
		repo.link("pkgs/a/j", "pkgs/b", "junction");
		repo.hardlink("pkgs/a/h.ts", "pkgs/a/orig.ts");
		const spy = readerSpy(repo.dir);
		const visits: string[] = [];
		expect(new Checkout(repo.dir, spy.fs).walk("pkgs/a", record(visits))).toBe("dir");
		expect(visits).toEqual([
			"pkgs/a/.git: dir",
			"pkgs/a/h.ts: hardlink",
			"pkgs/a/j: link",
			"pkgs/a/node_modules: dir",
			"pkgs/a/orig.ts: hardlink",
			"pkgs/a/sub: dir",
			"pkgs/a/x.ts: file",
			"pkgs/a/sub/y.ts: file",
		]);
		expect(spy.readdirs).toEqual(["", "pkgs", "pkgs/a", "pkgs/a/sub"]);
		expect(spy.opens).toEqual([]);
	});

	it("never lists a start in node_modules or .git, as asked for or as the disk spells it", () => {
		const repo = fixture({ "pkgs/a/node_modules/m/index.js": "", "pkgs/a/x.ts": "" });
		const spy = readerSpy(repo.dir);
		const checkout = new Checkout(repo.dir, spy.fs);
		const visits: string[] = [];
		const starts = ["pkgs/a/node_modules", "pkgs/a/node_modules/m", ".git"];
		expect(starts.map((rel) => checkout.walk(rel, record(visits)))).toEqual(unreadable(starts));
		expect([...visits, ...spy.readdirs, ...spy.opens]).toEqual([]);
		// Windows and macOS open these folders under another spelling: the folders on the way are
		// listed for the spelling on disk, and the start never is.
		if (foldsCase) {
			const spelled = ["pkgs/a/Node_Modules", "pkgs/a/NODE_MODULES/m", ".GIT"];
			expect(spelled.map((rel) => checkout.walk(rel, record(visits)))).toEqual(unreadable(spelled));
			expect([...visits, ...spy.opens]).toEqual([]);
			expect(spy.readdirs).toEqual(["", "pkgs", "pkgs/a"]);
		}
		expect(checkout.walk("pkgs/a", record(visits))).toBe("dir");
		expect(visits).toEqual(["pkgs/a/node_modules: dir", "pkgs/a/x.ts: file"]);
		expect(spy.readdirs).toEqual(["", "pkgs", "pkgs/a"]);
	});

	// Vitest leaves out node_modules and .git by those spellings alone, and collects test files below
	// a folder spelled otherwise.
	it("walks a folder the disk spells Node_Modules, NODE_MODULES or .GIT, as Vitest does, on every platform", () => {
		const repo = fixture({
			"pkgs/a/Node_Modules/x.test.ts": "",
			"pkgs/a/src/NODE_MODULES/y.test.ts": "",
			"pkgs/a/.GIT/z.test.ts": "",
		});
		const spy = readerSpy(repo.dir);
		const checkout = new Checkout(repo.dir, spy.fs);
		const visits: string[] = [];
		expect(checkout.walk("pkgs/a", record(visits))).toBe("dir");
		expect(visits).toEqual([
			"pkgs/a/.GIT: dir",
			"pkgs/a/Node_Modules: dir",
			"pkgs/a/src: dir",
			"pkgs/a/.GIT/z.test.ts: file",
			"pkgs/a/Node_Modules/x.test.ts: file",
			"pkgs/a/src/NODE_MODULES: dir",
			"pkgs/a/src/NODE_MODULES/y.test.ts: file",
		]);
		const below: string[] = [];
		expect(checkout.walk("pkgs/a/Node_Modules", record(below))).toBe("dir");
		expect(below).toEqual(["pkgs/a/Node_Modules/x.test.ts: file"]);
		expect(spy.opens).toEqual([]);
	});

	it("never lists a folder the visitor returns false for", () => {
		const repo = fixture({ "pkgs/a/sub/y.ts": "", "pkgs/a/other/z.ts": "" });
		const spy = readerSpy(repo.dir);
		const visits: string[] = [];
		const visit = (rel: string, kind: Kind): boolean => {
			record(visits)(rel, kind);
			return rel !== "pkgs/a/sub";
		};
		expect(new Checkout(repo.dir, spy.fs).walk("pkgs/a", visit)).toBe("dir");
		expect(visits).toEqual(["pkgs/a/other: dir", "pkgs/a/sub: dir", "pkgs/a/other/z.ts: file"]);
		expect(spy.readdirs).toEqual(["", "pkgs", "pkgs/a", "pkgs/a/other"]);
	});

	it("visits a folder it can't list a second time, as unreadable, and walks the rest", () => {
		const repo = fixture({ "pkgs/a/sub/y.ts": "", "pkgs/a/x.ts": "" });
		const sub = path.join(repo.dir, "pkgs", "a", "sub");
		const denied = withFs({
			readdir: (dir) => (samePath(dir, sub) ? fail("EACCES") : nodeFs.readdir(dir)),
		});
		const visits: string[] = [];
		expect(new Checkout(repo.dir, denied).walk("pkgs/a", record(visits))).toBe("dir");
		expect(visits).toEqual(["pkgs/a/sub: dir", "pkgs/a/sub: unreadable", "pkgs/a/x.ts: file"]);
	});

	it("visits a flagged entry, or one lstat calls a link, as a link and never lists it", () => {
		const repo = fixture({ "pkgs/a/sub/y.ts": "", "pkgs/a/real/z.ts": "" });
		repo.link("pkgs/a/j", "pkgs/a/real", "junction");
		const flagged = readerSpy(repo.dir, undefined, flagging("sub"));
		const flaggedVisits: string[] = [];
		new Checkout(repo.dir, flagged.fs).walk("pkgs/a", record(flaggedVisits));
		expect(flaggedVisits).toEqual([
			"pkgs/a/j: link",
			"pkgs/a/real: dir",
			"pkgs/a/sub: link",
			"pkgs/a/real/z.ts: file",
		]);
		expect(flagged.readdirs).toEqual(["", "pkgs", "pkgs/a", "pkgs/a/real"]);
		const plain = readerSpy(repo.dir, undefined, unflagged);
		const plainVisits: string[] = [];
		new Checkout(repo.dir, plain.fs).walk("pkgs/a", record(plainVisits));
		expect(plainVisits).toEqual([
			"pkgs/a/j: link",
			"pkgs/a/real: dir",
			"pkgs/a/sub: dir",
			"pkgs/a/real/z.ts: file",
			"pkgs/a/sub/y.ts: file",
		]);
		expect(plain.readdirs).toEqual(["", "pkgs", "pkgs/a", "pkgs/a/real", "pkgs/a/sub"]);
	});

	it("returns the start's kind, visiting nothing, when it isn't a folder it can list", () => {
		const repo = fixture({ "pkgs/a/x.ts": "", "pkgs/b/y.ts": "" });
		repo.link("pkgs/j", "pkgs/b", "junction");
		const b = path.join(repo.dir, "pkgs", "b");
		const denied = withFs({
			readdir: (dir) => (samePath(dir, b) ? fail("EACCES") : nodeFs.readdir(dir)),
		});
		const checkout = new Checkout(repo.dir, denied);
		const visits: string[] = [];
		const starts = ["pkgs/none", "pkgs/a/x.ts", "pkgs/j", "pkgs/b", "../x"];
		expect(starts.map((rel) => checkout.walk(rel, record(visits)))).toEqual([
			"missing",
			"file",
			"link",
			"unreadable",
			"unreadable",
		]);
		expect(visits).toEqual([]);
	});
});

describe("the allowed root's manifest", () => {
	const root = `pkgs/zz-${w}/`;

	it("opens an allowed root's own package.json and nothing else there", () => {
		const repo = fixture({
			[`${root}package.json`]: '{"scripts":{"test":"x"}}',
			[`${root}src/a.ts`]: "a",
			[`${root}sub/package.json`]: "{}",
			"pkgs/other/package.json": "{}",
		});
		const spy = readerSpy(repo.dir);
		const checkout = new Checkout(repo.dir, spy.fs, { allowedRoots: [root] });
		const others = [
			`${root}src/a.ts`,
			`${root}sub/package.json`,
			`${root}PACKAGE.JSON`,
			`${root.toUpperCase()}package.json`,
			`${root}./package.json`,
			`${root}../other/package.json`,
			"pkgs/other/package.json",
			"package.json",
			root,
		];
		expect(others.map((rel) => checkout.openAllowedManifest(rel))).toEqual(unreadable(others));
		expect(spy.opens).toEqual([]);
		expect(checkout.openAllowedManifest(`${root}package.json`)).toBe('{"scripts":{"test":"x"}}');
		expect(checkout.readText(`${root}package.json`)).toBe("unreadable");
		expect(spy.opens).toEqual(["pkgs/zz-<reserved>/package.json"]);
	});

	it("opens it only as a regular file with one link, below real folders", () => {
		const linked = fixture({ [`${root}package.json`]: "{}" });
		linked.hardlink("pkgs/b/copy.json", `${root}package.json`);
		const reached = fixture({ "pkgs/real/package.json": "{}" });
		reached.link(root.slice(0, -1), "pkgs/real", "junction");
		const answers = [linked, reached].map((repo) => {
			const spy = readerSpy(repo.dir);
			const checkout = new Checkout(repo.dir, spy.fs, { allowedRoots: [root] });
			return [checkout.openAllowedManifest(`${root}package.json`), ...spy.opens];
		});
		expect(answers).toEqual([["unreadable"], ["unreadable"]]);
	});
});

describe("the files of an allowed root that a pinned file leads to", () => {
	const root = `pkgs/zz-${w}/`;

	it("opens a file below an allowed root as spelled, and nothing outside one, installed or of git's", () => {
		const repo = fixture({
			[`${root}src/a.ts`]: "a",
			[`${root}node_modules/x/index.js`]: "x",
			[`pkgs/other-${w}/src/a.ts`]: "a",
			"pkgs/b/src/b.ts": "b",
		});
		const spy = readerSpy(repo.dir);
		const checkout = new Checkout(repo.dir, spy.fs, { allowedRoots: [root] });
		const others = [
			"pkgs/b/src/b.ts",
			`pkgs/other-${w}/src/a.ts`,
			`${root.toUpperCase()}src/a.ts`,
			`${root}../b/src/b.ts`,
			`${root}node_modules/x/index.js`,
			`${root}NODE_MODULES/x/index.js`,
			`${root}.git/config`,
			root,
			root.slice(0, -1),
		];
		expect(others.map((rel) => checkout.openPinned(rel))).toEqual(unreadable(others));
		expect(spy.opens).toEqual([]);
		expect([checkout.openPinned(`${root}src/a.ts`), checkout.readText(`${root}src/a.ts`)]).toEqual([
			"a",
			"unreadable",
		]);
		expect(spy.opens).toEqual(["pkgs/zz-<reserved>/src/a.ts"]);
	});

	it("opens it only as a regular file with one link, below real folders", () => {
		const linked = fixture({ [`${root}src/a.ts`]: "a" });
		linked.hardlink("pkgs/b/copy.ts", `${root}src/a.ts`);
		const reached = fixture({ "pkgs/real/a.ts": "a" });
		reached.link(`${root}src`, "pkgs/real", "junction");
		const answers = [linked, reached].map((repo) => {
			const spy = readerSpy(repo.dir);
			const checkout = new Checkout(repo.dir, spy.fs, { allowedRoots: [root] });
			return [checkout.openPinned(`${root}src/a.ts`), ...spy.opens];
		});
		expect(answers).toEqual([["unreadable"], ["unreadable"]]);
	});
});

describe("real paths and paths outside the checkout", () => {
	it("follows links to where they lead, inside or outside the checkout, from metadata alone", () => {
		const repo = fixture({ "pkgs/b/x.ts": "x" });
		writeFileSync(path.join(repo.outside, "o.txt"), "o");
		repo.link("pkgs/a/in", "pkgs/b", "junction");
		repo.link("pkgs/a/out", repo.outside, "junction");
		const spy = readerSpy(repo.dir);
		const checkout = new Checkout(repo.dir, spy.fs);
		expect(checkout.realpathOf("pkgs/a/in")).toEqual({
			abs: path.join(repo.dir, "pkgs", "b"),
			rel: "pkgs/b",
		});
		expect(checkout.realpathOf("pkgs/a/in/x.ts")).toEqual({
			abs: path.join(repo.dir, "pkgs", "b", "x.ts"),
			rel: "pkgs/b/x.ts",
		});
		expect(checkout.realpathOf("pkgs/a/out")).toEqual({ abs: repo.outside, rel: null });
		expect(checkout.realpathOf("")).toEqual({ abs: repo.dir, rel: "" });
		expect([checkout.realpathOf("pkgs/a/none"), checkout.realpathOf("../x")]).toEqual([
			"missing",
			"unreadable",
		]);
		expect([...spy.opens, ...spy.readdirs]).toEqual([]);
	});

	it("names what lies outside the checkout from lstat, and nothing inside it", () => {
		const repo = fixture({ "pkgs/a/x.ts": "x" });
		writeFileSync(path.join(repo.outside, "o.txt"), "o");
		mkdirSync(path.join(repo.outside, "node_modules"));
		const checkout = new Checkout(repo.dir);
		const paths = [
			path.join(repo.outside, "o.txt"),
			path.join(repo.outside, "node_modules"),
			path.join(repo.outside, "none"),
			path.join(repo.dir, "pkgs"),
			repo.dir,
			"relative/x",
		];
		expect(paths.map((abs) => checkout.kindOutside(abs))).toEqual([
			"file",
			"dir",
			"missing",
			"unreadable",
			"unreadable",
			"unreadable",
		]);
	});
});

describe("fold", () => {
	it("compares paths as each platform does", () => {
		const decomposed = `e${String.fromCharCode(0x301)}`;
		const composed = String.fromCharCode(0xe9);
		expect(fold("C:\\Dev\\Repo/A.ts", "win32")).toBe("c:/dev/repo/a.ts");
		expect(fold(`/Users/A/${decomposed}.ts`, "darwin")).toBe(`/users/a/${composed}.ts`);
		expect(fold("/home/A\\b.ts", "linux")).toBe("/home/A\\b.ts");
		expect(fold("X/Y")).toBe(foldsCase ? "x/y" : "X/Y");
	});

	// Names that only upper-case or normalise to a tool's: a long s, a dotless i and the Kelvin sign.
	const longS = `turbo.j${String.fromCharCode(0x17f)}on`;
	const dotless = `v${String.fromCharCode(0x131)}test.config.ts`;
	const kelvin = `pac${String.fromCharCode(0x212a)}age.json`;

	// fold keeps a name's case on Linux, so a check that knows a file by its name goes by anyCase.
	it("reads a name without case on every platform, Linux among them", () => {
		expect(fold("Cargo.toml", "linux")).toBe("Cargo.toml");
		for (const platform of ["linux", "win32", "darwin"] as const) {
			expect([platform, anyCase("Cargo.toml", platform)]).toEqual([platform, "cargo.toml"]);
			expect([platform, anyCase("TSCONFIG.JSON", platform)]).toEqual([platform, "tsconfig.json"]);
			expect([platform, anyCase(longS, platform)]).toEqual([platform, "turbo.json"]);
			expect([platform, anyCase(dotless, platform)]).toEqual([platform, "vitest.config.ts"]);
			expect([platform, anyCase(kelvin, platform)]).toEqual([platform, "package.json"]);
		}
		expect(anyCase("Rust-Toolchain")).toBe("rust-toolchain");
	});

	// Lower case alone already reads the Kelvin sign as a k.
	it("the same names in a copy whose anyCase lower-cases only", async () => {
		const at = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/safe-fs.ts",
				from: 'return fold(name, platform).normalize("NFC").toUpperCase().toLowerCase();',
				to: "return fold(name, platform).toLowerCase();",
			},
		]);
		const copy = (await import(
			at("tools/verify/lib/safe-fs.ts")
		)) as typeof import("../lib/safe-fs.ts");
		for (const platform of ["linux", "win32", "darwin"] as const) {
			expect([platform, copy.anyCase(longS, platform)]).toEqual([platform, longS]);
			expect([platform, copy.anyCase(dotless, platform)]).toEqual([platform, dotless]);
			expect([platform, copy.anyCase(kelvin, platform)]).toEqual([platform, "package.json"]);
		}
	});

	// The fold(...) call that starts at `at`, up to its closing parenthesis; its arguments start at
	// `from`, after fold?.( or fold's own call( or apply( too.
	function foldCall(source: string, at: number, from = at + "fold(".length): string {
		let end = from;
		for (let depth = 1; depth > 0 && end < source.length; end++) {
			if (source[end] === "(") depth++;
			else if (source[end] === ")") depth--;
		}
		return source.slice(at, end);
	}

	// The rest of the block that `at` stands in, up to the brace that closes it.
	function blockAfter(source: string, at: number): string {
		let depth = 0;
		for (let end = at; end < source.length; end++) {
			if (source[end] === "{") depth++;
			else if (source[end] === "}" && depth-- === 0) return source.slice(at, end);
		}
		return source.slice(at);
	}

	// The names a source binds to literals, by how a folded name meets them: a Set, a Map (by its
	// keys) or an array of string literals, or one built from a string, is asked for it; a string
	// (but a template that computes a part) or a regular expression is compared with it; an object
	// with keys is indexed by it.
	interface Literals {
		readonly collections: Set<string>;
		readonly constants: Set<string>;
		readonly objects: Set<string>;
	}
	function literalNames(source: string): Literals {
		const strings = String.raw`(?:["']|\x60(?![^\x60]*\$\{))`;
		const bound = (shape: string): Set<string> =>
			new Set(
				[
					...source.matchAll(
						new RegExp(
							String.raw`\b(?:const|let)\s+(\w+)\b[^=;]*=\s*(?:Object\.freeze\()?${shape}`,
							"g",
						),
					),
				].map((match) => match[1] ?? ""),
			);
		return {
			collections: bound(
				String.raw`(?:new\s+(?:Set|Map)\b[^(]*\(\s*)?(?:\[\s*\[?\s*["'\x60]|${strings})`,
			),
			constants: bound(String.raw`(?:${strings}|\/(?![/*])|new\s+RegExp\b)`),
			objects: bound(String.raw`\{\s*(?:["'\x60]|\w+\s*[:,}])`),
		};
	}

	// Those a source exports, by the names a source that imports one finds them under.
	function exportedLiterals(source: string): Set<string> {
		const { collections, constants, objects } = literalNames(source);
		const bound = new Set([...collections, ...constants, ...objects]);
		const exported = [...source.matchAll(/\bexport\s+(?:const|let)\s+(\w+)/g)].map((match) => [
			match[1] ?? "",
			match[1] ?? "",
		]);
		for (const [, list = ""] of source.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
			for (const part of list.split(",")) {
				const [name = "", as = name] = part.trim().split(/\s+as\s+/);
				exported.push([name, as]);
			}
		}
		return new Set(exported.filter(([name]) => bound.has(name ?? "")).map(([, as]) => as ?? ""));
	}

	// The names a source imports, statically or from an awaited import(), each with the name its
	// module exports it under.
	function importedNames(source: string): Map<string, string> {
		const names = new Map<string, string>();
		const add = (list: string, rename: RegExp): void => {
			for (const part of list.split(",")) {
				const [name = "", local = name] = part
					.replace(/^\s*type\s+/, "")
					.trim()
					.split(rename);
				if (/^[\w$]+$/.test(local)) names.set(local, name);
			}
		};
		for (const [, clause = ""] of source.matchAll(/\bimport\s+([^;]*?)\s*\bfrom\s*["']/g)) {
			add(/\{([^}]*)\}/.exec(clause)?.[1] ?? "", /\s+as\s+/);
			for (const local of clause.replace(/\{[^}]*\}/, "").match(/[\w$]+/g) ?? []) {
				if (local !== "type" && local !== "as") names.set(local, local);
			}
		}
		for (const [, list = ""] of source.matchAll(
			/\b(?:const|let)\s*\{([^}]*)\}\s*=\s*await\s+import\(/g,
		)) {
			add(list, /\s*:\s*/);
		}
		return names;
	}

	// Every comparison of fold's result with a literal in a source: fold(...) beside == or != and a
	// quote, or a name bound to a string or imported; one of its string methods called with either; a
	// collection of literals asked for it (bound there, or imported under a name `shared` holds, from
	// a source that exports it); a regular expression tested on it; an object of literal keys indexed
	// by it; a switch on it; and a name it is kept in, declared so or assigned later, that meets any
	// of these later in its block.
	function foldedLiterals(source: string, shared: ReadonlySet<string> = new Set()): string[] {
		const found: string[] = [];
		const { collections, constants, objects } = literalNames(source);
		for (const [local, name] of importedNames(source)) {
			constants.add(local);
			if (shared.has(name)) for (const names of [collections, objects]) names.add(local);
		}
		// A quote, or a name that isn't called or looked into; `constant` reads its two groups from `at`.
		const value = `(?:(["'\`])|([\\w$]+)(?![\\w$])(?!\\s*(?:[(.[]|\\?\\.)))`;
		const constant = (match: RegExpMatchArray, at: number): boolean =>
			match[at] !== undefined || constants.has(match[at + 1] ?? "");
		// What asks for `item`: a name, the end of an array of strings, a string or a regular
		// expression written there, or the end of any other expression.
		const asking = (item: string): RegExp =>
			new RegExp(
				`(?:\\b([\\w$]+)|(["'\`]\\s*\\]|["'\`]|\\/[a-z]*)|[)\\]])\\s*\\.\\s*(has|get|includes|indexOf|test|exec)\\(\\s*${item}`,
				"g",
			);
		// A test or an exec asks a pattern, whatever holds it; the other methods ask literals written
		// there or a collection of them.
		const asked = ([, name, written, method]: RegExpMatchArray): boolean =>
			method === "test" ||
			method === "exec" ||
			written !== undefined ||
			collections.has(name ?? "");
		const asker = ([, name, written, method]: RegExpMatchArray): string => {
			if (name !== undefined) return `${name}.${method}`;
			if (written === undefined) return `(...).${method}`;
			if (written.startsWith("/")) return `/.../.${method}`;
			return `${written.endsWith("]") ? "[...]" : '"..."'}.${method}`;
		};
		const next = new RegExp(`^\\s*[!=]==?\\s*${value}`);
		const last = /(?:(["'`])|(?<![\w$.])([\w$]+))\s*[!=]==?\s*$/;
		const method = new RegExp(`^\\s*\\.\\s*(startsWith|endsWith|includes|indexOf)\\(\\s*${value}`);
		for (const match of source.matchAll(/\bfold\(/g)) {
			const call = foldCall(source, match.index);
			const before = source.slice(0, match.index);
			const after = source.slice(match.index + call.length);
			const compared = [next.exec(after), last.exec(before)];
			const called = method.exec(after);
			const lookup = [...before.matchAll(asking("$"))].at(-1);
			const index = /\b([\w$]+)\s*\[\s*$/.exec(before);
			if (compared.some((item) => item !== null && constant(item, 1))) {
				found.push(call);
			} else if (called !== null && constant(called, 2)) {
				found.push(`${call}.${called[1]}`);
			} else if (lookup !== undefined && asked(lookup)) {
				found.push(`${asker(lookup)}(${call})`);
			} else if (index !== null && objects.has(index[1] ?? "")) {
				found.push(`${index[1]}[${call}]`);
			} else if (/\bswitch\s*\(\s*$/.test(before)) {
				found.push(`switch (${call})`);
			}
		}
		const kept = /(?<![\w$.])(?:(const|let)\s+)?([\w$]+)(?:\s*:\s*\w+)?\s*=\s*(?=fold\()/g;
		for (const match of source.matchAll(kept)) {
			const [, keyword, name = ""] = match;
			const start = match.index + match[0].length;
			const call = foldCall(source, start);
			const own = `\\b${name.replaceAll("$", "\\$")}\\b`;
			// An assignment's name is read from its declaration on.
			const declared =
				keyword === undefined
					? [
							...source.slice(0, match.index).matchAll(new RegExp(`\\b(?:let|var)\\s+${own}`, "g")),
						].at(-1)?.index
					: undefined;
			const block = blockAfter(source, declared ?? start + call.length);
			const all = (pattern: string): RegExpMatchArray[] => [
				...block.matchAll(new RegExp(pattern, "g")),
			];
			const met =
				all(`${own}\\s*[!=]==?\\s*${value}`).some((item) => constant(item, 1)) ||
				all(`(?:(["'\`])|(?<![\\w$.])([\\w$]+))\\s*[!=]==?\\s*${own}`).some((item) =>
					constant(item, 1),
				) ||
				all(`${own}\\s*\\.\\s*(?:startsWith|endsWith|includes|indexOf)\\(\\s*${value}`).some(
					(item) => constant(item, 1),
				) ||
				all(`\\bswitch\\s*\\(\\s*${own}\\s*\\)`).length > 0 ||
				[...block.matchAll(asking(`${own}\\s*\\)`))].some(asked) ||
				all(`\\b([\\w$]+)\\s*\\[\\s*${own}\\s*\\]`).some((item) => objects.has(item[1] ?? ""));
			if (met) found.push(`${name} = ${call}`);
		}
		return found;
	}

	// The comparisons that follow the platform on purpose, as the platform opens a name: a read never
	// opens node_modules or .git, tsc's ** never spans a package folder, a reference through
	// node_modules or .git isn't followed, a Cargo glob member through one is refused, and a folder is
	// inside the checkout as the platform compares paths.
	const PLATFORM: Readonly<Record<string, readonly string[]>> = {
		"tools/verify/lib/safe-fs.ts": ["UNWALKED.has(fold(segment))"],
		"tools/verify/lib/discovery.ts": [
			"PACKAGE_FOLDERS.has(fold(name))",
			"UNWALKED.has(fold(name))",
			"UNWALKED.has(fold(name, platform))",
		],
		"tools/verify/lib/references.ts": ["UNFOLLOWED.has(fold(part, platform))"],
		"tools/verify/lib/bootstrap.ts": ["folded = fold(at)"],
	};

	// A host that ignores case can't show that a folded name equals no lower-case literal on Linux,
	// so the sources are read: a name compared with a literal goes through anyCase, or stays as it
	// is written where only that spelling counts.
	it("is compared with no string literal in the sources of the gate and the gated entries", () => {
		// A source that exports sets of names, as listing.ts does, and one it keeps to itself.
		const exporter = exportedLiterals(
			'export const BIOME_CONFIGS: ReadonlySet<string> = new Set([\n\t"biome.json",\n]);\nconst TSCONFIGS = new Set(["tsconfig.json"]);\nconst KEPT = new Set(["x"]);\nexport { TSCONFIGS };\n',
		);
		expect([...exporter]).toEqual(["BIOME_CONFIGS", "TSCONFIGS"]);
		const FLAGGED: readonly (readonly [string, readonly string[]])[] = [
			['if (fold(baseOf(file)) !== "cargo.toml") continue;', ["fold(baseOf(file))"]],
			["return 'mod.rs' === fold(name);", ["fold(name)"]],
			[
				'const name = fold(baseOf(manifest));\nif (name !== "cargo.toml") continue;',
				["name = fold(baseOf(manifest))"],
			],
			['let name = fold(x);\nreturn "node_modules" === name;', ["name = fold(x)"]],
			['const name = fold(x);\nreturn name.startsWith(".pnpmfile.");', ["name = fold(x)"]],
			[
				'const FILES = new Set(["rust-toolchain", "rust-toolchain.toml"]);\nreturn FILES.has(fold(baseOf(file)));',
				["FILES.has(fold(baseOf(file)))"],
			],
			['const NAMES = new Map([["a", 1]]);\nreturn NAMES.get(fold(x));', ["NAMES.get(fold(x))"]],
			['return ["node_modules", ".git"].includes(fold(name));', ["[...].includes(fold(name))"]],
			[
				'const FILES = new Set(["a"]);\nconst name = fold(x);\nreturn FILES.has(name);',
				["name = fold(x)"],
			],
			['return fold(name).startsWith(".pnpmfile.");', ["fold(name).startsWith"]],
			['return fold(name).endsWith(".json");', ["fold(name).endsWith"]],
			[
				'import { BIOME_CONFIGS } from "./listing.ts";\nreturn BIOME_CONFIGS.has(fold(baseOf(rel)));',
				["BIOME_CONFIGS.has(fold(baseOf(rel)))"],
			],
			[
				'import { type Kind, TSCONFIGS as NAMES } from "./listing.ts";\nconst name = fold(baseOf(rel));\nreturn NAMES.has(name);',
				["name = fold(baseOf(rel))"],
			],
			[
				'const { BIOME_CONFIGS: CONFIGS } = await import("./lib/listing.ts");\nreturn CONFIGS.has(fold(x));',
				["CONFIGS.has(fold(x))"],
			],
			['const MANIFEST = "package.json";\nreturn fold(dir) === MANIFEST;', ["fold(dir)"]],
			['import { LOCKFILE } from "./listing.ts";\nreturn LOCKFILE !== fold(name);', ["fold(name)"]],
			[
				'const PREFIX = ".pnpmfile.";\nreturn fold(name).startsWith(PREFIX);',
				["fold(name).startsWith"],
			],
			[
				'import { MANIFEST } from "./hooks.ts";\nconst name = fold(x);\nreturn MANIFEST === name;',
				["name = fold(x)"],
			],
			["return /^tsconfig.*\\.json$/.test(fold(name));", ["/.../.test(fold(name))"]],
			["return /^biome\\.jsonc?$/i.test(fold(name));", ["/.../.test(fold(name))"]],
			[
				'import { RUNNER_CONFIG } from "../reserved-tripwire.ts";\nreturn RUNNER_CONFIG.test(fold(name));',
				["RUNNER_CONFIG.test(fold(name))"],
			],
			["return new RegExp(pattern).exec(fold(name)) !== null;", ["(...).exec(fold(name))"]],
			['switch (fold(name)) {\n\tcase "cargo.toml":\n\t\treturn true;\n}', ["switch (fold(name))"]],
			['return ["node_modules", ".git"].indexOf(fold(name)) >= 0;', ["[...].indexOf(fold(name))"]],
			['return "cargo.toml cargo.lock".includes(fold(name));', ['"...".includes(fold(name))']],
			[
				'const KINDS = { "cargo.toml": "cargo", "cargo.lock": "lock" };\nreturn KINDS[fold(name)];',
				["KINDS[fold(name)]"],
			],
			[
				"const KINDS = { cargo: 1 };\nconst name = fold(x);\nreturn KINDS[name];",
				["name = fold(x)"],
			],
			[
				'let name: string;\nif (x) {\n\tname = fold(y);\n}\nreturn name === "cargo.toml";',
				["name = fold(y)"],
			],
			[
				'const NAMES = new Set("cargo.toml cargo.lock".split(" "));\nreturn NAMES.has(fold(name));',
				["NAMES.has(fold(name))"],
			],
		];
		for (const [source, found] of FLAGGED)
			expect([source, foldedLiterals(source, exporter)]).toEqual([source, found]);
		const PASSED = [
			"fold(a) === fold(b) && listed.has(fold(rel))",
			"const key = fold(rel);\nreturn seen.has(key) || key === other;",
			"const seen = new Set(paths.map((rel) => fold(rel)));\nreturn seen.has(fold(x));",
			"return fold(rel).startsWith(fold(root));",
			'function a() {\n\tconst name = fold(x);\n\treturn seen.has(name);\n}\nfunction b(name: string) {\n\treturn name === "x";\n}',
			'import { KEPT, listed } from "./listing.ts";\nreturn KEPT.has(fold(x)) || listed.has(fold(rel));',
			'import { fold } from "./safe-fs.ts";\nreturn fold(a) === fold(b) || item.name === fold(c);',
			"const key = fold(rel);\nreturn rows.find((row) => fold(row.dir) === key) ?? null;",
			"const counts = {};\nreturn counts[fold(rel)];",
			"const folders = new Map();\nreturn folders.has(fold(x));\nfunction f() {\n\tconst folders = { root: [] };\n}",
			"let name = fold(x);\nname = other;\nreturn seen.has(name);",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: the sample is module text with a template.
			"const key = fold(base);\nreturn fold(rel) !== key;\nconst other = () => {\n\tconst key = `${i}:${j}`;\n};",
		];
		for (const source of PASSED) {
			expect([source, foldedLiterals(source, exporter)]).toEqual([source, []]);
		}
		const lib = ["safe-fs", "references", "discovery", "listing", "gate", "hooks", "bootstrap"];
		const entries = ["gate", "preinstall", "turbo", "verify", "m0-prefetch", "reserved-proof"];
		const sources = [
			...lib.map((name) => `tools/verify/lib/${name}.ts`),
			...entries.map((name) => `tools/verify/${name}.ts`),
			"spikes/kit/run.ts",
		];
		const read = (file: string): string => readFileSync(path.join(ownRepo, file), "utf8");
		// What the checked sources and the other modules the gate loads export: the tree rules' sets
		// of manifest fields among them.
		const loaded = [
			"reserved-tests.ts",
			"tools/verify/reserved-tripwire.ts",
			...readdirSync(path.join(ownRepo, "tools", "verify", "lib"))
				.filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
				.map((name) => `tools/verify/lib/${name}`),
		];
		const exported = new Set(
			[...new Set([...sources, ...loaded])].flatMap((file) => [...exportedLiterals(read(file))]),
		);
		expect([...exported]).toEqual(
			expect.arrayContaining(["BIOME_CONFIGS", "TSCONFIGS", "ENTRY_FIELDS", "DEPENDENCY_FIELDS"]),
		);
		for (const file of sources) {
			expect([file, foldedLiterals(read(file), exported)]).toEqual([file, PLATFORM[file] ?? []]);
		}
	});

	// A source's tokens, each at its offset: names, numbers, strings (a template without a
	// substitution among them), a template's parts around its substitutions, regular expressions,
	// comments and punctuation.
	interface Token {
		readonly kind: "name" | "number" | "string" | "template" | "regex" | "comment" | "punct";
		readonly text: string;
		readonly at: number;
	}
	const PUNCTUATORS =
		">>>= ... === !== **= <<= >>= >>> &&= ||= ??= => == != <= >= && || ?? ?. ++ -- += -= *= /= %= &= |= ^= ** << >>".split(
			" ",
		);
	// The words after which a slash starts a regular expression, not a division, as lib/imports.ts
	// reads them, with of in a for head's own parentheses and a label after break or continue on
	// their line.
	const BEFORE_REGEX = new Set([
		..."return typeof instanceof in new delete void throw".split(" "),
		..."case do else yield await default extends".split(" "),
		..."debugger break continue".split(" "),
	]);
	// The line terminators: LF, CR, U+2028 and U+2029.
	const LINE_ENDS = ["\n", "\r", String.fromCharCode(0x2028), String.fromCharCode(0x2029)];
	const UNSETTLED = "a slash that may start a regular expression or divide";
	const opens = (token: Token): boolean =>
		(token.kind === "punct" && "([{".includes(token.text)) ||
		(token.kind === "template" && token.text.endsWith("${"));
	const closes = (token: Token): boolean =>
		(token.kind === "punct" && ")]}".includes(token.text)) ||
		(token.kind === "template" && token.text.startsWith("}"));

	function tokenize(source: string): Token[] {
		const list: Token[] = [];
		// The brackets, braces and template parts still open.
		const open: Token[] = [];
		// The tokens but comments, whether a line terminator or a comment that holds one stands before
		// each, and whether one stands before the next.
		const code: Token[] = [];
		const broken: boolean[] = [];
		let line = false;
		// The parentheses that open a for head, and each of in one's own parentheses.
		const loops = new Set<Token>();
		const heads = new Set<Token>();
		const add = (kind: Token["kind"], at: number, end: number): number => {
			const token: Token = { kind, text: source.slice(at, end), at };
			list.push(token);
			if (kind === "comment") {
				if (LINE_ENDS.some((item) => token.text.includes(item))) line = true;
				return end;
			}
			const last = code.at(-1);
			const keyword = last?.kind === "name" && !member(code.length - 1) ? last.text : "";
			const awaited = keyword === "await" && code.at(-2)?.text === "for";
			if (token.text === "(" && (keyword === "for" || awaited)) loops.add(token);
			const inLoop = open.at(-1);
			if (kind === "name" && token.text === "of" && inLoop !== undefined && loops.has(inLoop)) {
				heads.add(token);
			}
			code.push(token);
			broken.push(line);
			line = false;
			if (closes(token)) open.pop();
			if (opens(token)) open.push(token);
			return end;
		};
		const scan = (pattern: RegExp, at: number): number => {
			pattern.lastIndex = at;
			return pattern.test(source) ? pattern.lastIndex : at + 1;
		};
		// The end of a quoted string, of a template's part (after a backtick or a substitution's
		// brace, up to its next substitution or its end), and of a regular expression and its flags.
		const quoted = (at: number, quote: string): number => {
			let end = at + 1;
			while (end < source.length && source[end] !== quote && source[end] !== "\n") {
				end += source[end] === "\\" ? 2 : 1;
			}
			return end + 1;
		};
		const part = (at: number): number => {
			for (let end = at; end < source.length; end++) {
				if (source[end] === "\\") end++;
				else if (source[end] === "`") return end + 1;
				else if (source.startsWith("${", end)) return end + 2;
			}
			return source.length;
		};
		const pattern = (at: number): number => {
			let end = at + 1;
			let inClass = false;
			while (end < source.length && source[end] !== "\n" && (source[end] !== "/" || inClass)) {
				if (source[end] === "\\") end++;
				else if (source[end] === "[") inClass = true;
				else if (source[end] === "]") inClass = false;
				end++;
			}
			return scan(/[a-z]*/iy, end + 1);
		};
		// Whether code[index] is a name after a . or a #: a member's, which no word makes a keyword.
		const member = (index: number): boolean =>
			[".", "?.", "#"].includes(code[index - 1]?.text ?? "");
		// Whether code[index] ends a value, as lib/imports.ts's endsValue reads it: a number, a string, a
		// regular expression or a template's end; a name but the words above (of in a for head's own
		// parentheses alone) or a label after break or continue on their line, a member's any name; a )
		// or a ]; and a !, ++ or -- on the line of a value before it.
		const ends = (index: number): boolean => {
			const token = code[index];
			if (token === undefined) return false;
			if (token.kind === "name") {
				if (member(index)) return true;
				const before = code[index - 1];
				const jump = before?.kind === "name" && ["break", "continue"].includes(before.text);
				if (jump && broken[index] === false) return false;
				return !BEFORE_REGEX.has(token.text) && !heads.has(token);
			}
			if (token.kind === "template") return token.text.endsWith("`");
			if (token.kind !== "punct" || token.text === ")" || token.text === "]") return true;
			return ["!", "++", "--"].includes(token.text) && broken[index] === false && ends(index - 1);
		};
		// Whether code[index] may end a value or a type, as lib/imports.ts's mayEndValue reads it: a
		// token ends takes; a }, ), ++ or --; or yield, await or void, which may be names or end a type.
		const mayEnd = (index: number): boolean => {
			const token = code[index];
			if (token === undefined) return false;
			if (ends(index)) return true;
			if (token.kind === "punct") return ["}", ")", "++", "--"].includes(token.text);
			return token.kind === "name" && ["yield", "await", "void"].includes(token.text);
		};
		// Whether a slash here starts a regular expression: where the token before it ends no value, but
		// after a }, where this reading takes it as a division.
		const regexFirst = (): boolean => {
			const index = code.length - 1;
			return !(code[index]?.kind === "punct" && code[index]?.text === "}") && !ends(index);
		};
		// Whether a regular expression that compiles could be read from the slash at `from`: one that
		// ends on its line, with a pattern and flags that compile.
		const compiles = (from: number): boolean => {
			let inClass = false;
			for (let end = from + 1; end < source.length; end++) {
				const char = source[end] ?? "";
				if (LINE_ENDS.includes(char)) return false;
				if (char === "\\") {
					if (LINE_ENDS.includes(source[end + 1] ?? "")) return false;
					end++;
				} else if (char === "[") inClass = true;
				else if (char === "]") inClass = false;
				else if (char === "/" && !inClass) {
					try {
						new RegExp(
							source.slice(from + 1, end),
							source.slice(end + 1, scan(/[A-Za-z]*/y, end + 1)),
						);
						return true;
					} catch {
						return false;
					}
				}
			}
			return false;
		};
		// Whether the slash at `from` can't be settled from the token before it, as lib/imports.ts
		// refuses one or reads it both ways: after a }, ), ], ++ or --, or after yield, await or void
		// that is no member's name, each alone or with a run of ! on their line; or after a token that
		// may end a value or a type, with a line terminator between them. Such a slash, read here as a
		// regular expression or one from which one that compiles could be read, stops the reading.
		const unsettled = (from: number): boolean => {
			const index = code.length - 1;
			let bang = index;
			while (code[bang]?.kind === "punct" && code[bang]?.text === "!" && broken[bang] === false)
				bang--;
			const closing = code[bang];
			const after =
				(closing?.kind === "punct" && [")", "]", "}", "++", "--"].includes(closing.text)) ||
				(closing?.kind === "name" &&
					["yield", "await", "void"].includes(closing.text) &&
					!member(bang)) ||
				(line && mayEnd(index));
			return after && (regexFirst() || compiles(from));
		};
		let at = 0;
		while (at < source.length) {
			const char = source[at] ?? "";
			if (/\s/.test(char)) {
				if (LINE_ENDS.includes(char)) line = true;
				at++;
			} else if (source.startsWith("//", at)) {
				let end = at;
				while (end < source.length && !LINE_ENDS.includes(source[end] ?? "")) end++;
				at = add("comment", at, end);
			} else if (source.startsWith("/*", at)) {
				const end = source.indexOf("*/", at + 2);
				at = add("comment", at, end < 0 ? source.length : end + 2);
			} else if (char === "'" || char === '"') at = add("string", at, quoted(at, char));
			else if (char === "`" || (char === "}" && open.at(-1)?.kind === "template")) {
				const end = part(at + 1);
				const substitutes = source.startsWith("${", end - 2);
				at = add(char === "`" && !substitutes ? "string" : "template", at, end);
			} else if (char === "/" && unsettled(at)) throw new Error(`${UNSETTLED}, at ${at}`);
			else if (char === "/" && regexFirst()) at = add("regex", at, pattern(at));
			else if (/\d/.test(char)) at = add("number", at, scan(/\d[\w.]*/y, at));
			else if (/[A-Za-z_$]/.test(char)) at = add("name", at, scan(/[A-Za-z_$][\w$]*/y, at));
			else {
				const punct = PUNCTUATORS.find((item) => source.startsWith(item, at)) ?? char;
				at = add("punct", at, at + punct.length);
			}
		}
		return list;
	}

	// For each token, the index of the bracket, brace or template part it stands in (-1 at the top),
	// and for each of those, the index of the token that closes it.
	interface Levels {
		readonly parent: readonly number[];
		readonly shut: ReadonlyMap<number, number>;
	}
	function levels(code: readonly Token[]): Levels {
		const parent: number[] = [];
		const shut = new Map<number, number>();
		const open: number[] = [];
		for (const [index, token] of code.entries()) {
			if (closes(token)) shut.set(open.pop() ?? -1, index);
			parent.push(open.at(-1) ?? -1);
			if (opens(token)) open.push(index);
		}
		return { parent, shut };
	}

	const ASKING = new Set(["has", "get", "includes", "indexOf"]);
	// What a value stops at, beside it in the brackets it stands in: a statement's end, an arrow, an
	// assignment, a function or a class.
	const STOPS = new Set(
		"; => = += -= *= /= %= **= <<= >>= >>>= &= |= ^= &&= ||= ??= function class".split(" "),
	);
	const passes = (token: Token): boolean => token.kind !== "comment" && !STOPS.has(token.text);
	// The words after which a parenthesis calls nothing, and those after which it holds no value.
	const UNCALLED = new Set(
		"if for while switch catch with return typeof void await delete throw yield in of case else do instanceof new function".split(
			" ",
		),
	);
	const VALUELESS = new Set(["if", "for", "while", "switch", "catch", "with", "function"]);
	// The statements with a head in parentheses, which no bracket after it indexes.
	const HEADS = new Set(["if", "while", "for", "with", "switch"]);
	// Whether a token ends an expression, so that a bracket after it indexes and a parenthesis calls.
	const ending = (token: Token | undefined): boolean =>
		token !== undefined &&
		(token.kind === "number" ||
			token.kind === "string" ||
			token.kind === "regex" ||
			(token.kind === "name" && !UNCALLED.has(token.text)) ||
			(token.kind === "template" && token.text.endsWith("`")) ||
			(token.kind === "punct" && (token.text === ")" || token.text === "]")));

	// The member step that ends at `end`, .name or ?.name, or a quoted name in brackets with ?. or
	// without: the name, and the step's first token.
	function stepAt(
		code: readonly Token[],
		end: number,
	): { readonly name: string; readonly start: number } | null {
		const token = code[end];
		const before = code[end - 1];
		if (token?.kind === "name" && (before?.text === "." || before?.text === "?.")) {
			return { name: token.text, start: end - 1 };
		}
		if (token?.text !== "]" || before?.kind !== "string" || code[end - 2]?.text !== "[")
			return null;
		if (code[end - 3]?.text === "?.") return { name: before.text.slice(1, -1), start: end - 3 };
		return ending(code[end - 3]) ? { name: before.text.slice(1, -1), start: end - 2 } : null;
	}

	// The lookup the call whose parenthesis is at `open` makes: has, get, includes or indexOf called,
	// its key the first argument, or through call, the second, or apply, the first item of the array
	// that is the second; or through Reflect.apply on one, the first item of the array that is the
	// third. With the receiver's last token and the first token of the member steps.
	interface Lookup {
		readonly key: number;
		readonly array: boolean;
		readonly receiver: number;
		readonly start: number;
	}
	function lookupAt(code: readonly Token[], { parent, shut }: Levels, open: number): Lookup | null {
		const step = stepAt(code, code[open - 1]?.text === "?." ? open - 2 : open - 1);
		if (step === null) return null;
		if (ASKING.has(step.name)) {
			return { key: 0, array: false, receiver: step.start - 1, start: step.start };
		}
		if (step.name !== "call" && step.name !== "apply") return null;
		const method = stepAt(code, step.start - 1);
		if (method !== null && ASKING.has(method.name)) {
			const array = step.name === "apply";
			return { key: 1, array, receiver: method.start - 1, start: method.start };
		}
		const end = shut.get(open) ?? code.length;
		let comma = open + 1;
		while (comma < end && !(parent[comma] === open && code[comma]?.text === ",")) comma++;
		const target = stepAt(code, comma - 1);
		const reflected = target !== null && target.start > open && ASKING.has(target.name);
		if (step.name === "apply" && code[step.start - 1]?.text === "Reflect" && reflected) {
			return { key: 2, array: true, receiver: step.start - 1, start: step.start };
		}
		return null;
	}

	// Where the array whose bracket is at `open` is read by an index right after it, [i] or ?.[i]:
	// the index's closing bracket, or -1.
	function readAt(code: readonly Token[], { shut }: Levels, open: number): number {
		const close = shut.get(open) ?? code.length;
		const index = code[close + 1]?.text === "?." ? close + 2 : close + 1;
		return code[index]?.text === "[" ? (shut.get(index) ?? -1) : -1;
	}

	// How many indexes read the array whose bracket is at `open`, one after another right after it.
	function readsAt(code: readonly Token[], { shut }: Levels, open: number): number {
		let reads = 0;
		for (let end = shut.get(open) ?? code.length; ; reads++) {
			const index = code[end + 1]?.text === "?." ? end + 2 : end + 1;
			if (code[index]?.text !== "[") return reads;
			end = shut.get(index) ?? code.length;
		}
	}

	// The lookup whose key is the value of the fold(...) call at `at`: walked out to through
	// parentheses, a wrapping call, a conditional, a spread, a template or an array read by an index,
	// and through the array apply or Reflect.apply takes; null where the value meets anything else
	// first or isn't the key.
	function askedAt(code: readonly Token[], levelled: Levels, at: number): Lookup | null {
		const { parent } = levelled;
		let child = at;
		// The item of an array the value stands in, and whether that array is spread. While an item is
		// kept: where it is an array literal, its own item that holds the value, and whether an index
		// gave the value, so that another index may read fold's own value out of it, or for apply the
		// array literal whose first item holds that value. `positions` keeps every level: the item
		// positions from the array the walk stands at down to the value, one for each array literal
		// on the way.
		let item: number | null = null;
		let spread = false;
		let held: number | null = null;
		let again = false;
		let positions: number[] = [];
		for (;;) {
			const open = parent[child] ?? -1;
			const token = code[open];
			if (token === undefined) return null;
			const level = code
				.slice(open + 1, child)
				.filter((_, index) => parent[open + 1 + index] === open);
			if (!level.every(passes)) return null;
			const position = level.filter((entry) => entry.text === ",").length;
			const before = code[open - 1];
			if (token.kind === "template") {
				item = null;
				positions = [];
			} else if (token.text === "[") {
				if (ending(before) || before?.text === "?.") return null;
				// An index reads one of the array's items, maybe this one. Where this one is an array
				// literal, the read may give that array, whose item stays for apply, or where it is
				// spread, the item of it that holds the value, whose own item does; and another index
				// may read fold's own value out of either for a direct key.
				const read = readAt(code, levelled, open) >= 0;
				const inner = code[child]?.text === "[";
				const spreads = inner && code[child - 1]?.text === "...";
				if (!read) {
					held = !inner ? null : spreads ? held : item;
					item = position;
				} else if (spreads) {
					item = held;
					held = null;
				} else if (!inner) {
					item = null;
					held = null;
				}
				// A spread inner array's items take this array's positions from its own; each index read
				// after this array takes the first position off.
				const [head = 0, ...rest] = positions;
				positions = spreads ? [position + head, ...rest] : [position, ...positions];
				positions = positions.slice(readsAt(code, levelled, open));
				again = read;
				spread = before?.text === "...";
			} else if (token.text === "(") {
				if (VALUELESS.has(before?.text ?? "") || code[open - 2]?.text === "function") return null;
				const called = ending(before) || before?.text === "?.";
				const lookup = called ? lookupAt(code, levelled, open) : null;
				if (lookup !== null) {
					const direct = item === null ? position : spread ? position + item : -1;
					const key = lookup.array ? (item === 0 && !spread ? position : -1) : direct;
					const reread = again && !lookup.array && position === lookup.key;
					const unwrapped = again && held === 0 && !spread && position === lookup.key;
					// After every read, fold's value is the first item of the array apply takes.
					const first = positions.length === 1 && positions[0] === 0;
					const deep = lookup.array && first && !spread && position === lookup.key;
					return key === lookup.key || reread || unwrapped || deep ? lookup : null;
				}
				item = null;
				positions = [];
			} else return null;
			child = open;
		}
	}

	// The receiver's name, or what its expression ends with.
	function receiverOf(code: readonly Token[], at: number): string {
		const token = code[at];
		if (token?.kind === "name") return token.text;
		if (token?.text === "]" && code[at - 1]?.kind === "string") return "[...]";
		if (token?.kind === "string" || token?.kind === "regex" || token?.kind === "template") {
			return '"..."';
		}
		return "(...)";
	}

	// The parenthesis that opens the arguments of fold called by the name at `at`: fold(, fold?.(,
	// or fold's own call( or apply(, whose value is fold's result too; -1 where fold isn't called so.
	function foldOpen(code: readonly Token[], at: number): number {
		if (code[at]?.kind !== "name" || code[at]?.text !== "fold") return -1;
		if (code[at + 1]?.text === "(") return at + 1;
		if (code[at + 1]?.text === "?." && code[at + 2]?.text === "(") return at + 2;
		const own = code[at + 2]?.text === "call" || code[at + 2]?.text === "apply";
		return code[at + 1]?.text === "." && own && code[at + 3]?.text === "(" ? at + 3 : -1;
	}

	// Every fold(...) result a source asks a collection for through has, get, includes or indexOf,
	// whatever the receiver and however the method is reached (through ?., by a quoted name in
	// brackets, through call or apply, or through Reflect.apply), wherever the result stands in the
	// key (in parentheses, a wrapping call, a conditional, a spread, a template or an array read by an
	// index), and fold called as fold(...), fold?.(...) or through its own call or apply, comments
	// skipped: the receiver, then the call as written up to fold, blanks dropped, the fold call, and
	// what closes the brackets opened on the way, the indexes that read an array after it.
	function foldLookups(source: string): string[] {
		const code = tokenize(source).filter((token) => token.kind !== "comment");
		const levelled = levels(code);
		const found: string[] = [];
		// What closes the bracket at `index`, and each index that reads the array there in a row.
		const closer = (index: number): string => {
			const text = code[index]?.text;
			if (text !== "[") return text === "(" ? ")" : "}";
			let end = readAt(code, levelled, index);
			if (end < 0) return "]";
			for (;;) {
				const next = code[end + 1]?.text === "?." ? end + 2 : end + 1;
				const read = code[next]?.text === "[" ? (levelled.shut.get(next) ?? -1) : -1;
				if (read < 0) break;
				end = read;
			}
			const indexed = code.slice(levelled.shut.get(index) ?? code.length, end + 1);
			return indexed.map((part) => part.text).join("");
		};
		for (const [at, token] of code.entries()) {
			const open = foldOpen(code, at);
			if (open < 0) continue;
			const lookup = askedAt(code, levelled, at);
			if (lookup === null) continue;
			const shut: string[] = [];
			for (let index = lookup.start; index < at; index++) {
				const item = code[index];
				if (item === undefined) continue;
				if (item.kind === "template") {
					if (item.text.startsWith("}")) shut.pop();
					else shut.push("`");
					if (item.text.endsWith("${")) shut.push("}");
					else shut.pop();
				} else if (opens(item)) shut.push(closer(index));
				else if (closes(item)) shut.pop();
			}
			const written = code
				.slice(lookup.start, at)
				.map((item) => item.text)
				.join("")
				.replace(/\s+/g, "")
				.replaceAll(",", ", ");
			const call = foldCall(source, token.at, (code[open]?.at ?? token.at) + 1);
			found.push(`${receiverOf(code, lookup.receiver)}${written}${call}${shut.reverse().join("")}`);
		}
		return found;
	}

	// Every has, get, includes or indexOf method a source binds, takes out of an object by
	// destructuring, or keeps as a reference it doesn't call at once, through which a lookup goes
	// under another name: the bound method as written up to bind, the destructured name in braces,
	// or the kept method as written.
	function boundLookups(source: string): string[] {
		const code = tokenize(source).filter((token) => token.kind !== "comment");
		const { parent, shut } = levels(code);
		const found: string[] = [];
		const after = (open: number): string => code[(shut.get(open) ?? code.length) + 1]?.text ?? "";
		const opener = new Map([...shut].map(([open, close]) => [close, open]));
		// The word before the parenthesis at `open`, "for" in `for await (`, and "" at any other token.
		const headOf = (open: number): string => {
			if (code[open]?.text !== "(") return "";
			const word = code[open - 1]?.text ?? "";
			return word === "await" && code[open - 2]?.text === "for" ? "for" : word;
		};
		// Whether the token at `at` ends a value, so that a bracket after it indexes: a parenthesis
		// that closes the head of if, while, for, with or switch doesn't.
		const value = (at: number): boolean =>
			ending(code[at]) && !HEADS.has(headOf(opener.get(at) ?? -1));
		// The braces and brackets that start a pattern, each met before those inside it.
		const patterns = new Set<number>();
		// Whether the brace or bracket at `open`, inside the pattern that opens at `outer`, is a key's
		// value there or one of its items.
		const nested = (outer: number, open: number): boolean => {
			const before = code[open - 1]?.text ?? "";
			if (code[outer]?.text === "{") return before === ":";
			return before === "[" || before === "," || before === "...";
		};
		// Whether the brace or bracket at `open` starts a pattern: after const, let or var, before an
		// assignment, first in a for head before of or in, or as a parameter, in parentheses that an
		// arrow, a return type or a body follows; and at any depth as a key's value or an item inside
		// one. A bracket after a value indexes it.
		const destructures = (open: number): boolean => {
			if (["const", "let", "var"].includes(code[open - 1]?.text ?? "")) return true;
			if (code[open]?.text === "[" && (value(open - 1) || code[open - 1]?.text === "?.")) {
				return false;
			}
			if (after(open) === "=") return true;
			if (headOf(open - 1) === "for" && ["of", "in"].includes(after(open))) return true;
			const outer = parent[open] ?? -1;
			if (patterns.has(outer)) return nested(outer, open);
			return code[outer]?.text === "(" && ["=>", ":", "{"].includes(after(outer));
		};
		// Whether the token at `at` is followed by a call's parenthesis, after ?. or not.
		const calls = (at: number): boolean =>
			code[at + 1]?.text === "(" || (code[at + 1]?.text === "?." && code[at + 2]?.text === "(");
		// Whether the method whose step ends at `at` is called at once, by itself or through call or
		// apply, or bound, which the bind listing gives.
		const used = (at: number): boolean => {
			if (calls(at)) return true;
			for (const end of [at + 2, at + 3, at + 4]) {
				const next = stepAt(code, end);
				if (next === null || next.start !== at + 1) continue;
				if (next.name === "bind") return true;
				return (next.name === "call" || next.name === "apply") && calls(end);
			}
			return false;
		};
		for (const [at, token] of code.entries()) {
			const bind = stepAt(code, at);
			const method = bind?.name === "bind" ? stepAt(code, bind.start - 1) : null;
			if (method !== null && ASKING.has(method.name)) {
				const written = code.slice(method.start, at + 1).map((item) => item.text);
				found.push(`${receiverOf(code, method.start - 1)}${written.join("")}`);
			}
			const kept = stepAt(code, at);
			if (kept !== null && ASKING.has(kept.name) && !used(at)) {
				const written = code.slice(kept.start, at + 1).map((item) => item.text);
				found.push(`${receiverOf(code, kept.start - 1)}${written.join("")}`);
			}
			if (token.kind !== "punct" || (token.text !== "{" && token.text !== "[") || !destructures(at))
				continue;
			patterns.add(at);
			if (token.text === "[") continue;
			const end = shut.get(at) ?? code.length;
			for (let index = at + 1; index < end; index++) {
				const key = code[index];
				if (parent[index] !== at || key === undefined) continue;
				const name = key.kind === "string" ? key.text.slice(1, -1) : key.text;
				const first = code[index - 1]?.text === "{" || code[index - 1]?.text === ",";
				const next = code[index + 1]?.text ?? "";
				const named = key.kind === "name" ? [",", "}", ":", "="].includes(next) : next === ":";
				if ((key.kind === "name" || key.kind === "string") && first && named && ASKING.has(name)) {
					found.push(`{ ${name} }`);
				}
				// A computed key that holds one string names that key.
				const quoted = code[index + 1];
				if (key.text === "[" && quoted?.kind === "string" && code[index + 2]?.text === "]") {
					const computed = quoted.text.slice(1, -1);
					if (code[index + 3]?.text === ":" && ASKING.has(computed)) found.push(`{ ${computed} }`);
				}
			}
		}
		return found;
	}

	// The lookups of fold's result in the checked sources, by file and text, each read: every one
	// asks a collection keyed by folded paths or names, so it never meets a literal (PLATFORM's ask
	// literal sets on purpose). A lookup this list doesn't hold fails until it is read and listed.
	const LOOKUPS: Readonly<Record<string, readonly string[]>> = {
		"tools/verify/lib/bootstrap.ts": [
			'names.get(fold(segments.at(-1) ?? ""))',
			"listed.has(fold(rel))",
		],
		"tools/verify/lib/discovery.ts": [
			"pruned.has(fold(at))",
			"packages.has(fold(rel))",
			"own.has(fold(dirOf(rel)))",
			"own.has(fold(dirOf(rel)))",
			"held.has(fold(dirOf(rel)))",
			"held.has(fold(dirOf(rel)))",
			"refused.has(fold(rel))",
		],
		"tools/verify/lib/gate.ts": [
			// tool-configs' counted: the paths its own rows and scan-vitest count, by their folded paths.
			"counted.has(fold(rel))",
			"counted.has(fold(rel))",
			"folded.has(fold(rel))",
			"indexed.has(fold(rel))",
			"seen.has(fold(rel))",
		],
		"tools/verify/lib/listing.ts": [
			"listed.has(fold(rel))",
			"listed.has(fold(rel))",
			"dirs.has(fold(dir))",
			"folders.has(fold(folder))",
			// envFolders' found holds each folder once, keyed by its folded path.
			"found.has(fold(folder))",
			"own.has(fold(dir))",
			"own.has(fold(folder))",
			"listings.get(fold(folder))",
			"seen.has(fold(folder))",
			"folders.has(fold(key))",
			'folders.get(fold(parts.join("/")))',
		],
		"tools/verify/lib/references.ts": [
			// scriptFolders' folded: the folders a script's command may run in, by their folded paths.
			"folded.has(fold(rel, input.platform))",
		],
		"tools/verify/lib/safe-fs.ts": ["links.get(fold(name))", "folded.has(fold(name))"],
	};

	it("is asked of a collection only where the reviewed list holds that lookup, in the sources of the gate and the gated entries", () => {
		const ASKED: readonly (readonly [string, readonly string[]])[] = [
			["return seen.has(fold(x));", ["seen.has(fold(x))"]],
			["return byKey.get(fold(rel)) ?? null;", ["byKey.get(fold(rel))"]],
			["return listing.links.get(fold(name)) === true;", ["links.get(fold(name))"]],
			["return this.names().includes(fold(name));", ["(...).includes(fold(name))"]],
			['return ["a", "b"].indexOf(fold(name)) >= 0;', ["[...].indexOf(fold(name))"]],
			["return seen?.has(fold(x));", ["seen?.has(fold(x))"]],
			['return byKey["get"](fold(rel));', ['byKey["get"](fold(rel))']],
			["return names?.[`includes`]?.(fold(name));", ["names?.[`includes`]?.(fold(name))"]],
			["return seen.has.call(seen, fold(x));", ["seen.has.call(seen, fold(x))"]],
			[
				"return names.indexOf.apply(names, [fold(x)]) >= 0;",
				["names.indexOf.apply(names, [fold(x)])"],
			],
			['return seen["has"]?.["call"](seen, fold(x));', ['seen["has"]?.["call"](seen, fold(x))']],
			['void own.has(/* folded */ fold("slip"));', ['own.has(fold("slip"))']],
			['void own.has(String(fold("slip")));', ['own.has(String(fold("slip")))']],
			[
				'void own.has(input.files.length > 0 ? fold("slip") : "");',
				['own.has(input.files.length>0?fold("slip"))'],
			],
			['void own.has(...[fold("slip")]);', ['own.has(...[fold("slip")])']],
			// biome-ignore lint/suspicious/noTemplateCurlyInString: the sample is module text with a template.
			['void own.has(`${fold("slip")}`);', ['own.has(`${fold("slip")}`)']],
			['void own.has((fold("slip")));', ['own.has((fold("slip")))']],
			[
				'void Reflect.apply(own.has, own, [fold("slip")]);',
				['Reflect.apply(own.has, own, [fold("slip")])'],
			],
			['void own.has(fold?.("slip"));', ['own.has(fold?.("slip"))']],
			['void own.has(fold.call(undefined, "slip"));', ['own.has(fold.call(undefined, "slip"))']],
			[
				'void own.has(fold.apply(undefined, ["slip"]));',
				['own.has(fold.apply(undefined, ["slip"]))'],
			],
			['void own.has([fold("slip")][0]);', ['own.has([fold("slip")][0])']],
			[
				'void seen.has.call(seen, [fold("slip")]?.[0]);',
				['seen.has.call(seen, [fold("slip")]?.[0])'],
			],
			[
				'void own.has.apply(own, [[fold("slip")]][0]);',
				['own.has.apply(own, [[fold("slip")]][0])'],
			],
			['void own.has([...[fold("slip")]][0]);', ['own.has([...[fold("slip")]][0])']],
			['void own.has([[fold("slip")]][0][0]);', ['own.has([[fold("slip")]][0][0])']],
			[
				'void own.has.call(own, [[fold("slip")]][0][0]), own.has([[fold("slip")], a]?.[0]?.[0]);',
				['own.has.call(own, [[fold("slip")]][0][0])', 'own.has([[fold("slip")]]?.[0]?.[0])'],
			],
			[
				'void own.has.apply(own, [...[[fold("slip")]]][0]);',
				['own.has.apply(own, [...[[fold("slip")]]][0])'],
			],
			[
				'void own.has.apply(own, [...[a, [fold("slip")]]][1]);',
				['own.has.apply(own, [...[a, [fold("slip")]]][1])'],
			],
			[
				'void own.has.apply(own, [...[...[a, [fold("slip")]]]][1]);',
				['own.has.apply(own, [...[...[a, [fold("slip")]]]][1])'],
			],
			[
				'void own.has.apply(own, [[a, [fold("slip")]]][0][1]);',
				['own.has.apply(own, [[a, [fold("slip")]]][0][1])'],
			],
			[
				'void own.has.apply(own, [[[a], [fold("slip")]]]?.[0][1]), Reflect.apply(own.has, own, [[a, [fold("slip")]]][0][1]);',
				[
					'own.has.apply(own, [[[a], [fold("slip")]]]?.[0][1])',
					'Reflect.apply(own.has, own, [[a, [fold("slip")]]][0][1])',
				],
			],
			[
				'void own.has.apply(own, [...[[a, [fold("slip")]]]][0][1]), Reflect.apply(own.has, own, [...[[a, [fold("slip")]]]]?.[0][1]);',
				[
					'own.has.apply(own, [...[[a, [fold("slip")]]]][0][1])',
					'Reflect.apply(own.has, own, [...[[a, [fold("slip")]]]]?.[0][1])',
				],
			],
			[
				'void own.has.apply(own, [...[a, [a, [fold("slip")]]]][1][1]), Reflect.apply(own.has, own, [[[a], [b, [fold("slip")]]]][0][1][1]);',
				[
					'own.has.apply(own, [...[a, [a, [fold("slip")]]]][1][1])',
					'Reflect.apply(own.has, own, [[[a], [b, [fold("slip")]]]][0][1][1])',
				],
			],
			['void own.has.apply(own, [...[[a, [b, fold("slip")]]]][0][1]);', []],
			['void own.has.apply(own, [...[[a, fold("slip")]]][0]);', []],
			['void own.has(z, [fold("slip")][0]), seen.has.call([[fold("slip")]][0][0], y);', []],
			[
				'void own.has.apply([[a, [fold("slip")]]][0][1], b), own.has.apply(own, [[a, [b, fold("slip")]]][0][1]);',
				[],
			],
			[
				'void own.has.apply(own, ...[[a, [fold("slip")]]][0][1]), own.has.apply(own, [a, [fold("slip")]]);',
				[],
			],
			["return fold(a) === fold(b) || seen.has(key) || seen.has(anyCase(x));", []],
			["return own.has([fold(a)].length) || own.has([a][fold(b)]);", []],
			[
				"return own.has(fold) || own.has(fold?.name) || own.has(fold.call) || own.has(fold, call(x));",
				[],
			],
			["return seen.has.call(fold(a), y) || map.get(a, fold(b));", []],
			["return Reflect.apply(own.has, fold(a), [b]) || Reflect.apply(f, own, [fold(c)]);", []],
		];
		for (const [source, found] of ASKED)
			expect([source, foldLookups(source)]).toEqual([source, found]);
		const lib = ["safe-fs", "references", "discovery", "listing", "gate", "hooks", "bootstrap"];
		const entries = ["gate", "preinstall", "turbo", "verify", "m0-prefetch", "reserved-proof"];
		const sources = [
			...lib.map((name) => `tools/verify/lib/${name}.ts`),
			...entries.map((name) => `tools/verify/${name}.ts`),
			"spikes/kit/run.ts",
		];
		const lookup = /\.(?:has|get|includes|indexOf)\(fold\(/;
		for (const file of sources) {
			const platform = (PLATFORM[file] ?? []).filter((item) => lookup.test(item));
			const reviewed = [...(LOOKUPS[file] ?? []), ...platform].toSorted();
			const text = readFileSync(path.join(ownRepo, file), "utf8");
			expect([file, foldLookups(text).toSorted()]).toEqual([file, reviewed]);
		}
	});

	// The properties of those names the checked sources read that are no method, by file and text, each
	// read: the include macros lib/rust-source.ts lists of a source.
	const FIELDS: Readonly<Record<string, readonly string[]>> = {
		"tools/verify/lib/references.ts": ["code.includes", "reading.includes"],
	};

	it("never has has, get, includes or indexOf kept as a reference, bound or destructured, in the sources of the gate and the gated entries", () => {
		const BOUND: readonly (readonly [string, readonly string[]])[] = [
			['const ask = own.has.bind(own);\nvoid ask(fold("slip"));', ["own.has.bind"]],
			['void own.has.bind(own)(fold("slip"));', ["own.has.bind"]],
			['void names?.["includes"]?.bind(names);', ['names?.["includes"]?.bind']],
			["const { has } = own;", ["{ has }"]],
			["const { get: read, size } = map;", ["{ get }"]],
			['void xs.filter(({ includes }) => includes(fold("slip")));', ["{ includes }"]],
			[
				'function first({ indexOf }: string[]): number {\n\treturn indexOf("a");\n}',
				["{ indexOf }"],
			],
			["let ask;\n({ has: ask } = own);", ["{ has }"]],
			["function f({ get }) {\n\treturn get;\n}", ["{ get }"]],
			["for (let { has } of sets) void has;", ["{ has }"]],
			["for ({ has } of sets) void has;", ["{ has }"]],
			["for ([{ has }] of sets) void has;", ["{ has }"]],
			[
				"for ({ get } in o) void get;\nfor await ({ includes } of lists) void includes;",
				["{ get }", "{ includes }"],
			],
			["if (c) [{ has }] = x;", ["{ has }"]],
			[
				"while (c) [{ has }] = x;\nwith (o) [{ get }] = y;\nfor (;;) [{ includes }] = z;\nfor await (const s of sets) [{ indexOf }] = s;",
				["{ has }", "{ get }", "{ includes }", "{ indexOf }"],
			],
			["const { m: { has: slipHas } } = { m: own };", ["{ has }"]],
			['const { packages: { has } } = input;\nvoid has(fold("slip"));', ["{ has }"]],
			['const slipAsk = ({ m: { has } }: { m: Set<string> }) => has(fold("slip"));', ["{ has }"]],
			["const [{ has: slipHas }] = [own];", ["{ has }"]],
			["const [first, ...[{ indexOf }]] = lists;", ["{ indexOf }"]],
			["let m;\n({ a: [{ b: { get } }] } = x);", ["{ get }"]],
			["function pick([, { includes }]) {\n\treturn includes;\n}", ["{ includes }"]],
			['const { ["has"]: slipHas } = own;', ["{ has }"]],
			['const { ["has"]: ask } = own;\nvoid ask(fold("slip"));', ["{ has }"]],
			["const { [`indexOf`]: at } = list;", ["{ indexOf }"]],
			['const slipAsk = own.has;\nvoid slipAsk.call(own, fold("slip"));', ["own.has"]],
			["void names.some(seen.has, seen);", ["seen.has"]],
			['void [own?.["get"], own.includes.call];', ['own?.["get"]', "own.includes"]],
			[
				"const { a, b } = x;\nconst o = { has: true, get(y: string) {\n\treturn y;\n} };\nvoid specs(includes, false);",
				[],
			],
			[
				'void own.has(x), own?.get(x), own.includes?.(x), own.indexOf.call(own, x), own["has"].apply(own, [x]), own.get?.call(own, x), own.indexOf["call"](own, x), own.has?.["apply"](own, [x]);',
				[],
			],
			["const [a, has = true] = flags;\nvoid (o[{ get }.key] = 1);", []],
			[
				"for ({ has }; c; ) void 0;\nif ({ get } in o) void 0;\nvoid o.for[{ includes } in x];\nvoid await ({ indexOf } in o);",
				[],
			],
			["f(x)[{ get }.k] = 1;", []],
			["const { a = { has: 1 } } = x;", []],
			["const [a = { get }] = x;", []],
			["if (a?.[{ get }.k]) {}", []],
			['const { a = ["has"] } = x;', []],
		];
		for (const [source, found] of BOUND)
			expect([source, boundLookups(source)]).toEqual([source, found]);
		const lib = ["safe-fs", "references", "discovery", "listing", "gate", "hooks", "bootstrap"];
		const entries = ["gate", "preinstall", "turbo", "verify", "m0-prefetch", "reserved-proof"];
		const sources = [
			...lib.map((name) => `tools/verify/lib/${name}.ts`),
			...entries.map((name) => `tools/verify/${name}.ts`),
			"spikes/kit/run.ts",
		];
		for (const file of sources) {
			const text = readFileSync(path.join(ownRepo, file), "utf8");
			expect([file, boundLookups(text)]).toEqual([file, FIELDS[file] ?? []]);
		}
	});

	it("stops at a slash a line break, TypeScript's ! or a }, ), ], ++ or -- leaves unsettled, where a regular expression could start, and reads other slashes", () => {
		const LS = String.fromCharCode(0x2028);
		// Where the slash before it divides, the line hides its lookup in a string.
		const hides = `/'/; void own.has(fold("slip")); '/';`;
		const UNSETTLED_SOURCES = [
			`let z\n${hides}`,
			`let z: string\n${hides}`,
			`import { b } from "./b.ts"\n${hides}`,
			`type T = \`x\${string}\`\n${hides}`,
			`let z /* c */\n${hides}`,
			`let z // c\r${hides}`,
			`let z${LS}${hides}`,
			`if (a) /'/.test(""), own.has(fold("slip"));`,
			`let n = 0;\nn++ / own.has(fold("slip")) / 1;`,
			`var yield = 2;\nvoid (yield / own.has(fold("slip")) / 1);`,
			`var yield = 2;\nvoid (yield! / own.has(fold("slip")) / 1);`,
			`var yield = 2;\nvoid (yield!! / own.has(fold("slip")) / 1);`,
			`var await = 2;\nvoid (await! ! / own.has(fold("slip")) / 1);`,
			`const v = x as void / own.has(fold("slip")) / 1;`,
			`void ({}! / own.has(fold("slip")) / 1);`,
			`void (class {}! / own.has(fold("slip")) / 1);`,
			`void (function () {}! / own.has(fold("slip")) / 1);`,
			`void ((a)! / own.has(fold("slip")) / 1);`,
			`void (xs[0]!! / own.has(fold("slip")) / 1);`,
			`let n = 0;\nvoid (n++ ! /* c */ ! / own.has(fold("slip")) / 1);`,
		];
		for (const source of UNSETTLED_SOURCES) {
			expect(() => foldLookups(source)).toThrow(UNSETTLED);
		}
		const lookup = 'void own.has(fold("slip"));';
		const SETTLED_SOURCES = [
			`const q = a / b / c;\n${lookup}`,
			`const q = (a + b) / 2;\n${lookup}`,
			`const q = a\n/ b;\n${lookup}`,
			`const q = i++ / n;\nconst r = x! / n + o.yield! / n + o.return / 2 / 1;\n${lookup}`,
			`let z;\n/'/.test(s);\n${lookup}`,
			`const q = (a + b)! / 2;\nconst r = xs[0]!! / n;\n${lookup}`,
			`let s = {}\n!/x/.test(t);\n${lookup}`,
		];
		for (const source of SETTLED_SOURCES) {
			expect([source, foldLookups(source)]).toEqual([source, ['own.has(fold("slip"))']]);
		}
	});

	// Each word lib/imports.ts reads a regular expression after, a label after break, and of in a for
	// head's own parentheses and as a name: the lookup reader reads the slash after it as the scanner
	// does, and finds the lookup beside the import the scanner finds, which the other reading hides in
	// a string or a regular expression.
	it.each([
		["default", `export default /'/; import("./x.js"); void own.has(fold("slip")); '/';\n`],
		[
			"extends",
			`class Slash extends /'/.constructor {} import("./x.js"); void own.has(fold("slip")); '/';\n`,
		],
		["debugger", `debugger\n/'/; import("./x.js"); void own.has(fold("slip")); '/';\n`],
		[
			"break",
			`for (;;) {\n\tbreak\n\t/'/; import("./x.js"); void own.has(fold("slip")); '/';\n}\n`,
		],
		[
			"continue",
			`for (;;) {\n\tcontinue\n\t/'/; import("./x.js"); void own.has(fold("slip")); '/';\n}\n`,
		],
		[
			"a label after break",
			`outer: for (;;) {\n\tbreak outer\n\t/'/; import("./x.js"); void own.has(fold("slip")); '/';\n}\n`,
		],
		[
			"of in a for head",
			`for (const x of /'/.source) { import("./x.js"); void own.has(fold("slip")); } '/';\n`,
		],
		["of as a name", `let of = 2;\nvoid (of / import("./x.js"), own.has(fold("slip")) / 1);\n`],
	] as const)("reads the slash after %s as lib/imports.ts does", (_word, source) => {
		const loads = runtimeSpecifiers(source).map(({ value }) => value);
		expect([foldLookups(source), loads]).toEqual([['own.has(fold("slip"))'], ["./x.js"]]);
	});
});

describe("fixture repositories", () => {
	it("builds the reserved words at run time and scrubs them", () => {
		expect([word().length, word("-").length, word("_").length]).toEqual([4, 13, 13]);
		const spike = ["s0", "7"].join("");
		const text = `a/${w}/${word("-").toUpperCase()}/${word("_")}/${spike}-x`;
		expect(scrub(text)).toBe("a/<reserved>/<reserved>/<reserved>/<reserved>x");
	});

	it("makes file and folder symlinks wherever CI runs, so no symlink case skips there", () => {
		const ci = process.env.CI === "true";
		expect(ci && !(canLink("file") && canLink("dir"))).toBe(false);
		expect(canLink("junction")).toBe(true);
	});

	it("makes index symlinks, gitlinks, skip-worktree entries and ignores, with git's config isolated", () => {
		const repo = fixture({ "a.ts": "a", "b.ts": "b", "ignored/x.ts": "x" });
		repo.ignore("ignored/");
		const head = repo.commit();
		repo.indexLink("l", "a.ts");
		repo.gitlink("sub", head);
		repo.skipWorktree("b.ts");
		const entries = repo
			.git("ls-files", "-s")
			.split("\n")
			.map((line) => `${line.split(" ")[0]} ${line.split("\t")[1]}`);
		expect(entries).toEqual(["100644 a.ts", "100644 b.ts", "120000 l", "160000 sub"]);
		expect(repo.git("ls-files", "-v", "--", "b.ts")).toBe("S b.ts");
		expect(repo.git("check-ignore", "ignored/x.ts")).toBe("ignored/x.ts");
		const scopes = repo
			.git("config", "--list", "--show-scope")
			.split("\n")
			.map((line) => line.split("\t")[0]);
		expect([...new Set(scopes)].toSorted()).toEqual(["global", "local"]);
		expect(repo.git("config", "--global", "maintenance.auto")).toBe("false");
		expect(canLink("junction")).toBe(true);
	});
});
