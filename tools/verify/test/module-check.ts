import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { reservedWord } from "../../../reserved-tests.ts";
import { listCheckout, listedSet, packageDirs } from "../lib/listing.ts";
import { references } from "../lib/references.ts";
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
} from "./temp-repo.ts";

// The module check on synthetic checkouts, run by the real library or by a copy of it with one
// change: a rule's rows, and the copy that takes the rule out.

export interface Library {
	readonly references: typeof references;
	readonly workspacePackages: typeof workspacePackages;
	readonly packageDirs: typeof packageDirs;
	readonly listCheckout: typeof listCheckout;
	readonly listedSet: typeof listedSet;
	readonly Checkout: typeof Checkout;
	readonly fold: typeof fold;
	readonly nodeFs: FsOps;
}

export const REAL: Library = {
	references,
	workspacePackages,
	packageDirs,
	listCheckout,
	listedSet,
	Checkout,
	fold,
	nodeFs,
};

// Node's own loader, which loads a copy whole and holds less of it than Vitest's module runner.
const load = createRequire(import.meta.url);

const IMPORTS = "tools/verify/lib/imports.ts";

// A copy of the gate's library in a new folder below `base`, with `from` in lib/imports.ts, or in
// `file`, replaced by `to`.
export function importsCopy(
	base: string,
	from: string,
	to: string,
	file: string = IMPORTS,
): Library {
	return libraryCopy(base, { file, from, to });
}

// The same, with each change as one value.
export function libraryCopy(base: string, ...changes: readonly LibraryChange[]): Library {
	const at = mutatedLibrary(base, changes);
	const refs = load(
		fileURLToPath(at("tools/verify/lib/references.ts")),
	) as typeof import("../lib/references.ts");
	const tripwire = load(
		fileURLToPath(at("tools/verify/reserved-tripwire.ts")),
	) as typeof import("../reserved-tripwire.ts");
	const listing = load(
		fileURLToPath(at("tools/verify/lib/listing.ts")),
	) as typeof import("../lib/listing.ts");
	const safe = load(
		fileURLToPath(at("tools/verify/lib/safe-fs.ts")),
	) as typeof import("../lib/safe-fs.ts");
	return {
		references: refs.references,
		workspacePackages: tripwire.workspacePackages,
		packageDirs: listing.packageDirs,
		listCheckout: listing.listCheckout,
		listedSet: listing.listedSet,
		Checkout: safe.Checkout,
		fold: safe.fold,
		nodeFs: safe.nodeFs,
	};
}

// A name counts as a file's own only where two readings of its form agree (ownName). Each change
// leaves the other reading out, so that a rule's rows show what the rule's own reading takes.
export const BLOCK_ALONE: LibraryChange = {
	file: IMPORTS,
	from: "const read = boundName(tokens, at);\n\tif (read === null || read.scope === null) return read;\n",
	to: "const read = { scope: { start: 0, end: tokens.length } };\n",
};
export const FORM_ALONE: LibraryChange = {
	file: IMPORTS,
	from: "const block = ownBlock(tokens, at);\n\tif (block === null) return null;\n",
	to: "const block = { start: 0, end: tokens.length };\n",
};

// A copy of lib/imports.ts alone, changed the same way, for what the scanner reads in a text.
export function scannerCopy(
	base: string,
	from: string,
	to: string,
	...more: readonly LibraryChange[]
): typeof import("../lib/imports.ts") {
	const at = mutatedLibrary(base, [{ file: IMPORTS, from, to }, ...more]);
	return load(
		fileURLToPath(at("tools/verify/lib/imports.ts")),
	) as typeof import("../lib/imports.ts");
}

// The files the module check refuses in a committed checkout of `files`, as "path: kind", sorted,
// with every open of a reserved or an absolute path refused. The checkout goes in `repos`, for the
// caller to remove.
export async function moduleRefusals(
	repos: TempRepo[],
	files: Readonly<Record<string, string>>,
	library: Library = REAL,
): Promise<string[]> {
	const repo = tempRepo();
	repos.push(repo);
	for (const [file, text] of Object.entries(files)) repo.write(file, text);
	repo.commit();
	const { listing } = await library.listCheckout(repo.dir, { env: gitEnvOf(repo) });
	if (listing === null) throw new Error("no listing");
	const spy = readerSpy(
		repo.dir,
		(rel) => reservedWord.test(rel) || path.isAbsolute(rel),
		library.nodeFs,
	);
	const checkout = new library.Checkout(repo.dir, spy.fs);
	const listed = library.listedSet(listing);
	const isListed = (rel: string): boolean => listed.has(library.fold(rel));
	const indexed = new Set(listing.entries.map((entry) => library.fold(entry.path)));
	const text = (rel: string): string | null => {
		const got = isListed(rel) ? checkout.readText(rel) : "unreadable";
		return got === "unreadable" ? null : got;
	};
	const found = library.references("refs-modules", {
		checkout,
		listed: isListed,
		tracked: (rel) => indexed.has(library.fold(rel)),
		files: listing.entries
			.map((entry) => entry.path)
			.filter((rel) => checkout.kindOf(rel) === "file" && !reservedWord.test(rel)),
		text,
		allowedRoots: [],
		packages: library.workspacePackages(library.packageDirs(checkout, listing).dirs, text),
	});
	expect(spy.refused).toEqual([]);
	return found.refused.map(({ rel, kind }) => scrub(`${rel}: ${kind}`)).sort();
}

// Every file of `files`, refused as unsupported.
export function allRefused(files: Readonly<Record<string, string>>): string[] {
	return Object.keys(files)
		.map((file) => `${file}: unsupported`)
		.sort();
}

export const CHILD_IMPORT = 'import { spawnSync } from "node:child_process";\n';
export const CHILD_REQUIRE = 'const { spawnSync } = require("node:child_process");\n';
