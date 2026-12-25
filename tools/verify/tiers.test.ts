import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
	RESERVED_TESTS,
	reservedGlobs,
	reservedWord,
	workspacePackageDirs,
} from "../../reserved-tests.ts";
import { capabilities as kitCapabilities } from "../../spikes/kit/vitest.ts";
import {
	heavyCapabilities,
	heavyVitestConfig,
	PLUGIN_MISSING,
	type Tier,
	tierFiles,
	vitestConfig,
} from "../../vitest.shared.ts";
import { literals } from "./lib/imports.ts";
import { capture } from "./lib/spawn.ts";

const root = path.resolve(import.meta.dirname, "..", "..");
const config = (mode: string, flag?: string) => {
	vi.stubEnv(RESERVED_TESTS, flag);
	try {
		return vitestConfig({ command: "serve", mode });
	} finally {
		vi.unstubAllEnvs();
	}
};
const pluginNames = (mode: string, flag?: string) =>
	(config(mode, flag).plugins ?? []).map((plugin) => (plugin as { name?: string }).name);

interface TurboTask {
	readonly cache?: boolean;
	readonly env?: readonly string[];
	readonly passThroughEnv?: readonly string[];
	readonly inputs?: readonly string[];
}
interface TurboConfig {
	readonly globalDependencies?: readonly string[];
	readonly globalPassThroughEnv?: readonly string[];
	readonly tasks?: Readonly<Record<string, TurboTask>>;
}
const turboConfig = (dir: string): TurboConfig =>
	JSON.parse(readFileSync(path.join(root, dir, "turbo.json"), "utf8")) as TurboConfig;
const turbo = turboConfig("");

describe("test tiers", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	it("runs only unit tests by default and never loads .env files", () => {
		vi.stubEnv("CI", "");
		const { envDir, test } = config("test");
		expect(envDir).toBe(false);
		// The tier's glob and passWithNoTests arrive through draftyak:reserved-tests; test/
		// reserved-tests.test.ts runs real Vitest to prove them.
		expect(test).toMatchObject({
			maxWorkers: 2,
			include: [PLUGIN_MISSING],
			testTimeout: 30_000,
			hookTimeout: 30_000,
		});
		expect(test?.passWithNoTests).toBeUndefined();
		expect(test?.exclude).toEqual(
			expect.arrayContaining([tierFiles.heavy, tierFiles.live, tierFiles.device]),
		);
	});

	it.each<[NodeJS.Platform, string, string, number, number]>([
		["win32", "true", "test", 3, 90_000],
		["win32", "true", "heavy", 2, 30_000],
		["win32", "", "test", 2, 30_000],
		["linux", "true", "test", 2, 30_000],
	])(
		"on %s with CI=%j, --mode %s uses %i workers and %i ms",
		(platform, ci, mode, workers, timeout) => {
			vi.spyOn(process, "platform", "get").mockReturnValue(platform);
			vi.stubEnv("CI", ci);
			expect(config(mode).test).toMatchObject({
				maxWorkers: workers,
				testTimeout: timeout,
				hookTimeout: timeout,
			});
		},
	);

	it("turns Vitest's module cache off for every run", () => {
		expect(config("test").test?.fsModuleCache).toBe(false);
		expect(config("test").test?.fsModuleCachePath).toBeUndefined();
	});

	it.each<Tier>(["heavy", "live", "device"])(
		"--mode %s leaves out no file of its own tier",
		(tier) => {
			const { test } = config(tier);
			expect(test).toMatchObject({
				maxWorkers: 2,
				include: [PLUGIN_MISSING],
				testTimeout: 30_000,
			});
			expect(test?.exclude).not.toContain(tierFiles[tier]);
		},
	);

	it("leaves reserved paths out of every tier unless the flag is exactly 1", () => {
		for (const mode of ["test", "heavy", "live", "device"]) {
			expect(config(mode).test?.exclude, mode).toEqual(expect.arrayContaining([...reservedGlobs]));
			const optIn = config(mode, "1").test?.exclude ?? [];
			expect(
				reservedGlobs.filter((glob) => optIn.includes(glob)),
				mode,
			).toEqual([]);
			expect([pluginNames(mode), pluginNames(mode, "1")], mode).toEqual([
				["draftyak:reserved-tests"],
				["draftyak:reserved-tests"],
			]);
		}
	});

	it.each(["", "0", "true", "yes", " 1", "1 ", "01", "on"])(
		"refuses the flag value %j when a config loads",
		(value) => {
			expect(() => config("test", value)).toThrow(`${RESERVED_TESTS} must be unset (off)`);
		},
	);

	it("refuses an unknown mode", () => {
		expect(() => config("production")).toThrow('unknown test tier "production"');
	});

	// test/turbo-env.heavy.test.ts runs turbo to prove the cache split this declares.
	it("hashes the flag into the cached unit task, and never caches heavy, live or device", () => {
		const hashed = (task: string) =>
			(turbo.tasks?.[task]?.env ?? []).some((name) =>
				new RegExp(`^${name.replaceAll("*", ".*")}$`).test(RESERVED_TESTS),
			);
		expect(["test", "test:heavy", "test:live", "test:device"].map(hashed)).toEqual([
			true,
			true,
			true,
			true,
		]);
		expect(turbo.tasks?.test?.cache).not.toBe(false);
		expect(
			["test:heavy", "test:live", "test:device"].map((task) => turbo.tasks?.[task]?.cache),
		).toEqual([false, false, false]);
		expect(turbo.globalDependencies).toEqual(
			expect.arrayContaining(["reserved-tests.ts", "vitest.shared.ts"]),
		);
	});

	// A reserved spike's typecheck and build go through the kit, which checks the flag: hashing it
	// keeps a default run's cached result from standing in for an opted-in one. The launcher marker
	// is hashed too (the case below).
	it("hashes the flag into typecheck and build, and passes the typecheck marks folder through unhashed", () => {
		expect([turbo.tasks?.typecheck?.env, turbo.tasks?.build?.env]).toEqual([
			[RESERVED_TESTS, "DRAFTYAK_GATE_ROOT"],
			[RESERVED_TESTS, "DRAFTYAK_GATE_ROOT"],
		]);
		expect([turbo.tasks?.typecheck?.passThroughEnv, turbo.tasks?.build?.passThroughEnv]).toEqual([
			["DRAFTYAK_TYPECHECK_MARKS"],
			undefined,
		]);
	});

	// The launchers set DRAFTYAK_GATE_ROOT after their input gate passed, and the kit trusts it
	// in their tasks. Every task gets it, and every cached task hashes it (test through DRAFTYAK_*),
	// so a gated and an ungated run never share a cache entry: a launcher never replays the output of
	// a typecheck, build or test that ran ungated. The kit loads lib/bootstrap.ts in-process, so a
	// change to it misses every cached task.
	it("passes the launcher marker to every task, hashes it into every cached task, and hashes bootstrap.ts", () => {
		const marker = "DRAFTYAK_GATE_ROOT";
		expect(turbo.globalPassThroughEnv).toContain(marker);
		const hashed = (task: string) =>
			(turbo.tasks?.[task]?.env ?? []).some((name) =>
				new RegExp(`^${name.replaceAll("*", ".*")}$`).test(marker),
			);
		expect(["test", "test:heavy", "typecheck", "build"].map(hashed)).toEqual([
			true,
			true,
			true,
			true,
		]);
		expect(turbo.globalDependencies).toContain("tools/verify/lib/bootstrap.ts");
	});

	// The kit's tests load tools/verify modules, so a cached kit result must miss when one changes:
	// each file outside the kit that a kit module loads, or tsc reads for it, is hashed.
	it("hashes into the kit's test and typecheck every file outside the kit that its modules load", () => {
		const kit = "spikes/kit";
		const modules = /\.[cm]?ts$/;
		const own = (dir: string): string[] =>
			readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
				const rel = `${dir}/${entry.name}`;
				if (entry.name === "node_modules" || reservedWord.test(rel)) return [];
				if (entry.isDirectory()) return own(rel);
				return modules.test(entry.name) ? [rel] : [];
			});
		const seen = new Set<string>();
		const visit = (rel: string): void => {
			if (seen.has(rel)) return;
			seen.add(rel);
			if (reservedWord.test(rel) || !modules.test(rel) || !existsSync(path.join(root, rel))) return;
			for (const { value, kind } of literals(readFileSync(path.join(root, rel), "utf8"))) {
				if (kind !== "other" && value.startsWith(".")) {
					visit(path.posix.normalize(path.posix.join(path.posix.dirname(rel), value)));
				}
			}
		};
		for (const file of own(kit)) visit(file);
		const outside = [...seen].filter((rel) => !rel.startsWith(`${kit}/`));
		expect(outside).toContain("tools/verify/lib/proof.ts");
		const configured = existsSync(path.join(root, kit, "turbo.json"));
		const tasks = (configured ? turboConfig(kit).tasks : undefined) ?? {};
		const at = "$TURBO_ROOT$/";
		const hashed = (task: string, rel: string): boolean =>
			(turbo.globalDependencies ?? []).includes(rel) ||
			(tasks[task]?.inputs ?? []).some(
				(glob) => glob.startsWith(at) && path.posix.matchesGlob(rel, glob.slice(at.length)),
			);
		expect(["test", "typecheck"].map((task) => tasks[task]?.inputs?.[0])).toEqual([
			"$TURBO_DEFAULT$",
			"$TURBO_DEFAULT$",
		]);
		expect(
			["test", "typecheck"].map((task) => outside.filter((rel) => !hashed(task, rel))),
		).toEqual([[], []]);
	});

	// turbo's strict env mode drops what no setting names, and cmd.exe then searches the task's
	// working folder before PATH for a bare command.
	it("passes the Windows command-search setting to every task", () => {
		expect(turbo.globalPassThroughEnv).toContain("NoDefaultCurrentDirectoryInExePath");
	});

	// A package's env or passThroughEnv for a task takes the place of the root's, so both stay with
	// the root turbo.json. The one package setting is the Python runtime spike's pass-through of the
	// three Actions context names its heavy timing route reads: for a task that is never cached and
	// whose root definition passes nothing through, it replaces and hashes nothing.
	it("leaves every task's env and passThroughEnv to the root turbo.json, but one uncached pass-through", () => {
		const packages = workspacePackageDirs(root).filter(
			(dir) => !reservedWord.test(dir) && existsSync(path.join(root, dir, "turbo.json")),
		);
		expect(packages.length).toBeGreaterThan(1);
		const overrides = packages.flatMap((dir) =>
			Object.entries(turboConfig(dir).tasks ?? {})
				.filter(([, task]) => "env" in task || "passThroughEnv" in task)
				.map(([name, task]) => [`${dir}#${name}`, task] as const),
		);
		expect(overrides).toEqual([
			[
				"spikes/s11-python-runtime#test:heavy",
				{ passThroughEnv: ["GITHUB_ACTIONS", "GITHUB_WORKFLOW", "GITHUB_JOB"] },
			],
		]);
		expect(turbo.tasks?.["test:heavy"]).toMatchObject({ cache: false, env: ["DRAFTYAK_*"] });
		expect(turbo.tasks?.["test:heavy"]?.passThroughEnv).toBeUndefined();
	});
});

describe("heavyVitestConfig", () => {
	const extra = {
		nowhere: { description: "never", detect: () => false },
		here: { description: "always", detect: () => true },
	};
	const heavyConfig = (mode: string, strict = "", ci?: string) => {
		vi.stubEnv("CI", "");
		vi.stubEnv("DRAFTYAK_STRICT_SKIPS", strict);
		if (ci !== undefined) vi.stubEnv("CI", ci);
		try {
			return heavyVitestConfig({ command: "serve", mode }, extra);
		} finally {
			vi.unstubAllEnvs();
		}
	};

	it("keeps the tiers and adds a requires: tag per capability, skipping only missing ones", () => {
		const heavy = heavyConfig("heavy").test;
		// The tier's glob arrives through draftyak:reserved-tests; the runs below use it.
		expect(heavy?.include).toEqual([PLUGIN_MISSING]);
		expect(heavy?.tags?.map((tag) => tag.name)).toEqual([
			"requires:cargo",
			"requires:symlink-privilege",
			"requires:windows",
			"requires:linux",
			"requires:macos",
			"requires:posix",
			"requires:nowhere",
			"requires:here",
		]);
		const skipped = (name: string) =>
			heavy?.tags?.find((tag) => tag.name === `requires:${name}`)?.skip;
		const hosts: Record<string, string> = { win32: "windows", linux: "linux", darwin: "macos" };
		const host = hosts[process.platform];
		expect([skipped("nowhere"), skipped("here"), host && skipped(host)]).toEqual([
			true,
			undefined,
			undefined,
		]);
	});

	it.each(["", "true"])("preserves platform and CI timeouts for every tier (CI=%j)", (ci) => {
		const timeouts = ["test", "heavy", "live", "device"].map((mode) => {
			const test = heavyConfig(mode, "", ci).test;
			return [test?.testTimeout, test?.hookTimeout];
		});
		const unit = process.platform === "win32" && ci === "true" ? 90_000 : 30_000;
		expect(timeouts).toEqual([
			[unit, unit],
			[300_000, 300_000],
			[600_000, 600_000],
			[600_000, 600_000],
		]);
	});

	it("detects and describes the tags it shares with the spike kit as the kit does", () => {
		const shared = Object.keys(heavyCapabilities).filter((name) => name in kitCapabilities);
		expect(shared).toEqual(["symlink-privilege", "windows", "linux", "macos", "posix"]);
		for (const name of shared) {
			const [ours, kit] = [heavyCapabilities[name], kitCapabilities[name]];
			expect([ours?.description, ours?.detect()], name).toEqual([kit?.description, kit?.detect()]);
		}
	});

	it("adds the strict-skips plugin to heavy runs only, and refuses other strict values", () => {
		const plugins = (mode: string, strict?: string) =>
			(heavyConfig(mode, strict).plugins ?? []).map((plugin) => (plugin as { name: string }).name);
		const shared = "draftyak:reserved-tests";
		expect(plugins("heavy", "1")).toEqual([shared, "draftyak:strict-skips"]);
		expect([plugins("heavy"), plugins("heavy", "0")]).toEqual([[shared], [shared]]);
		expect(plugins("test", "1")).toEqual([shared]);
		expect(() => heavyConfig("heavy", "true")).toThrow('not "true"');
	});
});

describe("heavyVitestConfig in a Vitest run, with cargo hidden from PATH", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "draftyak-tiers-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const shared = pathToFileURL(path.resolve(import.meta.dirname, "..", "..", "vitest.shared.ts"));
	const write = (file: string, text: string) => writeFileSync(path.join(dir, file), text);
	write(
		"vitest.config.mjs",
		`import { heavyVitestConfig } from ${JSON.stringify(shared.href)};
export default (env) => {
	const config = heavyVitestConfig(env);
	return { ...config, test: { ...config.test, globals: true } };
};
`,
	);
	write(
		"cargo.heavy.test.ts",
		`it("needs cargo", { tags: ["requires:cargo"] }, () => {
	throw new Error("ran without cargo");
});
it("runs anywhere", () => {});
`,
	);
	write("skip.heavy.test.ts", `it.skip("skipped by hand", () => {});\nit("runs", () => {});\n`);

	const manifest = createRequire(import.meta.url).resolve("vitest/package.json");
	const { bin } = JSON.parse(readFileSync(manifest, "utf8")) as { bin: { vitest: string } };
	const vitest = path.join(path.dirname(manifest), bin.vitest);
	const cargo = process.platform === "win32" ? "cargo.exe" : "cargo";
	const withoutCargo = (process.env.PATH ?? "")
		.split(path.delimiter)
		.filter((entry) => entry !== "" && !existsSync(path.join(entry, cargo)))
		.join(path.delimiter);
	// A clean child: no outer Vitest state, colours or CI behaviour.
	const inherited =
		/^(?:VITEST|TEST$|NODE_ENV$|DRAFTYAK_STRICT|FORCE_COLOR$|GITHUB_ACTIONS$|CI$|PATH$)/i;
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !inherited.test(name)),
	);
	const run = (filters: string[], strict = false) =>
		capture(
			{
				command: process.execPath,
				args: [
					vitest,
					"run",
					"--mode",
					"heavy",
					"--configLoader",
					"native",
					"--reporter=default",
					"--exclude",
					"**/*siwc*/**",
					"--exclude",
					"**/*siwc*",
					"--exclude",
					"**/*dynamic-agent*",
					"--exclude",
					"**/*dynamic_agent*",
					...filters,
				],
			},
			{
				cwd: dir,
				env: {
					...env,
					PATH: withoutCargo,
					NO_COLOR: "1",
					...(strict ? { DRAFTYAK_STRICT_SKIPS: "1" } : {}),
				},
			},
		);
	const strictMessage = "heavy test(s) skipped instead of running:";

	it("skips the requires:cargo test and passes", async () => {
		const result = await run(["cargo"]);
		expect(result.stdout).toContain("1 passed | 1 skipped (2)");
		expect(result.code).toBe(0);
	}, 120_000);

	it("fails an untagged it.skip under DRAFTYAK_STRICT_SKIPS=1, but not the routed cargo test", async () => {
		const result = await run([], true);
		const output = result.stdout + result.stderr;
		expect(output).toContain(`1 ${strictMessage}\n  skip.heavy.test.ts > skipped by hand\n`);
		expect(result.code).toBe(1);
		const routed = await run(["cargo"], true);
		expect(routed.stdout + routed.stderr).not.toContain(strictMessage);
		expect(routed.code).toBe(0);
	}, 120_000);
});

interface VitestMetadata {
	readonly name: string;
	readonly bin: { readonly vitest: string };
	readonly exports: {
		readonly ".": { readonly import: string | { readonly default: string } };
	};
}

function ownVitest(): { readonly cli: string; readonly entryUrl: string } {
	const manifest = createRequire(import.meta.url).resolve("vitest/package.json");
	const installed: VitestMetadata = JSON.parse(readFileSync(manifest, "utf8"));
	expect(installed.name).toBe("vitest");
	const root = path.dirname(realpathSync(manifest));
	const entry = installed.exports["."].import;
	const publicEntry = typeof entry === "string" ? entry : entry.default;
	return {
		cli: realpathSync(path.resolve(root, installed.bin.vitest)),
		entryUrl: pathToFileURL(realpathSync(path.resolve(root, publicEntry))).href,
	};
}

const discoveryModes = ["test", "heavy", "live", "device"] as const;

describe("test worker capacity", () => {
	it.each([
		["", 2],
		["true", process.platform === "win32" ? 3 : 2],
	])("with CI=%j, executes every unit file using at most %i worker slots", (ci, workers) => {
		const project = realpathSync(mkdtempSync(path.join(os.tmpdir(), "draftyak-worker-capacity-")));
		try {
			const { cli, entryUrl } = ownVitest();
			const shared = path.resolve(import.meta.dirname, "../../vitest.shared.ts");
			writeFileSync(
				path.join(project, "vitest.config.mts"),
				`export { vitestConfig as default } from ${JSON.stringify(pathToFileURL(shared).href)};\n`,
			);
			const markers = path.join(project, "markers");
			mkdirSync(markers);
			const cases = Array.from({ length: 6 }, (_, index) => `case-${index}`);
			for (const name of cases) {
				writeFileSync(
					path.join(project, `${name}.test.ts`),
					`import { expect, it } from ${JSON.stringify(entryUrl)};
import { writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
it('uses a bounded worker slot', async () => {
	const slot = Number(process.env.VITEST_POOL_ID);
	expect(Number.isInteger(slot)).toBe(true);
	expect(slot).toBeGreaterThanOrEqual(1);
	expect(slot).toBeLessThanOrEqual(${workers});
	await setTimeout(25);
	writeFileSync(${JSON.stringify(path.join(markers, name))}, 'DYTEST', { flag: 'wx' });
});
`,
				);
			}
			const result = spawnSync(
				process.execPath,
				[
					cli,
					"run",
					"--mode",
					"test",
					"--reporter=default",
					"--exclude",
					"**/*siwc*/**",
					"--exclude",
					"**/*siwc*",
					"--exclude",
					"**/*dynamic-agent*",
					"--exclude",
					"**/*dynamic_agent*",
				],
				{
					cwd: project,
					env: { ...process.env, CI: ci, VITEST_MAX_WORKERS: "" },
					encoding: "utf8",
					windowsHide: true,
					timeout: 20_000,
					maxBuffer: 1024 * 1024,
				},
			);
			expect(result.error).toBeUndefined();
			expect(result.signal).toBeNull();
			expect(result.status, result.stdout + result.stderr).toBe(0);
			expect(readdirSync(markers).sort()).toEqual(cases);
		} finally {
			expect(lstatSync(project).isSymbolicLink()).toBe(false);
			expect(realpathSync(project)).toBe(project);
			rmSync(project, { recursive: true, force: true });
			expect(existsSync(project)).toBe(false);
		}
	});
});

describe("test tier file discovery", () => {
	it.each(discoveryModes)("executes only the synthetic %s TS and TSX fixtures", (mode) => {
		const project = realpathSync(mkdtempSync(path.join(os.tmpdir(), "draftyak-tier-discovery-")));
		try {
			// A temporary project must be outside every worktree, including a redirected temp root.
			const location = spawnSync(
				"git",
				[
					"--no-optional-locks",
					"-c",
					"gc.auto=0",
					"-c",
					"maintenance.auto=false",
					"-C",
					project,
					"rev-parse",
					"--is-inside-work-tree",
				],
				{ encoding: "utf8", windowsHide: true, timeout: 20_000 },
			);
			expect(location.error).toBeUndefined();
			expect(location.signal).toBeNull();
			expect(location.status).toBe(128);

			const { cli, entryUrl } = ownVitest();
			const shared = path.resolve(import.meta.dirname, "../../vitest.shared.ts");
			const fixtureConfig = path.join(project, "vitest.config.mts");
			writeFileSync(
				fixtureConfig,
				"export { vitestConfig as default } from " +
					JSON.stringify(pathToFileURL(shared).href) +
					";\n",
			);
			const markers = path.join(project, "markers");
			mkdirSync(markers);
			for (const fixtureMode of discoveryModes) {
				for (const extension of ["ts", "tsx"]) {
					const name = fixtureMode + "." + extension;
					const filename =
						fixtureMode === "test"
							? "ordinary.test." + extension
							: "selected." + fixtureMode + ".test." + extension;
					const source = [
						"import { expect, it } from " + JSON.stringify(entryUrl) + ";",
						'import { writeFileSync } from "node:fs";',
						"it(" + JSON.stringify("DYTEST " + name) + ", () => {",
						"  expect(process.env.DYTEST_SELECTED_MODE).toBe(" + JSON.stringify(fixtureMode) + ");",
						"  writeFileSync(" +
							JSON.stringify(path.join(markers, name)) +
							', "DYTEST", { flag: "wx" });',
						"});",
						"",
					].join("\n");
					writeFileSync(path.join(project, filename), source);
				}
			}
			const result = spawnSync(
				process.execPath,
				[
					cli,
					"run",
					"--config",
					fixtureConfig,
					"--mode",
					mode,
					"--reporter=default",
					"--exclude",
					"**/*siwc*/**",
					"--exclude",
					"**/*siwc*",
					"--exclude",
					"**/*dynamic-agent*",
					"--exclude",
					"**/*dynamic_agent*",
				],
				{
					cwd: project,
					env: { ...process.env, DYTEST_SELECTED_MODE: mode },
					encoding: "utf8",
					windowsHide: true,
					timeout: 20_000,
					maxBuffer: 1024 * 1024,
				},
			);
			expect(result.error).toBeUndefined();
			expect(result.signal).toBeNull();
			expect(result.status, result.stdout + result.stderr).toBe(0);
			expect(readdirSync(markers).sort()).toEqual([mode + ".ts", mode + ".tsx"]);
			for (const name of readdirSync(markers)) {
				expect(readFileSync(path.join(markers, name), "utf8")).toBe("DYTEST");
			}
		} finally {
			expect(lstatSync(project).isSymbolicLink()).toBe(false);
			expect(realpathSync(project)).toBe(project);
			rmSync(project, { recursive: true, force: true });
			expect(existsSync(project)).toBe(false);
		}
	});
});
