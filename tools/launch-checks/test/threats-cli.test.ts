import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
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
import { afterEach, expect, test, vi } from "vitest";
import { checkThreatLedger, resolveThreatEvidence } from "../src/threats.ts";
import { checkedOut, main } from "../src/threats-cli.ts";

const packageFolder = fileURLToPath(new URL("..", import.meta.url));
const fixture = path.join(packageFolder, "test/fixtures/threat-map/current-ledger.md");
const ledgerFile = "docs/threat-model.md";
const testFile = "packages/protocol/test/hash.test.ts";
const usage = "usage: launch-threats <repository-root> [--structure-only]";
const refused = {
	code: 2,
	out: [],
	err: ["launch threats: missing, linked, unreadable or invalid input"],
};
const sound = 'test("refuses a changed body", () => {});\n';
const env = Object.fromEntries(
	Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")),
);
const folders: string[] = [];

// Every check starts Git several times, which takes long on a busy Windows runner.
vi.setConfig({ testTimeout: 120_000 });

afterEach(() => {
	vi.restoreAllMocks();
	for (const folder of folders.splice(0))
		rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

function git(root: string, args: readonly string[], input = ""): string {
	return execFileSync("git", ["-c", "init.templateDir=", ...args], {
		cwd: root,
		env,
		input,
		encoding: "utf8",
		stdio: ["pipe", "pipe", "ignore"],
	});
}

/** An empty repository whose working tree holds only the ledger. */
function repository(): string {
	const folder = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-threats-")));
	folders.push(folder);
	const root = path.join(folder, "repository");
	mkdirSync(path.join(root, "docs"), { recursive: true });
	copyFileSync(fixture, path.join(root, ledgerFile));
	git(root, ["init", "-q"]);
	return root;
}

interface Change {
	/** The place of the parent in the list. */
	readonly parent?: number;
	/** The text of each changed file; a link's text is its target, and a deleted file has none. */
	readonly files: Readonly<Record<string, string | { readonly link: string } | undefined>>;
}

/** Commits the changes and returns their IDs. */
function commits(root: string, ...changes: readonly Change[]): string[] {
	const data = (text: string): string => `data ${Buffer.byteLength(text)}\n${text}\n`;
	const stream = changes.map(({ parent, files }, index) =>
		[
			`commit refs/heads/change-${index}\nmark :${index + 1}\n`,
			"committer Fixture <fixture@example.invalid> 0 +0000\n",
			data(`change ${index}`),
			parent === undefined ? "" : `from :${parent + 1}\n`,
			...Object.entries(files).map(([file, content]) => {
				if (content === undefined) return `D ${file}\n`;
				return typeof content === "string"
					? `M 100644 inline ${file}\n${data(content)}`
					: `M 120000 inline ${file}\n${data(content.link)}`;
			}),
		].join(""),
	);
	const marks = path.join(path.dirname(root), "marks");
	git(root, ["fast-import", "--quiet", `--export-marks=${marks}`], stream.join(""));
	const ids = new Map(
		readFileSync(marks, "utf8")
			.trim()
			.split("\n")
			.map((line) => line.split(" ") as [string, string]),
	);
	return changes.map((_, index) => ids.get(`:${index + 1}`) ?? "");
}

function checkOut(root: string, commit = ""): void {
	git(root, ["update-ref", "--no-deref", "HEAD", commit]);
}

/** Binds T33 to the test, as recorded at this commit, in the working tree's ledger. */
function bind(root: string, commit = "0123456789abcdef0123456789abcdef01234567"): void {
	const table = "|---|---|---|---|---|---|---|---|";
	const evidence = `| E01 | T33 | \`${testFile}\` | \`refuses a changed body\` | \`pnpm test\` | linux-x64 | ${commit} | passed |`;
	const bound = readFileSync(fixture, "utf8")
		.replaceAll("\r\n", "\n")
		.replace(/^(\| T33 \|.*\|)[^|]+\|$/m, "$1 Bound: E01 |")
		.replace(table, `${table}\n${evidence}`);
	expect(checkThreatLedger(bound)).toMatchObject({ structure: [], evidence: [{ id: "E01" }] });
	writeFileSync(path.join(root, ledgerFile), bound);
}

interface Result {
	code: number | null;
	out: string[];
	err: string[];
}

function run(...args: string[]): Result {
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

/** Holds both modes against a sound ledger: it lists every row that no bound evidence closes. */
function expectEveryRow(root: string, check: (...args: string[]) => Result): void {
	const ledger = checkThreatLedger(readFileSync(path.join(root, ledgerFile), "utf8"));
	expect(ledger.structure).toEqual([]);
	expect(ledger.unresolved).toHaveLength(25);
	const open = resolveThreatEvidence(ledger, checkedOut(root));
	const unbound = ledger.unresolved.filter(({ rule }) => rule === "evidence-unbound");
	expect(unbound.map(({ id }) => id)).toContain("A01");
	expect(open).toEqual(expect.arrayContaining(unbound));
	for (const [args, code, listed, end] of [
		[[], 1, open, ""],
		[["--", "--structure-only"], 0, ledger.unresolved, "; not a release pass"],
	] as const) {
		const rows = new Set(listed.map(({ id }) => id).filter((id) => !id?.startsWith("E"))).size;
		expect(check(...args)).toEqual({
			code,
			out: [`launch threats: 0 structure problems, ${rows} open row${rows === 1 ? "" : "s"}${end}`],
			err: listed.map(({ line, rule, id }) => `${ledgerFile}:${line}: ${rule} ${id}`),
		});
	}
}

test("the committed ledger is sound, and the command accounts for every required row", () => {
	const manifest = JSON.parse(readFileSync(path.join(packageFolder, "package.json"), "utf8"));
	const [node, ...command] = manifest.scripts.threats.split(" ");
	expect(node).toBe("node");
	expectEveryRow(path.join(packageFolder, "../.."), (...args) => {
		const { status, stdout, stderr } = spawnSync(process.execPath, [...command, ...args], {
			cwd: packageFolder,
			env,
			encoding: "utf8",
		});
		return { code: status, out: stdout.trim().split("\n"), err: stderr.trim().split("\n") };
	});
});

test("bound evidence closes its row until the test is renamed", () => {
	const root = repository();
	const [tested, renamed] = commits(
		root,
		{ files: { [testFile]: sound } },
		{ parent: 0, files: { [testFile]: sound.replace("changed", "forged") } },
	);
	bind(root, tested);
	const structureOnly = run(root, "--structure-only");
	expect(structureOnly.code).toBe(0);
	expect(structureOnly.err).toHaveLength(25);
	expect(structureOnly.err.join("\n")).toContain("evidence-unverified T33");

	checkOut(root, tested);
	const confirmed = run(root);
	expect(confirmed.code).toBe(1);
	expect(confirmed.err).toHaveLength(24);
	expect(confirmed.err.filter((line) => !line.includes("evidence-unbound"))).toEqual([]);
	expect(confirmed.out).toEqual(["launch threats: 0 structure problems, 24 open rows"]);
	expectEveryRow(root, (...args) => run(root, ...args));

	checkOut(root, renamed);
	const refusedRow = run(root);
	expect(refusedRow.code).toBe(1);
	expect(refusedRow.err.flatMap((line) => / (\S+ (?:T33|E01))$/.exec(line)?.[1] ?? [])).toEqual([
		"evidence-refused T33",
		"evidence-test-missing E01",
		"evidence-stale E01",
	]);
	expect(refusedRow.out).toEqual(["launch threats: 0 structure problems, 25 open rows"]);
	expectEveryRow(root, (...args) => run(root, ...args));
});

test("a commit answers for its own files and history", () => {
	const root = repository();
	const other = "packages/protocol/test/other.test.ts";
	const [tested = "", later = "", edited = "", elsewhere = ""] = commits(
		root,
		{ files: { [testFile]: sound } },
		{ parent: 0, files: { [other]: sound } },
		{ parent: 1, files: { [testFile]: `${sound}// A later edit.\n` } },
		{ parent: 1, files: { [testFile]: { link: sound }, [other]: undefined } },
	);
	checkOut(root, later);
	const first = checkedOut(root);
	expect(first.text(testFile)).toBe(sound);
	expect(first.text(path.posix.dirname(testFile))).toBeUndefined();
	expect(first.contains(tested)).toBe(true);
	expect(first.contains(later)).toBe(true);
	expect(first.contains(edited)).toBe(false);
	expect(first.unchangedSince(tested, testFile)).toBe(true);

	checkOut(root, edited);
	expect(checkedOut(root).unchangedSince(later, testFile)).toBe(false);

	checkOut(root, elsewhere);
	const last = checkedOut(root);
	expect(last.contains(edited)).toBe(false);
	expect(last.contains("0123456789abcdef0123456789abcdef01234567")).toBe(false);
	expect(last.text(testFile)).toBeUndefined();
	expect(last.text(other)).toBeUndefined();
});

test("an unsound document exits 1 in both modes and names no text", () => {
	const root = repository();
	checkOut(root, commits(root, { files: { [testFile]: sound } })[0]);
	bind(root);
	const file = path.join(root, ledgerFile);
	writeFileSync(file, readFileSync(file, "utf8").replace("| passed |", "| CANARY |"));
	for (const args of [[root], [root, "--structure-only"]]) {
		const { code, out, err } = run(...args);
		expect(code).toBe(1);
		expect(out.join()).toMatch(/^launch threats: 1 structure problem, 25 open rows/);
		expect(err[0]).toMatch(/^docs\/threat-model\.md:\d+: evidence-result E01$/);
		expect(err.join("\n")).not.toContain("CANARY");
	}
});

test("refuses a missing, linked, undecodable or oversized ledger", () => {
	const root = repository();
	const moved = path.join(path.dirname(root), "docs");
	renameSync(path.join(root, "docs"), moved);
	expect(run(root, "--structure-only")).toEqual(refused);
	symlinkSync(moved, path.join(root, "docs"), "junction");
	expect(run(root, "--structure-only")).toEqual(refused);
	unlinkSync(path.join(root, "docs"));
	renameSync(moved, path.join(root, "docs"));
	expect(run(root, "--structure-only").code).toBe(0);
	const ledger = readFileSync(path.join(root, ledgerFile));
	for (const bytes of [
		Buffer.concat([ledger, Buffer.from([0xff])]),
		Buffer.concat([ledger, Buffer.alloc(3 * 1024 * 1024 - ledger.length, "\n")]),
	]) {
		writeFileSync(path.join(root, ledgerFile), bytes);
		expect(run(root, "--structure-only")).toEqual(refused);
	}
	expect(run(path.join(root, "docs"), "--structure-only")).toEqual(refused);
});

test("prints its usage for arguments that it does not know", () => {
	for (const args of [
		[],
		["--structure-only"],
		[".", "--unknown"],
		[".", "extra"],
		[".", "--structure-only", "extra"],
		[".", "--", "--", "--structure-only"],
	])
		expect(run(...args), args.join(" ")).toEqual({ code: 2, out: [], err: [usage] });
	for (const args of [["--help"], ["-h"], ["../..", "--", "--help"]])
		expect(run(...args), args.join(" ")).toEqual({ code: 0, out: [usage], err: [] });
});
