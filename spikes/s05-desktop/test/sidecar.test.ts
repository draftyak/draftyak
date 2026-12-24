// Offline checks: the Tauri config against the installed CLI's schema and the pinned versions, and
// the stub hub's framing and stdout before an unlock (which needs no staged files).
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { unstageSidecar } from "../tauri-app/scripts/stage-sidecar.ts";
import vitestConfig from "../vitest.config.ts";

const spikeDir = path.resolve(import.meta.dirname, "..");
const tauriDir = path.join(spikeDir, "tauri-app", "src-tauri");
const require = createRequire(path.join(spikeDir, "package.json"));
const read = (file: string): string => fs.readFileSync(file, "utf8");
const json = (file: string): Record<string, unknown> => JSON.parse(read(file));
const config = json(path.join(tauriDir, "tauri.conf.json"));

interface Schema {
	readonly $ref?: string;
	readonly properties?: Readonly<Record<string, Schema>>;
	readonly allOf?: readonly Schema[];
	readonly anyOf?: readonly Schema[];
	readonly oneOf?: readonly Schema[];
	readonly definitions?: Readonly<Record<string, Schema>>;
}

// The JSON paths of keys that no schema for their object declares, following $ref and *Of.
function unknownKeys(value: unknown, schema: Schema, root: Schema, at = "$"): string[] {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
	const expand = (node: Schema): Schema[] => {
		const ref = node.$ref?.replace("#/definitions/", "");
		if (ref !== undefined) return expand(root.definitions?.[ref] ?? {});
		const alternatives = [...(node.allOf ?? []), ...(node.anyOf ?? []), ...(node.oneOf ?? [])];
		return [node, ...alternatives.flatMap(expand)];
	};
	const known: Record<string, Schema> = Object.assign(
		{},
		...expand(schema).map((node) => node.properties ?? {}),
	);
	return Object.entries(value).flatMap(([key, item]) => {
		const child = known[key];
		return child ? unknownKeys(item, child, root, `${at}.${key}`) : [`${at}.${key}`];
	});
}

const lockedVersion = (crate: string): string | undefined =>
	read(path.join(tauriDir, "Cargo.lock"))
		.split("[[package]]")
		.map((entry) => /name = "(.+)"\s+version = "(.+)"/.exec(entry))
		.find((match) => match?.[1] === crate)?.[2];

describe("tauri-app config", () => {
	it("uses only keys that @tauri-apps/cli 2.12.3's config schema declares", () => {
		const cli = path.dirname(require.resolve("@tauri-apps/cli/package.json"));
		expect(json(path.join(cli, "package.json")).version).toBe("2.12.3");
		const schema = json(path.join(cli, "config.schema.json")) as Schema;
		expect(unknownKeys(config, schema, schema)).toEqual([]);
		expect(unknownKeys({ app: { windowz: [] } }, schema, schema)).toEqual(["$.app.windowz"]);
	});

	it("bundles draftyak-node and the hub under the spike's own identifier, with no shell plugin", () => {
		expect(config.identifier).toBe("com.draftyak.spike.desktop");
		expect(config.bundle).toMatchObject({
			externalBin: ["binaries/draftyak-node"],
			resources: ["resources/"],
		});
		expect(Object.keys((config.plugins ?? {}) as object)).not.toContain("shell");
	});

	it("pins tauri 2.12.4, tauri-build 2.7.3 and @tauri-apps/api 2.12.4, without the shell plugin", () => {
		const manifest = read(path.join(tauriDir, "Cargo.toml"));
		expect(manifest).toMatch(/^tauri = \{ version = "=2\.12\.4", optional = true(?:,| \})/m);
		expect(manifest).toMatch(/^tauri-build = \{ version = "=2\.7\.3", optional = true \}$/m);
		expect(manifest).toMatch(/^default = \["app"\]\napp = \["dep:tauri", "dep:tauri-build"[,\]]/m);
		expect([lockedVersion("tauri"), lockedVersion("tauri-build")]).toEqual(["2.12.4", "2.7.3"]);
		expect(lockedVersion("tauri-plugin-shell")).toBeUndefined();
		expect(json(require.resolve("@tauri-apps/api/package.json")).version).toBe("2.12.4");
	});
});

function frame(value: unknown): Buffer {
	const body = Buffer.from(JSON.stringify(value));
	const head = Buffer.alloc(4);
	head.writeUInt32BE(body.length);
	return Buffer.concat([head, body]);
}

const hubScript = path.join(tauriDir, "resources", "hub.mjs");

// Runs the stub hub on this Node, by default as the supervisor does, writes input to its stdin
// once stderr shows `after` (waiting at most 10 s), closes stdin and waits for the exit.
async function hub(
	input: Buffer,
	args: readonly string[] = ["--disable-sigusr1", hubScript],
	after?: string,
): Promise<{ code: number | null; stdout: number; stderr: string }> {
	const child = spawn(process.execPath, args, { windowsHide: true });
	let stdout = 0;
	child.stdout.on("data", (chunk: Buffer) => {
		stdout += chunk.length;
	});
	const stderr: string[] = [];
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => stderr.push(chunk));
	const exited = once(child, "exit");
	const deadline = Date.now() + 10_000;
	while (after !== undefined && !stderr.join("").includes(after) && Date.now() < deadline) {
		await sleep(20);
	}
	child.stdin.end(input);
	const [exitCode] = (await exited) as [number | null];
	return { code: exitCode, stdout, stderr: stderr.join("") };
}

describe("stub hub framing before an unlock", () => {
	it("stops on stdin EOF with nothing on stdout", async () => {
		const run = await hub(Buffer.alloc(0));
		expect(run).toMatchObject({ code: 0, stdout: 0 });
		expect(run.stderr).toMatch(/^hub: stopping \(stdin closed\)$/m);
	});

	it("logs a resumed frame and stops on the shutdown frame", async () => {
		const run = await hub(Buffer.concat([frame({ power: "resumed" }), frame({ shutdown: true })]));
		expect(run).toMatchObject({ code: 0, stdout: 0 });
		expect(run.stderr).toMatch(/^hub: resumed$/m);
		expect(run.stderr).toMatch(/^hub: stopping \(shutdown frame\)$/m);
	});

	it("refuses an oversized frame, a frame that isn't JSON and a malformed unlock frame", async () => {
		const oversized = Buffer.alloc(4);
		oversized.writeUInt32BE((1 << 20) + 1);
		const notJson = Buffer.concat([Buffer.from([0, 0, 0, 3]), Buffer.from("{x}")]);
		const badUnlock = frame({ masterKey: "zz", bootstrapSecret: "00" });
		const runs = await Promise.all([hub(oversized), hub(notJson), hub(badUnlock)]);
		expect(runs.map((run) => [run.code, run.stdout])).toEqual([
			[2, 0],
			[2, 0],
			[1, 0],
		]);
		expect(runs[2]?.stderr).toMatch(/^hub: stopping \(the unlock frame needs/m);
	});

	it("sends console output and other stray stdout writes to stderr", async () => {
		const writes = [
			`await import(${JSON.stringify(pathToFileURL(hubScript).href)});`,
			'console.log("log line");',
			"console.dir({ dir: 1 });",
			"console.table([{ table: 1 }]);",
			'process.stdout.write("direct write\\n");',
		];
		const args = ["--disable-sigusr1", "--input-type=module", "-e", writes.join("\n")];
		const run = await hub(Buffer.alloc(0), args, "direct write");
		expect(run).toMatchObject({ code: 0, stdout: 0 });
		for (const written of ["log line", "{ dir: 1 }", "table", "direct write"]) {
			expect(run.stderr).toContain(written);
		}
		expect(run.stderr).toMatch(/^hub: stopping \(stdin closed\)$/m);
	});
});

// What stage-sidecar writes, below src-tauri, in a list of this file's own, so a location the code
// leaves out fails its row; and files beside them that a removal must leave, among them names that
// only start like a staged folder's.
const STAGED = ["binaries", "resources/prebuilds", "resources/sqlite3mc", "../ui/vendor"];
const BESIDE = [
	"Cargo.toml",
	"resources/hub.mjs",
	"resources/prebuilds.txt",
	"../ui/index.html",
	"../ui/vendor.txt",
];
const at = (dir: string, rel: string): string => path.join(dir, ...rel.split("/"));
const left = (dir: string, rels: readonly string[]): string[] =>
	rels.filter((rel) => fs.existsSync(at(dir, rel)));

// A temporary tauri-app folder with a file in each of `folders` and each file beside them: `use`
// gets its src-tauri folder, and the folder goes afterwards.
async function inStaged(
	use: (dir: string) => void | Promise<void>,
	folders: readonly string[] = STAGED,
): Promise<void> {
	const app = fs.mkdtempSync(path.join(os.tmpdir(), "draftyak-s05-staged-"));
	const dir = path.join(app, "src-tauri");
	try {
		for (const rel of [...folders.map((folder) => `${folder}/lib/index.js`), ...BESIDE]) {
			fs.mkdirSync(path.dirname(at(dir, rel)), { recursive: true });
			fs.writeFileSync(at(dir, rel), "x\n");
		}
		await use(dir);
	} finally {
		fs.rmSync(app, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	}
}

describe("unstageSidecar", () => {
	const copies = fs.mkdtempSync(path.join(os.tmpdir(), "draftyak-s05-copies-"));
	afterAll(() => fs.rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

	it.each(STAGED)(
		"removes every folder the stage writes, and nothing beside them: %s",
		async (rel) => {
			await inStaged((dir) => {
				unstageSidecar(dir);
				expect([left(dir, [rel]), left(dir, BESIDE)]).toEqual([[], BESIDE]);
			});
		},
	);

	// Before a heavy run on a fresh checkout nothing is staged yet.
	it("leaves a checkout with nothing staged as it is", async () => {
		await inStaged((dir) => {
			unstageSidecar(dir);
			expect(left(dir, BESIDE)).toEqual(BESIDE);
		}, []);
	});

	// A copy of stage-sidecar.ts whose list leaves `rel` out, loading the kit by its file.
	async function without(
		rel: string,
	): Promise<typeof import("../tauri-app/scripts/stage-sidecar.ts")> {
		const kit = pathToFileURL(require.resolve("@draftyak/spike-kit")).href;
		const changes = [
			[`\t"${rel}",\n`, ""],
			['from "@draftyak/spike-kit"', `from ${JSON.stringify(kit)}`],
		] as const;
		const source = read(path.join(spikeDir, "tauri-app", "scripts", "stage-sidecar.ts"));
		const changed = changes.reduce(
			(text, [from, to]) => {
				const parts = text.split(from);
				if (parts.length !== 2) throw new Error(`stage-sidecar.ts must hold ${from} once`);
				return parts.join(to);
			},
			source.replaceAll("\r\n", "\n"),
		);
		const copy = path.join(fs.mkdtempSync(path.join(copies, "copy-")), "stage-sidecar.ts");
		fs.writeFileSync(copy, changed);
		return import(pathToFileURL(copy).href);
	}

	it.each(STAGED)(
		"leaves a staged folder behind once it is left out of the list: %s",
		async (rel) => {
			const copy = await without(rel);
			await inStaged((dir) => {
				copy.unstageSidecar(dir);
				expect(left(dir, STAGED)).toEqual([rel]);
			});
		},
	);

	it("gives the heavy tier a global setup that unstages, and the default tier none", async () => {
		const setups = ["heavy", "test"].map(
			(mode) => vitestConfig({ command: "serve", mode }).test?.globalSetup,
		);
		expect(setups).toEqual([["./test/unstage.ts"], undefined]);
		// The heavy tier's file, ./test/unstage.ts from the spike's folder, with unstageSidecar
		// recorded through stage-sidecar's live binding; a removal that fails throws through both.
		const calls: unknown[][] = [];
		let failing = false;
		const stage = await import("../tauri-app/scripts/stage-sidecar.ts");
		const spied = vi.spyOn(stage, "unstageSidecar").mockImplementation((...args: unknown[]) => {
			calls.push(args);
			if (failing) throw new Error("still held");
		});
		try {
			const { setup, teardown } = await import("./unstage.ts");
			setup();
			teardown();
			expect(calls).toEqual([[], []]);
			failing = true;
			expect(() => setup()).toThrow("still held");
			expect(() => teardown()).toThrow("still held");
		} finally {
			spied.mockRestore();
		}
	});

	// Windows can't remove an addon a running process has loaded; Linux and macOS remove it at once.
	it("removes a staged addon once its hub has exited, retrying on Windows", {
		timeout: 60_000,
	}, async () => {
		await inStaged(async (dir) => {
			const name = `${process.platform}-${process.arch}.node`;
			const pkg = path.dirname(require.resolve("better-sqlite3-multiple-ciphers/package.json"));
			const addon = at(dir, `resources/prebuilds/${name}`);
			fs.copyFileSync(path.join(pkg, "prebuilds", name), addon);
			// The hub: it loads the addon, says so, and exits a second later.
			const code = `process.dlopen({ exports: {} }, ${JSON.stringify(addon)}); console.log("loaded"); setTimeout(() => {}, 1000);`;
			const hub = spawn(process.execPath, ["-e", code], { windowsHide: true });
			const exited = once(hub, "exit");
			const loaded = await new Promise<boolean>((resolve) => {
				hub.stdout.once("data", () => resolve(true));
				hub.once("exit", () => resolve(false));
			});
			expect(loaded).toBe(true);
			let held = false;
			try {
				fs.rmSync(addon);
			} catch {
				held = true;
			}
			unstageSidecar(dir);
			expect([held, left(dir, STAGED)]).toEqual([process.platform === "win32", []]);
			expect((await exited)[0]).toBe(0);
		});
	});
});
