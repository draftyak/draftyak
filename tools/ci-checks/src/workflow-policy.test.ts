import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { actionPins, checkWorkflow } from "./workflow-policy.ts";
import { parseYaml } from "./yaml.ts";

const root = path.resolve(import.meta.dirname, "..", "..", "..");
const read = (file: string): string => readFileSync(path.join(root, file), "utf8");
const files = readdirSync(path.join(root, ".github", "workflows")).map(
	(f) => `.github/workflows/${f}`,
);
const toolchain = /^channel\s*=\s*"([^"]+)"/m.exec(read("rust-toolchain.toml"))?.[1] ?? "";

const pin = (action: string): string => `${action}@${actionPins[action]?.join(" # ")}`;
const sha = actionPins["actions/checkout"]?.[0];
const checkout = [
	`- uses: ${pin("actions/checkout")}`,
	"  with:",
	"    persist-credentials: false",
];
// A workflow with one job whose steps are the given lines.
const workflow = (on: string[], steps = checkout, permissions = ["contents: read"]): string =>
	[
		"on:",
		...on.map((line) => `  ${line}`),
		"permissions:",
		...permissions.map((line) => `  ${line}`),
		"env:",
		"  DO_NOT_TRACK: '1'",
		"  TURBO_TELEMETRY_DISABLED: '1'",
		"jobs:",
		"  a:",
		"    runs-on: ubuntu-24.04",
		"    steps:",
		...steps.map((line) => `      ${line}`),
	].join("\n");
const pr = ["pull_request:"];
const run = (expression: string): string[] => ["- run: |", `    echo "\${{ ${expression} }}"`];

const cratesSelected = "contains(fromJSON(needs.changes.outputs.areas), 'rust:crates')";

describe.each([
	["as they are", ""],
	[
		"with another step between them",
		`      - name: Fetch the locked crates\n        if: ${cratesSelected}\n        run: cargo fetch --locked --manifest-path crates/Cargo.toml\n`,
	],
])("the Rust steps of the full job %s", (_, between) => {
	const file = ".github/workflows/ci.yml";
	const source = (): string =>
		read(file)
			.replaceAll("\r\n", "\n")
			.replace("      - name: Rust checks ", (name) => between + name);
	const refusal = "must preserve full command and its execution controls: ";
	const downloadRefused = `${refusal}name="cargo-deny-`;
	const checksRefused = `${refusal}DRAFTYAK_CARGO_DENY=`;
	const orWorkflows = " || contains(fromJSON(needs.changes.outputs.areas), 'workflows')";
	const downloadIf = `        if: ${cratesSelected}${orWorkflows}\n`;
	const checksIf = `        if: ${cratesSelected}\n`;
	const step = (name: string): string => {
		const job = ciJobSource(source(), "full");
		const start = job.indexOf(`      - name: ${name}`);
		const end = job.indexOf("\n      - ", start);
		if (start < 0 || end < 0) throw new Error(`missing full step: ${name}`);
		return job.slice(start, end + 1);
	};
	// Other steps may stand between the two, so each edit stays inside its own step.
	const stepChange = (name: string, edit: (text: string) => string): string => {
		const before = step(name);
		return ciJobChange(source(), "full", before, edit(before));
	};

	it("accepts the cargo-deny download and the checks", () => {
		expect(checkWorkflow(file, source(), toolchain)).toEqual([]);
	});

	it.each([
		["another version", "DENY_VERSION: ", "DENY_VERSION: 1"],
		["another checksum", "DENY_SHA256: ", "DENY_SHA256: 0"],
		["an unchecked checksum", " --check --strict", ""],
		["an ignored mismatch", "--check --strict", "--check --strict || true"],
		["an http address", 'url="https:', 'url="http:'],
		["http allowed", "--proto '=https'", "--proto '=http,https'"],
		["no condition", downloadIf, ""],
		["no run on workflow changes", orWorkflows, ""],
		["an ignored failure", downloadIf, `${downloadIf}        continue-on-error: true\n`],
	])("refuses a cargo-deny download with %s", (_, before, after) => {
		const changed = stepChange("cargo-deny ", (text) => text.replace(before, after));
		expect(checkWorkflow(file, changed, toolchain).join("\n")).toContain(downloadRefused);
	});

	it.each([
		["another profile", "--profile rust", "--profile docs"],
		[
			"whatever cargo-deny is on PATH",
			'DRAFTYAK_CARGO_DENY="$RUNNER_TEMP/cargo-deny/cargo-deny" ',
			"",
		],
		["no condition", checksIf, ""],
		["a condition that never holds", checksIf, "        if: false\n"],
		["an ignored failure", checksIf, `${checksIf}        continue-on-error: true\n`],
	])("refuses Rust checks with %s", (_, before, after) => {
		const changed = stepChange("Rust checks ", (text) => text.replace(before, after));
		expect(checkWorkflow(file, changed, toolchain).join("\n")).toContain(checksRefused);
	});

	it.each([
		["a missing download", "cargo-deny ", 0, downloadRefused],
		["a second download", "cargo-deny ", 2, downloadRefused],
		["missing checks", "Rust checks ", 0, checksRefused],
		["the checks twice", "Rust checks ", 2, checksRefused],
	])("refuses %s", (_, name, copies, problem) => {
		const changed = stepChange(name, (text) => text.repeat(copies));
		expect(checkWorkflow(file, changed, toolchain).join("\n")).toContain(problem);
	});

	it("refuses the checks before the download", () => {
		const download = step("cargo-deny ");
		const checks = step("Rust checks ");
		const without = ciJobChange(source(), "full", download, "");
		const changed = ciJobChange(without, "full", checks, checks + download);
		expect(checkWorkflow(file, changed, toolchain).join("\n")).toContain(checksRefused);
	});
});

describe("the native receipt execution contract", () => {
	const file = ".github/workflows/native-store.yml";
	const source = (): string => read(file).replaceAll("\r\n", "\n");
	it("admits only the complete owner-only native workflow and its one-day receipt upload", () => {
		expect(checkWorkflow(file, source(), toolchain)).toEqual([]);
	});
	it.each([
		["write permission", (text: string) => text.replace("contents: read", "contents: write")],
		[
			"another runner",
			(text: string) => text.replace("runs-on: macos-15", "runs-on: ubuntu-24.04"),
		],
		["another job", (text: string) => text.replace("  native-store:", "  other:")],
		["missing owner fence", (text: string) => text.replace("github.actor == 'nicksavov'", "true")],
		["another control ref", (text: string) => text.replace(`ref: \${{ github.sha }}`, "ref: m2")],
		[
			"changed admission",
			(text: string) => text.replace("native-store.ts admit", "native-store.ts run"),
		],
		[
			"changed verification",
			(text: string) => text.replace("native-store.ts verify-source", "native-store.ts admit"),
		],
		[
			"another source checkout",
			(text: string) => text.replace(`ref: \${{ steps.source.outputs.head }}`, "ref: m2"),
		],
		[
			"ignored native failure",
			(text: string) =>
				text.replace("        id: native", "        id: native\n        continue-on-error: true"),
		],
		["renamed producer", (text: string) => text.replace("id: native", "id: other")],
		[
			"unconditional upload",
			(text: string) =>
				text.replace(
					`\${{ success() && steps.native.outputs.receipt == 'ready' }}`,
					`\${{ always() }}`,
				),
		],
		[
			"missing readiness fence",
			(text: string) =>
				text.replace(
					`\${{ success() && steps.native.outputs.receipt == 'ready' }}`,
					`\${{ success() }}`,
				),
		],
		[
			"missing attempt identity",
			(text: string) =>
				text.replace(
					`native-store-receipt-\${{ github.run_id }}-\${{ github.run_attempt }}`,
					"native-store-receipt",
				),
		],
		[
			"raw native report",
			(text: string) =>
				text.replace(
					`path: \${{ runner.temp }}/native-store-receipt.json`,
					`path: \${{ runner.temp }}/native-store.json`,
				),
		],
		[
			"broader evidence path",
			(text: string) =>
				text.replace(
					`path: \${{ runner.temp }}/native-store-receipt.json`,
					"path: spikes/*/evidence/",
				),
		],
		[
			"extra upload path",
			(text: string) =>
				text.replace(
					`path: \${{ runner.temp }}/native-store-receipt.json`,
					`path: |\n            \${{ runner.temp }}/native-store-receipt.json\n            source/`,
				),
		],
		["longer retention", (text: string) => text.replace("retention-days: 1", "retention-days: 2")],
		[
			"missing-file success",
			(text: string) => text.replace("if-no-files-found: error", "if-no-files-found: warn"),
		],
		["another command", (text: string) => `${text}      - run: echo synthetic-extra\n`],
	] as const)("refuses %s", (_name, mutate) => {
		expect(checkWorkflow(file, mutate(source()), toolchain).join("\n")).toContain(
			"trusted native receipt contract",
		);
	});

	it("refuses the same receipt path outside the exact native workflow", () => {
		expect(
			checkWorkflow(".github/workflows/unrelated.yml", source(), toolchain).join("\n"),
		).toContain("trusted native receipt");
	});
});

// The reviewed source contract, with a one-line condition within the current YAML subset.
const labelsFixture = `name: Sync approved labels
on:
  workflow_dispatch:
permissions:
  contents: read
env:
  DO_NOT_TRACK: '1'
  TURBO_TELEMETRY_DISABLED: '1'
jobs:
  sync-labels:
    if: \${{ github.event_name == 'workflow_dispatch' && github.repository == 'draftyak/draftyak' && github.actor == 'nicksavov' && github.triggering_actor == 'nicksavov' && github.ref == 'refs/heads/m11' }}
    permissions:
      contents: read
      issues: write
    runs-on: ubuntu-24.04
    steps:
      - name: Check out source
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: \${{ github.sha }}
          persist-credentials: false
      - name: Set up pnpm
        uses: pnpm/action-setup@ea17c68df8912ef543352723c149a84f56e3d413 # v6.1.0
      - name: Set up Node
        uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version-file: .node-version
      - name: Install locked dependencies
        run: pnpm install --frozen-lockfile
      - name: Validate metadata
        run: pnpm --filter @draftyak/launch-checks --fail-if-no-match metadata
      - name: Validate issue drafts and labels
        run: pnpm --filter @draftyak/launch-checks --fail-if-no-match run issues
      - name: Synchronize approved labels
        id: sync-approved-labels
        env:
          GH_TOKEN: \${{ github.token }}
        run: node tools/launch-checks/src/issues-cli.ts --sync-labels
`;
const labelsFile = ".github/workflows/labels.yml";
const labelsChange = (before: string, after: string): string => {
	if (!labelsFixture.includes(before)) throw new Error(`missing labels fixture anchor: ${before}`);
	return labelsFixture.replace(before, after);
};
const classifierChange = (before: string, after: string): string => {
	const source = read(".github/workflows/ci.yml").replaceAll("\r\n", "\n");
	const end = source.indexOf("\n  cheap:");
	const prefix = source.slice(0, end);
	if (end < 0 || !prefix.includes(before)) throw new Error("missing classifier fixture anchor");
	return prefix.replace(before, after) + source.slice(end);
};
const ciJobSource = (source: string, job: string): string => {
	const header = `\n  ${job}:\n`;
	const start = source.indexOf(header);
	if (start < 0 || start !== source.lastIndexOf(header)) throw new Error("missing unique CI job");
	const next = source.slice(start + header.length).search(/\n {2}[a-z][a-z0-9-]*:\n/);
	return source.slice(start, next < 0 ? source.length : start + header.length + next);
};
const ciJobChange = (source: string, job: string, before: string, after: string): string => {
	const block = ciJobSource(source, job);
	if (!block.includes(before)) throw new Error("missing CI job mutation anchor");
	const changed = block.replace(before, after);
	if (changed === block) throw new Error("unchanged CI job mutation");
	return source.replace(block, changed);
};
const classifierOutputs = [
	["areas", `\${{ steps.areas.outputs.areas }}`],
	["docs-only", `\${{ steps.areas.outputs.docs-only }}`],
	["rust", `\${{ steps.areas.outputs.rust }}`],
	["spikes", `\${{ steps.areas.outputs.spikes }}`],
	["spike-matrix", `\${{ steps.shards.outputs.matrix }}`],
	["spike-count", `\${{ steps.shards.outputs.count }}`],
	["heavy", `\${{ steps.areas.outputs.heavy }}`],
	["native-transport", `\${{ steps.native.outputs.native-transport }}`],
	["ordinary-heavy", `\${{ steps.native.outputs.ordinary-heavy }}`],
	["template-smoke", `\${{ steps.areas.outputs.template-smoke }}`],
	["source", `\${{ steps.source.outputs.source }}`],
] as const;

describe("workflow policy", () => {
	it.each(["&evt pull_request_target", "!event pull_request_target", "!!str workflow_run"])(
		"refuses unsupported unquoted flow event %s",
		(event) => {
			const source = workflow(pr).replace("on:\n  pull_request:\n", `on: [${event}]\n`);
			expect(source).toContain(`on: [${event}]`);
			expect(checkWorkflow("x.yml", source, toolchain).join("\n")).toContain(
				"unsupported flow sequence item",
			);
		},
	);

	it("keeps an ordinary flow event readable", () => {
		const source = workflow(pr).replace("on:\n  pull_request:\n", "on: [pull_request]\n");
		expect(source).toContain("on: [pull_request]");
		expect(checkWorkflow("x.yml", source, toolchain)).toEqual([]);
	});

	it.each(files)("%s follows the policy", (file) => {
		expect(checkWorkflow(file, read(file), toolchain)).toEqual([]);
	});

	it.each(classifierOutputs)("refuses changed classifier job output: %s", (name, value) => {
		for (const replacement of [
			"''",
			"'true'",
			`\${{ steps.other.outputs.${name} }}`,
			`\${{ steps.areas.outputs.unknown }}`,
		]) {
			if (replacement === value) continue;
			const mutated = classifierChange(`      ${name}: ${value}`, `      ${name}: ${replacement}`);
			expect(checkWorkflow(".github/workflows/ci.yml", mutated, toolchain).join("\n")).toContain(
				"must preserve classifier job output mappings",
			);
		}
	});

	it.each(classifierOutputs)("refuses a missing classifier job output: %s", (name, value) => {
		const mutated = classifierChange(`      ${name}: ${value}\n`, "");
		expect(checkWorkflow(".github/workflows/ci.yml", mutated, toolchain).join("\n")).toContain(
			"must preserve classifier job output mappings",
		);
	});

	it.each([
		["missing mapping", "    outputs:\n", "    ignored:\n"],
		["null mapping", "    outputs:\n", "    outputs: null\n    ignored:\n"],
		["extra output", "    outputs:\n", "    outputs:\n      extra: 'false'\n"],
	])("refuses %s on the classifier job", (_, before, after) => {
		const mutated = classifierChange(before, after);
		expect(checkWorkflow(".github/workflows/ci.yml", mutated, toolchain).join("\n")).toContain(
			"must preserve classifier job output mappings",
		);
	});

	it.each([
		["renamed ID", "      - id: areas", "      - id: other"],
		["missing ID", "      - id: areas\n        env:", "      - env:"],
		[
			"duplicate ID",
			"      - id: areas",
			"      - id: areas\n        run: echo classifier-disabled\n      - id: areas",
		],
		[
			"replaced command",
			"run: node tools/ci-checks/src/changes.ts",
			"run: echo classifier-disabled",
		],
		[
			"echoed command",
			"run: node tools/ci-checks/src/changes.ts",
			"run: echo node tools/ci-checks/src/changes.ts",
		],
		["condition", "      - id: areas", "      - id: areas\n        if: false"],
		["shell", "      - id: areas", "      - id: areas\n        shell: echo {0}"],
		[
			"working directory",
			"      - id: areas",
			"      - id: areas\n        working-directory: elsewhere",
		],
		["soft failure", "      - id: areas", "      - id: areas\n        continue-on-error: true"],
		[
			"base revision",
			`BASE_SHA: \${{ github.event.pull_request.base.sha || github.event.before }}`,
			`BASE_SHA: \${{ github.event.pull_request.head.sha || github.sha }}`,
		],
		[
			"head revision",
			`HEAD_SHA: \${{ github.event.pull_request.head.sha || github.sha }}`,
			"HEAD_SHA: HEAD",
		],
		[
			"missing base revision",
			`          BASE_SHA: \${{ github.event.pull_request.base.sha || github.event.before }}\n`,
			"",
		],
		[
			"extra environment",
			"      - id: areas\n        env:",
			"      - id: areas\n        env:\n          EXTRA: value",
		],
	])("refuses changed classifier producer: %s", (_, before, after) => {
		const mutated = classifierChange(before, after);
		expect(checkWorkflow(".github/workflows/ci.yml", mutated, toolchain).join("\n")).toContain(
			"must preserve changes command and its execution controls",
		);
	});

	it.each([
		`\${{ format('{0}{1}', 'requ', 'ired') }}`,
		`\${{ format('{0}{1}', 'pr-', 'title') }}`,
		`\${{ join(fromJSON('["required"]'), '') }}`,
		`\${{ github.job }}`,
		`\${{ matrix.name }}`,
		`prefix \${{ matrix.name }}`,
		`\${{ '' }}required`,
	])("refuses unreviewed computed job name %s", (name) => {
		const source = workflow(pr).replace("  a:\n", `  a:\n    name: ${name}\n`);
		expect(checkWorkflow("x.yml", source, toolchain).join("\n")).toContain(
			"unreviewed computed job name",
		);
	});

	it.each([
		`\${{ github.event.pull_request.draft && 'required (draft)' || 'required' }}`,
		`\${{ matrix.spike }} on \${{ matrix.os }}`,
	])("refuses a reviewed computed name on an unrelated job: %s", (name) => {
		const source = workflow(pr).replace("  a:\n", `  a:\n    name: ${name}\n`);
		expect(checkWorkflow("x.yml", source, toolchain).join("\n")).toContain(
			"unreviewed computed job name",
		);
	});

	it.each(["required", "required (draft)", "pr-title"])(
		"refuses the protected literal name %s in another workflow",
		(name) => {
			const source = workflow(pr).replace("  a:\n", `  a:\n    name: ${name}\n`);
			expect(checkWorkflow("x.yml", source, toolchain).join("\n")).toContain(
				"protected check name belongs",
			);
		},
	);
	it.each(["false", "0", "[]"])("refuses non-string job name %s", (name) => {
		const source = workflow(pr).replace("  a:\n", `  a:\n    name: ${name}\n`);
		expect(checkWorkflow("x.yml", source, toolchain).join("\n")).toContain(
			"unreviewed computed job name",
		);
	});

	it.each(["__proto__", '"__proto__"', "'__proto__'"])("refuses a job keyed %s", (id) => {
		const source = workflow(pr, [...checkout, ...run("github.event.pull_request.title")]).replace(
			"  a:\n",
			"  a:\n    name: required\n    permissions: write-all\n",
		);
		const problems = checkWorkflow("x.yml", source, toolchain).join("\n");
		for (const problem of ["protected check name", "job permissions", "run must not expand"]) {
			expect(problems).toContain(problem);
		}
		expect(checkWorkflow("x.yml", source.replace("  a:\n", `  ${id}:\n`), toolchain)).toEqual([
			"x.yml: line 9: __proto__ keys are not supported",
		]);
	});

	// Each workflow puts `sep` before a value on the given line; without a tab there, it has the
	// given problem.
	const withOn = (on: string): string => workflow(pr).replace("on:\n  pull_request:\n", `${on}\n`);
	it.each([
		[
			"an on event",
			(sep: string) => withOn(`on: ${sep}pull_request_target`),
			1,
			"pull_request_target is not allowed",
		],
		[
			"another on event",
			(sep: string) => withOn(`on: ${sep}workflow_run`),
			1,
			"workflow_run is not allowed",
		],
		[
			"an on flow sequence",
			(sep: string) => withOn(`on: ${sep}[push, workflow_run]`),
			1,
			"workflow_run is not allowed",
		],
		[
			"an on flow mapping",
			(sep: string) => withOn(`on: ${sep}{pull_request_target}`),
			1,
			"unsupported YAML syntax",
		],
		[
			"an on sequence item",
			(sep: string) => withOn(`on:\n  - ${sep}pull_request_target`),
			2,
			"pull_request_target is not allowed",
		],
		[
			"an on flow sequence with push",
			(sep: string) => withOn(`on: ${sep}[push, pull_request]`),
			1,
			"push may only run on the branches main or spikes-run/**",
		],
		[
			"the jobs",
			(sep: string) =>
				workflow(pr).replace(/^jobs:[\s\S]*/m, `jobs: ${sep}{"a":{"runs-on":"ubuntu-24.04"}}`),
			8,
			"unsupported YAML syntax",
		],
		[
			"the steps",
			(sep: string) =>
				workflow(pr, []).replace("    steps:", `    steps: ${sep}[{"uses":"actions/checkout@v7"}]`),
			11,
			"unsupported flow sequence item",
		],
	] as const)("refuses a tab before %s", (_, source, line, problem) => {
		expect(checkWorkflow("x.yml", source(""), toolchain).join("\n")).toContain(problem);
		expect(checkWorkflow("x.yml", source("\t"), toolchain)).toEqual([
			`x.yml: line ${line}: tabs before a value are not supported`,
		]);
	});

	it.each([
		["run", `echo "\${{ github.event.pull_request.title }}"`, "run must not expand"],
		["uses", "someone/thing@main", "uses must be owner/repo@<40-hex SHA>"],
	])("refuses a tab after a step's %s key", (key, value, problem) => {
		const source = (sep: string): string => workflow(pr, [`- ${key}:${sep}${value}`]);
		expect(checkWorkflow("x.yml", source(" "), toolchain).join("\n")).toContain(problem);
		for (const sep of ["\t", " \t", "\t "]) {
			expect(checkWorkflow("x.yml", source(sep), toolchain)).toEqual([
				"x.yml: line 12: tabs before a value are not supported",
			]);
		}
	});

	it("refuses a step in a flow sequence with a space or a tab after its key", () => {
		for (const sep of [" ", "\t"]) {
			const source = workflow(pr, []).replace(
				"    steps:",
				`    steps: [uses:${sep}someone/thing@main]`,
			);
			expect(checkWorkflow("x.yml", source, toolchain)).toEqual([
				"x.yml: line 11: unsupported flow sequence item",
			]);
		}
	});

	it.each(["branches", "branches-ignore", "paths", "paths-ignore"])(
		"refuses top-level PR %s filters on required workflows",
		(filter) => {
			for (const file of ["ci.yml", "pr-title.yml"]) {
				const source = read(`.github/workflows/${file}`).replaceAll("\r\n", "\n");
				const mutated = source.replace(
					"  pull_request:\n",
					`  pull_request:\n    ${filter}: [disabled-ci]\n`,
				);
				expect(mutated).not.toBe(source);
				expect(checkWorkflow(`.github/workflows/${file}`, mutated, toolchain).join("\n")).toContain(
					"required PR events without path/branch filters",
				);
			}
		},
	);

	it.each(["ci.yml", "pr-title.yml"])("requires every current PR event type in %s", (file) => {
		const source = read(`.github/workflows/${file}`).replaceAll("\r\n", "\n");
		const line = /^ {4}types: \[([^\n]+)\]$/m.exec(source);
		expect(line).not.toBeNull();
		const types = (line?.[1] ?? "").split(", ");
		const variants = [
			source.replace("  pull_request:", "  issue_comment:"),
			source.replace(line?.[0] ?? "", ""),
			source.replace(line?.[0] ?? "", "    types: [edited]"),
			source.replace(line?.[0] ?? "", `    types: [${[...types, "opened"].join(", ")}]`),
			...types.map((missing) =>
				source.replace(
					line?.[0] ?? "",
					`    types: [${types.filter((type) => type !== missing).join(", ")}]`,
				),
			),
		];
		for (const mutated of variants) {
			expect(mutated).not.toBe(source);
			expect(checkWorkflow(`.github/workflows/${file}`, mutated, toolchain).join("\n")).toContain(
				"required PR events without path/branch filters",
			);
		}
	});

	it.each([
		["execution shell", "    shell: bash", "    shell: echo {0}"],
		["changes job condition", "  changes:\n", "  changes:\n    if: false\n"],
		["cheap job condition", "  cheap:\n", "  cheap:\n    if: false\n"],
		[
			"cheap job strategy",
			"  cheap:\n",
			"  cheap:\n    strategy:\n      matrix:\n        include: []\n",
		],
		[
			"docs command replacement",
			"run: node tools/verify/verify.ts --profile docs",
			"run: echo docs-disabled",
		],
		["docs command removal", "        run: node tools/verify/verify.ts --profile docs\n", ""],
		["docs condition", "if: needs.changes.outputs.docs-only == 'true'", "if: false"],
		["docs condition removal", "        if: needs.changes.outputs.docs-only == 'true'\n", ""],
		[
			"cheap install replacement",
			"run: pnpm install --frozen-lockfile",
			"run: echo install-disabled",
		],
		[
			"cheap command replacement",
			"run: pnpm verify --profile cheap",
			"run: echo cheap-suite-disabled",
		],
		["cheap command removal", "        run: pnpm verify --profile cheap\n", ""],
		[
			"cheap command condition",
			"      - if: needs.changes.outputs.docs-only != 'true'\n        run: pnpm verify --profile cheap",
			"      - if: false\n        run: pnpm verify --profile cheap",
		],
		[
			"cheap condition removal",
			"      - if: needs.changes.outputs.docs-only != 'true'\n        run: pnpm verify --profile cheap",
			"      - run: pnpm verify --profile cheap",
		],
		[
			"full job condition",
			"if: needs.changes.outputs.docs-only != 'true' && (github.event_name != 'pull_request' || !github.event.pull_request.draft)",
			"if: false",
		],
		[
			"full job condition removal",
			"    if: needs.changes.outputs.docs-only != 'true' && (github.event_name != 'pull_request' || !github.event.pull_request.draft)\n",
			"",
		],
		["build replacement", "run: pnpm build", "run: echo build-disabled"],
		["build removal", "      - run: pnpm build\n", ""],
		[
			"Windows Rust setup loses ordinary crates coverage",
			"if: hashFiles('crates/Cargo.toml') != '' || needs.changes.outputs.native-transport == 'true'",
			"if: needs.changes.outputs.native-transport == 'true'",
		],
		[
			"Windows Rust setup loses native coverage",
			"if: hashFiles('crates/Cargo.toml') != '' || needs.changes.outputs.native-transport == 'true'",
			"if: hashFiles('crates/Cargo.toml') != ''",
		],
		["build condition", "      - run: pnpm build", "      - if: false\n        run: pnpm build"],
		["build shell", "      - run: pnpm build", "      - run: pnpm build\n        shell: echo {0}"],
		[
			"build working directory",
			"      - run: pnpm build",
			"      - run: pnpm build\n        working-directory: elsewhere",
		],
		[
			"build before install",
			"      - run: pnpm install --frozen-lockfile\n      - run: pnpm build",
			"      - run: pnpm build\n      - run: pnpm install --frozen-lockfile",
		],
		["heavy condition", "&& needs.changes.outputs.spike-count != '0'", "&& false"],
		["heavy condition removal", " && needs.changes.outputs.spike-count != '0'", ""],
		[
			"heavy condition inversion",
			"&& needs.changes.outputs.spike-count != '0'",
			"&& needs.changes.outputs.spike-count == '0'",
		],
		[
			"heavy command replacement",
			`node tools/verify/turbo.ts run test:heavy --concurrency=1 --log-order=stream --log-prefix=task "\${filters[@]}"`,
			"echo heavy-suite-disabled",
		],
		[
			"heavy serial flag removal",
			`node tools/verify/turbo.ts run test:heavy --concurrency=1 --log-order=stream --log-prefix=task "\${filters[@]}"`,
			`node tools/verify/turbo.ts run test:heavy --log-order=stream --log-prefix=task "\${filters[@]}"`,
		],
		["heavy parallel execution", "test:heavy --concurrency=1", "test:heavy --concurrency=2"],
		[
			"heavy echo prefix",
			`node tools/verify/turbo.ts run test:heavy --concurrency=1 --log-order=stream --log-prefix=task "\${filters[@]}"`,
			`echo node tools/verify/turbo.ts run test:heavy --concurrency=1 --log-order=stream --log-prefix=task "\${filters[@]}"`,
		],
		["heavy filter removal", ' "--filter=./$SPIKE"', ""],
		["heavy selection environment", `      SPIKE: \${{ matrix.spike }}`, "      SPIKE: ''"],
		[
			"Windows condition",
			"      - run: pnpm verify --profile windows-core\n",
			"      - if: false\n        run: pnpm verify --profile windows-core\n",
		],
	])("refuses changed CI execution contract: %s", (_, before, after) => {
		const file = ".github/workflows/ci.yml";
		const source = read(file).replaceAll("\r\n", "\n");
		const mutated = source.replace(before, after);
		expect(mutated).not.toBe(source);
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain("must preserve");
	});

	it.each([
		["shell", "defaults:\n  run:\n    shell: echo {0}\n"],
		["working directory", "defaults:\n  run:\n    working-directory: elsewhere\n"],
		["unreviewed safe shell", "defaults:\n  run:\n    shell: bash\n"],
		["null", "defaults: null\n"],
	])("refuses inherited pr-title execution defaults: %s", (_, defaults) => {
		const file = ".github/workflows/pr-title.yml";
		const mutated = defaults + read(file);
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
			"pr-title.yml must not define workflow execution defaults",
		);
	});

	it.each([
		["condition", (run: string) => `        if: false\n${run}`],
		["soft failure", (run: string) => `        continue-on-error: true\n${run}`],
		["shell", (run: string) => `        shell: echo {0}\n${run}`],
		["working directory", (run: string) => `        working-directory: elsewhere\n${run}`],
		["removed command", (_: string) => ""],
		["replaced command", (_: string) => "        run: echo validation-disabled"],
	])("refuses changed pr-title validation step: %s", (label, mutate) => {
		const file = ".github/workflows/pr-title.yml";
		const source = read(file).replaceAll("\r\n", "\n");
		for (const command of [
			"node tools/ci-checks/src/pr-meta.ts",
			'node tools/vendor-guard/src/cli.ts --commits "$BASE_SHA..$HEAD_SHA"',
		]) {
			const mutated = source.replace(`        run: ${command}`, mutate(`        run: ${command}`));
			expect(mutated, label).not.toBe(source);
			expect(checkWorkflow(file, mutated, toolchain).join("\n"), command).toContain(
				"must preserve pr-title command",
			);
		}
	});

	it.each([
		["PR_TITLE", "github.event.pull_request.title"],
		["PR_BODY", "github.event.pull_request.body"],
		["PR_HEAD_REF", "github.event.pull_request.head.ref"],
		["PR_BASE_REF", "github.event.pull_request.base.ref"],
		["BASE_SHA", "github.event.pull_request.base.sha"],
		["HEAD_SHA", "github.event.pull_request.head.sha"],
	])("refuses changed pr-title validation input: %s", (key, expression) => {
		const file = ".github/workflows/pr-title.yml";
		const source = read(file).replaceAll("\r\n", "\n");
		const mutated = source.replace(`${key}: \${{ ${expression} }}`, `${key}: unchecked`);
		expect(mutated).not.toBe(source);
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
			"must preserve pr-title command",
		);
	});

	it("keeps the jobs that CI and later rulesets rely on", () => {
		const jobs = (name: string): Record<string, unknown> =>
			(parseYaml(read(`.github/workflows/${name}`)).value as { jobs: Record<string, unknown> })
				.jobs;
		const ci = jobs("ci.yml");
		expect(Object.keys(ci)).toEqual([
			"changes",
			"cheap",
			"full",
			"spike-run",
			"spikes",
			"heavy",
			"windows-tests",
			"windows-hub-tests",
			"windows",
			"macos",
			"required",
		]);
		expect(ci.required).toMatchObject({
			if: "always()",
			name: `\${{ github.event.pull_request.draft && 'required (draft)' || 'required' }}`,
			needs: [
				"changes",
				"cheap",
				"full",
				"spikes",
				"heavy",
				"windows",
				"windows-tests",
				"windows-hub-tests",
				"macos",
			],
		});
		const reportedJobs = files.flatMap((file) =>
			Object.entries(jobs(path.basename(file))).map(([id, job]) => ({
				file,
				id,
				name: (job as { name?: string }).name ?? id,
			})),
		);
		for (const [name, file, id] of [
			["required", ".github/workflows/ci.yml", "required"],
			["pr-title", ".github/workflows/pr-title.yml", "pr-title"],
		] as const) {
			expect(
				reportedJobs.filter((job) => job.name.includes(name)).map((job) => [job.file, job.id]),
			).toEqual([[file, id]]);
		}
		expect([jobs("dco.yml"), jobs("pr-title.yml")].map(Object.keys)).toEqual([
			["dco"],
			["pr-title"],
		]);
		expect(jobs("pr-title.yml")).toMatchObject({
			"pr-title": {
				steps: [
					{ with: { "fetch-depth": 0 } },
					{},
					{ run: "node tools/ci-checks/src/pr-meta.ts" },
					{ run: 'node tools/vendor-guard/src/cli.ts --commits "$BASE_SHA..$HEAD_SHA"' },
					{ run: "node tools/ci-checks/src/commit-identity.ts" },
				],
			},
		});
		// Pin the job and whole validation steps: conditions, soft failure or input changes bypass checks.
		const prTitle = jobs("pr-title.yml")["pr-title"] as { steps: unknown[] };
		expect(Object.keys(prTitle)).toEqual(["runs-on", "timeout-minutes", "steps"]);
		expect(prTitle.steps.slice(2)).toEqual([
			{
				env: {
					PR_TITLE: `\${{ github.event.pull_request.title }}`,
					PR_BODY: `\${{ github.event.pull_request.body }}`,
					PR_HEAD_REF: `\${{ github.event.pull_request.head.ref }}`,
					PR_BASE_REF: `\${{ github.event.pull_request.base.ref }}`,
				},
				run: "node tools/ci-checks/src/pr-meta.ts",
			},
			{
				env: {
					BASE_SHA: `\${{ github.event.pull_request.base.sha }}`,
					HEAD_SHA: `\${{ github.event.pull_request.head.sha }}`,
				},
				run: 'node tools/vendor-guard/src/cli.ts --commits "$BASE_SHA..$HEAD_SHA"',
			},
			{
				env: {
					BASE_SHA: `\${{ github.event.pull_request.base.sha }}`,
					HEAD_SHA: `\${{ github.event.pull_request.head.sha }}`,
					BASE_REPO: `\${{ github.repository }}`,
					HEAD_REPO: `\${{ github.event.pull_request.head.repo.full_name }}`,
					BASE_REF: `\${{ github.event.pull_request.base.ref }}`,
					HEAD_REF: `\${{ github.event.pull_request.head.ref }}`,
				},
				run: "node tools/ci-checks/src/commit-identity.ts",
			},
		]);
		expect(jobs("zizmor.yml")).toMatchObject({
			zizmor: {
				steps: [
					{},
					{ with: { version: "1.31.1", "online-audits": true, "advanced-security": false } },
				],
			},
		});
	});

	it("runs Windows on ready non-doc PRs and captures the tested source in every contributing job", () => {
		const ci = (
			parseYaml(read(".github/workflows/ci.yml")).value as {
				jobs: Record<
					string,
					{
						if?: string;
						outputs?: Record<string, string>;
						steps: Record<string, unknown>[];
					}
				>;
			}
		).jobs;
		expect(ci.windows?.if).toBe(
			"needs.changes.outputs.docs-only != 'true' && (github.ref == 'refs/heads/main' || (github.event_name == 'pull_request' && !github.event.pull_request.draft) || (github.event_name != 'pull_request' && (needs.changes.outputs.native-transport == 'true' || (contains(fromJSON(needs.changes.outputs.areas), 'heavy:...{./apps/hub}') || contains(fromJSON(needs.changes.outputs.areas), 'heavy:./apps/hub')))))",
		);
		expect(
			ci.windows?.steps.find((step) => step.run === "pnpm verify --profile windows-core"),
		).toEqual({
			run: "pnpm verify --profile windows-core",
			env: { TURBO_CONCURRENCY: "1" },
		});
		expect(ci.windows?.steps.at(-1)?.run).toBe(
			"pnpm exec node tools/ci-checks/src/native-transport.ts run",
		);
		for (const name of [
			"changes",
			"cheap",
			"full",
			"spikes",
			"heavy",
			"windows",
			"windows-tests",
			"windows-hub-tests",
			"macos",
		]) {
			const job = ci[name];
			expect(job?.outputs?.source, name).toBe(`\${{ steps.source.outputs.source }}`);
			const steps = job?.steps ?? [];
			expect(steps[0], name).toMatchObject({
				with: { ref: `\${{ github.sha }}`, "persist-credentials": false },
			});
			const capture = steps.findIndex((step) => step.id === "source");
			expect(capture, name).toBe(2);
			expect(steps[capture], name).toEqual({
				id: "source",
				run: "node tools/ci-checks/src/verification-receipt.ts capture",
			});
		}
		expect(ci.required?.steps.at(-2)).toMatchObject({
			run: "node tools/ci-checks/src/verification-receipt.ts report",
			env: {
				CI_NEEDS: `\${{ toJSON(needs) }}`,
				CI_HEAD_SHA: `\${{ github.event.pull_request.head.sha || github.sha }}`,
				CI_BASE_SHA: `\${{ github.event.pull_request.base.sha || github.event.before }}`,
				CI_PR_DRAFT: `\${{ github.event.pull_request.draft == true }}`,
			},
		});
		expect(ci.required?.steps.at(-1)).toMatchObject({
			if: "always()",
			with: {
				name: `ci-verification-\${{ github.run_id }}-\${{ github.run_attempt }}`,
				path: `\${{ runner.temp }}/ci-verification.json`,
				"if-no-files-found": "error",
				"retention-days": 7,
			},
		});
	});

	it.each([
		["another workflow", ".github/workflows/other.yml", (source: string) => source],
		[
			"another job",
			".github/workflows/ci.yml",
			(source: string) => source.replace("  required:\n", "  report:\n"),
		],
		[
			"a directory",
			".github/workflows/ci.yml",
			(source: string) =>
				source.replace(`\${{ runner.temp }}/ci-verification.json`, `\${{ runner.temp }}/`),
		],
		[
			"a wildcard",
			".github/workflows/ci.yml",
			(source: string) =>
				source.replace(`\${{ runner.temp }}/ci-verification.json`, `\${{ runner.temp }}/*.json`),
		],
		[
			"a second upload path",
			".github/workflows/ci.yml",
			(source: string) =>
				source.replace(
					`          path: \${{ runner.temp }}/ci-verification.json`,
					`          path: |\n            \${{ runner.temp }}/ci-verification.json\n            apps/app/src-tauri/target/release/bundle/`,
				),
		],
		[
			"longer retention",
			".github/workflows/ci.yml",
			(source: string) => source.replace("retention-days: 7", "retention-days: 8"),
		],
		[
			"missing-file success",
			".github/workflows/ci.yml",
			(source: string) => source.replace("if-no-files-found: error", "if-no-files-found: warn"),
		],
	])("refuses receipt uploads with %s", (_, file, mutate) => {
		const source = read(".github/workflows/ci.yml").replaceAll("\r\n", "\n");
		const required = ciJobSource(source, "required");
		expect(
			checkWorkflow(file, source.replace(required, mutate(required)), toolchain).join("\n"),
		).toContain("fixed CI receipt");
	});

	it.each(["true", "false", `\${{ failure() }}`, "[]"])(
		"refuses job and step continue-on-error: %s in ci.yml regardless of its value",
		(value) => {
			const job = workflow(pr).replace(
				"    runs-on:",
				`    continue-on-error: ${value}\n    runs-on:`,
			);
			const step = workflow(pr, [...checkout, `  continue-on-error: ${value}`]);
			for (const source of [job, step]) {
				expect(checkWorkflow(".github/workflows/ci.yml", source, toolchain).join("\n")).toContain(
					"ci.yml must not contain continue-on-error",
				);
				expect(checkWorkflow(".github/workflows/spikes.yml", source, toolchain)).toEqual([]);
			}
		},
	);

	it("refuses continue-on-error outside jobs and steps in ci.yml too", () => {
		const source = `${workflow(pr)}\ncontinue-on-error: false\n`;
		expect(checkWorkflow(".github/workflows/ci.yml", source, toolchain).join("\n")).toContain(
			"ci.yml must not contain continue-on-error",
		);
	});

	it("runs spikes.yml on spikes-run/** pushes and dispatch only, and nothing else on those pushes", () => {
		const triggers = Object.fromEntries(
			files.map((file) => [
				path.basename(file),
				(parseYaml(read(file)).value as { on: unknown }).on,
			]),
		);
		for (const [file, on] of Object.entries(triggers)) {
			const branches = (on as { push?: { branches?: string[] } }).push?.branches ?? [];
			expect(branches.includes("spikes-run/**"), file).toBe(file === "spikes.yml");
		}
		const spikes = triggers["spikes.yml"] as Record<string, unknown>;
		expect(Object.keys(spikes)).toEqual(["push", "workflow_dispatch"]);
		expect(spikes.push).toEqual({ branches: ["spikes-run/**"] });
		expect(Object.keys(spikes.workflow_dispatch as object)).toEqual(["inputs"]);
		const inputs = (spikes.workflow_dispatch as { inputs: Record<string, unknown> }).inputs;
		expect(Object.keys(inputs)).toEqual(["spikes", "os", "node", "tests"]);
		// Dispatch matches a pushed spikes/run.json, where tests is optional too.
		expect(inputs.tests).toMatchObject({ required: false, type: "string" });
	});

	it("allows push to spikes-run/**, evidence uploads, read-only jobs and github.sha in run", () => {
		const steps = [
			`- uses: ${pin("actions/upload-artifact")}`,
			"  with:",
			"    path: spikes/*/evidence/",
		];
		const source = workflow(
			["push:", "  branches: ['spikes-run/**']"],
			[...steps, ...run("github.event_name"), ...run("github.sha")],
		).replace("    runs-on:", "    permissions:\n      contents: read\n    runs-on:");
		expect(checkWorkflow("x.yml", source, "1.95.0")).toEqual([]);
	});

	describe("M10 candidate tag filters", () => {
		const candidateFiles = [".github/workflows/release.yml", ".github/workflows/mobile.yml"];
		const tags = "  tags: ['m10-rc-*']";
		const tagged = (extra: string[] = [], steps = checkout): string =>
			workflow(["push:", tags, ...extra], steps);

		it.each(candidateFiles)(
			"admits the exact tag filter and existing events/branches in %s",
			(file) => {
				for (const on of [
					["push:", tags],
					["push:", "  tags:", "    - 'm10-rc-*'"],
					["push:", "  branches: [main]", tags],
					["push:", "  branches: ['spikes-run/**']", tags],
					["push:", "  branches: [main, 'spikes-run/**']", tags],
					["push:", "  branches: [main]"],
					["push:", "  branches: ['spikes-run/**']"],
					[
						"push:",
						tags,
						"workflow_dispatch:",
						"pull_request:",
						"schedule:",
						"  - cron: '0 0 * * 0'",
					],
				]) {
					expect(checkWorkflow(file, workflow(on), toolchain), on.join("\n")).toEqual([]);
				}
				expect(checkWorkflow(file, tagged(["  paths: ['apps/**']"]), toolchain)).toEqual([]);
				expect(checkWorkflow(file, tagged(["  paths-ignore: ['docs/**']"]), toolchain)).toEqual([]);
			},
		);

		it.each(candidateFiles)("admits quoted own tag keys in %s", (file) => {
			for (const key of ["'tags'", '"tags"']) {
				const source = workflow(["push:", `  ${key}: ['m10-rc-*']`]);
				expect(checkWorkflow(file, source, toolchain)).toEqual([]);
			}
		});

		it.each(candidateFiles)("refuses prototype and duplicate tag fields in %s", (file) => {
			for (const key of ["__proto__", "'__proto__'", '"__proto__"']) {
				const inherited = [`  ${key}:`, "    tags: ['m10-rc-*']"];
				for (const fields of [
					inherited,
					["  branches: [main]", ...inherited],
					[...inherited, ...inherited],
				]) {
					expect(checkWorkflow(file, workflow(["push:", ...fields]), toolchain)).not.toEqual([]);
				}
			}
			for (const key of ["tags", "'tags'", '"tags"']) {
				const source = workflow(["push:", tags, `  ${key}: ['m10-rc-*']`]);
				expect(checkWorkflow(file, source, toolchain)).not.toEqual([]);
			}
		});

		it.each([
			"x.yml",
			".github/workflows/ci.yml",
			".github/workflows/spikes.yml",
			".github/workflows/release.yaml",
			".github/workflows/mobile.yaml",
			".github/workflows/Release.yml",
			".github/workflows/Mobile.yml",
			".github/workflows/release-extra.yml",
			".github/workflows/subdir/release.yml",
			"./.github/workflows/release.yml",
			"release.yml",
			"mobile.yml",
		])("refuses the candidate tag pattern in another exact filename: %s", (file) => {
			for (const extra of [[], ["  branches: [main]"]]) {
				expect(checkWorkflow(file, tagged(extra), toolchain).join("\n")).toContain(
					"push may only run",
				);
			}
		});

		it.each(candidateFiles)(
			"refuses broad, wrong, extra and malformed tag patterns in %s",
			(file) => {
				for (const value of [
					"['*']",
					"['**']",
					"['v*']",
					"['m10-*']",
					"['m10-rc-**']",
					"['m10-rc-1']",
					"['!m10-rc-*']",
					"['m10-rc-*', 'v*']",
					"['m10-rc-*', 'm10-rc-*']",
					"['m10-rc-*', 'm10-rc-1']",
					"['m10-rc-* ']",
					`['\${{ inputs.tag }}']`,
					"[]",
					"'m10-rc-*'",
					"null",
					"true",
					"42",
					"[42]",
					"[null]",
				]) {
					for (const branches of [[], ["  branches: [main]"]]) {
						const source = workflow(["push:", `  tags: ${value}`, ...branches]);
						expect(checkWorkflow(file, source, toolchain).join("\n"), value).toContain(
							"push may only run",
						);
					}
				}
			},
		);

		it.each(candidateFiles)("retains branch validation beside valid tags in %s", (file) => {
			for (const value of [
				"[m10]",
				"[main, m10]",
				"['*']",
				"['main*']",
				"['refs/heads/main']",
				"['spikes-run/*']",
				"[]",
				"main",
				"null",
				"[true]",
				"[42]",
			]) {
				expect(
					checkWorkflow(file, tagged([`  branches: ${value}`]), toolchain).join("\n"),
					value,
				).toContain("push may only run");
			}
		});

		it.each(candidateFiles)("refuses a map masquerading as the one-tag list in %s", (file) => {
			for (const branches of [[], ["  branches: [main]"]]) {
				const source = workflow([
					"push:",
					"  tags:",
					"    0: 'm10-rc-*'",
					"    length: 1",
					...branches,
				]);
				expect(checkWorkflow(file, source, toolchain).join("\n")).toContain("push may only run");
			}
		});

		it.each(candidateFiles)(
			"refuses ignored filters, extra filters and unfiltered pushes in %s",
			(file) => {
				for (const filter of ["tags-ignore: ['*']", "branches-ignore: [m10]", "unknown: [main]"]) {
					expect(checkWorkflow(file, tagged([`  ${filter}`]), toolchain).join("\n")).toContain(
						"push may only run",
					);
				}
				for (const on of [
					["push:"],
					["push:", "  paths: ['apps/**']"],
					["push:", "  paths-ignore: ['docs/**']"],
					["push:", "  tags-ignore: ['v*']"],
					["push:", "  branches-ignore: [m10]"],
				]) {
					expect(checkWorkflow(file, workflow(on), toolchain).join("\n")).toContain(
						"push may only run",
					);
				}
				for (const on of ["push", "[push]", "[push, workflow_dispatch]"]) {
					const source = workflow(["push:"]).replace("on:\n  push:", `on: ${on}`);
					expect(checkWorkflow(file, source, toolchain).join("\n")).toContain("push may only run");
				}
			},
		);

		it.each(candidateFiles)(
			"retains security and artifact refusals with permitted tags in %s",
			(file) => {
				const source = tagged();
				const upload = (path: string): string =>
					tagged([], [`- uses: ${pin("actions/upload-artifact")}`, "  with:", `    path: ${path}`]);
				for (const [changed, problem] of [
					[
						source.replace("permissions:\n  contents: read", "permissions:\n  contents: write"),
						"exactly `contents: read`",
					],
					[
						source.replace("    runs-on:", "    permissions: write-all\n    runs-on:"),
						"job permissions may only be",
					],
					[source.replace("  DO_NOT_TRACK: '1'\n", ""), "DO_NOT_TRACK"],
					[tagged(["pull_request_target:"]), "pull_request_target is not allowed"],
					[tagged(["workflow_run:"]), "workflow_run is not allowed"],
					[tagged([], ["- uses: actions/checkout@v7"]), "40-hex SHA"],
					[tagged([], [`- uses: actions/checkout@${sha}`]), "# v7.0.1"],
					[tagged([], [`- uses: ${pin("actions/checkout")}`]), "persist-credentials"],
					[tagged([], run("github.event.pull_request.title")), "through env"],
					[tagged([], run("inputs.name")), "through env"],
					[upload("app.apk"), "never an installable build"],
					[upload(`\${{ runner.temp }}/ci-verification.json`), "fixed CI receipt"],
				]) {
					expect(checkWorkflow(file, changed ?? "", toolchain).join("\n")).toContain(problem);
				}
				expect(checkWorkflow(file, upload("spikes/*/evidence/"), toolchain)).toEqual([]);
			},
		);
	});

	describe("the exact labels contract", () => {
		it("admits the reviewed seven-step source without executing future commands", () => {
			expect(checkWorkflow(labelsFile, labelsFixture, toolchain)).toEqual([]);
		});

		it("accepts comments, CRLF and reordered mappings with identical parsed values", () => {
			for (const source of [
				labelsChange(
					"      contents: read\n      issues: write",
					"      issues: write\n      contents: read",
				),
				labelsFixture.replaceAll("\n", "\r\n"),
				`# labels\n${labelsFixture}`,
			])
				expect(checkWorkflow(labelsFile, source, toolchain)).toEqual([]);
		});

		it.each([
			"labels.yml",
			".github/workflows/labels.yaml",
			".github/workflows/Labels.yml",
			".github/workflows/labels-extra.yml",
			".github/workflows/subdir/labels.yml",
			"./.github/workflows/labels.yml",
			".github/workflows/ci.yml",
			".github/workflows/release.yml",
			".github/workflows/mobile.yml",
			".github/workflows/x.yml",
		])("does not grant label writes to another exact filename: %s", (file) => {
			expect(checkWorkflow(file, labelsFixture, toolchain)).not.toEqual([]);
		});

		it.each(["x.yml", ".github/workflows/release.yml", ".github/workflows/mobile.yml"])(
			"keeps ordinary read-only workflows accepted in %s",
			(file) => {
				for (const events of [
					pr,
					["workflow_dispatch:"],
					["schedule:", "  - cron: '0 0 * * 0'"],
					["push:", "  branches: [main]"],
					["push:", "  branches: ['spikes-run/**']"],
				]) {
					const source = workflow(events).replace(
						"    runs-on:",
						"    permissions:\n      contents: read\n    runs-on:",
					);
					expect(checkWorkflow(file, source, toolchain)).toEqual([]);
				}
				expect(checkWorkflow(file, labelsChange("      issues: write\n", ""), toolchain)).toEqual(
					[],
				);
			},
		);

		it("requires the contract even when labels.yml is read-only", () => {
			expect(checkWorkflow(labelsFile, workflow(["workflow_dispatch:"]), toolchain)).not.toEqual(
				[],
			);
			expect(
				checkWorkflow(labelsFile, labelsChange("      issues: write\n", ""), toolchain),
			).not.toEqual([]);
		});

		it.each([
			["another job", "  sync-labels:", "  another-job:"],
			[
				"extra job",
				"jobs:",
				"jobs:\n  extra:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo extra",
			],
			["no dispatch", "  workflow_dispatch:", "  pull_request:"],
			["push event", "  workflow_dispatch:", "  workflow_dispatch:\n  push:\n    branches: [main]"],
			[
				"schedule event",
				"  workflow_dispatch:",
				"  workflow_dispatch:\n  schedule:\n    - cron: '0 0 * * 0'",
			],
			["workflow call", "  workflow_dispatch:", "  workflow_dispatch:\n  workflow_call:"],
			["forbidden event", "  workflow_dispatch:", "  workflow_dispatch:\n  pull_request_target:"],
			["empty inputs", "  workflow_dispatch:", "  workflow_dispatch:\n    inputs:"],
			[
				"ref input",
				"  workflow_dispatch:",
				"  workflow_dispatch:\n    inputs:\n      ref:\n        type: string",
			],
			[
				"dispatch extra property",
				"  workflow_dispatch:",
				"  workflow_dispatch:\n    unexpected: true",
			],
			["event scalar", "on:\n  workflow_dispatch:", "on: workflow_dispatch"],
			["event list", "on:\n  workflow_dispatch:", "on: [workflow_dispatch]"],
			["guard missing", "    if:", "    other-condition:"],
			["event guard", "github.event_name == 'workflow_dispatch'", "github.event_name == 'push'"],
			[
				"repository guard",
				"github.repository == 'draftyak/draftyak'",
				"github.repository == 'draftyak/other'",
			],
			["original actor", "github.actor == 'nicksavov'", "github.actor == 'other-owner'"],
			[
				"rerun actor",
				"github.triggering_actor == 'nicksavov'",
				"github.triggering_actor == 'other-owner'",
			],
			["rerun guard missing", " && github.triggering_actor == 'nicksavov'", ""],
			["main ref", "refs/heads/m11", "refs/heads/main"],
			["tag ref", "refs/heads/m11", "refs/tags/m11"],
			["item ref", "refs/heads/m11", "refs/heads/m11-12-labels"],
			["weakened guard", " && github.repository", " || github.repository"],
			[
				"guard suffix",
				"github.ref == 'refs/heads/m11' }}",
				"github.ref == 'refs/heads/m11' || always() }}",
			],
			["top write", "permissions:\n  contents: read", "permissions:\n  contents: write"],
			[
				"top issues write",
				"permissions:\n  contents: read",
				"permissions:\n  contents: read\n  issues: write",
			],
			["job contents write", "      contents: read", "      contents: write"],
			["job extra write", "      issues: write", "      issues: write\n      actions: write"],
			[
				"job scalar write",
				"    permissions:\n      contents: read\n      issues: write",
				"    permissions: write-all",
			],
			["wrong runner", "runs-on: ubuntu-24.04", "runs-on: self-hosted"],
			["checkout moving ref", `ref: \${{ github.sha }}`, "ref: m11"],
			["checkout input ref", `ref: \${{ github.sha }}`, `ref: \${{ inputs.ref }}`],
			["checkout credentials", "persist-credentials: false", "persist-credentials: true"],
			["checkout credential string", "persist-credentials: false", "persist-credentials: 'false'"],
			[
				"checkout alternate token",
				"          persist-credentials: false",
				`          persist-credentials: false\n          token: \${{ secrets.ALTERNATE_TOKEN }}`,
			],
			["Node override", "node-version-file: .node-version", "node-version: '26'"],
			[
				"pnpm override",
				"      - name: Set up Node",
				"        with:\n          version: '11'\n      - name: Set up Node",
			],
			["unlocked install", "run: pnpm install --frozen-lockfile", "run: pnpm install"],
			[
				"metadata omitted",
				"run: pnpm --filter @draftyak/launch-checks --fail-if-no-match metadata",
				"run: echo validated",
			],
			[
				"issues omitted",
				"run: pnpm --filter @draftyak/launch-checks --fail-if-no-match run issues",
				"run: echo validated",
			],
			["issues without run", "--fail-if-no-match run issues", "--fail-if-no-match issues"],
			["metadata masked", "--fail-if-no-match metadata", "--fail-if-no-match metadata || true"],
			[
				"wrong CLI",
				"node tools/launch-checks/src/issues-cli.ts --sync-labels",
				"node tools/launch-checks/src/other.ts --sync-labels",
			],
			[
				"extra CLI argument",
				"issues-cli.ts --sync-labels",
				"issues-cli.ts --sync-labels --repo other",
			],
			[
				"mutating command masked",
				"issues-cli.ts --sync-labels",
				"issues-cli.ts --sync-labels || true",
			],
			["step id", "id: sync-approved-labels", "id: another-step"],
			["missing final token", `          GH_TOKEN: \${{ github.token }}\n`, ""],
			["PAT token", `GH_TOKEN: \${{ github.token }}`, `GH_TOKEN: \${{ secrets.ALTERNATE_TOKEN }}`],
			["token context", `GH_TOKEN: \${{ github.token }}`, `GH_TOKEN: \${{ github.event.token }}`],
			[
				"extra token",
				`GH_TOKEN: \${{ github.token }}`,
				`GH_TOKEN: \${{ github.token }}\n          GITHUB_TOKEN: \${{ github.token }}`,
			],
			[
				"token command",
				"run: node tools/launch-checks/src/issues-cli.ts --sync-labels",
				`run: node tools/launch-checks/src/issues-cli.ts --sync-labels \${{ github.token }}`,
			],
			[
				"workflow token",
				"env:\n  DO_NOT_TRACK",
				`env:\n  GH_TOKEN: \${{ github.token }}\n  DO_NOT_TRACK`,
			],
			["job token", "    runs-on:", `    env:\n      GH_TOKEN: \${{ github.token }}\n    runs-on:`],
			["workflow shell default", "jobs:", "defaults:\n  run:\n    shell: sh\njobs:"],
			[
				"workflow directory default",
				"jobs:",
				"defaults:\n  run:\n    working-directory: other\njobs:",
			],
			["workflow environment", "jobs:", "environment: other\njobs:"],
			["workflow shell environment", "  DO_NOT_TRACK:", "  BASH_ENV: override.sh\n  DO_NOT_TRACK:"],
			["workflow path environment", "  DO_NOT_TRACK:", "  PATH: other\n  DO_NOT_TRACK:"],
			["workflow token host", "  DO_NOT_TRACK:", "  GH_HOST: other.invalid\n  DO_NOT_TRACK:"],
			["telemetry off removed", "  DO_NOT_TRACK: '1'\n", ""],
			["step name changed", "name: Validate metadata", "name: Other validation"],
			["workflow name changed", "name: Sync approved labels", "name: Other labels"],
		])("refuses a changed labels contract: %s", (_name, before, after) => {
			expect(
				checkWorkflow(labelsFile, labelsChange(before ?? "", after ?? ""), toolchain),
			).not.toEqual([]);
		});

		it.each([
			"defaults:\n      run:\n        shell: sh",
			"defaults:\n      run:\n        working-directory: other",
			"environment: other",
			"continue-on-error: false",
			"continue-on-error: true",
			"container: other",
			"strategy:\n      matrix:\n        node: [26]",
			"needs: other",
			"env:\n      NODE_OPTIONS: --import=other.mjs",
		])("refuses effective job execution overrides: %s", (field) => {
			expect(
				checkWorkflow(
					labelsFile,
					labelsChange("    runs-on:", `    ${field}\n    runs-on:`),
					toolchain,
				),
			).not.toEqual([]);
		});

		it.each([
			"Check out source",
			"Set up pnpm",
			"Set up Node",
			"Install locked dependencies",
			"Validate metadata",
			"Validate issue drafts and labels",
			"Synchronize approved labels",
		])("pins execution fields and token placement at the %s step", (name) => {
			for (const extra of [
				"if: false",
				"if: always()",
				"continue-on-error: true",
				"continue-on-error: false",
				"shell: sh",
				"working-directory: other",
				"environment: other",
				`env:\n          GH_TOKEN: \${{ github.token }}`,
				"env:\n          BASH_ENV: other.sh",
				"run: echo extra",
				`uses: ${pin("actions/cache")}`,
			]) {
				const source = labelsChange(
					`      - name: ${name}`,
					`      - name: ${name}\n        ${extra}`,
				);
				expect(checkWorkflow(labelsFile, source, toolchain), `${name}: ${extra}`).not.toEqual([]);
			}
		});

		it("requires exactly seven ordered steps without artifacts or an earlier token step", () => {
			for (const extra of [
				"      - run: echo extra\n",
				`      - uses: ${pin("actions/upload-artifact")}\n        with:\n          path: spikes/*/evidence/\n`,
				`      - uses: ${pin("actions/upload-artifact")}\n        with:\n          path: app.apk\n`,
				`      - env:\n          GH_TOKEN: \${{ github.token }}\n        run: echo earlier\n`,
			]) {
				for (const source of [
					labelsFixture + extra,
					labelsChange("    steps:\n", `    steps:\n${extra}`),
				]) {
					expect(checkWorkflow(labelsFile, source, toolchain)).not.toEqual([]);
				}
			}
			const install =
				"      - name: Install locked dependencies\n        run: pnpm install --frozen-lockfile\n";
			expect(checkWorkflow(labelsFile, labelsChange(install, ""), toolchain)).not.toEqual([]);
			const reordered = labelsFixture
				.replace(install, "")
				.replace("      - name: Check out source", `${install}      - name: Check out source`);
			expect(checkWorkflow(labelsFile, reordered, toolchain)).not.toEqual([]);
		});

		it.each(["actions/checkout", "pnpm/action-setup", "actions/setup-node"])(
			"retains existing action pins and version comments for %s",
			(action) => {
				for (const changed of [
					`${action}@v1`,
					`${action}@${"a".repeat(40)} # v1`,
					`${action}@${actionPins[action]?.[0]}`,
					`${action}@${actionPins[action]?.[0]} # v0`,
					pin("actions/cache"),
				])
					expect(
						checkWorkflow(labelsFile, labelsChange(pin(action), changed), toolchain),
					).not.toEqual([]);
			},
		);

		it.each(
			["__proto__", "'__proto__'", '"__proto__"', "extra"].flatMap((key) => [
				{
					name: `${key} job`,
					source: labelsChange(
						"jobs:\n",
						`jobs:\n  ${key}:\n    permissions: write-all\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo extra\n`,
					),
				},
				{
					name: `${key} environment entry`,
					source: labelsChange("env:\n", `env:\n  ${key}: \${{ github.token }}\n`),
				},
				{
					name: `${key} action input`,
					source: labelsChange(
						"          persist-credentials: false\n",
						`          persist-credentials: false\n          ${key}: x\n`,
					),
				},
			]),
		)("refuses extra labels fields under $name", ({ source }) => {
			expect(checkWorkflow(labelsFile, source, toolchain)).not.toEqual([]);
		});

		it("retains parser refusal of folded conditions, aliases and duplicate keys", () => {
			for (const source of [
				labelsChange("    if: ", "    if: >-\n      "),
				labelsChange("jobs:", "jobs: &jobs"),
				labelsChange("  sync-labels:", "  sync-labels:\n  sync-labels:"),
			])
				expect(checkWorkflow(labelsFile, source, toolchain)).not.toEqual([]);
		});
	});

	it.each([
		["write permissions", workflow(pr, checkout, ["contents: write"]), "exactly `contents: read`"],
		["extra permissions", workflow(pr, checkout, ["contents: read", "id-token: write"]), "exactly"],
		[
			"job permissions",
			workflow(pr).replace("    runs-on:", "    permissions: write-all\n    runs-on:"),
			"job permissions may only be",
		],
		["telemetry on", workflow(pr).replace("  DO_NOT_TRACK: '1'\n", ""), "DO_NOT_TRACK"],
		[
			"pull_request_target",
			workflow(["pull_request_target:"]),
			"pull_request_target is not allowed",
		],
		["workflow_run", workflow(["workflow_run:"]), "workflow_run is not allowed"],
		[
			"push to another branch",
			workflow(["push:", "  branches: [main, release]"]),
			"push may only run",
		],
		["push to every branch", workflow(["push:"]), "push may only run"],
		[
			"push to a spikes-run lookalike",
			workflow(["push:", "  branches: ['spikes-run/*', 'spikes-run-**']"]),
			"push may only run",
		],
		[
			"push with branches-ignore",
			workflow(["push:", "  branches-ignore: [main]"]),
			"push may only run",
		],
		[
			"push to spikes-run/** on tags",
			workflow(["push:", "  branches: ['spikes-run/**']", "  tags: ['*']"]),
			"push may only run",
		],
		[
			"push on tags",
			workflow(["push:", "  branches: [main]", "  tags: ['v*']"]),
			"push may only run",
		],
		["a tag ref", workflow(pr, ["- uses: actions/checkout@v7"]), "40-hex SHA"],
		["a SHA without a comment", workflow(pr, [`- uses: actions/checkout@${sha}`]), "# v7.0.1"],
		[
			"an unlisted action",
			workflow(pr, [`- uses: someone/thing@${sha} # v1`]),
			"not in the pinned",
		],
		[
			"persisted credentials",
			workflow(pr, [`- uses: ${pin("actions/checkout")}`]),
			"persist-credentials",
		],
		["github.event in run", workflow(pr, run("github.event.pull_request.title")), "through env"],
		["inputs in run", workflow(pr, run("inputs.name")), "through env"],
		["github.head_ref in run", workflow(pr, run("github.head_ref")), "through env"],
		["index syntax in run", workflow(pr, run("github['event']['pull_request']")), "through env"],
		["the github context in run", workflow(pr, run("toJSON(github)")), "through env"],
		["upper case in run", workflow(pr, run("GITHUB.EVENT.pull_request.title")), "through env"],
		[
			"an app upload",
			workflow(pr, [`- uses: ${pin("actions/upload-artifact")}`, "  with:", "    path: a.apk"]),
			"never",
		],
		[
			"Rust without its toolchain",
			workflow(pr, [`- uses: ${pin("dtolnay/rust-toolchain")}`]),
			"toolchain: 1.95.0",
		],
		["YAML outside the subset", workflow(pr, ["- uses: &pin x"]), "unsupported YAML syntax"],
		["a lone CR", workflow(["push:", "  branches: [main] #\r    tags: ['v*']"]), "U+000D"],
	])("refuses %s", (_, source, problem) => {
		expect(checkWorkflow("x.yml", source, "1.95.0").join("\n")).toContain(problem);
	});
});

describe("selected browser provisioning contract", () => {
	const file = ".github/workflows/ci.yml";
	it.each([
		["missing plan", "node tools/ci-checks/src/browser-setup.ts plan", "echo no-plan"],
		["wrong plan source", "id: browser-setup", "id: another-plan"],
		[
			"unconditional cache",
			"id: browser-cache\n        if: steps.browser-setup.outputs.required == 'true'",
			"id: browser-cache\n        if: true",
		],
		[
			"different cache path",
			"path: ${{ steps.browser-setup.outputs.path }}",
			"path: another-cache",
		],
		[
			"different lock cache key",
			"key: playwright-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('pnpm-lock.yaml') }}",
			"key: playwright-unlocked",
		],
		[
			"ignored setup failure",
			"run: node tools/ci-checks/src/browser-setup.ts install",
			"run: node tools/ci-checks/src/browser-setup.ts install || true",
		],
		[
			"cache-hit install bypass",
			"name: Install browser prerequisites\n        if: steps.browser-setup.outputs.required == 'true'",
			"name: Install browser prerequisites\n        if: steps.browser-cache.outputs.cache-hit != 'true'",
		],
	])("rejects %s in each heavy job", (_, before, after) => {
		const source = read(file).replaceAll("\r\n", "\n");
		for (const job of ["spike-run", "heavy"]) {
			const mutated = ciJobChange(source, job, before, after);
			expect(checkWorkflow(file, mutated, toolchain).join("\n"), job).toContain("must preserve");
		}
	});
	it("requires each browser cache between its plan and install", () => {
		const source = read(file).replaceAll("\r\n", "\n");
		for (const job of ["spike-run", "heavy"]) {
			const block = ciJobSource(source, job);
			const start = block.indexOf("      - name: Cache Playwright browsers\n");
			const end = block.indexOf("      - name: Install browser prerequisites\n", start);
			expect(start).toBeGreaterThan(0);
			expect(end).toBeGreaterThan(start);
			const cache = block.slice(start, end);
			const without = block.slice(0, start) + block.slice(end);
			// Move the whole action after browser installation, while keeping valid YAML.
			const heavyStart = without.indexOf("      - name: test:heavy");
			expect(heavyStart).toBeGreaterThan(0);
			const reordered = without.slice(0, heavyStart) + cache + without.slice(heavyStart);
			expect(reordered).not.toBe(block);
			expect(
				checkWorkflow(file, source.replace(block, reordered), toolchain).join("\n"),
				job,
			).toContain("must preserve the selected browser cache");
		}
	});
});

describe("authenticated offline Node provisioning contract", () => {
	const file = ".github/workflows/ci.yml";
	const source = () => read(file).replaceAll("\r\n", "\n");
	const preparation = (value: string, job: string): string => {
		const block = ciJobSource(value, job);
		const start = block.indexOf("      - name: Prepare authenticated offline Node fixture\n");
		const marker = "          NODE\n";
		const end = block.indexOf(marker, start);
		expect(start).toBeGreaterThan(0);
		expect(end).toBeGreaterThan(start);
		return block.slice(start, end + marker.length);
	};
	it("accepts authenticated preparation and both selected-heavy bindings", () => {
		expect(checkWorkflow(file, source(), toolchain)).toEqual([]);
	});
	it.each([
		[
			"extracted binary directory instead of version root",
			"const cache = path.join(process.env.DRAFTYAK_CACHE_DIR, 'node', bundled);",
			"const cache = path.join(process.env.DRAFTYAK_CACHE_DIR, 'node', bundled, 'linux-x64');",
		],
		[
			"fake preparation instead of the authenticated producer",
			"pnpm fetch-node --version bundled --platform linux --arch x64",
			"echo fake-offline-node",
		],
		[
			"ignored authenticated producer failure",
			"pnpm fetch-node --version bundled --platform linux --arch x64",
			"pnpm fetch-node --version bundled --platform linux --arch x64 || true",
		],
	])("rejects %s in both preparations", (_, before, after) => {
		const current = source();
		for (const job of ["spike-run", "heavy"]) {
			const block = preparation(current, job);
			const changed = block.replace(before, after);
			expect(changed).not.toBe(block);
			expect(
				checkWorkflow(file, current.replace(block, changed), toolchain).join("\n"),
				job,
			).toContain(`must preserve ${job} command and its execution controls`);
		}
	});
	it("does not skip the ordinary producer when no spike is selected", () => {
		const current = source();
		const mutated = ciJobChange(
			current,
			"heavy",
			"        id: offline-node\n",
			"        id: offline-node\n        if: needs.changes.outputs.spikes != ''\n",
		);
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
			"must preserve heavy command",
		);
	});
	it.each([
		[
			"offline version-root input",
			"          DRAFTYAK_TEST_NODE_CACHE: ${{ steps.offline-node.outputs.cache }}\n",
		],
		[
			"public scratch input",
			"          DRAFTYAK_CACHE_DIR: ${{ runner.temp }}/draftyak-node-scratch\n",
		],
	])("rejects missing selected-heavy %s", (_, binding) => {
		const current = source();
		for (const job of ["spike-run", "heavy"]) {
			const mutated = ciJobChange(current, job, binding, "");
			expect(checkWorkflow(file, mutated, toolchain).join("\n"), job).toContain(
				`must preserve ${job} command and its execution controls`,
			);
		}
	});
	it("requires each actual preparation before its heavy execution", () => {
		const current = source();
		for (const job of ["spike-run", "heavy"]) {
			const block = ciJobSource(current, job);
			const producer = preparation(current, job);
			const without = block.replace(producer, "");
			expect(
				checkWorkflow(file, current.replace(block, without), toolchain).join("\n"),
				job,
			).toContain(`must preserve ${job} command and its execution controls`);
			const marker = job === "spike-run" ? "      - id: receipt\n" : "      - id: complete\n";
			const afterHeavy = without.replace(marker, producer + marker);
			expect(afterHeavy).not.toBe(without);
			expect(
				checkWorkflow(file, current.replace(block, afterHeavy), toolchain).join("\n"),
				job,
			).toContain(`must preserve ${job} command and its execution controls`);
		}
	});
});

describe("offline schedule oracle source contract", () => {
	const file = ".github/workflows/ci.yml";
	const source = () => read(file).replaceAll("\r\n", "\n");
	const command = "cargo fetch --locked --manifest-path crates/Cargo.toml";
	const step = `      - name: Fetch the locked crates/ sources for the offline schedule oracle\n        run: ${command}\n`;
	it.each([
		["sources outside the lockfile", command, command.replace(" --locked", "")],
		["another workspace's sources", "crates/Cargo.toml", "spikes/s10-mobile/Cargo.toml"],
		["an ignored download failure", command, `${command} || true`],
		[
			"a Rust-only condition that misses ordinary reverse dependencies",
			"        run: ",
			"        if: needs.changes.outputs.rust != ''\n        run: ",
		],
	])("rejects %s", (_, before, after) => {
		const changed = step.replace(before, after);
		expect(changed).not.toBe(step);
		const mutated = ciJobChange(source(), "heavy", step, changed);
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
			`must preserve heavy command and its execution controls: ${command}`,
		);
	});
	it("requires the sources before the selected heavy suites", () => {
		const without = ciJobChange(source(), "heavy", step, "");
		expect(checkWorkflow(file, without, toolchain).join("\n")).toContain(
			`must preserve heavy command and its execution controls: ${command}`,
		);
		const next = "      - id: complete\n";
		const moved = ciJobChange(without, "heavy", next, step + next);
		expect(checkWorkflow(file, moved, toolchain).join("\n")).toContain(
			"must preserve heavy command and its execution controls",
		);
	});
});

describe("one-task CI heavy shards", () => {
	const file = ".github/workflows/ci.yml";
	const source = () => read(file).replaceAll("\r\n", "\n");
	it("accepts the exact shard, collector and ordinary-heavy workflow", () => {
		expect(checkWorkflow(file, source(), toolchain)).toEqual([]);
	});
	it.each([
		["plan omission", "node tools/ci-checks/src/heavy-shards.ts plan", "echo no-shard-plan"],
		["plan identity", "id: shards", "id: other-shards"],
		["plan input", "SPIKES: ${{ steps.areas.outputs.spikes }}", "SPIKES: ''"],
		["conditional plan", "      - id: shards\n", "      - id: shards\n        if: false\n"],
	])("rejects changes-job %s", (_, before, after) => {
		expect(
			checkWorkflow(file, ciJobChange(source(), "changes", before, after), toolchain).join("\n"),
		).toContain("must preserve changes command");
	});
	it.each([
		["changed reported name", "name: Spike heavy (${{ matrix.id }})", "name: Other spike heavy"],
		[
			"path-valued reported name",
			"name: Spike heavy (${{ matrix.id }})",
			"name: Spike heavy (${{ matrix.spike }})",
		],
		[
			"protected reported name",
			"name: Spike heavy (${{ matrix.id }})",
			"name: required (${{ matrix.id }})",
		],
		["fail-fast", "fail-fast: false", "fail-fast: true"],
		["fanout bound", "max-parallel: 4", "max-parallel: 5"],
		[
			"matrix source",
			"fromJSON(needs.changes.outputs.spike-matrix)",
			"fromJSON(needs.changes.outputs.spikes)",
		],
		["strict skips", "DRAFTYAK_STRICT_SKIPS: '1'", "STRICT_SKIP: '1'"],
		["shard identity", "SHARD_ID: ${{ matrix.id }}", "SHARD_ID: arbitrary"],
		["single task", "SPIKE: ${{ matrix.spike }}", "SPIKE: ${{ needs.changes.outputs.spikes }}"],
		["selected plan", "SPIKES: ${{ needs.changes.outputs.spikes }}", "SPIKES: ''"],
		[
			"validation omission",
			"node tools/ci-checks/src/heavy-shards.ts validate",
			"echo no-validation",
		],
		[
			"conditional validation",
			"      - run: node tools/ci-checks/src/heavy-shards.ts validate",
			"      - if: false\n        run: node tools/ci-checks/src/heavy-shards.ts validate",
		],
		["Node version source", "node-version-file: .node-version", "node-version: latest"],
		["package setup", "cache: true", "cache: false"],
		["locked install", "pnpm install --frozen-lockfile", "pnpm install --no-frozen-lockfile"],
		["build omission", "run: pnpm build", "run: echo no-build"],
		["serial execution", "test:heavy --concurrency=1", "test:heavy --concurrency=2"],
		["one exact filter", '"--filter=./$SPIKE"', '"--filter=./spikes/*"'],
		["unquoted filter", '"--filter=./$SPIKE"', "--filter=./$SPIKE"],
		["completion step", "id: heavy-test", "id: other-heavy-test"],
		["receipt omission", "node tools/ci-checks/src/heavy-shards.ts receipt", "echo no-receipt"],
		["conditional receipt", "      - id: receipt\n", "      - id: receipt\n        if: false\n"],
		[
			"fabricated command outcome",
			"SHARD_COMMAND_RESULT: ${{ steps.heavy-test.outcome }}",
			"SHARD_COMMAND_RESULT: success",
		],
		[
			"conclusion instead of actual outcome",
			"steps.heavy-test.outcome",
			"steps.heavy-test.conclusion",
		],
		["upload directory", "path: ${{ steps.receipt.outputs.path }}", "path: ${{ runner.temp }}/"],
		[
			"extra upload path",
			"path: ${{ steps.receipt.outputs.path }}",
			"path: |\n            ${{ steps.receipt.outputs.path }}\n            another-file.json",
		],
		["missing receipt accepted", "if-no-files-found: error", "if-no-files-found: warn"],
		["long retention", "retention-days: 1", "retention-days: 2"],
		[
			"wrong artifact attempt",
			"ci-spike-${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.id }}",
			"ci-spike-${{ github.run_id }}-${{ matrix.id }}",
		],
		["nonstandard runner", "runs-on: ubuntu-24.04", "runs-on: ubuntu-latest"],
		["longer timeout", "timeout-minutes: 30", "timeout-minutes: 60"],
	])("rejects shard %s", (_, before, after) => {
		const mutated = ciJobChange(source(), "spike-run", before, after);
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain("must preserve");
	});
	it.each([
		["missing shard dependency", "needs: [changes, spike-run]", "needs: changes"],
		["collector result fence", "always() && needs.changes.result == 'success'", "always()"],
		[
			"success requirement omission",
			'if (process.env.SHARD_RESULT !== "success") process.exit(1)',
			"process.exit(0)",
		],
		[
			"fabricated job result",
			"SHARD_RESULT: ${{ needs.spike-run.result }}",
			"SHARD_RESULT: success",
		],
		[
			"wrong artifact attempt",
			"ci-spike-${{ github.run_id }}-${{ github.run_attempt }}-*",
			"ci-spike-${{ github.run_id }}-*",
		],
		[
			"broad artifact pattern",
			"pattern: ci-spike-${{ github.run_id }}-${{ github.run_attempt }}-*",
			"pattern: '*'",
		],
		["download omission", `uses: ${pin("actions/download-artifact")}`, "run: echo no-download"],
		["separate receipt folders", "merge-multiple: true", "merge-multiple: false"],
		["receipt directory", "path: ${{ runner.temp }}/spike-receipts", "path: another-receipts"],
		[
			"collection omission",
			"node tools/ci-checks/src/heavy-shards.ts collect",
			"echo no-collection",
		],
		["conditional collection", "      - id: collect\n", "      - id: collect\n        if: false\n"],
		["wrong collection plan", "SPIKES: ${{ needs.changes.outputs.spikes }}", "SPIKES: ''"],
		[
			"wrong collection directory",
			"SHARD_RECEIPTS: ${{ runner.temp }}/spike-receipts",
			"SHARD_RECEIPTS: another-receipts",
		],
		[
			"fabricated completion output",
			"completed: ${{ steps.collect.outputs.completed }}",
			"completed: '[]'",
		],
		[
			"wrong completed producer",
			"steps.collect.outputs.completed",
			"steps.source.outputs.completed",
		],
		["longer timeout", "timeout-minutes: 5", "timeout-minutes: 30"],
	])("rejects collector %s", (_, before, after) => {
		expect(
			checkWorkflow(file, ciJobChange(source(), "spikes", before, after), toolchain).join("\n"),
		).toContain("must preserve");
	});
	it("requires collection after the exact artifact download", () => {
		const current = source();
		const block = ciJobSource(current, "spikes");
		const start = block.indexOf("      - id: collect\n");
		expect(start).toBeGreaterThan(block.indexOf(pin("actions/download-artifact")));
		const collection = block.slice(start);
		const without = block.slice(0, start);
		const downloadAt = without.indexOf(`      - uses: ${pin("actions/download-artifact")}`);
		expect(downloadAt).toBeGreaterThan(0);
		const moved = without.slice(0, downloadAt) + collection + without.slice(downloadAt);
		expect(checkWorkflow(file, current.replace(block, moved), toolchain).join("\n")).toContain(
			"must preserve spikes command",
		);
	});
	it.each([
		["package condition removal", " && needs.changes.outputs.ordinary-heavy != ''", ""],
		[
			"native-only selection bypassing the ordinary empty guard",
			"needs.changes.outputs.ordinary-heavy != ''",
			"needs.changes.outputs.heavy != ''",
		],
		[
			"package selection environment",
			"HEAVY: ${{ needs.changes.outputs.ordinary-heavy }}",
			"HEAVY: ''",
		],
		[
			"package selection environment removal",
			"          HEAVY: ${{ needs.changes.outputs.ordinary-heavy }}\n",
			"",
		],
		[
			"smoke selection forced true",
			"SMOKE: ${{ needs.changes.outputs.template-smoke == 'true' || github.ref == 'refs/heads/main' || github.base_ref == 'main' }}",
			"SMOKE: 'true'",
		],
		["strict skips removal", "      DRAFTYAK_STRICT_SKIPS: '1'\n", ""],
		[
			"package filter blank guard",
			'if [ -n "$filter" ]; then filters+=("--filter=$filter"); fi',
			'if false; then filters+=("--filter=$filter"); fi',
		],
		[
			"whole smoke exclusion removal",
			'          if [ "$SMOKE" != true ] && [ -f packages/create-plugin/package.json ]; then\n            filters+=("--filter=!./packages/create-plugin")\n          fi\n',
			"",
		],
		[
			"shell override",
			"        id: heavy-test\n",
			"        id: heavy-test\n        shell: echo {0}\n",
		],
		[
			"working directory",
			"        id: heavy-test\n",
			"        id: heavy-test\n        working-directory: elsewhere\n",
		],
		[
			"soft failure",
			"        id: heavy-test\n",
			"        id: heavy-test\n        continue-on-error: true\n",
		],
		["strict skips", "DRAFTYAK_STRICT_SKIPS: '1'", "DRAFTYAK_STRICT_SKIPS: '0'"],
		[
			"native filter leakage",
			"HEAVY: ${{ needs.changes.outputs.ordinary-heavy }}",
			"HEAVY: ${{ needs.changes.outputs.heavy }}",
		],
		[
			"smoke selection omitted",
			"          SMOKE: ${{ needs.changes.outputs.template-smoke == 'true' || github.ref == 'refs/heads/main' || github.base_ref == 'main' }}\n",
			"",
		],
		["smoke classifier ignored", "needs.changes.outputs.template-smoke == 'true'", "false"],
		["main push smoke omitted", " || github.ref == 'refs/heads/main'", ""],
		["main base smoke omitted", " || github.base_ref == 'main'", ""],
		["inverted smoke exclusion", 'if [ "$SMOKE" != true ]', 'if [ "$SMOKE" == true ]'],
		["missing template package guard", " && [ -f packages/create-plugin/package.json ]", ""],
		[
			"missing template exclusion",
			'            filters+=("--filter=!./packages/create-plugin")\n',
			"",
		],
		[
			"wrong template exclusion",
			'"--filter=!./packages/create-plugin"',
			'"--filter=!./packages/another-template"',
		],
		[
			"filter loss",
			'          while IFS= read -r filter; do\n            if [ -n "$filter" ]; then filters+=("--filter=$filter"); fi\n          done <<< "$HEAVY"\n',
			"",
		],
		["parallel execution", "test:heavy --concurrency=1", "test:heavy --concurrency=2"],
		[
			"fabricated completion",
			"HEAVY_COMMAND_RESULT: ${{ steps.heavy-test.outcome }}",
			"HEAVY_COMMAND_RESULT: success",
		],
		[
			"missing completion refusal",
			"          if (process.env.HEAVY_COMMAND_RESULT !== 'success') process.exit(1);\n",
			"",
		],
		[
			"fabricated completed output",
			"completed: ${{ steps.complete.outputs.completed }}",
			"completed: '[]'",
		],
		["longer timeout", "timeout-minutes: 30", "timeout-minutes: 60"],
	])("rejects ordinary-heavy %s", (_, before, after) => {
		expect(
			checkWorkflow(file, ciJobChange(source(), "heavy", before, after), toolchain).join("\n"),
		).toContain("must preserve");
	});
	it("requires receipts and ordinary completion after the actual command", () => {
		const current = source();
		for (const [job, marker] of [
			["spike-run", "      - id: receipt\n"],
			["heavy", "      - id: complete\n"],
		] as const) {
			const block = ciJobSource(current, job);
			const start = block.indexOf(marker);
			expect(start).toBeGreaterThan(block.indexOf("        id: heavy-test\n"));
			const nextStep = block.indexOf("\n      - ", start + marker.length);
			const end = nextStep < 0 ? block.length : nextStep + 1;
			const completion = block.slice(start, end);
			const without = block.replace(completion, "");
			const heavyAt = without.indexOf("      - name: test:heavy");
			expect(heavyAt).toBeGreaterThan(0);
			const mutated = current.replace(
				block,
				without.slice(0, heavyAt) + completion + without.slice(heavyAt),
			);
			expect(checkWorkflow(file, mutated, toolchain).join("\n"), job).toContain(
				`must preserve ${job} command`,
			);
		}
	});
	it.each(["spike-run", "heavy"])("keeps selected Rust setup/cache before install in %s", (job) => {
		const current = source();
		const rust = `      - uses: ${pin("dtolnay/rust-toolchain")}\n        if: needs.changes.outputs.rust != ''\n        with:\n          toolchain: ${toolchain}\n          components: clippy, rustfmt\n`;
		const cache = `      - uses: ${pin("Swatinem/rust-cache")}\n        if: needs.changes.outputs.rust != ''\n        with:\n          workspaces: \${{ needs.changes.outputs.rust }}\n`;
		for (const [before, after] of [
			[rust, ""],
			[cache, ""],
			[rust, rust.replace("if: needs.changes.outputs.rust != ''", "if: false")],
			[cache, cache.replace("${{ needs.changes.outputs.rust }}", "crates/unselected")],
		] as const) {
			expect(
				checkWorkflow(file, ciJobChange(current, job, before, after), toolchain).join("\n"),
			).toContain("must preserve selected Rust setup and cache");
		}
		const block = ciJobSource(current, job);
		const without = block.replace(rust + cache, "");
		expect(without).not.toBe(block);
		const moved = without.replace(
			"      - run: pnpm build\n",
			"      - run: pnpm build\n" + rust + cache,
		);
		expect(checkWorkflow(file, current.replace(block, moved), toolchain).join("\n")).toContain(
			"must preserve selected Rust setup and cache",
		);
	});
	it.each(["full", "spikes", "windows", "macos"])(
		"rejects misplaced heavy execution in %s",
		(job) => {
			const current = source();
			const block = ciJobSource(current, job);
			const mutated = current.replace(
				block,
				block +
					'      - run: node tools/verify/turbo.ts run test:heavy --concurrency=1 "--filter=./spikes/extra"\n',
			);
			expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
				"test:heavy must preserve the selected shard or ordinary-heavy command",
			);
		},
	);
	it.each(["spikes", "heavy"])("keeps %s in the required collector dependencies", (job) => {
		const current = source();
		const mutated = ciJobChange(current, "required", `, ${job}`, "");
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
			"must preserve required job execution controls",
		);
	});
});

describe("Windows native event-page execution", () => {
	const file = ".github/workflows/ci.yml";
	const command = [
		'node "$GITHUB_WORKSPACE/node_modules/vitest/vitest.mjs"',
		"run test/api/events-native-page.heavy.test.ts",
		"--mode heavy --reporter=default --passWithNoTests=false",
		"--exclude '**/*siwc*/**' --exclude '**/*siwc*'",
		"--exclude '**/*dynamic-agent*' --exclude '**/*dynamic_agent*'",
	].join(" ");
	const step = [
		"      - name: Native event pages on Windows",
		"        working-directory: apps/hub",
		"        env:",
		"          DRAFTYAK_STRICT_SKIPS: '1'",
		`        run: ${command}`,
		"",
	].join("\n");
	const source = (): string => read(file).replaceAll("\r\n", "\n");

	it("runs the whole event leaf in Hub heavy mode before the separate native transport step", () => {
		const current = source();
		expect(checkWorkflow(file, current, toolchain)).toEqual([]);
		const document = parseYaml(current).value as {
			jobs: { windows: { steps: Record<string, unknown>[] } };
		};
		const steps = document.jobs.windows.steps;
		const selected = steps.filter((entry) => entry.run === command);
		expect(selected).toHaveLength(1);
		expect(
			Object.fromEntries(Object.entries(selected[0] ?? {}).filter(([key]) => key !== "name")),
		).toEqual({
			"working-directory": "apps/hub",
			env: { DRAFTYAK_STRICT_SKIPS: "1" },
			run: command,
		});
		const eventAt = steps.findIndex((entry) => entry.run === command);
		expect(eventAt).toBeGreaterThan(
			steps.findIndex((entry) => entry.run === "pnpm verify --profile windows-core"),
		);
		expect(eventAt).toBeLessThan(steps.findIndex((entry) => entry.id === "native"));
	});

	const changes: readonly [string, (text: string) => string][] = [
		["removed step", () => ""],
		[
			"conditional bypass",
			(text) =>
				text.replace("        working-directory:", "        if: false\n        working-directory:"),
		],
		[
			"wrong package cwd",
			(text) => text.replace("working-directory: apps/hub", "working-directory: ."),
		],
		[
			"non-strict skips",
			(text) => text.replace("DRAFTYAK_STRICT_SKIPS: '1'", "DRAFTYAK_STRICT_SKIPS: '0'"),
		],
		[
			"empty collection allowed",
			(text) => text.replace("--passWithNoTests=false", "--passWithNoTests=true"),
		],
		["wrong tier", (text) => text.replace("--mode heavy", "--mode test")],
		[
			"another leaf",
			(text) => text.replace("events-native-page.heavy.test.ts", "unrelated.heavy.test.ts"),
		],
		["another reporter", (text) => text.replace("--reporter=default", "--reporter=json")],
		["directory exclusion", (text) => text.replace("'**/*siwc*/**'", "'**/ignored-directory/**'")],
		["filename exclusion", (text) => text.replace("'**/*siwc*'", "'**/ignored-file*'")],
		["hyphen exclusion", (text) => text.replace("'**/*dynamic-agent*'", "'**/ignored-hyphen*'")],
		[
			"underscore exclusion",
			(text) => text.replace("'**/*dynamic_agent*'", "'**/ignored-underscore*'"),
		],
	];
	it.each(changes)("refuses Windows event-page %s", (_name, change) => {
		const current = source();
		expect(current).toContain(step);
		const changed = change(step);
		expect(changed).not.toBe(step);
		const mutated = current.replace(step, changed);
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
			"must preserve windows command and its execution controls",
		);
	});
});

describe("Windows verification workload partition", () => {
	const file = ".github/workflows/ci.yml";
	const source = (): string => read(file).replaceAll("\r\n", "\n");
	interface PartitionJob {
		if?: string;
		"runs-on"?: string;
		"timeout-minutes"?: number;
		needs?: string | string[];
		outputs?: Record<string, string>;
		steps: Record<string, unknown>[];
	}
	const jobs = (text: string): Record<string, PartitionJob> =>
		(parseYaml(text).value as unknown as { jobs: Record<string, PartitionJob> }).jobs;
	const testJobs = ["windows-tests", "windows-hub-tests"] as const;

	it("requires all Windows workloads in order with separate profiles and unchanged native custody", () => {
		const current = source();
		expect(checkWorkflow(file, current, toolchain)).toEqual([]);
		const ci = jobs(current),
			tests = ci["windows-tests"],
			hub = ci["windows-hub-tests"],
			core = ci.windows;
		if (!tests || !hub || !core) throw new Error("all Windows workloads must exist");
		const eventPrefix =
			"needs.changes.outputs.docs-only != 'true' && (github.ref == 'refs/heads/main' || (github.event_name == 'pull_request' && !github.event.pull_request.draft) || (github.event_name != 'pull_request' && ";
		const nativeTransport = "needs.changes.outputs.native-transport == 'true'";
		const storeCrash =
			"(contains(fromJSON(needs.changes.outputs.areas), 'heavy:...{./apps/hub}') || contains(fromJSON(needs.changes.outputs.areas), 'heavy:./apps/hub'))";
		const shardSelection = eventPrefix + nativeTransport + "))";
		expect(core.if).toBe(eventPrefix + "(" + nativeTransport + " || " + storeCrash + ")))");
		expect(tests.needs).toEqual(["changes", "windows"]);
		expect(tests.if).toBe("needs.windows.result == 'success' && " + shardSelection);
		expect(hub.needs).toEqual(["changes", "windows", "windows-tests"]);
		expect(hub.if).toBe(
			"always() && needs.windows.result == 'success' && (needs.windows-tests.result == 'success' || needs.windows-tests.result == 'failure') && " +
				shardSelection,
		);
		expect(ci.required?.needs).toEqual([
			"changes",
			"cheap",
			"full",
			"spikes",
			"heavy",
			"windows",
			"windows-tests",
			"windows-hub-tests",
			"macos",
		]);
		for (const [name, profile, budget] of [
			["windows-tests", "windows-tests", 30],
			["windows-hub-tests", "windows-hub-tests", 45],
			["windows", "windows-core", 30],
		] as const) {
			const selected = ci[name];
			expect(selected).toBeDefined();
			if (!selected) throw new Error("Windows workload is missing");
			expect(selected["runs-on"]).toBe("windows-2025");
			expect(selected["timeout-minutes"]).toBe(budget);
			expect(
				selected.steps.find((step) => step.run === "pnpm verify --profile " + profile),
			).toEqual({ run: "pnpm verify --profile " + profile, env: { TURBO_CONCURRENCY: "1" } });
		}
		for (const name of testJobs) {
			const selected = ci[name];
			expect(selected?.outputs).toEqual({ source: "$" + "{{ steps.source.outputs.source }}" });
			expect(selected?.steps.some((step) => step.id === "native")).toBe(false);
			expect(selected?.steps.some((step) => String(step.run).includes("events-native-page"))).toBe(
				false,
			);
		}
		const native = core.steps.find((step) => step.id === "native");
		expect(native).toMatchObject({
			if: "needs.changes.outputs.native-transport == 'true'",
			run: "pnpm exec node tools/ci-checks/src/native-transport.ts run",
		});
		expect(
			core.steps.filter((step) => String(step.run).includes("events-native-page")),
		).toHaveLength(1);
	});

	it.each(testJobs)("refuses to omit %s from required dependencies", (name) => {
		const current = source();
		expect(checkWorkflow(file, current, toolchain)).toEqual([]);
		const mutated = ciJobChange(current, "required", `, ${name}`, "");
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
			"must preserve required job execution controls",
		);
	});

	it.each(testJobs)("refuses an omitted %s job", (name) => {
		const current = source();
		expect(checkWorkflow(file, current, toolchain)).toEqual([]);
		const mutated = current.replace(ciJobSource(current, name), "");
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
			`must preserve ${name} job execution controls`,
		);
	});

	it.each(testJobs)("refuses a missing successful Windows prerequisite for %s", (name) => {
		const current = source();
		expect(checkWorkflow(file, current, toolchain)).toEqual([]);
		for (const changed of [
			ciJobSource(current, name).replace(/^    needs: .+$/m, "    needs: changes"),
			ciJobSource(current, name).replace("needs.windows.result == 'success' && ", ""),
		]) {
			const mutated = current.replace(ciJobSource(current, name), changed);
			expect(mutated).not.toBe(current);
			expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
				`must preserve ${name} job execution controls`,
			);
		}
	});

	it("refuses Hub execution without a completed all-other workload", () => {
		const current = source();
		expect(checkWorkflow(file, current, toolchain)).toEqual([]);
		for (const [before, after] of [
			["needs: [changes, windows, windows-tests]", "needs: [changes, windows]"],
			["always() && ", ""],
			[
				"(needs.windows-tests.result == 'success' || needs.windows-tests.result == 'failure')",
				"always()",
			],
		] as const) {
			const mutated = ciJobChange(current, "windows-hub-tests", before, after);
			expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
				"must preserve windows-hub-tests job execution controls",
			);
		}
	});

	it.each([
		["windows", 30, 31],
		["windows-tests", 30, 31],
		["windows-hub-tests", 45, 30],
		["windows-hub-tests", 45, 46],
	] as const)("refuses %s time budget drift from %i to %i", (name, before, after) => {
		const current = source();
		expect(checkWorkflow(file, current, toolchain)).toEqual([]);
		const mutated = ciJobChange(
			current,
			name,
			`timeout-minutes: ${before}`,
			`timeout-minutes: ${after}`,
		);
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
			"must preserve the native runner and time budget",
		);
	});

	const moveRustAfterInstall = (text: string): string => {
		const first = text.indexOf("      - uses: dtolnay/rust-toolchain@");
		const last = text.indexOf("      - uses: Swatinem/rust-cache@", first);
		expect(first).toBeGreaterThanOrEqual(0);
		expect(last).toBeGreaterThan(first);
		const rust = text.slice(first, last);
		const without = text.slice(0, first) + text.slice(last);
		const install = "      - run: pnpm install --frozen-lockfile\n";
		expect(without).toContain(install);
		return without.replace(install, install + rust);
	};
	const changes: readonly (readonly [string, (text: string) => string])[] = [
		["dependency", (text) => text.replace(/^    needs: .+$/m, "    needs: changes")],
		["admission", (text) => text.replace(/^    if: .+$/m, "    if: false")],
		["runner", (text) => text.replace("runs-on: windows-2025", "runs-on: ubuntu-24.04")],
		[
			"Rust condition",
			(text) =>
				text.replace(
					"hashFiles('crates/Cargo.toml') != '' || needs.changes.outputs.native-transport == 'true'",
					"needs.changes.outputs.native-transport == 'true'",
				),
		],
		["Rust order", moveRustAfterInstall],
		["frozen install", (text) => text.replace("pnpm install --frozen-lockfile", "pnpm install")],
		[
			"Docker prerequisite",
			(text) => text.replace("          Start-Service -Name docker -ErrorAction Stop\n", ""),
		],
		["profile", (text) => text.replace(/--profile windows-(?:hub-)?tests/, "--profile default")],
		[
			"serial package orchestration",
			(text) => text.replace("TURBO_CONCURRENCY: '1'", "TURBO_CONCURRENCY: '2'"),
		],
		[
			"source output",
			(text) =>
				text.replace("source: $" + "{{ steps.source.outputs.source }}", "source: unchecked"),
		],
		[
			"source capture",
			(text) =>
				text.replace(
					"node tools/ci-checks/src/verification-receipt.ts capture",
					"node tools/ci-checks/src/verification-receipt.ts report",
				),
		],
	];
	it.each(changes)("refuses weakened Windows test %s", (_name, change) => {
		const current = source();
		expect(checkWorkflow(file, current, toolchain)).toEqual([]);
		for (const name of testJobs) {
			const original = ciJobSource(current, name),
				changed = change(original);
			expect(changed, name).not.toBe(original);
			const mutated = current.replace(original, changed);
			expect(checkWorkflow(file, mutated, toolchain).length, name).toBeGreaterThan(0);
		}
	});
});
