import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	type ConfigEnv,
	defaultExclude,
	type TestTagDefinition,
	type ViteUserConfig,
} from "vitest/config";
import {
	experimental_getRunnerTask,
	type Reporter,
	type TestModule,
	type TestSpecification,
	type Vitest,
	type VitestPluginContext,
} from "vitest/node";
import {
	OFF_NOTICE,
	RESERVED_TESTS,
	repoPath,
	reservedGlobs,
	reservedPath,
	reservedTestsOn,
	type TestTier,
	tierFiles,
} from "./reserved-tests.ts";

export { tierFiles };
export type Tier = TestTier;

// The tier is Vitest's --mode (default "test" = unit): a plain flag, the same in every shell.
export function tierFromMode(mode: string): Tier {
	if (mode === "test") return "unit";
	if (mode === "heavy" || mode === "live" || mode === "device") return mode;
	throw new Error(`unknown test tier "${mode}": use --mode heavy, live or device`);
}

// The include until the draftyak:reserved-tests plugin sets the tier's glob. A config that drops the
// plugin (a factory setting `plugins` without base.plugins) finds no test files and fails, instead
// of running reserved tests.
export const PLUGIN_MISSING = "draftyak-reserved-tests-plugin-missing/**";

// What DRAFTYAK_TEST_COUNTS_DIR receives per run, for the reserved proof: counts per file, never
// test names or messages. Paths are below the repository root where they can be.
export interface FileCounts {
	readonly file: string;
	readonly state: string;
	readonly errors: number;
	readonly passed: number;
	readonly failed: number;
	// Skipped, or never finished (an interrupted run).
	readonly skipped: number;
	readonly todo: number;
}

export interface CountsReport {
	readonly version: 1;
	readonly tier: Tier;
	readonly optIn: boolean;
	readonly root: string;
	readonly reason: string;
	readonly unhandledErrors: number;
	readonly files: readonly FileCounts[];
}

function fileCounts(module: TestModule): FileCounts {
	const tally = { passed: 0, failed: 0, skipped: 0, todo: 0 };
	for (const test of module.children.allTests()) {
		const { state } = test.result();
		if (test.options.mode === "todo") tally.todo++;
		else if (state === "passed") tally.passed++;
		else if (state === "failed") tally.failed++;
		else tally.skipped++;
	}
	const file = repoPath(module.moduleId) ?? module.moduleId;
	return { file, state: module.state(), errors: module.errors().length, ...tally };
}

function countsReporter(dir: string, tier: Tier, optIn: boolean, root: string): Reporter {
	if (!path.isAbsolute(dir)) throw new Error("DRAFTYAK_TEST_COUNTS_DIR must be an absolute path");
	return {
		onTestRunEnd(modules, unhandledErrors, reason) {
			const report: CountsReport = {
				version: 1,
				tier,
				optIn,
				root: repoPath(root) ?? root,
				reason,
				unhandledErrors: unhandledErrors.length,
				files: modules.map(fileCounts),
			};
			mkdirSync(dir, { recursive: true });
			const file = path.join(dir, `${tier}-${process.pid}-${randomUUID()}.json`);
			writeFileSync(file, `${JSON.stringify(report, null, "\t")}\n`);
		},
	};
}

// The reserved globs added to an exclude list, whatever a package config put there.
const withReserved = (list: readonly string[] | undefined): string[] => [
	...new Set([...(list ?? []), ...reservedGlobs]),
];

// One counts report per Vitest run, however often its plugins are configured.
const counted = new WeakSet<object>();

// What a default run's load of a reserved module fails with: no path, no failure marker of the log
// guard's own, so the guard decides from the lines around it.
export const LOADED_RESERVED: string = `a default run loaded a reserved module; ${RESERVED_TESTS}=1 runs it`;

// The file behind a Vite module id, or null for a virtual module (\0-prefixed, or not a path).
export function moduleFile(id: string): string | null {
	if (id.startsWith("\0")) return null;
	const file = id.replace(/[?#].*$/, "");
	const local = file.startsWith("/@fs/") ? file.slice(4).replace(/^\/([A-Za-z]:)/, "$1") : file;
	return path.isAbsolute(local) ? local : null;
}

const reservedModule = (id: string): boolean => {
	const file = moduleFile(id);
	return file !== null && reservedPath(file);
};

// Globs only see paths below Vitest's root or --dir, never that folder's own name. Once Vitest has
// resolved both (CLI --root and --dir included), a run in a reserved folder gets no test files and
// passes with none, while every other run gets its tier's glob. The reserved globs join the resolved
// test, benchmark and typecheck excludes here too, so a package config that replaces test.exclude,
// or `vitest bench`, still leaves reserved files out. Whatever else reaches a reserved module (a
// setup or global setup file, vi.importActual, a computed import, an alias, a package's exports)
// fails its load unless the run is opted in. Vitest's file cache serves a cached module without
// that load, so it never holds a reserved module, and default and opted-in runs never share it.
function reservedTestsPlugin(tier: Tier, optIn: boolean) {
	return {
		name: "draftyak:reserved-tests",
		// Vitest has merged the command line in by now. Where neither it nor the package's config says
		// whether a run without test files passes, the tier does: the unit tier fails.
		config({ test }: ViteUserConfig): void {
			if (test) test.passWithNoTests ??= tier !== "unit";
		},
		load(id: string): null {
			if (!optIn && reservedModule(id)) throw new Error(LOADED_RESERVED);
			return null;
		},
		configureVitest({ vitest, project, defineCacheKeyGenerator }: VitestPluginContext): void {
			defineCacheKeyGenerator(({ id }) =>
				reservedModule(id) ? false : `draftyak:reserved-tests=${optIn ? 1 : 0}`,
			);
			const config = project.config;
			const off = !optIn && [config.root, config.dir].some((dir) => !!dir && reservedPath(dir));
			if (off) config.include = [];
			else if (config.include.length === 1 && config.include[0] === PLUGIN_MISSING) {
				config.include = [tierFiles[tier]];
			}
			if (!optIn) {
				config.exclude = withReserved(config.exclude);
				if (config.benchmark) config.benchmark.exclude = withReserved(config.benchmark.exclude);
				if (config.typecheck) config.typecheck.exclude = withReserved(config.typecheck.exclude);
			}
			const pass = off || config.passWithNoTests;
			config.passWithNoTests = pass;
			vitest.config.passWithNoTests = pass;
			if (off) process.stderr.write(`${OFF_NOTICE}\n`);
			const counts = process.env.DRAFTYAK_TEST_COUNTS_DIR;
			if (counts && !counted.has(vitest)) {
				counted.add(vitest);
				vitest.config.reporters.push(countsReporter(counts, tier, optIn, config.root));
			}
		},
	};
}

// Vitest 5 never reads a parent folder's config, so each package's vitest.config.ts returns this.
// This file is outside every package's rootDir: a tsconfig that emits must leave vitest.config.ts
// out (include src/ only, or use a separate tsconfig.build.json). A factory built on it keeps
// base.plugins.
export function vitestConfig(env: ConfigEnv): ViteUserConfig {
	const tier = tierFromMode(env.mode);
	const optIn = reservedTestsOn();
	const otherTiers = [tierFiles.heavy, tierFiles.live, tierFiles.device];
	const windowsCi = tier === "unit" && process.platform === "win32" && process.env.CI === "true";
	// Slow Windows CI disks can push SQLite unit transactions past the usual 30 seconds.
	const timeout = windowsCi ? 90_000 : 30_000;
	const exclude = tier === "unit" ? [...defaultExclude, ...otherTiers] : [...defaultExclude];
	return {
		// No .env loading: live secrets reach tests only through the spike kit.
		envDir: false,
		// An inline PostCSS config: Vite searches for none, from the root up to the workspace root
		// (past it on Windows), whose plugins it would run at every start.
		css: { postcss: {} },
		plugins: [reservedTestsPlugin(tier, optIn)],
		test: {
			// Bound per-package forks when workspace tasks share the same machine. The Windows CI jobs
			// run one package at a time on four cores.
			maxWorkers: windowsCi ? 3 : 2,
			include: [PLUGIN_MISSING],
			exclude: optIn ? exclude : [...exclude, ...reservedGlobs],
			// Many tests spawn git or a CLI, which can outlast Vitest's 5 s default on 2-core CI runners.
			testTimeout: timeout,
			hookTimeout: timeout,
			// Vitest 5 serves a module's cached transform from node_modules/.vitest-cache in place of the
			// module, from a folder no check reads; every run starts without it.
			fsModuleCache: false,
		},
	};
}

// Product packages (packages/, plugins/) may not import spikes, so heavyVitestConfig copies the
// spike kit's requires: tags, tier timeouts and strict skips (spikes/kit/vitest.ts); keep the
// shared tags behaving as the kit's do.
export interface Capability {
	readonly description: string;
	readonly detect: () => boolean;
}

function canSymlink(): boolean {
	const dir = mkdtempSync(path.join(os.tmpdir(), "draftyak-symlink-"));
	try {
		symlinkSync(dir, path.join(dir, "link"), "dir");
		return true;
	} catch {
		return false;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function onPath(name: string): boolean {
	const file = process.platform === "win32" ? `${name}.exe` : name;
	return (process.env.PATH ?? "")
		.split(path.delimiter)
		.filter((dir) => dir !== "")
		.some((dir) => {
			try {
				return statSync(path.join(dir, file)).isFile();
			} catch {
				return false;
			}
		});
}

const on =
	(...platforms: NodeJS.Platform[]): (() => boolean) =>
	() =>
		platforms.includes(process.platform);

// A test tagged requires:<name> is skipped where <name> is missing, strict skips or not. OS-only
// cases use the OS tags, not skipIf: a static skip fails a strict heavy run.
export const heavyCapabilities: Readonly<Record<string, Capability>> = {
	cargo: {
		description: "cargo on PATH, for the Rust side of cross-language tests",
		detect: () => onPath("cargo"),
	},
	"symlink-privilege": {
		description: "creating symlinks (Windows: Developer Mode or an elevated runner)",
		detect: canSymlink,
	},
	windows: { description: "Windows", detect: on("win32") },
	linux: { description: "Linux", detect: on("linux") },
	macos: { description: "macOS", detect: on("darwin") },
	posix: { description: "Linux or macOS", detect: on("linux", "darwin") },
};

const timeouts: Readonly<Record<Tier, number | undefined>> = {
	unit: undefined,
	heavy: 300_000,
	live: 600_000,
	device: 600_000,
};

// verify:m1 sets DRAFTYAK_STRICT_SKIPS=1. Any value but 1, 0 or empty is refused, so a "true" in a
// workflow can't turn strictness off.
function strictSkips(env: NodeJS.ProcessEnv): boolean {
	const value = env.DRAFTYAK_STRICT_SKIPS ?? "";
	if (value === "1" || value === "" || value === "0") return value === "1";
	throw new Error(`DRAFTYAK_STRICT_SKIPS is 1 (strict) or 0, not "${value}"`);
}

// Vitest's partial runs (line, id, name and tag filters, .only) skip what they leave out, so there
// only skips decided while a test ran count.
const partial = (spec: TestSpecification): boolean =>
	[spec.testLines, spec.testIds, spec.testTagsFilter].some((list) => !!list?.length) ||
	!!spec.testNamePattern;

// With DRAFTYAK_STRICT_SKIPS=1, a skipped heavy test fails the run unless a requires: tag routed it.
function strictSkipsReporter(vitest: Vitest, routed: ReadonlySet<string>): Reporter {
	const filtered = new Set<string>();
	return {
		onTestRunStart(specifications) {
			for (const spec of specifications) if (partial(spec)) filtered.add(spec.moduleId);
		},
		onTestRunEnd(modules, _errors, reason) {
			if (reason === "interrupted") return;
			const everywhere = !!vitest.getGlobalTestNamePattern() || !!vitest.config.tagsFilter?.length;
			const skipped = modules.flatMap((module) => {
				const task = experimental_getRunnerTask(module) as { containsOnly?: boolean };
				const partly = everywhere || !!task.containsOnly || filtered.has(module.moduleId);
				return [...module.children.allTests("skipped")]
					.filter((test) => test.options.mode !== "todo")
					.filter((test) => !test.tags.some((tag) => routed.has(tag)))
					.filter((test) => !partly || test.options.mode === "run")
					.map((test) => `  ${module.relativeModuleId} > ${test.fullName}\n`);
			});
			if (skipped.length === 0) return;
			process.exitCode = 1;
			const head = `strict skips (DRAFTYAK_STRICT_SKIPS=1): ${skipped.length} heavy test(s) skipped`;
			process.stderr.write(`\n${head} instead of running:\n${skipped.join("")}`);
		},
	};
}

// The vitest.config.ts of a product package with heavy tests returns this: the tiers above,
// requires: tags (heavyCapabilities plus the package's own), tier timeouts and, for the heavy tier,
// strict skips.
export function heavyVitestConfig(
	env: ConfigEnv,
	capabilities: Readonly<Record<string, Capability>> = {},
): ViteUserConfig {
	const base = vitestConfig(env);
	const tier = tierFromMode(env.mode);
	const tags: TestTagDefinition[] = Object.entries({ ...heavyCapabilities, ...capabilities }).map(
		([name, capability]) => ({
			name: `requires:${name}`,
			description: capability.description,
			// Vitest applies a test's tags in order, so a present capability's skip: false would un-skip a
			// test that also needs a missing one.
			...(capability.detect() ? {} : { skip: true }),
		}),
	);
	const routed = new Set(tags.filter((tag) => tag.skip).map((tag) => tag.name));
	const strict = strictSkips(process.env) && tier === "heavy";
	const timeout = timeouts[tier];
	return {
		...base,
		// base.plugins holds draftyak:reserved-tests; without it no test file is found. configureVitest
		// runs before Vitest creates its reporters, so the strict one joins Vitest's defaults
		// (github-actions in CI) and whatever --reporter names instead of replacing them.
		plugins: [
			...(base.plugins ?? []),
			...(strict
				? [
						{
							name: "draftyak:strict-skips",
							configureVitest({ vitest }: VitestPluginContext) {
								vitest.config.reporters.push(strictSkipsReporter(vitest, routed));
							},
						},
					]
				: []),
		],
		test: {
			...base.test,
			tags,
			...(timeout === undefined ? {} : { testTimeout: timeout, hookTimeout: timeout }),
		},
	};
}
