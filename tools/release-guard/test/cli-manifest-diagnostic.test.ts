import { afterEach, expect, it, vi } from "vitest";
import { main } from "../src/cli.ts";
import { guardRelease } from "../src/guard.ts";
import { read } from "../src/integrity.ts";

vi.mock("../src/guard.ts", () => ({ guardRelease: vi.fn() }));
vi.mock("../src/integrity.ts", () => ({ localPath: (value: string) => value, read: vi.fn() }));

const args = [
	"--manifest",
	"fixture/release.json",
	"--root",
	"fixture/stage",
	"--repo",
	"fixture/repo",
	"--scope",
	"artifacts",
	"--json",
];

afterEach(() => {
	vi.restoreAllMocks();
	vi.resetAllMocks();
});

it("refuses malformed manifests with a fixed diagnostic", async () => {
	vi.mocked(read).mockReturnValue(Buffer.from("not a JSON document"));
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	expect(await main(args)).toBe(2);
	expect(error).toHaveBeenCalledExactlyOnceWith("release-guard: invalid release manifest JSON");
	expect(guardRelease).not.toHaveBeenCalled();
});

it("still submits parsed manifests to the release guard", async () => {
	vi.mocked(read).mockReturnValue(Buffer.from('{"version":"0.0.0"}'));
	vi.mocked(guardRelease).mockResolvedValue({ scope: "artifacts", findings: [], checks: [] });
	vi.spyOn(console, "log").mockImplementation(() => {});
	expect(await main(args)).toBe(0);
	expect(guardRelease).toHaveBeenCalledExactlyOnceWith(
		{ version: "0.0.0" },
		{ root: "fixture/stage", repo: "fixture/repo", scope: "artifacts" },
	);
});

it("preserves manifest read diagnostics", async () => {
	vi.mocked(read).mockImplementation(() => {
		throw new Error("release manifest unavailable");
	});
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	expect(await main(args)).toBe(2);
	expect(error).toHaveBeenCalledExactlyOnceWith("release-guard: release manifest unavailable");
	expect(guardRelease).not.toHaveBeenCalled();
});
