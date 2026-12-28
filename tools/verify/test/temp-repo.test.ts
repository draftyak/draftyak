import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { listCheckout, listedSet } from "../lib/listing.ts";
import { references } from "../lib/references.ts";
import { Checkout, type FsOps, fold, nodeFs } from "../lib/safe-fs.ts";
import {
	gitEnvOf,
	machineGit,
	mutatedLibrary,
	ownRepo,
	readerSpy,
	scrub,
	type TempRepo,
	tempRepo,
} from "./temp-repo.ts";

// The mutated copy of the gate's library that rule-level mutation cases run: the same synthetic
// checkout through the real modules and through a copy's, each changed only where a case says.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// What a refs-rust run takes, from the real library or from one copy of it.
interface Library {
	readonly references: typeof references;
	readonly Checkout: typeof Checkout;
	readonly listCheckout: typeof listCheckout;
	readonly listedSet: typeof listedSet;
	readonly fold: typeof fold;
	readonly nodeFs: FsOps;
}

const real: Library = { references, Checkout, listCheckout, listedSet, fold, nodeFs };

async function copied(at: (rel: string) => string): Promise<Library> {
	const refs = (await import(
		at("tools/verify/lib/references.ts")
	)) as typeof import("../lib/references.ts");
	const listing = (await import(
		at("tools/verify/lib/listing.ts")
	)) as typeof import("../lib/listing.ts");
	const safe = (await import(
		at("tools/verify/lib/safe-fs.ts")
	)) as typeof import("../lib/safe-fs.ts");
	return {
		references: refs.references,
		Checkout: safe.Checkout,
		listCheckout: listing.listCheckout,
		listedSet: listing.listedSet,
		fold: safe.fold,
		nodeFs: safe.nodeFs,
	};
}

// A crate whose lib.rs includes two ignored files, one with include_str! and one with include!.
const CRATE: Readonly<Record<string, string>> = {
	"r/Cargo.toml": '[package]\nname = "r"\n',
	"r/src/lib.rs":
		'const T: &str = include_str!("../data/t.txt");\ninclude!(concat!("../gen/", "g.rs"));\n',
};
const IGNORED: Readonly<Record<string, string>> = { "r/data/t.txt": "", "r/gen/g.rs": "" };
const INCLUDED = ["r/data/t.txt: unlisted", "r/gen/g.rs: unlisted"];

// What refs-rust refuses in the crate's checkout, as "path: kind", through `library`'s own modules,
// with every open of an ignored file refused.
async function refusals(library: Library): Promise<string[]> {
	const repo = tempRepo();
	repos.push(repo);
	for (const [file, text] of Object.entries(CRATE)) repo.write(file, text);
	repo.commit();
	repo.ignore(...Object.keys(IGNORED));
	for (const [file, text] of Object.entries(IGNORED)) repo.write(file, text);
	const { listing } = await library.listCheckout(repo.dir, { env: gitEnvOf(repo) });
	if (listing === null) throw new Error("no listing");
	const spy = readerSpy(repo.dir, (rel) => Object.hasOwn(IGNORED, rel), library.nodeFs);
	const checkout = new library.Checkout(repo.dir, spy.fs);
	const listed = library.listedSet(listing);
	const isListed = (rel: string): boolean => listed.has(library.fold(rel));
	const files = [...listing.entries.map((entry) => entry.path), ...listing.untracked].filter(
		(rel) => checkout.kindOf(rel) === "file",
	);
	const text = (rel: string): string | null => {
		const got = isListed(rel) ? checkout.readText(rel) : "unreadable";
		return got === "unreadable" ? null : got;
	};
	const found = library.references("refs-rust", {
		checkout,
		listed: isListed,
		tracked: isListed,
		files,
		text,
		allowedRoots: [],
		// No workspace file, so no package folder.
		packages: [],
	});
	expect(spy.refused).toEqual([]);
	return found.refused.map(({ rel, kind }) => scrub(`${rel}: ${kind}`));
}

describe("tempRepo", () => {
	it("lists and reads attributes as git does with no global excludes or attributes file, whatever the machine holds", () => {
		for (const [name, value] of Object.entries(machineGit(copies))) vi.stubEnv(name, value);
		try {
			const repo = tempRepo();
			repos.push(repo);
			repo.write("a.ts", "a\n");
			const seen = (): string[] => [
				repo.git("ls-files", "-o", "--exclude-standard"),
				repo.git("check-attr", "text", "--", "a.ts"),
			];
			expect(seen()).toEqual(["a.ts", "a.ts: text: unspecified"]);
			// Without the repository's own two settings, git reads the machine's files.
			repo.git("config", "--unset", "core.excludesFile");
			repo.git("config", "--unset", "core.attributesFile");
			expect(seen()).toEqual(["", "a.ts: text: unset"]);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe("mutatedLibrary", () => {
	it("copies the library, makes each change once, and its references() refuses what the real one refuses", async () => {
		const changes = [
			{
				file: "tools/verify/lib/references.ts",
				from: "// --- Rust ---",
				to: "// --- Rust (a copy) ---",
			},
			{
				file: "tools/verify/lib/allowed.ts",
				from: "// The allowed set:",
				to: "// A copy's allowed set:",
			},
		];
		const at = mutatedLibrary(copies, changes);
		const dir = path.dirname(fileURLToPath(at("reserved-tests.ts")));
		const lib = readdirSync(path.join(ownRepo, "tools", "verify", "lib"))
			.filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
			.map((name) => `tools/verify/lib/${name}`);
		const library = [
			"reserved-tests.ts",
			"tools/verify/gate.ts",
			"tools/verify/preinstall.ts",
			"tools/verify/reserved-tripwire.ts",
			...lib,
		];
		const written = readdirSync(dir, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
			.map((rel) => rel.split(path.sep).join("/"));
		expect(written.toSorted()).toEqual(["package.json", ...library].toSorted());
		// No letter a reserved word needs.
		expect(path.basename(dir)).toMatch(/^[0-9a-f-]{36}$/);
		expect(lib.length).toBeGreaterThan(10);
		expect(JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"))).toEqual({
			type: "module",
		});
		// Every file as it is, but each changed one with its text replaced once.
		for (const rel of library) {
			const own = readFileSync(path.join(ownRepo, rel), "utf8");
			const change = changes.find(({ file }) => file === rel);
			const want = change === undefined ? own : own.replace(change.from, change.to);
			const copy = readFileSync(path.join(dir, ...rel.split("/")), "utf8");
			expect([rel, copy === want, copy === own]).toEqual([rel, true, change === undefined]);
		}
		const own = await refusals(real);
		expect(own).toEqual(INCLUDED);
		expect(await refusals(await copied(at))).toEqual(own);
	});

	it("throws when a change's text isn't in its file exactly once", () => {
		const before = readdirSync(copies);
		const file = "tools/verify/lib/references.ts";
		// Missing, then many times over.
		for (const from of ["\u0000 not in any file", 'candidates.refuse(file, "unsupported");']) {
			expect(() => mutatedLibrary(copies, [{ file, from, to: "" }])).toThrow(file);
		}
		// A file the copy doesn't hold: a test, or none at all.
		for (const other of ["tools/verify/test/temp-repo.ts", "tools/verify/lib/none.ts"]) {
			expect(() => mutatedLibrary(copies, [{ file: other, from: "export", to: "" }])).toThrow(
				other,
			);
		}
		// A later change whose text an earlier one replaced.
		const twice = { file, from: "// --- Rust ---", to: "" };
		expect(() => mutatedLibrary(copies, [twice, twice])).toThrow(file);
		expect(readdirSync(copies)).toEqual(before);
	});

	it("a copy with refs-rust's include loop removed lets an ignored include through", async () => {
		const at = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/references.ts",
				from: "for (const include of reading.includes) {",
				to: "for (const include of reading.includes.slice(0, 0)) {",
			},
		]);
		expect(await refusals(real)).toEqual(INCLUDED);
		expect(await refusals(await copied(at))).toEqual([]);
	});
});
