import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { message, object, purl, readAs, readJson, type Target } from "./input.ts";
import { type Component, licenseTexts } from "./licenses.ts";

export interface NpmComponent extends Component {
	// The installed copy. Never written out.
	readonly folder: string;
	readonly integrity: string;
}

const lockFile = "pnpm-lock.yaml";

type Block = ReadonlyMap<string, unknown>;

function block(parent: Block, name: string): Block {
	const value = parent.get(name) ?? new Map();
	if (!(value instanceof Map)) throw new Error(`${lockFile}: ${name} is not a block`);
	return value;
}

function readLock(repo: string): Block {
	// The failsafe schema keeps every value as the text pnpm wrote.
	const lock = readAs("YAML", path.join(repo, lockFile), (source) =>
		parse(source, { schema: "failsafe", mapAsMap: true }),
	);
	if (!(lock instanceof Map) || lock.get("lockfileVersion") !== "9.0")
		throw new Error(`${lockFile}: only lockfileVersion 9.0 is supported`);
	return lock;
}

/** Whether pnpm installs an optional package with this os, cpu and libc on the target. */
function fits(entry: Block, { platform, arch }: Target): boolean {
	const system = { os: platform === "win" ? "win32" : platform, cpu: arch, libc: "glibc" };
	return Object.entries(system).every(([field, value]) => {
		const names: unknown = entry.get(field);
		if (names === undefined || (field === "libc" && platform !== "linux")) return true;
		if (!Array.isArray(names)) throw new Error(`${lockFile}: ${field} is not a list`);
		if (names.length === 1 && names[0] === "any") return true;
		if (names.includes(`!${value}`)) return false;
		return names.includes(value) || names.every((name) => String(name).startsWith("!"));
	});
}

/** Where Node finds a dependency of the package in `from`. */
function installed(from: string, name: string): string | undefined {
	for (let folder = from; ; folder = path.dirname(folder)) {
		const found = path.join(folder, "node_modules", name);
		if (existsSync(path.join(found, "package.json"))) return realpathSync(found);
		if (folder === path.dirname(folder)) return undefined;
	}
}

// What the lock file says about a package's dependencies. Any other field may add some.
const fields = new Set([
	"dependencies",
	"optionalDependencies",
	"devDependencies",
	"optional",
	"transitivePeerDependencies",
]);

/** `name@version`, without the peers that pnpm adds in brackets. */
const identity = (key: string): string => key.replace(/\(.*$/, "");

/**
 * The registry packages that the workspace folders in `roots` need in production, through any
 * workspace packages between them. Bundlers may drop some; none is left out here.
 */
export function collectNpm(
	repo: string,
	roots: readonly string[],
	target: Target,
	problems: string[],
): NpmComponent[] {
	const lock = readLock(repo);
	const importers = block(lock, "importers");
	const packages = block(lock, "packages");
	const snapshots = block(lock, "snapshots");
	const components = new Map<string, NpmComponent>();
	const seen = new Set<string>();

	function describe(alias: string, key: string, from: string): NpmComponent {
		const id = identity(key);
		const at = id.lastIndexOf("@");
		const [name, version] = [id.slice(0, at), id.slice(at + 1)];
		const entry = block(packages, id);
		const resolution = block(entry, "resolution");
		const integrity = resolution.get("integrity");
		if (
			resolution.size !== 1 ||
			typeof integrity !== "string" ||
			!/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)
		)
			throw new Error("not locked to an npm registry package");
		if (key.includes("(patch_hash=")) throw new Error("patched, so it is not the published source");
		if ((entry.get("bundledDependencies") ?? "false") !== "false")
			throw new Error(`bundles packages that ${lockFile} does not list`);
		const folder = installed(from, alias);
		if (!folder) throw new Error("not installed");
		const manifest = object(readJson(path.join(folder, "package.json")), "package.json");
		if (manifest.name !== name || manifest.version !== version)
			throw new Error(`the installed copy is ${manifest.name}@${manifest.version}`);
		return {
			ref: purl("npm", name, version),
			name,
			version,
			license: typeof manifest.license === "string" ? manifest.license : "",
			source: `https://registry.npmjs.org/${name}/-/${path.posix.basename(name)}-${version}.tgz`,
			texts: licenseTexts(folder),
			folder,
			integrity,
		};
	}

	function visit(alias: string, version: string, from: string, optional: boolean): void {
		// An alias is locked to the real name and version, anything else to a version alone.
		const key = identity(version).includes("@") ? version : `${alias}@${version}`;
		const entry = packages.get(identity(key));
		const snapshot = snapshots.get(key);
		if (!(entry instanceof Map) || !(snapshot instanceof Map))
			throw new Error(`${lockFile}: no entry for ${key}`);
		if (seen.has(key) || (optional && !fits(entry, target))) return;
		seen.add(key);
		let component: NpmComponent;
		try {
			component = describe(alias, key, from);
		} catch (error) {
			problems.push(`${key}: ${message(error)}`);
			return;
		}
		components.set(component.ref, component);
		follow(key, snapshot, component.folder);
	}

	function follow(owner: string, entry: Block, from: string, workspace?: string): void {
		for (const field of entry.keys())
			if (!fields.has(field))
				throw new Error(`${lockFile}: unsupported field ${field} in ${owner}`);
		for (const field of ["dependencies", "optionalDependencies"]) {
			for (const [name, value] of block(entry, field)) {
				const version: unknown = value instanceof Map ? value.get("version") : value;
				if (typeof version !== "string")
					throw new Error(`${lockFile}: no version for ${name} in ${owner}`);
				if (!version.startsWith("link:"))
					visit(name, version, from, field === "optionalDependencies");
				else if (workspace === undefined) throw new Error(`${lockFile}: ${owner} links ${name}`);
				else include(path.posix.join(workspace, version.slice("link:".length)));
			}
		}
	}

	function include(workspace: string): void {
		if (seen.has(workspace)) return;
		seen.add(workspace);
		const entry = importers.get(workspace);
		const folder = path.join(repo, workspace);
		if (entry instanceof Map && existsSync(path.join(folder, "package.json")))
			follow(workspace, entry, folder, workspace);
		else problems.push(`${workspace}: ships, but is not a workspace package here`);
	}

	for (const root of roots) include(root);
	return [...components.values()];
}
