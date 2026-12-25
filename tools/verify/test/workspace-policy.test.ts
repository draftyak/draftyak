import {
	existsSync,
	globSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { reservedWord } from "../../../reserved-tests.ts";
import {
	joinInventoryExecution,
	observeInventoryFailure,
	startInventoryAfter,
} from "../lib/inventory-process.ts";
import { capture } from "../lib/spawn.ts";
import {
	approvedWorkspace,
	exactSpec,
	flagExempt,
	importsSpikeCode,
	onSpike,
	SPIKE_IMPORT_EXTENSIONS,
	SPIKE_IMPORT_SKIPS,
	spikeImportChecked,
} from "../lib/workspace-policy.ts";

// ADR 0001's kept test. It reads the whole repo, so tools/verify/turbo.json keeps `test` uncached.
// It imports nothing but lib/ and reserved-tests.ts, so it doesn't depend on the M0-only
// prefetch.ts and profiles/m0.ts.
const root = path.resolve(import.meta.dirname, "..", "..", "..");
const read = (file: string): string => readFileSync(path.join(root, file), "utf8");

type Deps = Readonly<Record<string, string>>;
interface Manifest {
	readonly name?: string;
	readonly private?: boolean;
	readonly engines?: { readonly node?: string };
	readonly packageManager?: string;
	readonly dependencies?: Deps;
	readonly devDependencies?: Deps;
	readonly optionalDependencies?: Deps;
	readonly peerDependencies?: Deps;
}

// pnpm-workspace.yaml's `packages:` list, then the root and every workspace package but the
// reserved ones.
const workspaceYaml = read("pnpm-workspace.yaml").split(/\r?\n/);
const listed = workspaceYaml.slice(workspaceYaml.indexOf("packages:") + 1);
const end = listed.findIndex((line) => !line.startsWith("  - "));
const globs = listed.slice(0, end === -1 ? listed.length : end).map((line) => line.slice(4));
const rootManifest = JSON.parse(read("package.json")) as Manifest;

// The workspace packages below `at`, with their manifests. The walk never enters a reserved
// folder, so a default run reads and parses no reserved manifest. `walked` sees each path the walk
// offers.
function workspacePackages(
	at: string,
	readText: (file: string) => string,
	walked: (name: string) => void = () => {},
): { dir: string; manifest: Manifest }[] {
	const skipped = (name: string): boolean => {
		walked(name);
		return reservedWord.test(name);
	};
	return globSync(
		globs.map((glob) => `${glob}/package.json`),
		{ cwd: at, exclude: skipped },
	)
		.map((file) => path.dirname(file).split(path.sep).join("/"))
		.toSorted()
		.map((dir) => ({ dir, manifest: JSON.parse(readText(`${dir}/package.json`)) as Manifest }));
}
const packages = [{ dir: ".", manifest: rootManifest }, ...workspacePackages(root, read)];

// The tracked package.json files the private-flag case reads besides the workspace's: fixtures,
// vectors, vendored code and templates aside, and no reserved path, which a default run never
// reads.
const flagChecked = (file: string): boolean => !flagExempt(file) && !reservedWord.test(file);
const exact = /^\d+\.\d+\.\d+$/;

async function git(...args: string[]): Promise<{ code: number; stdout: string }> {
	return capture({ command: "git", args }, { cwd: root });
}

function compare(a: string, b: string): number {
	const x = a.split(".").map(Number);
	const y = b.split(".").map(Number);
	const index = x.findIndex((part, i) => part !== y[i]);
	return index === -1 ? 0 : (x[index] ?? 0) - (y[index] ?? 0);
}

// Every entry, so a name in two groups can't hide a loose spec behind an exact one.
function dependencies(manifest: Manifest): [string, string][] {
	const groups = [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies];
	return groups.flatMap((group) => Object.entries(group ?? {}));
}

// The module files in apps/, packages/ and plugins/ below `at` that import spike code. The walk
// never enters a reserved folder, and a reserved path is dropped before anything reads it: the
// opted-in proof checks those files. `walked` sees each name and path the walk offers.
function spikeImporters(
	at: string,
	readText: (file: string) => string,
	walked: (name: string) => void = () => {},
): string[] {
	const globs = ["apps", "packages", "plugins"].map(
		(dir) => `${dir}/**/*.{${SPIKE_IMPORT_EXTENSIONS.join(",")}}`,
	);
	const skipped = (name: string): boolean => {
		walked(name);
		return SPIKE_IMPORT_SKIPS.includes(name) || reservedWord.test(name);
	};
	return globSync(globs, { cwd: at, exclude: skipped })
		.map((file) => file.split(path.sep).join("/"))
		.filter((file) => !reservedWord.test(file) && spikeImportChecked(file))
		.filter((file) => importsSpikeCode(readText(file)))
		.toSorted();
}

describe("workspace policy", () => {
	const nodeVersion = read(".node-version").trim();
	const floor = /^>=(\d+\.\d+\.\d+)$/.exec(rootManifest.engines?.node ?? "")?.[1];

	it("pins Node, pnpm and Rust exactly, with the Node floor below the pinned Node", () => {
		expect(nodeVersion).toMatch(exact);
		expect(floor, 'engines.node is ">=x.y.z"').toBeDefined();
		expect(floor?.split(".")[0]).toBe(nodeVersion.split(".")[0]);
		expect(compare(floor ?? "", nodeVersion)).toBeLessThanOrEqual(0);
		expect(rootManifest.packageManager).toMatch(/^pnpm@11\.\d+\.\d+$/);
		expect(/^channel = "(.+)"$/m.exec(read("rust-toolchain.toml"))?.[1]).toMatch(exact);
	});

	it("agrees with tools/fetch-node/versions.json", (ctx) => {
		ctx.skip(!existsSync(path.join(root, "tools", "fetch-node")), "tools/fetch-node lands in M0.5");
		const versions = JSON.parse(read("tools/fetch-node/versions.json")) as Record<string, string>;
		expect(versions).toEqual({ minimum: floor, bundled: nodeVersion });
	});

	it("keeps pnpm strict: package folders, release age, no dependency builds, exact saves", () => {
		expect(globs).toEqual(["apps/*", "packages/*", "plugins/*", "spikes/*", "tools/*"]);
		expect(approvedWorkspace(read("pnpm-workspace.yaml"))).toBe(true);
	});

	it("keeps only registry and auth keys in .npmrc, if there is one", () => {
		const lines = existsSync(path.join(root, ".npmrc")) ? read(".npmrc").split(/\r?\n/) : [];
		// Keys only, never values: auth lines hold tokens.
		const keys = lines
			.map((line) => line.trim())
			.filter((line) => line !== "" && !/^[#;]/.test(line))
			.map((line) => line.split("=")[0]?.trim() ?? "");
		const auth = "_authToken|_auth|_password|username|email|certfile|keyfile|tokenHelper";
		const allowed = new RegExp(`^(?:registry|@[\\w.-]+:registry|//\\S+:(?:${auth})|${auth})$`);
		expect(keys.filter((key) => !allowed.test(key))).toEqual([]);
	});

	it("pins every dependency to an exact version", () => {
		const loose = packages.flatMap(({ dir, manifest }) =>
			dependencies(manifest)
				.filter(([, spec]) => !exactSpec(spec))
				.map(([name, spec]) => `${dir}: ${name}@${spec}`),
		);
		expect(loose).toEqual([]);
	});

	it('marks every package.json "private": true, fixtures, templates and reserved packages aside', async () => {
		const tracked = (await git("ls-files", "-z", "--", "package.json", "*/package.json")).stdout
			.split("\0")
			.filter((file) => file !== "")
			.filter(flagChecked);
		const inWorkspace = packages.map(({ dir }) => path.posix.join(dir, "package.json"));
		const open = [...new Set([...inWorkspace, ...tracked])]
			.filter((file) => existsSync(path.join(root, file)))
			.flatMap((file) => {
				try {
					return (JSON.parse(read(file)) as Manifest).private === true ? [] : [file];
				} catch {
					return [`${file}: not valid JSON`];
				}
			});
		expect(open).toEqual([]);
	});

	it("names spike packages after their folders and keeps them inside spikes/", () => {
		const misnamed = packages
			.filter(({ dir }) => dir.startsWith("spikes/"))
			.filter(({ dir, manifest }) => manifest.name !== `@draftyak/spike-${dir.slice(7)}`)
			.map(({ dir, manifest }) => `${dir}: ${manifest.name}`);
		expect(misnamed).toEqual([]);
		const dependents = packages
			.filter(({ dir }) => !dir.startsWith("spikes/"))
			.flatMap(({ dir, manifest }) =>
				[...dependencies(manifest), ...Object.entries(manifest.peerDependencies ?? {})]
					.filter(onSpike)
					.map(([name, spec]) => `${dir} depends on ${name}@${spec}`),
			);
		expect(dependents).toEqual([]);
	});

	it("never imports spike code from apps/, packages/ or plugins/", () => {
		expect(spikeImporters(root, read)).toEqual([]);
	});

	it("leaves reserved folders and files out of the spike-import scan, unread", () => {
		const at = mkdtempSync(path.join(tmpdir(), "dy-spike-imports-"));
		const word = ["si", "wc"].join("");
		const scrub = (files: readonly string[]): string[] =>
			files.map((file) => (reservedWord.test(file) ? "<reserved>" : file));
		const off = 'import { reservedOffConfig } from "../../spikes/kit/off.ts";\n';
		const files: Readonly<Record<string, string>> = {
			"apps/a/src/plain.ts": "export const a = 1;\n",
			"apps/a/src/uses.ts": 'import { x } from "../../../spikes/s01/src/x.ts";\n',
			"packages/b/src/kit.mts": 'export * from "@draftyak/spike-kit";\n',
			"plugins/c/node_modules/d/index.js": 'require("../../../../../spikes/s01/x.js");\n',
			"plugins/c/dist/index.js": 'require("../../../spikes/s01/x.js");\n',
			[`apps/hub-${word}/vitest.config.ts`]: off,
			[`apps/hub-${word}/src/deep/a.ts`]: off,
			[`apps/hub-${word}/unentered/b.ts`]: off,
			[`plugins/c/src/x-${word}.ts`]: off,
			[`packages/b/src/X-${word.toUpperCase()}.ts`]: off,
		};
		try {
			for (const [file, text] of Object.entries(files)) {
				mkdirSync(path.dirname(path.join(at, file)), { recursive: true });
				writeFileSync(path.join(at, file), text);
			}
			const reads: string[] = [];
			const walked: string[] = [];
			const found = spikeImporters(
				at,
				(file) => {
					reads.push(file);
					return readFileSync(path.join(at, file), "utf8");
				},
				(name) => walked.push(name),
			);
			expect(scrub(found)).toEqual(["apps/a/src/uses.ts", "packages/b/src/kit.mts"]);
			expect(scrub(reads).toSorted()).toEqual([
				"apps/a/src/plain.ts",
				"apps/a/src/uses.ts",
				"packages/b/src/kit.mts",
			]);
			// The reserved folder is offered and refused, so nothing inside it is offered.
			expect(walked.some((name) => reservedWord.test(name))).toBe(true);
			expect(scrub(walked.filter((name) => name.includes("unentered")))).toEqual([]);
		} finally {
			rmSync(at, { recursive: true, force: true });
		}
	});

	it("leaves reserved packages out of the manifests it checks, unread", () => {
		const at = mkdtempSync(path.join(tmpdir(), "dy-workspace-packages-"));
		const word = ["si", "wc"].join("");
		const scrub = (files: readonly string[]): string[] =>
			files.map((file) => (reservedWord.test(file) ? "<reserved>" : file));
		const plain = '{ "name": "@draftyak/a", "private": true }\n';
		// A reserved manifest that is read fails to parse.
		const files: Readonly<Record<string, string>> = {
			"apps/a/package.json": plain,
			"spikes/s01/package.json": plain,
			[`apps/hub-${word}/package.json`]: "not JSON\n",
			[`spikes/s70-${word}/package.json`]: "not JSON\n",
			[`plugins/X-${word.toUpperCase()}/package.json`]: "not JSON\n",
		};
		try {
			for (const [file, text] of Object.entries(files)) {
				mkdirSync(path.dirname(path.join(at, file)), { recursive: true });
				writeFileSync(path.join(at, file), text);
			}
			const reads: string[] = [];
			const walked: string[] = [];
			const found = workspacePackages(
				at,
				(file) => {
					reads.push(file);
					return readFileSync(path.join(at, file), "utf8");
				},
				(name) => walked.push(name),
			);
			expect(scrub(found.map(({ dir }) => dir))).toEqual(["apps/a", "spikes/s01"]);
			expect(scrub(reads)).toEqual(["apps/a/package.json", "spikes/s01/package.json"]);
			// Each reserved folder is offered and refused by the walk itself.
			expect(new Set(walked.filter((name) => reservedWord.test(name))).size).toBe(3);
		} finally {
			rmSync(at, { recursive: true, force: true });
		}
		const tracked = [
			"package.json",
			"apps/a/package.json",
			`apps/hub-${word}/package.json`,
			`spikes/s70-${word}/nested/package.json`,
			`packages/X-${word.toUpperCase()}/package.json`,
			"packages/b/test/fixtures/c/package.json",
		];
		expect(scrub(tracked.filter(flagChecked))).toEqual(["package.json", "apps/a/package.json"]);
	});

	it("applies the .gitattributes rules", async () => {
		const samples: Record<string, [text: string, eol?: string]> = {
			"src/a.ts": ["auto", "lf"],
			"docs/a.md": ["auto", "lf"],
			"mail/a.eml": ["unset"],
			"spec/vectors/sms/a.json": ["unset"],
			"spikes/s12-sms/vectors/a.json": ["unset"],
			"packages/protocol/scripts/vectors/a.ts": ["auto", "lf"],
			"security/injection-corpus/a.txt": ["unset"],
			"spikes/s01-sqlite3mc/fixtures/a.json": ["unset"],
			"probe-android/gradlew.bat": ["auto", "crlf"],
			"tools/a.cmd": ["auto", "crlf"],
		};
		const binaries = ["a.node", "a.wasm", "a.zip", "a.whl", "a.sqlite", "a.png", "a.kbx", "a.sig"];
		const files = [...Object.keys(samples), ...binaries];
		const { stdout } = await git("check-attr", "text", "eol", "binary", "--", ...files);
		const attr = (file: string, name: string): string | undefined =>
			new RegExp(`^${file.replaceAll(".", "\\.")}: ${name}: (.+)$`, "m").exec(stdout)?.[1];
		for (const [file, [text, eol]] of Object.entries(samples)) {
			expect(attr(file, "text"), `${file} text`).toBe(text);
			if (eol) expect(attr(file, "eol"), `${file} eol`).toBe(eol);
		}
		for (const file of binaries) expect(attr(file, "binary"), file).toBe("set");
	});

	it("stores text files with LF in the index", async () => {
		const { stdout } = await git("ls-files", "--eol");
		const crlf = stdout
			.split(/\r?\n/)
			.filter((line) => /^i\/(?:crlf|mixed)\s/.test(line) && !/attr\/-text/.test(line));
		expect(crlf).toEqual([]);
	});

	it("ignores .env.live, which only the main checkout may hold, and lists names only in the example", async () => {
		const execution = startInventoryAfter(async (git) => {
			expect((await git("check-ignore", "-q", ".env.live")).code).toBe(0);
			expect((await git("check-ignore", "-q", ".env.live.example")).code).toBe(1);
			const values = read(".env.live.example")
				.split(/\r?\n/)
				.filter((line) => line.trim() !== "" && !line.startsWith("#"))
				.filter((line) => !/^[A-Z][A-Z0-9_]*=$/.test(line));
			expect(values).toEqual([]);
		});
		observeInventoryFailure(execution, (diagnostic) => console.error(diagnostic));
		await joinInventoryExecution(execution);
	}, 300_000);
});
