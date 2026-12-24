import { existsSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { type TempRepo, tempRepo } from "./temp-repo.ts";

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
