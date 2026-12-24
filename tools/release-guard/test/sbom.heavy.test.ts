import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { NATIVE_INTEGRITY, NATIVE_NAME, NATIVE_VERSION } from "../../bundle-hub/src/bundle.ts";
import { guard } from "../src/guard.ts";
import { inventory, read } from "../src/integrity.ts";
import { nodeHeavyInput } from "./helpers/node-heavy-input.ts";

const repo = path.resolve(import.meta.dirname, "../../..");

// The desktop program isn't in this repository yet. Its transport crate has the largest graph here.
const shipped = {
	schemaVersion: 1,
	npm: [
		"apps/cli",
		"apps/hub",
		"apps/web",
		"plugins/ai-chat-completions",
		"plugins/ai-messages-api",
		"plugins/ai-responses-api",
		"plugins/channel-gmail",
		"plugins/channel-slack",
	],
	cargo: { manifest: "crates/draftyak-transport/Cargo.toml", features: [] },
};

function run(command: string, args: readonly string[]): void {
	const { error, status, stderr } = spawnSync(command, args, {
		cwd: repo,
		encoding: "utf8",
		timeout: 240_000,
		windowsHide: true,
	});
	expect(error).toBeUndefined();
	expect(status, stderr).toBe(0);
}

it("lists this repository's real packages and crates offline, and passes the guard's notice check", () => {
	const node = nodeHeavyInput(process.env.DRAFTYAK_TEST_NODE_CACHE, process.platform, process.arch);
	const { root, platform, arch } = node.source;
	const cache = path.resolve(import.meta.dirname, "../.cache");
	mkdirSync(cache, { recursive: true });
	const scratch = mkdtempSync(path.join(cache, "sbom-heavy-"));
	try {
		const stage = path.join(scratch, "stage");
		const input = path.join(scratch, "shipped.json");
		mkdirSync(stage);
		writeFileSync(input, JSON.stringify(shipped));
		writeFileSync(path.join(stage, "LICENSE.node"), read(root, `${platform}-${arch}/LICENSE`));
		writeFileSync(
			path.join(stage, "bundle.json"),
			JSON.stringify({
				version: "0.1.0",
				target: { platform, arch },
				node: { version: node.version },
				native: { name: NATIVE_NAME, version: NATIVE_VERSION, integrity: NATIVE_INTEGRITY },
			}),
		);
		const files = (out: string): readonly [string, string] => {
			const cli = path.resolve(import.meta.dirname, "../src/notices-cli.ts");
			run(process.execPath, [cli, "--stage", stage, "--input", input, "--out", out]);
			return [
				readFileSync(path.join(out, "bom.cdx.json"), "utf8"),
				readFileSync(path.join(out, "THIRD_PARTY_NOTICES"), "utf8"),
			];
		};
		// Not every job that runs this suite has the crates. The generator never downloads any.
		run("cargo", ["fetch", "--locked", "--manifest-path", "crates/Cargo.toml"]);
		const [bom, notices] = files(stage);
		expect(files(path.join(scratch, "again"))).toEqual([bom, notices]);

		const components: readonly { readonly purl: string }[] = JSON.parse(bom).components;
		const names = new Set(components.map(({ purl }) => purl.slice(0, purl.lastIndexOf("@"))));
		for (const name of [
			"cargo/ring",
			"cargo/rustls",
			"generic/node",
			"generic/sqlite",
			"generic/sqlite3mc",
			"npm/%40modelcontextprotocol/client",
			`npm/${NATIVE_NAME}`,
			"npm/react-dom",
			"npm/zod",
		])
			expect(names).toContain(`pkg:${name}`);
		for (const name of ["cargo/draftyak-protocol", "npm/typescript", "npm/vitest"])
			expect(names).not.toContain(`pkg:${name}`);
		for (const folder of [repo, homedir()])
			for (const spelling of [folder, folder.replaceAll("\\", "/")])
				expect(`${bom}${notices}`.includes(spelling), spelling).toBe(false);

		const report = guard(
			{
				schemaVersion: 1,
				version: "0.1.0",
				artifacts: inventory(stage),
				npm: [],
				notices: { path: "THIRD_PARTY_NOTICES", sbom: "bom.cdx.json" },
			},
			{ root: stage, repo, scope: "artifacts" },
		);
		expect(report.checks).toContain("sbom-notices");
		process.stdout.write(
			`${JSON.stringify({ check: "release-notices", target: `${platform}-${arch}`, components: components.length })}\n`,
		);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}, 900_000);
