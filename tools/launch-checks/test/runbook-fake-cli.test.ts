import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	onTestFinished,
	test,
	vi,
} from "vitest";
import { fakeCommand, readRunbookReport } from "../src/runbook.ts";
import { main as checkReport, readCheckout } from "../src/runbook-cli.ts";
import { checkRunbookSuites, unprovedSteps } from "../src/runbook-fake.ts";
import { main, type RunSettings } from "../src/runbook-fake-cli.ts";
import { ownerItem, type StepSuites } from "../src/runbook-suites.ts";

const fixtures = fileURLToPath(new URL("fixtures/runbook/", import.meta.url));
const usage =
	"usage: launch-runbook-fake <repository-root> --report <file> [--step <number>] [--slow]";
const platform = `${process.platform}-${process.arch}`;
const pass = 'import { it } from "vitest";\n\nit("passes", () => {});\n';
const suiteFiles = ["one/test/a.test.ts", "one/test/slow.heavy.test.ts", "two/test/b.test.ts"];
const [first = "", slow = "", second = ""] = suiteFiles.map((file) => `apps/${file}`);

const firstClause = "Prepare the synthetic input";
const lastClauses = ["Observe the Date of the result", "the synthetic result appears"];

/** A step of the synthetic runbook: suites for its first clause, and an item for the others. */
function entry(step: number, files: readonly string[], item?: string): StepSuites {
	const tests = Object.fromEntries(files.map((file) => [file, ["passes"]]));
	const proved = item === undefined ? [firstClause, ...lastClauses] : [firstClause];
	const open = item === undefined ? [] : lastClauses.map((clause) => ({ clause, item }));
	if (files.length > 0) return { step, proved: proved.map((clause) => ({ clause, tests })), open };
	return { step, proved: [], open: [{ clause: firstClause, item: item ?? "" }, ...open] };
}

const suites = [
	entry(1, [], "M4.10"),
	entry(2, [], "M5.20"),
	entry(3, [first, second]),
	entry(4, [first, slow]),
	entry(6, [first], "M5.14"),
	entry(7, [second], ownerItem),
	entry(9, [], "M4.11"),
	entry(12, [], "M10.7"),
];

let folder = "";
let root = "";
let commits: readonly string[] = [];
let report = "";
let log = "";

function git(...args: string[]): string {
	const settings = [
		"user.name=Fixture",
		"user.email=fixture@example.invalid",
		"commit.gpgSign=false",
		"core.hooksPath=.empty-hooks",
		"init.templateDir=",
		"maintenance.auto=false",
	];
	return execFileSync("git", [...settings.flatMap((setting) => ["-c", setting]), ...args], {
		cwd: root,
		env: Object.fromEntries(
			Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")),
		),
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	}).trim();
}

function write(file: string, text: string): void {
	mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
	writeFileSync(path.join(root, file), text);
}

beforeAll(() => {
	folder = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-runbook-fake-test-")));
	root = path.join(folder, "repository");
	const named = [3, 4, 6, 7].map((step) => `| ${step}. `);
	const runbook = readFileSync(path.join(fixtures, "sound.md"), "utf8")
		.split("\n")
		.map((line) =>
			named.some((start) => line.startsWith(start)) ? line.replace("pnpm demo", fakeCommand) : line,
		)
		.join("\n");
	write("docs/runbook.md", runbook);
	write("pnpm-workspace.yaml", "packages:\n  - apps/*\n  - tools/launch-checks\n");
	write("package.json", '{"scripts":{"demo":"node demo.mjs","pair":"node pair.mjs"}}');
	const scripts = { test: "vitest run", "test:heavy": "vitest run --mode heavy" };
	for (const name of ["one", "two"])
		write(`apps/${name}/package.json`, JSON.stringify({ name: `@fixture/${name}`, scripts }));
	for (const file of [first, slow, second]) write(file, pass);
	write(
		"tools/launch-checks/package.json",
		'{"name":"@draftyak/launch-checks","scripts":{"runbook:fake":"node fake.mjs"}}',
	);
	write(
		"tools/unlisted/package.json",
		'{"name":"@fixture/unlisted","scripts":{"test":"vitest run"}}',
	);
	write("tools/unlisted/test/c.test.ts", pass);
	git("init", "-q");
	git("add", "-A");
	git("commit", "-qm", "fixture");
	const commit = git("rev-parse", "HEAD");
	commits = [commit, git("commit-tree", "-p", commit, "-m", "later", `${commit}^{tree}`)];
});

afterAll(() => {
	rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

beforeEach(() => {
	report = path.join(folder, "report.json");
	log = path.join(folder, "calls.log");
	writeFileSync(log, "");
	vi.stubEnv("INIT_CWD", folder);
	vi.stubEnv("DRAFTYAK_ENV_LIVE", undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(report, { force: true });
});

interface Ending {
	readonly file?: object;
	readonly report?: object;
	readonly code?: number;
	readonly git?: readonly (readonly string[])[];
	readonly litter?: string;
	readonly hang?: true;
	readonly kill?: true;
}

interface Call {
	readonly args?: readonly string[];
	readonly strictSkips?: string;
	readonly mailTests?: string;
	readonly pid?: number;
	readonly ended?: string;
}

function calls(): Call[] {
	const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
	return lines.map((line): Call => JSON.parse(line));
}

/** Runs the command with a stand-in for pnpm, whose run of a package ends as `endings` says. */
async function run(
	args: readonly string[],
	endings: Readonly<Record<string, Ending>> = {},
	settings: Partial<RunSettings> = {},
): Promise<{ code: number; out: string[]; err: string[] }> {
	const out: string[] = [];
	const err: string[] = [];
	vi.spyOn(console, "log").mockImplementation((line) => {
		out.push(String(line));
	});
	vi.spyOn(console, "error").mockImplementation((line) => {
		err.push(String(line));
	});
	vi.stubEnv("FAKE_PNPM", JSON.stringify({ log, endings }));
	const pnpm = { command: process.execPath, args: [path.join(fixtures, "fake-pnpm.mjs")] };
	const code = await main(args, { suites, pnpm, ...settings });
	return { code, out, err };
}

function row(step: number, outcome: string): object {
	return { step, target: platform, platform, command: fakeCommand, outcome };
}

function results(): unknown {
	return JSON.parse(readFileSync(report, "utf8"));
}

function refused(why: string): object {
	return { code: 2, out: [], err: [`runbook:fake: ${why}; there is no report`] };
}

test("walks the steps one package at a time and reports what passed", async () => {
	const { code, out, err } = await run([root, "--", "--report", "report.json"]);
	const [commit] = commits;
	expect(calls()).toEqual(
		[
			["one", "test/a.test.ts"],
			["two", "test/b.test.ts"],
			["one", "test/a.test.ts"],
			["one", "test/a.test.ts"],
			["two", "test/b.test.ts"],
		].flatMap(([name, file]) => [
			{
				args: ["--filter", `@fixture/${name}`, "--fail-if-no-match", "run", "test", file],
				strictSkips: "1",
			},
			{ ended: `@fixture/${name}` },
		]),
	);
	expect(results()).toEqual({
		version: 1,
		commit,
		results: [row(3, "fake-passed"), row(7, "real-machine-pending")],
	});
	expect(err).toEqual([
		`step 3: runs ${first}`,
		`step 3: runs ${second}`,
		`step 4: runs ${first}`,
		`step 6: runs ${first}`,
		`step 7: runs ${second}`,
		"step 1: no suite proves any of it yet",
		"step 1: 3 clauses wait for M4.10",
		"step 2: no suite proves any of it yet",
		"step 2: 3 clauses wait for M5.20",
		`step 4: ${slow} needs --slow`,
		"step 6: 2 clauses wait for M5.14",
		`step 7: 2 clauses wait for ${ownerItem}`,
		"step 9: no suite proves any of it yet",
		"step 9: 3 clauses wait for M4.11",
		"step 12: no suite proves any of it yet",
		"step 12: 3 clauses wait for M10.7",
	]);
	expect(code).toBe(1);
	expect(JSON.parse(out.join())).toEqual({
		commit,
		platform,
		walked: [3],
		notWalked: [1, 2, 4, 6, 7, 9, 12],
		installedCandidateChecks: "required",
	});
});

test("the checker takes the report for this commit and for no other", async () => {
	const { code } = await run([root, "--step", "3", "--report", report]);
	expect(code).toBe(0);
	const { commands, scripts } = readCheckout(root);
	const unproved = unprovedSteps(suites);
	const [commit = "", later = ""] = commits;
	const read = (checkedOut: string) =>
		readRunbookReport(readFileSync(report), { commit: checkedOut, commands, scripts, unproved });
	expect(read(commit)).toEqual([row(3, "fake-passed")]);
	expect(() => read(later)).toThrow("the report's commit is not the checked-out commit");
});

test("runs the slow suites when asked", async () => {
	const { code } = await run([root, "--report", report, "--slow", "--step", "4"]);
	expect(code).toBe(0);
	expect(calls().flatMap(({ args }) => (args ? [args.slice(4)] : []))).toEqual([
		["test", "test/a.test.ts"],
		["test:heavy", "test/slow.heavy.test.ts"],
	]);
	expect(results()).toMatchObject({ results: [row(4, "fake-passed")] });
});

test.each([
	{ name: "DRAFTYAK_HUB_MAIL_TESTS", value: "only" },
	{ name: "DRAFTYAK_HUB_MAIL_TESTS", value: "false" },
	{ name: "draftyak_Hub_mail_tests", value: "only" },
	{ name: "draftyak_Hub_mail_tests", value: "false" },
])("runs every suite whole, though its caller has $name at $value", async ({ name, value }) => {
	vi.stubEnv(name, value);
	expect((await run([root, "--report", report, "--slow", "--step", "4"])).code).toBe(0);
	const started = calls().filter(({ args }) => args);
	expect(started.map(({ mailTests }) => mailTests)).toEqual([undefined, undefined]);
	expect(process.env[name]).toBe(value);
});

test.each<{ name: string; ending: Ending; limit?: number; reason: string }>([
	{
		name: "fails",
		ending: { file: { failed: 1 }, report: { reason: "failed" }, code: 1 },
		reason: `@fixture/one test failed in ${first}`,
	},
	{
		name: "hangs",
		ending: { hang: true },
		limit: 1_000,
		reason: "@fixture/one test ran past its time limit",
	},
	{
		name: "is killed",
		ending: { kill: true },
		reason: `@fixture/one test ${process.platform === "win32" ? "ended with exit code 1" : "was killed"}`,
	},
])(
	"reports a failed walkthrough when a suite $name",
	async ({ ending, limit = 600_000, reason }) => {
		const limits = { test: limit, "test:heavy": limit };
		const { code, err } = await run(
			[root, "--report", report, "--step", "6"],
			{ "@fixture/one": ending },
			{ limits },
		);
		expect({ code, err }).toEqual({
			code: 1,
			err: [`step 6: runs ${first}`, `step 6: ${reason}`, "step 6: 2 clauses wait for M5.14"],
		});
		expect(results()).toMatchObject({ results: [row(6, "fake-failed")] });
		// The checker of the committed runbook knows the row; the step stays open.
		expect(checkReport([root, "--results", report])).toBe(1);
	},
);

test.each<{ name: string; ending: Ending; reason: string }>([
	{ name: "runs no test", ending: { report: { files: [] } }, reason: `${second} ran no test` },
	{ name: "skips a test", ending: { file: { skipped: 1 } }, reason: `${second} skipped a test` },
])("gives a step no result when a suite $name", async ({ ending, reason }) => {
	const { code, err } = await run([root, "--report", report, "--step", "3"], {
		"@fixture/two": ending,
	});
	expect(code).toBe(1);
	expect(err.at(-1)).toBe(`step 3: ${reason}`);
	expect(results()).toMatchObject({ results: [] });
});

test("stops with everything it started, and without a report", async () => {
	const running = run([root, "--report", report, "--step", "3"], {
		"@fixture/one": { hang: true },
	});
	const child = await vi.waitFor(
		() => {
			const pid = calls().at(-1)?.pid;
			if (pid === undefined) throw new Error("the run hasn't started yet");
			return pid;
		},
		{ timeout: 120_000, interval: 50 },
	);
	onTestFinished(() => {
		try {
			process.kill(child);
		} catch {
			// It has ended, as the test expects.
		}
	});
	process.emit("SIGTERM", "SIGTERM");
	expect(await running).toMatchObject({
		code: 2,
		err: [expect.anything(), "runbook:fake: stopped before the end; there is no report"],
	});
	await vi.waitFor(() => expect(() => process.kill(child, 0)).toThrow("ESRCH"), {
		timeout: 20_000,
	});
	expect(calls()).toHaveLength(2);
	expect(existsSync(report)).toBe(false);
});

test("refuses a checkout with changed or new files, before anything runs", async () => {
	const dirty = refused("the checkout has changes or new files that aren't committed");
	onTestFinished(() => write(first, pass));
	write(first, `${pass}\n`);
	expect(await run([root, "--report", report])).toEqual(dirty);
	write(first, pass);
	const added = path.join(root, "apps/one/test/new.test.ts");
	onTestFinished(() => rmSync(added, { force: true }));
	writeFileSync(added, pass);
	expect(await run([root, "--report", report])).toEqual(dirty);
	expect(calls()).toEqual([]);
	expect(existsSync(report)).toBe(false);
});

test("stops without a report once a package's run ends in a changed checkout", async () => {
	const [commit = "", later = ""] = commits;
	const left = path.join(root, "left.txt");
	onTestFinished(() => {
		git("update-ref", "HEAD", commit);
		rmSync(left, { force: true });
	});
	const go = (target: string): string[] => ["update-ref", "HEAD", target];
	const moved = "another commit was checked out during the run";
	const endings: readonly { ending: Ending; why: string }[] = [
		{ ending: { git: [go(later)] }, why: moved },
		// Back at the first commit, only HEAD's log still tells.
		{ ending: { git: [go(later), go(commit)] }, why: moved },
		{
			ending: { litter: "left.txt" },
			why: "the checkout has changes or new files that aren't committed",
		},
	];
	for (const { ending, why } of endings) {
		git(...go(commit));
		writeFileSync(log, "");
		expect(
			await run([root, "--report", report, "--step", "3"], { "@fixture/one": ending }),
		).toMatchObject({
			code: 2,
			err: [`step 3: runs ${first}`, `runbook:fake: ${why}; there is no report`],
		});
		// The other package's suites never start.
		expect(calls().at(-1)).toEqual({ ended: "@fixture/one" });
	}
	expect(existsSync(report)).toBe(false);
});

test("never starts while live tests are set up", async () => {
	for (const value of ["", path.join(folder, "live")]) {
		vi.stubEnv("DRAFTYAK_ENV_LIVE", value);
		expect(await run([root, "--report", report])).toEqual(
			refused("unset DRAFTYAK_ENV_LIVE first: no suite here may use an account"),
		);
	}
	expect(calls()).toEqual([]);
});

test("neither replaces a file nor writes into the checkout", async () => {
	writeFileSync(report, "earlier");
	expect(await run([root, "--report", "report.json"])).toEqual(
		refused("the report's file exists already"),
	);
	expect(readFileSync(report, "utf8")).toBe("earlier");
	for (const file of ["report.json", "docs/report.json"])
		expect(await run([root, "--report", path.join(root, file)])).toEqual(
			refused("the report belongs outside the checkout"),
		);
	expect(await run([root, "--report", path.join(folder, "missing/report.json")])).toEqual(
		refused("missing, linked, unreadable or invalid input"),
	);
	expect(calls()).toEqual([]);
});

test("refuses suites that don't fit the runbook or its workspace", async () => {
	const unlisted = "tools/unlisted/test/c.test.ts";
	const changed = suites.map((suite) => (suite.step === 3 ? entry(3, [unlisted]) : suite));
	const { code, err } = await run([root, "--report", report], {}, { suites: changed });
	expect(code).toBe(2);
	expect(err).toEqual([
		...Array(3).fill(`step 3: ${unlisted} belongs to no workspace package`),
		"runbook:fake: the runbook and its suites disagree; there is no report",
	]);
	expect(checkRunbookSuites(suites, readCheckout(root))).toEqual([]);
	expect(await run([root, "--report", report, "--step", "5"])).toEqual(
		refused("only a retained step can be walked"),
	);
	expect(calls()).toEqual([]);
});

test("prints its usage for arguments that it does not know", async () => {
	for (const args of [
		[],
		["."],
		["--report", "report.json"],
		[".", "extra", "--report", "report.json"],
		[".", "--report", "report.json", "--step", "x"],
		[".", "--report", "report.json", "--fast"],
		[".", "--report"],
	])
		expect(await run(args), args.join(" ")).toEqual({ code: 2, out: [], err: [usage] });
	for (const args of [["--help"], ["../..", "--", "-h"]])
		expect(await run(args), args.join(" ")).toEqual({ code: 0, out: [usage], err: [] });
});
