import { execFileSync, spawnSync } from "node:child_process";
import {
	appendFileSync,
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
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { type PrivacyCapture, privacyTriggers } from "../src/privacy.ts";
import { main } from "../src/privacy-cli.ts";
import { attemptsOf, completeCaptures, policy, record, table } from "./helpers/privacy-fixture.ts";

const packageFolder = fileURLToPath(new URL("..", import.meta.url));
const evidence = "component only, not release evidence";
const usage = `usage: launch-privacy <repository-root> [--document-only | --captures <file>]\nA pass is ${evidence}.`;
const refused = (reason: string) => ({
	code: 2,
	out: [],
	err: [`privacy (${evidence}): ${reason}`],
});
const invalidInput = refused("missing, linked, unreadable or invalid input");
const documentOnly = {
	documentProblems: 0,
	openDestinations: 0,
	captures: "not checked",
	evidence,
};
const complete = await completeCaptures();
const env = Object.fromEntries(
	Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")),
);
const documents = { "PRIVACY.md": policy, "docs/launch/privacy-check.md": table };
let folder: string;
let root: string;
let commit: string;

function git(...args: string[]): string {
	const settings = [
		"user.name=Fixture",
		"user.email=fixture@example.invalid",
		"commit.gpgSign=false",
		"core.hooksPath=.empty-hooks",
		"core.autocrlf=false",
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

function restoreDocuments(): void {
	for (const [name, text] of Object.entries(documents)) writeFileSync(path.join(root, name), text);
}

// One committed repository with a settled table serves every test: starting Git is slow.
beforeAll(() => {
	folder = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-privacy-")));
	root = path.join(folder, "repository");
	mkdirSync(path.join(root, "docs/launch"), { recursive: true });
	restoreDocuments();
	git("init", "-q");
	git("add", "-A");
	git("commit", "-qm", "fixture");
	commit = git("rev-parse", "HEAD");
});

beforeEach(restoreDocuments);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

afterAll(() => {
	rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

function captureFile(captures: readonly PrivacyCapture[], from = commit): string {
	const file = path.join(folder, "captures.json");
	writeFileSync(file, JSON.stringify({ version: 1, commit: from, captures }));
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
	const code = main(args);
	expect([...out, ...err].join("\n")).toContain(evidence);
	return { code, out, err };
}

test("the committed table is sound, and no trigger has a capture", () => {
	const manifest = JSON.parse(readFileSync(path.join(packageFolder, "package.json"), "utf8"));
	const [node, ...command] = manifest.scripts.privacy.split(" ");
	expect(node).toBe("node");
	const script = (...args: string[]) =>
		spawnSync(process.execPath, [...command, ...args], {
			cwd: packageFolder,
			env,
			encoding: "utf8",
		});
	const sound = script("--", "--document-only");
	expect(sound.status, sound.stderr).toBe(0);
	const { openDestinations, ...summary } = JSON.parse(sound.stdout);
	expect({ ...summary, openDestinations: 0 }).toEqual(documentOnly);

	const missing = script();
	expect(missing.status, missing.stderr).toBe(1);
	const problems = missing.stderr.trim().split("\n");
	expect(problems.filter((line) => line.endsWith(": no capture"))).toEqual(
		privacyTriggers.map((trigger) => `${trigger}: no capture`),
	);
	expect(problems.filter((line) => line.endsWith(": destination is still open"))).toHaveLength(
		openDestinations,
	);
	expect(JSON.parse(missing.stdout)).toMatchObject({
		captures: "incomplete",
		reconciledTriggers: 0,
		evidence,
	});
});

test("exits 0 with captures only when every trigger reconciles", async () => {
	const triggers = privacyTriggers.length;
	const summary = { commit, documentProblems: 0, openDestinations: 0, triggers, evidence };
	const passed = run(root, "--captures", captureFile(complete));
	expect({ code: passed.code, err: passed.err }).toEqual({ code: 0, err: [] });
	expect(JSON.parse(passed.out.join())).toEqual({
		...summary,
		captures: "complete",
		reconciledTriggers: triggers,
	});

	const elsewhere = { host: "canary.example", port: 443, transport: "tcp" } as const;
	const attempts = [...attemptsOf("gmail-send"), { caller: "hub", destination: elsewhere }];
	const capture = await record("gmail-send", attempts);
	const captures = complete.map((entry) => (entry.trigger === "gmail-send" ? capture : entry));
	const failed = run(root, "--captures", captureFile(captures));
	expect({ code: failed.code, err: failed.err }).toEqual({
		code: 1,
		err: [
			"gmail-send: attempt with sequence 1 (succeeded) has an undeclared caller or destination",
		],
	});
	expect(JSON.parse(failed.out.join())).toEqual({
		...summary,
		captures: "incomplete",
		reconciledTriggers: triggers - 1,
	});
});

test("an unsound document exits 1 in every mode, before any capture is read", () => {
	const row = table.split("\n").findIndex((line) => line.startsWith("| slack-send |")) + 1;
	writeFileSync(
		path.join(root, "docs/launch/privacy-check.md"),
		table.replace("| slack-send | hub |", "| slack-send | canary |"),
	);
	writeFileSync(path.join(root, "PRIVACY.md"), policy.replace("| Sync,", "| Update checks, sync,"));
	for (const args of [[], ["--document-only"], ["--captures", "missing.json"]]) {
		const { code, out, err } = run(root, ...args);
		expect({ code, err }).toEqual({
			code: 1,
			err: [
				"PRIVACY.md:6: row is new or changed, so the triggers need a new look",
				`PRIVACY.md: "Gmail account's provider hosts" is changed, removed or repeated`,
				`docs/launch/privacy-check.md:${row}: slack-send: unknown caller`,
			],
		});
		expect(JSON.parse(out.join())).toEqual({ ...documentOnly, documentProblems: 3 });
	}
});

test("refuses captures of another commit or of a changed checkout", () => {
	const other = captureFile(complete, "0123456789abcdef0123456789abcdef01234567");
	expect(run(root, "--captures", other)).toEqual(
		refused("captures: the file's commit is not the checked-out commit"),
	);
	const file = captureFile(complete);
	appendFileSync(path.join(root, "PRIVACY.md"), "\nAn uncommitted remark.\n");
	expect(run(root, "--captures", file)).toEqual(
		refused("captures: tracked files differ from the checked-out commit"),
	);
});

test("reads a file of up to 4 MiB, from the folder that called pnpm", () => {
	const limit = 4 * 1024 * 1024;
	const file = captureFile(complete);
	const text = readFileSync(file, "utf8");
	vi.stubEnv("INIT_CWD", folder);
	writeFileSync(file, text.padEnd(limit));
	expect(run(root, "--captures", "captures.json").code).toBe(0);
	writeFileSync(file, text.padEnd(limit + 1));
	expect(run(root, "--captures", "captures.json")).toEqual(
		refused(`captures: the file must be a regular, unlinked file of 1 to ${limit} bytes`),
	);
	expect(run(root, "--captures", "missing.json")).toEqual(
		refused("captures: the file does not exist"),
	);
});

test("refuses a missing or undecodable document and a folder that is not the repository root", () => {
	expect(run(path.join(root, "docs"), "--document-only")).toEqual(invalidInput);
	for (const [name, text] of Object.entries(documents)) {
		writeFileSync(path.join(root, name), Buffer.from([0xff]));
		expect(run(root, "--document-only")).toEqual(invalidInput);
		rmSync(path.join(root, name));
		expect(run(root, "--document-only")).toEqual(invalidInput);
		writeFileSync(path.join(root, name), text);
	}
	expect(run("--", root, "--document-only").code).toBe(0);
});

test("prints its usage for arguments that it does not know", () => {
	for (const args of [
		[],
		["--document-only"],
		[".", "--unknown"],
		[".", "extra"],
		[".", "--captures"],
		[".", "--captures", ""],
		[".", "--captures", "--document-only"],
		[".", "--captures", "captures.json", "extra"],
		[".", "--document-only", "extra"],
		[".", "--", "--", "--document-only"],
	])
		expect(run(...args), args.join(" ")).toEqual({ code: 2, out: [], err: [usage] });
	for (const args of [["--help"], ["-h"], ["../..", "--", "--help"]])
		expect(run(...args), args.join(" ")).toEqual({ code: 0, out: [usage], err: [] });
});
