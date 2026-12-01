import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TempRepo, tempRepo } from "../test/temp-repo.ts";

const cli = fileURLToPath(new URL("./pr-preflight.ts", import.meta.url));
let repo: TempRepo;
function check(...args: string[]) {
	return spawnSync(process.execPath, [cli, ...args], { cwd: repo.dir, encoding: "utf8" });
}

beforeAll(() => {
	repo = tempRepo();
	repo.git("switch", "-c", "m3-12-inbox");
	repo.commit("feat(web): show inbox");
});
afterAll(() => repo.remove());

describe("offline PR metadata preflight", () => {
	it("checks the current branch and commit subject without a remote", () => {
		const result = check("--base", "m3");
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("m3-12-inbox into m3 (feat(web): show inbox)");
	});

	it("accepts a proposed title and body before creating the pull request", () => {
		repo.write("body.md", "Updates the message list.\n");
		const result = check(
			"--base",
			"m3",
			"--title",
			"fix(web): refresh inbox",
			"--body-file",
			"body.md",
		);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("(fix(web): refresh inbox)");
	});

	it("shows usage and requires an explicit base", () => {
		const help = check("--help");
		expect(help.status).toBe(0);
		const forwarded = check("--", "--help");
		expect(forwarded.status).toBe(0);
		expect(forwarded.stdout).toBe(help.stdout);
		expect(check("--", "--help", "--base", "m3").status).toBe(2);
		const result = check();
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("--base");
	});

	it("validates the actual proposed base, title and saved body", () => {
		const trailer = ["Generated", "with a test fixture"].join(" ");
		repo.write("body with spaces.md", `Change overview\n${trailer}\n`);
		const result = check(
			"--base",
			"m2",
			"--title",
			"missing type",
			"--body-file",
			"body with spaces.md",
		);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("m3-12-inbox into m2");
		expect(result.stderr).toContain("missing type");
		expect(result.stderr).toContain("attribution line");
	});

	it("reports a missing body file as an input error", () => {
		expect(check("--base", "m3", "--body-file", "missing.md").status).toBe(2);
	});

	it("rejects an unnumbered topic and explains a detached checkout", () => {
		const initial = repo.git("branch", "--show-current");
		try {
			repo.git("switch", "-c", "m3-inbox");
			expect(check("--base", "m3").status).toBe(1);
			repo.git("switch", "--detach", "HEAD");
			const result = check("--base", "m3");
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("Check out the branch");
		} finally {
			repo.git("switch", initial);
		}
	});
});
