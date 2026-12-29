import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
	biomeNegations,
	RESERVED_TESTS,
	reservedTestsOn,
	reservedWord,
	testTier,
} from "../../../reserved-tests.ts";
import { ALLOWED_CRATES } from "../lib/allowed.ts";
import { gitChildEnv, START_STOP_LINE } from "../lib/bootstrap.ts";
import {
	biomeArgs,
	type CountsReport,
	check,
	clippyArgs,
	crateCounts,
	crateTestCalls,
	type Deps,
	defaults,
	describeProblem,
	type FileCounts,
	filteredDirs,
	INVENTORY,
	KIT_RUN,
	main,
	manifestProblems,
	type ProofTier,
	packageOf,
	parseInventory,
	type Row,
	readReports,
	reservedBiomeConfig,
	reservedOwners,
	spikeImports,
	type TierRun,
	TYPECHECK_MARKS,
	tierArgs,
	typecheckArgs,
	wiring,
} from "../lib/proof.ts";
import {
	loadProfiles,
	loadSteps,
	type Profile,
	type Step,
	type StepContext,
} from "../lib/registry.ts";
import { type Captured, capture } from "../lib/spawn.ts";
import { biomeTool, resolveBiome, turboTool } from "../lib/tools.ts";
import { step as reservedStep } from "../steps/reserved.ts";
import {
	installTool,
	type LibraryChange,
	mutatedLibrary,
	PLANTED,
	plantedPath,
	plantTools,
	reachedIn,
	tempRepo,
} from "./temp-repo.ts";

// The proof with every tool stubbed (turbo, biome, the tracked list, the gate's result and the
// marks folder), on synthetic names: a reserved-only package and a mixed one. The reserved words are
// built here, so this file never spells one; titles and assertion values stay neutral (row numbers,
// kinds and counts), and compared values are scrubbed, so a failure prints no reserved word.
const verify = path.resolve(import.meta.dirname, "..");
const repo = path.resolve(verify, "..", "..");
const word = ["si", "wc"].join("");
const parts = ["dynamic", "agent"];
const spikeNumber = ["s0", "7"].join("");
const reservedText = new RegExp(`${word}|${spikeNumber}[-_]|${parts.join("[-_]")}`, "gi");
const scrub = (text: string): string => text.replace(reservedText, "<reserved>");

// Compares as JSON; a failure prints both sides scrubbed.
function same(actual: unknown, expected: unknown): void {
	const json = (value: unknown): string =>
		JSON.stringify(value, (_, inner) => (inner instanceof Set ? [...inner] : inner));
	const [a, b] = [json(actual), json(expected)];
	expect(a === b ? "same" : `${scrub(a)}\n  is not\n${scrub(b)}`).toBe("same");
}

// The proven line the tools accept (3.0), and the four final forms of which a run prints one.
const PROVEN =
	/^reserved proof: proven: unit (\d+)\/(\d+)(?:, heavy (\d+)\/(\d+))?; typecheck marks (\d+)\/(\d+)$/;
const finals = (lines: readonly string[]): string[] =>
	lines.filter((line) => /^reserved proof: (?:proven|complete|partial|not proven):/.test(line));
const named = (lines: readonly string[]): number =>
	lines.filter((line) => reservedWord.test(line)).length;

const only = `pkgs/${word}-only`;
const tracked = [
	"package.json",
	`${only}/package.json`,
	`${only}/test/a.test.ts`,
	`${only}/test/b.test.ts`,
	`${only}/test/c.heavy.test.ts`,
	`${only}/test/d.live.test.ts`,
	`${only}/test/helper.ts`,
	"pkgs/mixed/package.json",
	`pkgs/mixed/test/x-${word}.test.ts`,
	"pkgs/mixed/test/plain.test.ts",
];
// The package folders pnpm-workspace.yaml lists, as the proof reads them.
const workspace: ReadonlySet<string> = new Set([only, "pkgs/mixed", "packages/protocol"]);
const rows: Row[] = [
	{ file: `${only}/test/a.test.ts`, tier: "unit", minPassed: 3 },
	{ file: `${only}/test/b.test.ts`, tier: "unit", minPassed: 2 },
	{ file: `${only}/test/c.heavy.test.ts`, tier: "heavy", minPassed: 1 },
	{ file: `${only}/test/d.live.test.ts`, tier: "live", minPassed: 1 },
	{ file: `pkgs/mixed/test/x-${word}.test.ts`, tier: "unit", minPassed: 4 },
];
const counts = (file: string, passed: number, more: Partial<FileCounts> = {}): FileCounts => ({
	file,
	state: "passed",
	errors: 0,
	passed,
	failed: 0,
	skipped: 0,
	todo: 0,
	...more,
});
const report = (
	root: string,
	files: FileCounts[],
	more: Partial<CountsReport> = {},
): CountsReport => ({
	version: 1,
	tier: "unit",
	optIn: true,
	root,
	reason: "passed",
	unhandledErrors: 0,
	files,
	...more,
});
const unitReports = (): CountsReport[] => [
	report(only, [counts(rows[0]?.file ?? "", 3), counts(rows[1]?.file ?? "", 2)]),
	report("pkgs/mixed", [
		counts(rows[4]?.file ?? "", 4),
		counts("pkgs/mixed/test/plain.test.ts", 9),
	]),
];
const heavyReports = (): CountsReport[] => [
	report(only, [counts(rows[2]?.file ?? "", 1)], { tier: "heavy" }),
];
const unitRun = (reports = unitReports(), code = 0): ReadonlyMap<ProofTier, TierRun> =>
	new Map([["unit", { code, reports }]]);

// The reserved crate, with two test files, and its rows.
const crate = (ALLOWED_CRATES[0]?.root ?? "").slice(0, -1);
const crateName = path.posix.basename(crate);
const crateTests = [`${crate}/tests/one.rs`, `${crate}/tests/two.rs`];
const crateFiles = [`${crate}/Cargo.toml`, `${crate}/src/lib.rs`, ...crateTests];
const crateRows: Row[] = crateTests.map((file) => ({ file, tier: "unit", minPassed: 2 }));
// What a test target prints, with a result line.
const cargoOutput = (passed: number, more = "", failed = 0, ignored = 0): string =>
	`\nrunning ${passed + failed + ignored} tests\n${more}\ntest result: ${failed === 0 ? "ok" : "FAILED"}. ${passed} passed; ${failed} failed; ${ignored} ignored; 0 measured; 0 filtered out; finished in 0.00s\n\n`;

const kinds = (input: Parameters<typeof check>[0]) =>
	check(input).map((problem) =>
		"row" in problem ? `${problem.kind} ${problem.row}` : problem.kind,
	);

describe("the inventory", () => {
	it("reads rows of file, tier, minPassed and an optional maxSkipped, under about and files", () => {
		same(parseInventory(JSON.stringify({ about: "x", files: rows })), { rows });
		same(parseInventory(JSON.stringify({ files: rows })), { rows });
		const skippy = JSON.stringify({ files: [{ ...rows[0], maxSkipped: 2 }] });
		same(parseInventory(skippy), { rows: [{ ...rows[0], maxSkipped: 2 }] });
	});

	it.each([
		["not JSON", "{", "isn't valid JSON"],
		["no files array", "{}", 'needs a "files" array'],
		["an array", "[]", 'needs a "files" array'],
		["a row without a tier", '{"files":[{"file":"a","minPassed":1}]}', "row 1 needs"],
		["an unknown tier", '{"files":[{"file":"a","tier":"x","minPassed":1}]}', "row 1 needs"],
	])("refuses %s", (_, text, message) => {
		expect(String(parseInventory(text)).includes(message)).toBe(true);
	});

	it("refuses a rust key: a crate's rows stand among the files", () => {
		const rust = [{ package: "p", target: "t", module: "m", tier: "unit", minPassed: 2 }];
		for (const value of [
			{ about: "x", files: rows, rust },
			{ files: [], rust: [] },
			{ rust: [] },
		]) {
			expect(parseInventory(JSON.stringify(value))).toBe(
				'has a "rust" key; Rust test files belong in "files"',
			);
		}
	});

	it("refuses any key but about and files", () => {
		for (const value of [
			{ about: "x", files: rows, notes: "x" },
			{ About: "x", files: rows },
			{ files: rows, "": 1 },
		]) {
			expect(parseInventory(JSON.stringify(value))).toBe('has keys other than "about" and "files"');
		}
	});

	it("reads the maintainer's inventory: about and files only, and every row whole", () => {
		const parsed = parseInventory(readFileSync(path.join(repo, INVENTORY), "utf8"));
		expect(typeof parsed === "string" ? parsed : "parsed").toBe("parsed");
	});
});

describe("check", () => {
	const copies = mkdtempSync(path.join(tmpdir(), "draftyak-check-"));
	afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

	it("passes when every selected row ran at or above its minimum", () => {
		expect(kinds({ tracked, rows, runs: unitRun() })).toEqual([]);
	});

	it("finds a file's package among the workspace's package folders, never a nested package.json's", () => {
		const fixture = `${only}/test/fixtures/app`;
		same(
			[
				packageOf(`${only}/test/a.test.ts`, workspace),
				packageOf(`${fixture}/x.ts`, workspace),
				packageOf(`${fixture}/package.json`, workspace),
				packageOf("loose.test.ts", workspace),
				packageOf("pkgs/other/x.test.ts", workspace),
			],
			[only, only, only, null, null],
		);
	});

	// An inventory row may name an absolute path. The lookup runs in a child stopped after `ms`, so a
	// walk that never ends fails the case instead of holding up the run: its answer as JSON, or
	// "stopped".
	const lookupInChild = (url: string, file: string, ms: number): string => {
		const script =
			"const { packageOf } = await import(process.argv[1]); console.log(JSON.stringify(packageOf(process.argv[2], new Set(JSON.parse(process.argv[3])))));";
		const result = spawnSync(
			process.execPath,
			["--input-type=module", "-e", script, url, file, JSON.stringify([...workspace])],
			{ encoding: "utf8", timeout: ms, windowsHide: true },
		);
		if (result.error !== undefined || result.signal !== null) return "stopped";
		return result.status === 0 ? result.stdout.trim() : `exit ${result.status}`;
	};

	it("finds no package for an absolute path, and ends", () => {
		const url = pathToFileURL(path.join(verify, "lib", "proof.ts")).href;
		for (const file of [`/${only}/test/a.test.ts`, "/a.test.ts", `//x/${only}/a.test.ts`]) {
			expect([scrub(file), lookupInChild(url, file, 40_000)]).toEqual([scrub(file), "null"]);
		}
	}, 150_000);

	it("never ends on an absolute path once its walk stops only at .", () => {
		const copied = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/proof.ts",
				from: 'dir !== "." && dir !== path.posix.dirname(dir);',
				to: 'dir !== ".";',
			},
		]);
		expect(lookupInChild(copied("tools/verify/lib/proof.ts"), "/a.test.ts", 5_000)).toBe("stopped");
	}, 60_000);

	it("needs a row for every tracked reserved test file, and a tracked file for every row", () => {
		const extra = [...tracked, `${only}/test/new.test.ts`];
		expect(kinds({ tracked: extra, rows, runs: unitRun() })).toEqual(["missing-row"]);
		const stale = [
			...rows,
			{ file: `${only}/test/gone.test.ts`, tier: "unit", minPassed: 1 } as const,
		];
		expect(kinds({ tracked, rows: stale, runs: new Map() })).toEqual(["stale-row 6"]);
	});

	it("needs a row of the unit tier for every test file of a reserved crate, and for none of its other files", () => {
		const files = [
			...tracked,
			...crateFiles,
			`${crate}/tests/deep/part.rs`,
			`${crate}/src/tests/part.rs`,
		];
		expect(kinds({ tracked: files, rows, runs: new Map() })).toEqual(["missing-row"]);
		expect(kinds({ tracked: files, rows: [...rows, ...crateRows], runs: new Map() })).toEqual([]);
		const heavy = crateRows.map((row) => ({ ...row, tier: "heavy" }) as const);
		expect(kinds({ tracked: files, rows: [...rows, ...heavy], runs: new Map() })).toEqual([
			"tier-mismatch 6",
			"tier-mismatch 7",
		]);
		const lib: Row = { file: `${crate}/src/lib.rs`, tier: "unit", minPassed: 1 };
		expect(kinds({ tracked: files, rows: [...rows, ...crateRows, lib], runs: new Map() })).toEqual([
			"stale-row 8",
		]);
	});

	it("reads a test target's counts from its one result line, and from no other output", () => {
		const file = crateTests[0] ?? "";
		same(crateCounts(file, cargoOutput(3, "test a ... ok")), counts(file, 3));
		same(
			crateCounts(file, cargoOutput(3, "", 1, 2).replaceAll("\n", "\r\n")),
			counts(file, 3, { state: "failed", failed: 1, skipped: 2 }),
		);
		const filtered = cargoOutput(1).replace("0 filtered out", "4 filtered out");
		same(crateCounts(file, filtered), counts(file, 1, { skipped: 4 }));
		for (const output of [
			"",
			"running 3 tests\n",
			`${cargoOutput(3)}${cargoOutput(3)}`,
			cargoOutput(3).replace("test result", "a test result"),
			cargoOutput(3).replace("3 passed", "many passed"),
		]) {
			expect(crateCounts(file, output)).toBe(null);
		}
	});

	it("refuses a row whose tier isn't the file name's, and a minimum below 1 or fractional", () => {
		const bad = rows.map((row, index) =>
			index === 0
				? { ...row, tier: "heavy" as const }
				: index === 1
					? { ...row, minPassed: 0 }
					: row,
		);
		bad[4] = { ...rows[4], minPassed: 1.5 } as Row;
		bad[2] = { ...rows[2], maxSkipped: -1 } as Row;
		expect(kinds({ tracked, rows: bad, runs: new Map() })).toEqual([
			"tier-mismatch 1",
			"bad-minimum 2",
			"bad-minimum 3",
			"bad-minimum 5",
		]);
	});

	it("fails on the tier run's exit status even when every count looks right", () => {
		expect(kinds({ tracked, rows, runs: unitRun(unitReports(), 1) })).toEqual(["run-exit"]);
	});

	it("fails a run that ended with failures, unhandled errors or an interruption", () => {
		for (const more of [{ reason: "failed" }, { unhandledErrors: 1 }, { reason: "interrupted" }]) {
			const reports = unitReports();
			reports[1] = { ...(reports[1] as CountsReport), ...more };
			expect(kinds({ tracked, rows, runs: unitRun(reports) })).toEqual(["run-outcome"]);
		}
	});

	it("fails a run made without the flag", () => {
		const reports = unitReports().map((r) => ({ ...r, optIn: false }));
		expect(kinds({ tracked, rows, runs: unitRun(reports) })).toEqual(["not-opted-in"]);
	});

	it("fails a row that never ran, as when its package was left out or disabled", () => {
		const reports = unitReports().slice(1);
		expect(kinds({ tracked, rows, runs: unitRun(reports) })).toEqual(["not-run 1", "not-run 2"]);
	});

	it("fails an empty collection and a failing or unloadable file", () => {
		const reports = unitReports();
		reports[0] = report(only, [
			counts(rows[0]?.file ?? "", 0),
			counts(rows[1]?.file ?? "", 2, { failed: 1, state: "failed" }),
		]);
		reports[1] = report("pkgs/mixed", [counts(rows[4]?.file ?? "", 4, { errors: 1 })]);
		expect(kinds({ tracked, rows, runs: unitRun(reports) })).toEqual([
			"empty 1",
			"below-minimum 1",
			"failed 2",
			"failed 5",
		]);
	});

	// A file Vitest marks failed with no failed test and no error, as a failing hook leaves it.
	const stateOnly = (): ReadonlyMap<ProofTier, TierRun> => {
		const reports = unitReports();
		reports[1] = report("pkgs/mixed", [counts(rows[4]?.file ?? "", 4, { state: "failed" })]);
		return unitRun(reports);
	};

	it("fails a file whose state alone says it failed", () => {
		expect(kinds({ tracked, rows, runs: stateOnly() })).toEqual(["failed 5"]);
	});

	it("passes a file whose state alone says it failed once its state isn't read", async () => {
		const copied = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/proof.ts",
				from: 'if (got.failed > 0 || got.errors > 0 || got.state === "failed") {',
				to: "if (got.failed > 0 || got.errors > 0) {",
			},
		]);
		const copy = (await import(
			copied("tools/verify/lib/proof.ts")
		)) as typeof import("../lib/proof.ts");
		expect(copy.check({ tracked, rows, runs: stateOnly() })).toEqual([]);
	});

	it("never counts skipped or todo tests toward a minimum, and fails them beyond maxSkipped", () => {
		const reports = unitReports();
		reports[1] = report("pkgs/mixed", [counts(rows[4]?.file ?? "", 4, { skipped: 2, todo: 1 })]);
		expect(check({ tracked, rows, runs: unitRun(reports) })).toEqual([
			{ kind: "skipped", row: 5, skipped: 3, max: 0 },
		]);
		const allowed = rows.map((row, index) => (index === 4 ? { ...row, maxSkipped: 3 } : row));
		expect(kinds({ tracked, rows: allowed, runs: unitRun(reports) })).toEqual([]);
		reports[1] = report("pkgs/mixed", [counts(rows[4]?.file ?? "", 2, { skipped: 40 })]);
		expect(kinds({ tracked, rows, runs: unitRun(reports) })).toEqual([
			"below-minimum 5",
			"skipped 5",
		]);
	});

	it("refuses a file that two count reports hold instead of adding them up", () => {
		const reports = [...unitReports(), report("pkgs/mixed", [counts(rows[4]?.file ?? "", 4)])];
		expect(kinds({ tracked, rows, runs: unitRun(reports) })).toEqual(["duplicate 5"]);
	});

	// A count entry with a count missing, a string or a fraction would compare false with every limit.
	const entry = counts(rows[4]?.file ?? "", 4);
	const unwhole: readonly unknown[] = [
		{ file: entry.file, state: "passed" },
		{ ...entry, passed: "4" },
		{ ...entry, failed: -1 },
		{ ...entry, skipped: 0.5 },
		{ ...entry, errors: null },
		{ ...entry, todo: Number.NaN },
	];
	// Report fields of another kind: no unhandled-error count, or an opt-in that isn't true.
	const unkind: readonly (readonly [Partial<Record<keyof CountsReport, unknown>>, string])[] = [
		[{ unhandledErrors: undefined }, "run-outcome"],
		[{ unhandledErrors: "0" }, "run-outcome"],
		[{ optIn: "yes" }, "not-opted-in"],
		[{ optIn: 1 }, "not-opted-in"],
	];
	const withEntry = (inner: unknown): ReadonlyMap<ProofTier, TierRun> => {
		const reports = unitReports();
		reports[1] = report("pkgs/mixed", [inner as FileCounts]);
		return unitRun(reports);
	};
	const withFields = (more: object): ReadonlyMap<ProofTier, TierRun> => {
		const reports = unitReports();
		reports[1] = { ...(reports[1] as CountsReport), ...more } as CountsReport;
		return unitRun(reports);
	};

	it("refuses a count entry whose counts aren't whole numbers of at least 0", () => {
		for (const inner of unwhole) {
			const found = kinds({ tracked, rows, runs: withEntry(inner) });
			expect([inner, found]).toEqual([inner, ["bad-counts 5"]]);
		}
		expect(describeProblem({ kind: "bad-counts", row: 5 })).toBe(
			"row 5: its count report holds a count that isn't a whole number of at least 0",
		);
	});

	it("fails a report whose unhandled-error count or opt-in isn't of its kind", () => {
		for (const [more, kind] of unkind) {
			expect([more, kinds({ tracked, rows, runs: withFields(more) })]).toEqual([more, [kind]]);
		}
	});

	it("passes such entries and reports once check takes their fields as they are", async () => {
		const copied = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/proof.ts",
				from: "if (!numbers.every((count) => whole(count, 0))) {",
				to: "if (false) {",
			},
			{
				file: "tools/verify/lib/proof.ts",
				from: 'report.reason !== "passed" || report.unhandledErrors !== 0',
				to: 'report.reason !== "passed" || report.unhandledErrors > 0',
			},
			{
				file: "tools/verify/lib/proof.ts",
				from: "if (reports.some((report) => report.optIn !== true)) {",
				to: "if (reports.some((report) => !report.optIn)) {",
			},
		]);
		const copy = (await import(
			copied("tools/verify/lib/proof.ts")
		)) as typeof import("../lib/proof.ts");
		const passing = (runs: ReadonlyMap<ProofTier, TierRun>): boolean =>
			copy.check({ tracked, rows, runs }).length === 0;
		// Half a skipped test still trips the skip limit; every other entry passes.
		expect(unwhole.map((inner) => passing(withEntry(inner)))).toEqual([
			true,
			true,
			true,
			false,
			true,
			true,
		]);
		expect(unkind.map(([more]) => passing(withFields(more)))).toEqual(unkind.map(() => true));
	});

	it("reads only reports of the shape vitest.shared.ts writes, and counts every other .json file", () => {
		const dir = mkdtempSync(path.join(copies, "reports-"));
		const good = report("pkgs/mixed", [counts("pkgs/mixed/test/plain.test.ts", 9)]);
		const files = good.files[0] as FileCounts;
		const bad: readonly unknown[] = [
			{ ...good, version: 2 },
			{ ...good, files: {} },
			{ ...good, tier: "x" },
			{ ...good, tier: undefined },
			{ ...good, optIn: "yes" },
			{ ...good, root: 1 },
			{ ...good, reason: undefined },
			{ ...good, unhandledErrors: -1 },
			{ ...good, unhandledErrors: 1.5 },
			...unwhole.map((inner) => ({ ...good, files: [files, inner] })),
			{ ...good, files: [{ ...files, file: 1 }] },
			{ ...good, files: [{ ...files, state: undefined }] },
			{ ...good, files: [null] },
			[],
			null,
		];
		writeFileSync(path.join(dir, "good.json"), JSON.stringify(good));
		writeFileSync(path.join(dir, "text.json"), "{");
		writeFileSync(path.join(dir, "other.txt"), "{");
		for (const [index, value] of bad.entries()) {
			writeFileSync(path.join(dir, `bad-${index}.json`), JSON.stringify(value));
		}
		same(readReports(dir), { reports: [good], unreadable: bad.length + 1 });
	});

	it("reads a report of another shape once only its version and files array are checked", async () => {
		const copied = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/proof.ts",
				from: "if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.files)) return null;",
				to: "if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.files)) return null;\n\treturn value as unknown as CountsReport;",
			},
		]);
		const copy = (await import(
			copied("tools/verify/lib/proof.ts")
		)) as typeof import("../lib/proof.ts");
		const dir = mkdtempSync(path.join(copies, "reports-"));
		const good = report("pkgs/mixed", [counts("pkgs/mixed/test/plain.test.ts", 9)]);
		writeFileSync(path.join(dir, "bad.json"), JSON.stringify({ ...good, optIn: "yes" }));
		expect(copy.readReports(dir).unreadable).toBe(0);
	});

	it("checks only the rows of the tiers that ran and, in a filtered run, the packages selected", () => {
		const selected = (file: string) => file.startsWith("pkgs/mixed/");
		const reports = [report("pkgs/mixed", [counts(rows[4]?.file ?? "", 4)])];
		expect(kinds({ tracked, rows, runs: unitRun(reports), selected, filtered: true })).toEqual([]);
		const heavy = new Map([["heavy", { code: 0, reports: [] }]] as const);
		expect(kinds({ tracked, rows, runs: heavy })).toEqual(["not-run 3"]);
	});

	it("fails a run without --within or --filter that leaves a row of a tier it ran unchecked", () => {
		const selected = (file: string) => file.startsWith("pkgs/mixed/");
		const reports = [report("pkgs/mixed", [counts(rows[4]?.file ?? "", 4)])];
		same(check({ tracked, rows, runs: unitRun(reports), selected }), [
			{ kind: "unchecked", tier: "unit", count: 2 },
		]);
		expect(kinds({ tracked, rows, runs: unitRun(reports), selected, filtered: false })).toEqual([
			"unchecked",
		]);
		// The heavy and live rows belong to tiers this run didn't run.
		expect(kinds({ tracked, rows, runs: unitRun() })).toEqual([]);
	});

	it("fails a --complete run that leaves a row of a tier it ran unchecked, even with --within or --filter", () => {
		const selected = (file: string) => file.startsWith("pkgs/mixed/");
		const reports = [report("pkgs/mixed", [counts(rows[4]?.file ?? "", 4)])];
		const narrowed = { tracked, rows, runs: unitRun(reports), selected, filtered: true };
		same(check({ ...narrowed, complete: true }), [{ kind: "incomplete", tier: "unit", count: 2 }]);
		// Without --complete the same narrowed run passes, as before.
		expect(kinds(narrowed)).toEqual([]);
		// Unfiltered, the rows already fail the run; --complete adds nothing.
		expect(kinds({ ...narrowed, filtered: false, complete: true })).toEqual(["unchecked"]);
		// Every row of the tier checked.
		expect(kinds({ tracked, rows, runs: unitRun(), filtered: true, complete: true })).toEqual([]);
	});

	it("words every problem without a file name unless --names asks", () => {
		const files = [`${only}/test/a.test.ts`];
		for (const kind of ["missing-row", "no-package", "spike-imports"] as const) {
			expect(reservedWord.test(describeProblem({ kind, files }))).toBe(false);
			expect(reservedWord.test(describeProblem({ kind, files }, true))).toBe(true);
		}
		const found = files.map((file) => ({ rule: "open", file }) as const);
		expect(reservedWord.test(describeProblem({ kind: "manifests", found }))).toBe(false);
		expect(reservedWord.test(describeProblem({ kind: "manifests", found }, true))).toBe(true);
	});

	it("words the typecheck, wiring and coverage problems as the contract pins them", () => {
		expect(
			[
				{ kind: "no-mark", count: 1 },
				{ kind: "no-typecheck-script", count: 2 },
				{ kind: "wiring", scripts: 3, configs: 4 },
				{ kind: "unchecked", tier: "unit", count: 5 },
				{ kind: "incomplete", tier: "heavy", count: 6 },
				{ kind: "none-selected", tier: "heavy" },
				{ kind: "spike-imports", files: ["a.ts", "b.ts"] },
				{
					kind: "manifests",
					found: ["unread", "open", "loose", "loose", "spike", "name"].map((rule) => ({
						rule,
						file: "a/package.json",
					})),
				},
				{ kind: "manifests", found: [{ rule: "loose", file: "a/package.json" }] },
			].map((problem) => describeProblem(problem as Parameters<typeof describeProblem>[0])),
		).toEqual([
			"unit: 1 reserved-only package(s) wrote no typecheck mark with exit 0",
			"unit: 2 reserved-only package(s) have no typecheck script",
			"unit: reserved-only packages: 3 script(s) aren't node <kit>/run.ts and plain arguments alone, or are install, prepare or pre/post scripts, 4 Vitest config(s) import more than the kit's off.ts up front",
			"unit: 5 inventory row(s) of the tier went unchecked in a run without --within or --filter",
			"heavy: 6 inventory row(s) of the tier went unchecked in a --complete run",
			"heavy: a --complete run selected no package holding reserved files",
			"unit: 2 reserved file(s) of packages outside spikes/ import spike code or can't be read; only a package in spikes/ may import it, the kit's off.ts included (--names lists them)",
			"unit: reserved packages' manifests: 1 manifest(s) can't be read, 1 manifest(s) aren't \"private\": true, 2 dependency spec(s) aren't exact, 1 dependency(ies) of packages outside spikes/ are on spike code, 1 package name(s) hold no reserved word or, in spikes/, aren't the folder's (--names lists them)",
			"unit: reserved packages' manifests: 1 dependency spec(s) aren't exact (--names lists them)",
		]);
	});

	it("answers for every reserved file but docs, through the package that holds it", () => {
		const files = [
			...tracked,
			"packages/protocol/package.json",
			`packages/protocol/scripts/x-${word}/gen.ts`,
			`spec/vectors/x-${word}/a.json`,
			`spec/x-${word}.md`,
			`crates/p/src/x_${word}.rs`,
			`loose/x-${word}.json`,
		];
		const { owned, unowned } = reservedOwners(files, workspace);
		same(
			[...owned].toSorted(),
			[
				[`packages/protocol/scripts/x-${word}/gen.ts`, "packages/protocol"],
				[`${only}/package.json`, only],
				[`${only}/test/a.test.ts`, only],
				[`${only}/test/b.test.ts`, only],
				[`${only}/test/c.heavy.test.ts`, only],
				[`${only}/test/d.live.test.ts`, only],
				[`${only}/test/helper.ts`, only],
				[`pkgs/mixed/test/x-${word}.test.ts`, "pkgs/mixed"],
			].toSorted(),
		);
		// Reserved data outside every package, and reserved Rust outside a reserved crate, have none to
		// run them.
		same(unowned, [
			`spec/vectors/x-${word}/a.json`,
			`crates/p/src/x_${word}.rs`,
			`loose/x-${word}.json`,
		]);
	});

	it("answers for a reserved crate's files through the crate, and for no reserved name inside or beside it", () => {
		const beside = [
			`${crate}-more/src/lib.rs`,
			`${crate}/src/x_${word}.rs`,
			`crates/p/${crateName}/src/lib.rs`,
			crate,
		];
		const { owned, unowned } = reservedOwners([...crateFiles, ...beside], workspace);
		same(
			[...owned],
			crateFiles.map((file) => [file, crate]),
		);
		same(unowned, beside);
	});

	it("needs a reserved-only package's scripts to start through the kit and its config to import only off.ts up front", () => {
		const dir = `spikes/${word}-only`;
		const texts: Record<string, string> = {
			[`${dir}/package.json`]: JSON.stringify({
				scripts: {
					test: "node ../kit/run.ts",
					"test:heavy": "node ../kit/run.ts --heavy",
					typecheck: "node ../kit/run.ts --typecheck",
				},
			}),
			[`${dir}/vitest.config.ts`]:
				'import type { ConfigEnv } from "vitest/config";\nimport { reservedOffConfig, reservedSpikeOff } from "../kit/off.ts";\nexport default async (env: ConfigEnv) => reservedSpikeOff(import.meta.dirname) ? reservedOffConfig() : (await import("@draftyak/spike-kit/vitest")).spikeVitestConfig(env);\n',
		};
		const files = Object.keys(texts);
		same(
			wiring([dir], files, (file) => texts[file]),
			{ scripts: 0, configs: 0 },
		);
		texts[`${dir}/package.json`] = JSON.stringify({
			scripts: { test: "node ../kit/run.ts", typecheck: "tsc -b", lint: "node ../kit/run.tsx" },
		});
		texts[`${dir}/vitest.config.ts`] =
			'import { spikeVitestConfig } from "@draftyak/spike-kit/vitest";\nexport default (env) => spikeVitestConfig(env);\n';
		same(
			wiring([dir], files, (file) => texts[file]),
			{ scripts: 2, configs: 1 },
		);
	});

	it("counts install, prepare, pre/post and pnpm: scripts, even through the kit", () => {
		const dir = `spikes/${word}-only`;
		const kit = "node ../kit/run.ts";
		const scripts = (more: Record<string, string>): number =>
			wiring([dir], [], () => JSON.stringify({ scripts: { test: kit, ...more } })).scripts;
		const plain = {
			"test:heavy": `${kit} --heavy`,
			"test:live": `${kit} --live`,
			"test:device": `${kit} --device`,
			typecheck: `${kit} --typecheck`,
		};
		expect(scripts(plain)).toBe(0);
		for (const key of [
			"preinstall",
			"install",
			"postinstall",
			"preprepare",
			"prepare",
			"postprepare",
			"dependencies",
			"pretest",
			"posttest",
			"pnpm:devPreinstall",
		]) {
			expect([key, scripts({ ...plain, [key]: kit })]).toEqual([key, 1]);
		}
	});

	it("counts a script that runs on past the kit's own arguments, and a manifest it can't read", () => {
		const dir = `spikes/${word}-only`;
		const count = (text: string | undefined): number => wiring([dir], [], () => text).scripts;
		const manifest = (test: unknown): string => JSON.stringify({ scripts: { test } });
		for (const value of [
			"node ../kit/run.ts",
			"node ../kit/run.ts --heavy",
			"node ../kit/run.ts --typecheck",
		]) {
			expect([value, count(manifest(value))]).toEqual([value, 0]);
		}
		for (const value of [
			"node ../kit/run.tsx",
			"node ../kit/run.ts;x",
			"node ../kit/run.ts\nx",
			"node ../kit/run.ts\tx",
			" node ../kit/run.ts",
			"node ./run.ts",
			1,
			null,
		]) {
			expect([value, count(manifest(value))]).toEqual([value, 1]);
		}
		expect(count(JSON.stringify({}))).toBe(0);
		for (const text of [
			undefined,
			"{",
			"[]",
			JSON.stringify({ scripts: ["x"] }),
			'{"scripts":"x"}',
		]) {
			expect([text, count(text)]).toEqual([text, 1]);
		}
	});

	// The kit exits early in a default run, but sh and cmd.exe would still run whatever follows it.
	const chained = [
		"node ../kit/run.ts && x",
		"node ../kit/run.ts --heavy || x",
		"node ../kit/run.ts ; x",
		"node ../kit/run.ts | x",
		"node ../kit/run.ts & x",
		"node ../kit/run.ts > out.txt",
		"node ../kit/run.ts 2>&1",
		"node ../kit/run.ts < in.txt",
		"node ../kit/run.ts $(x)",
		"node ../kit/run.ts `x`",
		'node ../kit/run.ts "x"',
		"node ../kit/run.ts 'x'",
		"node ../kit/run.ts %x%",
		"node ../kit/run.ts ^&x",
		"node ../kit/run.ts (x)",
		"node ../kit/run.ts *.ts",
		"node ../kit/run.ts ~/x",
		"node ../kit/run.ts #x",
		"node ../kit/run.ts x\\y",
		"node ../kit/run.ts  --heavy",
		"node ../kit/run.ts --heavy ",
		"node ../kit/run.ts --heavy\r\nx",
		"node ../kit/run.ts --heavy\u00a0x",
	];

	it("counts a script that runs anything past the kit's plain arguments", () => {
		const dir = `spikes/${word}-only`;
		const count = (test: string): number =>
			wiring([dir], [], () => JSON.stringify({ scripts: { test } })).scripts;
		for (const value of [
			"node ../kit/run.ts --heavy --strict -- test/a.heavy.test.ts",
			"node ../kit/run.ts --live --reporter=dot",
			"node ../kit/run.ts -t x",
			"node ../kit/run.ts --device",
		]) {
			expect([value, count(value)]).toEqual([value, 0]);
		}
		for (const value of chained) expect([value, count(value)]).toEqual([value, 1]);
	});

	it("passes a script chained after the kit once its arguments may be any text", async () => {
		const copied = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/proof.ts",
				from: "const KIT_WORD = /^[\\w./:@+,=!-]+$/;",
				to: "const KIT_WORD = /^/;",
			},
		]);
		const copy = (await import(
			copied("tools/verify/lib/proof.ts")
		)) as typeof import("../lib/proof.ts");
		const dir = `spikes/${word}-only`;
		const passed = chained.filter(
			(test) => copy.wiring([dir], [], () => JSON.stringify({ scripts: { test } })).scripts === 0,
		);
		expect(passed).toEqual(chained);
	});

	it("counts a config that loads anything but off.ts up front, however it loads it", () => {
		const dir = `spikes/${word}-only`;
		const config = `${dir}/vitest.config.ts`;
		const configs = (text: string): number =>
			wiring([dir], [config], (file) => (file === config ? text : JSON.stringify({ scripts: {} })))
				.configs;
		const off = 'import { reservedSpikeOff } from "../kit/off.ts";\n';
		expect(
			configs(
				`${off}import type { ConfigEnv } from "vitest/config";\nimport { createRequire } from "node:module";\nexport default async (env: ConfigEnv) => (await import("@draftyak/spike-kit/vitest")).x(env);\n`,
			),
		).toBe(0);
		for (const load of [
			'import "./setup.ts";',
			'import { x } from "../kit/vitest.ts";',
			'export * from "./other.ts";',
			'const x = require("./other.cjs");',
			'import { createRequire } from "node:module";\nconst x = createRequire(import.meta.url)("./other.cjs");',
		]) {
			expect([load, configs(`${off}${load}\n`)]).toEqual([load, 1]);
		}
	});

	it("checks the reserved modules of packages outside spikes/ for spike imports, the kit's off.ts included", () => {
		const outside = `pkgs/${word}-only`;
		const inside = `spikes/${word}-only`;
		const files = [
			`${outside}/vitest.config.ts`,
			`${outside}/src/a.ts`,
			`${outside}/src/b.mts`,
			`${outside}/src/c.ts`,
			`${outside}/src/gone.ts`,
			`${outside}/src/data.json`,
			`${outside}/dist/out.js`,
			`${outside}/node_modules/x/index.js`,
			`${inside}/vitest.config.ts`,
			`pkgs/later-${word}/src/a.ts`,
		];
		const off = 'import { reservedSpikeOff } from "../kit/off.ts";\n';
		const texts: Record<string, string> = {
			[`${outside}/vitest.config.ts`]:
				'import { reservedSpikeOff } from "../../spikes/kit/off.ts";\n',
			[`${outside}/src/a.ts`]: 'export const a = (await import("@draftyak/spike-kit/vitest")).x;\n',
			[`${outside}/src/b.mts`]: 'const b = require("../../../spikes/s01/src/b.ts");\n',
			[`${outside}/src/c.ts`]:
				'import { d } from "./d.ts";\nexport const c = await import("../../vitest.shared.ts");\n',
			[`${outside}/src/data.json`]: '{ "x": "../../spikes/kit/off.ts" }\n',
			[`${outside}/dist/out.js`]: off,
			[`${outside}/node_modules/x/index.js`]: off,
			[`${inside}/vitest.config.ts`]: off,
			[`pkgs/later-${word}/src/a.ts`]: off,
		};
		const owners = reservedOwners(files, new Set([outside, inside, `pkgs/later-${word}`]));
		const reads: string[] = [];
		const found = spikeImports(owners, [outside, inside], (file) => {
			reads.push(file);
			return texts[file];
		});
		same(found, [
			`${outside}/vitest.config.ts`,
			`${outside}/src/a.ts`,
			`${outside}/src/b.mts`,
			`${outside}/src/gone.ts`,
		]);
		// Only module files of the packages given, outside spikes/, node_modules and dist, are read.
		same(reads, [
			`${outside}/vitest.config.ts`,
			`${outside}/src/a.ts`,
			`${outside}/src/b.mts`,
			`${outside}/src/c.ts`,
			`${outside}/src/gone.ts`,
		]);
	});

	it("holds reserved packages' manifests to the rules default runs check without them", () => {
		const outside = `pkgs/${word}-only`;
		const inside = `spikes/${word}-only`;
		const owners = (files: readonly string[]) =>
			reservedOwners(files, new Set([outside, inside, "pkgs/mixed", `pkgs/later-${word}`]));
		const own = (dir: string): string => `${dir}/package.json`;
		const inert = { name: `@draftyak/${word}-only`, private: true };
		// The rules one package's own manifest breaks, once per dependency.
		const broken = (more: Record<string, unknown> | string, dir = outside): string[] => {
			const name = dir === inside ? `@draftyak/spike-${word}-only` : inert.name;
			const text = typeof more === "string" ? more : JSON.stringify({ ...inert, name, ...more });
			return manifestProblems(owners([own(dir)]), [dir], () => text).map(({ rule }) => rule);
		};
		const exact = {
			dependencies: { zod: "4.4.0", alias: "npm:@scope/x@1.2.3-rc.1" },
			devDependencies: { "@draftyak/protocol": "workspace:*" },
			optionalDependencies: { y: "1.0.0" },
			peerDependencies: { react: ">=19" },
		};
		for (const dir of [outside, inside]) same([broken({}, dir), broken(exact, dir)], [[], []]);
		for (const [more, rules] of [
			["{", ["unread"]],
			["[]", ["unread"]],
			[{ dependencies: ["zod"] }, ["unread"]],
			[{ private: undefined }, ["open"]],
			[{ private: "true" }, ["open"]],
			[{ dependencies: { a: "^1.0.0", b: "latest", c: "1.0.0" } }, ["loose", "loose"]],
			[{ devDependencies: { a: "~1.0.0" }, optionalDependencies: { b: 1 } }, ["loose", "loose"]],
			[{ dependencies: { "@draftyak/spike-kit": "workspace:*" } }, ["spike"]],
			[{ devDependencies: { kit: "workspace:@draftyak/spike-kit@*" } }, ["spike"]],
			[{ optionalDependencies: { kit: "file:../../spikes/kit" } }, ["loose", "spike"]],
			[{ peerDependencies: { "@draftyak/spike-kit": "*" } }, ["spike"]],
			[{ name: undefined }, ["name"]],
			[{ name: "@draftyak/plain" }, ["name"]],
			[{ name: [word] }, ["name"]],
		] as const) {
			same([more, broken(more)], [more, rules]);
		}
		// In spikes/, spike code is a package's own, and its name is its folder's.
		same(broken({ dependencies: { "@draftyak/spike-kit": "workspace:*" } }, inside), []);
		same(broken({ name: `@draftyak/${word}-only` }, inside), ["name"]);
		// A nested manifest is held to the private flag alone, fixtures and templates aside; one of
		// another package, and an ordinary one, isn't read.
		const files = [
			own(outside),
			`${outside}/test/app/package.json`,
			`${outside}/test/fixtures/app/package.json`,
			`${outside}/templates/app/package.json`,
			`pkgs/mixed/src/x-${word}/package.json`,
			own("pkgs/mixed"),
			own(`pkgs/later-${word}`),
		];
		const reads: string[] = [];
		const found = manifestProblems(owners(files), [outside, "pkgs/mixed"], (file) => {
			reads.push(file);
			return file === own(outside) ? JSON.stringify(inert) : '{ "name": "x" }';
		});
		const open = [files[1], files[4]];
		same(
			found,
			open.map((file) => ({ rule: "open", file })),
		);
		same(reads, [files[0], ...open]);
	});

	// The checkout root these rows give, as Biome reads it: / separators.
	const checkoutRoot = path.resolve("/work/repo");
	const top = checkoutRoot.split(path.sep).join("/");

	it("lints and format-checks reserved files under biome.json without its reserved negations", () => {
		const config = JSON.stringify({
			$schema: "x",
			files: { includes: ["**", "!**/fixtures", ...biomeNegations] },
			formatter: { lineWidth: 100 },
		});
		same(JSON.parse(reservedBiomeConfig(config, checkoutRoot)), {
			files: { includes: [`${top}/**`, `!${top}/**/fixtures`] },
			formatter: { lineWidth: 100 },
		});
		const args = biomeArgs("C:/tmp/b", ["a.ts"]);
		same(args.slice(0, 2), ["ci", "--config-path=C:/tmp/b"]);
		expect(args.at(-1)).toBe("a.ts");
	});

	// The proof writes its config outside the checkout, and Biome reads a plugin's path and matches
	// every glob from the config's own folder.
	it("makes each relative plugin path absolute against the checkout, top level and in an override, and keeps an absolute one", () => {
		const kept = path.resolve("/elsewhere/kept.grit");
		const config = JSON.stringify({
			plugins: ["./security/top.grit", "rules/bare.grit", kept, { path: "./own.grit" }],
			overrides: [
				{ includes: ["apps/hub/src/outbox/**"], plugins: ["./security/no-outbox-timers.grit"] },
			],
		});
		same(JSON.parse(reservedBiomeConfig(config, checkoutRoot)), {
			plugins: [
				`${top}/security/top.grit`,
				`${top}/rules/bare.grit`,
				kept,
				{ path: `${top}/own.grit` },
			],
			overrides: [
				{
					includes: [`${top}/apps/hub/src/outbox/**`],
					plugins: [`${top}/security/no-outbox-timers.grit`],
				},
			],
		});
	});

	it("roots each relative glob of every includes list at the checkout, keeping its ! or !!, and keeps an absolute one", () => {
		const elsewhere = `${path.resolve("/elsewhere").split(path.sep).join("/")}/**`;
		const config = JSON.stringify({
			files: { includes: ["**", "!spec/**/*.schema.json", "!!**/gen", "./src/**", elsewhere] },
			linter: { includes: ["src/**"] },
			formatter: { includes: ["!vendor"] },
			assist: { includes: ["**"] },
			plugins: [{ path: "./own.grit", includes: ["src/**", "!**/*.test.ts"] }],
			overrides: [{ includes: ["apps/**", "!!apps/gen/**"], linter: { enabled: false } }],
		});
		same(JSON.parse(reservedBiomeConfig(config, checkoutRoot)), {
			files: {
				includes: [
					`${top}/**`,
					`!${top}/spec/**/*.schema.json`,
					`!!${top}/**/gen`,
					`${top}/src/**`,
					elsewhere,
				],
			},
			linter: { includes: [`${top}/src/**`] },
			formatter: { includes: [`!${top}/vendor`] },
			assist: { includes: [`${top}/**`] },
			plugins: [{ path: `${top}/own.grit`, includes: [`${top}/src/**`, `!${top}/**/*.test.ts`] }],
			overrides: [
				{ includes: [`${top}/apps/**`, `!!${top}/apps/gen/**`], linter: { enabled: false } },
			],
		});
	});

	it("escapes the glob characters of the checkout's path in a rooted glob", () => {
		const odd = path.resolve("/work/a[1]{b,c}*?");
		const drive = path.resolve("/").split(path.sep).join("/");
		const config = JSON.stringify({ files: { includes: ["**"] } });
		same(JSON.parse(reservedBiomeConfig(config, odd)), {
			files: { includes: [`${drive}work/a\\[1\\]\\{b,c\\}\\*\\?/**`] },
		});
	});

	it.runIf(process.platform !== "win32")(
		"escapes a backslash in the checkout's path in a rooted glob",
		() => {
			const config = JSON.stringify({ files: { includes: ["**"] } });
			same(JSON.parse(reservedBiomeConfig(config, "/work/a\\b")), {
				files: { includes: ["/work/a\\\\b/**"] },
			});
		},
	);

	// Biome would read an extended config's paths from the config's own folder too.
	it('refuses an extends other than "//", and keeps "//"', () => {
		for (const value of [
			["./base.json"],
			"./base.json",
			["@scope/config/biome"],
			["//"],
			[],
			null,
		]) {
			const config = JSON.stringify({ extends: value, files: { includes: ["**"] } });
			expect(() => reservedBiomeConfig(config, checkoutRoot)).toThrow(
				"biome.json extends another config",
			);
		}
		same(JSON.parse(reservedBiomeConfig(JSON.stringify({ extends: "//" }), checkoutRoot)), {
			extends: "//",
		});
	});
});

// The proof's own listing of tracked files: git acts on the repository that a caller's GIT_DIR names,
// as a git hook, rebase -x or bisect run exports it.
describe("the proof's tracked list", () => {
	const copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
	afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	// `list` under a GIT_DIR naming a repository of its own, which tracks one file.
	async function listedWith(list: () => Promise<readonly string[]>): Promise<readonly string[]> {
		const other = tempRepo();
		try {
			other.write("only-there.txt", "x\n");
			other.commit();
			vi.stubEnv("GIT_DIR", path.join(other.dir, ".git"));
			return await list();
		} finally {
			vi.unstubAllEnvs();
			other.remove();
		}
	}

	it("lists tracked files with no repository variable of the caller", async () => {
		const files = await listedWith(() => defaults.tracked());
		const own = ["tools/verify/lib/proof.ts", "only-there.txt"].map((file) => files.includes(file));
		expect(own).toEqual([true, false]);
	});

	it("lists the other repository's files once its git gets the caller's environment", async () => {
		const copied = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/proof.ts",
				from: "{ cwd: root, env: outside(gitChildEnv(env)) }",
				to: "{ cwd: root, env: outside(env) }",
			},
		]);
		const copy = (await import(
			copied("tools/verify/lib/proof.ts")
		)) as typeof import("../lib/proof.ts");
		expect(await listedWith(() => copy.defaults.tracked())).toEqual(["only-there.txt"]);
	});
});

// The proof's own children in a copy of the library committed in a repository of its own, with
// programs named node, git and pnpm in the copy's node_modules/.bin first on PATH, and turbo and
// Biome installed there as copies of node, which write the environment they get to a file.
describe("the proof's children", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});
	const written = (file: string): NodeJS.ProcessEnv =>
		JSON.parse(readFileSync(file, "utf8")) as NodeJS.ProcessEnv;
	const node = (file: string): void => {
		try {
			linkSync(process.execPath, file);
		} catch {
			copyFileSync(process.execPath, file);
		}
	};

	// What git, turbo, turbo's dry run, Biome and cargo reach of the planted programs, and the files
	// the proof's git lists. cargo is a node by that name, next on PATH after them.
	async function children(changes: readonly LibraryChange[] = []) {
		const repo = tempRepo();
		try {
			const copied = mutatedLibrary(repo.dir, changes);
			repo.commit();
			const dir = path.dirname(fileURLToPath(copied("package.json")));
			installTool(dir, turboTool(), node);
			installTool(dir, biomeTool(), node);
			const bin = path.join(dir, "node_modules", ".bin");
			plantTools(bin);
			const tools = path.join(repo.outside, "tools");
			mkdirSync(tools);
			node(path.join(tools, process.platform === "win32" ? "cargo.exe" : "cargo"));
			mkdirSync(path.join(dir, "crates"));
			const planted = plantedPath(bin);
			const parent = { ...planted, PATH: [bin, tools, planted.PATH].join(path.delimiter) };
			const proof = (await import(
				copied("tools/verify/lib/proof.ts")
			)) as typeof import("../lib/proof.ts");
			const listed = await proof.defaults.tracked(parent).catch((error: Error) => error.message);
			const env = (name: string): string[] => [
				"-e",
				"require('node:fs').writeFileSync(process.argv[1], JSON.stringify(process.env))",
				path.join(repo.outside, name),
			];
			await proof.defaults.turbo(env("turbo.json"), parent);
			await proof.defaults.turboDry(env("dry.json"), parent);
			await proof.defaults.biome(env("biome.json"), parent);
			await proof.defaults.cargo(env("cargo.json"), parent);
			const reached = ["turbo.json", "dry.json", "biome.json", "cargo.json"].map((name) =>
				reachedIn(bin, written(path.join(repo.outside, name)), repo.outside),
			);
			return { listed, reached };
		} finally {
			vi.unstubAllEnvs();
			repo.remove();
		}
	}

	it("starts no child on a node, git or pnpm in the checkout's node_modules/.bin", async () => {
		const { listed, reached } = await children();
		expect(Array.isArray(listed) && listed.includes("tools/verify/lib/proof.ts")).toBe(true);
		expect(reached).toEqual([[], [], [], []]);
	});

	it("starts its children on the checkout's node, git and pnpm once PATH is handed on as given", async () => {
		const { listed, reached } = await children([
			{
				file: "tools/verify/lib/proof.ts",
				from: "absolutePathOnly(env, undefined, root)",
				to: "env",
			},
		]);
		expect(listed).toBe("git ls-files exited 1");
		expect(reached).toEqual([PLANTED, PLANTED, PLANTED, PLANTED]);
	});
});

describe("the proof's main", () => {
	const scratch = mkdtempSync(path.join(tmpdir(), "draftyak-proof-"));
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));
	const kit = `node ${path.posix.relative(only, KIT_RUN)}`;
	const inert = { name: `@draftyak/${word}-only`, private: true };
	const manifests: Readonly<Record<string, unknown>> = {
		[only]: {
			...inert,
			scripts: { test: kit, "test:heavy": `${kit} --heavy`, typecheck: `${kit} --typecheck` },
		},
		"pkgs/mixed": { scripts: { test: "vitest run" } },
	};
	// A checkout folder holding the workspace file, the inventory and the packages' manifests
	// (undefined: none).
	function checkout(
		inventory: unknown = { files: rows },
		more: Readonly<Record<string, unknown>> = {},
	): string {
		const at = mkdtempSync(path.join(scratch, "root-"));
		const write = (file: string, text: string): void => {
			mkdirSync(path.dirname(path.join(at, file)), { recursive: true });
			writeFileSync(path.join(at, file), text);
		};
		write("pnpm-workspace.yaml", "packages:\n  - packages/*\n  - pkgs/*\n");
		write("biome.json", JSON.stringify({ files: { includes: ["**", ...biomeNegations] } }));
		write(INVENTORY, JSON.stringify(inventory));
		for (const file of tracked.filter((name) => name.endsWith(".ts"))) write(file, "export {};\n");
		for (const [dir, manifest] of Object.entries({ ...manifests, ...more })) {
			if (manifest !== undefined) write(`${dir}/package.json`, JSON.stringify(manifest));
		}
		return at;
	}
	const root = checkout();

	// The gate's check line (reserved-tripwire.ts's checkLine), as the gate prints it on a pass.
	const checkLine =
		"reserved check: 10 path(s), 0 untracked file(s), 4 folder(s), 0 Cargo file(s), 0 Rust source(s) and 2 module(s) and config(s) checked, with their folders, references and scanned folders; no problem found in them";
	const stopped = "reserved proof: not proven: the reserved check stopped it before any run";
	const ownMarks = (packages: readonly string[]): object[] =>
		packages.map((dir) => ({ version: 1, package: dir, code: 0 }));

	interface Call {
		readonly args: readonly string[];
		readonly env: NodeJS.ProcessEnv;
	}
	interface Stubs {
		readonly write?: (call: Call) => readonly CountsReport[];
		readonly code?: number;
		readonly files?: readonly string[];
		readonly typecheck?: number;
		// The marks each reserved-only package's kit writes: objects as JSON, strings as they are.
		readonly marks?: (packages: readonly string[]) => readonly (object | string)[];
		// Marks already in the marks folder before the typecheck call.
		readonly seed?: readonly object[];
		readonly dry?: string;
		readonly biome?: number;
		// The number of files Biome says it checked: the files it was given unless set; null for no
		// such line.
		readonly checked?: number | null;
		readonly root?: string;
		readonly gate?: Deps["gate"];
		// What cargo answers to a call, 2 passed tests of each target unless set.
		readonly cargo?: (args: readonly string[]) => Partial<Captured>;
	}
	function deps(env: NodeJS.ProcessEnv, stubs: Stubs = {}) {
		const lines: string[] = [];
		const calls: Call[] = [];
		// Every dependency call, in order.
		const order: string[] = [];
		const linted: { args: readonly string[]; config: string }[] = [];
		const crated: Call[] = [];
		const folders: string[] = [];
		const value: Deps = {
			root: stubs.root ?? root,
			env,
			print: (line) => lines.push(...line.split("\n")),
			async gate() {
				order.push("gate");
				return stubs.gate ? stubs.gate() : { ok: true, lines: [checkLine] };
			},
			async tracked() {
				order.push("tracked");
				return stubs.files ?? tracked;
			},
			async turbo(args, childEnv) {
				order.push("turbo");
				const call = { args, env: childEnv };
				calls.push(call);
				if (args[1] === "typecheck") {
					const dir = String(childEnv[TYPECHECK_MARKS]);
					const packages = args
						.filter((arg) => arg.startsWith("--filter=./"))
						.map((arg) => arg.slice("--filter=./".length));
					for (const [index, mark] of (stubs.marks ?? ownMarks)(packages).entries()) {
						const text = typeof mark === "string" ? mark : JSON.stringify(mark);
						writeFileSync(path.join(dir, `typecheck-${index}.json`), text);
					}
					return stubs.typecheck ?? 0;
				}
				const dir = String(childEnv.DRAFTYAK_TEST_COUNTS_DIR);
				for (const [index, written] of (stubs.write ?? unitReports)(call).entries()) {
					writeFileSync(path.join(dir, `r${index}.json`), JSON.stringify(written));
				}
				return stubs.code ?? 0;
			},
			async turboDry(args) {
				order.push("turboDry");
				calls.push({ args, env: {} });
				return stubs.dry ?? '{"tasks":[]}';
			},
			async biome(args) {
				order.push("biome");
				const at = String(args.find((arg) => arg.startsWith("--config-path=")) ?? "").slice(14);
				linted.push({ args, config: readFileSync(path.join(at, "biome.json"), "utf8") });
				const given = args.filter((arg) => arg !== "ci" && !arg.startsWith("--")).length;
				const count = stubs.checked === undefined ? given : stubs.checked;
				const summary =
					count === null ? "" : `Checked ${count} ${count === 1 ? "file" : "files"} in 1ms.\n`;
				return { code: stubs.biome ?? 0, output: `${summary}x-${word} lint output` };
			},
			async cargo(args, childEnv) {
				order.push("cargo");
				crated.push({ args, env: childEnv });
				return { code: 0, stdout: cargoOutput(2), stderr: "", ...stubs.cargo?.(args) };
			},
			marksDir() {
				order.push("marksDir");
				const dir = mkdtempSync(path.join(scratch, "marks-"));
				for (const [index, mark] of (stubs.seed ?? []).entries()) {
					writeFileSync(path.join(dir, `earlier-${index}.json`), JSON.stringify(mark));
				}
				folders.push(dir);
				return dir;
			},
		};
		const runs = () =>
			calls.filter(
				(call) =>
					(call.args[1] === "test" || call.args[1] === "test:heavy") &&
					!call.args.includes("--dry=json"),
			);
		return { value, lines, calls, order, runs, linted, crated, folders };
	}
	const on = { [RESERVED_TESTS]: "1", PATH: "x" };

	it("typechecks reserved-only packages, runs the unit tier of each package holding reserved unit files opted in, then proves it", async () => {
		const { value, lines, calls, runs, folders } = deps(on);
		expect(await main(["--tier", "unit"], value)).toBe(0);
		same(calls[0]?.args, [
			...["run", "typecheck", "build", `--filter=./${only}`, "--force", "--output-logs=none"],
			"--continue=dependencies-successful",
		]);
		same(
			runs().map(({ args }) => args),
			[
				[
					...["run", "test", "--filter=./pkgs/mixed", `--filter=./${only}`, "--force"],
					...["--output-logs=none", "--continue=dependencies-successful", "--", "--silent"],
				],
			],
		);
		expect(runs()[0]?.env[RESERVED_TESTS]).toBe("1");
		expect(path.isAbsolute(String(runs()[0]?.env.DRAFTYAK_TEST_COUNTS_DIR))).toBe(true);
		expect([folders.length, calls[0]?.env[TYPECHECK_MARKS] === folders[0]]).toEqual([1, true]);
		same(lines[0], checkLine);
		same(lines.at(-1), "reserved proof: proven: unit 3/3; typecheck marks 1/1");
		expect(PROVEN.test(lines.at(-1) ?? "")).toBe(true);
		same(finals(lines), [lines.at(-1)]);
		expect(named(lines)).toBe(0);
	});

	it("fails on reserved modules outside spikes/ that import spike code, naming them only with --names", async () => {
		const at = checkout();
		const config = `${only}/vitest.config.ts`;
		writeFileSync(
			path.join(at, config),
			'import { reservedSpikeOff } from "../../spikes/kit/off.ts";\n',
		);
		const files = [...tracked, config];
		const problem = (lines: readonly string[]): string[] =>
			lines.filter((line) => line.includes("of packages outside spikes/ import spike code"));
		const plain = deps(on, { files, root: at });
		expect(await main(["--tier", "unit"], plain.value)).toBe(1);
		same(problem(plain.lines), [
			"reserved proof: problem: unit: 1 reserved file(s) of packages outside spikes/ import spike code or can't be read; only a package in spikes/ may import it, the kit's off.ts included (--names lists them)",
		]);
		expect(named(plain.lines)).toBe(0);
		const names = deps(on, { files, root: at });
		expect(await main(["--tier", "unit", "--names"], names.value)).toBe(1);
		expect(problem(names.lines).filter((line) => line.endsWith(`: ${config}`))).toHaveLength(1);
		// A module the proof can't read counts too.
		const gone = deps(on, { files: [...tracked, `${only}/src/gone.ts`] });
		expect(await main(["--tier", "unit"], gone.value)).toBe(1);
		expect(problem(gone.lines)).toHaveLength(1);
		// The heavy tier alone leaves the check to the unit tier.
		const heavy = deps(on, { files, root: at, write: heavyReports });
		expect(await main(["--tier", "heavy"], heavy.value)).toBe(0);
		expect(problem(heavy.lines)).toEqual([]);
	});

	it("fails on a reserved package's manifest that breaks a rule default runs check without it, naming it only with --names", async () => {
		const scripts = { test: kit, typecheck: `${kit} --typecheck` };
		const at = checkout(undefined, {
			[only]: { private: true, scripts, dependencies: { zod: "^4.0.0" } },
		});
		const problem = (lines: readonly string[]): string[] =>
			lines.filter((line) => line.includes("reserved packages' manifests"));
		const plain = deps(on, { root: at });
		expect(await main(["--tier", "unit"], plain.value)).toBe(1);
		same(problem(plain.lines), [
			"reserved proof: problem: unit: reserved packages' manifests: 1 dependency spec(s) aren't exact, 1 package name(s) hold no reserved word or, in spikes/, aren't the folder's (--names lists them)",
		]);
		expect(named(plain.lines)).toBe(0);
		const names = deps(on, { root: at });
		expect(await main(["--tier", "unit", "--names"], names.value)).toBe(1);
		const listed = problem(names.lines).filter((line) => line.endsWith(`: ${only}/package.json`));
		expect(listed).toHaveLength(1);
		// The heavy tier alone leaves the check to the unit tier.
		const heavy = deps(on, { root: at, write: heavyReports });
		expect(await main(["--tier", "heavy"], heavy.value)).toBe(0);
		expect(problem(heavy.lines)).toEqual([]);
	});

	it("gives the marks folder to the typecheck call alone, whatever the caller's env held", async () => {
		const held = {
			...on,
			[TYPECHECK_MARKS]: path.join(scratch, "held"),
			draftyak_typecheck_marks: "x",
		};
		const { value, calls, runs, folders } = deps(held);
		expect(await main(["--tier", "unit"], value)).toBe(0);
		expect([calls[0]?.args[1], calls[0]?.env[TYPECHECK_MARKS] === folders[0]]).toEqual([
			"typecheck",
			true,
		]);
		expect(calls[0]?.env.draftyak_typecheck_marks).toBeUndefined();
		expect(runs().map(({ env }) => [env[TYPECHECK_MARKS], env.draftyak_typecheck_marks])).toEqual([
			[undefined, undefined],
		]);
	});

	it("fails unless each reserved-only package wrote exactly one typecheck mark, with exit 0", async () => {
		const problem =
			"reserved proof: problem: unit: 1 reserved-only package(s) wrote no typecheck mark with exit 0";
		const cases: [string, NonNullable<Stubs["marks"]>][] = [
			["no mark", () => []],
			[
				"a failing tsc",
				(packages) => packages.map((dir) => ({ version: 1, package: dir, code: 2 })),
			],
			["two runs", (packages) => [...ownMarks(packages), ...ownMarks(packages)]],
			["another package's mark", () => [{ version: 1, package: "pkgs/mixed", code: 0 }]],
			["an unreadable mark beside it", (packages) => [...ownMarks(packages), "{"]],
			[
				"another version",
				(packages) => packages.map((dir) => ({ version: 2, package: dir, code: 0 })),
			],
		];
		for (const [label, marks] of cases) {
			const { value, lines } = deps(on, { marks });
			expect([label, await main(["--tier", "unit"], value)]).toEqual([label, 1]);
			expect([label, lines.filter((line) => line === problem).length]).toEqual([label, 1]);
			expect([label, lines.at(-1)]).toEqual([label, "reserved proof: not proven: 1 problem(s)"]);
		}
	});

	it("counts no mark from a marks folder that held something before the typecheck call", async () => {
		const seed = [{ version: 1, package: only, code: 0 }];
		const earlier = deps(on, { seed, marks: () => [] });
		expect(await main(["--tier", "unit"], earlier.value)).toBe(1);
		same(
			earlier.lines.at(-2),
			"reserved proof: problem: unit: 1 reserved-only package(s) wrote no typecheck mark with exit 0",
		);
		const empty = deps(on, { seed: [], marks: ownMarks });
		expect(await main(["--tier", "unit"], empty.value)).toBe(0);
	});

	it("fails a reserved-only package without a typecheck script", async () => {
		const at = checkout(undefined, {
			[only]: { ...inert, scripts: { test: kit, "test:heavy": `${kit} --heavy` } },
		});
		const { value, lines } = deps(on, { root: at, marks: () => [] });
		expect(await main(["--tier", "unit"], value)).toBe(1);
		const problem =
			"reserved proof: problem: unit: 1 reserved-only package(s) have no typecheck script";
		expect(lines.filter((line) => line === problem)).toHaveLength(1);
	});

	it("fails when the reserved-only packages' typecheck or build fails", async () => {
		const { value, lines } = deps(on, { typecheck: 2 });
		expect(await main(["--tier", "unit"], value)).toBe(1);
		expect(
			lines.some((line) =>
				line.includes("typecheck and build of the reserved-only packages exited 2"),
			),
		).toBe(true);
	});

	it("names files, and lets turbo print a failing task's log, only when --names asks", async () => {
		const { value, lines, calls, runs } = deps(on);
		expect(await main(["--tier", "unit", "--names"], value)).toBe(0);
		expect(named(lines)).toBe(3);
		same(calls[0]?.args.slice(4), [
			...["--force", "--output-logs=errors-only", "--log-prefix=task"],
			"--continue=dependencies-successful",
		]);
		same(runs()[0]?.args.slice(4), [
			...["--force", "--output-logs=errors-only", "--log-prefix=task"],
			...["--continue=dependencies-successful", "--", "--silent"],
		]);
	});

	it("runs turbo forced and serial for heavy, with no task output unless --names asks", () => {
		expect(tierArgs("unit", ["pkgs/a", "pkgs/b"], false)).toEqual([
			...["run", "test", "--filter=./pkgs/a", "--filter=./pkgs/b", "--force", "--output-logs=none"],
			...["--continue=dependencies-successful", "--", "--silent"],
		]);
		expect(tierArgs("heavy", ["pkgs/a"], false)).toEqual([
			...["run", "test:heavy", "--filter=./pkgs/a", "--force", "--output-logs=none"],
			...["--continue=dependencies-successful", "--concurrency=1", "--", "--silent"],
		]);
		expect(tierArgs("heavy", ["pkgs/a"], true)).toEqual([
			...["run", "test:heavy", "--filter=./pkgs/a", "--force", "--output-logs=errors-only"],
			...["--log-prefix=task", "--continue=dependencies-successful", "--concurrency=1"],
			...["--", "--silent"],
		]);
		expect(typecheckArgs(["pkgs/a"], false)).toEqual([
			...["run", "typecheck", "build", "--filter=./pkgs/a", "--force", "--output-logs=none"],
			"--continue=dependencies-successful",
		]);
		expect(typecheckArgs(["pkgs/a", "pkgs/b"], true)).toEqual([
			...["run", "typecheck", "build", "--filter=./pkgs/a", "--filter=./pkgs/b", "--force"],
			...["--output-logs=errors-only", "--log-prefix=task", "--continue=dependencies-successful"],
		]);
	});

	it("checks the gate's result once, before any other call, and stops on a failed one", async () => {
		const g1 =
			"reserved tripwire: 1 path(s) name a reserved word outside the allowed reserved roots, or spell it in upper case";
		const stop = START_STOP_LINE;
		const failed = deps(on, { gate: async () => ({ ok: false, lines: [g1, stop] }) });
		expect(await main(["--tier", "unit", "--tier", "heavy"], failed.value)).toBe(1);
		expect([failed.order, failed.calls.length, failed.folders.length]).toEqual([["gate"], 0, 0]);
		same(failed.lines, [g1, stop, stopped]);
		same(finals(failed.lines), [stopped]);
		const passed = deps(on);
		expect(await main(["--tier", "unit"], passed.value)).toBe(0);
		expect(passed.order.slice(0, 2)).toEqual(["gate", "tracked"]);
		expect(passed.order.filter((name) => name === "gate")).toEqual(["gate"]);
	});

	it("stops on a gate that throws, or that answers anything but ok", async () => {
		const answers = [
			async () => {
				throw new Error("gate");
			},
			async () => ({ ok: "yes", lines: [] }),
			async () => ({ lines: [] }),
		] as unknown as Deps["gate"][];
		for (const gate of answers) {
			const { value, order, lines } = deps(on, { gate });
			expect(await main(["--tier", "unit"], value)).toBe(1);
			expect(order).toEqual(["gate"]);
			same(lines, [stopped]);
		}
	});

	it("reads its arguments and the flag before it consults the gate", async () => {
		const cases: [string[], NodeJS.ProcessEnv, number][] = [
			[["--tier", "unit"], {}, 1],
			[["--tier", "unit"], { [RESERVED_TESTS]: "true" }, 1],
			[["--tier", "x"], on, 2],
			[["--tier", "live"], on, 2],
			[["--bogus"], on, 2],
			[["--tier", "unit", "--within", "pkgs", "--filter", "x"], on, 2],
		];
		for (const [argv, env, code] of cases) {
			const { value, order } = deps(env, { gate: async () => ({ ok: false, lines: [] }) });
			expect([argv, await main(argv, value), order]).toEqual([argv, code, []]);
		}
	});

	it("refuses the live and device tiers and an unknown or missing tier", async () => {
		const owner = "reserved proof: live and device tiers run only in owner sessions, never here";
		for (const argv of [
			["--tier", "live"],
			["--tier", "device"],
			["--tier", "unit", "--tier", "live"],
		]) {
			const { value, calls, lines } = deps(on);
			expect(await main(argv, value)).toBe(2);
			expect([calls.length, lines]).toEqual([0, [owner]]);
		}
		for (const argv of [["--tier", "x"], []]) {
			const { value, calls } = deps(on);
			expect(await main(argv, value)).toBe(2);
			expect(calls.length).toBe(0);
		}
	});

	// Names every object has through its prototype: none is a tier of the proof's own.
	const inherited = ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"];

	it("refuses a tier name every object has, printing the usage and running nothing (exit 2)", async () => {
		const usage = deps(on);
		expect(await main(["--tier", "x"], usage.value)).toBe(2);
		for (const tier of inherited) {
			const { value, order, lines } = deps(on);
			const code = await main(["--tier", "unit", "--tier", tier], value);
			expect([tier, code, order, lines]).toEqual([tier, 2, [], usage.lines]);
		}
	});

	it("takes a tier name every object has once any name an object holds counts", async () => {
		const copied = mutatedLibrary(scratch, [
			{
				file: "tools/verify/lib/proof.ts",
				from: "requested.every((tier) => Object.hasOwn(tasks, tier))",
				to: "requested.every((tier) => tier in tasks)",
			},
		]);
		const copy = (await import(
			copied("tools/verify/lib/proof.ts")
		)) as typeof import("../lib/proof.ts");
		// Past the usage check: the run goes on, or throws on a tier it has no task for.
		for (const tier of inherited) {
			const { value, order } = deps(on);
			const code = await copy.main(["--tier", tier], value).catch(() => "threw");
			expect([tier, code === 2, order.includes("gate")]).toEqual([tier, false, true]);
		}
	});

	it("ignores counts from runs rooted elsewhere, such as a test's own child Vitest", async () => {
		const stray = report("C:/elsewhere", [counts(rows[0]?.file ?? "", 99)], { reason: "failed" });
		const { value } = deps(on, { write: () => [...unitReports(), stray] });
		expect(await main(["--tier", "unit"], value)).toBe(0);
	});

	// The tier's reports, and one more .json file in the counts folder that isn't a count report.
	const withUnreadable = (): readonly CountsReport[] => [
		...unitReports(),
		{ version: 2 } as unknown as CountsReport,
	];
	const outcome =
		"reserved proof: problem: unit: a run ended with failed tests or unhandled errors";

	it("fails the tier's outcome when a count report beside the others can't be read", async () => {
		const { value, lines } = deps(on, { write: withUnreadable });
		expect(await main(["--tier", "unit"], value)).toBe(1);
		expect(lines.filter((line) => line === outcome)).toEqual([outcome]);
	});

	it("proves a run that left an unreadable count report once the guard is left out", async () => {
		const copied = mutatedLibrary(scratch, [
			{
				file: "tools/verify/lib/proof.ts",
				from: "reports: [...own, ...cargo.run.reports, ...(unreadable > 0 ? [broken(tier)] : [])],",
				to: "reports: own,",
			},
		]);
		const copy = (await import(
			copied("tools/verify/lib/proof.ts")
		)) as typeof import("../lib/proof.ts");
		const { value, lines } = deps(on, { write: withUnreadable });
		expect(await copy.main(["--tier", "unit"], value)).toBe(0);
		expect(lines.filter((line) => line === outcome)).toEqual([]);
	});

	it("fails when the tier run exits non-zero, or writes nothing", async () => {
		expect(await main(["--tier", "unit"], deps(on, { code: 1 }).value)).toBe(1);
		expect(await main(["--tier", "unit"], deps(on, { write: () => [] }).value)).toBe(1);
	});

	it("prints a tier without inventory rows as 0/0, never a proven line without counts", async () => {
		// No reserved unit test file and no unit row: the reserved-only package still typechecks.
		const files = tracked.filter((file) => testTier(file) !== "unit" || !reservedWord.test(file));
		const heavyAndLive = rows.filter((row) => row.tier !== "unit");
		const unitless = deps(on, {
			files,
			root: checkout({ files: heavyAndLive }),
			write: () => [report(only, [])],
		});
		expect(await main(["--tier", "unit"], unitless.value)).toBe(0);
		same(unitless.lines.at(-1), "reserved proof: proven: unit 0/0; typecheck marks 1/1");
		expect(PROVEN.test(unitless.lines.at(-1) ?? "")).toBe(true);
		// No heavy test file and no heavy row: the heavy tier still runs and is counted.
		const heavyless = deps(on, {
			files: tracked.filter((file) => !file.endsWith(".heavy.test.ts")),
			root: checkout({ files: rows.filter((row) => row.tier !== "heavy") }),
			write: (call) =>
				call.args[1] === "test" ? unitReports() : [report(only, [], { tier: "heavy" })],
		});
		expect(await main(["--tier", "heavy", "--tier", "unit"], heavyless.value)).toBe(0);
		same(
			heavyless.lines.at(-1),
			"reserved proof: proven: unit 3/3, heavy 0/0; typecheck marks 1/1",
		);
		expect(PROVEN.test(heavyless.lines.at(-1) ?? "")).toBe(true);
		same(finals(heavyless.lines), [heavyless.lines.at(-1)]);
	});

	it("proves the unit tier with the heavy tier, and never proves without the unit tier", async () => {
		const both = deps(on, {
			write: (call) => (call.args[1] === "test" ? unitReports() : heavyReports()),
		});
		expect(await main(["--tier", "unit", "--tier", "heavy"], both.value)).toBe(0);
		same(both.lines.at(-1), "reserved proof: proven: unit 3/3, heavy 1/1; typecheck marks 1/1");
		expect(PROVEN.test(both.lines.at(-1) ?? "")).toBe(true);
		const heavy = deps(on, { write: heavyReports });
		expect(await main(["--tier", "heavy"], heavy.value)).toBe(0);
		same(heavy.lines.at(-1), "reserved proof: partial: heavy 1/1");
	});

	it("runs only the packages under --within, read without a leading ./, and prints partial", async () => {
		const { value, runs, lines } = deps(on, { write: () => unitReports().slice(1) });
		expect(await main(["--tier", "unit", "--within", "./pkgs/mixed/"], value)).toBe(0);
		same(
			runs().map(({ args }) => args),
			[tierArgs("unit", ["pkgs/mixed"], false)],
		);
		same(lines.at(-1), "reserved proof: partial: unit 1/3; typecheck marks 0/0");
		same(finals(lines), [lines.at(-1)]);
		// A --within that takes in every package still checks only what it selected: never proven.
		const all = deps(on);
		expect(await main(["--tier", "unit", "--within", "pkgs"], all.value)).toBe(0);
		same(all.lines.at(-1), "reserved proof: partial: unit 3/3; typecheck marks 1/1");
	});

	it("refuses a --within value that names no tracked file or folder, case included", async () => {
		for (const within of ["pkgs/other", "Pkgs/mixed", "pkgs/mix", ""]) {
			const { value, calls, lines } = deps(on);
			expect(await main(["--tier", "unit", "--within", within], value)).toBe(2);
			expect(calls.length).toBe(0);
			expect(named(lines)).toBe(0);
		}
	});

	it("proves the packages a turbo filter selects, as turbo's dry run resolves them, as partial", async () => {
		const dry = JSON.stringify({
			tasks: [
				{ task: "test:heavy", directory: only.replaceAll("/", "\\") },
				{ task: "build", directory: "pkgs\\mixed" },
			],
		});
		const { value, calls, runs, lines } = deps(on, { write: heavyReports, dry });
		expect(await main(["--tier", "heavy", "--filter", "...{./pkgs/mixed}"], value)).toBe(0);
		same(calls[0]?.args, ["run", "test:heavy", "--filter=...{./pkgs/mixed}", "--dry=json"]);
		same(
			runs().map(({ args }) => args),
			[tierArgs("heavy", [only], false)],
		);
		same(filteredDirs(dry, "test:heavy"), new Set([only]));
		same(lines.at(-1), "reserved proof: partial: heavy 1/1");
		const none = deps(on, { write: heavyReports, dry: '{"tasks":[]}' });
		expect(await main(["--tier", "heavy", "--filter", "./pkgs/mixed"], none.value)).toBe(0);
		expect(none.runs().length).toBe(0);
		same(none.lines.at(-1), "reserved proof: partial: heavy 0/1");
		const both = deps(on);
		expect(await main(["--tier", "heavy", "--filter", "x", "--within", "pkgs"], both.value)).toBe(
			2,
		);
	});

	// Before the flag check too: with the flag unset, a refused value still exits 2, not 1.
	it("refuses a --filter value outside the launcher's filter grammar before anything runs (exit 2)", async () => {
		const mixed = deps(on);
		const both = ["--tier", "heavy", "--within", "pkgs", "--filter", "x"];
		expect(await main(both, mixed.value)).toBe(2);
		const usage = mixed.lines.slice(1);
		const problem = (count: number): string =>
			`reserved proof: ${count} --filter value(s) aren't a filter this proof passes to turbo`;
		for (const filter of ["[HEAD^]", "./a/../b", ".\\spikes\\x", "/x", ""]) {
			for (const env of [on, {}]) {
				const { value, order, lines } = deps(env);
				const code = await main(["--tier", "heavy", "--filter", filter], value);
				expect([filter, code, order, lines]).toEqual([filter, 2, [], [problem(1), ...usage]]);
				expect(lines.filter((line) => filter !== "" && line.includes(filter))).toEqual([]);
			}
		}
		const some = deps(on);
		const argv = ["--tier", "heavy", "--filter=[HEAD^]", "--filter=./spikes/*", "--filter=/x"];
		expect([await main(argv, some.value), some.order, some.lines[0]]).toEqual([2, [], problem(2)]);
	});

	it("passes the filters CI and verify give", async () => {
		const given: [string[], string[]][] = [
			[["--filter=./spikes/s05-desktop"], ["--filter=./spikes/s05-desktop"]],
			[
				["--filter", "./spikes/*", "--filter", "./tools/*"],
				["--filter=./spikes/*", "--filter=./tools/*"],
			],
		];
		for (const [args, filters] of given) {
			const { value, calls } = deps(on);
			expect([args, await main(["--tier", "heavy", ...args], value)]).toEqual([args, 0]);
			expect([args, calls[0]?.args]).toEqual([
				args,
				["run", "test:heavy", ...filters, "--dry=json"],
			]);
		}
	});

	it("hands turbo a git range once the filter check is left out", async () => {
		const copied = mutatedLibrary(scratch, [
			{ file: "tools/verify/lib/proof.ts", from: "if (unfit.length > 0) {", to: "if (false) {" },
		]);
		const copy = (await import(
			copied("tools/verify/lib/proof.ts")
		)) as typeof import("../lib/proof.ts");
		const { value, calls } = deps(on);
		expect(await copy.main(["--tier", "heavy", "--filter", "[HEAD^]"], value)).toBe(0);
		expect(calls[0]?.args).toEqual(["run", "test:heavy", "--filter=[HEAD^]", "--dry=json"]);
	});

	// A turbo dry run whose test:heavy tasks sit in `dirs`.
	const heavyDry = (dirs: readonly string[]): string =>
		JSON.stringify({ tasks: dirs.map((directory) => ({ task: "test:heavy", directory })) });
	const bothTiers = (call: Call): readonly CountsReport[] =>
		call.args[1] === "test" ? unitReports() : heavyReports();

	it("never proves a narrowed run: --within, --filter and a run that selects nothing are partial", async () => {
		const cases: [string[], Stubs, string][] = [
			[
				["--tier", "unit", "--within", "pkgs/mixed"],
				{ write: () => unitReports().slice(1) },
				"reserved proof: partial: unit 1/3; typecheck marks 0/0",
			],
			[
				["--tier", "unit", "--within", "pkgs"],
				{},
				"reserved proof: partial: unit 3/3; typecheck marks 1/1",
			],
			[
				["--tier", "unit", "--within", "package.json"],
				{},
				"reserved proof: partial: unit 0/3; typecheck marks 0/0",
			],
			[
				["--tier", "heavy", "--filter", "./pkgs/*"],
				{ write: heavyReports, dry: heavyDry([only]) },
				"reserved proof: partial: heavy 1/1",
			],
			[
				["--tier", "unit", "--tier", "heavy", "--filter", "./pkgs/mixed"],
				{ write: bothTiers, dry: heavyDry([]) },
				"reserved proof: partial: unit 0/3, heavy 0/1; typecheck marks 0/0",
			],
		];
		for (const [argv, stubs, last] of cases) {
			const { value, lines } = deps(on, stubs);
			expect([argv, await main(argv, value)]).toEqual([argv, 0]);
			expect([argv, lines.at(-1)]).toEqual([argv, last]);
			expect([argv, lines.filter((line) => /proven:/.test(line))]).toEqual([argv, []]);
			same(finals(lines), [last]);
		}
	});

	it("fails a narrowed --complete run that leaves a row of its tiers unchecked or selects no package", async () => {
		const unchecked = (tier: string, count: number): string =>
			`reserved proof: problem: ${tier}: ${count} inventory row(s) of the tier went unchecked in a --complete run`;
		const none = (tier: string): string =>
			`reserved proof: problem: ${tier}: a --complete run selected no package holding reserved files`;
		const cases: [string[], Stubs, string[]][] = [
			[
				["--tier", "unit", "--within", "pkgs/mixed", "--complete"],
				{ write: () => unitReports().slice(1) },
				[unchecked("unit", 2)],
			],
			[
				["--tier", "unit", "--within", "package.json", "--complete"],
				{},
				[none("unit"), unchecked("unit", 3)],
			],
			[
				["--tier", "heavy", "--filter", "./pkgs/mixed", "--complete"],
				{ write: heavyReports, dry: heavyDry([]) },
				[none("heavy"), unchecked("heavy", 1)],
			],
		];
		for (const [argv, stubs, problems] of cases) {
			const { value, lines } = deps(on, stubs);
			expect([argv, await main(argv, value)]).toEqual([argv, 1]);
			expect([argv, lines.filter((line) => line.includes(" problem: "))]).toEqual([argv, problems]);
			const last = `reserved proof: not proven: ${problems.length} problem(s)`;
			same(finals(lines), [last]);
		}
	});

	it("pins the three verdicts: proven needs an unfiltered unit run, complete a --complete run that checked every row", async () => {
		const cases: [string[], Stubs, string][] = [
			[["--tier", "unit"], {}, "reserved proof: proven: unit 3/3; typecheck marks 1/1"],
			[
				["--tier", "unit", "--complete"],
				{},
				"reserved proof: proven: unit 3/3; typecheck marks 1/1",
			],
			[
				["--tier", "unit", "--tier", "heavy", "--complete"],
				{ write: bothTiers },
				"reserved proof: proven: unit 3/3, heavy 1/1; typecheck marks 1/1",
			],
			[["--tier", "heavy"], { write: heavyReports }, "reserved proof: partial: heavy 1/1"],
			[
				["--tier", "heavy", "--complete"],
				{ write: heavyReports },
				"reserved proof: complete: heavy 1/1",
			],
			[
				["--tier", "unit", "--within", "pkgs", "--complete"],
				{},
				"reserved proof: complete: unit 3/3; typecheck marks 1/1",
			],
			[
				["--tier", "heavy", "--filter", "./pkgs/*", "--complete"],
				{ write: heavyReports, dry: heavyDry([only]) },
				"reserved proof: complete: heavy 1/1",
			],
		];
		for (const [argv, stubs, last] of cases) {
			const { value, lines } = deps(on, stubs);
			expect([argv, await main(argv, value)]).toEqual([argv, 0]);
			expect([argv, lines.at(-1)]).toEqual([argv, last]);
			same(finals(lines), [last]);
			// Only a proven line is the one the tools accept.
			expect([argv, PROVEN.test(last)]).toEqual([argv, last.includes(" proven: ")]);
		}
	});

	const withCrate = { files: [...rows, ...crateRows] };
	const crateStubs = (cargo?: Stubs["cargo"]): Stubs => ({
		files: [...tracked, ...crateFiles],
		root: checkout(withCrate),
		...(cargo === undefined ? {} : { cargo }),
	});
	const crateCalls = [
		clippyArgs(crate),
		...crateTestCalls(crate, crateTests).map(({ args }) => args),
	];
	const problemsOf = (lines: readonly string[]): string[] =>
		lines
			.filter((line) => line.includes(" problem: "))
			.map((line) => line.slice("reserved proof: problem: ".length));

	it("has cargo lint a reserved crate and run its unit tests, doc tests and each test file, opted in, then proves its rows", async () => {
		const shared = {
			...on,
			[TYPECHECK_MARKS]: "held",
			CARGO_TARGET_DIR: scratch,
			CARGO_BUILD_BUILD_DIR: scratch,
		};
		const { value, lines, crated, runs, linted } = deps(shared, crateStubs());
		expect(await main(["--tier", "unit"], value)).toBe(0);
		same(
			crated.map(({ args }) => args),
			[
				["clippy", "--package", crateName, "--all-targets", "--locked", "--", "--deny", "warnings"],
				["test", "--package", crateName, "--locked", "--lib"],
				["test", "--package", crateName, "--locked", "--doc"],
				["test", "--package", crateName, "--locked", "--test", "one"],
				["test", "--package", crateName, "--locked", "--test", "two"],
			],
		);
		same(
			crated.map(({ args }) => args),
			crateCalls,
		);
		expect(crated.every(({ env }) => env[RESERVED_TESTS] === "1")).toBe(true);
		expect(crated.every(({ env }) => env[TYPECHECK_MARKS] === undefined)).toBe(true);
		expect(lines).toContain(
			"reserved proof: unit: 3 reserved test file(s); 2 package(s) holding reserved files, opted in, uncached",
		);
		const target = path.join(value.root, "crates", "target");
		for (const name of ["CARGO_TARGET_DIR", "CARGO_BUILD_BUILD_DIR"]) {
			expect(crated.map(({ env }) => env[name])).toEqual(crated.map(() => target));
		}
		// turbo and Biome never see it.
		expect(linted.flatMap(({ args }) => args).filter((arg) => arg.startsWith(crate))).toEqual([]);
		same(
			runs().map(({ args }) => args),
			[tierArgs("unit", ["pkgs/mixed", only], false)],
		);
		same(
			lines.filter((line) => line.includes("cargo")),
			[
				"reserved proof: unit: cargo clippy of a reserved crate exited 0, its tests 0; 2 of its 2 test file(s) gave counts",
			],
		);
		same(lines.at(-1), "reserved proof: proven: unit 5/5; typecheck marks 1/1");
		expect(named(lines)).toBe(0);
	});

	it("fails on a reserved crate whose lints or tests fail, or whose test file gives no counts or too few", async () => {
		const answers = (
			at: number,
			answer: Partial<Captured>,
		): ((args: readonly string[]) => Partial<Captured>) => {
			return (args) => (args.join(" ") === crateCalls[at]?.join(" ") ? answer : {});
		};
		const exited = "unit: the tier run exited 101";
		const missed = "unit: the tier run exited 1";
		const outcome = "unit: a run ended with failed tests or unhandled errors";
		const broken = { code: 101, stdout: cargoOutput(1, `test x_${word} ... FAILED`, 1) };
		const cases: [string, ReturnType<typeof answers>, string[]][] = [
			[
				"clippy",
				answers(0, { code: 101 }),
				["unit: cargo clippy over the reserved crates exited 101 (--names prints it)"],
			],
			["unit tests", answers(1, broken), [exited, outcome]],
			[
				"unit tests that end early",
				answers(1, { stdout: "\nrunning 1 test\n" }),
				[missed, outcome],
			],
			["an ignored unit test", answers(1, { stdout: cargoOutput(2, "", 0, 1) }), [missed, outcome]],
			["doc tests", answers(2, broken), [exited, outcome]],
			[
				"a test file",
				answers(4, broken),
				[
					exited,
					outcome,
					"row 7: a test failed or the file didn't load",
					"row 7: 1 passed, below its minimum 2",
				],
			],
			["a crash", answers(3, { code: 101, stdout: "" }), [exited, outcome, "row 6: never ran"]],
			["no result line", answers(3, { stdout: "" }), ["row 6: never ran"]],
			["two result lines", answers(3, { stdout: cargoOutput(2).repeat(2) }), ["row 6: never ran"]],
			["too few", answers(3, { stdout: cargoOutput(1) }), ["row 6: 1 passed, below its minimum 2"]],
			[
				"no tests",
				answers(4, { stdout: cargoOutput(0) }),
				["row 7: collected no tests", "row 7: 0 passed, below its minimum 2"],
			],
			[
				"an ignored test",
				answers(4, { stdout: cargoOutput(2, "", 0, 1) }),
				["row 7: 1 skipped or todo, above its maxSkipped 0"],
			],
		];
		for (const [what, cargo, problems] of cases) {
			const { value, lines } = deps(on, crateStubs(cargo));
			expect([what, await main(["--tier", "unit"], value)]).toEqual([what, 1]);
			expect([what, problemsOf(lines)]).toEqual([what, problems]);
			expect([what, named(lines)]).toEqual([what, 0]);
		}
	});

	it("prints a failing cargo call's output only when --names asks", async () => {
		const failing: Stubs["cargo"] = (args) =>
			args[0] === "clippy" ? { code: 101, stdout: "", stderr: `error: x-${word}\r\n  at y` } : {};
		const quiet = deps(on, crateStubs(failing));
		expect(await main(["--tier", "unit"], quiet.value)).toBe(1);
		expect(quiet.lines.some((line) => line.includes("at y"))).toBe(false);
		const loud = deps(on, crateStubs(failing));
		expect(await main(["--tier", "unit", "--names"], loud.value)).toBe(1);
		same(
			loud.lines.filter((line) => line.includes("error: ") || line.includes("at y")),
			[`error: x-${word}`, "  at y"],
		);
		// A failing test's name is in what cargo prints to stdout; a passing call's output stays out.
		const broken = { code: 101, stdout: cargoOutput(1, `test x_${word} ... FAILED`, 1) };
		const failed = deps(
			on,
			crateStubs((args) => (args.at(-1) === "two" ? broken : {})),
		);
		expect(await main(["--tier", "unit", "--names"], failed.value)).toBe(1);
		expect(failed.lines).toContain(`test x_${word} ... FAILED`);
		expect(failed.lines.filter((line) => line.startsWith("test result: "))).toHaveLength(1);
	});

	it("fails when cargo can't be started, naming nothing", async () => {
		const { value, lines } = deps(
			on,
			crateStubs(() => {
				throw new Error(`spawn cargo ENOENT ${crateName}`);
			}),
		);
		expect(await main(["--tier", "unit"], value)).toBe(1);
		same(problemsOf(lines), [
			"unit: cargo can't be started, so no reserved crate was linted or tested",
			"unit: 1 package(s) holding reserved files wrote no counts, so their suites never ran opted in",
			"row 6: never ran",
			"row 7: never ran",
		]);
		expect(named(lines)).toBe(0);
	});

	it("runs a reserved crate alone under --within its folder, and never in the heavy tier or for a filter", async () => {
		const alone = deps(on, crateStubs());
		expect(await main(["--tier", "unit", "--within", crate], alone.value)).toBe(0);
		same([alone.crated.length, alone.calls, alone.linted], [5, [], []]);
		same(alone.lines.at(-1), "reserved proof: partial: unit 2/5; typecheck marks 0/0");
		const heavy = deps(on, { ...crateStubs(), write: heavyReports });
		expect(await main(["--tier", "heavy"], heavy.value)).toBe(0);
		const dry = JSON.stringify({ tasks: [{ task: "test", directory: "pkgs/mixed" }] });
		const filtered = deps(on, { ...crateStubs(), dry });
		expect(await main(["--tier", "unit", "--filter", "./pkgs/mixed"], filtered.value)).toBe(0);
		same([heavy.crated, filtered.crated], [[], []]);
	});

	it("fails on a reserved file, test or not, that no workspace package holds", async () => {
		for (const loose of [`loose/x-${word}.test.ts`, `loose/x-${word}.json`]) {
			const files = [...tracked, loose];
			const inventory = {
				files: [
					...rows,
					...(loose.endsWith(".test.ts") ? [{ file: loose, tier: "unit", minPassed: 1 }] : []),
				],
			};
			const { value, lines } = deps(on, { files, root: checkout(inventory) });
			expect(await main(["--tier", "unit"], value)).toBe(1);
			expect(lines.filter((line) => line.includes("sit in no workspace package"))).toHaveLength(1);
			expect(named(lines)).toBe(0);
		}
	});

	// A test fixture's package.json and module inside a reserved-only package, listed and on disk.
	const fixture = `${only}/test/fixtures/app`;
	const nested = (): { files: string[]; root: string } => {
		const at = checkout(undefined, { [fixture]: { scripts: { test: "x" } } });
		writeFileSync(path.join(at, `${fixture}/x.ts`), "export {};\n");
		return { files: [...tracked, `${fixture}/package.json`, `${fixture}/x.ts`], root: at };
	};

	it("takes package folders from the workspace file, so a package.json nested in a package is none of its own", async () => {
		const { value, calls, runs } = deps(on, nested());
		expect(await main(["--tier", "unit"], value)).toBe(0);
		same(calls[0]?.args, typecheckArgs([only], false));
		same(
			runs().map(({ args }) => args),
			[tierArgs("unit", ["pkgs/mixed", only], false)],
		);
	});

	it("runs a package.json nested in a package as a package once the folders come from every manifest", async () => {
		const copied = mutatedLibrary(scratch, [
			{
				file: "tools/verify/lib/proof.ts",
				from: "packageDirs = new Set(workspacePackageDirs(deps.root));",
				to: 'packageDirs = new Set(tracked.filter((file) => path.posix.basename(file) === "package.json").map((file) => path.posix.dirname(file)));',
			},
		]);
		const copy = (await import(
			copied("tools/verify/lib/proof.ts")
		)) as typeof import("../lib/proof.ts");
		const { value, calls } = deps(on, nested());
		expect(await copy.main(["--tier", "unit"], value)).toBe(1);
		expect(calls[0]?.args.includes(`--filter=./${fixture}`)).toBe(true);
	});

	it("fails on an inventory with a rust key, or with any key but about and files", async () => {
		for (const [inventory, detail] of [
			[
				{ about: "x", files: rows, rust: [] },
				'has a "rust" key; Rust test files belong in "files"',
			],
			[{ files: rows, notes: "x" }, 'has keys other than "about" and "files"'],
		] as const) {
			const { value, lines } = deps(on, { root: checkout(inventory) });
			expect(await main(["--tier", "unit"], value)).toBe(1);
			const problem = `reserved proof: problem: ${INVENTORY}: ${detail}`;
			expect(lines.filter((line) => line === problem)).toHaveLength(1);
			same(finals(lines), [lines.at(-1)]);
		}
	});

	it("runs opted in every package holding reserved files, test files or not, and fails one that never ran", async () => {
		const files = [
			...tracked,
			"packages/protocol/package.json",
			`packages/protocol/vectors/x-${word}/a.json`,
			"pkgs/data/package.json",
			`pkgs/data/vectors/x-${word}.json`,
		];
		const at = checkout(undefined, {
			"packages/protocol": { scripts: { test: "vitest run" } },
			"pkgs/data": { scripts: { test: "vitest run" } },
		});
		const reports = () => [
			...unitReports(),
			report("packages/protocol", [counts("packages/protocol/test/v.test.ts", 5)]),
			report("pkgs/data", [counts("pkgs/data/test/v.test.ts", 2)]),
		];
		const ran = deps(on, { write: reports, files, root: at });
		expect(await main(["--tier", "unit"], ran.value)).toBe(0);
		same(
			ran.runs().map(({ args }) => args),
			[tierArgs("unit", ["packages/protocol", "pkgs/data", "pkgs/mixed", only], false)],
		);
		// A package whose suites never wrote counts never ran opted in.
		const silent = deps(on, { write: () => reports().slice(0, 3), files, root: at });
		expect(await main(["--tier", "unit"], silent.value)).toBe(1);
		expect(
			silent.lines.filter((line) =>
				line.includes("1 package(s) holding reserved files wrote no counts"),
			),
		).toHaveLength(1);
	});

	it("checks reserved-only packages' wiring, and lints their files with the reserved negations dropped", async () => {
		const at = checkout(undefined, { [only]: { ...inert, scripts: { typecheck: "tsc -b" } } });
		writeFileSync(
			path.join(at, "biome.json"),
			JSON.stringify({ files: { includes: ["**", ...biomeNegations] } }),
		);
		const { value, lines, linted } = deps(on, { root: at, biome: 1 });
		expect(await main(["--tier", "unit"], value)).toBe(1);
		expect(linted.length).toBe(1);
		expect(biomeNegations.some((glob) => linted[0]?.config.includes(glob))).toBe(false);
		// The reserved files of the packages under proof, the docs-free ones.
		expect(linted[0]?.args.filter((arg) => reservedWord.test(arg)).length).toBe(7);
		const problems = lines.filter((line) => line.includes("problem:"));
		expect(
			problems.some((line) =>
				line.includes(
					"1 script(s) aren't node <kit>/run.ts and plain arguments alone, or are install, prepare or pre/post scripts",
				),
			),
		).toBe(true);
		expect(
			problems.some((line) =>
				line.includes("lint and format check of the reserved files exited 1"),
			),
		).toBe(true);
		// Biome's code frames name no path, so its output is printed only with --names.
		expect(named(lines)).toBe(0);
		const names = deps(on, { root: at, biome: 1 });
		expect(await main(["--tier", "unit", "--names"], names.value)).toBe(1);
		expect(names.lines.some((line) => line.includes("lint output"))).toBe(true);
	});

	const lintConfig =
		"reserved proof: problem: unit: biome.json can't be read as JSON or extends another config, so the reserved files went unlinted";
	const unchecked =
		"reserved proof: problem: unit: the lint and format check of the reserved files checked no file (--names prints its output)";
	// A checkout whose biome.json is missing (null) or holds `text`.
	const biomeless = (text: string | null): string => {
		const at = checkout();
		if (text === null) rmSync(path.join(at, "biome.json"));
		else writeFileSync(path.join(at, "biome.json"), text);
		return at;
	};

	it("fails the reserved lint when biome.json can't be read or parsed, running no Biome", async () => {
		for (const text of [null, "{", ""]) {
			const { value, lines, linted } = deps(on, { root: biomeless(text) });
			expect([text, await main(["--tier", "unit"], value)]).toEqual([text, 1]);
			expect([text, linted.length, lines.filter((line) => line === lintConfig)]).toEqual([
				text,
				0,
				[lintConfig],
			]);
		}
	});

	it("fails the reserved lint when biome.json extends another config, running no Biome", async () => {
		const text = JSON.stringify({ extends: ["./base.json"], files: { includes: ["**"] } });
		const { value, lines, linted } = deps(on, { root: biomeless(text) });
		expect(await main(["--tier", "unit"], value)).toBe(1);
		expect([linted.length, lines.filter((line) => line === lintConfig)]).toEqual([0, [lintConfig]]);
	});

	it("fails the reserved lint when Biome checked no file or gave no count, and proves it with one", async () => {
		for (const checked of [0, null]) {
			const { value, lines } = deps(on, { checked });
			expect([checked, await main(["--tier", "unit"], value)]).toEqual([checked, 1]);
			expect([checked, lines.filter((line) => line === unchecked)]).toEqual([checked, [unchecked]]);
			expect(lines.some((line) => line.includes("lint output"))).toBe(false);
			const names = deps(on, { checked });
			expect(await main(["--tier", "unit", "--names"], names.value)).toBe(1);
			expect(names.lines.some((line) => line.includes("lint output"))).toBe(true);
		}
		const one = deps(on, { checked: 1 });
		expect(await main(["--tier", "unit"], one.value)).toBe(0);
		expect(
			one.lines.filter((line) =>
				/^reserved proof: unit: lint and format check of 7 reserved file\(s\) exited 0; Biome checked 1 file\(s\)$/.test(
					line,
				),
			),
		).toHaveLength(1);
	});

	it("proves a run whose lint read no config or checked no file once those checks are left out", async () => {
		const copied = mutatedLibrary(scratch, [
			{
				file: "tools/verify/lib/proof.ts",
				from: 'if (lintable.length > 0 && config === null) problems.push({ kind: "lint-config" });',
				to: "",
			},
			{
				file: "tools/verify/lib/proof.ts",
				from: 'else if (checked === null || checked === 0) problems.push({ kind: "lint-unchecked" });',
				to: "",
			},
		]);
		const copy = (await import(
			copied("tools/verify/lib/proof.ts")
		)) as typeof import("../lib/proof.ts");
		for (const text of [null, "{"]) {
			const { value } = deps(on, { root: biomeless(text) });
			expect([text, await copy.main(["--tier", "unit"], value)]).toEqual([text, 0]);
		}
		for (const checked of [0, null]) {
			const { value } = deps(on, { checked });
			expect([checked, await copy.main(["--tier", "unit"], value)]).toEqual([checked, 0]);
		}
	});

	// Biome itself, run in the checkout `at` as the proof runs it in its own.
	const biomeIn =
		(at: string): Deps["biome"] =>
		async (args) => {
			const result = await capture(
				{ command: resolveBiome(repo), args },
				{ cwd: at, env: { ...process.env, NO_COLOR: "1" } },
			);
			return { code: result.code, output: `${result.stdout}${result.stderr}` };
		};
	// A checkout whose reserved files Biome passes, with `biome` as its biome.json, a plugin that
	// refuses setTimeout beside it, and `files` written over them.
	const linting = (biome: unknown, files: Readonly<Record<string, string>> = {}): string => {
		const at = checkout();
		const write = (file: string, text: string): void => {
			mkdirSync(path.dirname(path.join(at, file)), { recursive: true });
			writeFileSync(path.join(at, file), text);
		};
		for (const file of tracked.filter((name) => reservedWord.test(name))) {
			const manifest = manifests[path.posix.dirname(file)];
			write(
				file,
				file.endsWith(".json")
					? `${JSON.stringify(manifest, null, "\t")}\n`
					: "export const a = 1;\n",
			);
		}
		const plugin =
			'language js\n\n`setTimeout` as $hit where {\n\tregister_diagnostic(span=$hit, message="no timers", severity="error")\n}\n';
		write("security/no-timers.grit", plugin);
		write("biome.json", JSON.stringify(biome));
		for (const [file, text] of Object.entries(files)) write(file, text);
		return at;
	};
	const pluginConfig = {
		files: { includes: ["**", ...biomeNegations] },
		overrides: [{ includes: ["pkgs/**"], plugins: ["./security/no-timers.grit"] }],
	};
	const timer = { [`${only}/test/helper.ts`]: "export const wait = setTimeout;\n" };
	const leftOut = {
		files: { includes: ["**", "!pkgs/mixed/test", ...biomeNegations] },
	};
	const unformatted = { [`pkgs/mixed/test/x-${word}.test.ts`]: "let  z = 1\n" };
	// The proof's exit code and its lint line, with Biome run in the checkout.
	const lintedBy = async (
		run: typeof main,
		at: string,
	): Promise<readonly [number, readonly string[]]> => {
		const { value, lines } = deps(on, { root: at });
		const code = await run(["--tier", "unit"], { ...value, biome: biomeIn(at) });
		return [code, lines.filter((line) => line.includes("unit: lint and format check of"))];
	};
	const lintLine = (code: number, checked: number): string =>
		`reserved proof: unit: lint and format check of 7 reserved file(s) exited ${code}; Biome checked ${checked} file(s)`;

	it("lints reserved files under a plugin that biome.json names by a path relative to the checkout", async () => {
		expect(await lintedBy(main, linting(pluginConfig))).toEqual([0, [lintLine(0, 7)]]);
	});

	it("fails the reserved lint on a file that an override's plugin refuses", async () => {
		const [code, lines] = await lintedBy(main, linting(pluginConfig, timer));
		expect([code, lines]).toEqual([1, [lintLine(1, 7)]]);
	});

	it("leaves out of the reserved lint a file that a negation rooted at the checkout leaves out", async () => {
		expect(await lintedBy(main, linting(leftOut, unformatted))).toEqual([0, [lintLine(0, 6)]]);
	});

	it("fails at Biome's plugin loading once the plugin paths stay relative", async () => {
		const copied = mutatedLibrary(scratch, [
			{
				file: "tools/verify/lib/proof.ts",
				from: 'typeof file === "string" && !path.isAbsolute(file) ? slashed(path.resolve(root, file)) : file',
				to: "file",
			},
		]);
		const copy = (await import(
			copied("tools/verify/lib/proof.ts")
		)) as typeof import("../lib/proof.ts");
		const at = linting(pluginConfig);
		const [code, lines] = await lintedBy(copy.main, at);
		expect(code).toBe(1);
		expect(lines.map((line) => line.replace(/checked .*$/, "checked"))).toEqual([
			"reserved proof: unit: lint and format check of 7 reserved file(s) exited 1; Biome checked",
		]);
		// Biome's own words, which only --names prints.
		const named = deps(on, { root: at });
		const value = { ...named.value, biome: biomeIn(at) };
		expect(await copy.main(["--tier", "unit", "--names"], value)).toBe(1);
		expect(named.lines.some((line) => line.includes("during loading of plugins"))).toBe(true);
	});

	it("passes a file an override's plugin refuses, and lints one a rooted negation leaves out, once only the plugin paths are rewritten", async () => {
		const copied = mutatedLibrary(scratch, [
			{
				file: "tools/verify/lib/proof.ts",
				from: 'if (typeof glob !== "string") return glob;',
				to: "return glob;",
			},
		]);
		const copy = (await import(
			copied("tools/verify/lib/proof.ts")
		)) as typeof import("../lib/proof.ts");
		expect(await lintedBy(copy.main, linting(pluginConfig, timer))).toEqual([0, [lintLine(0, 7)]]);
		expect(await lintedBy(copy.main, linting(leftOut, unformatted))).toEqual([1, [lintLine(1, 7)]]);
	});

	it("removes the marks, lint config and counts folders it made once read, also when a tool throws", async () => {
		const at = checkout();
		writeFileSync(path.join(at, "biome.json"), JSON.stringify({ files: { includes: ["**"] } }));
		const configOf = (args: readonly string[]): string =>
			String(args.find((arg) => arg.startsWith("--config-path=")) ?? "").slice(14);
		const write = (call: Call): readonly CountsReport[] =>
			call.args[1] === "test" ? unitReports() : heavyReports();
		const both = deps(on, { root: at, write });
		expect(await main(["--tier", "unit", "--tier", "heavy"], both.value)).toBe(0);
		const made = [
			...both.folders,
			...both.linted.map(({ args }) => configOf(args)),
			...both.runs().map(({ env }) => String(env.DRAFTYAK_TEST_COUNTS_DIR)),
		];
		expect(made.length).toBe(4);
		expect(made.filter((dir) => existsSync(dir))).toEqual([]);

		const thrown = new Error("a stubbed tool failure");
		const throwing: [string, (stubs: ReturnType<typeof deps>, seen: string[]) => Deps][] = [
			[
				"typecheck",
				({ value }, seen) => ({
					...value,
					turbo: async (_, env) => {
						seen.push(String(env[TYPECHECK_MARKS]));
						throw thrown;
					},
				}),
			],
			[
				"lint",
				({ value }, seen) => ({
					...value,
					biome: async (args) => {
						seen.push(configOf(args));
						throw thrown;
					},
				}),
			],
			[
				"test",
				({ value }, seen) => ({
					...value,
					turbo: async (args, env) => {
						if (args[1] === "typecheck") return value.turbo(args, env);
						seen.push(String(env.DRAFTYAK_TEST_COUNTS_DIR));
						throw thrown;
					},
				}),
			],
		];
		for (const [tool, change] of throwing) {
			const seen: string[] = [];
			await expect(main(["--tier", "unit"], change(deps(on, { root: at }), seen))).rejects.toBe(
				thrown,
			);
			expect([tool, seen.length, seen.filter((dir) => existsSync(dir))]).toEqual([tool, 1, []]);
		}

		// A marks folder that already held something isn't the run's to remove.
		const seeded = deps(on, { root: at, seed: [{ version: 1, package: only, code: 0 }] });
		expect(await main(["--tier", "unit"], seeded.value)).toBe(1);
		expect(seeded.folders.map((dir) => existsSync(dir))).toEqual([true]);
	});
});

describe("verify's reserved step and profile", () => {
	// A step context as verify makes one: its env is gitChildEnv's, with no flag, and the parent's
	// opt-in is reservedTests.
	function context(
		env: NodeJS.ProcessEnv,
		heavyFilters?: readonly string[],
		profile: string = heavyFilters ? "m0" : "reserved",
	) {
		const calls: { kind: string; args: readonly string[]; env?: NodeJS.ProcessEnv }[] = [];
		const record =
			(kind: string) => async (args: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
				calls.push({ kind, args, env: options?.env });
				return 0;
			};
		const ctx = {
			root: repo,
			profile,
			env: gitChildEnv(env),
			reservedTests: reservedTestsOn(env),
			...(heavyFilters === undefined ? {} : { heavyFilters }),
			node: record("node"),
			turbo: record("turbo"),
		} as unknown as StepContext;
		return { ctx, calls };
	}

	it("belongs to the reserved profile and the gate profiles only, never default or cheap", () => {
		expect(reservedStep.profiles).toEqual([
			"reserved",
			"m0",
			"m1",
			"m1b",
			"m2",
			"m2c",
			"m3",
			"m4",
			"m5",
			"m6",
			"m6b",
			"m7",
			"m7b",
			"m8",
			"m8b",
			"m9",
			"m10",
			"m11",
		]);
	});

	it("runs under every gate profile that exists", () => {
		const gates = readdirSync(new URL("../profiles/", import.meta.url)).flatMap(
			(name) => /^(m\d+[a-z]?)\.ts$/.exec(name)?.[1] ?? [],
		);
		expect(gates).toContain("m0");
		expect(gates.filter((name) => !reservedStep.profiles.includes(name))).toEqual([]);
	});

	it("without the flag, is incomplete in a gate profile and fails in CI or the reserved profile, running nothing", async () => {
		const incomplete = {
			status: "incomplete",
			reason: `the gate needs the reserved files' maintainer's run with ${RESERVED_TESTS}=1`,
		};
		const ci = { status: "failed", reason: `CI sets ${RESERVED_TESTS}=1 on this step` };
		const cases = [
			[context({}, ["./spikes/*"]), incomplete],
			// A gate profile whose folders don't exist yet is still a gate profile.
			[context({}, []), incomplete],
			[context({}), { status: "failed", reason: `opt-in only: ${RESERVED_TESTS}=1 runs it` }],
			[context({ GITHUB_ACTIONS: "true" }), ci],
			[context({ GITHUB_ACTIONS: "true" }, ["./spikes/*"]), ci],
		] as const;
		for (const [{ ctx, calls }, outcome] of cases) {
			expect(await reservedStep.run(ctx)).toEqual(outcome);
			expect(calls).toEqual([]);
		}
	});

	it("proves the unit tier, and under any gate profile the whole heavy tier, whatever its own filters select", async () => {
		const on = { [RESERVED_TESTS]: "1" };
		const proof = "tools/verify/reserved-proof.ts";
		// verify strips the flag from its children, so each proof call sets it again.
		const unit = { kind: "node", args: [proof, "--tier", "unit"], env: on };
		const heavy = {
			kind: "node",
			args: [proof, "--tier", "heavy", "--complete"],
			env: { ...on, DRAFTYAK_STRICT_SKIPS: "1" },
		};
		const calls = async (filters?: readonly string[]) => {
			const { ctx, calls } = context(on, filters);
			expect(await reservedStep.run(ctx)).toEqual({ status: "passed" });
			return calls;
		};
		expect(await calls()).toEqual([unit]);
		expect(await calls(["./spikes/*", "./tools/*"])).toEqual([unit, heavy]);
		// A later milestone's own folders may hold no reserved file, or not exist yet.
		expect(await calls(["./packages/*"])).toEqual([unit, heavy]);
		expect(await calls([])).toEqual([unit, heavy]);
	});

	it("fails when either proof fails", async () => {
		const { ctx } = context({ [RESERVED_TESTS]: "1" }, ["./spikes/*"]);
		let call = 0;
		const failing = { ...ctx, node: async () => (++call === 2 ? 1 : 0) } as StepContext;
		expect(await reservedStep.run(failing)).toEqual({ status: "failed", reason: "exit code 1" });
	});

	// The heavy step of each gate that runs its milestone's own suites.
	const ownSuites: ReadonlyMap<string, string> = new Map([
		["m5.ts", "m5"],
		["m10.ts", "m10"],
	]);

	it("is the reserved profile's only step, and every gate profile selects it with its heavy step", async () => {
		const steps = await loadSteps(path.join(verify, "steps"));
		const profiles = await loadProfiles(path.join(verify, "profiles"));
		const names = (profile: string): string[] =>
			(profiles.find((candidate) => candidate.name === profile)?.select(steps) ?? []).map(
				(step) => step.name,
			);
		expect(names("reserved")).toEqual(["reserved"]);
		for (const profile of ["default", "cheap", "docs"]) {
			expect([profile, names(profile).includes("reserved")]).toEqual([profile, false]);
		}
		const dir = path.join(verify, "profiles");
		const gates = readdirSync(dir).filter((file) => /^m\d+[a-z]?\.ts$/.test(file));
		expect(gates.length).toBeGreaterThan(0);
		for (const file of gates) {
			const gate = (await import(pathToFileURL(path.join(dir, file)).href)) as {
				profile?: Profile;
			};
			const selected = (gate.profile?.select(steps) ?? []).map((step) => step.name);
			const heavy = ownSuites.get(file) ?? "test:heavy";
			expect([file, selected.includes("reserved"), selected.includes(heavy)]).toEqual([
				file,
				true,
				true,
			]);
		}
	});

	// The gate profiles whose selection from `steps` starts a heavy step before the reserved step,
	// or selects no reserved step at all.
	async function heavyFirst(steps: readonly Step[]): Promise<string[]> {
		const dir = path.join(verify, "profiles");
		const found: string[] = [];
		for (const file of readdirSync(dir).filter((name) => /^m\d+[a-z]?\.ts$/.test(name))) {
			const gate = (await import(pathToFileURL(path.join(dir, file)).href)) as {
				profile?: Profile;
			};
			const names = (gate.profile?.select(steps) ?? []).map((step) => step.name);
			const reserved = names.indexOf("reserved");
			const before = reserved === -1 ? names.length : reserved;
			const own = new Set(ownSuites.values());
			const heavy = (name: string): boolean => name.includes("heavy") || own.has(name);
			if (names.some((name, at) => heavy(name) && at < before)) found.push(file);
		}
		return found;
	}

	it("runs the reserved step before every heavy step in every gate profile", async () => {
		expect(await heavyFirst(await loadSteps(path.join(verify, "steps")))).toEqual([]);
	});

	it("finds a heavy step first once the reserved step's order is 46 again", async () => {
		const steps = await loadSteps(path.join(verify, "steps"));
		const moved = steps.map((step) => (step.name === "reserved" ? { ...step, order: 46 } : step));
		expect(moved.filter((step) => step.order === 46).map((step) => step.name)).toEqual([
			"reserved",
		]);
		expect(await heavyFirst(moved)).toEqual(["m0.ts", "m1.ts", "m10.ts", "m5.ts"]);
	});
});
