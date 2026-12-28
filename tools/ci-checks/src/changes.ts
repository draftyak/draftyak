import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { reservedWord, workspacePackageDirs } from "../../../reserved-tests.ts";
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
// Its files but Markdown and evidence, which a pull request may still change.
const postponedImplementation = (file: string): boolean =>
	(file === postponedSpike || file.startsWith(`${postponedSpike}/`)) &&
	!/\.md$/i.test(file) &&
	!file.startsWith(`${postponedSpike}/evidence/`);
const communityFiles = new Set(["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES"]);
const toolchainFiles = new Set(["rust-toolchain.toml", "rust-toolchain"]);
// These decide how the crates/ dependencies are checked, so a change to one has to run that check.
const dependencyCheckFiles = new Set([
	...[
		"cargo-graph",
		"decision",
		"evidence",
		"finite-policy-ci",
		"inputs",
		"known-advisories",
		"mobile-http-policy",
		"native-capture",
		"strict-json",
		"tool-provenance",
	].map((name) => `tools/native-dependency-policy/src/${name}.ts`),
	"tools/verify/steps/rust.ts",
	"tools/ci-checks/src/changes.ts",
]);
// The desktop app embeds pages from outside its crate: those in apps/app, and the one apps/web
// builds for it. Its package.json and turbo.json decide whether that page is built and restored.
// The app's tests start a hub that reads the app's frames with the real hub's own code. They also
// compare the app with what the hub's files say.
const appPages =
	/^apps\/(?:app\/(?!src-tauri\/)|web\/(?:src\/)?desktop\/|web\/(?:package|turbo)\.json$|web\/vite\.desktop\.config\.ts$|hub\/(?:src\/(?:kernel\/(?:master-key|sidecar-frame|sidecar-input)|lifecycle\/(?:desktop-hub|preflight|session)|recovery\/backup-capsule)|test\/lifecycle\/fixtures\/desktop-hub-child)\.ts$|hub\/test\/recovery\/fixtures\/recovery-capsule-v1\.json$)/;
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
	// The reserved controls, the input gate and its start check, the pre-install check, the
	// opted-in proof and the launchers' spawn helpers, which the heavy steps run through: every
	// selected spike's, and the reserved heavy job's proof.
	"reserved-tests.ts",
	"tools/verify/gate.ts",
	"tools/verify/lib/gate.ts",
	"tools/verify/lib/bootstrap.ts",
	"tools/verify/lib/listing.ts",
	"tools/verify/lib/references.ts",
	"tools/verify/lib/discovery.ts",
	"tools/verify/lib/safe-fs.ts",
	"tools/verify/lib/rust-source.ts",
	"tools/verify/lib/imports.ts",
	"tools/verify/lib/allowed.ts",
	"tools/verify/lib/pins.ts",
	"tools/verify/reserved-tripwire.ts",
	"tools/verify/preinstall.ts",
	"tools/verify/lib/hooks.ts",
	"tools/verify/lib/workspace-policy.ts",
	"tools/verify/reserved-proof.ts",
	"tools/verify/lib/proof.ts",
	"tools/verify/lib/spawn.ts",
	"tools/verify/lib/tools.ts",
	"tools/verify/reserved-inventory.json",
	"tools/verify/unreviewed-folders.json",
	"tools/ci-checks/src/changes.ts",
	"tools/ci-checks/src/yaml.ts",
	".github/workflows/ci.yml",
	// The shard's own steps: its plan and receipt, and its browsers' setup, and the helpers they and
	// this file import.
	"tools/ci-checks/src/heavy-shards.ts",
	"tools/ci-checks/src/browser-setup.ts",
	"tools/ci-checks/src/lib.ts",
	"tools/ci-checks/src/app-heavy.ts",
]);
// The folders of shared files: fetch-node, which fetches and checks the Node every spike's heavy step
// runs on.
const sharedSpikeFolders = ["tools/fetch-node/"];
const sharedSpikeFile = (file: string): boolean =>
	sharedSpikeFiles.has(file) || sharedSpikeFolders.some((folder) => file.startsWith(folder));

// The reserved suites must pass (the reserved, reserved-windows and reserved-heavy jobs) on push and
// dispatch and for a change to a reserved path or to a control they run with: the shared files above
// but the root package.json, the lockfile and tsconfig.base.json, the reserved step, profile, receipt
// and inventory check, commit-identity.ts, which that check imports, every vitest.config.ts, the
// kit's turbo.json and the rest of the kit, and biome.json. The root package.json counts only by its
// scripts other than a gate profile's verify:m<N> and by its vitest, turbo, Biome and TypeScript pins,
// read as JSON. A package that a reserved one uses counts too, but for its documents, and so do every
// crate and the Rust toolchain in a checkout that holds a reserved crate: no other job tests that one.
// Any other change runs them as advisory.
const advisoryShared = new Set(["package.json", "pnpm-lock.yaml", "tsconfig.base.json"]);
export const reservedControls: readonly string[] = Object.freeze([
	...[...sharedSpikeFiles].filter((file) => !advisoryShared.has(file)),
	"tools/verify/steps/reserved.ts",
	"tools/verify/profiles/reserved.ts",
	"tools/ci-checks/src/verification-receipt.ts",
	"tools/ci-checks/src/reserved-inventory.ts",
	"tools/ci-checks/src/commit-identity.ts",
	"spikes/kit/turbo.json",
	"biome.json",
]);
const controls = new Set(reservedControls);

export function reservedControl(file: string): boolean {
	return (
		controls.has(file) ||
		path.posix.basename(file) === "vitest.config.ts" ||
		file.startsWith("spikes/kit/")
	);
}

const gateScript = /^verify:m\d+[a-z]?$/;
const toolPins = ["vitest", "turbo", "@biomejs/biome", "typescript"];
const dependencyFields = [
	"dependencies",
	"devDependencies",
	"optionalDependencies",
	"peerDependencies",
];

// The root package.json's scripts but the gate profiles' and its tool pins, as one comparable
// string; null for text that isn't a JSON object whose scripts, if any, are one.
export function reservedManifestFields(text: string | undefined): string | null {
	let parsed: Yaml | undefined;
	try {
		parsed = text === undefined ? undefined : JSON.parse(text);
	} catch {
		return null;
	}
	const manifest = parsed;
	if (!object(manifest)) return null;
	const scripts = manifest.scripts ?? {};
	if (!object(scripts)) return null;
	const kept = Object.entries(scripts)
		.filter(([key]) => !gateScript.test(key))
		.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	const pins = dependencyFields.map((field) => {
		const group = manifest[field];
		return object(group) ? toolPins.map((name) => group[name] ?? null) : (group ?? null);
	});
	return JSON.stringify({ scripts: kept, pins });
}

export type ReservedReason =
	| "event"
	| "every file"
	| "reserved path"
	| "control"
	| "dependency"
	| "crate"
	| "root manifest";

// The folders of the packages that a reserved package uses, directly or through other packages.
export function reservedDependencies(packages: readonly WorkspacePackage[]): readonly string[] {
	const byFolder = new Map(packages.map((pkg) => [pkg.folder, pkg.dependencies]));
	const used = new Set<string>();
	const queue = packages.map((pkg) => pkg.folder).filter((folder) => reservedWord.test(folder));
	for (const folder of queue) {
		for (const dependency of byFolder.get(folder) ?? []) {
			if (used.has(dependency)) continue;
			used.add(dependency);
			queue.push(dependency);
		}
	}
	return [...used].toSorted();
}

// Why the reserved suites must pass, or null when they run as advisory. files is null when no diff
// gave them; manifest reads the root package.json at the two commits that diff compared, packages the
// workspace's own links, and crate whether the checkout holds a reserved crate.
export function reservedRequired(input: {
	readonly event: string;
	readonly files: readonly string[] | null;
	readonly manifest: () => readonly [string | undefined, string | undefined];
	readonly packages: () => readonly WorkspacePackage[];
	readonly crate: () => boolean;
}): ReservedReason | null {
	if (input.event !== "pull_request") return "event";
	if (input.files === null) return "every file";
	if (input.files.some((file) => reservedWord.test(file))) return "reserved path";
	if (input.files.some(reservedControl)) return "control";
	const code = input.files.filter((file) => !isDocs(file));
	if (
		reservedDependencies(input.packages()).some((dir) => code.some((f) => f.startsWith(`${dir}/`)))
	)
		return "dependency";
	if (code.some((f) => f.startsWith("crates/") || toolchainFiles.has(f)) && input.crate())
		return "crate";
	if (input.files.includes("package.json")) {
		const [base, head] = input.manifest().map(reservedManifestFields);
		if (base === null || head === null || base !== head) return "root manifest";
	}
	return null;
}

// Product code, which the gate's slow tests don't read but for the files below: most work on
// repositories they make.
const productFolder = /^(?:apps|crates|docs|packages|plugins)\//;
// Any package's manifest and settings, which tests of the whole workspace read.
const packageSettings =
	/(?:^|\/)(?:package\.json|turbo\.json|tsconfig[^/]*\.json|cargo\.(?:toml|lock)|\.[^/]+)$/i;

// Whether the gate's slow tests (tools/verify/vitest.config.ts) run: on push and dispatch, when no
// diff gave the files, and for a change to anything they read, which is every file but documents and
// product code, and in product code a reserved path, a reserved control, a package's settings and
// each file that tools/verify names, such as one whose reviewed reason a test checks. The gate
// itself checks every job's checkout either way, so the one case that reads the whole real tree,
// product code and all, isn't repeated for any other change.
export function gateTests(
	event: string,
	files: readonly string[] | null,
	named: (file: string) => boolean,
): boolean {
	if (event !== "pull_request" || files === null || files.length === 0) return true;
	return files.some(
		(file) =>
			reservedWord.test(file) ||
			reservedControl(file) ||
			!(isDocs(file) || productFolder.test(file)) ||
			(!isDocs(file) && (packageSettings.test(file) || named(file))),
	);
}

// Whether the gate's code, lists or tests spell a file's path.
export function namedByGate(root: string): (file: string) => boolean {
	const texts = tracked(root)
		.filter((file) => /^tools\/verify\/.+\.(?:ts|json)$/.test(file) && !reservedWord.test(file))
		.map((file) => readFileSync(path.join(root, file), "utf8"));
	return (file) => texts.some((text) => text.includes(file));
}

const reasons: Readonly<Record<ReservedReason, string>> = {
	event: "outside pull requests",
	"every file": "with every file selected",
	"reserved path": "for a reserved path",
	control: "for a reserved control",
	dependency: "for a package that a reserved one uses",
	crate: "for the crates or the Rust toolchain that a reserved crate builds with",
	"root manifest": "for the root package.json's scripts or tool pins",
};

export const RESERVED_INVENTORY = "tools/verify/reserved-inventory.json";

export interface ReservedHeavyShard {
	readonly id: string;
	readonly package: string;
}

// The reserved-heavy job's matrix: one shard per workspace package holding a heavy row of the
// reserved inventory, with a neutral id, or one shard without a package when none does. A row's
// package is the nearest of `packages`, the package folders pnpm-workspace.yaml lists, as the proof
// reads it.
export function reservedHeavyMatrix(
	inventory: string,
	packages: readonly string[],
): { readonly include: readonly ReservedHeavyShard[] } {
	let value: Yaml | undefined;
	try {
		value = JSON.parse(inventory);
	} catch {
		// JSON.parse's message quotes the text, which names reserved files.
		throw new Error("the reserved inventory isn't valid JSON");
	}
	const rows = object(value) ? value.files : undefined;
	if (!Array.isArray(rows)) throw new Error('the reserved inventory has no "files" list');
	const holding = new Set<string>();
	for (const row of rows) {
		if (!object(row) || row.tier !== "heavy") continue;
		const file = String(row.file);
		const [nearest] = packages
			.filter((dir) => file.startsWith(`${dir}/`))
			.toSorted((a, b) => b.length - a.length);
		if (nearest !== undefined) holding.add(nearest);
	}
	const include = [...holding]
		.toSorted()
		.map((dir, index) => ({ id: `package-${String(index + 1).padStart(3, "0")}`, package: dir }));
	return { include: include.length > 0 ? include : [{ id: "none", package: "" }] };
}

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

// A spike's notes and evidence, which its unit tests read, whatever their type: a change to that spike.
const spikeRecords = /^spikes\/[^/]+\/(?:notes|evidence)\//i;
// Markdown and the community files without an extension, but for a spike's notes and evidence. A
// reserved path counts only as Markdown, so any other change to one runs the full CI, the reserved job
// included.
export function isDocs(file: string): boolean {
	if (spikeRecords.test(file)) return false;
	if (/\.md$/i.test(file)) return true;
	if (reservedWord.test(file)) return false;
	return communityFiles.has(file);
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

const lockedPackages = (root: string): readonly WorkspacePackage[] =>
	workspacePackages(readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8"));

const isPackage = (root: string, dir: string): boolean =>
	existsSync(path.join(root, dir, "package.json"));

// Every package under packages/ and plugins/ with a test:heavy script, then tools/verify. A reserved
// package's heavy suites run in the reserved-heavy job.
function heavyPackages(root: string): string[] {
	const dirs = ["packages", "plugins"].flatMap((parent) =>
		existsSync(path.join(root, parent))
			? readdirSync(path.join(root, parent)).map((name) => `${parent}/${name}`)
			: [],
	);
	const heavy = dirs.filter((dir) => {
		if (reservedWord.test(dir) || !isPackage(root, dir)) return false;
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
	packageMetadata: () => readonly WorkspacePackage[] = () => lockedPackages(root),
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
		if (origin === "diff" && postponedImplementation(file))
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
		if (dependencyCheckFiles.has(file) || appPages.test(file)) addWorkspace("crates/Cargo.toml");
		shared ||= sharedSpikeFile(file);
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
		if (app !== undefined && eligibleApplications().includes(app)) withDependents.add(app);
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

export interface Changed {
	readonly files: readonly string[];
	readonly scope: string;
	readonly origin: SelectionOrigin;
}

const diffNames = (root: string, ...range: string[]): string[] =>
	git(["diff", "--name-only", "-z", "--no-renames", ...range], root)
		.split("\0")
		.filter(Boolean);

// The files a run's areas come from. On a pull request's run, those the checked-out test merge changes
// against its first parent, which is exactly the tree the run tests; every tracked file when HEAD isn't a
// merge of two parents, or when the base and the head have other than one merge base, against one of
// which a range would read a merge that reverts code as docs only. On any other run, the base's and the
// head's diff from their merge base. Every tracked file with no base, or one git can't diff against.
export function changedFiles(
	root: string,
	base: string,
	head: string,
	event: string | undefined,
): Changed {
	const every = (why: string): Changed => ({
		files: tracked(root),
		scope: `${why}, so every retained area`,
		origin: "tracked-fallback",
	});
	if (base === "" || /^0+$/.test(base)) return every("no base revision");
	const from = revision(base, "base");
	try {
		if (event === "pull_request") {
			const parents = git(["rev-list", "--parents", "-n", "1", "HEAD"], root).trim().split(/\s+/);
			if (parents.length !== 3) return every("HEAD isn't a merge of two parents");
			const tested: Changed = {
				files: diffNames(root, "HEAD^1", "HEAD"),
				scope: "HEAD^1..HEAD, the tested merge",
				origin: "diff",
			};
			// classify refuses the postponed spike's implementation, however many merge bases there are.
			if (tested.files.some(postponedImplementation)) return tested;
			const bases = git(["merge-base", "--all", from, head], root).split(/\s+/).filter(Boolean);
			if (bases.length !== 1) return every(`${bases.length} merge bases of the base and the head`);
			return tested;
		}
		const range = `${from}...${head}`;
		return { files: diffNames(root, range), scope: range, origin: "diff" };
	} catch (error) {
		return every(`diff failed (${error instanceof Error ? error.message : error})`);
	}
}

// The root package.json's text at a commit; undefined where git shows none.
function rootManifest(root: string, commit: string): string | undefined {
	try {
		return git(["show", `${commit}:package.json`], root);
	} catch {
		return undefined;
	}
}

function main(argv: readonly string[]): number {
	const args = cliArgs(argv, ["base", "head"]);
	const root = git(["rev-parse", "--show-toplevel"]).trim();
	const base = args.base ?? process.env.BASE_SHA ?? "";
	const head = revision(args.head ?? (process.env.HEAD_SHA || "HEAD"), "head");
	const event = process.env.GITHUB_EVENT_NAME;
	const { files, scope, origin } = changedFiles(root, base, head, event);
	const areas = classify(files, root, undefined, undefined, origin);
	const names = areaNames(areas);
	console.log(`changes: ${scope}: ${files.length} files: ${names.join(", ") || "no areas"}`);
	console.log(`changes: ${postponedHeavyDisposition}`);
	const reason = reservedRequired({
		event: event ?? "",
		files: origin === "diff" ? files : null,
		manifest: () => [rootManifest(root, "HEAD^1"), rootManifest(root, "HEAD")],
		packages: () => lockedPackages(root),
		crate: () =>
			tracked(root).some((file) => file.startsWith("crates/") && reservedWord.test(file)),
	});
	const reserved =
		reason === null
			? "advisory: no reserved path, reserved control, package or crate a reserved one uses, root script or tool pin changed"
			: `required ${reasons[reason]}`;
	console.log(`changes: the reserved suites are ${reserved}`);
	const withGateTests = gateTests(event ?? "", origin === "diff" ? files : null, namedByGate(root));
	const gateLine = withGateTests
		? "The gate's slow tests run."
		: "The gate's slow tests are left out: nothing they read changed.";
	console.log(`changes: ${gateLine}`);
	const reservedHeavy = reservedHeavyMatrix(
		readFileSync(path.join(root, RESERVED_INVENTORY), "utf8"),
		workspacePackageDirs(root),
	);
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
		"reserved-required": String(reason !== null),
		"reserved-heavy-matrix": JSON.stringify(reservedHeavy),
		"gate-tests": String(withGateTests),
		heavy: areas.heavy.join("\n"),
		"template-smoke": String(areas.templateSmoke),
	});
	appendSummary(
		`### Changed areas\n\n${names.map((name) => `- ${name}`).join("\n") || "none"}\n\n${postponedHeavyDisposition}\n\nThe reserved suites are ${reserved}.\n\n${gateLine}`,
	);
	return 0;
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) await runCli("changes", () => main(process.argv.slice(2)));
