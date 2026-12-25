import { createHash } from "node:crypto";
import path from "node:path";
import { reservedWord } from "../../../reserved-tests.ts";
import { PINNED_FILES, type PinnedFile } from "./allowed.ts";
import { type Checkout, fold, type Kind } from "./safe-fs.ts";

// lib/allowed.ts's PINNED_FILES judged against a checkout, alike for the input gate and the
// pre-install check. An entry whose file is exactly as pinned is held, and only a held one lifts
// anything: rule G6 for the file's own import() of its one reserved package, and the workspace link
// to that package in the package.json and the lockfile entry of the package that holds the file.
// Every other rule reads the file as ordinary code, and the gate reads each file it leads to in the
// package so too (lib/references.ts's pinnedClosure). An entry for a reserved crate is one Rust file
// of any text: its hash alone says that it was reviewed. Held, it may name the crate, and the package
// that holds it may depend on the crate (rule G5).

export interface HeldPin {
	readonly file: string;
	// The reserved package's folder, ending in "/", and its name.
	readonly root: string;
	readonly name: string;
	// Each specifier the file imports.
	readonly specifiers: readonly string[];
}

// A held Rust file, with its crate's folder and the Cargo.toml of the package that holds it.
export interface HeldSource {
	readonly file: string;
	readonly root: string;
	readonly manifest: string;
}

// A workspace link a held file allows: `importer`, the folder of the package that holds the file,
// may name `name` in its dependencies, as workspace:*, and the lockfile link it to `link`.
export interface PinnedLink {
	readonly importer: string;
	readonly name: string;
	readonly link: string;
}

// Why an entry is refused. The file's own kind, missing on a branch that should hold it among them;
// "unlisted" for one that isn't in the index as spelled; "entry" for an entry that isn't one: a path
// that is no plain source file's in an ordinary package, a hash, folder or name of another form, or
// one out of order; "early" for a file that is here before its branch's roadmap page; "spelling" for
// one the disk spells otherwise; "changed" for other bytes; "unsupported" for a text in another form
// than a connection's; and "package" for a reserved package.json or turbo.json that isn't a linked
// package's (packageHolds, turboHolds), for a Rust file that no listed Cargo.toml holds in its src,
// and for a reserved crate that isn't here.
export type PinProblem =
	| Kind
	| "unlisted"
	| "entry"
	| "early"
	| "spelling"
	| "changed"
	| "unsupported"
	| "package";

export interface Pins {
	readonly held: readonly HeldPin[];
	readonly links: readonly PinnedLink[];
	readonly sources: readonly HeldSource[];
	readonly refused: readonly { readonly rel: string; readonly kind: PinProblem }[];
}

const FILE =
	/^(?:apps|packages|plugins|tools)\/[a-z0-9-]+\/src\/((?:[a-z0-9-]+\/)*[a-z0-9-]+)\.ts$/;
const RUST_FILE =
	/^(?:apps|crates)\/(?:(?!src\/)[a-z0-9-]+\/)+src\/((?:[a-z0-9_]+\/)*[a-z0-9_]+)\.rs$/;
// What this repository names a test, a script or a config, or a folder of them.
const NOT_SOURCE = /^(?:tests?|specs?|e2e|fixtures?|mocks?|scripts?|bin|configs?|setup)$/;
const BRANCH = /^m\d{1,2}b?$/;
const SHA256 = /^[0-9a-f]{64}$/;
const PACKAGE = /^@[a-z0-9-]+\/[a-z0-9-]+$/;

// `crate`: whether the entry is one for a reserved crate, whose folder's name is the crate's.
function entryHolds(entry: PinnedFile, allowedRoots: readonly string[], crate: boolean): boolean {
	const { on, file, sha256, root, name } = entry;
	const parts = (crate ? RUST_FILE : FILE).exec(file)?.[1]?.split("/");
	return (
		parts !== undefined &&
		!parts.some((part) => NOT_SOURCE.test(part)) &&
		!reservedWord.test(file) &&
		!allowedRoots.some((held) => fold(file).startsWith(fold(held))) &&
		BRANCH.test(on) &&
		SHA256.test(sha256) &&
		(crate
			? name === path.posix.basename(root)
			: allowedRoots.includes(root) && PACKAGE.test(name)) &&
		reservedWord.test(name)
	);
}

// The Cargo.toml of the package whose src holds a file: the nearest listed one above it, as Cargo
// takes it.
function packageOf(index: ReadonlySet<string>, file: string): string | null {
	for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir)) {
		const manifest = `${dir}/Cargo.toml`;
		if (index.has(manifest)) return file.startsWith(`${dir}/src/`) ? manifest : null;
	}
	return null;
}

// The text a pinned file may hold, laid out as Biome lays it out: comment lines of plain text and one
// function or more, each of which returns import() of a module of the one package behind its written
// type. Neither a static import nor a re-export, a top-level import() or any other code matches, nor
// a function named then, which awaiting the file's import() would call, so loading the file runs
// nothing of the package.
const COMMENT = /^\/\/ [\x20-\x3f\x41-\x7e]*$/;
const LOADER =
	/export const (\w+) = \(\): Promise< ?typeof import\("([^"]+)"\) ?> => import\("([^"]+)"\); ?/y;
const SUBPATH = /^(?:\/[a-z0-9-]+)*$/;

// The specifiers a pinned file's text imports; null for any other text.
function connection(text: string, name: string): readonly string[] | null {
	const plain = (line: string): boolean => COMMENT.test(line) && !reservedWord.test(line);
	const code = text
		.split("\n")
		.filter((line) => line !== "" && !plain(line))
		.map((line) => line.replace(/^\t+/, ""))
		.join(" ");
	const specifiers: string[] = [];
	for (let at = 0; at < code.length; at = LOADER.lastIndex) {
		LOADER.lastIndex = at;
		const [, constant = "", type = "", loaded = ""] = LOADER.exec(code) ?? [];
		const own = loaded.startsWith(name) && SUBPATH.test(loaded.slice(name.length));
		if (!own || type !== loaded || constant === "then" || reservedWord.test(constant)) return null;
		specifiers.push(loaded);
	}
	return specifiers.length === 0 ? null : specifiers;
}

// Whether a reserved package's own package.json gives the pinned name and nothing that an ordinary
// run would start through the link: a bin, which pnpm puts first on the PATH of the scripts of the
// package that holds the file, or a build script, which turbo runs before that package's own tasks.
function packageHolds(checkout: Checkout, manifest: string, name: string): boolean {
	const text = checkout.openAllowedManifest(manifest);
	if (text === "unreadable") return false;
	try {
		const json: unknown = JSON.parse(text);
		if (typeof json !== "object" || json === null) return false;
		const { name: own, bin, directories, scripts = {} } = json as Record<string, unknown>;
		if (own !== name || bin !== undefined || directories !== undefined) return false;
		return typeof scripts === "object" && scripts !== null && !("build" in scripts);
	} catch {
		return false;
	}
}

// Whether a reserved package's own turbo.json, where it has one, extends the root's alone and says
// nothing of a build task, whose dependsOn turbo would start with or without a script. It is read as
// text, so that no repeated or escaped key hides one.
const EXTENDS_ROOT = /"extends"\s*:\s*\[\s*"\/\/"\s*\]/;
function turboHolds(checkout: Checkout, config: string): boolean {
	const kind = checkout.kindOf(config);
	if (kind === "missing") return true;
	const text = kind === "file" ? checkout.openPinned(config) : "unreadable";
	if (text === "unreadable" || /\\|"(?:build|pipeline)"/.test(text)) return false;
	return text.split('"extends"').length === 2 && EXTENDS_ROOT.test(text);
}

// `tracked` is the index's paths. The list also holds the entries of later branches, whose files
// aren't here yet: an entry's file may be missing only where the index doesn't hold the roadmap page
// of its first branch, which arrives with that branch and stays on each later one.
export function judgePins(
	checkout: Checkout,
	tracked: readonly string[],
	pinnedFiles: readonly PinnedFile[] = PINNED_FILES,
): Pins {
	const held: HeldPin[] = [];
	const sources: HeldSource[] = [];
	const refused: { rel: string; kind: PinProblem }[] = [];
	const index = new Set(tracked);
	for (const [at, entry] of pinnedFiles.entries()) {
		const { on, file, sha256, root, name } = entry;
		const refuse = (kind: PinProblem, rel = file): void => {
			refused.push({ rel, kind });
		};
		const before = pinnedFiles[at - 1]?.file ?? "";
		const crate = checkout.crates.some((item) => item.root === root);
		if (file <= before || !entryHolds(entry, checkout.allowedRoots, crate)) {
			refuse("entry");
			continue;
		}
		const branch = index.has(`docs/roadmap/${on}.md`);
		const kind = checkout.kindOf(file);
		if (kind === "missing" && !branch && !index.has(file)) continue;
		if (kind !== "file") refuse(kind);
		else if (!index.has(file)) refuse("unlisted");
		else if (!branch) refuse("early");
		else if (checkout.spelling(file) !== file) refuse("spelling");
		else {
			const bytes = checkout.readBytes(file);
			if (bytes === "unreadable") refuse(bytes);
			else if (createHash("sha256").update(bytes).digest("hex") !== sha256) refuse("changed");
			else if (crate) {
				const manifest = packageOf(index, file);
				if (manifest === null) refuse("package");
				else if (!index.has(`${root}Cargo.toml`)) refuse("package", `${root}Cargo.toml`);
				else sources.push({ file, root, manifest });
			} else {
				const specifiers = connection(new TextDecoder().decode(bytes), name);
				const [manifest, turbo] = [`${root}package.json`, `${root}turbo.json`];
				if (specifiers === null) refuse("unsupported");
				else if (!packageHolds(checkout, manifest, name)) refuse("package", manifest);
				else if (!turboHolds(checkout, turbo)) refuse("package", turbo);
				else held.push({ file, root, name, specifiers });
			}
		}
	}
	const links = held.map(({ file, root, name }): PinnedLink => {
		const importer = file.split("/").slice(0, 2).join("/");
		return { importer, name, link: path.posix.relative(`/${importer}`, `/${root}`) };
	});
	return { held, links, sources, refused };
}
