// Puts Node and the built hub beside the debug app, where the installers put them in an installed
// one. Fetch Node with `pnpm fetch-node` and build the hub first: nothing is downloaded or built here.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { fetchNode } from "../../../tools/fetch-node/fetch-node.mjs";

const RUNTIME_FOLDER = "hub-runtime";
const PLATFORMS = { win32: "win", linux: "linux", darwin: "darwin" } as const;

export interface StageOptions {
	/** The folder of the app's executable. */
	readonly folder: string;
	/** The hub's build output. */
	readonly hub: string;
	readonly version: string;
	readonly platform: keyof typeof PLATFORMS;
	readonly arch: "x64" | "arm64";
	/** Where fetch-node finds its cache and the keys it trusts. */
	readonly source?: Parameters<typeof fetchNode>[1];
}

function copyFile(from: string, to: string, mode = 0o644): void {
	if (!fs.lstatSync(from).isFile()) throw new Error(`${from} is not a plain file`);
	fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
	fs.chmodSync(to, mode);
}

function copyFolder(from: string, to: string): void {
	if (!fs.lstatSync(from).isDirectory()) throw new Error(`${from} is not a plain folder`);
	fs.mkdirSync(to);
	for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
		const copy = entry.isDirectory() ? copyFolder : copyFile;
		copy(path.join(from, entry.name), path.join(to, entry.name));
	}
}

// Windows refuses to rename a folder while the hub runs from it, so a running app keeps its files.
function replaceFolder(folder: string, next: string): void {
	const previous = `${next}.old`;
	const exists = fs.lstatSync(folder, { throwIfNoEntry: false }) !== undefined;
	if (exists) fs.renameSync(folder, previous);
	try {
		fs.renameSync(next, folder);
	} catch (error) {
		if (exists) fs.renameSync(previous, folder);
		throw error;
	}
	try {
		fs.rmSync(previous, { recursive: true, force: true, maxRetries: 3 });
	} catch (error) {
		console.warn(`the earlier hub could not be deleted, please delete ${previous}:`, error);
	}
}

/** Returns the new folder. After a failure the earlier one is still in its place, unchanged. */
export async function stageHub(options: StageOptions): Promise<string> {
	const { folder, hub, version, platform, arch, source } = options;
	const runtime = path.join(fs.realpathSync(folder), RUNTIME_FOLDER);
	const next = `${runtime}.${randomUUID()}.tmp`;
	try {
		fs.mkdirSync(next);
		copyFolder(hub, path.join(next, "hub"));
		for (const file of ["hub.mjs", path.join("native", `${platform}-${arch}.node`)]) {
			const size = fs.statSync(path.join(next, "hub", file), { throwIfNoEntry: false })?.size;
			if (!size) throw new Error(`the hub's build has no ${file}: build @draftyak/hub again`);
		}
		const node = await fetchNode(
			{ version, platform: PLATFORMS[platform], arch, offline: true },
			source,
		);
		copyFile(node.binary, path.join(next, path.basename(node.binary)), 0o755);
		copyFile(path.join(node.dir, "LICENSE"), path.join(next, "LICENSE.node"));
		replaceFolder(runtime, next);
	} finally {
		fs.rmSync(next, { recursive: true, force: true });
	}
	return runtime;
}

/** Where `cargo build` puts the debug app. */
export function debugFolder(): string {
	const metadata = execFileSync(
		"cargo",
		["metadata", "--no-deps", "--format-version", "1", "--locked", "--offline"],
		{ cwd: path.resolve(import.meta.dirname, "../src-tauri"), encoding: "utf8" },
	);
	const { target_directory } = JSON.parse(metadata) as { readonly target_directory: string };
	return path.join(target_directory, "debug");
}

if (import.meta.main) {
	const { platform, arch } = process;
	if (!Object.hasOwn(PLATFORMS, platform) || (arch !== "x64" && arch !== "arm64")) {
		throw new Error(`there is no Node to bundle for ${platform}-${arch}`);
	}
	const versions = path.resolve(import.meta.dirname, "../../../tools/fetch-node/versions.json");
	const { bundled } = JSON.parse(fs.readFileSync(versions, "utf8")) as { readonly bundled: string };
	const runtime = await stageHub({
		folder: process.argv[2] ?? debugFolder(),
		hub: path.resolve(import.meta.dirname, "../../hub/dist"),
		version: bundled,
		platform: platform as keyof typeof PLATFORMS,
		arch,
	});
	console.log(`the debug app now starts the hub in ${runtime}`);
}
