import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { HELPERS } from "../../verify/lib/bootstrap.ts";
import { step as reservedStep } from "../../verify/steps/reserved.ts";
import { sourceCopies } from "../test/source-copies.ts";
import { tempRepo } from "../test/temp-repo.ts";
import {
	areaNames,
	type Changed,
	changedFiles,
	classify,
	consumingSpikes,
	gateTests,
	RESERVED_INVENTORY,
	reservedControl,
	reservedControls,
	reservedDependencies,
	reservedHeavyMatrix,
	reservedRequired,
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
// What the command reads for the reserved suites: the workspace file and an inventory with no row.
const reservedInputs: Readonly<Record<string, string>> = {
	"pnpm-workspace.yaml": "packages:\n  - spikes/*\n",
	[RESERVED_INVENTORY]: '{ "files": [] }\n',
};
const writeReservedInputs = (at: string): void => {
	for (const [file, content] of Object.entries(reservedInputs)) {
		mkdirSync(path.dirname(path.join(at, file)), { recursive: true });
		writeFileSync(path.join(at, file), content);
	}
};
// Each step output's value, without the random delimiter around a value of several lines.
const outputValues = (text: string): Record<string, string> => {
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
	"tools/ci-checks/src/app-heavy.ts",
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
		"tools/verify/lib/pins.ts",
		"tools/verify/reserved-tripwire.ts",
		"tools/verify/preinstall.ts",
		"tools/verify/lib/hooks.ts",
		"tools/verify/lib/workspace-policy.ts",
		"tools/verify/reserved-proof.ts",
		"tools/verify/lib/proof.ts",
		"tools/verify/lib/spawn.ts",
		"tools/verify/lib/tools.ts",
		"tools/verify/reserved-inventory.json",
		"tools/verify/unreviewed-folders.json",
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
			writeReservedInputs(cliRoot);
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

	it("names Rust that no Cargo.toml builds: stray sources and locks, and renamed manifests", () => {
		const files: Record<string, string> = {
			"tools/y/oracle.toml": "[workspace]\nmembers = ['.']\n",
			"tools/y/src/main.rs": "fn main() {}\n",
			"tools/y/Cargo.lock": "version = 4\n",
			"spikes/s05/rust/ekm/extra.toml": "[package]  # built by hand\nname = 'extra'\n",
			"tools/y/pyproject.toml": "[project]\nname = 'y'\n[tool.uv.workspace]\nmembers = []\n",
			"tools/y/poetry.toml": "[[package]]\nname = 'z'\n",
		};
		for (const [file, content] of Object.entries(files)) {
			mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
			writeFileSync(path.join(root, file), content);
		}
		const changed = [
			...Object.keys(files),
			"spikes/s05/rust/ekm/src/lib.rs",
			"tools/gone/src/lib.rs",
		];
		expect(fixtureClassify(changed).strayRust).toEqual([
			"spikes/s05/rust/ekm/extra.toml",
			"tools/y/Cargo.lock",
			"tools/y/oracle.toml",
			"tools/y/src/main.rs",
		]);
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
		expect(Object.keys(outputValues(every))).toEqual([
			"areas",
			"docs-only",
			"ts",
			"workflows",
			"rust",
			"spikes",
			"reserved-required",
			"reserved-heavy-matrix",
			"gate-tests",
			"heavy",
			"template-smoke",
		]);
		// A base git can't diff against selects every area too, as no base does.
		expect(outputValues(outputs("1".repeat(40)))).toEqual(outputValues(every));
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
		...reservedInputs,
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
// changes.ts's step outputs on a run of `event` in one of these repositories, as the runner starts it.
const commandOutputs = ({ dir, base, head }: History, event: string): string => {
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
		const history = crisscross(true, "old\n");
		expect(commandOutputs(history, "pull_request")).toContain("docs-only=false\n");
		expect(commandOutputs(history, "push")).toContain("docs-only=true\n");
	});
});

describe("the classifier with one rule removed from a copy", () => {
	const copies = sourceCopies([
		"tools/ci-checks/src/changes.ts",
		"tools/ci-checks/src/app-heavy.ts",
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

describe("the gate's slow tests", () => {
	const product = [
		"apps/hub/src/a.ts",
		"apps/hub/src/package.json.ts",
		"crates/a/src/lib.rs",
		"docs/pins.json",
		"packages/x/test/y.test.ts",
		"plugins/p/src/index.ts",
		"spikes/s01-a/README.md",
		"tools/verify/README.md",
		"LICENSE",
	];
	const named = (file: string): boolean => file === "apps/hub/test/named.ts";
	const pull = (files: readonly string[] | null): boolean =>
		gateTests("pull_request", files, named);

	it("run outside pull requests, and for a pull request whose files no diff gave", () => {
		for (const event of ["push", "workflow_dispatch", ""]) {
			expect([event, gateTests(event, product, named)]).toEqual([event, true]);
		}
		expect(pull(null)).toBe(true);
		expect(pull([])).toBe(true);
	});

	it("are left out when only documents and product code changed", () => {
		for (const file of product) expect([file, pull([file])]).toEqual([file, false]);
		expect(pull(product)).toBe(false);
	});

	it("run for one change to anything they read beside product code", () => {
		for (const file of [
			...reservedControls,
			".github/workflows/dco.yml",
			".gitattributes",
			"package.json",
			"pnpm-lock.yaml",
			"tools/ci-checks/src/dco.ts",
			"tools/vendor-guard/src/cli.ts",
			"tools/verify/test/gate.1.test.ts",
			"tools/verify/vitest.config.ts",
			"apps/hub/package.json",
			"apps/hub/test/named.ts",
			"apps/hub/tsconfig.build.json",
			"apps/hub/turbo.json",
			"apps/hub/vitest.config.ts",
			"crates/a/Cargo.toml",
			"packages/x/.npmrc",
			"spikes/kit/src/a.ts",
			"spikes/s01-a/src/a.ts",
			`apps/hub-${["si", "wc"].join("")}/src/a.ts`,
			"elsewhere/a.ts",
		]) {
			expect([file, pull([...product, file])]).toEqual([file, true]);
		}
	});
});

// When the reserved suites must pass, and when their failures are only advisory. The reserved
// words are built here.
describe("reserved suites required", () => {
	const word = ["si", "wc"].join("");
	const manifest = (more: Record<string, unknown> = {}): string => {
		const value = {
			name: "@draftyak/workspace",
			private: true,
			packageManager: "pnpm@11.28.6",
			engines: { node: ">=26.5.1" },
			scripts: {
				lint: "node tools/verify/gate.ts && biome ci .",
				test: "node tools/verify/turbo.ts run test",
				verify: "node tools/verify/verify.ts",
				"verify:m0": "node tools/verify/verify.ts --profile m0",
			},
			devDependencies: {
				"@biomejs/biome": "2.5.15",
				"@types/node": "26.6.5",
				turbo: "2.11.8",
				typescript: "7.0.2",
				vite: "8.3.4",
				vitest: "5.0.5",
			},
			...more,
		};
		return `${JSON.stringify(value, null, 2)}\n`;
	};
	const base = JSON.parse(manifest()) as {
		scripts: Record<string, string>;
		devDependencies: Record<string, string>;
	};
	// The root package.json at the two commits the diff compared.
	type Sides = readonly [string | undefined, string | undefined];
	const pr = (
		files: readonly string[] | null,
		sides: Sides = [manifest(), manifest()],
		packages: readonly WorkspacePackage[] = [],
		crate = false,
	) => {
		let reads = 0;
		const reason = reservedRequired({
			event: "pull_request",
			files,
			manifest: () => {
				reads++;
				return sides;
			},
			packages: () => packages,
			crate: () => crate,
		});
		return { reason, reads };
	};
	// The test merge of `head` into `base`, checked out as GitHub's is for a pull request's run.
	const merged = (
		{ dir, git, at }: ReturnType<typeof repository>,
		base: string,
		head: string,
	): History => {
		git("checkout", "-q", "--detach", base);
		at(9);
		git("merge", "-q", "--no-ff", "-m", "test merge", head);
		return { dir, base, head };
	};
	// The command's reserved outputs on a run of `event`.
	const reservedOutputs = (history: History, event: string): Record<string, string> =>
		Object.fromEntries(
			Object.entries(outputValues(commandOutputs(history, event))).filter(([name]) =>
				name.startsWith("reserved-"),
			),
		);

	it("requires them outside pull requests, and for a pull request whose files no diff gave", () => {
		for (const event of ["push", "workflow_dispatch", "schedule", ""]) {
			const reason = reservedRequired({
				event,
				files: [],
				manifest: () => [undefined, undefined],
				packages: () => [],
				crate: () => false,
			});
			expect([event, reason]).toEqual([event, "event"]);
		}
		expect(pr(null).reason).toBe("every file");
	});

	it("requires them for a reserved path, wherever it sits", () => {
		for (const file of [
			`apps/hub-${word}/src/a.ts`,
			`packages/x/test/y-${word}.test.ts`,
			`spikes/s70-${word}/package.json`,
			`docs/roadmap/m7-${word}.md`,
			`tools/x-${["dynamic", "agent"].join("_")}.ts`,
		]) {
			expect([file.replace(word, "<reserved>"), pr([file]).reason]).toEqual([
				file.replace(word, "<reserved>"),
				"reserved path",
			]);
		}
	});

	it("names exactly the controls: the shared files but three, the reserved step, profile, receipt and inventory check and its helper, the kit's turbo.json and biome.json", () => {
		expect(reservedControls).toEqual([
			".node-version",
			"pnpm-workspace.yaml",
			".npmrc",
			"turbo.json",
			"tsconfig.json",
			"vitest.config.ts",
			"vitest.shared.ts",
			"tools/verify/turbo.ts",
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
			"tools/verify/lib/pins.ts",
			"tools/verify/reserved-tripwire.ts",
			"tools/verify/preinstall.ts",
			"tools/verify/lib/hooks.ts",
			"tools/verify/lib/workspace-policy.ts",
			"tools/verify/reserved-proof.ts",
			"tools/verify/lib/proof.ts",
			"tools/verify/lib/spawn.ts",
			"tools/verify/lib/tools.ts",
			"tools/verify/reserved-inventory.json",
			"tools/verify/unreviewed-folders.json",
			"tools/ci-checks/src/changes.ts",
			"tools/ci-checks/src/yaml.ts",
			".github/workflows/ci.yml",
			"tools/ci-checks/src/heavy-shards.ts",
			"tools/ci-checks/src/browser-setup.ts",
			"tools/ci-checks/src/lib.ts",
			"tools/ci-checks/src/app-heavy.ts",
			"tools/verify/steps/reserved.ts",
			"tools/verify/profiles/reserved.ts",
			"tools/ci-checks/src/verification-receipt.ts",
			"tools/ci-checks/src/reserved-inventory.ts",
			"tools/ci-checks/src/commit-identity.ts",
			"spikes/kit/turbo.json",
			"biome.json",
		]);
		expect(Object.isFrozen(reservedControls)).toBe(true);
		// Every file the reserved jobs' launchers and the kit check before loading it is one.
		const { gate, preinstall, proof, turbo, kitOff, kitGate, kitRun } = HELPERS;
		const loaded = [gate, preinstall, proof, turbo, kitOff, kitGate, kitRun].flat();
		expect(loaded.filter((file) => !reservedControl(file))).toEqual([]);
	});

	it.each([
		...reservedControls,
		"apps/vitest.config.ts",
		"spikes/s01/vitest.config.ts",
		"tools/ci-checks/vitest.config.ts",
		"spikes/kit/run.ts",
		"spikes/kit/test/run.test.ts",
		"spikes/kit/package.json",
	])("requires them for the control %s", (file) => {
		expect(reservedControl(file)).toBe(true);
		expect(pr([file, "README.md"])).toEqual({ reason: "control", reads: 0 });
	});

	it("requires them for a package that a reserved one uses, itself or through another, but not for its documents", () => {
		const packages: readonly WorkspacePackage[] = [
			{ folder: ".", dependencies: [] },
			{ folder: `plugins/ai-${word}`, dependencies: ["packages/sdk"] },
			{ folder: "packages/sdk", dependencies: ["packages/protocol"] },
			{ folder: "packages/protocol", dependencies: ["packages/sdk"] },
			{ folder: "packages/ui", dependencies: [] },
			{ folder: "apps/web", dependencies: ["packages/protocol", "packages/ui"] },
		];
		expect(reservedDependencies(packages)).toEqual(["packages/protocol", "packages/sdk"]);
		const reasonFor = (file: string) => pr([file], undefined, packages).reason;
		for (const file of ["packages/sdk/src/a.ts", "packages/protocol/package.json"])
			expect([file, reasonFor(file)]).toEqual([file, "dependency"]);
		for (const file of [
			"apps/web/src/a.ts",
			"packages/ui/src/a.ts",
			"packages/sdk-x/src/a.ts",
			"packages/sdk/README.md",
		])
			expect([file, reasonFor(file)]).toEqual([file, null]);
	});

	it("requires them for every crate and the Rust toolchain where the checkout holds a reserved crate, but not for documents", () => {
		const reasonFor = (file: string, crate: boolean) => pr([file], undefined, [], crate).reason;
		for (const file of [
			"crates/Cargo.toml",
			"crates/Cargo.lock",
			"crates/draftyak-protocol/src/lib.rs",
			"rust-toolchain.toml",
		])
			expect([file, reasonFor(file, true), reasonFor(file, false)]).toEqual([file, "crate", null]);
		for (const file of ["crates/README.md", "spikes/s05/rust/Cargo.toml", "apps/hub/src/a.ts"])
			expect([file, reasonFor(file, true)]).toEqual([file, null]);
	});

	it("keeps them advisory for the lockfile alone, tsconfig.base.json and every other file", () => {
		expect(pr(["pnpm-lock.yaml"])).toEqual({ reason: null, reads: 0 });
		for (const file of [
			"tsconfig.base.json",
			"apps/hub/src/server.ts",
			"apps/hub/vitest.config.mts",
			"packages/protocol/package.json",
			"tools/verify/turbo.json",
			"tools/ci-checks/turbo.json",
			"spikes/s01/turbo.json",
			"spikes/kitchen/run.ts",
			"tools/verify/steps/test.ts",
			"tools/ci-checks/src/native-transport.ts",
			"tools/fetch-node/versions.json",
			".github/workflows/spikes.yml",
			"README.md",
		]) {
			expect([file, reservedControl(file), pr([file]).reason]).toEqual([file, false, null]);
		}
		expect(pr([]).reason).toBeNull();
	});

	it("reads the root package.json as JSON: its scripts but verify:m<N>, and its four tool pins", () => {
		const changed = (more: Record<string, unknown>): string | null =>
			pr(["package.json"], [manifest(), manifest(more)]).reason;
		const scripts = (more: Record<string, string>, drop: readonly string[] = []) => ({
			scripts: Object.fromEntries(
				Object.entries({ ...base.scripts, ...more }).filter(([key]) => !drop.includes(key)),
			),
		});
		const pins = (more: Record<string, string>) => ({
			devDependencies: { ...base.devDependencies, ...more },
		});
		expect(pr(["package.json"])).toEqual({ reason: null, reads: 1 });
		for (const more of [
			scripts({ test: "node tools/verify/turbo.ts run test --summarize" }),
			scripts({ build: "node tools/verify/turbo.ts run build" }),
			scripts({}, ["lint"]),
			scripts({ verify: "node tools/verify/verify.ts --profile cheap" }),
			scripts({ "verify:reserved": "node tools/verify/verify.ts --profile reserved" }),
			scripts({ "verify:cheap": "node tools/verify/verify.ts --profile cheap" }),
			pins({ vitest: "5.0.6" }),
			pins({ turbo: "2.11.9" }),
			pins({ "@biomejs/biome": "2.5.16" }),
			pins({ typescript: "7.0.3" }),
			{ dependencies: { typescript: "7.0.2" } },
			{ optionalDependencies: { turbo: "2.11.8" } },
			{ peerDependencies: { vitest: "5.0.5" } },
			{ scripts: "lint" },
		]) {
			expect([more, changed(more)]).toEqual([more, "root manifest"]);
		}
		for (const more of [
			scripts({ "verify:m1": "node tools/verify/verify.ts --profile m1" }),
			scripts({ "verify:m0": "node tools/verify/verify.ts --profile m0 --names" }),
			scripts({ "verify:m1b": "node tools/verify/verify.ts --profile m1b" }),
			scripts({}, ["verify:m0"]),
			{ scripts: Object.fromEntries(Object.entries(base.scripts).toReversed()) },
			pins({ vite: "8.3.5", "@types/node": "26.6.6" }),
			{ engines: { node: ">=26.6.0" } },
			{ packageManager: "pnpm@11.29.0" },
			{ description: "x" },
		]) {
			expect([more, changed(more)]).toEqual([more, null]);
		}
		for (const sides of [
			[manifest(), "{"],
			[manifest(), "[]"],
			[manifest(), undefined],
			[undefined, manifest()],
			[undefined, undefined],
			["{", "{"],
		] as const) {
			expect(pr(["package.json"], sides).reason).toBe("root manifest");
		}
	});

	it("leaves every gate profile's verify script out of the root scripts it reads", () => {
		const gates = reservedStep.profiles.filter((name) => name !== "reserved");
		expect(gates.length).toBeGreaterThan(10);
		for (const name of gates) {
			const head = manifest({
				scripts: {
					...base.scripts,
					[`verify:${name}`]: `node tools/verify/verify.ts --profile ${name}`,
				},
			});
			expect([name, pr(["package.json"], [manifest(), head]).reason]).toEqual([name, null]);
		}
	});

	it("gives the reserved heavy job one shard per package holding a heavy inventory row", () => {
		const inventory = (files: readonly unknown[]): string => JSON.stringify({ about: "x", files });
		const packages = ["pkgs/a", "pkgs/b", "pkgs/b/inner", "pkgs/c", "spikes/d"];
		const rows = [
			{ file: "spikes/d/test/x.heavy.test.ts", tier: "heavy", minPassed: 1 },
			{ file: "pkgs/a/test/one.heavy.test.ts", tier: "heavy", minPassed: 1 },
			{ file: "pkgs/a/test/two.heavy.test.ts", tier: "heavy", minPassed: 2 },
			{ file: "pkgs/b/inner/test/three.heavy.test.ts", tier: "heavy", minPassed: 1 },
			{ file: "pkgs/c/test/unit.test.ts", tier: "unit", minPassed: 1 },
			{ file: "pkgs/c/test/live.live.test.ts", tier: "live", minPassed: 1 },
			{ file: "loose/test/four.heavy.test.ts", tier: "heavy", minPassed: 1 },
			{ file: "/pkgs/c/test/five.heavy.test.ts", tier: "heavy", minPassed: 1 },
			{ file: "pkgs/cc/test/six.heavy.test.ts", tier: "heavy", minPassed: 1 },
			{ file: 7, tier: "heavy" },
			"pkgs/c/test/seven.heavy.test.ts",
		];
		expect(reservedHeavyMatrix(inventory(rows), packages)).toEqual({
			include: [
				{ id: "package-001", package: "pkgs/a" },
				{ id: "package-002", package: "pkgs/b/inner" },
				{ id: "package-003", package: "spikes/d" },
			],
		});
		expect(reservedHeavyMatrix(inventory(rows.slice(4)), packages)).toEqual({
			include: [{ id: "none", package: "" }],
		});
		for (const [text, message] of [
			[`{"files": [{"file": "x-${word}"`, "the reserved inventory isn't valid JSON"],
			["[]", 'the reserved inventory has no "files" list'],
			["null", 'the reserved inventory has no "files" list'],
			['{"files": {}}', 'the reserved inventory has no "files" list'],
		] as const) {
			expect(() => reservedHeavyMatrix(text, packages)).toThrow(new Error(message));
		}
	});

	it("writes both outputs from the event, the tested merge and the root package.json it changes", () => {
		const repo = repository();
		const seed = {
			"package.json": manifest(),
			"pkgs/a/package.json": "{}",
			"pnpm-workspace.yaml": "packages:\n  - pkgs/*\n",
			[RESERVED_INVENTORY]: JSON.stringify({
				files: [{ file: "pkgs/a/test/x.heavy.test.ts", tier: "heavy", minPassed: 1 }],
			}),
		};
		const first = repo.commit(2, seed);
		const lockfile = repo.commit(3, {
			"pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  pkgs/a: {}\n",
		});
		const scripts = repo.commit(4, {
			"package.json": manifest({ scripts: { ...base.scripts, test: "vitest run" } }),
		});
		repo.git("checkout", "-q", "-b", "side", first);
		const gate = repo.commit(5, {
			"package.json": manifest({ scripts: { ...base.scripts, "verify:m2": "x" } }),
		});
		const matrix = JSON.stringify({ include: [{ id: "package-001", package: "pkgs/a" }] });
		const locked = merged(repo, first, lockfile);
		expect(reservedOutputs(locked, "pull_request")).toEqual({
			"reserved-required": "false",
			"reserved-heavy-matrix": matrix,
		});
		expect(reservedOutputs(locked, "push")["reserved-required"]).toBe("true");
		expect(reservedOutputs({ ...locked, base: "" }, "pull_request")["reserved-required"]).toBe(
			"true",
		);
		const required = (from: string, to: string): string | undefined =>
			reservedOutputs(merged(repo, from, to), "pull_request")["reserved-required"];
		expect(required(lockfile, scripts)).toBe("true");
		// Compared as the run tests it, not with the head's own tree: only the gate script changed.
		expect(required(scripts, gate)).toBe("false");
	});

	it("finds a reserved crate in the checkout that the run tests", () => {
		const repo = repository();
		const seed = repo.commit(2, {
			"package.json": manifest(),
			"pnpm-workspace.yaml": "packages:\n  - apps/*\n",
			"pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters:\n  .: {}\n",
			"crates/Cargo.toml": "[workspace]\n",
			"crates/a/Cargo.toml": "[package]\nname = 'a'\n",
			[RESERVED_INVENTORY]: JSON.stringify({ files: [] }),
		});
		const before = repo.commit(3, { "crates/a/src/lib.rs": "pub fn a() {}\n" });
		const reserved = repo.commit(4, { [`crates/${word}/Cargo.toml`]: "[package]\nname = 'b'\n" });
		const after = repo.commit(5, { "crates/a/src/lib.rs": "pub fn b() {}\n" });
		const required = (from: string, to: string): string | undefined =>
			reservedOutputs(merged(repo, from, to), "pull_request")["reserved-required"];
		expect(required(seed, before)).toBe("false");
		expect(required(reserved, after)).toBe("true");
	});

	it("writes whether the gate's slow tests run, from the event and the tested merge", () => {
		const repo = repository();
		const seed = repo.commit(2, {
			"package.json": manifest(),
			"pnpm-workspace.yaml": "packages:\n  - apps/*\n",
			"pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  apps/a: {}\n",
			"apps/a/package.json": "{}",
			"tools/verify/lib/list.ts": 'export const files = ["apps/a/src/named.ts"];\n',
			[RESERVED_INVENTORY]: JSON.stringify({ files: [] }),
		});
		const product = repo.commit(3, { "apps/a/src/a.ts": "export const a = 1;\n" });
		const reviewed = repo.commit(4, { "apps/a/src/named.ts": "export const a = 1;\n" });
		const tool = repo.commit(5, { "tools/verify/lib/a.ts": "export const a = 1;\n" });
		const said = (history: History, event: string): string | undefined =>
			outputValues(commandOutputs(history, event))["gate-tests"];
		const pull = merged(repo, seed, product);
		expect(said(pull, "pull_request")).toBe("false");
		expect(said(pull, "push")).toBe("true");
		expect(said({ ...pull, base: "" }, "pull_request")).toBe("true");
		expect(said(merged(repo, product, reviewed), "pull_request")).toBe("true");
		expect(said(merged(repo, reviewed, tool), "pull_request")).toBe("true");
	});

	it("requires them for a renamed, moved, deleted or mode-changed control and a reserved path moved out of its root", () => {
		const repo = repository();
		// With rename detection on, a diff would list only the new names.
		repo.git("config", "diff.renames", "true");
		const text = "export const value = 1;\nexport const other = 2;\n";
		const seed = repo.commit(2, {
			"package.json": manifest(),
			"biome.json": '{ "formatter": { "indentStyle": "tab" } }\n',
			"tools/verify/lib/proof.ts": text,
			[`apps/hub-${word}/src/a.ts`]: text,
			"apps/hub/src/b.ts": text,
		});
		const required = (
			change: () => void,
			files: Record<string, string> = {},
		): string | undefined => {
			repo.git("checkout", "-q", "--detach", seed);
			change();
			const head = repo.commit(3, files);
			return reservedOutputs(merged(repo, seed, head), "pull_request")["reserved-required"];
		};
		const mv = (from: string, to: string) => (): void => {
			repo.git("mv", from, to);
		};
		const moved = mv("tools/verify/lib/proof.ts", "tools/verify/lib/proof2.ts");
		const executable = (): void => {
			repo.git("config", "core.fileMode", "false");
			repo.git("update-index", "--chmod=+x", "biome.json");
		};
		expect({
			renamed: required(mv("biome.json", "config-biome.json")),
			"moved and edited": required(moved, {
				"tools/verify/lib/proof2.ts": `${text}export const more = 3;\n`,
			}),
			"reserved path moved out": required(mv(`apps/hub-${word}/src/a.ts`, "apps/hub/src/a.ts")),
			deleted: required(() => repo.git("rm", "-q", "biome.json")),
			"other file renamed": required(mv("apps/hub/src/b.ts", "apps/hub/src/c.ts")),
			"mode changed": required(executable),
		}).toEqual({
			renamed: "true",
			"moved and edited": "true",
			"reserved path moved out": "true",
			deleted: "true",
			"other file renamed": "false",
			"mode changed": "true",
		});
	});
});

// M1's layout: a Cargo workspace at crates/, product packages, and the tools CI may select.
const heavy = (name: string): string =>
	JSON.stringify({ name, scripts: { "test:heavy": "vitest run --mode heavy" } });
const m1Tree: Record<string, string> = {
	"crates/Cargo.toml": "[workspace]\nmembers = ['draftyak-protocol']\n",
	"crates/draftyak-protocol/Cargo.toml": "[package]\nname = 'draftyak-protocol'\n",
	"crates/draftyak-protocol/src/lib.rs": "",
	"crates/draftyak-transport/Cargo.toml": "[package]\nname = 'draftyak-transport'\n",
	"packages/protocol/package.json": heavy("@draftyak/protocol"),
	"packages/sdk/package.json": heavy("@draftyak/sdk"),
	"packages/fakes/package.json": JSON.stringify({ name: "@draftyak/fakes" }),
	"packages/create-plugin/package.json": heavy("create-draftyak-plugin"),
	"plugins/channel-hello/package.json": heavy("@draftyak/channel-hello"),
	"spikes/s05/package.json": "{}",
	"spikes/s05/rust/Cargo.toml": "[workspace]\n",
	"tools/verify/package.json": heavy("@draftyak/verify"),
	"tools/fetch-node/package.json": heavy("@draftyak/fetch-node"),
	"tools/transport-tests/package.json": heavy("@draftyak/transport-tests"),
};
m1Tree["pnpm-lock.yaml"] = `lockfileVersion: '9.0'\nimporters:\n${Object.keys(m1Tree)
	.filter((file) => file.endsWith("/package.json"))
	.map((file) => `  ${path.posix.dirname(file)}: {}\n`)
	.join("")}`;
const m1Root = mkdtempSync(path.join(tmpdir(), "draftyak-changes-m1-"));
afterAll(() => rmSync(m1Root, { recursive: true, force: true }));
for (const [file, content] of Object.entries(m1Tree)) {
	mkdirSync(path.dirname(path.join(m1Root, file)), { recursive: true });
	writeFileSync(path.join(m1Root, file), content);
}
const m1Manifests = Object.keys(m1Tree).filter((file) => file.endsWith("Cargo.toml"));
const everyHeavy = [
	"./packages/create-plugin",
	"./packages/protocol",
	"./packages/sdk",
	"./plugins/channel-hello",
	"./tools/transport-tests",
	"./tools/verify",
];

describe("native-store wrapper routing", () => {
	const select = (files: string[]) => classify(files, m1Root, () => m1Manifests);
	it.each([
		"crates/draftyak-transport/src/key_store/mod.rs",
		"crates/draftyak-transport/tests/key_store.rs",
		"tools/transport-tests/src/suite.ts",
		"tools/transport-tests/test/native.heavy.test.ts",
		"crates/Cargo.toml",
		"crates/Cargo.lock",
		"rust-toolchain.toml",
	])("selects the required wrapper and Rust toolchain for %s", (file) => {
		const areas = select([file]);
		expect(areas.rust).toContain("crates");
		expect(areas.heavy).toContain("./tools/transport-tests");
	});
	it("does not select native effects for documentation or similarly named packages", () => {
		expect(select(["crates/draftyak-transport/README.md"]).docsOnly).toBe(true);
		expect(select(["tools/transport-tests/README.md"]).heavy).toEqual([]);
		expect(select(["tools/transport-tests-lookalike/src/run.ts"]).heavy).toEqual([]);
	});
	it("refuses a missing package, script or workspace rather than dropping selected acceptance", () => {
		const fixture = mkdtempSync(path.join(tmpdir(), "draftyak-transport-route-"));
		try {
			const cargo = "crates/Cargo.toml",
				pkg = "tools/transport-tests/package.json";
			for (const [file, value] of [
				[cargo, "[workspace]\n"],
				[pkg, heavy("@draftyak/transport-tests")],
			] as const) {
				mkdirSync(path.dirname(path.join(fixture, file)), { recursive: true });
				writeFileSync(path.join(fixture, file), value);
			}
			const check = () =>
				classify(
					["tools/transport-tests/src/run.ts"],
					fixture,
					() => [cargo],
					() => [],
				);
			expect(check().heavy).toContain("./tools/transport-tests");
			for (const value of [
				"{}",
				'{"scripts":{"test:heavy":""}}',
				'{"scripts":{"test:heavy":"echo passed"}}',
			]) {
				writeFileSync(path.join(fixture, pkg), value);
				expect(check).toThrow("Required native-store heavy test command");
			}
			rmSync(path.join(fixture, pkg));
			expect(check).toThrow("Required native-store test package");
			writeFileSync(path.join(fixture, pkg), heavy("@draftyak/transport-tests"));
			rmSync(path.join(fixture, cargo));
			expect(check).toThrow("Required native-store test package or Rust workspace");
		} finally {
			rmSync(fixture, { recursive: true, force: true });
		}
	});
});

describe("files that decide the dependency check", () => {
	const select = (file: string) => classify([file], m1Root, () => m1Manifests);
	const policy = "tools/native-dependency-policy/src";
	// The check's entry and everything it loads.
	const loaded = new Set([`${policy}/finite-policy-ci.ts`]);
	for (const file of loaded) {
		const source = readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
		for (const [, name] of source.matchAll(/^import (?!type )[^;]* from "\.\/([^"]+)";$/gm))
			loaded.add(`${policy}/${name}`);
	}

	it("include what the check loads", () => {
		expect(loaded).toContain(`${policy}/known-advisories.ts`);
		expect(loaded.size).toBe(10);
	});

	it.each([...loaded, "tools/verify/steps/rust.ts", "tools/ci-checks/src/changes.ts"])(
		"run the crates/ checks for %s",
		(file) => {
			const areas = select(file);
			expect(areas.ts).toBe(true);
			expect(areas.rust).toContain("crates");
			expect(untestedRust(areas)).toEqual([]);
			const bare = path.join(root, "no-crates");
			mkdirSync(bare, { recursive: true });
			expect(
				classify(
					[file],
					bare,
					() => [],
					() => [],
				).rust,
			).toEqual([]);
		},
	);

	it("leave their neighbours alone", () => {
		for (const file of [
			"tools/native-dependency-policy/src/finite-policy-ci-extra.ts",
			"tools/native-dependency-policy/src/native-audit-source.ts",
			"tools/native-dependency-policy/test/mobile-http-policy.test.ts",
			"tools/verify/steps/build.ts",
			"tools/ci-checks/src/lib.ts",
		]) {
			const areas = select(file);
			expect(areas.ts).toBe(true);
			expect(areas.rust).not.toContain("crates");
		}
		expect(select("tools/native-dependency-policy/README.md").docsOnly).toBe(true);
	});
});

describe("pages the desktop app embeds", () => {
	const select = (file: string) => classify([file], m1Root, () => m1Manifests);

	it.each([
		"apps/app/package.json",
		"apps/app/quit/index.html",
		"apps/hub/src/kernel/master-key.ts",
		"apps/hub/src/kernel/sidecar-frame.ts",
		"apps/hub/src/kernel/sidecar-input.ts",
		"apps/hub/src/lifecycle/desktop-hub.ts",
		"apps/hub/src/lifecycle/preflight.ts",
		"apps/hub/src/lifecycle/session.ts",
		"apps/hub/src/recovery/backup-capsule.ts",
		"apps/hub/test/lifecycle/fixtures/desktop-hub-child.ts",
		"apps/hub/test/recovery/fixtures/recovery-capsule-v1.json",
		"apps/web/desktop/index.html",
		"apps/web/package.json",
		"apps/web/src/desktop/main.tsx",
		"apps/web/turbo.json",
		"apps/web/vite.desktop.config.ts",
	])("run the app's checks for %s", (file) => {
		const areas = select(file);
		expect(areaNames(areas)).toEqual(["ts", "rust:crates"]);
		expect(untestedRust(areas)).toEqual([]);
	});

	it("leave the browser's pages and the docs alone", () => {
		for (const file of [
			"apps/application/src/a.ts",
			"apps/hub/src/kernel/sidecar-output.ts",
			"apps/hub/src/lifecycle/scheduler.ts",
			"apps/hub/test/recovery/fixtures/other.json",
			"apps/web/src/app/router.tsx",
			"apps/web/src/desktop-scheduling/send-times.ts",
			"apps/web/test/desktop/desktop-build.test.ts",
			"apps/web/vite.config.ts",
		])
			expect(areaNames(select(file))).toEqual(["ts"]);
		expect(areaNames(select("apps/app/README.md"))).toEqual(["docs-only"]);
	});
});

describe("heavy selection for full", () => {
	const select = (files: string[]) => classify(files, m1Root, () => m1Manifests);

	it.each([
		[["crates/draftyak-protocol/src/lib.rs"], ["rust:crates", "heavy:./packages/protocol"]],
		[["spec/vectors/jcs/a.json"], ["ts", "rust:crates", "heavy:./packages/protocol"]],
		[["packages/protocol/src/x.ts"], ["ts", "rust:crates", "heavy:...{./packages/protocol}"]],
		[["packages/sdk/src/x.ts"], ["ts", "heavy:...{./packages/sdk}", "template-smoke"]],
		[["tools/fetch-node/src/fetch.ts"], ["ts", "rust:spikes/s05/rust", "spikes/s05"]],
		[["spec/flags-v1.md", "packages/protocol/README.md"], ["docs-only"]],
	])("%j → %j", (files, expected) => {
		expect(areaNames(select(files))).toEqual(expected);
	});

	it.each([
		[".node-version", ["crates", "spikes/s05/rust"]],
		["vitest.shared.ts", ["crates", "spikes/s05/rust"]],
		["pnpm-lock.yaml", ["crates", "spikes/s05/rust"]],
		["tools/fetch-node/versions.json", ["crates", "spikes/s05/rust"]],
		["pnpm-workspace.yaml", ["crates", "spikes/s05/rust"]],
		["package.json", ["crates", "spikes/s05/rust"]],
		["turbo.json", ["crates", "spikes/s05/rust"]],
		["tsconfig.base.json", ["crates", "spikes/s05/rust"]],
	])("a change to %s selects every heavy package and the template smoke", (file, rust) => {
		expect(select([file])).toMatchObject({
			rust,
			heavy: everyHeavy,
			templateSmoke: true,
		});
	});

	it("leaves a reserved package's heavy suites to the job of their own", () => {
		const folder = `packages/${["si", "wc"].join("")}-x`;
		const manifest = path.join(m1Root, folder, "package.json");
		mkdirSync(path.dirname(manifest), { recursive: true });
		writeFileSync(manifest, heavy("@draftyak/x"));
		try {
			expect(select([".node-version"]).heavy).toEqual(everyHeavy);
		} finally {
			rmSync(path.dirname(manifest), { recursive: true });
		}
	});

	it("treats pnpm-lock.yaml as global only when no package.json changed", () => {
		expect(select(["pnpm-lock.yaml", "packages/fakes/package.json"])).toMatchObject({
			rust: ["spikes/s05/rust"],
			spikes: ["spikes/s05"],
			heavy: ["...{./packages/fakes}"],
			templateSmoke: false,
		});
	});

	it("runs every Cargo workspace and protocol's cross tests on a toolchain change", () => {
		expect(select(["rust-toolchain.toml"])).toMatchObject({
			rust: ["crates", "spikes/s05/rust"],
			spikes: ["spikes/s05"],
			heavy: ["./packages/protocol", "./tools/transport-tests"],
			templateSmoke: false,
		});
	});

	it("sets the template smoke for the create-plugin, plugin-testkit and sdk folders", () => {
		const smoke = (file: string) => select([file]).templateSmoke;
		expect(
			["packages/create-plugin/src/cli.ts", "packages/plugin-testkit/src/x.ts"].map(smoke),
		).toEqual([true, true]);
		expect(["packages/fakes/src/x.ts", "plugins/channel-hello/src/x.ts"].map(smoke)).toEqual([
			false,
			false,
		]);
	});

	it("selects only packages that exist, and never a tools/ folder but tools/verify", () => {
		expect(select(["packages/gone/src/x.ts", "tools/fetch-node/package.json"]).heavy).toEqual([]);
	});

	it("maps every change under crates/ to the one crates workspace, whatever its manifests say", () => {
		const other = mkdtempSync(path.join(tmpdir(), "draftyak-changes-crates-"));
		try {
			const files: Record<string, string> = {
				"crates/Cargo.toml": "[package]\nname = 'one'\n",
				"crates/b/Cargo.toml": "[package]\nname = 'b'\n",
				"packages/protocol/package.json": heavy("@draftyak/protocol"),
			};
			for (const [file, content] of Object.entries(files)) {
				mkdirSync(path.dirname(path.join(other, file)), { recursive: true });
				writeFileSync(path.join(other, file), content);
			}
			const cargo = ["crates/Cargo.toml", "crates/b/Cargo.toml"];
			const areas = classify(
				["crates/b/src/lib.rs"],
				other,
				() => cargo,
				() => [],
			);
			expect(areaNames(areas)).toEqual(["rust:crates", "heavy:./packages/protocol"]);
			expect(untestedRust(areas)).toEqual([]);
			// Without a Cargo.toml under crates/, there's nothing for the rust profile to check.
			expect(areaNames(fixtureClassify(["crates/notes.txt"]))).toEqual(["ts"]);
		} finally {
			rmSync(other, { recursive: true, force: true });
		}
	});

	it("tests crates/ itself, but still names a Rust workspace outside spikes/ and crates/", () => {
		mkdirSync(path.join(m1Root, "tools", "x"), { recursive: true });
		writeFileSync(path.join(m1Root, "tools", "x", "Cargo.toml"), "[workspace]\n");
		const areas = select(["tools/x/src/lib.rs", "crates/draftyak-protocol/src/lib.rs"]);
		expect(areas.rust).toEqual(["crates", "tools/x"]);
		expect(untestedRust(areas)).toEqual(["tools/x"]);
	});

	it("exits 0 with crates/ selected, and 1 for a Cargo workspace at tools/x/ or a renamed manifest", () => {
		const repo = tempRepo();
		try {
			for (const [file, content] of Object.entries(m1Tree)) repo.write(file, content);
			writeReservedInputs(repo.dir);
			const base = repo.commit("chore: base");
			repo.write("crates/draftyak-protocol/src/lib.rs", "pub fn x() {}\n");
			const crates = repo.commit("feat: change the crate");
			repo.write("tools/x/Cargo.toml", "[workspace]\n");
			repo.write("tools/x/src/lib.rs", "");
			const tools = repo.commit("feat: add a workspace under tools/");
			repo.write("tools/y/oracle.toml", "[workspace]\n");
			repo.write("tools/y/src/main.rs", "fn main() {}\n");
			const renamed = repo.commit("feat: add a workspace whose manifest isn't Cargo.toml");
			const output = path.join(repo.dir, "..", "github-output");
			const config = path.join(repo.dir, "..", "child-gitconfig");
			writeFileSync(config, "[maintenance]\n\tauto = false\n");
			const run = (from: string, to: string) => {
				writeFileSync(output, "");
				const env = {
					BASE_SHA: from,
					HEAD_SHA: to,
					GITHUB_EVENT_NAME: "push",
					GITHUB_OUTPUT: output,
					GITHUB_STEP_SUMMARY: "",
					GIT_CONFIG_GLOBAL: config,
					GIT_CONFIG_NOSYSTEM: "1",
				};
				const script = path.join(import.meta.dirname, "changes.ts");
				const result = spawnSync(process.execPath, [script], {
					cwd: repo.dir,
					encoding: "utf8",
					env: { ...process.env, ...env },
				});
				return {
					code: result.status,
					stdout: result.stdout,
					outputs: readFileSync(output, "utf8"),
				};
			};
			const first = run(base, crates);
			expect(first.code, first.stdout).toBe(0);
			expect(first.outputs).toContain('areas=["rust:crates","heavy:./packages/protocol"]\n');
			expect(first.outputs).toMatch(/^rust=crates\n(?:.*\n)*heavy=\.\/packages\/protocol\n/m);
			expect(first.outputs).toContain("template-smoke=false\n");
			const second = run(crates, tools);
			expect(second.code).toBe(1);
			expect(second.stdout).toContain("no spike package's test:heavy or crates/ runs tools/x");
			expect(second.outputs).toBe("");
			const third = run(tools, renamed);
			expect(third.code).toBe(1);
			expect(third.stdout).toContain(
				"no Cargo.toml builds tools/y/oracle.toml, tools/y/src/main.rs, so nothing tests it",
			);
			expect(third.outputs).toBe("");
		} finally {
			repo.remove();
		}
	});
});

describe("explicit external crates workspace members", () => {
	const member = "apps/app/src-tauri";
	const packageSource = "[package]\nname = 'external-app'\nworkspace = '../../../crates'\n";
	const workspaceSource = "[workspace]\nmembers = ['native-core', '../apps/app/src-tauri']\n";
	const files: Record<string, string> = {
		"crates/Cargo.toml": workspaceSource,
		"crates/native-core/Cargo.toml": "[package]\nname = 'native-core'\n",
		"crates/native-core/src/lib.rs": "",
		[`${member}/Cargo.toml`]: packageSource,
		[`${member}/src/lib.rs`]: "",
		[`${member}/build.rs`]: "fn main() {}\n",
		[`${member}/tauri.conf.json`]: "{}",
	};
	const fixture = <T>(
		tree: Record<string, string>,
		check: (dir: string, select: (changed: string[]) => ReturnType<typeof classify>) => T,
	): T => {
		const dir = mkdtempSync(path.join(tmpdir(), "draftyak-external-workspace-"));
		try {
			for (const [file, content] of Object.entries(tree)) {
				mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
				writeFileSync(path.join(dir, file), content);
			}
			return check(dir, (changed) =>
				classify(
					changed,
					dir,
					() => Object.keys(tree).filter((file) => path.posix.basename(file) === "Cargo.toml"),
					() =>
						Object.keys(tree)
							.filter((file) => file.endsWith("/package.json"))
							.map((file) => ({ folder: path.posix.dirname(file), dependencies: [] })),
				),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};

	it.each(["src/lib.rs", "build.rs", "Cargo.toml", "tauri.conf.json"])(
		"selects the real crates build for the explicitly declared external %s",
		(file) =>
			fixture(files, (dir, select) => {
				expect(rustWorkspace(dir, `${member}/${file}`)).toBe("crates");
				const selected = select([`${member}/${file}`]);
				expect(selected.rust).toEqual(["crates"]);
				expect(untestedRust(selected)).toEqual([]);
				expect(selected.strayRust).toEqual([]);
			}),
	);

	it.each([
		["declared", workspaceSource, 0],
		["undeclared", "[workspace]\nmembers = ['native-core']\n", 1],
	] as const)(
		"the actual CLI requires reciprocal membership for a %s external member",
		(_, workspace, code) => {
			const repo = tempRepo();
			try {
				for (const [file, content] of Object.entries(files)) repo.write(file, content);
				repo.write("crates/Cargo.toml", workspace);
				repo.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters:\n  .: {}\n");
				writeReservedInputs(repo.dir);
				const base = repo.commit("chore: external member fixture");
				repo.write(`${member}/src/lib.rs`, "pub fn changed() {}\n");
				const head = repo.commit("feat: change external member");
				const output = path.join(repo.dir, "..", "github-output");
				const summary = path.join(repo.dir, "..", "github-summary");
				const config = path.join(repo.dir, "..", "child-gitconfig");
				writeFileSync(output, "");
				writeFileSync(summary, "");
				writeFileSync(config, "[maintenance]\n\tauto = false\n");
				const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "changes.ts")], {
					cwd: repo.dir,
					encoding: "utf8",
					windowsHide: true,
					timeout: 10_000,
					maxBuffer: 1024 * 1024,
					env: {
						...process.env,
						BASE_SHA: base,
						HEAD_SHA: head,
						GITHUB_EVENT_NAME: "push",
						GITHUB_OUTPUT: output,
						GITHUB_STEP_SUMMARY: summary,
						GIT_CONFIG_GLOBAL: config,
						GIT_CONFIG_NOSYSTEM: "1",
					},
				});
				expect(result.error).toBeUndefined();
				expect(result.signal).toBeNull();
				expect(result.status, result.stderr).toBe(code);
				const outputs = readFileSync(output, "utf8");
				const reported = readFileSync(summary, "utf8");
				if (code === 0) {
					expect(outputs).toContain('areas=["rust:crates"]\n');
					expect(outputs).toMatch(/^rust=crates\n/m);
					expect(outputs).toContain("template-smoke=false\n");
					expect(reported).toContain("- rust:crates");
				} else {
					expect(result.stdout).toContain(
						`no spike package's test:heavy or crates/ runs ${member}`,
					);
					expect(outputs).toBe("");
					expect(reported).toBe("");
				}
			} finally {
				repo.remove();
			}
		},
	);

	it("normalizes reciprocal paths and accepts comments, quoted keys and multiline literal members", () => {
		fixture(
			{
				...files,
				[`${member}/Cargo.toml`]:
					'[package]\nname = "external-app"\n"workspace" = "../../.././crates/" # owner\n',
				"crates/Cargo.toml":
					'[workspace]\n"members" = [\n  "native-core",\n  "../apps/./app/src-tauri/", # external member\n]\nexclude = ["../apps/unrelated"]\n',
			},
			(dir, select) => {
				expect(rustWorkspace(dir, `${member}/src/lib.rs`)).toBe("crates");
				expect(untestedRust(select([`${member}/src/lib.rs`]))).toEqual([]);
			},
		);
	});

	it.each([
		["undeclared member", packageSource, "[workspace]\nmembers = ['native-core']\n"],
		["missing members", packageSource, "[workspace]\n"],
		["non-workspace target", packageSource, "[package]\nname = 'not-a-workspace'\n"],
		["excluded member", packageSource, `${workspaceSource}exclude = ['../apps/app/src-tauri']\n`],
		["excluded parent", packageSource, `${workspaceSource}exclude = ['../apps']\n`],
		["ambiguous members", packageSource, `${workspaceSource}members = ['../apps/app/src-tauri']\n`],
		[
			"duplicate member aliases",
			packageSource,
			"[workspace]\nmembers = ['../apps/app/src-tauri', '../apps/./app/src-tauri']\n",
		],
		[
			"case aliases",
			packageSource,
			"[workspace]\nmembers = ['../apps/app/src-tauri', '../Apps/App/src-tauri']\n",
		],
		["duplicate workspace table", packageSource, `${workspaceSource}${workspaceSource}`],
		["ambiguous pointer", `${packageSource}workspace = '../../../crates'\n`, workspaceSource],
		[
			"escaping pointer",
			packageSource.replace("../../../crates", "../../../../outside"),
			workspaceSource,
		],
		["absolute pointer", packageSource.replace("../../../crates", "/crates"), workspaceSource],
		["Windows pointer", packageSource.replace("../../../crates", "C:/crates"), workspaceSource],
		[
			"cyclic root pointer",
			packageSource,
			`${workspaceSource}[package]\nname = 'root'\nworkspace = '../apps/app/src-tauri'\n`,
		],
		[
			"metadata lookalike",
			"[package]\nname = 'external-app'\n[package.metadata]\nworkspace = '../../../crates'\n",
			workspaceSource,
		],
		["unsupported wildcard", packageSource, "[workspace]\nmembers = ['../apps/*/src-tauri']\n"],
	])("keeps %s untested instead of claiming crates coverage", (_, source, workspace) => {
		fixture(
			{ ...files, [`${member}/Cargo.toml`]: source, "crates/Cargo.toml": workspace },
			(dir, select) => {
				expect(rustWorkspace(dir, `${member}/src/lib.rs`)).toBe(member);
				const selected = select([`${member}/src/lib.rs`]);
				expect(selected.rust).toEqual([member]);
				expect(untestedRust(selected)).toEqual([member]);
			},
		);
	});

	it("does not follow a nested crates workspace or inherit the outer member's pointer", () => {
		fixture(
			{
				...files,
				[`${member}/Cargo.toml`]: packageSource.replace(
					"../../../crates",
					"../../../crates/nested",
				),
				"crates/nested/Cargo.toml": "[workspace]\nmembers = ['../../apps/app/src-tauri']\n",
			},
			(_, select) => {
				expect(untestedRust(select([`${member}/src/lib.rs`]))).toEqual([member]);
			},
		);
		fixture(
			{
				...files,
				[`${member}/nested/Cargo.toml`]: "[package]\nname = 'nested'\n",
				[`${member}/nested/src/lib.rs`]: "",
			},
			(_, select) => {
				expect(untestedRust(select([`${member}/nested/src/lib.rs`]))).toEqual([`${member}/nested`]);
			},
		);
	});

	it("keeps an ancestor workspace authoritative rather than resolving a second claim", () => {
		fixture(
			{ ...files, "apps/Cargo.toml": "[workspace]\nmembers = ['app/src-tauri']\n" },
			(dir, select) => {
				expect(rustWorkspace(dir, `${member}/src/lib.rs`)).toBe("apps");
				expect(untestedRust(select([`${member}/src/lib.rs`]))).toEqual(["apps"]);
			},
		);
	});

	it("refuses a physically escaping crates manifest before accepting the association", () => {
		const outside = mkdtempSync(path.join(tmpdir(), "draftyak-external-cargo-target-"));
		try {
			writeFileSync(path.join(outside, "Cargo.toml"), workspaceSource);
			const withoutCrates = Object.fromEntries(
				Object.entries(files).filter(([file]) => !file.startsWith("crates/")),
			);
			fixture(withoutCrates, (dir, select) => {
				symlinkSync(
					outside,
					path.join(dir, "crates"),
					process.platform === "win32" ? "junction" : "dir",
				);
				expect(rustWorkspace(dir, `${member}/src/lib.rs`)).toBe(member);
				expect(untestedRust(select([`${member}/src/lib.rs`]))).toEqual([member]);
			});
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("refuses an aliased crates manifest even when its physical target stays inside the repository", () => {
		const withoutCrates = Object.fromEntries(
			Object.entries(files).filter(([file]) => !file.startsWith("crates/")),
		);
		fixture(
			{
				...withoutCrates,
				"native-cargo-target/Cargo.toml": workspaceSource,
				"native-cargo-target/native-core/Cargo.toml": "[package]\nname = 'native-core'\n",
				"native-cargo-target/native-core/src/lib.rs": "",
			},
			(dir, select) => {
				symlinkSync(
					path.join(dir, "native-cargo-target"),
					path.join(dir, "crates"),
					process.platform === "win32" ? "junction" : "dir",
				);
				expect(
					path.relative(realpathSync(dir), realpathSync(path.join(dir, "crates", "Cargo.toml"))),
				).toBe(path.join("native-cargo-target", "Cargo.toml"));
				expect(rustWorkspace(dir, `${member}/src/lib.rs`)).toBe(member);
				expect(untestedRust(select([`${member}/src/lib.rs`]))).toEqual([member]);
			},
		);
	});

	it("retains ignored external locks, renamed manifests and stray source refusals", () => {
		fixture(
			{
				...files,
				[`${member}/Cargo.lock`]: "version = 4\n",
				[`${member}/extra.toml`]: "[package]\nname = 'not-built'\n",
				"tools/stray/src/lib.rs": "",
			},
			(_, select) => {
				expect(untestedRust(select([`${member}/Cargo.lock`]))).toEqual([member]);
				expect(select([`${member}/extra.toml`]).strayRust).toEqual([`${member}/extra.toml`]);
				expect(select(["tools/stray/src/lib.rs"]).strayRust).toEqual(["tools/stray/src/lib.rs"]);
			},
		);
	});

	it("preserves ordinary spike ancestry and coarse crates classification", () => {
		fixture(
			{
				...files,
				"spikes/synthetic/package.json": "{}",
				"spikes/synthetic/rust/Cargo.toml": "[workspace]\nmembers = ['member']\n",
				"spikes/synthetic/rust/member/Cargo.toml": "[package]\nname = 'spike-member'\n",
				"spikes/synthetic/rust/member/src/lib.rs": "",
			},
			(dir, select) => {
				expect(rustWorkspace(dir, "spikes/synthetic/rust/member/src/lib.rs")).toBe(
					"spikes/synthetic/rust",
				);
				expect(untestedRust(select(["spikes/synthetic/rust/member/src/lib.rs"]))).toEqual([]);
				expect(select(["crates/native-core/src/lib.rs"]).rust).toEqual(["crates"]);
			},
		);
	});
});
