import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { HELPERS } from "../../verify/lib/bootstrap.ts";
import { sourceCopies } from "../test/source-copies.ts";
import {
	areaNames,
	type Changed,
	changedFiles,
	classify,
	consumingSpikes,
	rustWorkspace,
	type SelectionOrigin,
	untestedRust,
	type WorkspacePackage,
	workspacePackages,
} from "./changes.ts";

const root = mkdtempSync(path.join(tmpdir(), "draftyak-changes-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const tree: Record<string, string> = {
	"spikes/s01/package.json": "{}",
	"spikes/s05/package.json": "{}",
	"spikes/s05/rust/Cargo.toml": "[workspace]\nmembers = ['ekm']\n",
	"spikes/s05/rust/ekm/Cargo.toml": "[package]\nname = 'ekm'\n",
	"spikes/clock/package.json": "{}",
	"spikes/clock/jiff/Cargo.toml": "[package]\nname = 'jiff-check'\n",
};
for (const [file, content] of Object.entries(tree)) {
	mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
	writeFileSync(path.join(root, file), content);
}
const manifests = Object.keys(tree).filter((file) => file.endsWith("Cargo.toml"));
const fixtureGraph: readonly WorkspacePackage[] = ["spikes/s01", "spikes/s05", "spikes/clock"].map(
	(folder) => ({ folder, dependencies: [] }),
);
const fixtureClassify = (files: readonly string[]) =>
	classify(
		files,
		root,
		() => manifests,
		() => fixtureGraph,
	);
// The shard's own steps, its plan, receipt and browser setup, the helpers they and changes.ts import,
// and fetch-node's files, which every spike's heavy step runs.
const sharedSpikeSteps = [
	"tools/ci-checks/src/heavy-shards.ts",
	"tools/ci-checks/src/browser-setup.ts",
	"tools/ci-checks/src/lib.ts",
	"tools/fetch-node/fetch-node.mjs",
	"tools/fetch-node/versions.json",
];
// A spike's notes and its evidence, which its unit tests read, each one docs once read.
const spikeRecords = [
	"spikes/s01/notes/session.md",
	"spikes/s01/Notes/rate-limits.md",
	"spikes/s01/evidence/a.json",
	"spikes/s01/evidence/A.JSON",
];

describe("transitive consuming spikes", () => {
	const graph: readonly WorkspacePackage[] = [
		{ folder: "spikes/kit", dependencies: [] },
		{ folder: "spikes/s02-plugin-sandbox", dependencies: ["spikes/kit"] },
		{ folder: "spikes/s05-desktop", dependencies: ["spikes/s02-plugin-sandbox"] },
		{ folder: "spikes/s11-python-runtime", dependencies: ["spikes/s02-plugin-sandbox"] },
		{ folder: "spikes/s07-siwc", dependencies: ["spikes/kit"] },
		{ folder: "tools/bridge", dependencies: ["spikes/s11-python-runtime"] },
		{ folder: "spikes/downstream", dependencies: ["tools/bridge"] },
		{ folder: "spikes/unrelated", dependencies: [] },
	];

	it("selects S5/S11 and transitive consumers through a non-spike package for an S2 change", () => {
		expect(consumingSpikes(["spikes/s02-plugin-sandbox"], graph)).toEqual([
			"spikes/downstream",
			"spikes/s02-plugin-sandbox",
			"spikes/s05-desktop",
			"spikes/s11-python-runtime",
		]);
	});

	it("selects every consuming suite for kit without treating an external dependency as a workspace edge", () => {
		expect(consumingSpikes(["spikes/kit"], graph)).toEqual(
			graph
				.filter((pkg) => pkg.folder.startsWith("spikes/") && pkg.folder !== "spikes/unrelated")
				.map((pkg) => pkg.folder)
				.sort(),
		);
	});

	it("terminates cycles and deduplicates multiple changed paths", () => {
		const cycle = graph.map((pkg) =>
			pkg.folder === "spikes/s02-plugin-sandbox"
				? { ...pkg, dependencies: [...pkg.dependencies, "spikes/s05-desktop"] }
				: pkg,
		);
		expect(
			consumingSpikes(["spikes/s02-plugin-sandbox", "spikes/s02-plugin-sandbox"], cycle),
		).toEqual(consumingSpikes(["spikes/s02-plugin-sandbox"], graph));
	});

	it("selects all current spikes when a changed package is deleted or missing from metadata", () => {
		expect(consumingSpikes(["spikes/deleted"], graph)).toEqual(
			graph
				.filter((pkg) => pkg.folder.startsWith("spikes/"))
				.map((pkg) => pkg.folder)
				.sort(),
		);
	});

	it("refuses duplicate folders or unsafe metadata rather than producing selectors", () => {
		for (const extra of [
			graph[0],
			{ folder: "spikes/../escape", dependencies: [] },
			{ folder: "spikes/unsafe name", dependencies: [] },
		]) {
			expect(() => consumingSpikes(["spikes/kit"], [...graph, extra as WorkspacePackage])).toThrow(
				"invalid or ambiguous workspace selection metadata",
			);
		}
	});

	it("derives Rust setup from the final consuming set for kit and S2", () => {
		const files = [
			"spikes/s05-desktop/rust/Cargo.toml",
			"spikes/s11-python-runtime/rust/Cargo.toml",
		];
		for (const file of files) {
			mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
			writeFileSync(path.join(root, file), "[workspace]\n");
		}
		for (const changed of ["spikes/kit/run.ts", "spikes/s02-plugin-sandbox/src/spawn.ts"]) {
			const selected = classify(
				[changed],
				root,
				() => files,
				() => graph,
			);
			expect(selected.spikes).toContain("spikes/s05-desktop");
			expect(selected.spikes).toContain("spikes/s11-python-runtime");
			expect(selected.rust).toEqual(["spikes/s05-desktop/rust", "spikes/s11-python-runtime/rust"]);
		}
	});

	it.each([
		"pnpm-lock.yaml",
		"package.json",
		"pnpm-workspace.yaml",
		".node-version",
		"vitest.shared.ts",
		"tsconfig.base.json",
		"turbo.json",
		// The reserved controls, the input gate, the pre-install check and the opted-in proof.
		"reserved-tests.ts",
		"tools/verify/gate.ts",
		"tools/verify/lib/gate.ts",
		"tools/verify/lib/bootstrap.ts",
		"tools/verify/lib/listing.ts",
		"tools/verify/lib/references.ts",
		"tools/verify/lib/discovery.ts",
		"tools/verify/lib/safe-fs.ts",
		"tools/verify/lib/rust-source.ts",
		"tools/verify/lib/imports.ts",
		"tools/verify/lib/allowed.ts",
		"tools/verify/reserved-tripwire.ts",
		"tools/verify/preinstall.ts",
		"tools/verify/lib/hooks.ts",
		"tools/verify/lib/workspace-policy.ts",
		"tools/verify/reserved-proof.ts",
		"tools/verify/lib/proof.ts",
		"tools/verify/lib/spawn.ts",
		"tools/verify/lib/tools.ts",
		"tools/verify/reserved-inventory.json",
		// The shard's plan, receipt and browser setup, and fetch-node's files.
		...sharedSpikeSteps,
	])("fans shared %s changes out to every spike", (file) => {
		expect(
			classify(
				[file],
				root,
				() => [],
				() => graph,
			).spikes,
		).toEqual(
			graph
				.filter((pkg) => pkg.folder.startsWith("spikes/"))
				.map((pkg) => pkg.folder)
				.sort(),
		);
	});

	// The heavy steps start spikes through turbo.ts, the opted-in proof and the kit, which runs the
	// gate itself outside a launcher. The kit's own files reach every spike through the graph.
	it("fans out every file the heavy steps' launchers check before loading it", () => {
		const loaded = new Set([
			"tools/verify/turbo.ts",
			"tools/verify/reserved-proof.ts",
			"tools/verify/gate.ts",
			"tools/verify/lib/bootstrap.ts",
			...HELPERS.turbo,
			...HELPERS.proof,
			...HELPERS.gate,
			...HELPERS.kitOff,
			...HELPERS.kitGate,
		]);
		const every = graph
			.filter((pkg) => pkg.folder.startsWith("spikes/"))
			.map((pkg) => pkg.folder)
			.sort();
		const missed = [...loaded]
			.filter((file) => !file.startsWith("spikes/kit/"))
			.filter((file) => {
				const { spikes } = classify(
					[file],
					root,
					() => [],
					() => graph,
				);
				return spikes.join() !== every.join();
			});
		expect(missed).toEqual([]);
	});
});

describe("lockfile workspace metadata", () => {
	const lock = `lockfileVersion: '9.0'\nimporters:\n  .: {}\n  spikes/kit: {}\n  spikes/s02: {}\n  spikes/s05:\n    devDependencies:\n      '@fixture/kit':\n        specifier: workspace:*\n        version: link:../kit\n    dependencies:\n      alias:\n        specifier: workspace:../s02\n        version: link:../s02\n      registry-package:\n        specifier: 1.0.0\n        version: 1.0.0\n  spikes/s07-siwc:\n    devDependencies:\n      '@fixture/kit':\n        specifier: workspace:*\n        version: link:../kit\npackages:\n  ignored: {not: parsed}\n`;

	it("uses runtime and dev link targets, including aliases, without reading package files", () => {
		const graph = workspacePackages(lock);
		expect(graph.find((pkg) => pkg.folder === "spikes/s05")?.dependencies).toEqual([
			"spikes/kit",
			"spikes/s02",
		]);
		expect(consumingSpikes(["spikes/kit"], graph)).toEqual([
			"spikes/kit",
			"spikes/s05",
			"spikes/s07-siwc",
		]);
		expect(workspacePackages(lock.replaceAll("\n", "\r\n"))).toEqual(graph);
	});

	it.each([
		["an escaping link", "link:../kit", "link:../../../../outside"],
		["an absolute link", "link:../kit", "link:/spikes/kit"],
		["an unknown link", "link:../kit", "link:../gone"],
		["an unresolved workspace edge", "version: link:../kit", "version: 1.0.0"],
		["an alias", "spikes/kit: {}", "spikes/kit: *hidden"],
		["a duplicate importer", "spikes/kit: {}", "spikes/kit: {}\n  spikes/kit: {}"],
		["a prototype key", "spikes/kit: {}", "__proto__: {}"],
	])("refuses %s", (_, before, after) => {
		expect(() => workspacePackages(lock.replace(before, after))).toThrow();
	});
});

describe("pilot S12 heavy selection", () => {
	const pilotRoot = path.join(root, "pilot-selection");
	const retainedRust = "spikes/s05-desktop/rust/Cargo.toml";
	mkdirSync(path.dirname(path.join(pilotRoot, retainedRust)), { recursive: true });
	writeFileSync(path.join(pilotRoot, retainedRust), "[workspace]\n");
	// Importer and changed-path metadata only: no postponed implementation is read or created.
	const graph: readonly WorkspacePackage[] = [
		{ folder: "spikes/kit", dependencies: [] },
		{ folder: "spikes/s02-plugin-sandbox", dependencies: ["spikes/kit"] },
		{ folder: "spikes/s05-desktop", dependencies: ["spikes/s02-plugin-sandbox"] },
		{ folder: "spikes/s11-python-runtime", dependencies: ["spikes/s02-plugin-sandbox"] },
		{ folder: "spikes/s12-sms", dependencies: ["spikes/kit"] },
		{ folder: "tools/bridge", dependencies: ["spikes/s12-sms"] },
		{ folder: "spikes/retained-downstream", dependencies: ["tools/bridge"] },
		{ folder: "spikes/s12-sms-neighbor", dependencies: ["spikes/kit"] },
		{ folder: "spikes/unrelated", dependencies: [] },
	];
	const retained = [
		"spikes/kit",
		"spikes/retained-downstream",
		"spikes/s02-plugin-sandbox",
		"spikes/s05-desktop",
		"spikes/s11-python-runtime",
		"spikes/s12-sms-neighbor",
		"spikes/unrelated",
	];
	const select = (files: readonly string[], origin: SelectionOrigin = "diff") =>
		classify(
			files,
			pilotRoot,
			() => [retainedRust],
			() => graph,
			origin,
		);

	it.each(["pnpm-lock.yaml", ".github/workflows/ci.yml", "vitest.shared.ts"])(
		"omits only S12 heavy for a shared %s change",
		(file) => {
			const selected = select([file]);
			expect(selected.spikes).toEqual(retained);
			expect(selected.rust).toEqual(["spikes/s05-desktop/rust"]);
			expect(selected.docsOnly).toBe(false);
			expect(selected.workflows).toBe(file === ".github/workflows/ci.yml");
			expect(areaNames(selected)).not.toContain("spikes/s12-sms");
		},
	);

	it("retains consumers reached through S12 without making S12 heavy eligible", () => {
		const selected = select(["spikes/kit/run.ts"]);
		expect(selected.spikes).toEqual(retained.filter((folder) => folder !== "spikes/unrelated"));
		expect(selected.rust).toEqual(["spikes/s05-desktop/rust"]);
		// The underlying dependency traversal remains generic and preserves the postponed node.
		expect(consumingSpikes(["spikes/kit"], graph)).toContain("spikes/s12-sms");
		expect(consumingSpikes(["spikes/kit"], graph)).toContain("spikes/retained-downstream");
	});

	it("retains conservative unknown-package fallback and malformed-metadata refusal", () => {
		expect(select(["spikes/deleted/src/synthetic.ts"]).spikes).toEqual(retained);
		expect(() =>
			classify(
				["pnpm-lock.yaml"],
				pilotRoot,
				() => [],
				() => [...graph, { folder: "spikes/kit", dependencies: [] }],
			),
		).toThrow("invalid or ambiguous workspace selection metadata");
	});

	it.each([
		"spikes/s12-sms/src/synthetic.ts",
		"spikes/s12-sms/test/synthetic.heavy.test.ts",
		"spikes/s12-sms/package.json",
		"spikes/s12-sms/vitest.config.ts",
		"spikes/s12-sms/notes/synthetic.json",
	])("refuses a direct postponed implementation change %#", (file) => {
		expect(() => select([file])).toThrow(
			"postponed spike implementation requires a separate disposition: spikes/s12-sms",
		);
	});

	it("keeps documentation disposition unchanged", () => {
		const selected = select(["spikes/s12-sms/README.md"]);
		expect(selected.docsOnly).toBe(true);
		expect(areaNames(selected)).toEqual(["docs-only"]);
		expect(selected.spikes).toEqual([]);
	});

	it.each(["spikes/s12-sms/evidence/synthetic.json", "spikes/s12-sms/notes/synthetic.md"])(
		"counts its records as a change without refusing them or selecting its heavy %#",
		(file) => {
			const selected = select([file]);
			expect(selected.docsOnly).toBe(false);
			expect(areaNames(selected)).toEqual(["ts", "spikes/retained-downstream"]);
		},
	);

	it("classifies preserved tracked implementation as metadata without granting a heavy pass", () => {
		const selected = select(
			["pnpm-lock.yaml", "spikes/s12-sms/src/synthetic.ts", retainedRust],
			"tracked-fallback",
		);
		expect(selected.spikes).toEqual(retained);
		expect(selected.rust).toEqual(["spikes/s05-desktop/rust"]);
		expect(selected.ts).toBe(true);
		expect(selected.docsOnly).toBe(false);
		expect(untestedRust(selected)).toEqual([]);
	});

	it("refuses an unknown classification origin at runtime", () => {
		expect(() => select(["pnpm-lock.yaml"], "unrecognized" as SelectionOrigin)).toThrow();
	});

	it.each(["no-base", "diff-failure"] as const)(
		"the actual CLI preserves postponed files during %s fallback",
		(mode) => {
			const cliRoot = path.join(pilotRoot, `cli-${mode}`);
			mkdirSync(cliRoot, { recursive: true });
			writeFileSync(
				path.join(cliRoot, "pnpm-lock.yaml"),
				"lockfileVersion: '9.0'\nimporters:\n  .: {}\n  spikes/kit: {}\n  spikes/retained: {}\n  spikes/s12-sms: {}\n",
			);
			const tracked = [
				"README.md",
				"pnpm-lock.yaml",
				"apps/hub/src/synthetic.ts",
				"spikes/s12-sms/src/preserved.ts",
			];
			const bootstrap = `
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
childProcess.spawnSync = (command, args) => {
	if (command !== "git") throw new Error("Unexpected external command");
	let stdout = "", stderr = "", status = 0;
	if (args[0] === "rev-parse") stdout = ${JSON.stringify(cliRoot)} + "\\n";
	else if (args[0] === "ls-files") stdout = ${JSON.stringify(tracked.join("\0"))};
	else if (args[0] === "diff") { status = 1; stderr = "Synthetic diff unavailable"; }
	else throw new Error("Unexpected git operation");
	return { stdout, stderr, status, signal: null };
};
syncBuiltinESMExports();
`;
			const output = path.join(cliRoot, "outputs");
			const summary = path.join(cliRoot, "summary");
			const result = spawnSync(
				process.execPath,
				[
					"--import",
					`data:text/javascript;base64,${Buffer.from(bootstrap).toString("base64")}`,
					path.join(import.meta.dirname, "changes.ts"),
				],
				{
					cwd: cliRoot,
					encoding: "utf8",
					windowsHide: true,
					timeout: 10_000,
					maxBuffer: 1024 * 1024,
					env: {
						...process.env,
						BASE_SHA: mode === "no-base" ? "" : "synthetic-base",
						HEAD_SHA: "HEAD",
						GITHUB_EVENT_NAME: "push",
						GITHUB_OUTPUT: output,
						GITHUB_STEP_SUMMARY: summary,
					},
				},
			);
			expect(result.error).toBeUndefined();
			expect(result.signal).toBeNull();
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toContain("so every retained area");
			const disposition =
				"spikes/s12-sms test:heavy is postponed and not run for the desktop pilot.";
			expect(result.stdout).toContain(disposition);
			const text = readFileSync(output, "utf8");
			expect(text).toContain("docs-only=false");
			expect(text).toContain("spikes/kit\nspikes/retained\n");
			expect(text).not.toContain("spikes/s12-sms");
			const reported = readFileSync(summary, "utf8");
			expect(reported).toContain(disposition);
			expect(reported).not.toContain("- spikes/s12-sms");
		},
	);
});

describe("changed areas", () => {
	it("selects synthetic shared-root consumers before Rust derivation", () => {
		expect(fixtureClassify(["pnpm-lock.yaml"]).spikes).toEqual([
			"spikes/clock",
			"spikes/s01",
			"spikes/s05",
		]);
	});
	it.each([
		["spikes/s05/rust/ekm/src/lib.rs", "spikes/s05/rust"],
		["spikes/s05/rust/ekm/Cargo.toml", "spikes/s05/rust"],
		["spikes/clock/jiff/src/main.rs", "spikes/clock/jiff"],
		["spikes/clock/jiff/Cargo.toml", "spikes/clock/jiff"],
		["tools/ci-checks/src/dco.ts", undefined],
		["Cargo.toml", undefined],
	])("keeps relative Rust ancestor selection for %s", (file, expected) => {
		expect(rustWorkspace(root, file)).toBe(expected);
	});

	it.each(["/synthetic/member/src/lib.rs", "/Cargo.toml", "/", "//synthetic/member/src/lib.rs"])(
		"rejects POSIX absolute Rust paths before manifest probes: %s",
		(file) => {
			const script = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { classify, rustWorkspace } = await import(${JSON.stringify(new URL("./changes.ts", import.meta.url).href)});
let probes = 0;
fs.existsSync = () => {
	if (++probes > 32) throw new Error("Synthetic manifest-probe budget exhausted");
	return false;
};
fs.readFileSync = () => { throw new Error("Unexpected manifest read"); };
syncBuiltinESMExports();
for (const check of [
	() => rustWorkspace(process.argv[2], process.argv[1]),
	() => classify([process.argv[1]], process.argv[2], () => []),
]) {
	assert.throws(check, /^Error: Rust workspace paths must be repository-relative$/,
		"Absolute paths must be rejected before filesystem probes");
}
assert.equal(probes, 0, "Absolute paths must perform zero manifest probes");
console.log("absolute paths rejected without manifest probes");
`;
			const result = spawnSync(
				process.execPath,
				["--input-type=module", "-e", script, file, root],
				{
					encoding: "utf8",
					timeout: 5_000,
					windowsHide: true,
				},
			);
			expect(result.error, "The bounded child must complete without a timeout").toBeUndefined();
			expect(result.signal).toBeNull();
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout.trim()).toBe("absolute paths rejected without manifest probes");
		},
	);

	it.each([
		[["README.md", "docs/x.md", "LICENSE", "NOTICE", "spikes/s01/README.md"], ["docs-only"]],
		[
			["README.md", "spikes/s01/evidence/a.json"],
			["ts", "spikes/s01"],
		],
		[
			["README.md", "spikes/s01/notes/session.md"],
			["ts", "spikes/s01"],
		],
		[["tools/ci-checks/src/dco.ts", "README.md"], ["ts"]],
		[
			[".github/workflows/ci.yml"],
			[
				"workflows",
				"rust:spikes/clock/jiff",
				"rust:spikes/s05/rust",
				"spikes/clock",
				"spikes/s01",
				"spikes/s05",
			],
		],
		[
			["spikes/s01/src/open.ts", "spikes/s01/evidence/a.json"],
			["ts", "spikes/s01"],
		],
		[["spikes/s05/rust/ekm/src/lib.rs"], ["rust:spikes/s05/rust", "spikes/s05"]],
		[["spikes/s05/test/ekm.heavy.test.ts"], ["ts", "rust:spikes/s05/rust", "spikes/s05"]],
		[["spikes/clock/jiff/src/main.rs"], ["rust:spikes/clock/jiff", "spikes/clock"]],
		[
			["rust-toolchain.toml"],
			["rust:spikes/clock/jiff", "rust:spikes/s05/rust", "spikes/clock", "spikes/s05"],
		],
		[
			["spikes/run.json", "spikes/gone/src/x.ts"],
			[
				"ts",
				"rust:spikes/clock/jiff",
				"rust:spikes/s05/rust",
				"spikes/clock",
				"spikes/s01",
				"spikes/s05",
			],
		],
		[[], []],
	])("%j → %j", (files, expected) => {
		expect(areaNames(fixtureClassify(files))).toEqual(expected);
	});

	// A spike's notes and evidence, which its unit tests read, are a change to that spike, whatever their
	// type, and a reserved path is docs only as Markdown outside them; any other change runs the full
	// CI, the reserved job included. The reserved names are built here.
	it("counts a spike's notes and evidence as a change to that spike, and a reserved path as docs only as Markdown", () => {
		const word = ["si", "wc"].join("");
		const docs = (file: string): boolean => fixtureClassify([file]).docsOnly;
		expect(
			[
				"spikes/s01/README.md",
				"spikes/s01/vendor/x/README.md",
				`docs/roadmap/m7-${word}.md`,
				`spikes/s70-${word}/README.md`,
			].map(docs),
		).toEqual([true, true, true, true]);
		expect(
			[
				"spikes/s01/evidence/a.txt",
				"spikes/s01/evidence/run/a.json",
				"spikes/s01/evidence/a.ts",
				`spikes/s70-${word}/evidence/a.json`,
				`spikes/x-${["dynamic", "agent"].join("_")}/evidence/a.json`,
				`docs/${word}/LICENSE`,
				`spikes/s70-${word}/notes.txt`,
				`spikes/s70-${word}/notes/session.md`,
			].map(docs),
		).toEqual([false, false, false, false, false, false, false, false]);
		for (const file of spikeRecords) {
			const areas = fixtureClassify([file]);
			expect([file, areas.docsOnly, areas.spikes]).toEqual([file, false, ["spikes/s01"]]);
		}
	});

	it("names Rust workspaces that no spike package tests", () => {
		mkdirSync(path.join(root, "tools", "x"), { recursive: true });
		writeFileSync(path.join(root, "tools", "x", "Cargo.toml"), "[workspace]\n");
		const files = ["tools/x/src/lib.rs", "spikes/s05/rust/ekm/src/lib.rs"];
		expect(untestedRust(fixtureClassify(files))).toEqual(["tools/x"]);
	});

	it("writes step outputs, with every area when there's no base", () => {
		const output = path.join(root, "github-output");
		const outputs = (base: string): string => {
			writeFileSync(output, "");
			const env = {
				BASE_SHA: base,
				HEAD_SHA: "HEAD",
				GITHUB_EVENT_NAME: "push",
				GITHUB_OUTPUT: output,
				GITHUB_STEP_SUMMARY: "",
			};
			const script = path.join(import.meta.dirname, "changes.ts");
			const result = spawnSync(process.execPath, [script], { env: { ...process.env, ...env } });
			expect(result.status, String(result.stderr)).toBe(0);
			return readFileSync(output, "utf8");
		};
		expect(outputs("HEAD")).toMatch(/^areas=\[\]\ndocs-only=false\nts=false\n/);
		const every = outputs("");
		expect(every).toMatch(/^areas=\[.*"ts".*\]\ndocs-only=false\nts=true\n/);
		// Each output's value, without the random delimiter around a value of several lines.
		const values = (text: string): Record<string, string> => {
			const found: Record<string, string> = {};
			const lines = text.split("\n");
			for (let at = 0; at < lines.length; at++) {
				const line = lines[at] ?? "";
				const [, key = "", delimiter = ""] = /^([\w-]+)<<(EOF_[\w-]+)$/.exec(line) ?? [];
				if (key !== "") {
					const end = lines.indexOf(delimiter, at + 1);
					found[key] = lines.slice(at + 1, end).join("\n");
					at = end;
				} else if (line !== "") {
					const [name = "", ...value] = line.split("=");
					found[name] = value.join("=");
				}
			}
			return found;
		};
		expect(Object.keys(values(every))).toEqual([
			"areas",
			"docs-only",
			"ts",
			"workflows",
			"rust",
			"spikes",
		]);
		// A base git can't diff against selects every area too, as no base does.
		expect(values(outputs("1".repeat(40)))).toEqual(values(every));
	});
});

// Throwaway repositories isolated from the user's git config, each commit dated as asked, whose checked-out
// commit is what a pull request's run tests.
const histories: string[] = [];
afterAll(() => {
	for (const dir of histories) rmSync(dir, { recursive: true, force: true });
});
interface History {
	readonly dir: string;
	readonly base: string;
	readonly head: string;
}
const repository = () => {
	const top = mkdtempSync(path.join(tmpdir(), "draftyak-changes-merge-"));
	histories.push(top);
	const dir = path.join(top, "repo");
	const config = path.join(top, "gitconfig");
	mkdirSync(dir);
	writeFileSync(config, "[maintenance]\n\tauto = false\n");
	let date = "";
	const at = (day: number): void => {
		date = `2026-01-${String(day).padStart(2, "0")}T00:00:00 +0000`;
	};
	const git = (...args: string[]): string => {
		const result = spawnSync("git", args, {
			cwd: dir,
			encoding: "utf8",
			env: {
				...process.env,
				GIT_CONFIG_GLOBAL: config,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_AUTHOR_NAME: "Ada Lovelace",
				GIT_AUTHOR_EMAIL: "ada@example.com",
				GIT_COMMITTER_NAME: "Ada Lovelace",
				GIT_COMMITTER_EMAIL: "ada@example.com",
				GIT_AUTHOR_DATE: date,
				GIT_COMMITTER_DATE: date,
			},
		});
		if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
		return result.stdout.trim();
	};
	const commit = (day: number, files: Record<string, string>): string => {
		at(day);
		for (const [file, text] of Object.entries(files)) {
			mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
			writeFileSync(path.join(dir, file), text);
		}
		git("add", "-A");
		git("commit", "-q", "-m", `day ${day}`);
		return git("rev-parse", "HEAD");
	};
	at(1);
	git("init", "-q", "-b", "base");
	const first = commit(1, {
		"pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  spikes/s99: {}\n",
		"spikes/s99/src/a.ts": "v0\n",
		"spikes/s99/src/f.ts": "old\n",
		"docs/readme.md": "r0\n",
	});
	return { dir, git, at, commit, first };
};
// Two side commits off the first, X and Y, Y with a code fix, each merged into the base by a merge
// commit; the head merges them itself, keeping f.ts as `kept`, then edits a Markdown file and any
// `others`, so the base and the head have two merge bases. X is dated after Y when `xLater`, and git's
// range then reads the head from X. The test merge of the head into the base is checked out, as GitHub's
// is for the run.
const crisscross = (
	xLater: boolean,
	kept: string,
	others: Readonly<Record<string, string>> = {},
): History => {
	const { dir, git, at, commit, first } = repository();
	git("checkout", "-q", "-b", "x", first);
	const x = commit(xLater ? 3 : 2, { "spikes/s99/src/a.ts": "vX\n" });
	git("checkout", "-q", "-b", "y", first);
	const y = commit(xLater ? 2 : 3, { "spikes/s99/src/f.ts": "new\n" });
	git("checkout", "-q", "base");
	at(4);
	git("merge", "-q", "--no-ff", "-m", "merge x", x);
	at(5);
	git("merge", "-q", "--no-ff", "-m", "merge y", y);
	const base = git("rev-parse", "HEAD");
	git("checkout", "-q", "-b", "head", x);
	at(6);
	git("merge", "-q", "--no-ff", "--no-commit", y);
	commit(6, { "spikes/s99/src/f.ts": kept, "spikes/s99/src/a.ts": "vX\n" });
	const head = commit(7, { "docs/readme.md": "r1\n", ...others });
	git("checkout", "-q", "--detach", base);
	at(8);
	git("merge", "-q", "--no-ff", "-m", "test merge", head);
	return { dir, base, head };
};
// A head that edits a Markdown file alone, checked out as a merge into the base that also changes code:
// one merge base, and git's range reads only the Markdown file.
const folded = (): History => {
	const { dir, git, at, commit, first } = repository();
	git("checkout", "-q", "-b", "head", first);
	const head = commit(2, { "docs/readme.md": "r1\n" });
	git("checkout", "-q", "--detach", first);
	at(3);
	git("merge", "-q", "--no-ff", "--no-commit", head);
	commit(3, { "spikes/s99/src/f.ts": "folded\n" });
	return { dir, base: first, head };
};
// A head that edits a Markdown file, checked out as itself, no merge.
const unmerged = (): History => {
	const { dir, commit, first } = repository();
	return { dir, base: first, head: commit(2, { "docs/readme.md": "r1\n" }) };
};
const mergeRows = [
	[
		"a merge that reverts a code fix, read by git's range from the later side",
		() => crisscross(true, "old\n"),
	],
	["the same merge, read by git's range from the earlier side", () => crisscross(false, "old\n")],
	["a merge that keeps the fix", () => crisscross(true, "new\n")],
	["one merge base, a merge that changes code beside a Markdown edit", folded],
	["a head checked out as no merge", unmerged],
] as const;
const mergeGraph: readonly WorkspacePackage[] = [{ folder: "spikes/s99", dependencies: [] }];
const docsOnly = (changed: Changed, dir: string): boolean =>
	classify(
		changed.files,
		dir,
		() => [],
		() => mergeGraph,
	).docsOnly;

describe("the files a pull request's run classifies", () => {
	it.each([
		[0, "2 merge bases of the base and the head, so every retained area", "tracked-fallback"],
		[1, "2 merge bases of the base and the head, so every retained area", "tracked-fallback"],
		[2, "2 merge bases of the base and the head, so every retained area", "tracked-fallback"],
		[3, "HEAD^1..HEAD, the tested merge", "diff"],
		[4, "HEAD isn't a merge of two parents, so every retained area", "tracked-fallback"],
	] as const)(
		"reads row %i from the test merge or as every area, never docs only",
		(row, scope, origin) => {
			const [, make] = mergeRows[row];
			const { dir, base, head } = make();
			const changed = changedFiles(dir, base, head, "pull_request");
			expect([changed.scope, changed.origin, docsOnly(changed, dir)]).toEqual([
				scope,
				origin,
				false,
			]);
		},
	);

	it("refuses the postponed spike's implementation with two merge bases too", () => {
		const { dir, base, head } = crisscross(true, "new\n", {
			"spikes/s12-sms/src/synthetic.ts": "changed\n",
		});
		const changed = changedFiles(dir, base, head, "pull_request");
		expect([changed.scope, changed.origin]).toEqual(["HEAD^1..HEAD, the tested merge", "diff"]);
		expect(() =>
			classify(
				changed.files,
				dir,
				() => [],
				() => mergeGraph,
				changed.origin,
			),
		).toThrow("postponed spike implementation requires a separate disposition: spikes/s12-sms");
	});

	// Git's range, which other runs read, takes one merge base when there are two: from the later side the
	// revert reads as the Markdown edit alone, from the earlier one as the change it is.
	it("reads git's range on a run that isn't a pull request's, as before", () => {
		const later = crisscross(true, "old\n");
		const earlier = crisscross(false, "old\n");
		expect(docsOnly(changedFiles(later.dir, later.base, later.head, "push"), later.dir)).toBe(true);
		expect(
			docsOnly(changedFiles(earlier.dir, earlier.base, earlier.head, "push"), earlier.dir),
		).toBe(false);
	});

	// The command takes the run's event from GITHUB_EVENT_NAME, which the runner sets.
	it("writes docs-only false for the merge that reverts a code fix on a pull request's run", () => {
		const { dir, base, head } = crisscross(true, "old\n");
		const outputs = (event: string): string => {
			const output = path.join(dir, "..", `output-${event}`);
			writeFileSync(output, "");
			const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "changes.ts")], {
				cwd: dir,
				encoding: "utf8",
				env: {
					...process.env,
					BASE_SHA: base,
					HEAD_SHA: head,
					GITHUB_EVENT_NAME: event,
					GITHUB_OUTPUT: output,
					GITHUB_STEP_SUMMARY: "",
				},
			});
			expect(result.status, result.stderr).toBe(0);
			return readFileSync(output, "utf8");
		};
		expect(outputs("pull_request")).toContain("docs-only=false\n");
		expect(outputs("push")).toContain("docs-only=true\n");
	});
});

describe("the classifier with one rule removed from a copy", () => {
	const copies = sourceCopies([
		"tools/ci-checks/src/changes.ts",
		"tools/ci-checks/src/lib.ts",
		"tools/ci-checks/src/yaml.ts",
		"reserved-tests.ts",
	]);
	afterAll(() => copies.remove());
	it("a spike's notes and evidence, read as docs again, which lets a docs-only run skip that spike's tests", async () => {
		// The reading before: a spike's evidence JSON directly in its evidence/ folder as docs, and its
		// notes, as any Markdown.
		const copy = await copies.load<typeof import("./changes.ts")>(
			["\tif (spikeRecords.test(file)) return false;\n", ""],
			[
				"\treturn communityFiles.has(file);",
				`\t${String.raw`return communityFiles.has(file) || /^spikes\/[^/]+\/evidence\/[^/]+\.json$/i.test(file);`}`,
			],
		);
		for (const file of spikeRecords) {
			const cut = copy.classify(
				[file],
				root,
				() => manifests,
				() => fixtureGraph,
			);
			expect([file, fixtureClassify([file]).docsOnly, cut.docsOnly, cut.spikes]).toEqual([
				file,
				false,
				true,
				[],
			]);
		}
	});

	it.each(sharedSpikeSteps)(
		"%s, left out of the shared files, which then selects no spike",
		async (file) => {
			const change: readonly [string, string] = file.startsWith("tools/fetch-node/")
				? [
						'const sharedSpikeFolders = ["tools/fetch-node/"];',
						"const sharedSpikeFolders: string[] = [];",
					]
				: [`\t"${file}",\n`, ""];
			const copy = await copies.load<typeof import("./changes.ts")>(change);
			const every = fixtureGraph.map((pkg) => pkg.folder).sort();
			expect([file, fixtureClassify([file]).spikes]).toEqual([file, every]);
			expect([
				file,
				copy.classify(
					[file],
					root,
					() => manifests,
					() => fixtureGraph,
				).spikes,
			]).toEqual([file, []]);
		},
	);

	// Each copy reads every row; the rows it reads as docs only are exactly those named.
	it.each([
		[
			"a pull request's run read as git's range again",
			['if (event === "pull_request") {', "if (false) {"],
			[0, 3, 4],
		],
		[
			"the merge's two parents, unread",
			["if (parents.length !== 3) return", "if (false) return"],
			[4],
		],
		["the merge bases, uncounted", ["if (bases.length !== 1) return", "if (false) return"], [2]],
		[
			"git's range in place of the merge's first parent",
			['diffNames(root, "HEAD^1", "HEAD")', `diffNames(root, \`\${from}...\${head}\`)`],
			[3],
		],
	] as const)("%s", async (_, change, flipped) => {
		const copy = await copies.load<typeof import("./changes.ts")>(change);
		for (const [row, [name, make]] of mergeRows.entries()) {
			const { dir, base, head } = make();
			const real = docsOnly(changedFiles(dir, base, head, "pull_request"), dir);
			const cut = docsOnly(copy.changedFiles(dir, base, head, "pull_request"), dir);
			expect([name, real, cut]).toEqual([
				name,
				false,
				(flipped as readonly number[]).includes(row),
			]);
		}
	});
});
