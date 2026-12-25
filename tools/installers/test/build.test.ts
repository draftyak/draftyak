import { generateKeyPairSync } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	truncateSync,
} from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { digest, records } from "../../bundle-hub/src/inventory.ts";
import { guard } from "../../release-guard/src/guard.ts";
import type { Invocation, RunOptions } from "../../verify/lib/spawn.ts";
import { type BuildOptions, buildInstaller, main, NO_APP, tauriCli } from "../src/build.ts";
import type { Runner } from "../src/commands.ts";
import { overlay } from "../src/overlay.ts";
import { hostTarget, INSTALLER_TARGETS, type InstallerTarget } from "../src/targets.ts";
import {
	hostHasInstaller,
	type Json,
	makeStage,
	put,
	readJson,
	reseal,
	scratchFolder,
	signStage,
	testKey,
} from "./helpers/stage.ts";

// The overlay's folders are in the target's notation, and only Windows has drive letters.
const targets = INSTALLER_TARGETS.filter(
	(target) => process.platform !== "win32" || target.platform === "win",
);
const [target] = targets as [InstallerTarget];
const CONFIG = "apps/app/src-tauri/tauri.conf.json";
const SYSTEMS = { win: "windows", darwin: "macos", linux: "linux" };
const settings: Json = {
	productName: "DraftYak",
	version: "0.1.0",
	identifier: "com.draftyak.client",
	build: { frontendDist: "../../web/dist" },
	bundle: { active: false, macOS: { infoPlist: "Info.plist" } },
};
const RELEASE_FILES = ["release.manifest.json", "release.signature"];
const scratch = scratchFolder();
const publicKey = path.join(scratch, "public.pem");
const stages = new Map<InstallerTarget, string>();
let count = 0;
let folder = "";

beforeAll(async () => {
	put(scratch, "public.pem", testKey.publicKey.export({ type: "spki", format: "pem" }));
	for (const row of targets) {
		const stage = await makeStage(scratch, row);
		if (row.platform === "darwin") {
			put(stage, "native/prebuilds/darwin-arm64.node", Buffer.from("cffaedfe01", "hex"));
			reseal(stage);
		}
		await signStage(stage);
		stages.set(row, stage);
	}
}, 120_000);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => {
	folder = path.join(scratch, `case-${++count}`);
	put(folder, CONFIG, JSON.stringify(settings));
	put(folder, "apps/app/package.json", JSON.stringify({ version: "0.1.0" }));
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const options = (change: Partial<BuildOptions> = {}): BuildOptions => ({
	stage: stages.get(change.target ?? target) ?? "",
	publicKey,
	out: path.join(folder, "out"),
	repository: folder,
	target,
	...change,
});

interface Call extends Invocation {
	readonly options: RunOptions;
}

const artifact = (row: InstallerTarget): string => `DraftYak_0.1.0_test${row.extension}`;

/** Stands in for codesign and the Tauri CLI: it writes what the bundler would, where it would. */
function bundler(
	row: InstallerTarget = target,
	change: (bundles: string) => void = () => {},
	code = 0,
): { calls: Call[]; seen: { config?: Json; stage: string[] }; runner: Runner } {
	const calls: Call[] = [];
	const seen: { config?: Json; stage: string[] } = { stage: [] };
	const runner: Runner = async (invocation, where = {}) => {
		calls.push({ ...invocation, options: where });
		if (invocation.command !== process.execPath) return 0;
		const file = invocation.args[invocation.args.indexOf("--config") + 1] ?? "";
		seen.config = JSON.parse(readFileSync(file, "utf8")) as Json;
		const stage = path.join(path.dirname(file), "hub-runtime");
		// What the bundler is given matches the inventory that it packs.
		for (const { path: name, sha256 } of records(readJson(stage, "inventory.json").files))
			expect(digest(readFileSync(path.join(stage, name))), name).toBe(sha256);
		seen.stage = readdirSync(stage).sort();
		const bundles = path.join(where.env?.CARGO_TARGET_DIR ?? "", row.triple, "release/bundle");
		put(bundles, `${row.bundle}/${artifact(row)}`, "synthetic installer, never run");
		put(bundles, `${row.bundle}/other.txt`, "another file the bundler leaves");
		if (row.platform === "darwin")
			cpSync(stage, path.join(bundles, "macos/DraftYak.app/Contents/Resources/hub-runtime"), {
				recursive: true,
			});
		change(bundles);
		return code;
	};
	return { calls, seen, runner };
}

const left = (): string[] => readdirSync(folder).filter((name) => name !== "apps");

describe("installers:build", () => {
	it("refuses with one fixed message while there is no apps/app", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		rmSync(path.join(folder, "apps"), { recursive: true });
		const complete = ["--stage", options().stage, "--public-key", publicKey];
		complete.push("--out", options().out);
		for (const args of [[], ["--"], complete, ["--", ...complete]]) {
			expect(await main(args, folder)).toBe(1);
			expect(error.mock.lastCall).toEqual([`installers: ${NO_APP}`]);
		}
		expect(error).toHaveBeenCalledTimes(4);
		expect(readdirSync(folder)).toEqual([]);
	});

	it("explains itself, and asks for the stage, the public key and the folder", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await main(["--help"], folder)).toBe(0);
		expect(log.mock.lastCall?.[0]).toMatch(
			/^usage: .*--stage <folder> --public-key <file> --out <new folder>/,
		);
		for (const args of [
			["--stage", options().stage, "--out", options().out],
			["--stage", "x"],
		]) {
			expect(await main(args, folder)).toBe(1);
			expect(error.mock.lastCall).toEqual([
				"installers: --stage, --public-key and --out are required",
			]);
		}
		expect(await main(["--target", "x"], folder)).toBe(1);
		expect(error.mock.lastCall?.[0]).toMatch(/^installers: Unknown option '--target'/);
	});

	it.each(targets)("builds the $platform installer and records it", async (row) => {
		const { calls, seen, runner } = bundler(row);
		const input = options({ target: row });
		const installer = await buildInstaller(input, runner);
		expect(left()).toEqual(["out"]);
		expect(readdirSync(input.out).sort()).toEqual(["build.json", "files", "release.json"]);
		expect(readdirSync(path.join(input.out, "files"))).toEqual([artifact(row)]);
		const bytes = readFileSync(path.join(input.out, "files", artifact(row)));
		expect(installer).toEqual({
			path: artifact(row),
			sha256: digest(bytes),
			bytes: bytes.length,
		});

		const cli = calls.filter((call) => call.command === process.execPath);
		expect(cli).toHaveLength(1);
		const config = cli[0]?.args[3] ?? "";
		expect(cli[0]?.args).toEqual([
			expect.stringMatching(/[\\/]@tauri-apps[\\/]cli[\\/]tauri\.js$/),
			"build",
			"--config",
			config,
			"--target",
			row.triple,
			"--features",
			"desktop",
			...(row.platform === "darwin" ? [] : ["--no-sign"]),
			"--",
			"--locked",
		]);
		expect(cli[0]?.options.cwd).toBe(path.join(folder, "apps/app"));
		expect(seen.config).toEqual(
			overlay({
				target: row,
				stage: path.join(path.dirname(config), "hub-runtime"),
				app: path.join(folder, "apps/app/src-tauri"),
				templates: path.resolve(import.meta.dirname, "../templates"),
			}),
		);
		expect(seen.stage).toEqual(readdirSync(input.stage).sort());

		expect(readJson(input.out, "build.json")).toEqual({
			schemaVersion: 1,
			installer,
			target: row,
			features: ["desktop"],
			tauriCli: "2.12.3",
			node: {
				path: row.node,
				sha256: digest(readFileSync(path.join(input.stage, row.node))),
				bytes: expect.any(Number),
				version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
			},
			inventorySha256: digest(readFileSync(path.join(input.stage, "inventory.json"))),
			release: RELEASE_FILES.map((name) => {
				const bytes = readFileSync(path.join(input.stage, name));
				return { path: name, sha256: digest(bytes), bytes: bytes.length };
			}),
		});
	});

	it("runs only the Tauri CLI version that its package.json pins", () => {
		expect(tauriCli().version).toBe("2.12.3");
		const pins = { devDependencies: { "@tauri-apps/cli": "2.12.4" } };
		put(folder, "package.json", JSON.stringify(pins));
		expect(() => tauriCli(path.join(folder, "package.json"))).toThrow("not the pinned version");
	});

	it("writes a record that release-guard accepts, and that stops matching a changed file", async () => {
		const { out } = options();
		await buildInstaller(options(), bundler().runner);
		const release = readJson(out, "release.json");
		const root = path.join(out, "files");
		const check = () => guard(release, { root, repo: folder, scope: "artifacts" });
		expect(check().findings).toEqual([]);
		expect(check().checks).toEqual(
			expect.arrayContaining(["artifact-integrity", "version:apps/app", "version:tauri"]),
		);
		put(root, artifact(target), "synthetic installer, changed!!");
		expect(check().findings).toContainEqual({
			check: "artifact-integrity",
			reason: `integrity mismatch: ${artifact(target)}`,
		});
	});

	it.runIf(targets.some((row) => row.platform === "darwin"))(
		"has codesign check the finished app, and fails when it refuses one signature",
		async () => {
			const mac = targets.find((row) => row.platform === "darwin") ?? target;
			const { calls, runner } = bundler(mac);
			await buildInstaller(options({ target: mac }), runner);
			expect(
				calls.map((call) => (call.command === process.execPath ? "app" : call.args[0])),
			).toEqual(["app", "--verify", "--verify", "--verify"]);
			rmSync(path.join(folder, "out"), { recursive: true });
			const failing: Runner = async (invocation, where) => {
				const code = await runner(invocation, where);
				return invocation.command === "/usr/bin/codesign" ? 1 : code;
			};
			await expect(buildInstaller(options({ target: mac }), failing)).rejects.toThrow(
				"codesign failed with exit code 1",
			);
			expect(left()).toEqual([]);
		},
	);

	it.each<[string, (stage: string) => void | Promise<void>, string]>([
		[
			"was not signed yet",
			(stage) => {
				for (const file of RELEASE_FILES) rmSync(path.join(stage, file));
			},
			"has no release.manifest.json: the owner has to sign it first",
		],
		[
			"was signed halfway",
			(stage) => rmSync(path.join(stage, "release.signature")),
			"a signing of this stage stopped halfway: delete release.manifest.json from it",
		],
		[
			"changed after signing, with an inventory that fits",
			(stage) => {
				const kept = path.join(folder, "kept");
				for (const file of RELEASE_FILES) {
					put(kept, file, readFileSync(path.join(stage, file)));
					rmSync(path.join(stage, file));
				}
				put(stage, "hub/hub.mjs", "export const hub = 'another';\n");
				reseal(stage);
				cpSync(kept, stage, { recursive: true });
				rmSync(kept, { recursive: true });
			},
			"the stage is not the signed one: hub/hub.mjs differs",
		],
		[
			"was signed by another key",
			async (stage) => {
				for (const file of RELEASE_FILES) rmSync(path.join(stage, file));
				await signStage(stage, generateKeyPairSync("ed25519"));
			},
			"the signature does not fit",
		],
	])("refuses a stage that %s, before anything runs", async (_, change, message) => {
		const stage = path.join(folder, "stage");
		cpSync(options().stage, stage, { recursive: true });
		await change(stage);
		const { calls, runner } = bundler();
		await expect(buildInstaller(options({ stage }), runner)).rejects.toThrow(message);
		expect(calls).toEqual([]);
		expect(left()).toEqual(["stage"]);
	});

	it("checks and packs its private copy, whatever happens to the stage meanwhile", async () => {
		const stage = path.join(folder, "stage");
		cpSync(options().stage, stage, { recursive: true });
		const { calls, runner } = bundler();
		const building = buildInstaller(options({ stage }), runner);
		// By its first wait the build has made the copy, and has still to check the release.
		expect(calls).toEqual([]);
		put(stage, "hub/hub.mjs", "export const hub = 'another';\n");
		await building;
		expect(left().sort()).toEqual(["out", "stage"]);
	});

	it.runIf(hostHasInstaller)("names no local path when the system refuses", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const host = hostTarget();
		const args = ["--stage", options({ target: host }).stage, "--public-key", publicKey];
		// No system has names this long, so the last step fails, and its error names both paths.
		args.push("--out", path.join(folder, "x".repeat(300)));
		expect(await main(args, folder, bundler(host).runner)).toBe(1);
		expect(error.mock.lastCall?.[0]).toMatch(/^installers: failed with E[A-Z]+$/);
		expect(left()).toEqual([]);
	});

	it("takes the public half of the key only", async () => {
		const secret = testKey.privateKey.export({ type: "pkcs8", format: "pem" });
		put(folder, "apps/private.pem", secret);
		const { calls, runner } = bundler();
		for (const [file, message] of [
			["apps/private.pem", "this is a private key"],
			[CONFIG, "must be an Ed25519 key as PEM"],
			["apps/missing.pem", "--public-key must be a file with the public half"],
		] as const)
			await expect(
				buildInstaller(options({ publicKey: path.join(folder, file) }), runner),
			).rejects.toThrow(message);
		expect(calls).toEqual([]);
		expect(left()).toEqual([]);
	});

	it("refuses folders behind a link", async () => {
		const elsewhere = path.join(folder, "elsewhere");
		cpSync(options().stage, path.join(elsewhere, "stage"), { recursive: true });
		const link = path.join(folder, "link");
		symlinkSync(elsewhere, link, "junction");
		const { calls, runner } = bundler();
		for (const change of [{ stage: path.join(link, "stage") }, { out: path.join(link, "out") }])
			await expect(buildInstaller(options(change), runner)).rejects.toThrow("contains a link");
		expect(calls).toEqual([]);
		expect(readdirSync(elsewhere)).toEqual(["stage"]);
	});

	it("keeps signing, notarizing and redirecting variables away from the bundler", async () => {
		const dropped = [
			"APPLE_CERTIFICATE",
			"APPLE_ID",
			"APPLE_SIGNING_IDENTITY",
			"CARGO_BUILD_TARGET",
			"NODE_OPTIONS",
			"NSIS_PATH",
			"TAURI_CONFIG",
			"TAURI_SIGNING_PRIVATE_KEY",
			"TAURI_WINDOWS_SIGNTOOL_PATH",
		];
		for (const name of [...dropped, "CARGO_TARGET_DIR", "CI", "TAURI_APP_PATH"])
			vi.stubEnv(name, "DYTEST-from-outside");
		vi.stubEnv("DYTEST_KEPT", "kept");
		const { calls, runner } = bundler();
		await buildInstaller(options(), runner);
		const env = calls.find((call) => call.command === process.execPath)?.options.env ?? {};
		expect(Object.keys(env).filter((name) => dropped.includes(name.toUpperCase()))).toEqual([]);
		expect(Object.values(env)).not.toContain("DYTEST-from-outside");
		expect(env).toMatchObject({
			CI: "true",
			DYTEST_KEPT: "kept",
			// Without it, the CLI takes a configuration in apps/app over the one that was checked.
			TAURI_APP_PATH: path.join(folder, "apps/app/src-tauri"),
		});
	});

	it.each<[string, Json, string]>([
		["test features", { build: { features: ["desktop-tests"] } }, "sets build.features"],
		["an updater", { plugins: { updater: {} } }, "sets plugins.updater"],
		[
			"updater files",
			{ bundle: { createUpdaterArtifacts: true } },
			"bundle.createUpdaterArtifacts",
		],
		["files of its own", { bundle: { resources: ["extra"] } }, "bundle.resources"],
		["programs of its own", { bundle: { externalBin: ["extra"] } }, "bundle.externalBin"],
		["Windows settings", { bundle: { windows: { signCommand: "x" } } }, "bundle.windows"],
		["a macOS identity", { bundle: { macOS: { signingIdentity: "x" } } }, "macOS.signingIdentity"],
		[
			"another version",
			{ version: "0.2.0" },
			"stage is version 0.1.0 and apps/app is version 0.2.0",
		],
		["no version", { version: undefined }, "the app's version: expected text"],
		["its version elsewhere", { version: "../package.json" }, "must state its version"],
		["a path for a name", { productName: "../DraftYak" }, "must be letters and digits"],
		["a list for its bundle settings", { bundle: [] }, "bundle is not an object"],
		["over 1 MiB", { identifier: "x".repeat(1024 * 1024) }, "Bounded file operation refused"],
	])("refuses an app that sets %s, before anything runs", async (_, change, message) => {
		put(folder, CONFIG, JSON.stringify({ ...settings, ...change }));
		const { calls, runner } = bundler();
		await expect(buildInstaller(options(), runner)).rejects.toThrow(message);
		expect(calls).toEqual([]);
		expect(left()).toEqual([]);
	});

	it("reads the app's settings for this system too", async () => {
		const file = `apps/app/src-tauri/tauri.${SYSTEMS[target.platform]}.conf.json`;
		put(folder, file, JSON.stringify({ bundle: { active: false, targets: [target.bundle] } }));
		await buildInstaller(options(), bundler().runner);
		rmSync(path.join(folder, "out"), { recursive: true });
		put(folder, file, JSON.stringify({ bundle: { externalBin: ["extra"] } }));
		await expect(buildInstaller(options(), bundler().runner)).rejects.toThrow("bundle.externalBin");
	});

	it.each(
		targets.flatMap((row) => [
			{ row, name: `tauri.${SYSTEMS[row.platform]}.conf.json5` },
			{ row, name: `Tauri.${SYSTEMS[row.platform]}.toml` },
		]),
	)("refuses $name, which the Tauri CLI would read", async ({ row, name }) => {
		put(folder, `apps/app/src-tauri/${name}`, "");
		const { calls, runner } = bundler(row);
		await expect(buildInstaller(options({ target: row }), runner)).rejects.toThrow(
			`apps/app has ${name}`,
		);
		expect(calls).toEqual([]);
		expect(left()).toEqual([]);
	});

	it.runIf(existsSync(scratch.toLowerCase()))("takes folders in any letter case", async () => {
		const lower = folder.toLowerCase();
		const stage = options().stage.toLowerCase();
		const input = { stage, out: path.join(lower, "Out"), repository: lower };
		await buildInstaller(options(input), bundler().runner);
		expect(left()).toEqual(["Out"]);
	});

	it.each<[string, () => Runner, string]>([
		["fails", () => bundler(target, () => {}, 3).runner, "the Tauri CLI failed with exit code 3"],
		[
			"writes no installer",
			() =>
				bundler(target, (bundles) => rmSync(path.join(bundles, target.bundle, artifact(target))))
					.runner,
			"wrote 0 ",
		],
		[
			"writes two installers",
			() =>
				bundler(target, (bundles) => put(bundles, `${target.bundle}/b${target.extension}`, ""))
					.runner,
			"wrote 2 ",
		],
		[
			"writes a folder in its place",
			() =>
				bundler(target, (bundles) => {
					const file = path.join(bundles, target.bundle, artifact(target));
					rmSync(file);
					mkdirSync(file);
				}).runner,
			"refused",
		],
		[
			"writes more than release-guard reads",
			() =>
				bundler(target, (bundles) => {
					const file = path.join(bundles, target.bundle, artifact(target));
					truncateSync(file, 256 * 1024 * 1024 + 1);
				}).runner,
			"over 256 MiB",
		],
	])("leaves nothing behind when the bundler %s", async (_, runner, message) => {
		await expect(buildInstaller(options(), runner())).rejects.toThrow(message);
		expect(left()).toEqual([]);
	});

	it("replaces nothing when --out appears during the build", async () => {
		const { out } = options();
		const { runner } = bundler(target, () => put(out, "kept.txt", "kept"));
		await expect(buildInstaller(options(), runner)).rejects.toThrow("appeared during the build");
		expect(left()).toEqual(["out"]);
		expect(readdirSync(out)).toEqual(["kept.txt"]);
	});

	it("writes only to a new folder outside the stage", async () => {
		const { runner, calls } = bundler();
		const stage = path.join(folder, "stage");
		cpSync(options().stage, stage, { recursive: true });
		const refuse = async (change: Partial<BuildOptions>, message: string) =>
			expect(buildInstaller(options(change), runner)).rejects.toThrow(message);
		await refuse({ stage, out: path.join(stage, "out") }, "must not be inside the stage");
		await refuse({ out: stage }, "must be a new folder");
		await refuse({ out: path.join(folder, CONFIG, "out") }, "must be a new folder");
		await refuse({ out: `${folder}/missing/../out` }, "dot path components");
		await refuse({ out: path.join(folder, "missing/out") }, "must be a new folder");
		await refuse({ stage: path.join(folder, "missing") }, "--stage must be an existing folder");
		await refuse({ stage: path.join(folder, CONFIG) }, "--stage must be an existing folder");
		expect(calls).toEqual([]);
		expect(left()).toEqual(["stage"]);
		expect(existsSync(path.join(stage, "out"))).toBe(false);
	});
});
