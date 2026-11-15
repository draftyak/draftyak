import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { changedApplication, heavyApplications } from "./app-heavy.ts";
import { appendSummary, cliArgs, git, revision, runCli, setOutputs } from "./lib.ts";
import { parseYaml, type Yaml } from "./yaml.ts";

export interface Areas {
	readonly docsOnly: boolean;
	readonly ts: boolean;
	readonly workflows: boolean;
	readonly rust: readonly string[];
	readonly spikes: readonly string[];
	// Turbo filters for the product packages whose test:heavy `full` runs.
	readonly heavy: readonly string[];
	readonly templateSmoke: boolean;
	// Rust that no Cargo.toml builds: sources and lock files outside every workspace, and Cargo
	// manifests under another name.
	readonly strayRust: readonly string[];
}

export type SelectionOrigin = "diff" | "tracked-fallback";

const postponedSpike = "spikes/s12-sms";
const postponedHeavyDisposition = `${postponedSpike} test:heavy is postponed and not run for the desktop pilot.`;
const communityFiles = new Set(["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES"]);
const toolchainFiles = new Set(["rust-toolchain.toml", "rust-toolchain"]);
// Every heavy suite depends on these; so does pnpm-lock.yaml when no package.json changed.
const globalFiles = new Set([
	".node-version",
	"tools/fetch-node/versions.json",
	"pnpm-workspace.yaml",
	"package.json",
	"turbo.json",
	"tsconfig.base.json",
	"vitest.shared.ts",
]);
const protocol = "packages/protocol";
const transportTests = "tools/transport-tests";
const smokePackages = new Set([
	"packages/create-plugin",
	"packages/plugin-testkit",
	"packages/sdk",
]);
const inCrates = (workspace: string): boolean =>
	workspace === "crates" || workspace.startsWith("crates/");
const sharedSpikeFiles = new Set([
	".node-version",
	"package.json",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	".npmrc",
	"turbo.json",
	"tsconfig.json",
	"tsconfig.base.json",
	"vitest.config.ts",
	"vitest.shared.ts",
	"tools/verify/turbo.ts",
	"tools/ci-checks/src/changes.ts",
	"tools/ci-checks/src/yaml.ts",
	".github/workflows/ci.yml",
]);

// Resolved workspace edges only; external dependencies are irrelevant to the reverse graph.
export interface WorkspacePackage {
	readonly folder: string;
	readonly dependencies: readonly string[];
}

const folderName = (folder: string): boolean =>
	folder === "." ||
	folder.split("/").every((part) => /^[a-z0-9_@.-]+$/i.test(part) && part !== "." && part !== "..");
const object = (value: Yaml | undefined): value is { [key: string]: Yaml } =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// Only the lockfile's importer metadata is needed. No package manifest or package code is read.
// Adapt folder keys and empty maps to the strict workflow YAML subset; unsupported YAML refuses.
export function workspacePackages(source: string): WorkspacePackage[] {
	const headers = [...source.matchAll(/^importers:\s*$/gm)];
	if (headers.length !== 1) throw new Error("expected one lockfile importers map");
	const start = headers[0]?.index ?? 0;
	const tail = source.slice(start).split(/\r?\n/);
	const end = tail.findIndex((line, index) => index > 0 && /^[^\s#]/.test(line));
	const lines = tail.slice(0, end < 0 ? undefined : end).map((line) => {
		if (/^\s*['"]?__proto__['"]?:/.test(line)) throw new Error("invalid importer key");
		const folder = /^ {2}([^'" ].*?):(?=\s|$)/.exec(line);
		if (folder) line = `  ${JSON.stringify(folder[1])}:${line.slice(folder[0].length)}`;
		return line.replace(/:\s*\{\}\s*(?:#.*)?$/, ":");
	});
	const parsed = parseYaml(lines.join("\n")).value;
	if (!object(parsed) || !object(parsed.importers))
		throw new Error("invalid lockfile importers map");
	const folders = new Set(Object.keys(parsed.importers));
	return Object.entries(parsed.importers).map(([folder, entry]) => {
		if (!folderName(folder) || (entry !== null && !object(entry)))
			throw new Error("invalid importer folder");
		const dependencies = new Set<string>();
		for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
			const group = object(entry) ? entry[field] : undefined;
			if (group === undefined || group === null) continue;
			if (!object(group)) throw new Error("invalid importer dependencies");
			for (const dependency of Object.values(group)) {
				if (!object(dependency) || typeof dependency.version !== "string")
					throw new Error("invalid importer dependency");
				const version = dependency.version;
				if (!version.startsWith("link:")) {
					if (
						typeof dependency.specifier === "string" &&
						dependency.specifier.startsWith("workspace:")
					)
						throw new Error("unresolved workspace dependency");
					continue;
				}
				const link = version.slice(5);
				const target = path.posix.normalize(path.posix.join(folder, link));
				if (!link || path.posix.isAbsolute(link) || !folderName(target) || !folders.has(target))
					throw new Error("invalid workspace link");
				dependencies.add(target);
			}
		}
		return { folder, dependencies: [...dependencies].sort() };
	});
}

// Include each changed package's transitive consumers, including test-only consumers. Metadata is
// injected so graph decisions can be checked without inspecting or executing any package's code.
export function consumingSpikes(
	changed: readonly string[],
	packages: readonly WorkspacePackage[],
): string[] {
	const byFolder = new Map<string, WorkspacePackage>();
	for (const pkg of packages) {
		if (
			!folderName(pkg.folder) ||
			!Array.isArray(pkg.dependencies) ||
			pkg.dependencies.some((folder) => typeof folder !== "string" || !folderName(folder)) ||
			byFolder.has(pkg.folder)
		) {
			throw new Error("invalid or ambiguous workspace selection metadata");
		}
		byFolder.set(pkg.folder, pkg);
	}
	const allSpikes = packages.filter((pkg) => pkg.folder.startsWith("spikes/"));
	// A deleted or newly added package can lack current metadata. Select every spike rather than
	// silently losing its possible consumers while the workspace is changing.
	if (changed.some((folder) => !byFolder.has(folder))) {
		return allSpikes.map((pkg) => pkg.folder).sort();
	}
	const selected = new Set(changed);
	const queue = [...changed];
	for (const folder of queue) {
		for (const candidate of packages) {
			if (candidate.dependencies.includes(folder) && !selected.has(candidate.folder)) {
				selected.add(candidate.folder);
				queue.push(candidate.folder);
			}
		}
	}
	return allSpikes
		.filter((pkg) => selected.has(pkg.folder))
		.map((pkg) => pkg.folder)
		.sort();
}

// Markdown, the community files without an extension, and spike evidence.
export function isDocs(file: string): boolean {
	return /\.md$/i.test(file) || communityFiles.has(file) || /^spikes\/[^/]+\/evidence\//.test(file);
}

// Only unambiguous literal workspace metadata can associate an external package with crates/.
// Cargo still validates the complete manifests when the selected Rust job builds the workspace.
function cargoSections(source: string): { package?: string; workspace?: string } | undefined {
	if (source.includes('"""') || source.includes("'''")) return undefined;
	const sections: { package?: string[]; workspace?: string[] } = {};
	let current: "package" | "workspace" | undefined;
	for (const raw of source.split(/\r?\n/)) {
		const line = raw.replace(/"(?:[^"\\]|\\.)*"|'[^']*'|#.*/g, (part) =>
			part.startsWith("#") ? "" : part,
		);
		if (line.trimStart().startsWith("[")) {
			const name = /^\s*\[(package|workspace)\]\s*$/.exec(line)?.[1];
			current = name === "package" || name === "workspace" ? name : undefined;
			if (current) {
				if (sections[current] !== undefined) return undefined;
				sections[current] = [];
			}
		} else if (current) sections[current]?.push(line);
	}
	return {
		package: sections.package?.join("\n"),
		workspace: sections.workspace?.join("\n"),
	};
}

function cargoValue(
	section: string,
	key: "workspace" | "members" | "exclude",
): { present: boolean; value: string } | undefined {
	const pattern = new RegExp(`^[ \\t]*(?:${key}|"${key}"|'${key}')[ \\t]*=[ \\t]*`, "gm");
	const matches = [...section.matchAll(pattern)];
	if (matches.length === 0) return { present: false, value: "" };
	if (matches.length !== 1) return undefined;
	const match = matches[0];
	return match === undefined
		? undefined
		: { present: true, value: section.slice((match.index ?? 0) + match[0].length) };
}

const cargoPath = (value: string): string | undefined =>
	/^(['"])([a-z0-9_@./-]+)\1$/i.exec(value.trim())?.[2];

function cargoPaths(value: string): string[] | undefined {
	const array = /^\[([\s\S]*?)\][ \t]*(?:\n|$)/.exec(value);
	if (array?.[1] === undefined) return undefined;
	if (array[1].trim() === "") return [];
	const entries = array[1].split(",");
	if (entries.at(-1)?.trim() === "") entries.pop();
	const paths = entries.map(cargoPath);
	return paths.every((entry): entry is string => entry !== undefined) ? paths : undefined;
}

function cargoDirectory(base: string, value: string): string | undefined {
	if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) return undefined;
	const directory = path.posix.normalize(path.posix.join(base, value)).replace(/\/+$/, "");
	return directory !== "." && folderName(directory) ? directory : undefined;
}

function containedCargo(root: string, directory: string): string | undefined {
	try {
		const actualRoot = realpathSync(root);
		const expected = path.resolve(actualRoot, directory, "Cargo.toml");
		const actual = realpathSync(expected);
		const relative = path.relative(actualRoot, actual);
		if (
			path.isAbsolute(relative) ||
			relative === ".." ||
			relative.startsWith(`..${path.sep}`) ||
			path.relative(expected, actual) !== ""
		)
			return undefined;
		return actual;
	} catch {
		return undefined;
	}
}

function externalCratesWorkspace(root: string, member: string, source: string): string | undefined {
	const declaration = cargoSections(source);
	if (declaration?.package === undefined || !containedCargo(root, member)) return undefined;
	const pointer = cargoValue(declaration.package, "workspace");
	if (!pointer?.present) return undefined;
	const value = cargoPath(pointer.value.split("\n", 1)[0] ?? "");
	if (value === undefined || cargoDirectory(member, value) !== "crates") return undefined;
	const manifest = containedCargo(root, "crates");
	if (manifest === undefined) return undefined;
	const workspace = cargoSections(readFileSync(manifest, "utf8"));
	if (workspace?.workspace === undefined) return undefined;
	// An explicit pointer on the proposed workspace root is not another edge to follow.
	if (
		workspace.package !== undefined &&
		cargoValue(workspace.package, "workspace")?.present !== false
	)
		return undefined;
	const members = cargoValue(workspace.workspace, "members");
	const excluded = cargoValue(workspace.workspace, "exclude");
	if (!members?.present || excluded === undefined) return undefined;
	const memberPaths = cargoPaths(members.value);
	const excludedPaths = excluded.present ? cargoPaths(excluded.value) : [];
	if (memberPaths === undefined || excludedPaths === undefined) return undefined;
	const resolved = memberPaths.map((entry) => cargoDirectory("crates", entry));
	const exclusions = excludedPaths.map((entry) => cargoDirectory("crates", entry));
	if (resolved.includes(undefined) || exclusions.includes(undefined)) return undefined;
	if (new Set(resolved.map((entry) => entry?.toLowerCase())).size !== resolved.length)
		return undefined;
	if (!resolved.includes(member)) return undefined;
	if (
		exclusions.some(
			(entry) => entry !== undefined && (member === entry || member.startsWith(`${entry}/`)),
		)
	)
		return undefined;
	return "crates";
}

// The nearest ancestor workspace still wins; otherwise accept a proven external crates member,
// else the nearest package. Each Rust spike is its own workspace; the repo root never is one.
export function rustWorkspace(root: string, file: string): string | undefined {
	if (path.posix.isAbsolute(file)) {
		throw new Error("Rust workspace paths must be repository-relative");
	}
	let nearest: string | undefined;
	let external: string | undefined;
	for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir)) {
		const manifest = path.join(root, dir, "Cargo.toml");
		if (!existsSync(manifest)) continue;
		const source = readFileSync(manifest, "utf8");
		if (/^\s*\[workspace\]/m.test(source)) return dir;
		if (nearest === undefined) {
			nearest = dir;
			// An external member's own lock is ignored by its workspace, so it is not covered.
			if (path.posix.basename(file) !== "Cargo.lock")
				external = externalCratesWorkspace(root, dir, source);
		}
	}
	return external ?? nearest;
}

// cargo reads only manifests named Cargo.toml, so a [package] or [workspace] table in any other
// TOML file is a manifest that no rust step would ever build.
const cargoTable = /^[ \t]*\[(?:package|workspace)\][ \t]*(?:#.*)?$/m;
function strayRustFile(root: string, file: string, inWorkspace: boolean): boolean {
	const full = path.join(root, file);
	if (!existsSync(full)) return false;
	const base = path.posix.basename(file);
	if (file.endsWith(".toml") && base !== "Cargo.toml")
		return cargoTable.test(readFileSync(full, "utf8"));
	return !inWorkspace && (file.endsWith(".rs") || base === "Cargo.lock");
}

function tracked(root: string): string[] {
	return git(["ls-files", "-z"], root).split("\0").filter(Boolean);
}

const isPackage = (root: string, dir: string): boolean =>
	existsSync(path.join(root, dir, "package.json"));

// Every package under packages/ and plugins/ with a test:heavy script, then tools/verify.
function heavyPackages(root: string): string[] {
	const dirs = ["packages", "plugins"].flatMap((parent) =>
		existsSync(path.join(root, parent))
			? readdirSync(path.join(root, parent)).map((name) => `${parent}/${name}`)
			: [],
	);
	const heavy = dirs.filter((dir) => {
		if (!isPackage(root, dir)) return false;
		const manifest = JSON.parse(readFileSync(path.join(root, dir, "package.json"), "utf8"));
		return typeof manifest?.scripts?.["test:heavy"] === "string";
	});
	return [
		...heavy,
		...(isPackage(root, "tools/verify") ? ["tools/verify"] : []),
		...(isPackage(root, transportTests) ? [requiredTransportTests(root)] : []),
	];
}

function requiredTransportTests(root: string): string {
	const file = path.join(root, transportTests, "package.json");
	if (!existsSync(file) || !existsSync(path.join(root, "crates/Cargo.toml")))
		throw new Error("Required native-store test package or Rust workspace is missing");
	const manifest = JSON.parse(readFileSync(file, "utf8"));
	if (manifest?.scripts?.["test:heavy"] !== "vitest run --mode heavy")
		throw new Error("Required native-store heavy test command is missing or invalid");
	return transportTests;
}

// Rust kept tests and clippy run in their spike's test:heavy, so a Rust workspace selects its spike
// and a spike selects its workspaces (for the toolchain and cache steps). crates/ is checked by the
// rust verify profile, and packages/protocol's cross-language tests need its toolchain.
export function classify(
	files: readonly string[],
	root: string,
	allFiles: () => readonly string[] = () => tracked(root),
	packageMetadata: () => readonly WorkspacePackage[] = () =>
		workspacePackages(readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8")),
	origin: SelectionOrigin = "diff",
): Areas {
	if (origin !== "diff" && origin !== "tracked-fallback")
		throw new Error("invalid change selection origin");
	let docsOnly = files.length > 0;
	let ts = false;
	let workflows = false;
	let global = false;
	let globalApplications = false;
	let templateSmoke = false;
	const rust = new Set<string>();
	const spikes = new Set<string>();
	const alone = new Set<string>();
	const strayRust = new Set<string>();
	const withDependents = new Set<string>();
	let applications: readonly string[] | undefined;
	const eligibleApplications = (): readonly string[] => (applications ??= heavyApplications(root));
	const changedPackages = new Set<string>();
	let packages: readonly WorkspacePackage[] | undefined;
	const graph = (): readonly WorkspacePackage[] => {
		if (!packages) {
			packages = packageMetadata();
			consumingSpikes([], packages);
		}
		return packages;
	};
	let shared = false;
	let manifests: readonly string[] | undefined;
	const allManifests = (): readonly string[] =>
		(manifests ??= allFiles().filter((file) => path.posix.basename(file) === "Cargo.toml"));
	const addSpike = (file: string): void => {
		const owner = graph()
			.filter((pkg) => pkg.folder !== "." && file.startsWith(`${pkg.folder}/`))
			.sort((a, b) => b.folder.length - a.folder.length)[0]?.folder;
		if (owner) changedPackages.add(owner);
		const spike = owner?.startsWith("spikes/")
			? owner
			: /^spikes\/[^/]+\//.exec(file)?.[0].slice(0, -1);
		if (spike) spikes.add(spike);
	};
	// crates/ is one workspace, whatever its manifests say: the rust step checks it as a whole and
	// fails on a Cargo.toml that isn't the root or a member.
	const inCratesWorkspace = (file: string): boolean =>
		file.startsWith("crates/") && allManifests().some((manifest) => manifest.startsWith("crates/"));
	const addWorkspace = (file: string): boolean => {
		const workspace = inCratesWorkspace(file) ? "crates" : rustWorkspace(root, file);
		if (workspace === undefined) return false;
		rust.add(workspace);
		addSpike(`${workspace}/`);
		return true;
	};
	const noPackageJson = !files.some((file) => path.posix.basename(file) === "package.json");
	const hasTransport = (): boolean =>
		existsSync(path.join(root, "crates/draftyak-transport/Cargo.toml"));
	for (const file of files) {
		if (isDocs(file)) continue;
		if (origin === "diff" && (file === postponedSpike || file.startsWith(`${postponedSpike}/`)))
			throw new Error(
				`postponed spike implementation requires a separate disposition: ${postponedSpike}`,
			);
		docsOnly = false;
		if (
			file.startsWith("crates/draftyak-transport/") ||
			file.startsWith(`${transportTests}/`) ||
			((file === "crates/Cargo.toml" || file === "crates/Cargo.lock" || toolchainFiles.has(file)) &&
				hasTransport())
		) {
			alone.add(requiredTransportTests(root));
			rust.add("crates");
		}
		shared ||= sharedSpikeFiles.has(file);
		if (file.startsWith(".github/")) workflows = true;
		else if (toolchainFiles.has(file)) {
			for (const manifest of allManifests()) addWorkspace(manifest);
			alone.add(protocol);
		} else {
			const inWorkspace = addWorkspace(file);
			if (!inWorkspace) ts = true;
			if (strayRustFile(root, file, inWorkspace)) strayRust.add(file);
		}
		if (globalFiles.has(file) || (file === "pnpm-lock.yaml" && noPackageJson)) global = true;
		// App dependency changes can share a lockfile update with an unrelated package manifest.
		// Keep existing package selection, while never losing the bounded app suites in that case.
		if (globalFiles.has(file) || file === "pnpm-lock.yaml") globalApplications = true;
		const app = changedApplication(file);
		if (app !== undefined && eligibleApplications().includes(app)) {
			withDependents.add(app);
			// Doctor's compiled consumer builds the CLI without a production workspace back-edge.
			if (app === "apps/cli" && eligibleApplications().includes("tools/doctor"))
				alone.add("tools/doctor");
		}
		const pkg = /^(?:packages|plugins)\/[^/]+(?=\/)/.exec(file)?.[0];
		if (pkg !== undefined && isPackage(root, pkg)) withDependents.add(pkg);
		if (pkg !== undefined && smokePackages.has(pkg)) templateSmoke = true;
		// Protocol's cross-language tests cover crates/ and the shared vectors; its dependents don't.
		if (file.startsWith("crates/") || file.startsWith("spec/vectors/")) alone.add(protocol);
		addSpike(file);
	}
	if (!docsOnly && files.length > 0) {
		const selected = shared
			? graph()
					.filter((pkg) => pkg.folder.startsWith("spikes/"))
					.map((pkg) => pkg.folder)
			: consumingSpikes([...changedPackages, ...spikes], graph());
		spikes.clear();
		for (const spike of selected) spikes.add(spike);
	}
	for (const spike of [...spikes]) {
		for (const manifest of allManifests()) {
			if (manifest.startsWith(`${spike}/`)) addWorkspace(manifest);
		}
	}
	if (global) {
		templateSmoke = true;
		for (const dir of heavyPackages(root)) alone.add(dir);
	}
	if (globalApplications) {
		for (const dir of eligibleApplications()) alone.add(dir);
	}
	const heavy = [
		...[...withDependents].map((dir) => `...{./${dir}}`),
		...[...alone]
			.filter((dir) => !withDependents.has(dir) && isPackage(root, dir))
			.map((dir) => `./${dir}`),
	];
	if (withDependents.has(protocol) || heavy.includes(`./${protocol}`)) {
		for (const manifest of allManifests()) {
			if (manifest.startsWith("crates/")) addWorkspace(manifest);
		}
	}
	// Keep workspace/static and Rust classification intact; only the Android SMS heavy task
	// is postponed for the desktop pilot. Retained transitive consumers remain selected.
	spikes.delete(postponedSpike);
	return {
		docsOnly,
		ts,
		workflows,
		rust: [...rust].sort(),
		spikes: [...spikes].sort(),
		heavy: heavy.sort(),
		templateSmoke,
		strayRust: [...strayRust].sort(),
	};
}

// Rust workspaces outside every spike package and crates/: no job would run their tests.
export function untestedRust(areas: Areas): string[] {
	return areas.rust.filter(
		(ws) => !inCrates(ws) && !areas.spikes.some((spike) => `${ws}/`.startsWith(`${spike}/`)),
	);
}

export function areaNames(areas: Areas): string[] {
	if (areas.docsOnly) return ["docs-only"];
	return [
		...(areas.ts ? ["ts"] : []),
		...(areas.workflows ? ["workflows"] : []),
		...areas.rust.map((workspace) => `rust:${workspace}`),
		...areas.spikes,
		...areas.heavy.map((filter) => `heavy:${filter}`),
		...(areas.templateSmoke ? ["template-smoke"] : []),
	];
}

function main(argv: readonly string[]): number {
	const args = cliArgs(argv, ["base", "head"]);
	const root = git(["rev-parse", "--show-toplevel"]).trim();
	const base = args.base ?? process.env.BASE_SHA ?? "";
	const head = revision(args.head ?? (process.env.HEAD_SHA || "HEAD"), "head");
	let files: readonly string[];
	let scope: string;
	let origin: SelectionOrigin = "diff";
	if (base === "" || /^0+$/.test(base)) {
		files = tracked(root);
		origin = "tracked-fallback";
		scope = "no base revision, so every retained area";
	} else {
		const range = `${revision(base, "base")}...${head}`;
		try {
			files = git(["diff", "--name-only", "-z", "--no-renames", range], root)
				.split("\0")
				.filter(Boolean);
			scope = range;
		} catch (error) {
			files = tracked(root);
			origin = "tracked-fallback";
			scope = `diff failed (${error instanceof Error ? error.message : error}), so every retained area`;
		}
	}
	const areas = classify(files, root, undefined, undefined, origin);
	const names = areaNames(areas);
	console.log(`changes: ${scope}: ${files.length} files: ${names.join(", ") || "no areas"}`);
	console.log(`changes: ${postponedHeavyDisposition}`);
	const untested = untestedRust(areas);
	if (untested.length > 0) {
		console.log(`changes: no spike package's test:heavy or crates/ runs ${untested.join(", ")}`);
		return 1;
	}
	if (areas.strayRust.length > 0) {
		const stray = areas.strayRust.join(", ");
		console.log(`changes: no Cargo.toml builds ${stray}, so nothing tests it`);
		return 1;
	}
	setOutputs({
		areas: JSON.stringify(names),
		"docs-only": String(areas.docsOnly),
		ts: String(areas.ts),
		workflows: String(areas.workflows),
		rust: areas.rust.join("\n"),
		spikes: areas.spikes.join("\n"),
		heavy: areas.heavy.join("\n"),
		"template-smoke": String(areas.templateSmoke),
	});
	appendSummary(
		`### Changed areas\n\n${names.map((name) => `- ${name}`).join("\n") || "none"}\n\n${postponedHeavyDisposition}`,
	);
	return 0;
}

if (import.meta.main) await runCli("changes", () => main(process.argv.slice(2)));
