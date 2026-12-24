import { realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { assertSpawnable, type Invocation } from "./spawn.ts";

const exe = process.platform === "win32" ? ".exe" : "";
const scriptFile = /\.[cm]?js$/i;

// Set by verify and turbo.ts for every turbo run; turbo passes both on to its tasks.
export const telemetryOff: Readonly<Record<string, string>> = {
	DO_NOT_TRACK: "1",
	TURBO_TELEMETRY_DISABLED: "1",
};

function entry(file: string): Invocation {
	assertSpawnable(file);
	return scriptFile.test(file)
		? { command: process.execPath, args: [file] }
		: { command: file, args: [] };
}

function isFile(file: string): boolean {
	try {
		return statSync(file).isFile();
	} catch {
		return false;
	}
}

// pnpm sets npm_execpath to its own entry script; without it (plain `node verify.ts`), the pnpm
// package installed beside a pnpm found on PATH is used, or a native pnpm executable.
export function resolvePnpm(env: NodeJS.ProcessEnv = process.env): Invocation {
	const execPath = env.npm_execpath;
	if (execPath) {
		assertSpawnable(execPath);
		if (path.basename(execPath).toLowerCase().startsWith("pnpm")) return entry(execPath);
	}
	for (const dir of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
		if (dir === "") continue;
		for (const script of ["pnpm.mjs", "pnpm.cjs"]) {
			const beside = path.join(dir, "node_modules", "pnpm", "bin", script);
			if (isFile(beside)) return entry(beside);
		}
		const bin = path.join(dir, `pnpm${exe}`);
		if (isFile(bin)) return entry(realpathSync(bin));
	}
	throw new Error("pnpm not found: run through pnpm (pnpm verify) or put pnpm on PATH");
}

// A tool the launchers start as its native executable: its package at the reviewed version, as the
// root manifest pins it, and the platform package that holds the executable, at the same version.
export interface Tool {
	readonly name: string;
	readonly version: string;
	readonly platform: string;
	// Below the platform package's folder, with / separators.
	readonly binary: string;
}

// The folder pnpm installs `name` at `version` in, below the root's real path.
function storeFolder(root: string, name: string, version: string): string {
	const store = path.join(root, "node_modules", ".pnpm", `${name.replace("/", "+")}@${version}`);
	return path.join(store, "node_modules", ...name.split("/"));
}

// Whether `file`'s real path lies below `folder`, as the platform compares paths.
function below(file: string, folder: string): boolean {
	try {
		const rel = path.relative(folder, realpathSync.native(file));
		return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
	} catch {
		return false;
	}
}

// The tool's executable, found as Node resolves its package from the root manifest. Only the
// reviewed version's own folders in node_modules/.pnpm are taken, by real path, for the package and
// for its platform package: the root's own name and exports, or a workspace package of the tool's
// name that a manifest depends on, would otherwise give a file of the checkout.
function nativeBinary(root: string, tool: Tool): string {
	let manifest: string;
	let found: string;
	let real: string;
	try {
		const fromRoot = createRequire(path.join(root, "package.json"));
		manifest = fromRoot.resolve(`${tool.name}/package.json`);
		found = createRequire(manifest).resolve(`${tool.platform}/${tool.binary}`);
		real = realpathSync.native(root);
	} catch {
		throw new Error(`${tool.name}: ${tool.platform}/${tool.binary} not found; run pnpm install`);
	}
	const own = below(manifest, storeFolder(real, tool.name, tool.version));
	const native = below(found, storeFolder(real, tool.platform, tool.version));
	if (!own || !native) {
		throw new Error(
			`${tool.name}: not the reviewed ${tool.name}@${tool.version} from node_modules/.pnpm; nothing was started`,
		);
	}
	return found;
}

export function turboTool(): Tool {
	const os = process.platform === "win32" ? "windows" : process.platform;
	const arch = process.arch === "x64" ? "64" : process.arch;
	return {
		name: "turbo",
		version: "2.11.8",
		platform: `@turbo/${os}-${arch}`,
		binary: `bin/turbo${exe}`,
	};
}

export function resolveTurbo(root: string): string {
	return nativeBinary(root, turboTool());
}

function isMusl(): boolean {
	const report = process.report.getReport() as { header?: { glibcVersionRuntime?: string } };
	return report.header?.glibcVersionRuntime === undefined;
}

export function biomeTool(): Tool {
	const libc = process.platform === "linux" && isMusl() ? "-musl" : "";
	const platform = `@biomejs/cli-${process.platform}-${process.arch}${libc}`;
	return { name: "@biomejs/biome", version: "2.5.15", platform, binary: `biome${exe}` };
}

export function resolveBiome(root: string): string {
	return nativeBinary(root, biomeTool());
}
