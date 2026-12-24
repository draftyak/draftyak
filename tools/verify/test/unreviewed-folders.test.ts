import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { unreviewedFolders } from "../lib/gate.ts";
import { gateRefusals } from "./gate-run.ts";
import type { TempRepo } from "./temp-repo.ts";

// The folders whose code isn't reviewed yet (tools/verify/unreviewed-folders.json): what the gate
// can't follow in a file there isn't refused, and everything else is held as anywhere.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

const LIST = "tools/verify/unreviewed-folders.json";
const listed = (...folders: unknown[]): Record<string, string> => ({
	[LIST]: `${JSON.stringify(folders)}\n`,
});

// Files the gate can't follow: a start of a program, a runner config's key, and a script.
const START =
	'import { execFileSync } from "node:child_process";\nexecFileSync("sh", ["./x.sh"]);\n';
const CONFIG = "export default { test: { fsModuleCache: true } };\n";
const unread = (folder: string): Record<string, string> => ({
	[`${folder}/src/start.ts`]: START,
	[`${folder}/vitest.config.ts`]: CONFIG,
	[`${folder}/package.json`]: `${JSON.stringify({ name: folder.replace("/", "-"), scripts: { go: "./x.sh" } })}\n`,
});
const refused = (folder: string): string[] => [
	`${folder}/package.json (unsupported)`,
	`${folder}/src/start.ts (unsupported)`,
	`${folder}/vitest.config.ts (unsupported)`,
];

describe("a folder whose code isn't reviewed yet", () => {
	it("has what the gate can't follow passed there, and refused in every other folder", async () => {
		const files = { ...unread("packages/s"), ...unread("tools/s") };
		const refusals = async (...folders: string[]): Promise<string[]> => [
			...new Set(await gateRefusals(repos, { ...files, ...listed(...folders) })),
		];
		expect(await refusals()).toEqual([...refused("packages/s"), ...refused("tools/s")]);
		expect(await refusals("packages")).toEqual(refused("tools/s"));
		expect(await refusals("packages", "tools/s")).toEqual([]);
	}, 120_000);

	it("has what the gate can follow there held as anywhere", async () => {
		const files = {
			"packages/s/src/a.ts": 'await import("./gen/x.mjs");\n',
			"packages/s/src/b.ts": 'await import("../../../../x.mjs");\n',
			"packages/s/src/c.test.ts": "export {};\n",
			"packages/s/src/__snapshots__/c.test.ts.snap": "globalThis.ran = 1;\n",
			"packages/s/.env": "A=1\n",
			"packages/s/repo/HEAD": "ref: refs/heads/main\n",
		};
		const ignored = { "packages/s/src/gen/x.mjs": "export {};\n" };
		const held = await gateRefusals(repos, files, ignored);
		expect(held).toEqual(
			expect.arrayContaining([
				"packages/s/repo/HEAD (unsupported)",
				"packages/s/src/__snapshots__/c.test.ts.snap (unsupported)",
				"packages/s/src/b.ts (outside)",
				"packages/s/src/gen/x.mjs (unlisted)",
			]),
		);
		expect(await gateRefusals(repos, { ...files, ...listed("packages") }, ignored)).toEqual(held);
	}, 120_000);

	it("has a Cargo file and Rust source the gate can't follow refused as anywhere", async () => {
		const files = {
			"packages/s/Cargo.toml": '[package]\nname = "s"\nversion = "0.0.0"\nbuild = "build.txt"\n',
			"packages/s/src/lib.rs": 'include!(concat!(env!("OUT_DIR"), "x.rs"));\n',
		};
		const held = await gateRefusals(repos, files);
		expect(held).toEqual(
			expect.arrayContaining([
				"packages/s/Cargo.toml (unsupported)",
				"packages/s/src/lib.rs (unsupported)",
			]),
		);
		expect(await gateRefusals(repos, { ...files, ...listed("packages") })).toEqual(held);
	}, 120_000);

	it("is named by its whole path as git lists it, and a list in another form names none", () => {
		const held = unreviewedFolders('["packages", "tools/s"]');
		expect(["packages/a.ts", "packages/p/a.ts", "tools/s/a.ts"].filter(held)).toHaveLength(3);
		const others = ["packagesx/a.ts", "tools/a.ts", "tools/st/a.ts", "a.ts", "Packages/a.ts"];
		expect([...others, "pac\u212aages/a.ts"].filter(held)).toEqual([]);
		for (const text of [
			null,
			"",
			"{}",
			'["packages", 1]',
			'["packages", ""]',
			'["packages", "."]',
			'["packages", "../packages"]',
			'["packages", "tools/*"]',
			'["packages", "tools/"]',
			'["packages", "/tools"]',
		]) {
			expect([text, unreviewedFolders(text)("packages/p/a.ts")]).toEqual([text, false]);
		}
	});

	it("is one of the later milestones', none of them a folder this code was written with", () => {
		const own = readFileSync(path.join(import.meta.dirname, "..", "..", "..", LIST), "utf8");
		const tools = [
			"bundle-hub",
			"calendar-goldens",
			"doctor",
			"egress-recorder",
			"installers",
			"launch-checks",
			"mcp-conformance",
			"mcpb",
			"native-app-release",
			"native-dependency-policy",
			"openapi-drift",
			"packaging",
			"release-guard",
			"transport-tests",
		];
		const folders = [
			"apps",
			"docker",
			"packages",
			"plugins",
			...tools.map((name) => `tools/${name}`),
		];
		expect(JSON.parse(own)).toEqual(folders);
		expect(folders.map((folder) => `${folder}/a.ts`).filter(unreviewedFolders(own))).toHaveLength(
			18,
		);
	});
});
