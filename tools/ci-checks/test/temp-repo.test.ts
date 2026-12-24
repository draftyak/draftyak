import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { type TempRepo, tempRepo } from "./temp-repo.ts";

// git's default global excludes and attributes files as a machine may hold them under
// XDG_CONFIG_HOME: every file ignored, every file's text attribute unset.
const machine = mkdtempSync(path.join(tmpdir(), "draftyak-machine-"));
mkdirSync(path.join(machine, "git"));
writeFileSync(path.join(machine, "git", "ignore"), "*\n");
writeFileSync(path.join(machine, "git", "attributes"), "* -text\n");
afterAll(() => rmSync(machine, { recursive: true, force: true, maxRetries: 5 }));

const repos: TempRepo[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const repo of repos.splice(0)) repo.remove();
});

describe("tempRepo", () => {
	it("lists and reads attributes as git does with no global excludes or attributes file, whatever the machine holds", () => {
		vi.stubEnv("XDG_CONFIG_HOME", machine);
		const repo = tempRepo();
		repos.push(repo);
		repo.write("a.ts", "a\n");
		const seen = (): string[] => [
			repo.git("ls-files", "-o", "--exclude-standard"),
			repo.git("check-attr", "text", "--", "a.ts"),
		];
		expect(seen()).toEqual(["a.ts", "a.ts: text: unspecified"]);
		// Without the repository's own two settings, git reads the machine's files.
		repo.git("config", "--unset", "core.excludesFile");
		repo.git("config", "--unset", "core.attributesFile");
		expect(seen()).toEqual(["", "a.ts: text: unset"]);
	});

	it("ignores the calling Git repository and index when creating a fixture", () => {
		const caller = tempRepo();
		let fixture: TempRepo | undefined;
		try {
			const callerHead = caller.commit("test: establish the caller");
			const callerIndex = path.join(caller.dir, "inherited-index");
			vi.stubEnv("GIT_DIR", path.join(caller.dir, ".git"));
			vi.stubEnv("GIT_WORK_TREE", caller.dir);
			vi.stubEnv("GIT_INDEX_FILE", callerIndex);

			fixture = tempRepo();
			expect(existsSync(path.join(fixture.dir, ".git", "HEAD"))).toBe(true);
			fixture.write("fixture.txt", "DYTEST fixture only\n");
			const fixtureHead = fixture.commit("test: commit in the fixture");
			expect(fixture.git("show", "HEAD:fixture.txt")).toBe("DYTEST fixture only");
			expect(fixtureHead).not.toBe(callerHead);
			expect(caller.git("rev-parse", "HEAD")).toBe(callerHead);
			expect(existsSync(callerIndex)).toBe(false);
		} finally {
			vi.unstubAllEnvs();
			fixture?.remove();
			caller.remove();
		}
	});
});
