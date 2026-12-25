import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";
import {
	type FileRecord,
	jsonValue,
	noDotComponents,
	noLinks,
	regularBytes,
	text,
} from "../../bundle-hub/src/inventory.ts";
import { type Invocation, type RunOptions, run } from "../../verify/lib/spawn.ts";
import { overlay, RESOURCE_FOLDER } from "./overlay.ts";
import { nestedNativeFiles, runSigningPlan, signingPlan } from "./sign-macos.ts";
import { checkStage, copyStage, measure, recordSigned } from "./stage.ts";
import { hostTarget, type InstallerTarget } from "./targets.ts";

export const NO_APP =
	"apps/app is not in this repository yet, so there is no desktop app to build an installer from";

const REPOSITORY = path.resolve(import.meta.dirname, "../../..");
const TEMPLATES = path.resolve(import.meta.dirname, "../templates");
const FEATURES: readonly string[] = ["desktop"];
const MAX_CONFIG_BYTES = 1024 * 1024;
// release-guard reads no larger artifact.
const MAX_INSTALLER_BYTES = 256 * 1024 * 1024;

type Json = Record<string, unknown>;

const CONFIG_NAMES = { win: "windows", darwin: "macos", linux: "linux" } as const;
const CONFIG_KEYS = [
	"$schema",
	"app",
	"build",
	"bundle",
	"identifier",
	"mainBinaryName",
	"plugins",
	"productName",
	"version",
];
// The app may describe itself. Features, signing, updates, links and extra files are not its to add.
const BUILD_KEYS = [
	"beforeBuildCommand",
	"beforeDevCommand",
	"devUrl",
	"frontendDist",
	"removeUnusedCommands",
];
const BUNDLE_KEYS = [
	"active",
	"category",
	"copyright",
	"icon",
	"license",
	"licenseFile",
	"longDescription",
	"macOS",
	"publisher",
	"shortDescription",
	"targets",
];
const MACOS_KEYS = ["infoPlist", "minimumSystemVersion"];

function only(value: unknown, keys: readonly string[], at: string): Json {
	if (value === undefined) return {};
	if (value === null || typeof value !== "object" || Array.isArray(value))
		throw new Error(`apps/app: ${at} is not an object`);
	const other = Object.keys(value).find((key) => !keys.includes(key));
	if (other !== undefined)
		throw new Error(`apps/app sets ${at}.${other}, which installers do not take from it`);
	return value as Json;
}

function appSettings(
	tauri: string,
	target: InstallerTarget,
): { readonly version: string; readonly productName: string } {
	const system = CONFIG_NAMES[target.platform];
	// Without the .json file for this system, the Tauri CLI reads one of these.
	for (const name of [`tauri.${system}.conf.json5`, `Tauri.${system}.toml`])
		if (existsSync(path.join(tauri, name)))
			throw new Error(`apps/app has ${name}: put its settings in tauri.${system}.conf.json`);
	const settings: Json = {};
	for (const name of ["tauri.conf.json", `tauri.${system}.conf.json`]) {
		const file = path.join(tauri, name);
		if (!existsSync(file)) continue;
		const source = regularBytes(file, MAX_CONFIG_BYTES).toString("utf8");
		const config = only(jsonValue(source), CONFIG_KEYS, name);
		only(config.build, BUILD_KEYS, "build");
		const bundle = only(config.bundle, BUNDLE_KEYS, "bundle");
		only(bundle.macOS, MACOS_KEYS, "bundle.macOS");
		if (Object.hasOwn((config.plugins ?? {}) as object, "updater"))
			throw new Error("apps/app sets plugins.updater, which installers do not take from it");
		Object.assign(settings, config);
	}
	const version = text(settings.version, "the app's version");
	// Tauri also accepts a path to a package.json here.
	if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))
		throw new Error("apps/app must state its version in tauri.conf.json");
	const productName = text(settings.productName, "the app's product name");
	if (!/^[A-Za-z0-9]+$/.test(productName))
		throw new Error("the app's product name must be letters and digits");
	return { version, productName };
}

/** The installed Tauri CLI, which must be the version that the package file pins. */
export function tauriCli(packageFile: string = path.join(import.meta.dirname, "../package.json")): {
	readonly script: string;
	readonly version: string;
} {
	const json = (file: string): Json => JSON.parse(readFileSync(file, "utf8")) as Json;
	const manifest = createRequire(packageFile).resolve("@tauri-apps/cli/package.json");
	const version = text(json(manifest).version, "Tauri CLI version");
	const pins = json(packageFile).devDependencies as Json;
	if (version !== pins["@tauri-apps/cli"])
		throw new Error("the installed Tauri CLI is not the pinned version");
	return { script: path.join(path.dirname(manifest), "tauri.js"), version };
}

// APPLE_ and TAURI_ variables can sign, notarize, redirect or reconfigure a build on their own.
const DROPPED = /^(?:APPLE_|TAURI_|CARGO_BUILD_)|^(?:CARGO_TARGET_DIR|CI|NODE_OPTIONS|NSIS_PATH)$/i;

function buildEnvironment(tauri: string, targetFolder: string): NodeJS.ProcessEnv {
	const kept = Object.entries(process.env).filter(([name]) => !DROPPED.test(name));
	return {
		...Object.fromEntries(kept),
		CI: "true",
		CARGO_TARGET_DIR: targetFolder,
		// Otherwise the CLI prefers a configuration beside src-tauri, which nothing here has checked.
		TAURI_APP_PATH: tauri,
	};
}

/** An existing folder as the disk spells it. The file readers refuse other spellings, even c:\. */
function realFolder(value: string, refusal: string): string {
	try {
		noLinks(value);
		if (lstatSync(value).isDirectory()) return realpathSync.native(value);
	} catch (error) {
		// Only the system's own errors have a code, and they name the whole path.
		if (!(error instanceof Error && "code" in error)) throw error;
	}
	throw new Error(refusal);
}

function newFolder(value: string): string {
	noDotComponents(value);
	const folder = path.resolve(value);
	const refusal = "--out must be a new folder in an existing one";
	const parent = realFolder(path.dirname(folder), refusal);
	if (existsSync(folder)) throw new Error(refusal);
	return path.join(parent, path.basename(folder));
}

function inside(folder: string, file: string): boolean {
	const relative = path.relative(folder, file);
	return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function requireApp(repository: string): string {
	const app = path.join(repository, "apps/app");
	if (!existsSync(path.join(app, "src-tauri/tauri.conf.json"))) throw new Error(NO_APP);
	return app;
}

export interface BuildOptions {
	readonly stage: string;
	readonly out: string;
	readonly repository?: string;
	readonly target?: InstallerTarget;
}

export type Runner = (invocation: Invocation, options?: RunOptions) => Promise<number>;

/**
 * Builds one installer in a private folder and publishes it by renaming that folder to `out`:
 * `files/` with the installer alone, `release.json` for release-guard and `build.json` with what
 * went into it.
 */
export async function buildInstaller(
	options: BuildOptions,
	runner: Runner = run,
): Promise<FileRecord> {
	const app = requireApp(realpathSync.native(options.repository ?? REPOSITORY));
	const tauri = path.join(app, "src-tauri");
	const target = options.target ?? hostTarget();
	const out = newFolder(options.out);
	const { version, productName } = appSettings(tauri, target);
	const cli = tauriCli();
	const stage = checkStage(realFolder(options.stage, "--stage must be an existing folder"), target);
	if (stage.version !== version)
		throw new Error(`the stage is version ${stage.version} and apps/app is version ${version}`);
	if (inside(stage.root, out)) throw new Error("--out must not be inside the stage");
	const command = async (label: string, invocation: Invocation, where?: RunOptions) => {
		const code = await runner(invocation, where);
		if (code !== 0) throw new Error(`${label} failed with exit code ${code}`);
	};
	const work = mkdtempSync(path.join(path.dirname(out), ".installers-"));
	const write = (file: string, value: unknown): string => {
		const destination = path.join(work, file);
		writeFileSync(destination, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
		return destination;
	};
	try {
		const folder = path.join(work, RESOURCE_FOLDER);
		const config = write(
			"overlay.json",
			overlay({ target, stage: folder, app: tauri, templates: TEMPLATES }),
		);
		let copy = copyStage(stage, folder);
		const bundles = path.join(work, "target", target.triple, "release/bundle");
		const args = [
			cli.script,
			"build",
			"--config",
			config,
			"--target",
			target.triple,
			"--features",
			FEATURES.join(","),
			// Apple silicon runs nothing without at least an ad hoc signature.
			...(target.platform === "darwin" ? [] : ["--no-sign"]),
			"--",
			"--locked",
		];
		const env = buildEnvironment(tauri, path.join(work, "target"));
		const bundle = (): Promise<void> =>
			command("the Tauri CLI", { command: process.execPath, args }, { cwd: app, env });
		if (target.platform === "darwin") {
			const nested = nestedNativeFiles(copy);
			const plan = signingPlan({
				stage: folder,
				node: copy.node.path,
				nested,
				app: path.join(bundles, "macos", `${productName}.app`),
			});
			await runSigningPlan(plan, {
				run: (name, args) => command(path.basename(name), { command: name, args }),
				bundle: () => {
					copy = recordSigned(copy, nested);
					return bundle();
				},
			});
		} else await bundle();
		const written = path.join(bundles, target.bundle);
		const found = existsSync(written)
			? readdirSync(written).filter((name) => name.endsWith(target.extension))
			: [];
		const [name] = found;
		if (name === undefined || found.length > 1)
			throw new Error(`the bundler wrote ${found.length} ${target.extension} files instead of one`);
		mkdirSync(path.join(work, "out/files"), { recursive: true });
		renameSync(path.join(written, name), path.join(work, "out/files", name));
		if (lstatSync(path.join(work, "out/files", name)).size > MAX_INSTALLER_BYTES)
			throw new Error("the installer is over 256 MiB, more than release-guard reads");
		const installer = measure(path.join(work, "out/files"), name, MAX_INSTALLER_BYTES);
		write("out/release.json", { schemaVersion: 1, version, artifacts: [installer], npm: [] });
		write("out/build.json", {
			schemaVersion: 1,
			installer,
			target,
			features: FEATURES,
			tauriCli: cli.version,
			node: copy.node,
			inventorySha256: copy.inventorySha256,
		});
		if (existsSync(out)) throw new Error("--out appeared during the build");
		renameSync(path.join(work, "out"), out);
		return installer;
	} finally {
		rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	}
}

const usage = `usage: pnpm --filter @draftyak/installers installers:build --stage <folder> --out <new folder>
  Builds this system's installer from a release stage that bundle-hub made and from apps/app.
  <new folder> gets files/ with the installer, release.json for release-guard and build.json.
  On Windows <new folder> must be on the repository's drive.`;

export async function main(
	argv: readonly string[],
	repository: string = REPOSITORY,
): Promise<number> {
	try {
		const { values } = parseArgs({
			args: argv[0] === "--" ? argv.slice(1) : [...argv],
			options: { stage: { type: "string" }, out: { type: "string" }, help: { type: "boolean" } },
		});
		if (values.help) {
			console.log(usage);
			return 0;
		}
		requireApp(repository);
		if (!values.stage || !values.out) throw new Error("--stage and --out are required");
		const installer = await buildInstaller({ stage: values.stage, out: values.out, repository });
		console.log(`installers: wrote ${installer.path} (${installer.bytes} bytes)`);
		return 0;
	} catch (error) {
		console.error(`installers: ${error instanceof Error ? error.message : "failed"}`);
		return 1;
	}
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
