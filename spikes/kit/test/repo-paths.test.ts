import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { git, gitPaths, isLinkedWorktree } from "../repo.ts";

vi.mock("node:child_process", { spy: true });

const pathCases = [
	{ description: "an ordinary repository path", suffix: "" },
	{ description: "a trailing nonbreaking space in the repository path", suffix: "\u00a0" },
];
if (process.platform !== "win32") {
	pathCases.push({
		description: "a trailing carriage return in the repository path",
		suffix: "\r",
	});
}

it.each(pathCases)("preserves $description", ({ suffix }) => {
	const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "draftyak-repo-paths-")));
	try {
		const directory = path.join(root, `repo${suffix}`);
		mkdirSync(directory);
		expect(git(directory, "init", "--quiet").code).toBe(0);
		const gitDirectory = path.join(directory, ".git");
		expect(gitPaths(directory)).toEqual({
			gitDir: gitDirectory,
			commonDir: gitDirectory,
			toplevel: directory,
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("still sees a linked worktree when its name ends in a line break", () => {
	const stdout = "/r/main/.git/worktrees/wt\n/r/main/.git\n/r/wt\n\n";
	const listed = { pid: 0, output: [], status: 0, signal: null, stdout, stderr: "" };
	vi.mocked(spawnSync).mockReturnValueOnce(listed);
	const paths = gitPaths("/r/wt\n");
	expect(paths && isLinkedWorktree(paths)).toBe(true);
});
