import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, expect, it } from "vitest";
import { tar } from "../../fetch-node/test/archives.ts";
import { guard } from "../src/guard.ts";
import { inventory } from "../src/integrity.ts";

const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-release-json-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let counter = 0;

const marker = "private-marker";
const malformed = `${marker} is not JSON`;

function fixture(files: Record<string, string | Uint8Array>): { stage: string; repo: string } {
	const folder = path.join(base, String(counter++));
	const stage = path.join(folder, "stage");
	const repo = path.join(folder, "repo");
	mkdirSync(stage, { recursive: true });
	mkdirSync(repo);
	for (const [file, content] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(stage, file)), { recursive: true });
		writeFileSync(path.join(stage, file), content);
	}
	return { stage, repo };
}

it("names malformed staged JSON without quoting it", () => {
	const { stage, repo } = fixture({
		"bom.json": malformed,
		"bundle.json": malformed,
		THIRD_PARTY_NOTICES: "Component: example\n",
	});
	const { findings } = guard(
		{
			schemaVersion: 1,
			version: "0.1.0",
			artifacts: inventory(stage),
			npm: [],
			notices: { path: "THIRD_PARTY_NOTICES", sbom: "bom.json" },
		},
		{ root: stage, repo, scope: "full" },
	);
	expect(findings).toContainEqual({ check: "sbom-notices", reason: "invalid JSON: bom.json" });
	expect(findings).toContainEqual({
		check: "release-profile",
		reason: "invalid JSON: bundle.json",
	});
	expect(JSON.stringify(findings)).not.toContain(marker);
});

it("names a missing file without its local path", () => {
	const { stage, repo } = fixture({ "bundle.json": "{}", "payload.bin": "inert" });
	const artifacts = inventory(stage);
	rmSync(path.join(stage, "bundle.json"));
	const { findings } = guard(
		{ schemaVersion: 1, version: "0.1.0", artifacts, npm: [] },
		{ root: stage, repo, scope: "full" },
	);
	expect(findings).toContainEqual({
		check: "release-profile",
		reason: "missing file: bundle.json",
	});
	expect(JSON.stringify(findings)).not.toContain(path.basename(base));
});

it.each([
	["package/package.json", [{ name: "package/package.json", data: malformed }]],
	[
		"package/node_modules/example/package.json",
		[
			{ name: "package/package.json", data: '{"name":"@draftyak/sdk","version":"0.1.0"}' },
			{ name: "package/node_modules/example/package.json", data: malformed },
		],
	],
])("names malformed packed metadata at %s without quoting it", (file, entries) => {
	const { stage, repo } = fixture({ "sdk.tgz": gzipSync(tar(entries)) });
	const { findings } = guard(
		{
			schemaVersion: 1,
			version: "0.1.0",
			artifacts: inventory(stage),
			npm: [{ path: "sdk.tgz", workspace: "packages/sdk" }],
		},
		{ root: stage, repo, scope: "artifacts" },
	);
	expect(findings).toEqual([{ check: "npm:sdk.tgz", reason: `invalid JSON: ${file}` }]);
});
