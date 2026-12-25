import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
	biomeNegations,
	RESERVED_TESTS,
	reservedTestsOn,
	reservedWord,
	type TestTier,
	testTier,
	turboFilter,
	windowsChildEnv,
	withoutReservedTests,
	workspacePackageDirs,
} from "../../../reserved-tests.ts";
import { ALLOWED_CRATES } from "./allowed.ts";
import { absolutePathOnly, gitChildEnv } from "./bootstrap.ts";
import { hookKey } from "./hooks.ts";
import { literals } from "./imports.ts";
import { inCrate } from "./safe-fs.ts";
import { type Captured, capture, run } from "./spawn.ts";
import { resolveBiome, resolveTurbo, telemetryOff } from "./tools.ts";
import {
	exactSpec,
	flagExempt,
	importsSpikeCode,
	onSpike,
	spikeImportChecked,
} from "./workspace-policy.ts";

// The execution proof. With DRAFTYAK_RESERVED_TESTS=1 it runs the unit or heavy tier of every
// workspace package holding a reserved file (git ls-files and the reserved words), opted in and
// uncached, so ordinary suites that read reserved data run with it too. Then it checks the per-file
// counts Vitest wrote (vitest.shared.ts) against the maintainer's inventory. It prints counts and
// inventory row numbers, never file or test names unless --names asks. A reserved Rust crate
// (allowed.ts) counts as a package of the unit tier that cargo lints and tests. Live and device tiers
// never run here. With --complete, a row of a tier it ran left unchecked fails the run even with --within
// or --filter, and so does a tier for which it selected no package.
const usage = [
	"usage: node tools/verify/reserved-proof.ts --tier unit|heavy [--tier ...]",
	"         [--within <dir>]... | [--filter <turbo filter>]...   [--complete] [--names]",
].join("\n");
export const INVENTORY = "tools/verify/reserved-inventory.json";
const tasks = { unit: "test", heavy: "test:heavy" } as const;
export type ProofTier = keyof typeof tasks;
const say = (line: string): string => `reserved proof: ${line}`;
const root = path.resolve(import.meta.dirname, "..", "..", "..");
// Where every script of a reserved-only package starts (spikes/kit/run.ts), and the one kit module
// its Vitest config may import up front (spikes/kit/off.ts).
export const KIT_RUN = "spikes/kit/run.ts";
export const KIT_OFF = "spikes/kit/off.ts";
// The folder the typecheck call gives the kit, which writes one mark there per tsc run of a
// reserved-only package (spikes/kit/runner.ts): { "version": 1, "package": <dir>, "code": <exit> }.
export const TYPECHECK_MARKS = "DRAFTYAK_TYPECHECK_MARKS";
// The final line when the gate's result isn't ok; tools/verify/reserved-proof.ts prints the same.
export const GATE_STOPPED = "not proven: the reserved check stopped it before any run";

// What DRAFTYAK_TEST_COUNTS_DIR receives per Vitest run (vitest.shared.ts's counts reporter):
// counts per file, never test names or messages.
export interface FileCounts {
	readonly file: string;
	readonly state: string;
	readonly errors: number;
	readonly passed: number;
	readonly failed: number;
	readonly skipped: number;
	readonly todo: number;
}

export interface CountsReport {
	readonly version: 1;
	readonly tier: TestTier;
	readonly optIn: boolean;
	readonly root: string;
	readonly reason: string;
	readonly unhandledErrors: number;
	readonly files: readonly FileCounts[];
}

export interface Row {
	readonly file: string;
	readonly tier: TestTier;
	readonly minPassed: number;
	// Skipped and todo tests a run may report for the file (a requires: tag on some hosts); 0 if unset.
	readonly maxSkipped?: number;
}

export interface Inventory {
	readonly rows: readonly Row[];
}

export interface TierRun {
	readonly code: number;
	readonly reports: readonly CountsReport[];
	// The packages whose suites ran this tier: each must have written a counts report.
	readonly packages?: readonly string[];
}

export type Problem =
	| { readonly kind: "inventory"; readonly detail: string }
	| {
			readonly kind: "missing-row" | "no-package" | "spike-imports";
			readonly files: readonly string[];
	  }
	| { readonly kind: "stale-row" | "tier-mismatch" | "bad-minimum"; readonly row: number }
	| { readonly kind: "run-exit"; readonly tier: ProofTier; readonly code: number }
	| { readonly kind: "run-outcome" | "not-opted-in" | "none-selected"; readonly tier: ProofTier }
	| {
			readonly kind: "package-not-run" | "unchecked" | "incomplete";
			readonly tier: ProofTier;
			readonly count: number;
	  }
	| { readonly kind: "typecheck" | "lint" | "crate-lint"; readonly code: number }
	| { readonly kind: "lint-config" | "lint-unchecked" | "no-cargo" }
	| { readonly kind: "no-typecheck-script" | "no-mark"; readonly count: number }
	| { readonly kind: "wiring"; readonly scripts: number; readonly configs: number }
	| { readonly kind: "manifests"; readonly found: readonly ManifestProblem[] }
	| {
			readonly kind: "not-run" | "empty" | "failed" | "duplicate" | "bad-counts";
			readonly row: number;
	  }
	| {
			readonly kind: "below-minimum";
			readonly row: number;
			readonly passed: number;
			readonly min: number;
	  }
	| {
			readonly kind: "skipped";
			readonly row: number;
			readonly skipped: number;
			readonly max: number;
	  };

// The rules a reserved package's manifest is held to here, each with how its count reads.
const MANIFEST_RULES = {
	unread: "manifest(s) can't be read",
	open: 'manifest(s) aren\'t "private": true',
	loose: "dependency spec(s) aren't exact",
	spike: "dependency(ies) of packages outside spikes/ are on spike code",
	name: "package name(s) hold no reserved word or, in spikes/, aren't the folder's",
} as const;
export interface ManifestProblem {
	readonly rule: keyof typeof MANIFEST_RULES;
	readonly file: string;
}

const listed = (count: string, files: readonly string[], names: boolean): string =>
	names ? `${count}: ${files.join(", ")}` : `${count} (--names lists them)`;

export function describeProblem(problem: Problem, names = false): string {
	switch (problem.kind) {
		case "inventory":
			return `${INVENTORY}: ${problem.detail}`;
		case "missing-row": {
			const count = `${problem.files.length} tracked reserved test file(s) have no inventory row`;
			return listed(count, problem.files, names);
		}
		case "spike-imports": {
			const count = `unit: ${problem.files.length} reserved file(s) of packages outside spikes/ import spike code or can't be read; only a package in spikes/ may import it, the kit's off.ts included`;
			return listed(count, problem.files, names);
		}
		case "no-package": {
			const count = `${problem.files.length} tracked reserved file(s) sit in no workspace package, so nothing runs them`;
			return listed(count, problem.files, names);
		}
		case "stale-row":
			return `row ${problem.row}: no tracked reserved test file has this name`;
		case "tier-mismatch":
			return `row ${problem.row}: its tier isn't the one the file name gives`;
		case "bad-minimum":
			return `row ${problem.row}: minPassed must be a whole number of at least 1, maxSkipped of at least 0`;
		case "run-exit":
			return `${problem.tier}: the tier run exited ${problem.code}`;
		case "run-outcome":
			return `${problem.tier}: a run ended with failed tests or unhandled errors`;
		case "not-opted-in":
			return `${problem.tier}: a run had ${RESERVED_TESTS} unset`;
		case "package-not-run":
			return `${problem.tier}: ${problem.count} package(s) holding reserved files wrote no counts, so their suites never ran opted in`;
		case "unchecked":
			return `${problem.tier}: ${problem.count} inventory row(s) of the tier went unchecked in a run without --within or --filter`;
		case "incomplete":
			return `${problem.tier}: ${problem.count} inventory row(s) of the tier went unchecked in a --complete run`;
		case "none-selected":
			return `${problem.tier}: a --complete run selected no package holding reserved files`;
		case "typecheck":
			return `unit: the typecheck and build of the reserved-only packages exited ${problem.code}`;
		case "no-typecheck-script":
			return `unit: ${problem.count} reserved-only package(s) have no typecheck script`;
		case "no-mark":
			return `unit: ${problem.count} reserved-only package(s) wrote no typecheck mark with exit 0`;
		case "lint":
			return `unit: the lint and format check of the reserved files exited ${problem.code} (--names prints it)`;
		case "crate-lint":
			return `unit: cargo clippy over the reserved crates exited ${problem.code} (--names prints it)`;
		case "no-cargo":
			return "unit: cargo can't be started, so no reserved crate was linted or tested";
		case "lint-config":
			return "unit: biome.json can't be read as JSON or extends another config, so the reserved files went unlinted";
		case "lint-unchecked":
			return "unit: the lint and format check of the reserved files checked no file (--names prints its output)";
		case "wiring":
			return `unit: reserved-only packages: ${problem.scripts} script(s) aren't node <kit>/run.ts and plain arguments alone, or are install, prepare or pre/post scripts, ${problem.configs} Vitest config(s) import more than the kit's off.ts up front`;
		case "manifests": {
			const broken = Object.entries(MANIFEST_RULES)
				.map(([rule, what]) => [problem.found.filter((one) => one.rule === rule).length, what])
				.filter(([count]) => count !== 0)
				.map((part) => part.join(" "));
			const files = [...new Set(problem.found.map(({ file }) => file))];
			return listed(`unit: reserved packages' manifests: ${broken.join(", ")}`, files, names);
		}
		case "not-run":
			return `row ${problem.row}: never ran`;
		case "empty":
			return `row ${problem.row}: collected no tests`;
		case "failed":
			return `row ${problem.row}: a test failed or the file didn't load`;
		case "duplicate":
			return `row ${problem.row}: more than one count report holds this file`;
		case "bad-counts":
			return `row ${problem.row}: its count report holds a count that isn't a whole number of at least 0`;
		case "below-minimum":
			return `row ${problem.row}: ${problem.passed} passed, below its minimum ${problem.min}`;
		case "skipped":
			return `row ${problem.row}: ${problem.skipped} skipped or todo, above its maxSkipped ${problem.max}`;
	}
}

const whole = (value: unknown, min: number): boolean =>
	typeof value === "number" && Number.isInteger(value) && value >= min;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// The inventory holds "about" and "files" only, a reserved crate's test files among them: no other key
// is read.
export function parseInventory(text: string): Inventory | string {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return "isn't valid JSON";
	}
	if (!isRecord(value)) return 'needs a "files" array';
	const keys = Object.keys(value);
	if (keys.includes("rust")) return 'has a "rust" key; Rust test files belong in "files"';
	if (keys.some((key) => key !== "about" && key !== "files")) {
		return 'has keys other than "about" and "files"';
	}
	const files = value.files;
	if (!Array.isArray(files)) return 'needs a "files" array';
	const tiers: readonly unknown[] = ["unit", "heavy", "live", "device"];
	const rows: Row[] = [];
	for (const [index, entry] of files.entries()) {
		const row = entry as Partial<Row> | null;
		if (
			typeof row?.file !== "string" ||
			!tiers.includes(row.tier) ||
			typeof row.minPassed !== "number" ||
			(row.maxSkipped !== undefined && typeof row.maxSkipped !== "number")
		) {
			return `row ${index + 1} needs a file, a tier (unit, heavy, live or device) and minPassed`;
		}
		rows.push({
			file: row.file,
			tier: row.tier as TestTier,
			minPassed: row.minPassed,
			...(row.maxSkipped === undefined ? {} : { maxSkipped: row.maxSkipped }),
		});
	}
	return { rows };
}

// The folder of the reserved crate that holds a file; null for any other file.
export function crateOf(file: string): string | null {
	const crate = ALLOWED_CRATES.find((one) => inCrate([one], file));
	return crate === undefined ? null : crate.root.slice(0, -1);
}

const isCrate = (dir: string): boolean => ALLOWED_CRATES.some(({ root }) => root === `${dir}/`);

// The test target cargo builds from a reserved crate's file: tests/<name>.rs, null for any other.
export function crateTarget(file: string): string | null {
	const crate = crateOf(file);
	if (crate === null) return null;
	return /^tests\/([^/]+)\.rs$/.exec(file.slice(crate.length + 1))?.[1] ?? null;
}

// Tracked test files whose path names a reserved word, with each one's tier. A reserved crate's are
// of the unit tier.
export function reservedTestFiles(tracked: readonly string[]): ReadonlyMap<string, TestTier> {
	const found = new Map<string, TestTier>();
	for (const file of tracked) {
		const tier = crateTarget(file) === null ? testTier(file) : "unit";
		if (tier !== null && reservedWord.test(file)) found.set(file, tier);
	}
	return found;
}

// The workspace package holding a file: the nearest of `packages`, the package folders
// pnpm-workspace.yaml lists, that holds it. A package.json elsewhere, such as a test fixture's, is no
// package. The walk ends at the top of any path, an absolute one too.
export function packageOf(file: string, packages: ReadonlySet<string>): string | null {
	for (
		let dir = path.posix.dirname(file);
		dir !== "." && dir !== path.posix.dirname(dir);
		dir = path.posix.dirname(dir)
	) {
		if (packages.has(dir)) return dir;
	}
	return null;
}

export interface Owners {
	// Each reserved file the proof answers for, and the package or crate whose suites run with it.
	readonly owned: ReadonlyMap<string, string>;
	readonly unowned: readonly string[];
}

// Every tracked reserved file but docs, and the package or reserved crate holding it.
export function reservedOwners(tracked: readonly string[], packages: ReadonlySet<string>): Owners {
	const owned = new Map<string, string>();
	const unowned: string[] = [];
	for (const file of tracked) {
		if (!reservedWord.test(file) || /\.md$/i.test(file)) continue;
		const owner = crateOf(file) ?? packageOf(file, packages);
		if (owner === null) unowned.push(file);
		else owned.set(file, owner);
	}
	return { owned, unowned };
}

// A manifest's text as a JSON object: null when it can't be read or isn't one.
function manifestOf(text: string | undefined): Readonly<Record<string, unknown>> | null {
	if (text === undefined) return null;
	let manifest: unknown;
	try {
		manifest = JSON.parse(text);
	} catch {
		return null;
	}
	return isRecord(manifest) ? manifest : null;
}

// A manifest's scripts: null when manifestOf gives none, or it holds scripts that aren't an object.
function manifestScripts(text: string | undefined): Readonly<Record<string, unknown>> | null {
	const manifest = manifestOf(text);
	if (manifest === null) return null;
	const scripts = manifest.scripts;
	if (scripts === undefined) return {};
	return isRecord(scripts) ? scripts : null;
}

// One argument after the kit's run.ts, as sh and cmd.exe both read it as one plain word: no blank,
// quote, operator, redirection, expansion, glob, escape or comment, so nothing runs past the kit.
const KIT_WORD = /^[\w./:@+,=!-]+$/;

// A reserved-only package (its own folder is reserved) runs every script as the kit's run.ts and its
// plain arguments alone, and has no install, prepare, pre/post or pnpm: script, and its Vitest config
// imports nothing up front but the kit's off.ts (and Vitest's or Node's own modules), so pnpm runs
// that reach it outside turbo end at the kit's early exit.
export function wiring(
	dirs: readonly string[],
	tracked: readonly string[],
	read: (file: string) => string | undefined,
): { scripts: number; configs: number } {
	let scripts = 0;
	let configs = 0;
	for (const dir of dirs) {
		const start = `node ${path.posix.relative(dir, KIT_RUN)}`;
		const found = manifestScripts(read(`${dir}/package.json`));
		if (found === null) scripts++;
		for (const [key, value] of Object.entries(found ?? {})) {
			const rest =
				typeof value === "string" && value.startsWith(start) ? value.slice(start.length) : null;
			// After the kit's path, plain kit arguments only, each after one blank.
			const args = rest?.startsWith(" ") ? rest.slice(1).split(" ") : null;
			const kit = rest === "" || (args?.every((word) => KIT_WORD.test(word)) ?? false);
			if (!kit || hookKey(key)) scripts++;
		}
		const off = path.posix.relative(dir, KIT_OFF);
		const allowed = (specifier: string): boolean =>
			specifier === off ||
			specifier.startsWith("node:") ||
			specifier === "vitest/config" ||
			specifier === "vitest/node";
		const isConfig = (file: string): boolean =>
			path.posix.dirname(file) === dir &&
			/^vitest\.config\.[cm]?[jt]s$/.test(path.posix.basename(file));
		for (const config of tracked.filter(isConfig)) {
			const imports = literals(read(config) ?? "").filter((literal) =>
				["static", "bare", "require", "create-require"].includes(literal.kind),
			);
			if (imports.some((literal) => !allowed(literal.value))) configs++;
		}
	}
	return { scripts, configs };
}

// The reserved module files of the given packages outside spikes/ that import spike code or can't
// be read. Default runs leave reserved files out of the spike-import check
// (workspace-policy.test.ts), so the proof applies it to them: only a package in spikes/ may import
// spike code, the kit's off.ts included.
export function spikeImports(
	owners: Owners,
	packages: readonly string[],
	read: (file: string) => string | undefined,
): string[] {
	return [...owners.owned]
		.filter(([, owner]) => packages.includes(owner) && !owner.startsWith("spikes/"))
		.map(([file]) => file)
		.filter((file) => {
			if (!spikeImportChecked(file)) return false;
			const text = read(file);
			return text === undefined || importsSpikeCode(text);
		});
}

// What the reserved manifests of the given packages break of the rules default runs check without
// them (workspace-policy.test.ts), once per manifest or dependency: every reserved package.json but a
// fixture or template is private, and a package's own has exact dependencies, none on spike code from
// outside spikes/, and a name holding a reserved word, in spikes/ its folder's.
export function manifestProblems(
	owners: Owners,
	packages: readonly string[],
	read: (file: string) => string | undefined,
): ManifestProblem[] {
	const found: ManifestProblem[] = [];
	for (const [file, owner] of owners.owned) {
		if (path.posix.basename(file) !== "package.json" || !packages.includes(owner)) continue;
		const own = file === `${owner}/package.json`;
		if (!own && flagExempt(file)) continue;
		const add = (rule: ManifestProblem["rule"]): void => {
			found.push({ rule, file });
		};
		const manifest = manifestOf(read(file));
		if (manifest === null) {
			add("unread");
			continue;
		}
		if (manifest.private !== true) add("open");
		if (!own) continue;
		const specs = (field: string): [string, string][] => {
			const group = manifest[field] ?? {};
			if (!isRecord(group)) add("unread");
			return Object.entries(isRecord(group) ? group : {}).map(([name, spec]) => [
				name,
				String(spec),
			]);
		};
		const installed = ["dependencies", "devDependencies", "optionalDependencies"].flatMap(specs);
		for (const [, spec] of installed) if (!exactSpec(spec)) add("loose");
		const spike = owner.startsWith("spikes/") ? owner.slice("spikes/".length) : null;
		const every = [...installed, ...specs("peerDependencies")];
		if (spike === null) for (const entry of every) if (onSpike(entry)) add("spike");
		const { name } = manifest;
		const fits =
			typeof name === "string" &&
			reservedWord.test(name) &&
			(spike === null || name === `@draftyak/spike-${spike}`);
		if (!fits) add("name");
	}
	return found;
}

export interface ProofInput {
	readonly tracked: readonly string[];
	readonly rows: readonly Row[];
	readonly runs: ReadonlyMap<ProofTier, TierRun>;
	readonly selected?: (file: string) => boolean;
	// A --within or --filter run, which may leave rows of a tier it ran unchecked. Any other run
	// fails on such a row, and so does a --complete one.
	readonly filtered?: boolean;
	readonly complete?: boolean;
}

export function check(input: ProofInput): Problem[] {
	const problems: Problem[] = [];
	const reserved = reservedTestFiles(input.tracked);
	const listedFiles = new Set(input.rows.map((row) => row.file));
	const missing = [...reserved.keys()].filter((file) => !listedFiles.has(file));
	if (missing.length > 0) problems.push({ kind: "missing-row", files: missing });
	for (const [index, row] of input.rows.entries()) {
		const tier = reserved.get(row.file);
		if (tier === undefined) problems.push({ kind: "stale-row", row: index + 1 });
		else if (tier !== row.tier) problems.push({ kind: "tier-mismatch", row: index + 1 });
		if (!whole(row.minPassed, 1) || (row.maxSkipped !== undefined && !whole(row.maxSkipped, 0))) {
			problems.push({ kind: "bad-minimum", row: index + 1 });
		}
	}
	const selected = input.selected ?? (() => true);
	for (const [tier, tierRun] of input.runs) {
		if (tierRun.code !== 0) problems.push({ kind: "run-exit", tier, code: tierRun.code });
		const reports = tierRun.reports.filter((report) => report.tier === tier);
		if (reports.some((report) => report.reason !== "passed" || report.unhandledErrors !== 0)) {
			problems.push({ kind: "run-outcome", tier });
		}
		if (reports.some((report) => report.optIn !== true)) {
			problems.push({ kind: "not-opted-in", tier });
		}
		const silent = (tierRun.packages ?? []).filter(
			(dir) => !reports.some((report) => report.root === dir),
		);
		if (silent.length > 0) problems.push({ kind: "package-not-run", tier, count: silent.length });
		// One report per file: a second one (two runs of one package) is refused, never added up.
		const counts = new Map<string, FileCounts[]>();
		for (const file of reports.flatMap((report) => report.files)) {
			counts.set(file.file, [...(counts.get(file.file) ?? []), file]);
		}
		let unchecked = 0;
		for (const [index, row] of input.rows.entries()) {
			if (row.tier !== tier) continue;
			if (!selected(row.file)) {
				unchecked++;
				continue;
			}
			const at = index + 1;
			const all = counts.get(row.file) ?? [];
			const got = all[0];
			if (got === undefined) {
				problems.push({ kind: "not-run", row: at });
				continue;
			}
			if (all.length > 1) {
				problems.push({ kind: "duplicate", row: at });
				continue;
			}
			// A count that isn't a whole number would compare false with every limit below.
			const numbers = [got.errors, got.passed, got.failed, got.skipped, got.todo];
			if (!numbers.every((count) => whole(count, 0))) {
				problems.push({ kind: "bad-counts", row: at });
				continue;
			}
			if (got.passed + got.failed + got.skipped + got.todo === 0) {
				problems.push({ kind: "empty", row: at });
			}
			if (got.failed > 0 || got.errors > 0 || got.state === "failed") {
				problems.push({ kind: "failed", row: at });
			}
			// Only passed tests count: skipped and todo tests never make up a minimum, and beyond the
			// row's maxSkipped (0 unless set) they fail it.
			if (got.passed < row.minPassed) {
				problems.push({ kind: "below-minimum", row: at, passed: got.passed, min: row.minPassed });
			}
			const max = row.maxSkipped ?? 0;
			if (got.skipped + got.todo > max) {
				problems.push({ kind: "skipped", row: at, skipped: got.skipped + got.todo, max });
			}
		}
		if (unchecked > 0 && input.filtered !== true) {
			problems.push({ kind: "unchecked", tier, count: unchecked });
		} else if (unchecked > 0 && input.complete === true) {
			problems.push({ kind: "incomplete", tier, count: unchecked });
		}
	}
	return problems;
}

const TIERS: readonly unknown[] = ["unit", "heavy", "live", "device"];

// One count entry as vitest.shared.ts writes it: a file, its state and five whole numbers of at
// least 0; null for anything else.
function fileCounts(value: unknown): FileCounts | null {
	if (!isRecord(value)) return null;
	const { file, state, errors, passed, failed, skipped, todo } = value;
	if (typeof file !== "string" || typeof state !== "string") return null;
	if (![errors, passed, failed, skipped, todo].every((count) => whole(count, 0))) return null;
	return { file, state, errors, passed, failed, skipped, todo } as FileCounts;
}

// A count report as vitest.shared.ts writes it, each field of its own kind; null for anything else.
function countsReport(value: unknown): CountsReport | null {
	if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.files)) return null;
	const { tier, optIn, root, reason, unhandledErrors } = value;
	const files = value.files.map(fileCounts);
	if (
		!TIERS.includes(tier) ||
		typeof optIn !== "boolean" ||
		typeof root !== "string" ||
		typeof reason !== "string" ||
		!whole(unhandledErrors, 0) ||
		files.some((file) => file === null)
	) {
		return null;
	}
	return {
		version: 1,
		tier: tier as TestTier,
		optIn,
		root,
		reason,
		unhandledErrors: unhandledErrors as number,
		files: files as FileCounts[],
	};
}

// The count reports a run wrote, and how many of its .json files aren't one.
export function readReports(dir: string): { reports: CountsReport[]; unreadable: number } {
	const reports: CountsReport[] = [];
	let unreadable = 0;
	for (const name of readdirSync(dir).filter((file) => file.endsWith(".json"))) {
		try {
			const report = countsReport(JSON.parse(readFileSync(path.join(dir, name), "utf8")));
			if (report === null) throw new Error("shape");
			reports.push(report);
		} catch {
			unreadable++;
		}
	}
	return { reports, unreadable };
}

export interface TypecheckMark {
	readonly version: 1;
	readonly package: string;
	readonly code: number;
}

export function readMarks(dir: string): { marks: TypecheckMark[]; unreadable: number } {
	const marks: TypecheckMark[] = [];
	let unreadable = 0;
	for (const name of readdirSync(dir).filter((file) => file.endsWith(".json"))) {
		try {
			const mark: unknown = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
			if (
				!isRecord(mark) ||
				mark.version !== 1 ||
				typeof mark.package !== "string" ||
				typeof mark.code !== "number"
			) {
				throw new Error("shape");
			}
			marks.push({ version: 1, package: mark.package, code: mark.code });
		} catch {
			unreadable++;
		}
	}
	return { marks, unreadable };
}

// The packages whose tsc ran exactly once in the typecheck call and exited 0. An unreadable mark
// could be any package's, so then none counts.
export function markedPackages(
	packages: readonly string[],
	found: { readonly marks: readonly TypecheckMark[]; readonly unreadable: number },
): string[] {
	if (found.unreadable > 0) return [];
	return packages.filter((dir) => {
		const own = found.marks.filter((mark) => mark.package === dir);
		return own.length === 1 && own[0]?.code === 0;
	});
}

export interface Deps {
	readonly root: string;
	readonly env: NodeJS.ProcessEnv;
	readonly print: (line: string) => void;
	// The gate's result, which the entry already holds: main checks it before any other call.
	readonly gate: () => Promise<{ readonly ok: boolean; readonly lines: readonly string[] }>;
	// The tracked files, as git lists them with env (this process's by default).
	readonly tracked: (env?: NodeJS.ProcessEnv) => Promise<readonly string[]>;
	// turbo with these arguments and env: its exit code, or with dry its stdout.
	readonly turbo: (args: readonly string[], env: NodeJS.ProcessEnv) => Promise<number>;
	readonly turboDry: (args: readonly string[], env: NodeJS.ProcessEnv) => Promise<string>;
	// biome with these arguments and env (this process's by default): its exit code and output,
	// which only --names prints.
	readonly biome: (
		args: readonly string[],
		env?: NodeJS.ProcessEnv,
	) => Promise<{ code: number; output: string }>;
	// cargo with these arguments and env in the crates' workspace: its exit code and output.
	readonly cargo: (args: readonly string[], env: NodeJS.ProcessEnv) => Promise<Captured>;
	// A new empty folder for the typecheck call's marks, which main removes once it has read them.
	readonly marksDir: () => string;
}

// Removes a folder this run made and has read. A folder still held open stays; it never changes
// the outcome.
function removeFolder(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
	} catch {}
}

// A child's environment with PATH's absolute entries outside the checkout only: git, and the pnpm
// and node that turbo starts, are looked up by name, never in a node_modules/.bin there.
const outside = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
	absolutePathOnly(env, undefined, root);

// Everything but the gate, which the entry runs before it loads this module.
export const defaults: Omit<Deps, "gate"> = {
	root,
	env: process.env,
	print: (line) => console.log(line),
	async tracked(env = process.env) {
		const result = await capture(
			{ command: "git", args: ["ls-files", "-z"] },
			{ cwd: root, env: outside(gitChildEnv(env)) },
		);
		if (result.code !== 0) throw new Error(`git ls-files exited ${result.code}`);
		return result.stdout.split("\0").filter(Boolean);
	},
	turbo(args, env) {
		return run(
			{ command: resolveTurbo(root), args },
			{ cwd: root, env: outside(windowsChildEnv({ ...env, ...telemetryOff })) },
		);
	},
	async turboDry(args, env) {
		const result = await capture(
			{ command: resolveTurbo(root), args },
			{ cwd: root, env: outside(windowsChildEnv({ ...env, ...telemetryOff })) },
		);
		if (result.code !== 0) throw new Error(`turbo ${args.join(" ")} exited ${result.code}`);
		return result.stdout;
	},
	async biome(args, env = process.env) {
		const result = await capture(
			{ command: resolveBiome(root), args },
			{ cwd: root, env: outside(windowsChildEnv({ ...env, NO_COLOR: "1" })) },
		);
		return { code: result.code, output: `${result.stdout}${result.stderr}` };
	},
	cargo: (args, env) =>
		capture(
			{ command: "cargo", args },
			{ cwd: path.join(root, "crates"), env: outside(windowsChildEnv(env)) },
		),
	marksDir: () => mkdtempSync(path.join(tmpdir(), "draftyak-marks-")),
};

// Task logs: none, so nothing of a reserved suite reaches the log; with --names, a failing task's
// log, each line prefixed with its task.
const logArgs = (names: boolean): string[] =>
	names ? ["--output-logs=errors-only", "--log-prefix=task"] : ["--output-logs=none"];

export function tierArgs(tier: ProofTier, packages: readonly string[], names: boolean): string[] {
	return [
		"run",
		tasks[tier],
		...packages.map((dir) => `--filter=./${dir}`),
		// Never a cache replay: the counts must come from this run.
		"--force",
		...logArgs(names),
		"--continue=dependencies-successful",
		...(tier === "heavy" ? ["--concurrency=1"] : []),
		// No console output from the tests themselves, failing or passing.
		"--",
		"--silent",
	];
}

// cargo's clippy call for a reserved crate: every target, with any warning an error.
export const clippyArgs = (dir: string): string[] => [
	...["clippy", "--package", path.posix.basename(dir), "--all-targets", "--locked"],
	...["--", "--deny", "warnings"],
];

// cargo's calls that run a reserved crate's tests: its unit tests, its doc tests and one call per
// test file, so that each file's one result line gives its counts.
export function crateTestCalls(
	dir: string,
	files: readonly string[],
): { readonly file: string | null; readonly args: readonly string[] }[] {
	const call = (file: string | null, ...target: string[]) => ({
		file,
		args: ["test", "--package", path.posix.basename(dir), "--locked", ...target],
	});
	return [
		call(null, "--lib"),
		call(null, "--doc"),
		...files.map((file) => call(file, "--test", crateTarget(file) ?? "")),
	];
}

// The counts in the result line a test target ends with, or null unless there is exactly one.
export function crateCounts(file: string, output: string): FileCounts | null {
	const found = [
		...output.matchAll(
			/^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; (\d+) filtered out;/gm,
		),
	];
	const [, state, passed, failed, ignored, , filtered] = found[0] ?? [];
	if (found.length !== 1) return null;
	return {
		file,
		state: state === "ok" ? "passed" : "failed",
		errors: 0,
		passed: Number(passed),
		failed: Number(failed),
		skipped: Number(ignored) + Number(filtered),
		todo: 0,
	};
}

// The packages a default run of the tier never reaches: those whose own folder is reserved.
export function typecheckArgs(packages: readonly string[], names: boolean): string[] {
	return [
		"run",
		"typecheck",
		"build",
		...packages.map((dir) => `--filter=./${dir}`),
		// Never a cache replay: each package's tsc must run and write its mark in this run.
		"--force",
		...logArgs(names),
		"--continue=dependencies-successful",
	];
}

// biome.json without its reserved negations, for the lint and format check of the reserved files
// that default lint runs leave out. Other negations (fixtures, vectors, evidence) still apply. The
// proof writes this config outside the checkout, and Biome reads a plugin's path and matches every
// glob from the config's own folder: so each relative plugin path becomes absolute against `root`,
// and each relative glob of an includes list (files, linter, formatter, assist, each override's and
// each plugin's) is rooted there, keeping its ! or !!, with / separators and the root's glob
// characters escaped. An extends other than "//" throws: Biome would read the extended config's
// paths from that folder too.
export function reservedBiomeConfig(text: string, root: string): string {
	const config = JSON.parse(text) as Record<string, unknown> & { files?: { includes?: string[] } };
	delete config.$schema;
	if ("extends" in config && config.extends !== "//") {
		throw new Error("biome.json extends another config");
	}
	if (config.files?.includes) {
		config.files.includes = config.files.includes.filter((glob) => !biomeNegations.includes(glob));
	}
	const record = (value: unknown): value is Record<string, unknown> =>
		typeof value === "object" && value !== null && !Array.isArray(value);
	const slashed = (at: string): string => at.split(path.sep).join("/");
	const top = slashed(root)
		.replace(/\/+$/, "")
		.replace(/[\\*?[\]{}]/g, "\\$&");
	const rooted = (glob: unknown): unknown => {
		if (typeof glob !== "string") return glob;
		const bang = /^!{0,2}/.exec(glob)?.[0] ?? "";
		const rest = glob.slice(bang.length).replace(/^(?:\.\/)+/, "");
		return path.isAbsolute(rest) ? glob : `${bang}${top}/${rest}`;
	};
	const absolute = (file: unknown): unknown =>
		typeof file === "string" && !path.isAbsolute(file) ? slashed(path.resolve(root, file)) : file;
	const includes = (holder: unknown): void => {
		if (record(holder) && Array.isArray(holder.includes)) {
			holder.includes = holder.includes.map(rooted);
		}
	};
	const sections = [config, ...(Array.isArray(config.overrides) ? config.overrides : [])];
	for (const section of sections.filter(record)) {
		for (const key of ["files", "linter", "formatter", "assist"]) includes(section[key]);
		includes(section);
		if (!Array.isArray(section.plugins)) continue;
		section.plugins = section.plugins.map((entry: unknown) => {
			if (!record(entry)) return absolute(entry);
			includes(entry);
			return { ...entry, path: absolute(entry.path) };
		});
	}
	return `${JSON.stringify(config, null, 2)}\n`;
}

// The number of files Biome says it checked ("Checked 3 files in 12ms."), or null without that line.
export function biomeChecked(output: string): number | null {
	const found = /^Checked (\d+) files? in /m.exec(output);
	return found === null ? null : Number(found[1]);
}

export function biomeArgs(configDir: string, files: readonly string[]): string[] {
	return [
		"ci",
		`--config-path=${configDir}`,
		// The files are named here; a config outside the checkout can't read its .gitignore.
		"--vcs-enabled=false",
		"--files-ignore-unknown=true",
		"--no-errors-on-unmatched",
		"--colors=off",
		...files,
	];
}

// The package folders whose `task` the turbo filters select, as a dry run resolves them.
export function filteredDirs(dryJson: string, task: string): Set<string> {
	const { tasks: planned } = JSON.parse(dryJson) as {
		tasks: { task: string; directory: string }[];
	};
	return new Set(
		planned
			.filter((entry) => entry.task === task)
			.map((entry) => entry.directory.split(/[\\/]+/).join("/")),
	);
}

const within = (file: string, dir: string): boolean => file === dir || file.startsWith(`${dir}/`);

// Entries that leave the marks folder out of a child's env, in whatever case it was stored.
const withoutMarks = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
	Object.fromEntries(
		Object.keys(env)
			.filter((key) => key.toUpperCase() === TYPECHECK_MARKS)
			.map((key) => [key, undefined]),
	);

export async function main(argv: readonly string[], deps: Deps): Promise<number> {
	let options: {
		tier: string[];
		within: string[];
		filter: string[];
		complete: boolean;
		names: boolean;
	};
	try {
		({ values: options } = parseArgs({
			args: argv[0] === "--" ? argv.slice(1) : [...argv],
			options: {
				tier: { type: "string", multiple: true, default: [] },
				within: { type: "string", multiple: true, default: [] },
				filter: { type: "string", multiple: true, default: [] },
				complete: { type: "boolean", default: false },
				names: { type: "boolean", default: false },
			},
		}));
	} catch (error) {
		deps.print(say(`${error instanceof Error ? error.message : String(error)}\n${usage}`));
		return 2;
	}
	const requested = [...new Set(options.tier)];
	if (requested.some((tier) => tier === "live" || tier === "device")) {
		deps.print(say("live and device tiers run only in owner sessions, never here"));
		return 2;
	}
	if (requested.length === 0 || !requested.every((tier) => Object.hasOwn(tasks, tier))) {
		deps.print(say(usage));
		return 2;
	}
	const tiers = requested as ProofTier[];
	if (options.within.length > 0 && options.filter.length > 0) {
		deps.print(say(`--within and --filter don't mix\n${usage}`));
		return 2;
	}
	// turbo reads a filter value to select packages, a git range among them: every value goes
	// through the turbo launcher's filter grammar, and none is printed.
	const unfit = options.filter.filter((filter) => !turboFilter(filter));
	if (unfit.length > 0) {
		const problem = `${unfit.length} --filter value(s) aren't a filter this proof passes to turbo`;
		deps.print(say(`${problem}\n${usage}`));
		return 2;
	}
	try {
		if (!reservedTestsOn(deps.env)) {
			deps.print(say(`${RESERVED_TESTS} is unset: CI, the sync and the maintainer set it to 1`));
			return 1;
		}
	} catch (error) {
		deps.print(say(error instanceof Error ? error.message : String(error)));
		return 1;
	}
	// The gate's result, from the run the entry made before loading this module: nothing is listed,
	// read or run unless it passed.
	let gate: { readonly ok: boolean; readonly lines: readonly string[] };
	try {
		gate = await deps.gate();
	} catch {
		gate = { ok: false, lines: [] };
	}
	for (const line of gate.lines) deps.print(line);
	if (gate.ok !== true) {
		deps.print(say(GATE_STOPPED));
		return 1;
	}

	const tracked = await deps.tracked();
	// A --within value must name a tracked file or folder exactly (case included): a near miss would
	// select nothing and prove nothing.
	const scope = options.within.map((dir) =>
		dir
			.replace(/\\/g, "/")
			.replace(/^(?:\.\/)+/, "")
			.replace(/\/+$/, ""),
	);
	const loose = scope.filter((dir) => dir === "" || !tracked.some((file) => within(file, dir)));
	if (loose.length > 0) {
		deps.print(say(`${loose.length} --within value(s) name no tracked file or folder`));
		return 2;
	}
	const filtered = scope.length > 0 || options.filter.length > 0;
	let parsed: Inventory | string;
	try {
		parsed = parseInventory(readFileSync(path.join(deps.root, INVENTORY), "utf8"));
	} catch {
		parsed = "can't be read";
	}
	const inventory: Inventory = typeof parsed === "string" ? { rows: [] } : parsed;
	const reserved = reservedTestFiles(tracked);
	// The package folders as pnpm-workspace.yaml lists them, as the turbo launcher reads them: one
	// that can't be read lists none, so every reserved file sits in no package and the run fails.
	let packageDirs: ReadonlySet<string>;
	try {
		packageDirs = new Set(workspacePackageDirs(deps.root));
	} catch {
		packageDirs = new Set();
	}
	const owners = reservedOwners(tracked, packageDirs);
	const holders = [...new Set(owners.owned.values())].toSorted();
	const env = {
		...deps.env,
		...withoutReservedTests(deps.env),
		...withoutMarks(deps.env),
		[RESERVED_TESTS]: "1",
	};
	const read = (file: string): string | undefined => {
		try {
			return readFileSync(path.join(deps.root, file), "utf8");
		} catch {
			return undefined;
		}
	};
	// The filters' packages per tier task, when the caller gave turbo filters, as a gate profile's
	// heavy step does.
	const byFilter = new Map<ProofTier, Set<string>>();
	for (const tier of tiers) {
		if (options.filter.length === 0) continue;
		const task = tasks[tier];
		const filters = options.filter.map((filter) => `--filter=${filter}`);
		const dry = await deps.turboDry(["run", task, ...filters, "--dry=json"], env);
		byFilter.set(tier, filteredDirs(dry, task));
	}
	// The packages holding reserved files that this run covers in a tier: those the filters select,
	// or those whose folder or reserved files lie within --within, or all of them.
	const ownedFiles = (dir: string): string[] =>
		[...owners.owned].filter(([, owner]) => owner === dir).map(([file]) => file);
	const covers = (tier: ProofTier, dir: string): boolean => {
		if (options.filter.length > 0) return !!byFilter.get(tier)?.has(dir);
		if (scope.length === 0) return true;
		return scope.some((at) => within(dir, at) || ownedFiles(dir).some((file) => within(file, at)));
	};
	const selectedPackages = new Map<ProofTier, string[]>();
	const selected = (file: string): boolean => {
		const tier = reserved.get(file) as ProofTier | undefined;
		const pkg = crateOf(file) ?? packageOf(file, packageDirs);
		return tier !== undefined && pkg !== null && !!selectedPackages.get(tier)?.includes(pkg);
	};
	const problems: Problem[] = [];
	if (owners.unowned.length > 0) problems.push({ kind: "no-package", files: owners.unowned });
	const runs = new Map<ProofTier, TierRun>();
	let marks = { marked: 0, packages: 0 };
	for (const tier of tiers) {
		const held = holders.filter((dir) => covers(tier, dir));
		const packages = held.filter((dir) => !isCrate(dir));
		const crates = tier === "unit" ? held.filter(isCrate) : [];
		selectedPackages.set(tier, [...packages, ...crates]);
		if (packages.length + crates.length === 0) {
			deps.print(say(`${tier}: no package holding reserved files selected`));
			if (options.complete) problems.push({ kind: "none-selected", tier });
			// The tier still counts as run: its rows are reported, and checked as unselected.
			runs.set(tier, { code: 0, reports: [], packages: [] });
			continue;
		}
		const cargo = await crateRuns(crates, [...reserved.keys()], deps, env, options.names);
		problems.push(...cargo.problems);
		if (packages.length === 0) {
			runs.set(tier, cargo.run);
			continue;
		}
		// Default runs leave reserved-only packages out entirely (tools/verify/turbo.ts), and lint
		// leaves every reserved file out (biome.json), so their typecheck, build and lint happen here.
		const only = packages.filter((dir) => reservedWord.test(dir));
		if (tier === "unit") {
			const wired = wiring(only, tracked, read);
			if (wired.scripts + wired.configs > 0) problems.push({ kind: "wiring", ...wired });
			const importing = spikeImports(owners, packages, read);
			if (importing.length > 0) problems.push({ kind: "spike-imports", files: importing });
			const broken = manifestProblems(owners, packages, read);
			if (broken.length > 0) problems.push({ kind: "manifests", found: broken });
			const scriptless = only.filter(
				(dir) => typeof manifestScripts(read(`${dir}/package.json`))?.typecheck !== "string",
			);
			if (scriptless.length > 0) {
				problems.push({ kind: "no-typecheck-script", count: scriptless.length });
			}
			marks = { marked: 0, packages: only.length };
			if (only.length > 0) {
				// The typecheck call alone gets the marks folder: each package's kit must write
				// exactly one mark there, with exit 0.
				const folder = deps.marksDir();
				// A folder that already held something isn't fresh: none of its marks counts, and it
				// isn't this run's to remove.
				const fresh = readdirSync(folder).length === 0;
				let code: number;
				try {
					code = await deps.turbo(typecheckArgs(only, options.names), {
						...env,
						[TYPECHECK_MARKS]: folder,
					});
					marks.marked = fresh ? markedPackages(only, readMarks(folder)).length : 0;
				} finally {
					if (fresh) removeFolder(folder);
				}
				deps.print(
					say(
						`unit: typecheck and build of ${only.length} reserved-only package(s) exited ${code}; ${marks.marked} typecheck mark(s) with exit 0`,
					),
				);
				if (code !== 0) problems.push({ kind: "typecheck", code });
				if (marks.marked < only.length) {
					problems.push({ kind: "no-mark", count: only.length - marks.marked });
				}
			}
			const lintable = [...owners.owned]
				.filter(([, owner]) => packages.includes(owner))
				.map(([file]) => file);
			// A biome.json that can't be read or parsed, or extends another config, lints nothing: the
			// run fails instead.
			let config: string | null = null;
			try {
				const text = read("biome.json");
				if (text !== undefined) config = reservedBiomeConfig(text, deps.root);
			} catch {}
			if (lintable.length > 0 && config === null) problems.push({ kind: "lint-config" });
			if (lintable.length > 0 && config !== null) {
				const dir = mkdtempSync(path.join(tmpdir(), "draftyak-reserved-biome-"));
				let linted: { code: number; output: string };
				try {
					writeFileSync(path.join(dir, "biome.json"), config);
					linted = await deps.biome(biomeArgs(dir, lintable));
				} finally {
					removeFolder(dir);
				}
				// Biome's own count is the evidence that it checked files: an exit code alone can't tell
				// a lint from a run whose config left every file out.
				const checked = biomeChecked(linted.output);
				deps.print(
					say(
						`unit: lint and format check of ${lintable.length} reserved file(s) exited ${linted.code}; Biome checked ${checked ?? "an unknown number of"} file(s)`,
					),
				);
				if (linted.code !== 0) problems.push({ kind: "lint", code: linted.code });
				else if (checked === null || checked === 0) problems.push({ kind: "lint-unchecked" });
				// Biome's code frames carry no path, so the log guard can't refuse them: only --names.
				if (options.names && (linted.code !== 0 || !checked)) {
					for (const line of linted.output.split(/\r?\n/)) deps.print(line);
				}
			}
		}
		// A package whose manifest can't be read still owes counts.
		const expected = packages.filter((dir) => {
			const scripts = manifestScripts(read(`${dir}/package.json`));
			return scripts === null || typeof scripts[tasks[tier]] === "string";
		});
		const files = [...reserved].filter(
			([file, of]) => of === tier && selected(file) && crateOf(file) === null,
		);
		deps.print(
			say(
				`${tier}: ${files.length} reserved test file(s); ${packages.length} package(s) holding reserved files, opted in, uncached`,
			),
		);
		// The per-file count reports name reserved test files, so the folder goes once read.
		const counts = mkdtempSync(path.join(tmpdir(), "draftyak-counts-"));
		let code: number;
		let found: { reports: CountsReport[]; unreadable: number };
		try {
			code = await deps.turbo(tierArgs(tier, packages, options.names), {
				...env,
				DRAFTYAK_TEST_COUNTS_DIR: counts,
			});
			found = readReports(counts);
		} finally {
			removeFolder(counts);
		}
		const { reports, unreadable } = found;
		const own = reports.filter((report) => packages.includes(report.root));
		deps.print(say(`${tier}: the run exited ${code}; ${own.length} count report(s)`));
		runs.set(tier, {
			code: code === 0 ? cargo.run.code : code,
			reports: [...own, ...cargo.run.reports, ...(unreadable > 0 ? [broken(tier)] : [])],
			packages: [...expected, ...crates],
		});
	}

	if (typeof parsed === "string") problems.push({ kind: "inventory", detail: parsed });
	const complete = options.complete;
	problems.push(...check({ tracked, rows: inventory.rows, runs, selected, filtered, complete }));
	printTable(deps, inventory.rows, runs, selected, options.names);
	for (const problem of problems)
		deps.print(say(`problem: ${describeProblem(problem, options.names)}`));
	if (problems.length > 0) {
		deps.print(say(`not proven: ${problems.length} problem(s)`));
		return 1;
	}
	// Each tier that ran: its rows this run checked, out of all its inventory rows. Only a run of
	// the unit tier without --within or --filter, which checked every row, is proven. Any other
	// --complete run checked every row of its tiers too and is complete; the rest are partial.
	const totals = (["unit", "heavy"] as const)
		.filter((tier) => runs.has(tier))
		.map((tier) => {
			const of = inventory.rows.filter((row) => row.tier === tier);
			return `${tier} ${of.filter((row) => selected(row.file)).length}/${of.length}`;
		});
	const typecheck = runs.has("unit") ? `; typecheck marks ${marks.marked}/${marks.packages}` : "";
	const verdict = !filtered && runs.has("unit") ? "proven" : complete ? "complete" : "partial";
	deps.print(say(`${verdict}: ${totals.join(", ")}${typecheck}`));
	return 0;
}

// cargo's lints and tests of the reserved crates: the counts of each crate's test files as one
// report, like a package's from Vitest. Its output names tests and files, so only --names prints a
// failing call's. The library's own tests have no row, so their run fails without its one result line
// or with a test ignored. cargo builds in this checkout's folder: one shared with another checkout may
// pass that one's build off as this one's.
async function crateRuns(
	crates: readonly string[],
	tests: readonly string[],
	deps: Deps,
	env: NodeJS.ProcessEnv,
	names: boolean,
): Promise<{ readonly run: TierRun; readonly problems: readonly Problem[] }> {
	const reports: CountsReport[] = [];
	const problems: Problem[] = [];
	let failed = 0;
	const target = path.join(deps.root, "crates", "target");
	const folders = { CARGO_TARGET_DIR: target, CARGO_BUILD_BUILD_DIR: target };
	const cargo = async (args: readonly string[]): Promise<Captured> => {
		const ran = await deps.cargo(args, { ...env, ...folders });
		const missed = args.includes("--lib") && crateCounts("", ran.stdout)?.skipped !== 0;
		const code = ran.code === 0 && missed ? 1 : ran.code;
		if (names && code !== 0) {
			for (const line of `${ran.stdout}${ran.stderr}`.split(/\r?\n/)) deps.print(line);
		}
		return { ...ran, code };
	};
	for (const dir of crates) {
		const own = tests.filter((file) => crateOf(file) === dir);
		const files: FileCounts[] = [];
		let lint = 0;
		let code = 0;
		try {
			lint = (await cargo(clippyArgs(dir))).code;
			for (const { file, args } of crateTestCalls(dir, own)) {
				const ran = await cargo(args);
				if (ran.code !== 0) code = ran.code;
				const counts = file === null ? null : crateCounts(file, ran.stdout);
				if (counts !== null) files.push(counts);
			}
		} catch {
			problems.push({ kind: "no-cargo" });
			break;
		}
		deps.print(
			say(
				`unit: cargo clippy of a reserved crate exited ${lint}, its tests ${code}; ${files.length} of its ${own.length} test file(s) gave counts`,
			),
		);
		if (lint !== 0) problems.push({ kind: "crate-lint", code: lint });
		if (code !== 0) failed = code;
		const reason = code === 0 ? "passed" : "failed";
		reports.push({
			version: 1,
			tier: "unit",
			optIn: true,
			root: dir,
			reason,
			unhandledErrors: 0,
			files,
		});
	}
	return { run: { code: failed, reports, packages: crates }, problems };
}

// An unreadable report fails the tier's outcome without guessing at its counts.
function broken(tier: ProofTier): CountsReport {
	return {
		version: 1,
		tier,
		optIn: true,
		root: "",
		reason: "unreadable",
		unhandledErrors: 0,
		files: [],
	};
}

function printTable(
	deps: Deps,
	rows: readonly Row[],
	runs: ReadonlyMap<ProofTier, TierRun>,
	selected: (file: string) => boolean,
	names: boolean,
): void {
	if (runs.size === 0) return;
	const totals = new Map<string, FileCounts>();
	for (const [tier, tierRun] of runs) {
		for (const file of tierRun.reports.flatMap((report) => report.files)) {
			totals.set(`${tier} ${file.file}`, file);
		}
	}
	deps.print(say("row  tier    minimum  passed  skipped  failed"));
	let others = 0;
	for (const [index, row] of rows.entries()) {
		if (!runs.has(row.tier as ProofTier) || !selected(row.file)) {
			others++;
			continue;
		}
		const got = totals.get(`${row.tier} ${row.file}`);
		const cells = [
			String(index + 1).padStart(3),
			row.tier.padEnd(6),
			String(row.minPassed).padStart(8),
			String(got?.passed ?? "-").padStart(7),
			String(got === undefined ? "-" : got.skipped + got.todo).padStart(8),
			String(got?.failed ?? "-").padStart(7),
		];
		deps.print(say(`${cells.join("  ")}${names ? `  ${row.file}` : ""}`));
	}
	if (others > 0)
		deps.print(say(`${others} row(s) not checked by this run (other tiers or packages)`));
}
