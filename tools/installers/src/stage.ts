import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
	checkBytes,
	digest,
	exactTree,
	type FileRecord,
	jsonValue,
	noDotComponents,
	noLinks,
	object,
	records,
	regularBytes,
	text,
} from "../../bundle-hub/src/inventory.ts";
import {
	INVENTORY_FILE as INVENTORY,
	MANIFEST_FILE,
	SIGNATURE_FILE,
} from "../../native-app-release/src/paths.ts";
import type { InstallerTarget } from "./targets.ts";

const LAUNCHER = "draftyak.mjs";
const MAX_INVENTORY_BYTES = 8 * 1024 * 1024;
const RELEASE_FILES: readonly string[] = [MANIFEST_FILE, SIGNATURE_FILE];

/** A bundle-hub output whose files have all been read and matched to its inventory. */
export interface Stage {
	readonly root: string;
	readonly target: InstallerTarget;
	readonly version: string;
	readonly node: FileRecord & { readonly version: string };
	/** Every file except inventory.json itself and the two files that sign the release. */
	readonly files: readonly FileRecord[];
	readonly inventorySha256: string;
	/** The release manifest, which lists inventory.json too, and its signature. */
	readonly release: readonly FileRecord[];
}

export function measure(root: string, file: string, maximum?: number): FileRecord {
	const bytes = regularBytes(path.join(root, file), maximum);
	return { path: file, sha256: digest(bytes), bytes: bytes.length };
}

function releaseFiles(root: string, signed: boolean): readonly FileRecord[] {
	const there = (file: string): boolean => existsSync(path.join(root, file));
	if (!signed) {
		if (RELEASE_FILES.some(there))
			throw new Error("the stage is signed already: start again from what bundle-hub made");
		return [];
	}
	const missing = RELEASE_FILES.find((file) => !there(file));
	if (missing !== undefined)
		throw new Error(
			`the stage has no ${missing}: the owner has to sign it first, as tools/installers/README.md explains`,
		);
	return RELEASE_FILES.map((file) => measure(root, file, MAX_INVENTORY_BYTES));
}

/**
 * Reads a stage in full. Anything its inventory doesn't describe exactly is refused. Whether the
 * signature of a signed stage is right is for checkSignedRelease to say.
 */
export function checkStage(folder: string, target: InstallerTarget, signed = false): Stage {
	noLinks(folder);
	const root = path.resolve(folder);
	if (!existsSync(path.join(root, INVENTORY)))
		throw new Error("not a bundle-hub stage: inventory.json is missing");
	const release = releaseFiles(root, signed);
	const source = regularBytes(path.join(root, INVENTORY), MAX_INVENTORY_BYTES);
	const inventory = object(
		jsonValue(source.toString("utf8")),
		["schemaVersion", "files", "emptyDirectories"],
		"stage inventory",
	);
	if (inventory.schemaVersion !== 1) throw new Error("stage inventory: unsupported schemaVersion");
	// The bundler copies files only, so an installed copy would lack these folders.
	if (inventory.emptyDirectories !== undefined)
		throw new Error("the stage has empty folders, which an installer cannot carry");
	const files = records(inventory.files);
	const inventorySha256 = digest(source);
	const tree = [
		...files,
		{ path: INVENTORY, sha256: inventorySha256, bytes: source.length },
		...release,
	];
	exactTree(root, tree);
	let bundle: Buffer | undefined;
	for (const row of files) {
		const bytes = regularBytes(path.join(root, row.path));
		checkBytes(row, bytes);
		if (row.path === "bundle.json") bundle = bytes;
	}
	if (!bundle) throw new Error("the stage has no bundle.json");
	exactTree(root, tree);
	return { root, target, files, inventorySha256, release, ...contents(bundle, files, target) };
}

function contents(
	source: Buffer,
	files: readonly FileRecord[],
	target: InstallerTarget,
): Pick<Stage, "version" | "node"> {
	const bundle = object(
		jsonValue(source.toString("utf8")),
		["schemaVersion", "profile", "version", "target", "node", "hub", "cli", "native"],
		"bundle.json",
	);
	if (bundle.schemaVersion !== 1) throw new Error("bundle.json: unsupported schemaVersion");
	if (bundle.profile !== undefined)
		throw new Error("a desktop-snapshot stage is for development and is never installed");
	const { platform, arch } = object(bundle.target, ["platform", "arch"], "stage target");
	if (platform !== target.platform || arch !== target.arch)
		throw new Error("the stage was made for another system");
	const row = (file: unknown): FileRecord | undefined =>
		files.find((candidate) => candidate.path === file && candidate.bytes > 0);
	const selected = `${target.platform === "win" ? "win32" : target.platform}-${target.arch}`;
	if (!row(`native/prebuilds/${selected}.node`))
		throw new Error("the stage has no native module for this system");
	const hub = object(bundle.hub, ["entry"], "stage hub");
	if (hub.entry !== "hub/hub.mjs" || !row(hub.entry)) throw new Error("the stage has no hub entry");
	const cli = object(bundle.cli ?? {}, ["entry", "main"], "stage cli");
	if (
		cli.entry !== LAUNCHER ||
		!row(cli.entry) ||
		typeof cli.main !== "string" ||
		!cli.main.startsWith("cli/") ||
		!row(cli.main)
	)
		throw new Error("the stage has no complete cli/ payload");
	const node = object(
		bundle.node,
		["version", "signer", "archiveSha256", "binary", "license"],
		"stage Node",
	);
	const binary = row(target.node);
	if (node.binary !== target.node || !binary || !row(node.license))
		throw new Error("the stage has no Node for this system");
	return {
		version: text(bundle.version, "stage version"),
		node: { ...binary, version: text(node.version, "stage Node version") },
	};
}

function write(root: string, file: string, bytes: Uint8Array, mode: number): void {
	const destination = path.join(root, file);
	mkdirSync(path.dirname(destination), { recursive: true });
	writeFileSync(destination, bytes, { flag: "wx", mode });
	// The umask narrows a creation mode, and the bundler carries the bits it finds.
	chmodSync(destination, mode);
}

function writeInventory(root: string, files: readonly FileRecord[]): void {
	const value = { schemaVersion: 1, files };
	write(root, INVENTORY, Buffer.from(`${JSON.stringify(value, null, 2)}\n`), 0o644);
}

/** Copies a checked stage into a new folder as plain files with one link each. */
export function copyStage(stage: Stage, destination: string): Stage {
	noDotComponents(destination);
	const root = path.resolve(destination);
	noLinks(path.dirname(root));
	mkdirSync(root);
	try {
		for (const row of [...stage.files, ...stage.release]) {
			const bytes = regularBytes(path.join(stage.root, row.path));
			checkBytes(row, bytes);
			const executable = row.path === stage.node.path || row.path === LAUNCHER;
			write(root, row.path, bytes, executable ? 0o755 : 0o644);
		}
		writeInventory(root, stage.files);
		return checkStage(root, stage.target, stage.release.length > 0);
	} catch (error) {
		rmSync(root, { recursive: true, force: true });
		throw error;
	}
}

/** Records the new bytes of files signed inside a private copy. Every other file must be as before. */
export function recordSigned(copy: Stage, signed: readonly string[]): Stage {
	const files = copy.files.map((row) =>
		signed.includes(row.path) ? measure(copy.root, row.path) : row,
	);
	rmSync(path.join(copy.root, INVENTORY));
	writeInventory(copy.root, files);
	return checkStage(copy.root, copy.target);
}
