import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	appendFileSync,
	copyFileSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { fakeCommand, maxReportBytes } from "../src/runbook.ts";
import { main } from "../src/runbook-cli.ts";

const packageFolder = fileURLToPath(new URL("..", import.meta.url));
const fixture = path.join(packageFolder, "test/fixtures/runbook/sound.md");
const usage = "usage: launch-runbook <repository-root> [--document-only | --results <file>]";
const retained = [1, 2, 3, 4, 6, 7, 9, 12];
const targets = ["win32-x64", "darwin-arm64", "linux-x64"];
const everyStepOpen = retained.map((step) => `step ${step}: no result (${targets.join(", ")})`);
const documentOnly = {
	documentProblems: 0,
	fakeWalkthrough: "not walked",
	installedCandidateChecks: "required",
};
const unsafeReport = `runbook results: the file must be a regular, unlinked file of 1 to ${maxReportBytes} bytes`;
const missingReport = "runbook results: the file does not exist";
const invalidInput = "runbook: missing, linked, unreadable or invalid input";
const complete = retained.flatMap((step) =>
	targets.map((target) => ({
		step,
		target,
		platform: target,
		command: step === 9 ? "pnpm pair" : "pnpm demo",
		outcome: "fake-passed",
	})),
);
const env = Object.fromEntries(
	Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")),
);
const folders: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const folder of folders.splice(0))
		rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

function git(root: string, ...args: string[]): string {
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
		env,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	}).trim();
}

/** A committed repository with the sound runbook, inside a folder of its own. */
function repository(): string {
	const folder = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-runbook-")));
	folders.push(folder);
	const root = path.join(folder, "repository");
	mkdirSync(path.join(root, "docs"), { recursive: true });
	copyFileSync(fixture, path.join(root, "docs/runbook.md"));
	writeFileSync(
		path.join(root, "package.json"),
		'{"scripts":{"demo":"node demo.mjs","pair":"node pair.mjs"}}',
	);
	git(root, "init", "-q");
	git(root, "add", "-A");
	git(root, "commit", "-qm", "fixture");
	return root;
}

function report(root: string, results: readonly object[]): string {
	const file = path.join(path.dirname(root), "results.json");
	writeFileSync(
		file,
		JSON.stringify({ version: 1, commit: git(root, "rev-parse", "HEAD"), results }),
	);
	return file;
}

function run(...args: string[]): { code: number; out: string[]; err: string[] } {
	const out: string[] = [];
	const err: string[] = [];
	vi.spyOn(console, "log").mockImplementation((line) => {
		out.push(String(line));
	});
	vi.spyOn(console, "error").mockImplementation((line) => {
		err.push(String(line));
	});
	return { code: main(args), out, err };
}

test("the committed runbook is sound and none of its steps has been walked", () => {
	const manifest = JSON.parse(readFileSync(path.join(packageFolder, "package.json"), "utf8"));
	const [node, ...command] = manifest.scripts.runbook.split(" ");
	expect(node).toBe("node");
	const script = (...args: string[]) =>
		spawnSync(process.execPath, [...command, ...args], {
			cwd: packageFolder,
			env,
			encoding: "utf8",
		});
	const sound = script("--", "--document-only");
	expect(sound.status, sound.stderr).toBe(0);
	expect(JSON.parse(sound.stdout)).toEqual(documentOnly);
	const open = script();
	expect(open.status, open.stderr).toBe(1);
	expect(open.stderr.trim().split("\n")).toEqual(everyStepOpen);
	expect(JSON.parse(open.stdout)).toMatchObject(documentOnly);
});

test("--document-only passes a sound document, committed or not, and walks nothing", () => {
	const root = repository();
	appendFileSync(path.join(root, "docs/runbook.md"), "\nAn uncommitted remark.\n");
	for (const args of [
		[root, "--document-only"],
		[root, "--", "--document-only"],
		["--", root, "--document-only"],
	]) {
		const { code, out, err } = run(...args);
		expect({ code, err }).toEqual({ code: 0, err: [] });
		expect(out.map((line) => JSON.parse(line))).toEqual([documentOnly]);
	}
});

test("exits 0 only when every retained step passed on its own target", () => {
	const root = repository();
	const passed = run(root, "--results", report(root, complete));
	expect(passed.err).toEqual([]);
	expect(passed.code).toBe(0);
	expect(JSON.parse(passed.out.join())).toEqual({
		commit: git(root, "rev-parse", "HEAD"),
		documentProblems: 0,
		fakeWalkthrough: "complete",
		fakePassed: { "win32-x64": retained, "darwin-arm64": retained, "linux-x64": retained },
		postponedSteps: [5, 10, 11, 13, 14],
		optionalStep: 8,
		installedCandidateChecks: "required",
	});

	const borrowed = complete.map((row) =>
		row.step === 9 && row.target === "darwin-arm64" ? { ...row, platform: "linux-x64" } : row,
	);
	const incomplete = run(root, "--results", report(root, borrowed));
	expect(incomplete.code).toBe(1);
	expect(incomplete.err).toEqual(["step 9: passed on another platform only (darwin-arm64)"]);
	expect(JSON.parse(incomplete.out.join())).toMatchObject({
		fakeWalkthrough: "incomplete",
		fakePassed: { "darwin-arm64": [1, 2, 3, 4, 6, 7, 12] },
		installedCandidateChecks: "required",
	});

	const none = run(root);
	expect(none.code).toBe(1);
	expect(none.err).toEqual(everyStepOpen);
	expect(JSON.parse(none.out.join())).toMatchObject(documentOnly);
});

test("refuses a report of an earlier commit or of a changed checkout", () => {
	const root = repository();
	const file = report(root, complete);
	git(root, "commit", "-q", "--allow-empty", "-m", "later");
	expect(run(root, "--results", file)).toEqual({
		code: 2,
		out: [],
		err: ["runbook results: the report's commit is not the checked-out commit"],
	});
	report(root, complete);
	expect(run(root, "--results", file).code).toBe(0);
	appendFileSync(path.join(root, "docs/runbook.md"), "\nAn uncommitted remark.\n");
	expect(run(root, "--results", file)).toEqual({
		code: 2,
		out: [],
		err: ["runbook results: tracked files differ from the checked-out commit"],
	});
});

test("a refused row is named by number and step, without its text", () => {
	const root = repository();
	const file = report(root, [...complete.slice(0, 2), { ...complete[2], command: "canary" }]);
	expect(run(root, "--results", file)).toEqual({
		code: 2,
		out: [],
		err: ["runbook results: row 3, step 1: the runbook's matrix names no such command"],
	});
});

test("holds a pass of the suites against the clauses that have none", () => {
	const root = repository();
	const document = path.join(root, "docs/runbook.md");
	const text = readFileSync(document, "utf8");
	// Fakes can never show the warnings of an installed candidate, so step 1 keeps an open clause.
	const named = text.replace(
		/^(\| 1\. .*)`pnpm demo`/m,
		(_, start) => `${start}\`${fakeCommand}\``,
	);
	writeFileSync(document, named);
	mkdirSync(path.join(root, "tools/launch-checks"), { recursive: true });
	writeFileSync(
		path.join(root, "tools/launch-checks/package.json"),
		'{"name":"@draftyak/launch-checks","scripts":{"runbook:fake":"node fake.mjs"}}',
	);
	git(root, "add", "-A");
	git(root, "commit", "-qm", "suites");
	const row = { ...complete[0], command: fakeCommand };
	expect(run(root, "--results", report(root, [row]))).toEqual({
		code: 2,
		out: [],
		err: [
			"runbook results: row 1, step 1: a clause of this step has no suite yet, so its suites can't pass it",
		],
	});
	const failed = run(root, "--results", report(root, [{ ...row, outcome: "fake-failed" }]));
	expect(failed.code).toBe(1);
	expect(failed.err).toContain("step 1: fake walkthrough failed (win32-x64)");
});

test("an unsound document exits 1 in every mode, before any report is read", () => {
	const root = repository();
	const document = path.join(root, "docs/runbook.md");
	const lines = readFileSync(document, "utf8").split("\n");
	const heading = lines.findIndex((line) => line.startsWith("## 7. "));
	const expected = lines.findIndex((line, at) => at > heading && line.startsWith("**Expected:**"));
	writeFileSync(document, lines.toSpliced(expected, 1).join("\n"));
	for (const [args, fakeWalkthrough] of [
		[[], "not walked"],
		[["--document-only"], "not walked"],
		[["--results", "missing.json"], "not checked"],
	] as const) {
		const { code, out, err } = run(root, ...args);
		expect({ code, err }).toEqual({
			code: 1,
			err: [`docs/runbook.md:${heading + 1}: step 7: Expected is missing`],
		});
		expect(JSON.parse(out.join())).toEqual({
			documentProblems: 1,
			fakeWalkthrough,
			installedCandidateChecks: "required",
		});
	}
});

test("a relative report path starts in the folder that called pnpm", () => {
	const root = repository();
	const file = report(root, complete);
	for (const [caller, name] of [
		[path.dirname(root), "results.json"],
		[root, "../results.json"],
		// Without pnpm, it starts in the working folder.
		[undefined, path.relative(process.cwd(), file)],
	] as const) {
		vi.stubEnv("INIT_CWD", caller);
		expect(run(root, "--results", name).code).toBe(0);
	}
});

test("refuses report files that are missing, linked, irregular, empty or too large", () => {
	const root = repository();
	const folder = path.dirname(root);
	const file = report(root, complete);
	const refused = { code: 2, out: [], err: [unsafeReport] };
	symlinkSync(folder, path.join(root, "linked"), "junction");
	const names = [path.join(root, "linked/results.json"), folder, "CON"];
	// On Windows this names a missing file on the current drive.
	if (process.platform !== "win32") names.push("/dev/stdin");
	for (const name of names) expect(run(root, "--results", name)).toEqual(refused);
	for (const name of ["missing.json", "missing/results.json"])
		expect(run(root, "--results", path.join(folder, name))).toEqual({
			...refused,
			err: [missingReport],
		});

	const secondName = path.join(folder, "second-name.json");
	linkSync(file, secondName);
	expect(run(root, "--results", file)).toEqual(refused);
	unlinkSync(secondName);
	expect(run(root, "--results", file).code).toBe(0);

	for (const size of [0, maxReportBytes + 1]) {
		writeFileSync(file, " ".repeat(size));
		expect(run(root, "--results", file)).toEqual(refused);
	}
});

test("refuses a missing, linked, undecodable or oversized runbook", () => {
	const root = repository();
	const refused = { code: 2, out: [], err: [invalidInput] };
	const document = path.join(root, "docs/runbook.md");
	const moved = path.join(path.dirname(root), "docs");
	renameSync(path.join(root, "docs"), moved);
	expect(run(root, "--document-only")).toEqual(refused);
	symlinkSync(moved, path.join(root, "docs"), "junction");
	expect(run(root, "--document-only")).toEqual(refused);
	unlinkSync(path.join(root, "docs"));
	renameSync(moved, path.join(root, "docs"));
	expect(run(root, "--document-only").code).toBe(0);
	for (const bytes of [Buffer.from([0xff]), Buffer.alloc(3 * 1024 * 1024, " ")]) {
		writeFileSync(document, bytes);
		expect(run(root, "--document-only")).toEqual(refused);
	}
});

test("knows the scripts of tracked packages in apps, packages, plugins and tools", () => {
	const root = repository();
	for (const folder of ["apps", "packages", "plugins", "tools"]) {
		const name = `@draftyak/${folder}-fixture`;
		mkdirSync(path.join(root, folder, "fixture"), { recursive: true });
		writeFileSync(
			path.join(root, folder, "fixture/package.json"),
			JSON.stringify({ name, scripts: { check: "node check.mjs" } }),
		);
		appendFileSync(path.join(root, "docs/runbook.md"), `\n\`pnpm --filter ${name} run check\`\n`);
	}
	expect(run(root, "--document-only").err).toHaveLength(4);
	git(root, "add", "-A");
	const { code, err } = run(root, "--document-only");
	expect({ code, err }).toEqual({ code: 0, err: [] });
});

test("reads the named repository, whatever GIT_DIR says", () => {
	const root = repository();
	const file = report(root, complete);
	vi.stubEnv("GIT_DIR", path.join(path.dirname(root), "elsewhere.git"));
	expect(run(root, "--results", file).code).toBe(0);
});

test("refuses a root that is linked, missing or not the top of a repository", () => {
	const root = repository();
	const alias = path.join(path.dirname(root), "alias");
	symlinkSync(root, alias, "junction");
	const inner = path.join(root, "inner");
	mkdirSync(path.join(inner, "docs"), { recursive: true });
	for (const file of ["package.json", "docs/runbook.md"])
		copyFileSync(path.join(root, file), path.join(inner, file));
	for (const other of [alias, path.join(root, "missing"), inner])
		expect(run(other, "--document-only")).toEqual({ code: 2, out: [], err: [invalidInput] });
});

const refusedArguments: readonly string[][] = [
	[],
	["--document-only"],
	[".", "--unknown"],
	[".", "extra"],
	[".", "--results"],
	[".", "--results", ""],
	[".", "--results", "-"],
	[".", "--results", "--document-only"],
	[".", "--results", "results.json", "extra"],
	[".", "--document-only", "extra"],
	[".", "--", "--", "--document-only"],
];
test("prints its usage for arguments that it does not know", () => {
	for (const args of refusedArguments)
		expect(run(...args), args.join(" ")).toEqual({ code: 2, out: [], err: [usage] });
	for (const args of [["--help"], ["-h"], ["../..", "--", "--help"]])
		expect(run(...args), args.join(" ")).toEqual({ code: 0, out: [usage], err: [] });
});

test.runIf(process.platform === "win32")("accepts another letter case on Windows", () => {
	const root = repository();
	const file = report(root, complete);
	expect(run(root.toUpperCase(), "--results", file.toUpperCase()).code).toBe(0);
});

test("ends by itself while standard input stays open", async () => {
	const cli = path.join(packageFolder, "src/runbook-cli.ts");
	const child = spawn(process.execPath, [cli, repository(), "--document-only"], {
		env,
		stdio: ["pipe", "ignore", "ignore"],
	});
	onTestFinished(() => {
		child.kill();
	});
	expect(await once(child, "exit")).toEqual([0, null]);
});
