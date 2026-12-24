import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// This is the complete approved workspace grammar, not an extraction of selected YAML keys.
const WORKSPACE_LINES = [
	"packages:",
	"  - apps/*",
	"  - packages/*",
	"  - plugins/*",
	"  - spikes/*",
	"  - tools/*",
	"minimumReleaseAge: 1440",
	"minimumReleaseAgeExclude: []",
	"allowBuilds: {}",
	"engineStrict: true",
	"savePrefix: ''",
	"verifyDepsBeforeRun: error",
] as const;

export function approvedWorkspace(text: string): boolean {
	if (/\r(?!\n)/.test(text)) return false;
	const lines = text
		.replace(/^\uFEFF/, "")
		.split(/\r?\n/)
		.map((line) => line.replace(/[ \t]+$/, ""))
		.filter((line) => !/^[ \t]*(?:#|$)/.test(line));
	return (
		lines.length === WORKSPACE_LINES.length && lines.every((line, i) => line === WORKSPACE_LINES[i])
	);
}

// The pnpm the root manifest pins (ADR 0001): Corepack and pnpm start the package manager it names.
// A bump edits it with the root manifest.
export const APPROVED_PACKAGE_MANAGER = "pnpm@11.28.6";

const KEY_END = /\s*:/y;

// Whether a JSON text holds a key twice in one object, once JSON decodes its escapes: JSON.parse
// keeps the last value, and another reader could take the first. Each string followed by a colon is
// a key of the innermost object around it; a key that doesn't decode counts as repeated.
export function repeatedKey(text: string): boolean {
	const objects: (Set<string> | null)[] = [];
	for (let at = 0; at < text.length; ) {
		const char = text[at];
		if (char !== '"') {
			if (char === "{") objects.push(new Set());
			else if (char === "[") objects.push(null);
			else if (char === "}" || char === "]") objects.pop();
			at++;
			continue;
		}
		let end = at + 1;
		while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
		const raw = text.slice(at, end + 1);
		at = end + 1;
		KEY_END.lastIndex = at;
		const keys = objects.at(-1);
		if (keys === undefined || keys === null || !KEY_END.test(text)) continue;
		let key: unknown;
		try {
			key = JSON.parse(raw);
		} catch {
			return true;
		}
		if (typeof key !== "string" || keys.has(key)) return true;
		keys.add(key);
	}
	return false;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// Whether a root manifest's text pins the approved pnpm once: a JSON object with no key twice in any
// object, whose packageManager is exactly APPROVED_PACKAGE_MANAGER, and whose devEngines is absent
// or holds only a packageManager that names the same pnpm by name and version alone.
export function approvedManager(text: string): boolean {
	let manifest: unknown;
	try {
		manifest = JSON.parse(text);
	} catch {
		return false;
	}
	if (!isRecord(manifest) || repeatedKey(text)) return false;
	if (manifest.packageManager !== APPROVED_PACKAGE_MANAGER) return false;
	if (!Object.hasOwn(manifest, "devEngines")) return true;
	const engines = manifest.devEngines;
	if (!isRecord(engines) || Object.keys(engines).join(",") !== "packageManager") return false;
	const pinned = engines.packageManager;
	const [name, version] = APPROVED_PACKAGE_MANAGER.split("@");
	return (
		isRecord(pinned) &&
		Object.keys(pinned).toSorted().join(",") === "name,version" &&
		pinned.name === name &&
		pinned.version === version
	);
}

// The spike-import check: no module outside spikes/ imports spike code, by a @draftyak/spike- name
// or by a path into spikes/. It reads these module files, outside node_modules and dist folders.
// Default runs check apps/, packages/ and plugins/ without their reserved files, and the opted-in
// proof checks those (lib/proof.ts).
export const SPIKE_IMPORT_EXTENSIONS: readonly string[] = Object.freeze([
	"ts",
	"tsx",
	"mts",
	"cts",
	"js",
	"jsx",
	"mjs",
	"cjs",
]);
export const SPIKE_IMPORT_SKIPS: readonly string[] = Object.freeze(["node_modules", "dist"]);
const SPIKE_IMPORT = /(?:from|import|require)\s*\(?\s*["'](?:@draftyak\/spike-|[^"']*\bspikes\/)/;
const SPIKE_IMPORT_FILE = new RegExp(`\\.(?:${SPIKE_IMPORT_EXTENSIONS.join("|")})$`);

export function importsSpikeCode(text: string): boolean {
	return SPIKE_IMPORT.test(text);
}

// Whether the check reads this path (/ separators): a module file outside node_modules and dist.
export function spikeImportChecked(file: string): boolean {
	const folders = file.split("/").slice(0, -1);
	return (
		SPIKE_IMPORT_FILE.test(file) && !folders.some((folder) => SPIKE_IMPORT_SKIPS.includes(folder))
	);
}

// The manifest rules: every dependency exact, every package private, and none outside spikes/ on
// spike code. Default runs check them without the reserved packages, whose manifests they never read
// (tools/verify/test/workspace-policy.test.ts), and the opted-in proof checks those (lib/proof.ts).
// An exact version, an exact npm: alias, or a workspace package.
export function exactSpec(spec: string): boolean {
	return (
		spec.startsWith("workspace:") ||
		/^(?:npm:(?:@[\w.-]+\/)?[\w.-]+@)?\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(spec)
	);
}

// By name, through a workspace: or npm: alias, or by a path into spikes/.
export function onSpike([name, spec]: readonly [string, string]): boolean {
	return (
		name.startsWith("@draftyak/spike-") ||
		spec.includes("@draftyak/spike-") ||
		/(?:^|[:/])spikes\//.test(spec)
	);
}

// A package.json in a folder of vendored code, fixtures, vectors or templates, which needn't be private.
export function flagExempt(file: string): boolean {
	return /(?:^|\/)(?:vendor|fixtures|vectors|templates?)\//.test(file);
}

interface Kind {
	isDirectory(): boolean;
	isSymbolicLink(): boolean;
}
interface Entry extends Kind {
	readonly name: string;
}
export type ReadDirectory = (dir: string) => Promise<readonly Entry[]>;
export type StatPath = (target: string) => Promise<Kind>;

const RETRY_DELAY_MS = 100;

const vanished = (error: unknown): boolean =>
	error instanceof Error &&
	"code" in error &&
	(error.code === "ENOENT" || error.code === "ENOTDIR");

const inventoryFailed = (): Error => new Error("file-name inventory failed");

const assertInventoryActive = (signal?: AbortSignal): void => {
	if (signal?.aborted) throw inventoryFailed();
};

// A failed lookup is not absence: filesystem names need not round-trip through strings.
// Confirm the exact entry is absent from a fresh, unambiguous parent listing instead.
async function missingDirectory(
	target: string,
	readDirectory: ReadDirectory,
	statPath: StatPath,
	boundary?: string,
	signal?: AbortSignal,
): Promise<boolean> {
	assertInventoryActive(signal);
	let kind: Kind;
	try {
		kind = await statPath(target);
		assertInventoryActive(signal);
	} catch (error) {
		assertInventoryActive(signal);
		if (!vanished(error)) return false;
		return absentFromParent(target, readDirectory, statPath, boundary, signal);
	}
	if (!kind.isDirectory() || kind.isSymbolicLink()) throw inventoryFailed();
	assertInventoryActive(signal);
	return false;
}

async function absentFromParent(
	target: string,
	readDirectory: ReadDirectory,
	statPath: StatPath,
	boundary?: string,
	signal?: AbortSignal,
): Promise<boolean> {
	assertInventoryActive(signal);
	if (target === boundary || path.dirname(target) === target) return false;
	const parent = path.dirname(target);
	let entries: readonly Entry[];
	try {
		entries = await readDirectory(parent);
		assertInventoryActive(signal);
	} catch {
		assertInventoryActive(signal);
		return missingDirectory(parent, readDirectory, statPath, boundary, signal);
	}
	const names = entries.map((entry) => entry.name);
	assertInventoryActive(signal);
	if (
		names.some(
			(name) =>
				name.length === 0 ||
				!name.isWellFormed() ||
				name.includes("\uFFFD") ||
				path.basename(name) !== name ||
				name === "." ||
				name === "..",
		) ||
		new Set(names).size !== names.length
	)
		return false;
	return !names.includes(path.basename(target));
}

// Directory names only: Git ignore rules and nested repositories cannot hide a copy.
// Links are inspected by name but never traversed outside the physical worktree or into a cycle.
export async function namedFiles(
	basename: string,
	root: string,
	insensitive: boolean = process.platform === "win32",
	readDirectory: ReadDirectory = (dir) => readdir(dir, { withFileTypes: true }),
	statPath: StatPath = (target) => lstat(target),
	readCapacity: () => number = () => 4,
	signal?: AbortSignal,
): Promise<string[]> {
	assertInventoryActive(signal);
	if (!basename || /[/\\\0*?[\]]/.test(basename)) throw new Error("invalid basename");
	root = path.resolve(root);
	const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
	const wanted = insensitive ? basename.toLowerCase() : basename;
	const dotWanted = wanted.charCodeAt(0) === 0x2e;
	const equal = (name: string): boolean => {
		if (!insensitive) return name === wanted;
		// A non-dot ASCII first code unit cannot lowercase to the target's leading dot.
		// Every other name retains the complete comparison, including Unicode expansion.
		if (dotWanted) {
			const first = name.charCodeAt(0);
			if (first <= 0x7f && first !== 0x2e) return false;
		}
		return name.toLowerCase() === wanted;
	};
	const relativeName = (directory: string, name: string): string =>
		directory === "." ||
		directory.endsWith("/") ||
		name === "" ||
		name === "." ||
		name === ".." ||
		name.includes("/")
			? path.posix.join(directory, name)
			: directory === ""
				? name
				: `${directory}/${name}`;
	const attempt = async (target: string): Promise<readonly Entry[] | undefined> => {
		assertInventoryActive(signal);
		try {
			const entries = await readDirectory(target);
			assertInventoryActive(signal);
			return entries;
		} catch {
			assertInventoryActive(signal);
			return undefined;
		}
	};
	// A replacement link or file refuses validation instead of being followed by a retry.
	const gone = (target: string): Promise<boolean> =>
		missingDirectory(target, readDirectory, statPath, root, signal);
	// Other checkouts add and remove folders mid-walk. The root must list; below it, a vanished
	// folder is skipped and any other failed folder is listed once more before validation is refused.
	const retryListing = async (target: string): Promise<readonly Entry[]> => {
		assertInventoryActive(signal);
		const missing = await gone(target);
		assertInventoryActive(signal);
		if (missing) return [];
		if (signal === undefined) await sleep(RETRY_DELAY_MS);
		else await sleep(RETRY_DELAY_MS, undefined, { signal });
		assertInventoryActive(signal);
		const second = await attempt(target);
		assertInventoryActive(signal);
		if (second) {
			let kind: Kind;
			try {
				kind = await statPath(target);
				assertInventoryActive(signal);
			} catch (error) {
				assertInventoryActive(signal);
				if (vanished(error)) {
					const absent = await absentFromParent(target, readDirectory, statPath, root, signal);
					assertInventoryActive(signal);
					if (absent) return [];
				}
				throw inventoryFailed();
			}
			if (!kind.isDirectory() || kind.isSymbolicLink()) throw inventoryFailed();
			assertInventoryActive(signal);
			return second;
		}
		const absent = await gone(target);
		assertInventoryActive(signal);
		if (absent) return [];
		throw new Error("file-name inventory failed");
	};
	type PendingDirectory = {
		readonly directory: string | undefined;
		readonly target: string;
		readonly plain: boolean;
		next?: PendingDirectory;
	};
	let first: PendingDirectory | undefined = { directory: "", target: root, plain: true };
	const found: string[] = [];
	let detachAbort: (() => void) | undefined;
	try {
		await new Promise<void>((resolve, reject) => {
			let active = 0;
			let failed = false;
			const visit = async (
				directory: string | undefined,
				absolute: string,
				plainAncestry: boolean,
			): Promise<void> => {
				try {
					assertInventoryActive(signal);
					let children: readonly Entry[];
					try {
						// Successful reads have one await, without a wrapper promise per directory.
						children = await readDirectory(absolute);
						assertInventoryActive(signal);
					} catch {
						assertInventoryActive(signal);
						if (directory === "") throw inventoryFailed();
						children = await retryListing(absolute);
						assertInventoryActive(signal);
					}
					if (failed) return;
					let discoveredFirst: PendingDirectory | undefined;
					let discoveredLast: PendingDirectory | undefined;
					for (const entry of children) {
						assertInventoryActive(signal);
						const name = entry.name;
						if (typeof name !== "string" || !name.isWellFormed() || name.includes("\uFFFD"))
							throw inventoryFailed();
						const matches = equal(name);
						const descend = entry.isDirectory() && !entry.isSymbolicLink();
						assertInventoryActive(signal);
						// Ordinary files need no relative path; keep normalization for synthetic edge names.
						if (matches || descend) {
							// Ordinary components can extend an already-normalized native target. Keep the
							// original whole-path normalization for every unusual component and descendant.
							const plain =
								plainAncestry &&
								name !== "" &&
								name !== "." &&
								name !== ".." &&
								!/[\\/:\0]/.test(name);
							// Plain queued directories need only their native target. Materialize a relative
							// path for a match or the first unusual component, never by resolving/casefolding.
							const relative =
								matches || !plain
									? relativeName(
											directory ?? absolute.slice(rootPrefix.length).replaceAll(path.sep, "/"),
											name,
										)
									: undefined;
							if (matches) {
								if (relative === undefined) throw inventoryFailed();
								found.push(relative);
							}
							if (!descend) continue;
							let target: string;
							if (plain)
								target = `${absolute}${absolute.endsWith(path.sep) ? "" : path.sep}${name}`;
							else {
								if (relative === undefined) throw inventoryFailed();
								target = path.join(root, relative);
							}
							const pending: PendingDirectory = {
								directory: plain ? undefined : relative,
								target,
								plain,
							};
							if (discoveredLast) discoveredLast.next = pending;
							else discoveredFirst = pending;
							discoveredLast = pending;
						}
					}
					// Keep each listing's order, but descend before older pending siblings instead
					// of retaining every directory in a breadth-level frontier at once.
					assertInventoryActive(signal);
					if (discoveredLast) {
						discoveredLast.next = first;
						first = discoveredFirst;
					}
				} catch {
					failed = true;
					first = undefined;
				} finally {
					active -= 1;
					advance();
				}
			};
			const advance = (): void => {
				let capacity = 0;
				if (!failed) {
					try {
						assertInventoryActive(signal);
						capacity = readCapacity();
						assertInventoryActive(signal);
						if (!Number.isInteger(capacity) || capacity < 1 || capacity > 64)
							throw inventoryFailed();
					} catch {
						failed = true;
						first = undefined;
					}
				}
				// Refill each free slot immediately; a slow sibling must not stall the whole frontier.
				while (!failed && active < capacity && first) {
					const current = first;
					first = current.next;
					active += 1;
					// Passing only values prevents a slow read from retaining a dequeued node's tail.
					void visit(current.directory, current.target, current.plain);
				}
				// Stop admitting work on failure, but drain every read already in flight before settling.
				if (active === 0) {
					if (failed) reject(inventoryFailed());
					else resolve();
				}
			};
			if (signal !== undefined) {
				const abort = (): void => {
					failed = true;
					first = undefined;
					advance();
				};
				signal.addEventListener("abort", abort, { once: true });
				detachAbort = () => signal.removeEventListener("abort", abort);
				if (signal.aborted) abort();
				else advance();
			} else advance();
		});
	} finally {
		detachAbort?.();
	}
	assertInventoryActive(signal);
	return found.toSorted();
}

export interface ListedWorktree {
	readonly directory: string;
	readonly prunable: boolean;
}

/** NUL porcelain preserves whitespace/newlines in paths; malformed or lossy listings refuse. */
export function listedWorktrees(text: string): readonly ListedWorktree[] {
	if (!text.endsWith("\0\0")) throw inventoryFailed();
	const records = text.slice(0, -2).split("\0\0");
	const result = records.map((record) => {
		const fields = record.split("\0");
		const directories = fields.filter((field) => field.startsWith("worktree "));
		const prunable = fields.filter((field) => /^prunable(?: |$)/.test(field));
		const directory = directories[0]?.slice("worktree ".length) ?? "";
		if (
			directories.length !== 1 ||
			fields[0] !== directories[0] ||
			prunable.length > 1 ||
			!path.isAbsolute(directory) ||
			!directory.isWellFormed() ||
			directory.includes("\uFFFD")
		)
			throw inventoryFailed();
		return { directory, prunable: prunable.length === 1 };
	});
	return result;
}

/** A root can disappear only with fresh Git confirmation, never from a failed lookup alone. */
export async function namedWorktreeFiles(
	basename: string,
	root: string,
	refreshWorktrees: () => Promise<readonly ListedWorktree[]>,
	insensitive: boolean = process.platform === "win32",
	readDirectory: ReadDirectory = (dir) => readdir(dir, { withFileTypes: true }),
	statPath: StatPath = (target) => lstat(target),
	readCapacity: () => number = () => 4,
	signal?: AbortSignal,
): Promise<string[]> {
	try {
		assertInventoryActive(signal);
		try {
			const found = await namedFiles(
				basename,
				root,
				insensitive,
				readDirectory,
				statPath,
				readCapacity,
				signal,
			);
			assertInventoryActive(signal);
			const kind = await statPath(root);
			assertInventoryActive(signal);
			if (!kind.isDirectory() || kind.isSymbolicLink()) throw inventoryFailed();
			assertInventoryActive(signal);
			return found;
		} catch {
			assertInventoryActive(signal);
			const missing = await missingDirectory(root, readDirectory, statPath, undefined, signal);
			assertInventoryActive(signal);
			if (!missing) throw inventoryFailed();
		}
		const key = (directory: string): string => {
			if (!path.isAbsolute(directory) || !directory.isWellFormed() || directory.includes("\uFFFD"))
				throw inventoryFailed();
			const resolved = path.resolve(directory);
			return insensitive ? resolved.toLowerCase() : resolved;
		};
		const entries = await refreshWorktrees();
		assertInventoryActive(signal);
		if (entries.length === 0) throw inventoryFailed();
		const keys = entries.map(({ directory, prunable }) => {
			if (typeof prunable !== "boolean") throw inventoryFailed();
			return key(directory);
		});
		if (new Set(keys).size !== keys.length) throw inventoryFailed();
		const registered = entries[keys.indexOf(key(root))];
		if (registered !== undefined && !registered.prunable) throw inventoryFailed();
		assertInventoryActive(signal);
		return [];
	} catch {
		throw inventoryFailed();
	}
}
