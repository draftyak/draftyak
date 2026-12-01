import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";

const cli = fileURLToPath(new URL("../src/issues-cli.ts", import.meta.url));
const roots: string[] = [];
const env = Object.fromEntries(
	Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
);
const labels = "- name: good first issue\n";
const shared = `# Drafts
## Fields shared by all twelve drafts
- **Classification:** optional nonsecurity pilot documentation.
- **Proposed owner/reviewer:** Maintainer, pending explicit acceptance.
- **Status:** not created as a GitHub issue by this catalog; unapproved, unassigned and not ready.
- **Suggested existing labels:** \`good first issue\`, subject to review.
- **Future acceptance:** Review each draft.
- **Data boundary:** Synthetic input.
- **Inventory boundary:** Public inventory is separate.
`;
const catalog =
	shared +
	Array.from({ length: 12 }, (_, index) => {
		const number = index + 1;
		return `## ${number}. Example ${number}
- **Problem and scope:** Document an example.
- **Proposed future path:** \`docs/example-${number}.md\`.
- **Deliverable:** A short example.
- **Prerequisites:** Reviewed input.
- **Acceptance observations:** A maintainer checks it.
`;
	}).join("") +
	"## Remaining M11.12 and launch gates\n";

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repository(drafts: string, definitions?: string): string {
	const root = mkdtempSync(path.join(tmpdir(), "draftyak-issue-drafts-"));
	roots.push(root);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, stdio: "pipe" });
	git("-c", "init.templateDir=", "init", "-q");
	mkdirSync(path.join(root, "docs/community"), { recursive: true });
	mkdirSync(path.join(root, ".github"));
	writeFileSync(path.join(root, "docs/community/good-first-issues.md"), drafts);
	if (definitions !== undefined) writeFileSync(path.join(root, ".github/labels.yml"), definitions);
	git("-c", "core.autocrlf=false", "add", "--", "docs", ".github");
	git(
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"-c",
		"commit.gpgSign=false",
		"-c",
		"core.hooksPath=.empty-hooks",
		"commit",
		"-qm",
		"fixture",
	);
	return root;
}

function run(cwd: string, ...args: string[]) {
	return spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" });
}

test("reads the committed drafts and labels from a package subdirectory", () => {
	const root = repository(catalog, labels);
	writeFileSync(path.join(root, ".github/labels.yml"), "uncommitted edit");
	const result = run(path.join(root, "docs/community"));
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toContain("0 problems");
	expect(result.stdout).toContain(
		"Public issue inventory and owner approval require separate verification",
	);
});

test("reports structural and label findings with a failing status", () => {
	const root = repository(catalog.replace("## 1. Example 1", "## 7. Example 1"), "- name: other\n");
	const result = run(root);
	expect(result.status, result.stderr).toBe(1);
	expect(result.stderr).toMatch(/good-first-issues\.md:\d+: draft headings/);
	expect(result.stderr).toContain("suggested labels must name distinct defined labels");
});

test.each([undefined, "- name: first\n  name: duplicate\n"])(
	"rejects missing or malformed committed labels",
	(definitions) => {
		const result = run(repository(catalog, definitions));
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("invalid committed input");
	},
);

test("unexpected arguments cannot turn the check into a public action", () => {
	const result = run(tmpdir(), "--publish");
	expect(result.status).toBe(2);
	expect(result.stderr).toContain(
		"pnpm --filter @draftyak/launch-checks --fail-if-no-match run issues",
	);
});

test.each(["--help", "-h"])("prints %s without requiring repository input", (flag) => {
	const root = mkdtempSync(path.join(tmpdir(), "draftyak-issue-help-"));
	roots.push(root);
	const result = run(root, flag);
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toContain(
		"usage: pnpm --filter @draftyak/launch-checks --fail-if-no-match run issues",
	);
	expect(result.stderr).toBe("");
	expect(result.stdout).not.toContain("0 problems");
	expect(result.stdout).not.toContain("0 findings");
	expect(result.stdout).not.toContain("Committed issue-draft structure and labels");
});

test("rejects help mixed with an unknown argument", () => {
	const root = mkdtempSync(path.join(tmpdir(), "draftyak-issue-help-"));
	roots.push(root);
	const result = run(root, "--help", "--unexpected-argument");
	expect(result.status).toBe(2);
	expect(result.stderr).toContain(
		"usage: pnpm --filter @draftyak/launch-checks --fail-if-no-match run issues",
	);
	expect(result.stdout).toBe("");
});
