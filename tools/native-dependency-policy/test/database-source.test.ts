import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseObservation } from "../src/database-source.ts";

const network = vi.hoisted(() => ({
	status: 200,
	media: "application/vnd.github.sha",
	body: Buffer.alloc(0),
	stall: false,
	calls: [] as { url: unknown; options: unknown }[],
}));
const fileSystem = vi.hoisted(() => ({
	statHook: undefined as ((filename: string) => Promise<void>) | undefined,
	directoryNamesHook: undefined as
		| ((directory: string, names: string[]) => string[] | Promise<string[]>)
		| undefined,
	openHook: undefined as
		| ((filename: string, open: () => Promise<fs.FileHandle>) => Promise<fs.FileHandle>)
		| undefined,
}));
type DirectoryCache = {
	entries: Map<
		string,
		{ names: number; characters: number; byFoldedName: ReadonlyMap<string, string | null> }
	>;
	names: number;
	characters: number;
};
const directoryCache = vi.hoisted(() => ({ shared: undefined as DirectoryCache | undefined }));
vi.mock("node:async_hooks", async (original) => {
	const actual = await original<typeof import("node:async_hooks")>();
	class TestAsyncLocalStorage<T> extends actual.AsyncLocalStorage<T> {
		override run<R, Args extends unknown[]>(
			store: T,
			callback: (...args: Args) => R,
			...args: Args
		): R {
			const shared = directoryCache.shared;
			if (
				shared &&
				typeof store === "object" &&
				store !== null &&
				"entries" in store &&
				store.entries instanceof Map &&
				"names" in store &&
				store.names === 0 &&
				"characters" in store &&
				store.characters === 0
			)
				return super.run(shared as unknown as T, callback, ...args);
			return super.run(store, callback, ...args);
		}
	}
	return { ...actual, AsyncLocalStorage: TestAsyncLocalStorage };
});
vi.mock("node:fs/promises", async (original) => {
	const actual = await original<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			const result = await actual.lstat(...args);
			await fileSystem.statHook?.(String(args[0]));
			return result;
		},
		readdir: async (
			directory: Parameters<typeof actual.readdir>[0],
			options?: Parameters<typeof actual.readdir>[1],
		) => {
			if (options !== undefined) return actual.readdir(directory, options);
			const names = await actual.readdir(directory);
			return fileSystem.directoryNamesHook?.(String(directory), names) ?? names;
		},
		open: async (...args: Parameters<typeof actual.open>) => {
			const open = () => actual.open(...args);
			return fileSystem.openHook?.(String(args[0]), open) ?? open();
		},
	};
});
const gitDiagnostics = vi.hoisted(() => ({
	commands: [] as {
		stage: string;
		exit: number | null;
		signal: string | null;
		stdinError: string | null;
		stdinMode: string;
		stderrBytes: number;
		reasons: string[];
	}[],
}));
vi.mock("node:child_process", async (original) => {
	const actual = await original<typeof import("node:child_process")>();
	return {
		...actual,
		spawn: (
			command: string,
			args: readonly string[],
			options: import("node:child_process").SpawnOptions,
		) => {
			const child = actual.spawn(command, args, options);
			const stage = ["--version", "rev-parse", "ls-tree", "cat-file"].find((arg) =>
				args.includes(arg),
			);
			let stderr = "";
			let stderrBytes = 0;
			let stdinError: string | null = null;
			child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
				stdinError = /^[A-Z_]+$/.test(error.code ?? "") ? (error.code ?? null) : "OTHER";
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				stderrBytes += chunk.length;
				if (stderr.length < 65_536)
					stderr += chunk.toString("utf8").slice(0, 65_536 - stderr.length);
			});
			child.once("close", (exit, signal) => {
				const reasons = [
					["HOME_REQUIRED", /HOME[^\n]*(?:not set|required)/i],
					["NOT_REPOSITORY", /not a git repository/i],
					["DUBIOUS_OWNERSHIP", /dubious ownership/i],
					["CONFIGURATION", /bad config|invalid config|unable to read config|GIT_CONFIG/i],
					["OBJECT_UNAVAILABLE", /bad object|invalid object|missing blob|missing tree/i],
					["OPTION_UNSUPPORTED", /unknown option|unrecognized option/i],
					["EXECUTABLE_UNAVAILABLE", /cannot run|cannot exec|not found/i],
				] as const;
				gitDiagnostics.commands.push({
					stage: stage ?? "OTHER",
					exit,
					signal,
					stdinError,
					stdinMode: Array.isArray(options.stdio) ? String(options.stdio[0]) : "OTHER",
					stderrBytes,
					reasons: reasons.filter(([, pattern]) => pattern.test(stderr)).map(([name]) => name),
				});
			});
			return child;
		},
	};
});
vi.mock("node:https", async () => {
	const { EventEmitter } = await import("node:events");
	return {
		request: (url: unknown, options: unknown, callback: (response: unknown) => void) => {
			network.calls.push({ url, options });
			const operation = Object.assign(new EventEmitter(), {
				destroy: vi.fn(),
				end: () => {
					if (network.stall) return;
					queueMicrotask(() => {
						const response = Object.assign(new EventEmitter(), {
							statusCode: network.status,
							headers: { "content-type": network.media },
							complete: true,
							destroy: vi.fn(),
						});
						callback(response);
						queueMicrotask(() => {
							response.emit("data", network.body);
							response.emit("end");
						});
					});
				},
			});
			return operation;
		},
	};
});
const { createDatabaseSource, databaseSourceTestInterface, DatabaseSourceError } = await import(
	"../src/database-source.ts"
);
const NOW = 1_800_000_000_000;
const roots: string[] = [];
let base = "";
interface GitObject {
	id: string;
	type: "commit" | "tree" | "blob";
	bytes: Buffer;
}
function gitObject(type: GitObject["type"], bytes: Buffer): GitObject {
	const header = Buffer.from(`${type} ${bytes.length}\0`);
	return { id: createHash("sha1").update(header).update(bytes).digest("hex"), type, bytes };
}
function tree(entries: readonly { mode: string; name: string; id: string }[]): GitObject {
	return gitObject(
		"tree",
		Buffer.concat(
			entries.map((entry) =>
				Buffer.concat([Buffer.from(`${entry.mode} ${entry.name}\0`), Buffer.from(entry.id, "hex")]),
			),
		),
	);
}
async function fixture(
	options: { body?: string; mode?: string; advisoryCount?: number; folders?: string[] } = {},
) {
	const root = await fs.mkdtemp(path.join(base, ".database-source-test-"));
	roots.push(root);
	const blob = gitObject("blob", Buffer.from(options.body ?? "DYTEST opaque advisory\n"));
	const names = Array.from(
		{ length: options.advisoryCount ?? 1 },
		(_, index) => `RUSTSEC-2099-${String(index + 1).padStart(4, "0")}.toml`,
	);
	const child = tree(names.map((name) => ({ mode: options.mode ?? "100644", name, id: blob.id })));
	const folders = options.folders ?? ["advisories"];
	const top = tree(folders.map((name) => ({ mode: "40000", name, id: child.id })));
	const commit = gitObject(
		"commit",
		Buffer.from(
			`tree ${top.id}\nauthor DYTEST <dytest@example.invalid> 0 +0000\ncommitter DYTEST <dytest@example.invalid> 0 +0000\n\nDYTEST opaque message\n`,
		),
	);
	const objects = [blob, child, top, commit];
	await fs.mkdir(path.join(root, ".git/objects"), { recursive: true });
	await fs.mkdir(path.join(root, ".git/refs/heads"), { recursive: true });
	for (const object of objects) {
		const directory = path.join(root, ".git/objects", object.id.slice(0, 2));
		await fs.mkdir(directory, { recursive: true });
		await fs.writeFile(
			path.join(directory, object.id.slice(2)),
			deflateSync(
				Buffer.concat([Buffer.from(`${object.type} ${object.bytes.length}\0`), object.bytes]),
			),
		);
	}
	await fs.writeFile(path.join(root, ".git/HEAD"), "ref: refs/heads/main\n");
	await fs.writeFile(path.join(root, ".git/refs/heads/main"), `${commit.id}\n`);
	// Reading this repository's configuration would fail. Only the synthetic context is used.
	await fs.writeFile(path.join(root, ".git/config"), "DYTEST invalid Git configuration\n");
	for (const folder of folders) await fs.mkdir(path.join(root, folder));
	const files = folders.flatMap((folder) => names.map((name) => path.join(root, folder, name)));
	const file = files[0];
	if (!file) throw Error("DYTEST advisory fixture has no files");
	for (const advisory of files) {
		await fs.writeFile(advisory, blob.bytes);
		if (process.platform !== "win32")
			await fs.chmod(advisory, options.mode === "100755" ? 0o755 : 0o644);
	}
	return { root, file, files, commit, top, child, blob, objects };
}
function simulated(root: string, head: () => Promise<string>, clock = () => NOW) {
	return databaseSourceTestInterface.create({ databaseRoot: root, head, clock });
}
function code(value: string) {
	return expect.objectContaining({
		name: "DatabaseSourceError",
		code: value,
		message: "database source refused",
	});
}
beforeEach(async () => {
	fileSystem.statHook = undefined;
	base = await fs.realpath(process.cwd());
	network.status = 200;
	network.media = "application/vnd.github.sha";
	network.body = Buffer.alloc(0);
	network.stall = false;
	network.calls.length = 0;
	gitDiagnostics.commands.length = 0;
});
afterEach(async () => {
	fileSystem.statHook = undefined;
	fileSystem.directoryNamesHook = undefined;
	fileSystem.openHook = undefined;
	directoryCache.shared = undefined;
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) {
		const resolved = await fs.realpath(root);
		if (!resolved.startsWith(`${base}${path.sep}.database-source-test-`))
			throw Error("test cleanup containment refused");
		await fs.rm(resolved, { recursive: true, force: true });
	}
});

describe("fresh directory-name snapshots", () => {
	it("accepts a genuine member rename between checks instead of retaining stale names", async () => {
		const data = await fixture();
		const renamed = path.join(path.dirname(data.file), "DYTEST-renamed.toml");
		await expect(
			databaseSourceTestInterface.checkedPaths([data.file, renamed], async () => {
				await fs.rename(data.file, renamed);
			}),
		).resolves.toBeUndefined();
	});
	it("rereads a replacement directory at the same path before checking its new member", async () => {
		const data = await fixture(),
			directory = path.dirname(data.file);
		const held = path.join(data.root, "DYTEST-held-directory");
		const replacement = path.join(directory, "DYTEST-replacement.toml");
		await expect(
			databaseSourceTestInterface.checkedPaths([data.file, replacement], async () => {
				await fs.rename(directory, held);
				await fs.mkdir(directory);
				await fs.writeFile(replacement, "DYTEST replacement\n");
			}),
		).resolves.toBeUndefined();
	});
	it("rejects a case-renamed ancestor through its old alias after warming the path", async () => {
		const data = await fixture(),
			directory = path.dirname(data.file);
		const alias = path.join(data.root, "ADVISORIES");
		try {
			await expect(
				databaseSourceTestInterface.checkedPaths([data.file, data.file], async () => {
					await fs.rename(directory, alias);
				}),
			).rejects.toBeInstanceOf(DatabaseSourceError);
		} finally {
			await fs.rename(alias, directory);
		}
	});
	it.each([
		[["exact", "lower"], 0],
		[["lower", "exact"], 0],
		// More than 32,768 names are searched directly instead of through the index.
		[["exact", "lower"], 32_768],
		[["lower", "exact"], 32_768],
		[["lower"], 32_768],
	])("rejects a refreshed snapshot that lists %j and %i other names", async (spellings, others) => {
		const data = await fixture();
		const directory = path.dirname(data.file);
		const name = path.basename(data.file);
		const otherNames = Array.from({ length: others }, (_, index) => `DYTEST-${index}`);
		const listed = spellings.map((spelling) => (spelling === "exact" ? name : name.toLowerCase()));
		const refreshed = vi.fn((current: string, names: string[]) =>
			current === directory ? [...otherNames, ...listed] : names,
		);
		fileSystem.directoryNamesHook = (current, names) =>
			current === directory ? [...otherNames, ...names] : names;
		await expect(
			databaseSourceTestInterface.checkedPaths([data.file, data.file], async () => {
				await fs.utimes(directory, new Date(NOW), new Date(NOW));
				// Simulate the listing even on a filesystem that forbids both spellings.
				fileSystem.directoryNamesHook = refreshed;
			}),
		).rejects.toEqual(code("DATABASE_SOURCE_INVALID"));
		expect(refreshed).toHaveBeenCalledWith(directory, [name]);
	});
	it("rejects a directory link introduced after warming a genuine directory", async () => {
		const data = await fixture(),
			directory = path.dirname(data.file);
		const held = path.join(data.root, "DYTEST-held-directory");
		try {
			await expect(
				databaseSourceTestInterface.checkedPaths([data.file, data.file], async () => {
					await fs.rename(directory, held);
					await fs.symlink(held, directory, process.platform === "win32" ? "junction" : "dir");
				}),
			).rejects.toBeInstanceOf(DatabaseSourceError);
		} finally {
			if (process.platform === "win32") await fs.rmdir(directory);
			else await fs.unlink(directory);
			await fs.rename(held, directory);
		}
	});
	it("refuses an unstable cached lookup while an independent concurrent check completes", async () => {
		const data = await fixture(),
			stable = await fixture(),
			directory = path.dirname(data.file);
		const held = path.join(data.root, "DYTEST-held-directory");
		let releaseStable!: () => void, readyStable!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseStable = resolve;
		});
		const ready = new Promise<void>((resolve) => {
			readyStable = resolve;
		});
		let stableRun: Promise<void> | undefined;
		try {
			const unstable = databaseSourceTestInterface.checkedPaths(
				[data.file, data.file],
				async () => {
					stableRun = databaseSourceTestInterface.checkedPaths(
						[stable.file, stable.file],
						async () => {
							readyStable();
							await gate;
						},
					);
					await ready;
					let stats = 0;
					fileSystem.statHook = async (filename) => {
						if (filename !== directory || ++stats !== 2) return;
						fileSystem.statHook = undefined;
						await fs.rename(directory, held);
						await fs.mkdir(directory);
						await fs.writeFile(data.file, data.blob.bytes);
					};
				},
			);
			await expect(unstable).rejects.toEqual(code("DATABASE_SOURCE_CHANGED"));
		} finally {
			fileSystem.statHook = undefined;
			releaseStable();
		}
		expect(stableRun).toBeDefined();
		await expect(stableRun).resolves.toBeUndefined();
	});
	it("charges simultaneous misses once and never reinstalls an evicted hit", async () => {
		const data = await fixture();
		const target = path.dirname(data.file);
		const files: string[] = [];
		for (let index = 0; index < 130; index++) {
			const directory = path.join(data.root, `DYTEST-${index}`);
			await fs.mkdir(directory);
			const file = path.join(directory, "DYTEST.txt");
			await fs.writeFile(file, "DYTEST\n");
			files.push(file);
		}
		const cache: DirectoryCache = { entries: new Map(), names: 0, characters: 0 };
		directoryCache.shared = cache;
		const expectAccounted = () => {
			let names = 0;
			let characters = 0;
			let storedNames = 0;
			let storedCharacters = 0;
			for (const entry of cache.entries.values()) {
				names += entry.names;
				characters += entry.characters;
				storedNames += entry.byFoldedName.size;
				for (const [folded, exact] of entry.byFoldedName)
					storedCharacters += folded.length + (exact?.length ?? 0);
			}
			expect(cache.names).toBe(names);
			expect(cache.characters).toBe(characters);
			expect(cache.entries.size).toBeLessThanOrEqual(128);
			expect(storedNames).toBeLessThanOrEqual(names);
			expect(names).toBeLessThanOrEqual(32_768);
			expect(storedCharacters).toBeLessThanOrEqual(characters);
			expect(characters).toBeLessThanOrEqual(1_048_576);
		};

		const releaseMisses = Promise.withResolvers<void>();
		let targetReads = 0;
		fileSystem.directoryNamesHook = async (directory, names) => {
			if (directory === target) {
				targetReads++;
				await releaseMisses.promise;
			}
			return names;
		};
		const misses = Promise.allSettled([
			databaseSourceTestInterface.checkedPaths([data.file]),
			databaseSourceTestInterface.checkedPaths([data.file]),
		]);
		try {
			await vi.waitFor(() => expect(targetReads).toBe(2), { timeout: 20_000 });
			expect(cache.entries.has(target)).toBe(false);
		} finally {
			releaseMisses.resolve();
			await misses;
		}
		expect(await misses).toEqual([
			{ status: "fulfilled", value: undefined },
			{ status: "fulfilled", value: undefined },
		]);
		expect(cache.entries.get(target)).toMatchObject({ names: 1 });
		expectAccounted();

		const releaseHit = Promise.withResolvers<void>();
		let targetStats = 0;
		fileSystem.statHook = async (filename) => {
			// The directory's path-component stat precedes the before/after name-lookup stats.
			if (filename === target && ++targetStats === 3) await releaseHit.promise;
		};
		const heldHit = Promise.allSettled([databaseSourceTestInterface.checkedPaths([data.file])]);
		try {
			await vi.waitFor(() => expect(targetStats).toBe(3), { timeout: 20_000 });
			expect(targetReads).toBe(2);
			expect(cache.entries.has(target)).toBe(true);
			await expect(databaseSourceTestInterface.checkedPaths(files)).resolves.toBeUndefined();
			expect(cache.entries.size).toBe(128);
			expect(cache.entries.has(target)).toBe(false);
			expectAccounted();
		} finally {
			releaseHit.resolve();
			await heldHit;
		}
		expect(await heldHit).toEqual([{ status: "fulfilled", value: undefined }]);
		expect(targetReads).toBe(2);
		expect(cache.entries.has(target)).toBe(false);
		expectAccounted();
	});
	it("refreshes one same-inode namespace change and checks the current member name", async () => {
		const data = await fixture(),
			directory = path.dirname(data.file);
		const renamed = path.join(directory, "DYTEST-current.toml");
		await expect(
			databaseSourceTestInterface.checkedPaths([data.file, renamed], async () => {
				let stats = 0;
				fileSystem.statHook = async (filename) => {
					if (filename !== directory || ++stats !== 2) return;
					fileSystem.statHook = undefined;
					await fs.rename(data.file, renamed);
					await fs.utimes(directory, new Date(NOW), new Date(NOW));
				};
			}),
		).resolves.toBeUndefined();
	});
	it("refuses persistent namespace churn after exactly two snapshots", async () => {
		const data = await fixture(),
			directory = path.dirname(data.file);
		let changes = 0;
		await expect(
			databaseSourceTestInterface.checkedPaths([data.file, data.file], async () => {
				let stats = 0;
				fileSystem.statHook = async (filename) => {
					if (filename !== directory || ![2, 4].includes(++stats)) return;
					await fs.writeFile(path.join(directory, `DYTEST-churn-${++changes}.toml`), "DYTEST\n");
					await fs.utimes(
						directory,
						new Date(NOW + changes * 1000),
						new Date(NOW + changes * 1000),
					);
				};
			}),
		).rejects.toEqual(code("DATABASE_SOURCE_CHANGED"));
		expect(changes).toBe(2);
	});
	it("refuses an inode replacement between the permitted namespace snapshots", async () => {
		const data = await fixture(),
			directory = path.dirname(data.file);
		const held = path.join(data.root, "DYTEST-held-between-snapshots");
		await expect(
			databaseSourceTestInterface.checkedPaths([data.file, data.file], async () => {
				let stats = 0;
				fileSystem.statHook = async (filename) => {
					if (filename !== directory) return;
					if (++stats === 2) {
						await fs.writeFile(path.join(directory, "DYTEST-first-change"), "DYTEST\n");
						await fs.utimes(directory, new Date(NOW), new Date(NOW));
					}
					if (stats === 3) {
						fileSystem.statHook = undefined;
						await fs.rename(directory, held);
						await fs.mkdir(directory);
						await fs.writeFile(data.file, data.blob.bytes);
					}
				};
			}),
		).rejects.toEqual(code("DATABASE_SOURCE_CHANGED"));
	});
});

describe("official-source and physical database observations", () => {
	it("verifies real local Git objects and files without consulting local configuration", async () => {
		const data = await fixture();
		const head = vi.fn(async () => data.commit.id);
		let now = NOW;
		const source = simulated(data.root, head, () => now);
		const receipt = await source.observe().catch(() => {
			// Emit only fixed stages, numeric outcomes and predefined reason tags, never Git prose or paths.
			throw Error(`DYTEST_GIT_DIAGNOSTIC ${JSON.stringify(gitDiagnostics.commands)}`);
		});
		const fact = databaseSourceTestInterface.metadata(source, receipt);
		expect(fact).toMatchObject({
			delivery: "test-only",
			commit: data.commit.id,
			currentCommit: data.commit.id,
			observedAt: NOW,
		});
		expect(fact.revision).toMatch(/^[a-f0-9]{64}$/);
		expect(Object.isFrozen(receipt)).toBe(true);
		expect(Object.isFrozen(fact)).toBe(true);
		expect(Object.keys(receipt)).toEqual([]);
		expect(head).toHaveBeenCalledTimes(2);
		expect(() => source.basis(receipt)).toThrow(code("DATABASE_SOURCE_TEST_ONLY"));
		now += 1000;
		const checked = await source.revalidate(receipt);
		const refreshed = databaseSourceTestInterface.metadata(source, checked);
		expect(refreshed.revision).toBe(fact.revision);
		expect(refreshed.observedAt).toBe(now);
		expect(checked).not.toBe(receipt);
		expect(head).toHaveBeenCalledTimes(4);
	});
	it("does not open an unused input pipe for read-only Git commands", async () => {
		const data = await fixture();
		await simulated(data.root, async () => data.commit.id).observe();
		const readonly = gitDiagnostics.commands.filter((row) => row.stage !== "cat-file");
		expect(readonly.map((row) => row.stage).sort()).toEqual(["--version", "ls-tree", "rev-parse"]);
		for (const row of readonly) {
			expect(row.stdinMode).toBe("ignore");
			expect(row.stdinError).toBeNull();
			expect(row.exit).toBe(0);
		}
		const batch = gitDiagnostics.commands.filter((row) => row.stage === "cat-file");
		expect(batch).toHaveLength(1);
		expect(batch[0]).toMatchObject({ stdinMode: "pipe", stdinError: null, exit: 0 });
	});
	it("uses only the fixed SHA-only endpoint and produces facts, never an audit or allowance", async () => {
		const data = await fixture();
		network.body = Buffer.from(data.commit.id);
		const source = createDatabaseSource({ databaseRoot: data.root });
		const receipt = await source.observe(),
			fact = source.basis(receipt);
		expect(fact.delivery).toBe("independent-current-head");
		expect(fact.commit).toBe(data.commit.id);
		expect(Object.keys(fact).sort()).toEqual([
			"commit",
			"currentCommit",
			"delivery",
			"observedAt",
			"revision",
		]);
		expect(network.calls).toHaveLength(2);
		for (const call of network.calls) {
			expect(call.url).toBe("https://api.github.com/repos/RustSec/advisory-db/commits/HEAD");
			expect(call.options).toMatchObject({
				method: "GET",
				rejectUnauthorized: true,
				agent: false,
				headers: { accept: "application/vnd.github.sha" },
			});
			expect(call.options).not.toHaveProperty("auth");
			expect(call.options).not.toHaveProperty("headers.authorization");
		}
	});
	it("binds different exact physical/Git data to a different revision", async () => {
		const first = await fixture(),
			second = await fixture({ body: "DYTEST changed advisory\n" });
		const a = simulated(first.root, async () => first.commit.id),
			b = simulated(second.root, async () => second.commit.id);
		const before = databaseSourceTestInterface.metadata(a, await a.observe());
		const after = databaseSourceTestInterface.metadata(b, await b.observe());
		expect(after.revision).not.toBe(before.revision);
	});
	it("reads a packed selected HEAD without accepting a caller-selected revision", async () => {
		const data = await fixture();
		await fs.unlink(path.join(data.root, ".git/refs/heads/main"));
		await fs.writeFile(
			path.join(data.root, ".git/packed-refs"),
			`# pack-refs with: peeled fully-peeled sorted\n${data.commit.id} refs/heads/main\n`,
		);
		const source = simulated(data.root, async () => data.commit.id);
		expect(databaseSourceTestInterface.metadata(source, await source.observe()).commit).toBe(
			data.commit.id,
		);
	});
	it("refuses a physical advisory whose bytes differ from its verified object", async () => {
		const data = await fixture();
		await fs.writeFile(data.file, "DYTEST wrong physical bytes\n");
		await expect(simulated(data.root, async () => data.commit.id).observe()).rejects.toBeInstanceOf(
			DatabaseSourceError,
		);
	});
	it("refuses a same-size edit of a physical advisory", async () => {
		const data = await fixture();
		await fs.writeFile(data.file, data.blob.bytes.toReversed());
		await expect(simulated(data.root, async () => data.commit.id).observe()).rejects.toEqual(
			code("DATABASE_SOURCE_CHANGED"),
		);
	});
	it("refuses a database that lacks one of its advisories", async () => {
		const data = await fixture({ advisoryCount: 2 });
		await fs.unlink(data.file);
		await expect(simulated(data.root, async () => data.commit.id).observe()).rejects.toEqual(
			code("DATABASE_SOURCE_INVALID"),
		);
	});
	it("refuses a same-byte advisory replacement between the checked stat and open", async () => {
		const data = await fixture();
		const replacement = path.join(path.dirname(data.file), "DYTEST-same-bytes.toml");
		const read = vi.fn(async () => {
			throw Error("DYTEST unexpected read of replacement");
		});
		let openedReplacement = false;
		fileSystem.openHook = async (filename, open) => {
			if (filename !== data.file) return open();
			fileSystem.openHook = undefined;
			await fs.writeFile(replacement, data.blob.bytes, { flag: "wx" });
			await fs.rename(replacement, data.file);
			const handle = await open();
			vi.spyOn(handle, "read").mockImplementation(read);
			openedReplacement = true;
			return handle;
		};

		await expect(simulated(data.root, async () => data.commit.id).observe()).rejects.toEqual(
			code("DATABASE_SOURCE_CHANGED"),
		);
		expect(openedReplacement).toBe(true);
		expect(read).not.toHaveBeenCalled();
	});
	it.each(["advisories", "crates"])(
		"refuses a change to %s after both directories of a batch were listed",
		async (folder) => {
			const data = await fixture({ folders: ["advisories", "crates"], advisoryCount: 5 });
			const head = vi.fn(async () => data.commit.id);
			const source = simulated(data.root, head);
			fileSystem.openHook = async (filename, open) => {
				if (filename !== data.file) return open();
				fileSystem.openHook = undefined;
				await fs.utimes(path.join(data.root, folder), new Date(NOW), new Date(NOW));
				return open();
			};

			await expect(source.observe()).rejects.toEqual(code("DATABASE_SOURCE_CHANGED"));
			expect(head).toHaveBeenCalledTimes(1);
			// The same database is accepted once nothing changes during the scan.
			await expect(source.observe()).resolves.toBeDefined();
		},
	);
	it("drains started physical reads before returning the first refusal", async () => {
		const data = await fixture({ advisoryCount: 5 });
		const [failingFile, ...siblings] = data.files;
		const queuedFile = siblings.pop();
		if (!failingFile || !queuedFile || siblings.length !== 3)
			throw Error("DYTEST expected four active advisories and one queued advisory");
		const failure = new DatabaseSourceError("DATABASE_SOURCE_CHANGED");
		const siblingCloses = new Set<string>();
		const liveHandles = new Set<fs.FileHandle>();
		const siblingsAtClose = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const head = vi.fn(async () => data.commit.id);
		let failingFileClosed = false;
		let queuedFileStarted = false;
		let settled = false;

		fileSystem.statHook = async (filename) => {
			if (filename === queuedFile) queuedFileStarted = true;
		};
		fileSystem.openHook = async (filename, open) => {
			const handle = await open();
			if (!data.files.includes(filename)) return handle;
			liveHandles.add(handle);
			if (filename === failingFile) {
				vi.spyOn(handle, "read").mockImplementation(async () => {
					await Promise.race([siblingsAtClose.promise, release.promise]);
					throw failure;
				});
			}
			const close = handle.close.bind(handle);
			vi.spyOn(handle, "close").mockImplementation(async () => {
				if (siblings.includes(filename)) {
					siblingCloses.add(filename);
					if (siblingCloses.size === siblings.length) siblingsAtClose.resolve();
					await release.promise;
				}
				await close();
				liveHandles.delete(handle);
				if (filename === failingFile) failingFileClosed = true;
			});
			return handle;
		};

		const observation = simulated(data.root, head)
			.observe()
			.then(
				() => {
					settled = true;
					return undefined;
				},
				(error: unknown) => {
					settled = true;
					return error;
				},
			);
		try {
			await vi.waitFor(() => expect(failingFileClosed).toBe(true), { timeout: 20_000 });
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(siblingCloses).toEqual(new Set(siblings));
			expect(liveHandles.size).toBe(siblings.length);
			expect(queuedFileStarted).toBe(false);
			expect(head).toHaveBeenCalledTimes(1);
			expect(settled).toBe(false);
		} finally {
			release.resolve();
			await observation;
		}
		expect(await observation).toBe(failure);
		expect(liveHandles.size).toBe(0);
		expect(queuedFileStarted).toBe(false);
		expect(head).toHaveBeenCalledTimes(1);
		expect(network.calls).toHaveLength(0);
	});
	it("refuses an exhausted physical-pass deadline before the second HEAD", async () => {
		const data = await fixture();
		const head = vi.fn(async () => data.commit.id);
		const monotonicNow = performance.now.bind(performance);
		let offset = 0;
		let advisoryClosed = false;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => monotonicNow() + offset);

		fileSystem.openHook = async (filename, open) => {
			const handle = await open();
			if (filename === data.file) {
				const close = handle.close.bind(handle);
				vi.spyOn(handle, "close").mockImplementation(async () => {
					await close();
					advisoryClosed = true;
				});
			}
			return handle;
		};
		fileSystem.statHook = async (filename) => {
			if (filename === data.root && advisoryClosed) offset = 60_000;
		};
		try {
			await expect(simulated(data.root, head).observe()).rejects.toEqual(
				code("DATABASE_SOURCE_DEADLINE"),
			);
		} finally {
			clock.mockRestore();
		}
		expect(advisoryClosed).toBe(true);
		expect(offset).toBe(60_000);
		expect(head).toHaveBeenCalledTimes(1);
		expect(network.calls).toHaveLength(0);
	});
	it("refuses a local HEAD different from the independently read official SHA", async () => {
		const data = await fixture();
		await expect(simulated(data.root, async () => "a".repeat(40)).observe()).rejects.toEqual(
			code("DATABASE_SOURCE_CHANGED"),
		);
	});
	it("refuses malformed independently supplied SHA metadata", async () => {
		const data = await fixture();
		await expect(
			simulated(data.root, async () => "DYTEST malformed SHA").observe(),
		).rejects.toEqual(code("DATABASE_SOURCE_CHANGED"));
	});
	it("refuses an official HEAD change after object and physical checks", async () => {
		const data = await fixture();
		let calls = 0;
		await expect(
			simulated(data.root, async () => (++calls === 1 ? data.commit.id : "b".repeat(40))).observe(),
		).rejects.toEqual(code("DATABASE_SOURCE_CHANGED"));
	});
	it("rereads physical data after the awaited current-source check", async () => {
		const data = await fixture();
		let calls = 0;
		await expect(
			simulated(data.root, async () => {
				if (++calls === 2) await fs.writeFile(data.file, "DYTEST mutation during source await\n");
				return data.commit.id;
			}).observe(),
		).rejects.toEqual(code("DATABASE_SOURCE_CHANGED"));
	});
	it("revalidates the selected physical HEAD after the final source await", async () => {
		const data = await fixture();
		let calls = 0;
		await expect(
			simulated(data.root, async () => {
				if (++calls === 2)
					await fs.writeFile(path.join(data.root, ".git/refs/heads/main"), `${"a".repeat(40)}\n`);
				return data.commit.id;
			}).observe(),
		).rejects.toEqual(code("DATABASE_SOURCE_CHANGED"));
	});
	it("revalidates physical object-store identity after the final source await", async () => {
		const data = await fixture();
		let calls = 0;
		await expect(
			simulated(data.root, async () => {
				if (++calls === 2) {
					const object = gitObject("blob", Buffer.from("DYTEST extra unreachable object\n"));
					const directory = path.join(data.root, ".git/objects", object.id.slice(0, 2));
					await fs.mkdir(directory, { recursive: true });
					await fs.writeFile(
						path.join(directory, object.id.slice(2)),
						deflateSync(
							Buffer.concat([Buffer.from(`blob ${object.bytes.length}\0`), object.bytes]),
						),
					);
				}
				return data.commit.id;
			}).observe(),
		).rejects.toEqual(code("DATABASE_SOURCE_CHANGED"));
	});
	it("refuses changed data during later full revalidation", async () => {
		const data = await fixture();
		const source = simulated(data.root, async () => data.commit.id);
		const first = await source.observe();
		await fs.writeFile(data.file, "DYTEST changed after receipt\n");
		await expect(source.revalidate(first)).rejects.toBeInstanceOf(DatabaseSourceError);
	});
	it("rejects extra advisory paths without treating them as an accepted prefix", async () => {
		const data = await fixture();
		await fs.writeFile(path.join(data.root, "advisories/untracked.toml"), "DYTEST extra\n");
		await expect(simulated(data.root, async () => data.commit.id).observe()).rejects.toBeInstanceOf(
			DatabaseSourceError,
		);
	});
	it("rejects hard-linked advisory files", async () => {
		const data = await fixture();
		await fs.link(data.file, path.join(data.root, "linked-copy"));
		await expect(simulated(data.root, async () => data.commit.id).observe()).rejects.toBeInstanceOf(
			DatabaseSourceError,
		);
	});
	it("rejects a directory link instead of reading outside the physical tree", async () => {
		const data = await fixture();
		const moved = path.join(data.root, "moved");
		await fs.rename(path.join(data.root, "advisories"), moved);
		await fs.symlink(
			moved,
			path.join(data.root, "advisories"),
			process.platform === "win32" ? "junction" : "dir",
		);
		await expect(simulated(data.root, async () => data.commit.id).observe()).rejects.toBeInstanceOf(
			DatabaseSourceError,
		);
	});
	it("rejects alternates without opening their referenced destination", async () => {
		const data = await fixture();
		await fs.mkdir(path.join(data.root, ".git/objects/info"));
		await fs.writeFile(
			path.join(data.root, ".git/objects/info/alternates"),
			"DYTEST not a selected object directory\n",
		);
		const head = vi.fn(async () => data.commit.id);
		await expect(simulated(data.root, head).observe()).rejects.toBeInstanceOf(DatabaseSourceError);
		expect(head).not.toHaveBeenCalled();
	});
	it("refuses symlink/submodule Git modes before physical materialization", async () => {
		for (const mode of ["120000", "160000"]) {
			const data = await fixture({ mode });
			await expect(
				simulated(data.root, async () => data.commit.id).observe(),
			).rejects.toBeInstanceOf(DatabaseSourceError);
		}
	});
	it("does not invent Unix executable-mode verification on Windows", async () => {
		const data = await fixture({ mode: "100755" });
		const source = simulated(data.root, async () => data.commit.id);
		if (process.platform === "win32")
			await expect(source.observe()).rejects.toEqual(code("DATABASE_SOURCE_UNAVAILABLE"));
		else
			expect(databaseSourceTestInterface.metadata(source, await source.observe()).commit).toBe(
				data.commit.id,
			);
	});
	it("refuses missing or corrupted Git object bytes", async () => {
		const data = await fixture();
		await fs.writeFile(
			path.join(data.root, ".git/objects", data.blob.id.slice(0, 2), data.blob.id.slice(2)),
			Buffer.from("DYTEST invalid loose object"),
		);
		await expect(simulated(data.root, async () => data.commit.id).observe()).rejects.toBeInstanceOf(
			DatabaseSourceError,
		);
	});
	it("refuses a genuine oversized blob before issuing a database receipt", async () => {
		const data = await fixture({ body: "x".repeat(8 * 1024 * 1024 + 1) });
		await expect(simulated(data.root, async () => data.commit.id).observe()).rejects.toEqual(
			code("DATABASE_SOURCE_INVALID"),
		);
	});
	it("keeps completion clock reads after temporary Git context cleanup", async () => {
		const data = await fixture();
		const before = new Set(readdirSync(tmpdir()));
		let reads = 0;
		const source = simulated(
			data.root,
			async () => data.commit.id,
			() => {
				if (++reads >= 4)
					expect(
						readdirSync(tmpdir()).filter(
							(name) => name.startsWith("draftyak-database-") && !before.has(name),
						),
					).toEqual([]);
				return NOW;
			},
		);
		await source.observe();
		expect(reads).toBeGreaterThanOrEqual(4);
	});
	it("refuses exact one-hour age and never refreshes it with a getter", async () => {
		const data = await fixture();
		let now = NOW;
		const head = vi.fn(async () => data.commit.id),
			source = simulated(data.root, head, () => now);
		const receipt = await source.observe();
		now += 3_600_000;
		await expect(source.revalidate(receipt)).rejects.toEqual(code("DATABASE_SOURCE_STALE"));
		expect(() => source.basis(receipt)).toThrow(code("DATABASE_SOURCE_STALE"));
		expect(head).toHaveBeenCalledTimes(2);
	});
	it("refuses a wall clock crossing the whole collection freshness bound", async () => {
		const data = await fixture();
		let now = NOW,
			calls = 0;
		await expect(
			simulated(
				data.root,
				async () => {
					if (++calls === 2) now += 3_600_000;
					return data.commit.id;
				},
				() => now,
			).observe(),
		).rejects.toEqual(code("DATABASE_SOURCE_STALE"));
	});
	it("refuses backward clocks", async () => {
		const data = await fixture();
		let now = NOW;
		await expect(
			simulated(
				data.root,
				async () => {
					now--;
					return data.commit.id;
				},
				() => now,
			).observe(),
		).rejects.toEqual(code("DATABASE_SOURCE_CLOCK"));
	});
	it("refuses a clock which moves backward at the first source check then recovers", async () => {
		const data = await fixture();
		let reads = 0;
		await expect(
			simulated(
				data.root,
				async () => data.commit.id,
				() => (++reads === 2 ? NOW - 1 : NOW),
			).observe(),
		).rejects.toEqual(code("DATABASE_SOURCE_CLOCK"));
	});
	it("refuses forged and cross-observer opaque receipts", async () => {
		const data = await fixture();
		const first = simulated(data.root, async () => data.commit.id),
			second = simulated(data.root, async () => data.commit.id);
		const receipt = await first.observe();
		await expect(second.revalidate(receipt)).rejects.toBeInstanceOf(DatabaseSourceError);
		expect(() => first.basis({} as DatabaseObservation)).toThrow(DatabaseSourceError);
	});
	it.each([".", "../outside", "//host/share", "\\\\host\\share", "a".repeat(4097)])(
		"refuses unsupported root paths",
		(databaseRoot) => {
			expect(() => createDatabaseSource({ databaseRoot })).toThrow(DatabaseSourceError);
		},
	);
	it("refuses caller source/ref/executable/approval overrides and effectful options", async () => {
		const data = await fixture();
		for (const key of ["source", "ref", "commit", "executable", "native", "approved", "head"])
			expect(() =>
				createDatabaseSource({ databaseRoot: data.root, [key]: true } as { databaseRoot: string }),
			).toThrow(DatabaseSourceError);
		let reads = 0;
		const options = Object.defineProperty({}, "databaseRoot", {
			get() {
				reads++;
				return data.root;
			},
		});
		expect(() => createDatabaseSource(options as { databaseRoot: string })).toThrow(
			DatabaseSourceError,
		);
		expect(() =>
			createDatabaseSource(
				new Proxy(
					{ databaseRoot: data.root },
					{
						ownKeys() {
							reads++;
							return [];
						},
					},
				),
			),
		).toThrow(DatabaseSourceError);
		expect(reads).toBe(0);
	});
	it.each([
		[302, "application/vnd.github.sha", "a".repeat(40)],
		[200, "application/json", '{"sha":"DYTEST"}'],
		[200, "application/vnd.github.sha", "a".repeat(42)],
		[200, "application/vnd.github.sha", "A".repeat(40)],
		[200, "application/vnd.github.sha", `${"a".repeat(40)}\r\n`],
	])("refuses unsupported HTTP status/media/body", async (status, media, body) => {
		const data = await fixture();
		network.status = status;
		network.media = media;
		network.body = Buffer.from(body);
		await expect(
			createDatabaseSource({ databaseRoot: data.root }).observe(),
		).rejects.toBeInstanceOf(DatabaseSourceError);
	});
	it("rejects high-bit bytes rather than masking them to ASCII SHA characters", async () => {
		const data = await fixture();
		network.body = Buffer.from(data.commit.id);
		network.body[0] = (network.body[0] ?? 0) | 0x80;
		await expect(
			createDatabaseSource({ databaseRoot: data.root }).observe(),
		).rejects.toBeInstanceOf(DatabaseSourceError);
	});
	it("enforces the stalled source deadline without retrying", async () => {
		const data = await fixture();
		network.stall = true;
		const original = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) =>
			original(callback, delay === 10_000 ? 5 : delay)) as typeof setTimeout);
		await expect(createDatabaseSource({ databaseRoot: data.root }).observe()).rejects.toEqual(
			code("DATABASE_SOURCE_DEADLINE"),
		);
		expect(network.calls).toHaveLength(1);
	});
	it("backs off HTTP403 and issues no further source request", async () => {
		const data = await fixture();
		network.status = 403;
		const source = createDatabaseSource({ databaseRoot: data.root });
		await expect(source.observe()).rejects.toEqual(code("DATABASE_SOURCE_RATE_LIMIT"));
		await expect(source.observe()).rejects.toEqual(code("DATABASE_SOURCE_RATE_LIMIT"));
		expect(network.calls).toHaveLength(1);
	});
});
