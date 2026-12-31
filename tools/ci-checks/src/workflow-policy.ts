import { isDeepStrictEqual } from "node:util";
import { anyCase } from "../../verify/lib/safe-fs.ts";
import {
	nativeSupervisorWorkflowContract,
	nativeSupervisorWorkflowFile,
} from "./native-supervisor-workflow.ts";
import { parseYaml, type Yaml, type YamlDocument, type YamlPath } from "./yaml.ts";

// The single source of truth for action pins: [SHA, version comment], each SHA checked against its
// tag with `gh api repos/<owner>/<repo>/commits/<tag> --jq .sha`. dtolnay/rust-toolchain has no
// release tags. Its comment has more than one word, because zizmor reads a one-word comment as a
// ref and would flag `# master` once master moves on.
export const actionPins: Readonly<Record<string, readonly [string, string]>> = {
	"actions/checkout": ["3d3c42e5aac5ba805825da76410c181273ba90b1", "v7.0.1"],
	"actions/setup-node": ["949feb2413d6458794dcd2491c4babbbce0c15c1", "v7.1.0"],
	"pnpm/action-setup": ["ea17c68df8912ef543352723c149a84f56e3d413", "v6.1.0"],
	"actions/cache": ["55cc8345863c7cc4c66a329aec7e433d2d1c52a9", "v6.1.0"],
	"zizmorcore/zizmor-action": ["85b2b9fb8e3325e7a23d7d0a9d7ba5ae0f999e3e", "v0.7.1"],
	"dtolnay/rust-toolchain": ["683b588c487a69d01f6c6ddf40f036ff682cc2c8", "master on 2026-10-16"],
	"Swatinem/rust-cache": ["6323deb102c322ba6fcbdcafc7e3dddab59af2b6", "v2.9.2"],
	"actions/setup-java": ["b843ebf9b913146b38da2eaa7aeddf76074ae1ad", "v6.1.0"],
	"android-actions/setup-android": ["be39fa834029ff78f1a44aa3bb0819b8fc2bd8fd", "v4.0.4"],
	"actions/upload-artifact": ["cf430e030ddbb5b0abf93d22962f4752f3646cd9", "v7.0.2"],
	"actions/download-artifact": ["018cc2cf5baa6db3ef3c5f8a56943fffe632ef53", "v6"],
};

type YamlMap = { readonly [key: string]: Yaml };

const isMap = (value: Yaml | undefined): value is YamlMap =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const asMap = (value: Yaml | undefined): YamlMap => (isMap(value) ? value : {});
const asList = (value: Yaml | undefined): readonly Yaml[] => (Array.isArray(value) ? value : []);
const unnamed = (step: YamlMap): YamlMap =>
	Object.fromEntries(Object.entries(step).filter(([key]) => key !== "name"));
const only = (step: YamlMap, keys: readonly string[]): boolean =>
	Object.keys(step).every((key) => keys.includes(key));
// A uses value read as <owner>/<repo>[/<path>]@<ref>, owner and repo of letters, digits, _, . and
// -, and each path segment neither empty nor . or ..; null for any other value.
interface Uses {
	readonly action: string;
	readonly path: string;
	readonly ref: string;
}
const usesForm = /^([\w.-]+\/[\w.-]+)((?:\/[^/@]*)*)@([^@]*)$/;
const parseUses = (value: Yaml | undefined): Uses | null => {
	const [, action = "", path = "", ref = ""] = usesForm.exec(String(value)) ?? [];
	const segments = path.split("/").slice(1);
	if (action === "" || segments.some((segment) => ["", ".", ".."].includes(segment))) return null;
	return { action, path, ref };
};
// The paths inside an action's repository that a step may use: actions/cache's restore and save.
const SUB_ACTIONS = new Set(["actions/cache/restore", "actions/cache/save"]);
// The owner/repo of a `uses:` step, before its path or the @ of its ref, so every rule reads a
// sub-path action, or one whose path doesn't parse, as its repository's; "" for a `run:` step.
const actionOf = (step: YamlMap | undefined): string =>
	/^([\w.-]+\/[\w.-]+)(?=[/@])/.exec(String(step?.uses ?? ""))?.[1] ?? "";
const isAction = (step: YamlMap | undefined): boolean =>
	step?.uses !== undefined && step.run === undefined;

const pushBranches = new Set(["main", "spikes-run/**"]);
const forbiddenEvents = ["pull_request_target", "workflow_run"];
const telemetryOff = ["DO_NOT_TRACK", "TURBO_TELEMETRY_DISABLED"];
// Names that make Node or bash load a file before a step's own command, in any case.
const preloadEnv = ["NODE_OPTIONS", "NODE_PATH", "BASH_ENV", "ENV"];
// The only env names a step of a job that runs the reserved gate may set: those the reviewed workflows
// give their steps, none of which has a program load a file, take its settings or find another one.
const REVIEWED_STEP_ENV = new Set([
	"BASE_REF",
	"BASE_REPO",
	"BASE_SHA",
	"CI_BASE_SHA",
	"CI_HEAD_SHA",
	"CI_NEEDS",
	"CI_PR_DRAFT",
	"DENY_SHA256",
	"DENY_VERSION",
	"DRAFTYAK_CACHE_DIR",
	"DRAFTYAK_GATE_TESTS",
	"DRAFTYAK_RESERVED_TESTS",
	"DRAFTYAK_STRICT_SKIPS",
	"DRAFTYAK_TEST_NODE_CACHE",
	"HEAD_REF",
	"HEAD_REPO",
	"HEAD_SHA",
	"HEAVY",
	"HEAVY_COMMAND_RESULT",
	"MACOS_RESULT",
	"NATIVE_ARCHITECTURE",
	"NATIVE_PLATFORM",
	"NATIVE_STORE_HEAD",
	"NATIVE_STORE_PR",
	"NATIVE_SUPERVISOR_CONTROL_SHA",
	"NATIVE_SUPERVISOR_HEAD",
	"NATIVE_SUPERVISOR_PR",
	"PACKAGES",
	"PLAYWRIGHT_BROWSERS_PATH",
	"PR_BASE_REF",
	"PR_BODY",
	"PR_HEAD_REF",
	"PR_TITLE",
	"RATE",
	"RESERVED_PACKAGE",
	"RUNNER",
	"RUN_NODE",
	"RUN_OS",
	"RUN_SPIKES",
	"RUN_TESTS",
	"RUST",
	"SHARD_COMMAND_RESULT",
	"SHARD_RECEIPTS",
	"SHARD_RESULT",
	"SMOKE",
	"SPIKE",
	"SPIKES",
	"STARTED",
	"TAURI",
	"TESTS",
	"TURBO_CONCURRENCY",
	"WINDOWS_RESULT",
	"XVFB",
]);
// The only env names a job that runs the reserved gate may set, since its gate step inherits
// them; every other such job sets none.
const reviewedJobEnv: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
	".github/workflows/ci.yml": {
		"spike-run": ["DRAFTYAK_STRICT_SKIPS", "SHARD_ID", "SPIKE", "SPIKES"],
		heavy: ["DRAFTYAK_STRICT_SKIPS"],
	},
	".github/workflows/spikes.yml": {
		run: ["DRAFTYAK_STRICT_SKIPS", "DRAFTYAK_NODES", "DRAFTYAK_CACHE_DIR"],
	},
	".github/workflows/release.yml": {
		windows: ["NATIVE_PLATFORM", "NATIVE_ARCHITECTURE", "DRAFTYAK_CACHE_DIR"],
		macos: ["NATIVE_PLATFORM", "NATIVE_ARCHITECTURE", "DRAFTYAK_CACHE_DIR"],
		ubuntu: ["NATIVE_PLATFORM", "NATIVE_ARCHITECTURE", "DRAFTYAK_CACHE_DIR"],
	},
};
// The env names, besides the telemetry switches, that a workflow whose jobs run the reserved gate
// may set, since each of its gate steps inherits them: the approval binding workflows' run
// settings and release.yml's strict skips, none of which makes Node or bash load a file.
const bindingEnv = ["CI", "DRAFTYAK_STRICT_SKIPS", "DRAFTYAK_APPROVAL_BINDING_RUNS"];
const reviewedWorkflowEnv: Readonly<Record<string, readonly string[]>> = {
	".github/workflows/nightly.yml": bindingEnv,
	".github/workflows/release.yml": ["DRAFTYAK_STRICT_SKIPS"],
	".github/workflows/security.yml": bindingEnv,
};
// Each gated workflow's env with its values, held exactly as reviewed, since each of its steps inherits
// it: a run count of 1, CI or the strict skips turned off would change what its steps check. An exact
// contract holds its own.
const reviewedEnvValues = (file: string): YamlMap => ({
	DO_NOT_TRACK: "1",
	TURBO_TELEMETRY_DISABLED: "1",
	...(file === ".github/workflows/security.yml"
		? { CI: "true", DRAFTYAK_STRICT_SKIPS: "1", DRAFTYAK_APPROVAL_BINDING_RUNS: "500" }
		: {}),
});
// The keys a step may hold, and those a job that runs the gate may hold: the ones the rules here
// read. A job's defaults, and every container but the reviewed one, are refused on their own; services
// may mount the workspace beside the steps, and environment and snapshot hold settings no rule reads.
const STEP_KEYS = new Set([
	"id",
	"if",
	"name",
	"uses",
	"run",
	"working-directory",
	"shell",
	"with",
	"env",
	"continue-on-error",
	"timeout-minutes",
]);
const JOB_KEYS = new Set([
	"name",
	"permissions",
	"needs",
	"if",
	"runs-on",
	"concurrency",
	"outputs",
	"env",
	"defaults",
	"steps",
	"timeout-minutes",
	"strategy",
	"continue-on-error",
	"container",
]);
// The keys a workflow may hold, each spelled as GitHub reads it: GitHub refuses a file with another, so
// none of its jobs run and none of their checks report.
const WORKFLOW_KEYS = new Set([
	"name",
	"run-name",
	"on",
	"permissions",
	"env",
	"defaults",
	"concurrency",
	"jobs",
]);
// The inputs pnpm/action-setup may take, in any case: another version would start another pnpm.
const pnpmSetupInputs = ["cache"];
// A cache saves only on the main branch's runs, so a pull request's run, which restores what main
// saved, can't seed what a later run restores between the pre-install check and the install.
const onMain = "github.ref == 'refs/heads/main'";
const onMainValue = `\${{ ${onMain} }}`;
// A save step's condition: main's alone, or main's first before &&, with no || after it.
const savesOnMain = (condition: Yaml | undefined): boolean =>
	typeof condition === "string" &&
	!/\$\{\{|\}\}/.test(condition) &&
	(condition === onMain ||
		(condition.startsWith(`${onMain} && `) && !topLevelOr(condition.slice(onMain.length + 4))));
// Names in a sentence: a, b and c.
const inWords = (names: readonly string[]): string =>
	names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
const expressions = /\$\{\{([\s\S]*?)\}\}/g;
// github.event, github.head_ref, github[...], the whole github context and inputs, in any case.
const untrusted = /(?<![\w.-])(?:github(?!\s*\.\s*(?!(?:event|head_ref)\b)[a-z_])|inputs\b)/i;
const evidence = /^!?spikes\/(?:\*|[a-z0-9][a-z0-9-]*)\/evidence(?:\/.*)?$/;
const requiredName = `\${{ github.event.pull_request.draft && 'required (draft)' || 'required' }}`;
const spikeJobName = `Spike heavy (\${{ matrix.id }})`;
const reservedHeavyName = `Reserved heavy (\${{ matrix.id }})`;
// A letter outside ASCII.
const outsideAscii = /(?![A-Za-z])\p{L}/u;
// These are the only reviewed computed names. The spike and reserved heavy names always have a
// literal separator, so even arbitrary matrix values cannot report exactly `required` or `pr-title`.
const computedNames = [
	[".github/workflows/ci.yml", "required", requiredName],
	[".github/workflows/ci.yml", "spike-run", spikeJobName],
	[".github/workflows/ci.yml", "reserved-heavy", reservedHeavyName],
	[".github/workflows/spikes.yml", "run", `\${{ matrix.spike }} on \${{ matrix.os }}`],
] as const;
// Each gated workflow's on, as parsed, held exactly as reviewed: a check that no longer runs on a pull
// request's head, by a type, a paths or branches filter added or left out, can't stop its merge, and
// another push branch runs the required check on a head no pull request reviews. A gated workflow none
// of these holds, and no exact contract, has no reviewed on, so it is refused.
const reviewedOn: Readonly<Record<string, Yaml>> = {
	".github/workflows/ci.yml": {
		pull_request: { types: ["opened", "synchronize", "reopened", "ready_for_review"] },
		push: { branches: ["main"] },
		workflow_dispatch: null,
	},
	".github/workflows/dco.yml": { pull_request: { types: ["opened", "synchronize", "reopened"] } },
	".github/workflows/docs.yml": {
		pull_request: {
			paths: [
				"**/*.md",
				".github/workflows/docs.yml",
				"apps/docs/**",
				"pnpm-lock.yaml",
				"tools/launch-checks/**",
			],
		},
		push: { branches: ["main"] },
		workflow_dispatch: null,
	},
	".github/workflows/e2e.yml": {
		pull_request: { types: ["opened", "synchronize", "reopened", "ready_for_review"] },
		push: { branches: ["main"] },
		workflow_dispatch: null,
	},
	".github/workflows/pr-title.yml": {
		pull_request: { types: ["opened", "edited", "synchronize", "reopened"] },
	},
	".github/workflows/security.yml": {
		pull_request: {
			branches: ["m2"],
			types: ["opened", "synchronize", "reopened", "ready_for_review"],
		},
	},
	".github/workflows/spikes.yml": {
		push: { branches: ["spikes-run/**"] },
		workflow_dispatch: {
			inputs: {
				spikes: {
					description: "Spike folders or ids, comma-separated (kit, s01, s02-plugin-sandbox)",
					required: true,
					type: "string",
				},
				os: {
					description:
						"Runners, comma-separated (macos-15, macos-15-intel, ubuntu-24.04-arm, windows-11-arm, ubuntu-24.04, windows-2025)",
					required: true,
					type: "string",
				},
				node: {
					description: "The Nodes to fetch and test",
					required: true,
					default: "both",
					type: "choice",
					options: ["both", "minimum", "bundled"],
				},
				tests: {
					description:
						"With one spike only, heavy test files relative to its folder, comma-separated (test/escape.heavy.test.ts); empty runs them all",
					required: false,
					type: "string",
				},
			},
		},
	},
};
// Each gated workflow's concurrency, held exactly as reviewed, as none is on a gated job: a group another
// run uses, as nightly.yml's, with cancel-in-progress cancels that run, and without it cancels the run
// that waits there. A gated workflow this doesn't name, and no exact contract, has none.
const reviewedConcurrency: Readonly<Record<string, Yaml>> = {
	".github/workflows/ci.yml": {
		group: `ci-\${{ github.event.pull_request.number || github.ref }}`,
		"cancel-in-progress": `\${{ github.event_name == 'pull_request' }}`,
	},
	".github/workflows/dco.yml": {
		group: `dco-\${{ github.event.pull_request.number }}`,
		"cancel-in-progress": true,
	},
	".github/workflows/docs.yml": {
		group: `docs-\${{ github.event.pull_request.number || github.ref }}`,
		"cancel-in-progress": `\${{ github.event_name == 'pull_request' }}`,
	},
	".github/workflows/e2e.yml": {
		group: `e2e-\${{ github.event.pull_request.number || github.ref }}`,
		"cancel-in-progress": `\${{ github.event_name == 'pull_request' }}`,
	},
	".github/workflows/pr-title.yml": {
		group: `pr-title-\${{ github.event.pull_request.number }}`,
		"cancel-in-progress": true,
	},
	".github/workflows/security.yml": {
		group: `security-\${{ github.event.pull_request.number || github.ref }}`,
		"cancel-in-progress": `\${{ github.event_name == 'pull_request' }}`,
	},
};
// Each gated workflow's name, held exactly as reviewed, and its run-name, which none has: GitHub may
// refuse a file whose name holds an expression, or whose run-name reads a context it doesn't give, and
// then runs none of its jobs. A gated workflow this doesn't name, and no exact contract, has neither.
const reviewedTitles: Readonly<Record<string, YamlMap>> = {
	".github/workflows/ci.yml": { name: "ci" },
	".github/workflows/dco.yml": { name: "dco" },
	".github/workflows/docs.yml": { name: "docs" },
	".github/workflows/e2e.yml": { name: "e2e" },
	".github/workflows/pr-title.yml": { name: "pr-title" },
	".github/workflows/security.yml": { name: "security" },
	".github/workflows/spikes.yml": { name: "spikes" },
};
// The only container a job may run in, by workflow and job, held exactly as reviewed: Playwright's image
// by its digest, so no tag moves it, and options that add no env, volume or port. It runs as the user
// that owns the runner's checkout, since git refuses to read one another user owns, and so would the gate.
const reviewedContainers: Readonly<Record<string, Readonly<Record<string, YamlMap>>>> = {
	".github/workflows/e2e.yml": {
		linux: {
			image:
				"mcr.microsoft.com/playwright@sha256:ee15712262f017b8157421b212b12099146645f44b1bc5c0514cbbe6a229b1d0",
			options: "--init --ipc=host --user 1001",
		},
	},
};
const requiredPrTypes: Readonly<Record<string, readonly string[]>> = {
	".github/workflows/ci.yml": ["opened", "synchronize", "reopened", "ready_for_review"],
	".github/workflows/pr-title.yml": ["opened", "edited", "synchronize", "reopened"],
};
const nonDocs = "needs.changes.outputs.docs-only != 'true'";
const nativeSelected = "needs.changes.outputs.native-transport == 'true'";
// The Windows job's package tests build the crates too, once crates/ is there.
const windowsRust = `hashFiles('crates/Cargo.toml') != '' || ${nativeSelected}`;
const cratesSelected = "contains(fromJSON(needs.changes.outputs.areas), 'rust:crates')";
const rustSelected = `${nativeSelected} || ${cratesSelected}`;
const readyRun = "(github.event_name != 'pull_request' || !github.event.pull_request.draft)";
// The Windows test partitions, with each one's time budget in minutes.
const windowsTestJobs: ReadonlyMap<string, number> = new Map([
	["windows-tests", 60],
	["windows-gate-tests", 60],
	["windows-hub-tests", 45],
	["windows-hub-mail-tests", 45],
]);
const hubCrashSelected =
	"(contains(fromJSON(needs.changes.outputs.areas), 'heavy:...{./apps/hub}') || contains(fromJSON(needs.changes.outputs.areas), 'heavy:./apps/hub'))";
const windowsIf = `${nonDocs} && (github.ref == 'refs/heads/main' || (github.event_name == 'pull_request' && !github.event.pull_request.draft) || (github.event_name != 'pull_request' && (${rustSelected} || ${hubCrashSelected})))`;
const reservedWindowsIf = `${nonDocs} && (github.ref == 'refs/heads/main' || (github.event_name == 'pull_request' && !github.event.pull_request.draft) || (github.event_name != 'pull_request' && (${nativeSelected} || ${hubCrashSelected})))`;
const hubCrashTest: YamlMap = {
	id: "store-crash",
	if: hubCrashSelected,
	"working-directory": "apps/hub",
	env: { DRAFTYAK_STRICT_SKIPS: "1" },
	run: [
		'node "$GITHUB_WORKSPACE/node_modules/vitest/vitest.mjs" run \\',
		"  test/model/store-crash-recovery.heavy.test.ts \\",
		"  --mode heavy --maxWorkers=1 --reporter=default --passWithNoTests=false \\",
		"  --exclude '**/*siwc*/**' --exclude '**/*siwc*' \\",
		"  --exclude '**/*dynamic-agent*' --exclude '**/*dynamic_agent*'",
		"",
	].join("\n"),
};
const hubSupervisorTest: YamlMap = {
	...hubCrashTest,
	id: "plugin-supervisor",
	run: [
		'node "$GITHUB_WORKSPACE/node_modules/vitest/vitest.mjs" run \\',
		"  test/plugins/supervisor.heavy.test.ts \\",
		"  test/plugins/supervisor-platform.heavy.test.ts \\",
		"  --mode heavy --maxWorkers=1 --reporter=default --passWithNoTests=false \\",
		"  --exclude '**/*siwc*/**' --exclude '**/*siwc*' \\",
		"  --exclude '**/*dynamic-agent*' --exclude '**/*dynamic_agent*'",
		"",
	].join("\n"),
};
const desktopAppTest: YamlMap = {
	id: "desktop-app",
	if: cratesSelected,
	run: "node tools/verify/verify.ts --profile desktop-app",
};
const hubCrashRequired: YamlMap = {
	if: `${nonDocs} && ${readyRun} && ${hubCrashSelected}`,
	env: {
		WINDOWS_RESULT: `\${{ needs.windows.result }}`,
		MACOS_RESULT: `\${{ needs.macos.result }}`,
	},
	run: `node --input-type=module -e 'if (process.env.WINDOWS_RESULT !== "success" || process.env.MACOS_RESULT !== "success") process.exit(1)'`,
};
// The Windows test partitions wait for the windows job alone, so that none waits for another. The
// one of the gate's slow tests also runs only when the changes job selects them.
const windowsTestsIf = (selected = ""): string =>
	`needs.windows.result == 'success' && ${selected}${nonDocs} && (github.ref == 'refs/heads/main' || (github.event_name == 'pull_request' && !github.event.pull_request.draft) || (github.event_name != 'pull_request' && ${nativeSelected}))`;
const ciControls: Readonly<Record<string, YamlMap>> = {
	changes: {},
	cheap: { needs: "changes" },
	full: {
		needs: "changes",
		if: `${nonDocs} && (github.event_name != 'pull_request' || !github.event.pull_request.draft)`,
	},
	"spike-run": {
		name: spikeJobName,
		needs: "changes",
		if: `${nonDocs} && ${readyRun} && needs.changes.outputs.spike-count != '0'`,
		strategy: {
			"fail-fast": false,
			"max-parallel": 4,
			matrix: `\${{ fromJSON(needs.changes.outputs.spike-matrix) }}`,
		},
		env: {
			DRAFTYAK_STRICT_SKIPS: "1",
			SHARD_ID: `\${{ matrix.id }}`,
			SPIKE: `\${{ matrix.spike }}`,
			SPIKES: `\${{ needs.changes.outputs.spikes }}`,
		},
	},
	spikes: {
		needs: ["changes", "spike-run"],
		if: `always() && needs.changes.result == 'success' && ${nonDocs} && ${readyRun} && needs.changes.outputs.spike-count != '0'`,
	},
	heavy: {
		needs: "changes",
		if: `${nonDocs} && ${readyRun} && needs.changes.outputs.ordinary-heavy != ''`,
		env: { DRAFTYAK_STRICT_SKIPS: "1" },
	},
	windows: { needs: "changes", if: windowsIf },
	macos: {
		needs: "changes",
		if: `${nonDocs} && ${readyRun} && (${rustSelected} || ${hubCrashSelected})`,
	},
	"windows-tests": {
		needs: ["changes", "windows"],
		if: windowsTestsIf(),
	},
	"windows-gate-tests": {
		needs: ["changes", "windows"],
		if: windowsTestsIf("needs.changes.outputs.gate-tests != 'false' && "),
	},
	"windows-hub-tests": {
		needs: ["changes", "windows"],
		if: windowsTestsIf(),
	},
	"windows-hub-mail-tests": {
		needs: ["changes", "windows"],
		if: windowsTestsIf(),
	},
	// The reserved suites' opted-in proofs, each in a log of its own and on its hosted runner;
	// reserved-windows wherever windows runs, but not for the app's crates alone.
	reserved: { needs: "changes", if: nonDocs, "runs-on": "ubuntu-24.04" },
	"reserved-windows": { needs: "changes", if: reservedWindowsIf, "runs-on": "windows-2025" },
	// The reserved heavy suites' opted-in proof, one shard per package holding a heavy inventory row,
	// on ready runs.
	"reserved-heavy": {
		name: reservedHeavyName,
		needs: "changes",
		if: `${nonDocs} && ${readyRun}`,
		strategy: {
			"fail-fast": false,
			matrix: `\${{ fromJSON(needs.changes.outputs.reserved-heavy-matrix) }}`,
		},
	},
	// The merge rule requires `required`: a draft's run, which runs cheap's checks alone, reports under
	// another name.
	required: {
		name: requiredName,
		needs: [
			"changes",
			"cheap",
			"full",
			"spikes",
			"heavy",
			"windows",
			"windows-tests",
			"windows-gate-tests",
			"windows-hub-tests",
			"windows-hub-mail-tests",
			"macos",
			"reserved",
			"reserved-windows",
			"reserved-heavy",
		],
		if: "always()",
	},
};
const ciChangesOutputs: YamlMap = {
	areas: `\${{ steps.areas.outputs.areas }}`,
	"docs-only": `\${{ steps.areas.outputs.docs-only }}`,
	rust: `\${{ steps.areas.outputs.rust }}`,
	spikes: `\${{ steps.areas.outputs.spikes }}`,
	"spike-matrix": `\${{ steps.shards.outputs.matrix }}`,
	"spike-count": `\${{ steps.shards.outputs.count }}`,
	heavy: `\${{ steps.areas.outputs.heavy }}`,
	"native-transport": `\${{ steps.native.outputs.native-transport }}`,
	"ordinary-heavy": `\${{ steps.native.outputs.ordinary-heavy }}`,
	"template-smoke": `\${{ steps.areas.outputs.template-smoke }}`,
	source: `\${{ steps.source.outputs.source }}`,
	"reserved-required": `\${{ steps.areas.outputs.reserved-required }}`,
	"reserved-heavy-matrix": `\${{ steps.areas.outputs.reserved-heavy-matrix }}`,
	"gate-tests": `\${{ steps.areas.outputs.gate-tests }}`,
};
// Whether pnpm verify runs the gate's slow tests, as the changes job decided.
const gateTests: YamlMap = {
	DRAFTYAK_GATE_TESTS: `\${{ needs.changes.outputs.gate-tests }}`,
};
const browserRequired = "steps.browser-setup.outputs.required == 'true'";
const browserPath = `\${{ steps.browser-setup.outputs.path }}`;
const browserCache: YamlMap = {
	id: "browser-cache",
	if: browserRequired,
	uses: `actions/cache/restore@${actionPins["actions/cache"]?.[0]}`,
	with: {
		path: browserPath,
		key: `playwright-\${{ runner.os }}-\${{ runner.arch }}-\${{ hashFiles('pnpm-lock.yaml') }}`,
	},
};
const browserSave: YamlMap = {
	id: "browser-save",
	if: `${"github.ref == 'refs/heads/main'"} && ${browserRequired} && steps.browser-cache.outputs.cache-hit != 'true'`,
	uses: `actions/cache/save@${actionPins["actions/cache"]?.[0]}`,
	with: { path: browserPath, key: `\${{ steps.browser-cache.outputs.cache-primary-key }}` },
};
const offlineNodePreparation: YamlMap = {
	id: "offline-node",
	if: "needs.changes.outputs.spikes != '' || needs.changes.outputs.ordinary-heavy != ''",
	env: { DRAFTYAK_CACHE_DIR: `\${{ runner.temp }}/draftyak-node-input` },
	run: [
		"pnpm fetch-node --version bundled --platform linux --arch x64",
		"node --input-type=module <<'NODE'",
		"import { appendFileSync, readFileSync } from 'node:fs';",
		"import path from 'node:path';",
		"const { bundled } = JSON.parse(readFileSync('tools/fetch-node/versions.json', 'utf8'));",
		"const cache = path.join(process.env.DRAFTYAK_CACHE_DIR, 'node', bundled);",
		"appendFileSync(process.env.GITHUB_OUTPUT, `cache=${cache}\\n`);",
		"NODE",
		"",
	].join("\n"),
};

// The Node every job sets up, as a literal the policy holds, which .node-version pins too: setup-node
// would otherwise take the version from the checkout before its gate ran, and a Node that strips types
// but can't tell a module whether it started it would load each entry the workflows run and run none
// of it.
const reviewedNode = "26.13.1";
const pinnedNode = { "node-version": reviewedNode };
// The problems with the committed .node-version: any text but that literal and a line end.
export function checkNodeVersion(source: string): string[] {
	return source === `${reviewedNode}\n`
		? []
		: [
				`.node-version must hold exactly ${reviewedNode}, the Node every workflow's setup-node takes as its reviewed literal`,
			];
}

// The Rust every job sets up, which the root rust-toolchain.toml pins for cargo too: its text is held
// whole, so its channel stays this literal and no other key picks another toolchain.
const reviewedRust = "1.95.0";
const rustToolchainText = [
	"[toolchain]",
	`channel = "${reviewedRust}"`,
	'components = ["rustfmt", "clippy"]',
	'profile = "minimal"',
	"",
].join("\n");
// The problems with the committed rust-toolchain.toml: any text but its reviewed one.
export function checkRustToolchain(source: string): string[] {
	return source === rustToolchainText
		? []
		: [
				`rust-toolchain.toml must hold its reviewed text, with channel ${reviewedRust}, the Rust every workflow sets up`,
			];
}

const ciCheckout: YamlMap = {
	uses: `actions/checkout@${actionPins["actions/checkout"]?.[0]}`,
	with: { "persist-credentials": false, ref: `\${{ github.sha }}` },
};
const ciNode: YamlMap = {
	uses: `actions/setup-node@${actionPins["actions/setup-node"]?.[0]}`,
	with: pinnedNode,
};
const ciPnpm: YamlMap = {
	uses: `pnpm/action-setup@${actionPins["pnpm/action-setup"]?.[0]}`,
	with: { cache: `\${{ github.ref == 'refs/heads/main' }}` },
};
// The turbo cache a job restores before its install, and saves at its end on main.
const turboRestore = (key: string): YamlMap => ({
	id: "turbo",
	uses: `actions/cache/restore@${actionPins["actions/cache"]?.[0]}`,
	with: {
		path: ".turbo/cache",
		key: `${key}\${{ hashFiles('pnpm-lock.yaml', '.github/workflows/**', '**/*.ts', '**/*.json', '!**/node_modules/**') }}`,
		"restore-keys": key,
	},
});
const turboSave: YamlMap = {
	id: "turbo-save",
	if: "github.ref == 'refs/heads/main' && steps.turbo.outputs.cache-hit != 'true'",
	uses: `actions/cache/save@${actionPins["actions/cache"]?.[0]}`,
	with: { path: ".turbo/cache", key: `\${{ steps.turbo.outputs.cache-primary-key }}` },
};
const sourceCapture: YamlMap = {
	id: "source",
	run: "node tools/ci-checks/src/verification-receipt.ts capture",
};
const spikeUpload: YamlMap = {
	uses: `actions/upload-artifact@${actionPins["actions/upload-artifact"]?.[0]}`,
	with: {
		name: `ci-spike-\${{ github.run_id }}-\${{ github.run_attempt }}-\${{ matrix.id }}`,
		path: `\${{ steps.receipt.outputs.path }}`,
		"if-no-files-found": "error",
		"retention-days": 1,
	},
};

// In every workflow, each job that runs a command runs the reserved gate on its own checkout
// before any repository code or other action, since another job's gate proves nothing about this
// checkout, and the pre-install check is the last command before each install.
const gate = "node tools/verify/gate.ts";
const preinstall = "node tools/verify/preinstall.ts";
const install = "pnpm install --frozen-lockfile";
// The second checkout of native-store.yml, native-supervisor.yml and nightly.yml, at source/, which
// the trusted checkout's gate and pre-install check read with --root before pnpm starts there.
const sourceGate = `${gate} --root source`;
const sourcePreinstall = `${preinstall} --root source`;
// The nightly run's m2 runs on the Node its own commit pins, so m2 must pin the same.
const sourceNodePin = "node tools/ci-checks/src/node-pin.ts --root source";
const beforeGate = new Set(["actions/checkout", "actions/setup-node"]);
// Before the gate, setup-node takes only the pinned Node version (a cache input starts a package
// manager in the unchecked checkout), and neither action sets an env, which its Node would read.
const plainBeforeGate = (step: YamlMap): boolean =>
	only(step, ["name", "uses", "with"]) &&
	(actionOf(step) === "actions/checkout" || isDeepStrictEqual(step.with, pinnedNode));
// The actions that run no tool in the checkout, whatever their inputs: checkout, cache, the artifact
// upload and zizmor's.
const inertActions = new Set([
	"actions/checkout",
	"actions/cache",
	"actions/upload-artifact",
	"zizmorcore/zizmor-action",
]);
// A step that runs a command or may start one in the checkout: a command, and any action but the
// inert ones and setup-node with the pinned Node version alone. Swatinem/rust-cache, say, runs
// rustc and cargo metadata there, through rustup, which reads the checkout's toolchain file.
const startsCommand = (step: YamlMap): boolean =>
	step.run !== undefined ||
	(step.uses !== undefined &&
		!inertActions.has(actionOf(step)) &&
		!(actionOf(step) === "actions/setup-node" && plainBeforeGate(step)));
// The actions that restore or download files into a job, and the inputs each may take there, by
// name: each only into its reviewed folder, which nothing installs or loads code from (turbo's
// cache, the Node binaries and Pyodide wheels checked against committed checksums before use, the
// shard receipts and the Playwright browsers outside the checkout). key, restore-keys and pattern
// choose which entry, not where it lands; null takes any such value.
const cacheActions = new Set(["actions/cache", "actions/download-artifact", "Swatinem/rust-cache"]);
type InputForm = Readonly<Record<string, readonly Yaml[] | null>>;
const REVIEWED_INPUTS: Readonly<Record<string, readonly InputForm[]>> = {
	"actions/cache/restore": [
		{ path: [".turbo/cache"], key: null, "restore-keys": null },
		{
			path: [
				".cache/draftyak/node",
				".cache/draftyak/pyodide",
				`\${{ runner.temp }}/draftyak-playwright`,
			],
			key: null,
		},
	],
	"actions/cache/save": [
		{
			path: [
				".turbo/cache",
				".cache/draftyak/node",
				".cache/draftyak/pyodide",
				`\${{ runner.temp }}/draftyak-playwright`,
			],
			key: null,
		},
	],
	"actions/download-artifact": [
		{
			pattern: null,
			path: [`\${{ runner.temp }}/spike-receipts`],
			"merge-multiple": [true],
		},
	],
};
// rust-cache's workspaces, whose target folders it restores: ci.yml's crates and the selection its
// pinned changes job writes, and the one spikes.yml's run job takes from its matrix.
const rustWorkspaces = (file: string, job: string): readonly string[] =>
	file === ".github/workflows/ci.yml"
		? ["crates", `\${{ needs.changes.outputs.rust }}`]
		: file === ".github/workflows/spikes.yml" && job === "run"
			? [`\${{ matrix.rustWorkspaces }}`]
			: [];
const scalar = (value: Yaml | undefined): boolean =>
	typeof value === "string" || typeof value === "number" || typeof value === "boolean";
// The action a step uses, with its path in the action's repository: actions/cache/restore, say.
const usesName = (step: YamlMap): string => {
	const uses = parseUses(step.uses);
	return uses === null ? actionOf(step) : uses.action + uses.path;
};
// Whether a cache or artifact step's inputs are one of the reviewed forms, its input names exact.
const cacheInputs = (step: YamlMap, file: string, job: string): boolean => {
	const inputs = step.with;
	if (parseUses(step.uses) === null || !isMap(inputs)) return false;
	const name = usesName(step);
	const keys = Object.keys(inputs);
	if (name === "Swatinem/rust-cache") {
		return (
			keys.every((key) => ["key", "workspaces", "save-if"].includes(key) && scalar(inputs[key])) &&
			rustWorkspaces(file, job).some((workspaces) => inputs.workspaces === workspaces)
		);
	}
	return (REVIEWED_INPUTS[name] ?? []).some(
		(form) =>
			keys.length === Object.keys(form).length &&
			Object.entries(form).every(
				([key, values]) =>
					Object.hasOwn(inputs, key) &&
					(values === null
						? scalar(inputs[key])
						: values.some((value) => isDeepStrictEqual(value, inputs[key]))),
			),
	);
};
// A value the readers take as one word: no quote, blank, expression, variable or escape, which
// bash, PowerShell and cmd each read their own way, and no @ or comma, which PowerShell reads as an
// array's words, each its own argument (git --work-tree @x status, git log ,--output=x).
const PLAIN = /^[A-Za-z0-9_./:+=-]+$/;
// The reviewed inputs of the actions that set up the JDK and the Android SDK, whose bin folders go
// first on PATH: setup-java downloads Temurin 21 (another distribution, jdkfile, takes one from a file
// the checkout holds, and its cache restores into the home folder), and setup-android installs the
// packages a spike's matrix names.
const toolchainInputs: Readonly<Record<string, YamlMap>> = {
	"actions/setup-java": { distribution: "temurin", "java-version": "21" },
	"android-actions/setup-android": {
		"accept-android-sdk-licenses": true,
		packages: `\${{ matrix.androidPackages }}`,
	},
};
// git, a name that starts with git- (git runs git-checkout as git checkout, and git-lfs and
// git-receive-pack are its programs too), scalar, which git installs beside it, gh and the package
// managers (yarnpkg is the second name yarn installs, and pn and pnx pnpm's and pnpx's) in a
// command: by any path, in quotes, in any case, with Windows' suffixes, with the dots, or in quotes
// the blanks, that Windows drops at a name's end (git.exe.), and with a version (pnpm@11), and a
// package manager's own script, which node runs from its path (pnpm.cjs, npm-cli.js,
// yarn-4.9.1.cjs); each with the words after it up to the next `;`, `&`, `|`, `(`, `)` or line end,
// and with the words after it to the line end, since a separator in quotes ends no command.
const toolAt =
	/(?<![\w.-])(?:(?:(git(?:-[\w.-]*)?|scalar|gh)|(pnpm|pnpx|pnx?|npm|npx|yarn(?:pkg)?|corepack|bunx?|deno))(?:\.(?:exe|cmd|bat|com|ps1))?(?:[. ]*(?=["'`])|\.*)(?:@([^\s;&|()]*))?|((?:pnpm|pnpx|npm|npx|yarn(?:pkg)?|corepack)(?:[-.][\w.-]*)?\.[cm]?js))["'`]?(?![\w.-])/gi;
interface ToolWord {
	readonly tool: string;
	// Whether the word names a package manager, or its script, rather than git or gh.
	readonly manager: boolean;
	// What the name's word holds before it: a path or a quote.
	readonly path: string;
	readonly version: string | undefined;
	readonly words: readonly string[];
	// Where in the text its words start, where a separator ends them, and where its line ends; and the
	// text's own words, split once for all its tool words.
	readonly after: number;
	readonly wordsTo: number;
	readonly lineTo: number;
	readonly blanks: Blanks;
}
// What ends the text before a tool word, whose last part is its path, what ends its words, and what
// ends its line.
const pathEnds = /[\s;&|()]/g;
const wordEnds = /[;&|()\r\n]/g;
const lineEnds = /[\r\n]/g;
// A text's words between its blanks.
const blankWords = (text: string): string[] => text.split(/\s+/).filter(Boolean);
// A text's words between its blanks, as blankWords() splits it, each with where it starts and ends,
// and the first that starts at or after each place in the text.
interface Blanks {
	readonly text: string;
	readonly words: readonly string[];
	readonly starts: readonly number[];
	readonly ends: readonly number[];
	readonly firstAt: Int32Array;
}
const blanksOf = (text: string): Blanks => {
	const words: string[] = [];
	const starts: number[] = [];
	const ends: number[] = [];
	const firstAt = new Int32Array(text.length + 1);
	for (const match of text.matchAll(/\S+/g)) {
		firstAt.fill(words.length, (starts.at(-1) ?? -1) + 1, match.index + 1);
		words.push(match[0]);
		starts.push(match.index);
		ends.push(match.index + match[0].length);
	}
	firstAt.fill(words.length, (starts.at(-1) ?? -1) + 1);
	return { text, words, starts, ends, firstAt };
};
// A text's tool words, its matches walked by index: the blank or separator before each and the ends
// after it are each found past the last one found, and each word's words, and the text's own, are
// split when first read, so the walk takes linear time where slicing and splitting the text around
// each match took quadratic time on a long line of tool names.
const toolWords = (text: string): ToolWord[] => {
	const next = (pattern: RegExp, from: number): number => {
		pattern.lastIndex = from;
		return pattern.exec(text)?.index ?? text.length;
	};
	const found: ToolWord[] = [];
	let start = 0;
	let blank = next(pathEnds, 0);
	let cut = -1;
	let end = -1;
	let blanks: Blanks | undefined;
	for (const match of text.matchAll(toolAt)) {
		while (blank < match.index) {
			start = blank + 1;
			blank = next(pathEnds, start);
		}
		const after = match.index + match[0].length;
		if (cut < after) cut = next(wordEnds, after);
		if (end < after) end = next(lineEnds, after);
		const [wordsTo, lineTo] = [cut, end];
		let words: string[] | undefined;
		found.push({
			tool: (match[1] ?? match[2] ?? match[4] ?? "").toLowerCase(),
			manager: match[1] === undefined,
			path: text.slice(start, match.index),
			version: match[3],
			get words() {
				words ??= blankWords(text.slice(after, wordsTo));
				return words;
			},
			after,
			wordsTo,
			lineTo,
			get blanks() {
				blanks ??= blanksOf(text);
				return blanks;
			},
		});
	}
	return found;
};
// Where the option at `at` among a command's words ends, past its value: for one from `options`,
// taking 0 or 1 value, given after `=` or as the next word, and `plain`; -1 for any other option or
// value.
const pastOption = (
	word: (index: number) => string | undefined,
	at: number,
	options: ReadonlyMap<string, number>,
	plain: RegExp,
): number => {
	const [option = "", inline] = (word(at) ?? "").split(/=(.*)/s);
	const arity = options.get(option);
	if (arity === undefined || (arity === 0 && inline !== undefined)) return -1;
	if (arity === 1) {
		const value = inline ?? word(++at);
		if (value === undefined || !plain.test(value)) return -1;
	}
	return at + 1;
};
// Where a command's subcommand is, after options from `options`, each taking 0 or 1 value, given
// after `=` or as the next word, and `plain`; -1 for any other option or value.
const subcommandAt = (
	words: readonly string[],
	options: ReadonlyMap<string, number>,
	plain = PLAIN,
): number => {
	let at = 0;
	while (at >= 0 && words[at]?.startsWith("-")) {
		at = pastOption((index) => words[index], at, options, plain);
	}
	return at;
};
// git's options that only say where it reads: -c, --config-env and --git-dir are left out, since
// each can make even a read run a program (core.fsmonitor, diff.external, core.pager), and so are
// -C, which may start git in a tracked folder laid out as a repository, whose config it then reads,
// and every other option.
const GIT_OPTIONS: ReadonlyMap<string, number> = new Map([
	["--work-tree", 1],
	["--namespace", 1],
	["--attr-source", 1],
	["--shallow-file", 1],
]);
const GIT_READS = new Set(["diff", "log", "show", "status"]);
// The words a read may hold after its subcommand besides plain ones: the pinned reads' own forms and
// the && before the next command.
const READ_FORMS = new Set(["--format=%H", "HEAD^", "&&"]);
// git by its bare name, in quotes or not, or as /usr/bin/git: any other path may name a program the
// checkout holds, which cmd and PowerShell also look for as git.cmd, git.bat or git.ps1.
const gitPath = /^["']?(?:\/usr\/bin\/)?$/;
// A word a read may hold after its subcommand: a plain one or one of those forms, and no output file.
const laterRead = (word: string): boolean =>
	(PLAIN.test(word) || READ_FORMS.has(word)) && !word.startsWith("--ou");
// A text's words as gitRead() reads them, once for all the text's git words: the word at `index` among
// a git word's words, which a separator ends at `cut` (the text's word, cut there if it runs past it,
// and none from there on); where its subcommand is, its options walked from `first` as subcommandAt()
// walks them, each walk from a word made once; and whether each word from `from` to `lineTo` is one a
// read may hold after its subcommand.
interface GitWords {
	wordTo(index: number, cut: number): string | undefined;
	subcommandFrom(first: number, cut: number): number;
	readTo(from: number, lineTo: number): boolean;
}
const gitWordsRead = new WeakMap<Blanks, GitWords>();
const gitWords = (blanks: Blanks): GitWords => {
	const known = gitWordsRead.get(blanks);
	if (known !== undefined) return known;
	const { text, words, starts, ends } = blanks;
	const wordTo = (index: number, cut: number): string | undefined => {
		const start = starts[index] ?? cut;
		if (start >= cut) return undefined;
		return (ends[index] ?? cut) <= cut ? words[index] : text.slice(start, cut);
	};
	// Where each walk from a word ended, once made: -2 for none yet. Every git word whose words hold a
	// word ends them at the first separator after it, so each walks on from it the same way.
	const walked = new Int32Array(words.length + 1).fill(-2);
	const subcommandFrom = (first: number, cut: number): number => {
		const passed: number[] = [];
		let at = first;
		while (at >= 0 && wordTo(at, cut)?.startsWith("-")) {
			const ended = walked[at] ?? -2;
			if (ended !== -2) {
				at = ended;
				break;
			}
			passed.push(at);
			at = pastOption((index) => wordTo(index, cut), at, GIT_OPTIONS, PLAIN);
		}
		for (const index of passed) walked[index] = at;
		return at;
	};
	// From each word on, the first that a read may not hold after its subcommand.
	const unread = new Int32Array(words.length + 2).fill(words.length);
	for (let index = words.length - 1; index >= 0; index--) {
		unread[index] = laterRead(words[index] ?? "") ? (unread[index + 1] ?? words.length) : index;
	}
	const readTo = (from: number, lineTo: number): boolean =>
		(starts[unread[from] ?? words.length] ?? lineTo) >= lineTo;
	const made = { wordTo, subcommandFrom, readTo };
	gitWordsRead.set(blanks, made);
	return made;
};
// A git command that only prints, leaving the working tree as the gate saw it: git by one of those
// names, then one of the reads after the options above, with every word after it to the line end
// plain or one of those forms, so no quote, expansion, escape or redirection, and no output file.
// Its words start at a blank: toolAt ends a name only where no letter, digit, underscore, dot or dash
// follows, so a character glued to it starts a word that is no option and no read. Its subcommand
// ends before the separator that ends its words, so it is its line's word too. Each word is read
// from the text's own, split once, and each walk over options is made once, so a text's git reads
// take linear time where splitting each one's words and line took quadratic time on a long line.
const gitRead = (word: ToolWord): boolean => {
	const { tool, path, version, after, wordsTo, lineTo } = word;
	if (tool !== "git" || version !== undefined) return false;
	if (!gitPath.test(path)) return false;
	const { blanks } = word;
	if (!/\s/.test(blanks.text.charAt(after))) return false;
	const { wordTo, subcommandFrom, readTo } = gitWords(blanks);
	const at = subcommandFrom(blanks.firstAt[after] ?? 0, wordsTo);
	return (
		at >= 0 &&
		GIT_READS.has(wordTo(at, wordsTo) ?? "") &&
		(blanks.ends[at] ?? 0) <= wordsTo &&
		readTo(at + 1, lineTo)
	);
};
// pnpm's options that workflows give before its subcommand, and the subcommands they run: the root
// scripts verify and build, which start gated launchers, fetch-node, which checks the Node it
// downloads against the signed fixtures, exec, a binary of the checked install, and run, a script of
// a listed manifest, which the gate reads.
const PNPM_OPTIONS: ReadonlyMap<string, number> = new Map([
	["--filter", 1],
	["--fail-if-no-match", 0],
]);
const PNPM_SUBCOMMANDS = new Set(["verify", "build", "fetch-node", "exec", "run"]);
// A script's name with a colon, which none of pnpm's own commands holds, so pnpm runs it as run
// would: a listed manifest's script.
const colonScript = /^[A-Za-z0-9][\w.-]*:[\w.:-]+$/;
// A plain word where only bash or sh reads it, in which an @ is a character like any other.
const POSIX_PLAIN = /^[A-Za-z0-9_@./:+=-]+$/;
// A package manager's command that runs only what the gate and the pre-install check read: pnpm by
// its bare name, in quotes or not, with no version, running one of those subcommands or a script
// whose name holds a colon after only those options, with values `plain`, or asked for its version
// alone. Another path may name a program the checkout holds, and a package manager named after pnpm,
// as pnpm exec's command, is read as a command of its own. pnpm reads its own options after run, up
// to the script's name (a setting there may have it install first), so run's next word is that name,
// a plain word.
const pnpmReviewed = ({ tool, path, version, words }: ToolWord, plain = PLAIN): boolean => {
	if (tool !== "pnpm" || version !== undefined || !/^["']?$/.test(path)) return false;
	if (words.length === 1 && ["--version", "-v"].includes(words[0] ?? "")) return true;
	const at = subcommandAt(words, PNPM_OPTIONS, plain);
	if (at < 0 || !(PNPM_SUBCOMMANDS.has(words[at] ?? "") || colonScript.test(words[at] ?? ""))) {
		return false;
	}
	const script = words[at + 1] ?? "";
	return words[at] !== "run" || (PLAIN.test(script) && !script.startsWith("-"));
};
// What gives a step's commands an environment of their own: an assignment, alone or before a command
// (NAME=value), export, env, set (bash's -a, cmd's NAME=value), declare and typeset, PowerShell's
// env: drive ($env:NAME = value), and its Environment provider and .NET class by any path.
const setsEnvironment =
	/(?<![^\s;&|()`{}])[A-Za-z_]\w*\+?=|(?<![\w.-])(?:export|env|set|declare|typeset)(?![\w.-])|environment/i;
// The runner's files and workflow commands that set a later step's environment or PATH, in any
// case, since Windows' shells read a variable's name in any case: by the variables that name the
// files, or by their folder or name.
const runnerFiles =
	/(?<!\w)GITHUB_(?:ENV|PATH)(?!\w)|::(?:set-env|add-path)\b|_runner_file_commands|(?<!\w)(?:set_env|add_path)_/i;
// pnpm's and npm's settings, which pnpm reads from the environment over the workspace's (one may have
// a reviewed pnpm command install first, under settings the gate refuses), and turbo's env mode and
// root turbo.json, which may pass a task's pnpm the whole environment or another task graph: by name
// in any case, and turbo's two options.
const settingNames =
	/(?<![A-Za-z0-9_])(?:(?:pnpm|npm)_config_\w*|turbo_env_mode|turbo_root_turbo_json)(?![A-Za-z0-9_])/i;
const turboOptions = /(?<![\w-])--(?:env-mode|root-turbo-json)(?![\w-])/i;
// Names and paths a shell builds over the runner's temp folder, where the files a later step's
// environment and PATH come from are: bash's indirect expansion, which takes a variable's name from
// another (${!x}, ${!GITHUB_E*}); the folder by its variable, other than as a plain folder of its own
// below it, so with no glob or other path, or by its name, _temp, as any word, which cd reaches from
// the checkout's own folder; and the variables that name its other files, with an expansion's operator
// or a path after them; and either, beside a command that takes a path's folder or changes folder, or a
// .. path.
const tempFolder = /(?<![A-Za-z0-9_])runner[._]temp(?![A-Za-z0-9_])/gi;
const tempChild = /^(?:\s*\}\})?[}%]?["']?(?:[/\\][A-Za-z0-9][\w.+-]*)+(?![\w.+*?[\]/\\-])/;
const fileVariable = /github_(?:output|state|step_summary)/i;
// The forms in which a step may name the files those variables name: as a redirection's target, the
// variable whole, in double quotes or not, and as process.env.<name> in a node script, given whole as
// an argument, so no method or operator builds another path from it.
const fileTarget =
	/\d?>>?[ \t]*(?:"\$(?:GITHUB_(?:OUTPUT|STATE|STEP_SUMMARY)|\{GITHUB_(?:OUTPUT|STATE|STEP_SUMMARY)\})"|\$(?:GITHUB_(?:OUTPUT|STATE|STEP_SUMMARY)|\{GITHUB_(?:OUTPUT|STATE|STEP_SUMMARY)\}))(?![^\s;&|)])|(?<=[(,]\s*)process\.env\.GITHUB_(?:OUTPUT|STATE|STEP_SUMMARY)(?=\s*[,)])/g;
// A folder below the checkout, by a relative path of plain names: none is . or .., and none is a
// root, a drive, the home folder or an expression.
const checkoutFolder = /^[A-Za-z0-9_][\w.-]*(?:\/[A-Za-z0-9_][\w.-]*)*$/;
const builtPath = new RegExp(
	String.raw`\$\{!|\$\{\s*${fileVariable.source}\s*[^}\s]|${fileVariable.source}[}%]?["']?[/\\*?[]|(?<![\w.-])_temp\.*(?![\w.-])`,
	"i",
);
const folderOf =
	/(?<![\w-])(?:dirname|split-path|getdirectoryname|realpath|readlink|cd|pushd|chdir|set-location|push-location|sl)(?![\w-])|\.parent\b|(?<![\w.])\.\.(?![\w.])/i;
const tempPath = (text: string): boolean =>
	builtPath.test(text) ||
	[...text.matchAll(tempFolder)].some(
		(match) => !tempChild.test(text.slice(match.index + match[0].length)),
	) ||
	(folderOf.test(text) && (fileVariable.test(text) || /runner[._]temp/i.test(text)));
// A folder change, in any listed shell and case, or PATH by name.
const folderOrPath =
	/(?<![\w-])(?:cd|pushd|popd|chdir|set-location|push-location|pop-location|sl)(?![\w-])|(?<![A-Za-z0-9_])path(?![A-Za-z0-9_])/i;
// The github context's env and path, which name the same files, in an expression: by name in any
// case, by an index, or as the whole context.
const githubFiles = /(?<![\w.-])github(?!\s*\.\s*(?!(?:env|path)\b)[a-z_])/i;
// Every text a value holds, through its lists and mappings.
const textsOf = (value: Yaml | undefined): string[] =>
	typeof value === "string"
		? [value]
		: Array.isArray(value)
			? value.flatMap(textsOf)
			: isMap(value)
				? Object.values(value).flatMap(textsOf)
				: [];
// Whether an expression anywhere in a value names them.
const namesGithubFiles = (value: Yaml | undefined): boolean =>
	typeof value === "string"
		? [...value.matchAll(expressions)].some(([, body = ""]) => githubFiles.test(body))
		: Array.isArray(value)
			? value.some(namesGithubFiles)
			: isMap(value) && Object.values(value).some(namesGithubFiles);
// A command that starts with git, by its bare name or as /usr/bin/git, in quotes or not, with
// Windows' suffixes and the dots, or in quotes the blanks, that Windows drops at a name's end.
const gitFirst =
	/^\s*["']?(?:\/usr\/bin\/)?git(?:\.(?:exe|cmd|bat|com|ps1))?(?:[. ]*(?=["'])|\.*)["']?(?:\s|$)/i;
// The commands of a step's text: its lines, and the parts of a line after each &&.
const commandsOf = (text: string): string[] => text.split(/\n|(?<=\s)&&(?=\s|$)/);
// GitHub's shells whose line continuations the readers know, by the names a step's shell must hold
// exactly: another spelling or path, or arguments, may start one of them as a shell whose
// continuations the readers would miss.
const SHELLS = new Set(["bash", "sh", "pwsh", "powershell", "cmd"]);
// One of them named as a word in a step's text: by any path, in any case, with Windows' suffixes and
// with the dots Windows drops at a name's end.
const shellName =
	/(?<![\w.-])(bash|sh|pwsh|powershell|cmd)(?:\.(?:exe|com|bat|cmd|ps1))?\.*(?![\w.-])/gi;
// The line continuations of a step's shell: a backslash's, and in PowerShell a backtick's or in cmd
// a caret's too, where a line that ends in one goes on to the next.
const continuations: Readonly<Record<string, RegExp>> = {
	pwsh: /[\\`]\r?\n/g,
	powershell: /[\\`]\r?\n/g,
	cmd: /[\\^]\r?\n/g,
};
// GitHub's own hosted Linux and macOS runner labels.
const hostedPosix =
	/^(?:ubuntu-(?:latest|\d+\.\d+(?:-arm)?)|macos-(?:latest|\d+)(?:-(?:large|xlarge))?|macos-\d+-intel)$/i;
// Whether a job may run on Windows: its runs-on holds anything but GitHub's own Linux and macOS
// labels, since a computed one, a runner group and a self-hosted or larger runner's own label,
// whatever it starts with, may each be a Windows runner's.
const mayRunOnWindows = (runsOn: Yaml | undefined): boolean => {
	const labels: readonly (Yaml | undefined)[] = Array.isArray(runsOn) ? runsOn : [runsOn];
	return labels.some((label) => typeof label !== "string" || !hostedPosix.test(label));
};
// The shell a step of `job` in `workflow` names: its own, else its job's or its workflow's
// defaults.run.shell.
const givenShell = (step: YamlMap, job: YamlMap, workflow: YamlMap): Yaml | undefined => {
	const preset = (holder: YamlMap): Yaml | undefined => asMap(asMap(holder.defaults).run).shell;
	return [step.shell, preset(job), preset(workflow)].find((shell) => shell !== undefined);
};
// The shell a step of `job` in `workflow` runs with: the one it names, else GitHub's default for
// its runner, pwsh on Windows and bash elsewhere; null for a shell that isn't one of the listed
// names exactly.
const shellOf = (step: YamlMap, job: YamlMap, workflow: YamlMap): string | null => {
	const given = givenShell(step, job, workflow);
	if (given === undefined) return mayRunOnWindows(job["runs-on"]) ? "pwsh" : "bash";
	return typeof given === "string" && SHELLS.has(given) ? given : null;
};
// A step's command with its shell's continuations joined, so a command split over lines reads as
// one, and every shell's for a shell that isn't listed; "" for a step with no command.
const joined = (step: YamlMap, shell: string | null): string => {
	if (typeof step.run !== "string") return "";
	return step.run.replace(
		shell === null ? /[\\`^]\r?\n/g : (continuations[shell] ?? /\\\r?\n/g),
		" ",
	);
};
// The line end at `at` in `text`, if one starts there.
const endAt = (text: string, at: number): string | undefined =>
	text.startsWith("\n", at) ? "\n" : text.startsWith("\r\n", at) ? "\r\n" : undefined;
// A step's text as cmd reads it, in one pass. Outside double quotes, which a line's end closes, a
// caret takes the character after it as text, so ^^ is a caret and ^" a quote; at a line's end it
// goes on to the next line and takes that line's first character as text: a caret there goes on no
// further, a quote there opens or closes none, and an empty line's end stays in the command, with
// the line after it read from its start. Each caret and line end it goes on at is left out, with
// `blank` in their place.
const cmdJoined = (text: string, blank: string): string => {
	let joined = "";
	let quoted = false;
	let at = 0;
	while (at < text.length) {
		const char = text.charAt(at);
		const end = endAt(text, at);
		if (end !== undefined) {
			quoted = false;
			joined += end;
			at += end.length;
		} else if (char === "^" && !quoted && endAt(text, at + 1) !== undefined) {
			at += 1 + (endAt(text, at + 1)?.length ?? 0);
			const first = endAt(text, at) ?? text.charAt(at);
			joined += blank + first;
			at += first.length;
		} else if (char === "^" && !quoted) {
			joined += text.slice(at, at + 2);
			at += 2;
		} else {
			if (char === '"') quoted = !quoted;
			joined += char;
			at++;
		}
	}
	return joined;
};
// A step's text as bash or sh reads it, in one pass. A # that starts a word outside quotes opens a
// comment to its line's end, which is left out, its backslash included. Outside single quotes a
// backslash takes the character after it as text, so of a run of them only an odd one goes on to the
// next line, in double quotes too; each backslash and line end it goes on at is left out, with
// `blank` in their place. A word starts at a blank, a line end or one of ; & | ( ) < > and `. With
// `quotes` false every quote is read as text, so a # that starts a word opens a comment in quotes too,
// as one does in a $( ) inside double quotes, whose end each shell finds its own way.
const posixRead = (text: string, blank: string, quotes = true): string => {
	let read = "";
	let quote = "";
	let last = "";
	let at = 0;
	while (at < text.length) {
		const char = text.charAt(at);
		const end = endAt(text, at + 1);
		if (quote === "'") {
			if (char === "'") quote = "";
			read += char;
			at++;
		} else if (char === "\\" && end !== undefined && quote !== "$'") {
			read += blank;
			at += 1 + end.length;
			continue;
		} else if (char === "\\") {
			read += text.slice(at, at + 2);
			at += 2;
		} else if (quote !== "") {
			if (char === quote.at(-1)) quote = "";
			read += char;
			at++;
		} else if (char === "#" && /^$|[\s;&|()<>`]/.test(last)) {
			while (at < text.length && endAt(text, at) === undefined) at++;
			last = "\n";
			continue;
		} else {
			if (quotes && (char === "'" || char === '"')) {
				quote = char === "'" && last === "$" ? "$'" : char;
			}
			read += char;
			at++;
		}
		last = text.charAt(at - 1);
	}
	return read;
};
// A step's text as PowerShell reads it, in one pass. A # that starts a token outside quotes opens a
// comment to its line's end, and <# one to its #>, each left out. Outside single quotes and comments a
// backtick takes the character after it as text, so of a run of them only an odd one goes on to the
// next line, read as `blank`.
const pwshRead = (text: string, blank: string): string => {
	let read = "";
	let quote = "";
	let last = "";
	let at = 0;
	while (at < text.length) {
		const char = text.charAt(at);
		if (quote === "'") {
			if (char === "'") quote = "";
			read += char;
			at++;
		} else if (char === "`" && text.charAt(at + 1) === "\n") {
			read += blank;
			at += 2;
			continue;
		} else if (char === "`") {
			read += text.slice(at, at + 2);
			at += 2;
		} else if (quote !== "") {
			if (char === quote) quote = "";
			read += char;
			at++;
		} else if (text.startsWith("<#", at)) {
			const close = text.indexOf("#>", at + 2);
			at = close < 0 ? text.length : close + 2;
			last = " ";
			continue;
		} else if (char === "#" && /^$|[\s;&|(){}=,]/.test(last)) {
			while (at < text.length && endAt(text, at) === undefined) at++;
			last = "\n";
			continue;
		} else {
			if (char === "'" || char === '"') quote = char;
			read += char;
			at++;
		}
		last = text.charAt(at - 1);
	}
	return read;
};
// Each listed shell's own reading of a step's text, with `blank` where it goes on to the next line:
// cmd's as cmdJoined() reads it. A line that ends in another shell's continuation goes on to no other
// line.
const ownRead = (shell: string, text: string, blank: string): string =>
	shell === "cmd"
		? cmdJoined(text, blank)
		: shell === "pwsh" || shell === "powershell"
			? pwshRead(text, blank)
			: posixRead(text, blank);
// bash and sh drop a backslash and its newline, and cmd a caret and its, with no blank in their
// place, so a name split there is one word (g\ and it on the next line run git); PowerShell reads its
// backtick and newline as a blank.
const dropped: Readonly<Record<string, RegExp>> = {
	bash: /\\\r?\n/g,
	sh: /\\\r?\n/g,
	cmd: /\^\r?\n/g,
};
// A step's text as `shell` reads it where that shell drops its continuation: at every one, and as the
// shell itself reads its lines, for bash and sh also with every quote read as text.
const droppedBy = (shell: string, text: string): string[] => {
	const mark = dropped[shell];
	if (mark === undefined) return [];
	const flat = shell === "cmd" ? [] : [posixRead(text, "", false)];
	return [text.replace(mark, ""), ownRead(shell, text, ""), ...flat];
};
// A step's text as each shell that drops a continuation reads it.
const droppedForms = (text: string): string[] =>
	Object.keys(dropped).flatMap((shell) => droppedBy(shell, text));
// The shells a step may run in: every listed shell for one that isn't listed, and with none named,
// pwsh and bash where runs-on may be Windows, since GitHub runs bash on any other system.
const shellsOf = (step: YamlMap, job: YamlMap, workflow: YamlMap): string[] => {
	const shell = shellOf(step, job, workflow);
	return shell === null
		? [...SHELLS]
		: givenShell(step, job, workflow) === undefined && shell === "pwsh"
			? ["pwsh", "bash"]
			: [shell];
};
// cmd reads a caret at a REM line's end only in REM's first argument: after it the next line runs,
// and within it the next line is part of the remark, so a REM line in any case or spelling.
const remWord = /(?<![A-Za-z0-9_])rem(?![A-Za-z0-9_])/i;
// What cmd expands in a step's line before it reads REM there, read as the nothing an unset variable
// gives: %NAME% and %NAME:~0,0% and the like, a script argument, and a lone %.
const cmdPercent = /%(?:~[a-z$:]*[0-9*]|[0-9*]|[^%\r\n]*%)?/gi;
// Whether a cmd reading holds REM, with its carets and quotes taken out, and its expansions too.
const holdsRem = (command: string): boolean => {
	const spelt = command.replace(/[\^"]/g, "");
	return remWord.test(spelt) || remWord.test(spelt.replace(cmdPercent, ""));
};
// A text with every listed shell's quotes and escapes taken out, as the name it spells: bash runs
// g\it and p'n'pm, PowerShell g`it, and cmd g^it and p"n"pm, as git and pnpm.
const spelled = (text: string): string => text.replace(/['"\\`^]/g, "");
// Each reading, and each again as the names it spells.
const spelledToo = (forms: readonly string[]): string[] => [
	...new Set([...forms, ...forms.map(spelled)]),
];
// A step's command as joined() reads it, and as each shell it may run in reads it, joined only at
// that shell's own continuation, with a blank and, where that shell drops it, with none.
const readings = (step: YamlMap, job: YamlMap, workflow: YamlMap): string[] => {
	const shell = shellOf(step, job, workflow);
	const shells = shellsOf(step, job, workflow);
	const run = typeof step.run === "string" ? step.run : "";
	return spelledToo([
		joined(step, shell),
		...shells.map((name) => ownRead(name, run, " ")),
		...shells.flatMap((name) => droppedBy(name, run)),
	]);
};
// A compound command's start, which bash takes after coproc's next word as the coprocess's own, so
// that word is its name.
const compoundAfter = /^[ \t]*(?:(?:if|while|until|for|select|case|\{|\[\[)(?![^\s;&|()<>])|\()/;
// The words bash or sh runs as commands in its own reading of a step: the first word of each command
// after its assignments and redirections, at the start, after a line end, ; & | ( ) or a word that
// starts a command (then, else, elif, do, {, !, coproc and the name it gives a compound command, and
// time with its -p and --), and in each $( ), `` and <( ) substitution, read the same way to the )
// that ends it where bash ends it: not a case pattern's, nor one that closes a ( of its own. A
// comment, a for loop's or a case's words before its body, a case's patterns, an array's elements and
// a quoted here-document's lines are none, but an unquoted here-document's substitutions are read.
const posixCommands = (text: string): string[] => {
	const commands: string[] = [];
	// Past the quote, backtick or bracket that opens at `from`, with each substitution in it read.
	const after = (from: number): number => {
		const open = text.charAt(from);
		if (open === "'") {
			const end = text.indexOf("'", from + 1);
			return end < 0 ? text.length : end + 1;
		}
		if (open === "`") {
			let i = from + 1;
			while (i < text.length && text.charAt(i) !== "`") i += text.charAt(i) === "\\" ? 2 : 1;
			commands.push(...posixCommands(text.slice(from + 1, i)));
			return i + 1;
		}
		if (open === '"') {
			let i = from + 1;
			while (i < text.length && text.charAt(i) !== '"') i = past(i);
			return i + 1;
		}
		const shut = open === "(" ? ")" : "}";
		let depth = 0;
		let i = from;
		while (i < text.length) {
			const char = text.charAt(i);
			if (char === open) depth++;
			if (char === shut && --depth === 0) return i + 1;
			i = char === open || char === shut ? i + 1 : past(i);
		}
		return text.length;
	};
	// Whether the (( at `i` is arithmetic, as bash reads it: only where the second ( closes right
	// before a ). Otherwise it opens a subshell in a subshell, or in a substitution.
	const arithmetic = (i: number): boolean => text.charAt(after(i + 1)) === ")";
	// Past the character or quoted part at `i`, with a substitution there read.
	const past = (i: number): number => {
		const char = text.charAt(i);
		if (char === "\\") return i + 2;
		if (char === "'" && text.charAt(i - 1) === "$") {
			let j = i + 1;
			while (j < text.length && text.charAt(j) !== "'") j += text.charAt(j) === "\\" ? 2 : 1;
			return j + 1;
		}
		if (char === "'" || char === "`" || char === '"') return after(i);
		if (text.startsWith("${", i) || (text.startsWith("$((", i) && arithmetic(i + 1))) {
			return after(i + 1);
		}
		if (/^(?:\$|<|>)\(/.test(text.slice(i, i + 2))) return list(i + 2, true);
		return i + 1;
	};
	// Reads the commands from `from`, to the text's end or, `nested`, past the ) that ends the
	// substitution they are in, and returns where it stops.
	const list = (from: number, nested: boolean): number => {
		const pending: { end: string; quoted: boolean; tabs: boolean }[] = [];
		let at = from;
		let start = true;
		let loop = false;
		let caseHead = false;
		let depth = 0;
		// Each open case: whether a pattern comes next, as after its in and after each ;; ;& or ;;&.
		const cases: boolean[] = [];
		const word = (): string => {
			const begin = at;
			while (at < text.length && !/[\s;&|()<>]/.test(text.charAt(at))) at = past(at);
			return text.slice(begin, at);
		};
		while (at < text.length) {
			const char = text.charAt(at);
			if (char === "\n") {
				at++;
				start = true;
				loop = false;
				for (const { end, quoted, tabs } of pending.splice(0)) {
					const body = at;
					while (at < text.length) {
						const close = text.indexOf("\n", at);
						const line = text.slice(at, close < 0 ? text.length : close);
						at = close < 0 ? text.length : close + 1;
						if ((tabs ? line.replace(/^\t+/, "") : line) === end) break;
					}
					for (let i = body; !quoted && i < at; ) {
						const each = text.charAt(i);
						i = each === "\\" ? i + 2 : each === "`" || each === "$" ? past(i) : i + 1;
					}
				}
			} else if (/\s/.test(char)) {
				at++;
			} else if (char === "#") {
				while (at < text.length && text.charAt(at) !== "\n") at++;
			} else if (cases.at(-1) === true) {
				// A case's esac, or its patterns, to the ) that ends them: an extglob's ( ) are inside.
				if (/^esac(?![^\s;&|()<>])/.test(text.slice(at, at + 5))) {
					at += 4;
					cases.pop();
					start = false;
					continue;
				}
				if (char === "(") at++;
				let open = 0;
				while (at < text.length && (text.charAt(at) !== ")" || open > 0)) {
					const each = text.charAt(at);
					if (each === "(") open++;
					if (each === ")") open--;
					at = each === "(" || each === ")" ? at + 1 : past(at);
				}
				at = Math.min(at + 1, text.length);
				cases[cases.length - 1] = false;
				start = true;
			} else if (char === ";" && cases.at(-1) === false && /^;[;&]/.test(text.slice(at, at + 2))) {
				// A case clause's end, so a pattern comes next.
				at += text.startsWith(";;&", at) ? 3 : 2;
				cases[cases.length - 1] = true;
			} else if (";&|".includes(char)) {
				at++;
				start = true;
				loop = false;
			} else if (char === "(") {
				if (text.charAt(at + 1) === "(" && arithmetic(at)) {
					at = after(at);
					start = false;
				} else {
					at++;
					depth++;
					start = true;
				}
			} else if (char === ")") {
				at++;
				start = true;
				if (depth > 0) depth--;
				else if (nested) return at;
			} else if (char === "<" || char === ">") {
				if (text.charAt(at + 1) === "(") {
					at = past(at);
					continue;
				}
				const op = /^(?:<<<|<<-|<<|<>|<&|>&|>>|>\||<|>)/.exec(text.slice(at))?.[0] ?? char;
				at += op.length;
				while (/[ \t]/.test(text.charAt(at))) at++;
				const target = word();
				if (op === "<<" || op === "<<-") {
					const end = target.replace(/["'\\]/g, "");
					pending.push({ end, quoted: end !== target, tabs: op === "<<-" });
				}
			} else {
				const command = word();
				if (/^\d+$/.test(command) && /[<>]/.test(text.charAt(at))) continue;
				if (caseHead) {
					if (command === "in") {
						caseHead = false;
						cases.push(true);
					}
					continue;
				}
				if (loop) continue;
				if (["{", "then", "do", "else", "elif", "!"].includes(command)) {
					start = true;
					continue;
				}
				if (!start) continue;
				if (/^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.test(command)) {
					if (command.endsWith("=") && text.charAt(at) === "(") at = after(at);
					continue;
				}
				// The name coproc gives a compound command, read as a command's word too, as it was before.
				if (command === "coproc") {
					const back = at;
					at += /^[ \t]*/.exec(text.slice(at))?.[0].length ?? 0;
					const name = word();
					const named = name !== "" && compoundAfter.test(text.slice(at));
					if (named) commands.push(name);
					else at = back;
				}
				if (["if", "while", "until", "coproc"].includes(command)) continue;
				// time, with the -p and then the -- that bash takes after it as its own.
				if (command === "time") {
					for (const option of ["-p", "--"]) {
						const from = at + (/^[ \t]*/.exec(text.slice(at))?.[0].length ?? 0);
						const end = from + option.length;
						if (text.startsWith(option, from) && !/[^\s;&|()<>]/.test(text.charAt(end))) at = end;
					}
					continue;
				}
				if (command === "esac" && cases.length > 0) cases.pop();
				else if (command === "case") caseHead = true;
				else if (command === "for" || command === "select") loop = true;
				else if (!["fi", "done", "esac", "}"].includes(command)) commands.push(command);
				start = false;
			}
		}
		return at;
	};
	list(0, false);
	return commands;
};
const pwshKeywords = new Set(
	"if elseif else switch while for foreach do until try catch finally trap function filter return throw exit break continue param begin process end data class enum in".split(
		" ",
	),
);
// The words PowerShell runs as commands in its own reading of a step: at the start of each statement
// (the start, a line end, ; | && { } ( ), after an assignment's = or a keyword, a word that isn't a
// variable, a string, a number, a type or an operator; and after & or . the word it runs, or ( for a
// value it computes.
const pwshCommands = (text: string): string[] => {
	const commands: string[] = [];
	let at = 0;
	let start = true;
	let called = false;
	const word = (): string => {
		const begin = at;
		while (at < text.length && !/[\s;|&(){}]/.test(text.charAt(at))) {
			const char = text.charAt(at);
			if (char === "`") at += 2;
			else if (char === "'") {
				const end = text.indexOf("'", at + 1);
				at = end < 0 ? text.length : end + 1;
			} else if (char === '"') {
				at++;
				while (at < text.length && text.charAt(at) !== '"') at += text.charAt(at) === "`" ? 2 : 1;
				at++;
			} else at++;
		}
		return text.slice(begin, at);
	};
	while (at < text.length) {
		const char = text.charAt(at);
		if (called && /[\s]/.test(char)) {
			at++;
		} else if (called) {
			const command = word();
			commands.push(command === "" ? char : command);
			if (command === "") at++;
			called = false;
			start = false;
		} else if (/[\n;|{}()]/.test(char)) {
			at++;
			start = true;
		} else if (char === "&" && text.charAt(at + 1) === "&") {
			at += 2;
			start = true;
		} else if (char === "&" || (start && char === "." && /[\s"'$(]/.test(text.charAt(at + 1)))) {
			at++;
			called = true;
		} else if (/\s/.test(char)) {
			at++;
		} else {
			const command = word();
			if (command === "") at++;
			if (!start || command === "") continue;
			start = false;
			if (/^[$@]/.test(command)) {
				while (/[ \t]/.test(text.charAt(at))) at++;
				const op = /^[-+*/%]?=(?!=)/.exec(text.slice(at))?.[0];
				if (op !== undefined) {
					at += op.length;
					start = true;
				}
			} else if (pwshKeywords.has(command.toLowerCase())) start = true;
			else if (!/^['"\d[-]/.test(command)) commands.push(command);
		}
	}
	return commands;
};
// The words cmd runs as commands in its own reading of a step: the first word of each command between
// & | ( ), after @ and the blanks, ; , and = before it, and every word of an if, for, call or start,
// whose condition no reading here parses.
const cmdCommands = (text: string): string[] => {
	const commands: string[] = [];
	for (const line of text.split("\n")) {
		const parts: string[] = [];
		let part = "";
		let quoted = false;
		for (let at = 0; at < line.length; at++) {
			const char = line.charAt(at);
			if (char === "^" && !quoted) {
				part += line.slice(at, at + 2);
				at++;
			} else if (!quoted && "&|()".includes(char)) {
				parts.push(part);
				part = "";
			} else {
				if (char === '"') quoted = !quoted;
				part += char;
			}
		}
		for (const each of [...parts, part]) {
			const words = each
				.replace(/^[\s@;,=]+/, "")
				.split(/[\s;,=]+/)
				.filter(Boolean);
			const first = (words[0] ?? "").replace(/\^/g, "").toLowerCase();
			commands.push(
				...(["if", "for", "call", "start", "cmd", "else", "do"].includes(first)
					? words
					: words.slice(0, 1)),
			);
		}
	}
	return commands;
};
// The commands' words of a step as each shell it may run in reads them, bash and sh also with every
// quote read as text.
const commandWords = (step: YamlMap, job: YamlMap, workflow: YamlMap): string[] => {
	const run = typeof step.run === "string" ? step.run : "";
	return shellsOf(step, job, workflow).flatMap((shell) =>
		shell === "cmd"
			? cmdCommands(cmdJoined(run, ""))
			: shell === "pwsh" || shell === "powershell"
				? pwshCommands(pwshRead(run, " "))
				: [...posixCommands(posixRead(run, "")), ...posixCommands(posixRead(run, "", false))],
	);
};
// A command's word whose name the shell builds as it runs: one that holds a glob, an expansion, a
// brace, a tilde, a parenthesis or a backtick, other than the test commands [ and [[, and a variable
// naming a folder before a plain name, whose name the readings here read as written.
const builtName = (word: string): boolean =>
	word !== "[" &&
	word !== "[[" &&
	/[$%*?[\]{}()~`]/.test(word) &&
	!/^"?\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})"?(?:\/[\w.+=:,@-]+)+"?$/.test(word);
// A bracket expression or a brace expansion ({a,b}, {a..b}) in a text: a [ with a ] after it, or a {
// with a , or .. after it and a } after that. Found by index, in linear time, where a regular
// expression's backtracking took cubic time on a long line of { and , pairs.
const posixGlob = (text: string): boolean => {
	const bracket = text.indexOf("[");
	if (bracket >= 0 && text.lastIndexOf("]") > bracket) return true;
	const brace = text.indexOf("{");
	if (brace < 0) return false;
	const comma = text.indexOf(",", brace + 1);
	const dots = text.indexOf("..", brace + 1);
	const close = text.lastIndexOf("}");
	return (comma >= 0 && close > comma) || (dots >= 0 && close > dots + 1);
};
// A bash or sh text's words as the shell splits them, each with one level of its quotes and escapes
// taken out, and the texts the shell may read again. A word ends only at a blank or a line end outside
// quotes, or at one of ; & | ( ) < >, so a quoted or escaped blank or operator stays in its word, and a
// <( ) or >( ) stays in it whole; so each quoted string's whole text is in its word. A # that starts a
// word opens a comment to its line's end, and a here-document's lines, to the line that ends it, are
// no words; the readings that drop continuations join an unquoted end word's line. Read again, as
// eval, bash -c and bash read them: each command's words joined by a blank where one lost a quote or
// an escape, so each quoted string's text is read as shell text there, and each here-document's lines.
const posixWords = (text: string): { words: string[]; again: string[] } => {
	const words: string[] = [];
	const again: string[] = [];
	const pending: { end: string; tabs: boolean }[] = [];
	let command: string[] = [];
	let unquoted = false;
	let at = 0;
	const close = (): void => {
		if (unquoted) again.push(command.join(" "));
		command = [];
		unquoted = false;
	};
	// Past the ( at `from` and the ) that closes it, where bash ends it: quotes and escapes skipped,
	// and each here-document's lines, from the line end after its << to the line that ends them, but
	// none for a here-string's <<<. One whose << is before the ) on the )'s line is read after that
	// line, as the text's own are.
	const closing = (from: number): number => {
		const ends: { end: string; tabs: boolean }[] = [];
		let depth = 0;
		let i = from;
		while (i < text.length) {
			const char = text.charAt(i);
			if (char === "\\") i += 2;
			else if (char === "'") {
				const end = text.indexOf("'", i + 1);
				i = end < 0 ? text.length : end + 1;
			} else if (char === '"') {
				i++;
				while (i < text.length && text.charAt(i) !== '"') i += text.charAt(i) === "\\" ? 2 : 1;
				i++;
			} else if (char === "\n") {
				i++;
				for (const { end, tabs } of ends.splice(0)) {
					while (i < text.length) {
						const lineEnd = text.indexOf("\n", i);
						const line = text.slice(i, lineEnd < 0 ? text.length : lineEnd);
						i = lineEnd < 0 ? text.length : lineEnd + 1;
						if ((tabs ? line.replace(/^\t+/, "") : line) === end) break;
					}
				}
			} else if (text.startsWith("<<<", i)) {
				i += 3;
			} else if (text.startsWith("<<", i)) {
				const tabs = text.charAt(i + 2) === "-";
				const outer = at;
				at = i + (tabs ? 3 : 2);
				while (text.charAt(at) === " " || text.charAt(at) === "\t") at++;
				ends.push({ end: word().text, tabs });
				i = at;
				at = outer;
			} else {
				if (char === "(") depth++;
				i++;
				if (char === ")" && --depth === 0) {
					pending.push(...ends);
					return i;
				}
			}
		}
		return text.length;
	};
	// The word at `at`, with one level of its quotes and escapes taken out, and whether it held any.
	const word = (): { text: string; quoted: boolean } => {
		let read = "";
		let quoted = false;
		while (at < text.length) {
			const char = text.charAt(at);
			if (" \t\n;&|()".includes(char)) break;
			if ((char === "<" || char === ">") && text.charAt(at + 1) !== "(") break;
			if (char === "\\") {
				quoted = true;
				if (text.charAt(at + 1) !== "\n") read += text.charAt(at + 1);
				at += 2;
			} else if (char === "'") {
				quoted = true;
				const end = text.indexOf("'", at + 1);
				read += text.slice(at + 1, end < 0 ? text.length : end);
				at = end < 0 ? text.length : end + 1;
			} else if (char === '"') {
				quoted = true;
				let inner = "";
				at++;
				while (at < text.length && text.charAt(at) !== '"') {
					const next = text.charAt(at + 1);
					if (text.charAt(at) === "\\" && at + 1 < text.length) {
						if (next !== "\n") inner += '$`"\\'.includes(next) ? next : `\\${next}`;
						at += 2;
					} else {
						inner += text.charAt(at);
						at++;
					}
				}
				at++;
				read += inner;
			} else if (char === "<" || char === ">") {
				const from = at;
				at = closing(at + 1);
				read += text.slice(from, at);
			} else {
				read += char;
				at++;
			}
		}
		return { text: read, quoted };
	};
	while (at < text.length) {
		const char = text.charAt(at);
		if (char === " " || char === "\t") at++;
		else if (char === "\\" && text.charAt(at + 1) === "\n") at += 2;
		else if (char === "#") {
			while (at < text.length && text.charAt(at) !== "\n") at++;
		} else if (char === "\n") {
			at++;
			close();
			for (const { end, tabs } of pending.splice(0)) {
				const body = at;
				let stop = text.length;
				while (at < text.length) {
					const from = at;
					const lineEnd = text.indexOf("\n", at);
					const line = text.slice(at, lineEnd < 0 ? text.length : lineEnd);
					at = lineEnd < 0 ? text.length : lineEnd + 1;
					if ((tabs ? line.replace(/^\t+/, "") : line) === end) {
						stop = from;
						break;
					}
				}
				again.push(text.slice(body, stop));
			}
		} else if (";&|()".includes(char)) {
			at++;
			close();
		} else if ((char === "<" || char === ">") && text.charAt(at + 1) !== "(") {
			const op = /^(?:<<<|<<-|<<|<>|<&|>&|>>|>\||<|>)/.exec(text.slice(at))?.[0] ?? char;
			at += op.length;
			if (op === "<<" || op === "<<-") {
				while (text.charAt(at) === " " || text.charAt(at) === "\t") at++;
				pending.push({ end: word().text, tabs: op === "<<-" });
			}
		} else {
			const each = word();
			words.push(each.text);
			command.push(each.text);
			if (each.quoted) unquoted = true;
		}
	}
	close();
	return { words, again };
};
// Whether a bash or sh text holds a bracket expression or a brace expansion in a word as the shell splits
// it, with its quotes and escapes taken out, or in a text it reads again; or, read deeper than any real
// step's quoting, holds any.
const posixBuilds = (text: string, depth = 0): boolean => {
	if (depth > 8) return true;
	const { words, again } = posixWords(text);
	return (
		words.some((word) => posixGlob(word)) || again.some((inner) => posixBuilds(inner, depth + 1))
	);
};
// Whether a bash or sh text holds a [ and then a ], or a { and then a , or .. and a }, anywhere in it,
// wherever quotes, escapes and line ends fall: on one line of the text, or with a line end between
// them, since bash carries a word over a line end in quotes, in a <( ) and, with a [ open, in a
// command's word.
const posixLine = (text: string): boolean => {
	// The text from the first `open` to the last `close` after it.
	const span = (open: string, close: string): string => {
		const from = text.indexOf(open);
		return from < 0 ? "" : text.slice(from + 1, Math.max(from + 1, text.lastIndexOf(close)));
	};
	const carried = (inner: string): boolean => inner.includes("\n");
	const brace = span("{", "}");
	return (
		text.split("\n").some((line) => posixGlob(line)) ||
		carried(span("[", "]")) ||
		(carried(brace) && /,|\.\./.test(brace))
	);
};
// What a listed shell expands in a word as it runs it, in any quoting, since eval, bash -c, trap and
// iex read a quoted word again, and env, nice, xargs, find -exec, pnpm exec and Start-Process run
// their arguments: in bash and sh a $ or a backtick, a glob (*, ?, a bracket expression and extglob's
// @( +( !( ) and a brace expansion ({a,b}, {a..b}), in a word as the shell splits it and, whatever its
// words, anywhere in its text; in PowerShell a $, an @, a parenthesis, a bracket, a brace, a glob and
// its string operators (+, -f, -join, -replace, -split); in cmd a % or a !, and a glob or a brace,
// which the programs it starts expand in their own arguments: Git's env.exe and its other tools,
// forfiles' mask, and cmd's own cd.
const posixExpands = (text: string): boolean =>
	/[$`*?]|[@+!]\(/.test(text) || posixLine(text) || posixBuilds(text);
const pwshExpands = /[$@()[\]{}+*?]|(?<![\w-])-[ci]?(?:f|join|replace|split)(?![\w-])/i;
const expands = (shell: string, text: string): boolean =>
	shell === "cmd"
		? /[%!*?[\]{}]/.test(text)
		: shell === "pwsh" || shell === "powershell"
			? pwshExpands.test(text)
			: posixExpands(text);
// What bash and sh evaluate as arithmetic, where a variable's value is an expression whose subscript
// runs a command: (( )) and for (( )), let, and declare, typeset or local given the integer attribute,
// or -n, which takes the value as the name of a variable, subscript and all.
const arithmetic =
	/\(\(|(?<![\w.-])let(?![\w.-])|(?<![\w.-])(?:declare|typeset|local)(?![\w.-])[^\n;&|()]*?\s-[A-Za-z]*[in]/;
// What turns on or reads the history whose lines bash's ! expansion and fc run again as commands:
// set's -H, the history and histexpand options, and the history and fc builtins.
const historyRead =
	/(?<![\w.-])(?:history|histexpand|fc)(?![\w.-])|(?<![\w.-])set(?![\w.-])[^\n;&|()]*?\s-[A-Za-z]*H/;
// An alias, whose text bash and sh read again in place of its name, set by the alias builtin or in the
// BASH_ALIASES array.
const aliasSet = /(?<![\w.-])(?:alias|BASH_ALIASES)(?![\w.-])/;
// PS4, whose value bash and sh expand before each line set -x traces.
const traceText = /(?<![\w.-])PS4(?![\w.-])/;
// What a step that may start a package manager in the checkout is, for the rules that must come
// first: pnpm/action-setup, setup-node with more than the pinned version (a cache input runs one),
// or a command that names one, in its run or in the shell it runs with (shell: bun {0}); null for
// any other step.
const packageManagerStart = (step: YamlMap): string | null => {
	if (actionOf(step) === "pnpm/action-setup") return "pnpm/action-setup";
	if (actionOf(step) === "actions/setup-node" && !isDeepStrictEqual(step.with, pinnedNode)) {
		return "setup-node with more than the pinned Node version";
	}
	// Read too as each shell that drops a continuation reads it, so a name split there is one word, and
	// as the names its quotes and escapes spell.
	const names = (text: Yaml | undefined): boolean =>
		typeof text === "string" &&
		spelledToo([text, ...droppedForms(text)]).some((form) =>
			toolWords(form).some((word) => word.manager),
		);
	if (names(step.run) || names(step.shell)) return "a command that names a package manager";
	return null;
};
// The status functions: a condition that calls one, success() included, no longer gets the success()
// GitHub otherwise puts first, so it may run after an earlier step failed or was cancelled.
const statusFunction = /(?<![\w.])(?:always|failure|cancelled|success)\s*\(/i;
// Whether `expression` has an || outside parentheses, brackets and string literals ('' escapes a
// quote), or unbalanced ones.
const topLevelOr = (expression: string): boolean => {
	let depth = 0;
	for (let at = 0; at < expression.length; at++) {
		const char = expression[at];
		if (char === "'") {
			at++;
			while (at < expression.length && (expression[at] !== "'" || expression[at + 1] === "'")) {
				at += expression[at] === "'" ? 2 : 1;
			}
			if (at >= expression.length) return true;
		} else if (char === "(" || char === "[") depth++;
		else if (char === ")" || char === "]") depth--;
		else if (char === "|" && expression[at + 1] === "|" && depth === 0) return true;
		if (depth < 0) return true;
	}
	return depth !== 0;
};
// A condition that runs only after every earlier step passed: none, a boolean or a number, one that
// calls no status function, or success() alone or as the leading conjunct of the whole condition,
// with no status call after it. A value that holds ${{ or }} is read as an expression only when it
// is exactly one ${{ }}: text around it, a blank or a literal block's last newline too, makes GitHub
// take the value as a string, true when it isn't empty, with no success() of its own put first.
const onSuccessOnly = (condition: Yaml | undefined): boolean => {
	if (condition === undefined || condition === null) return true;
	if (typeof condition === "boolean" || typeof condition === "number") return true;
	if (typeof condition !== "string") return false;
	const text = condition;
	if (!statusFunction.test(text)) return true;
	const inner = /^\$\{\{([\s\S]*)\}\}$/.exec(text)?.[1];
	if (/\$\{\{|\}\}/.test(text) && (inner === undefined || /\$\{\{|\}\}/.test(inner))) return false;
	const rest = /^success\s*\(\s*\)\s*(?:&&([\s\S]*))?$/i.exec((inner ?? text).trim());
	if (rest === null) return false;
	return !statusFunction.test(rest[1] ?? "") && !topLevelOr(rest[1] ?? "");
};
// What a pre-install check's condition may read: values that stay the same for the whole job, so
// the check runs exactly when the install or start it guards does. A step's outputs, env, job,
// github and secrets may change between the two (an action between them can turn a cache hit
// true, or write GITHUB_ENV), and so may hashFiles().
const JOB_WIDE = new Set(["needs", "matrix", "inputs", "vars", "runner", "strategy"]);
const JOB_WIDE_FUNCTIONS = new Set([
	"success",
	"contains",
	"startswith",
	"endswith",
	"format",
	"join",
	"tojson",
	"fromjson",
]);
// Whether a condition names only those contexts and calls only those functions, in any case, read
// as an expression: a value that holds ${{ or }} only as exactly one ${{ }}, string literals
// skipped.
const checkIf = (condition: Yaml | undefined): boolean => {
	if (condition === undefined || condition === null) return true;
	if (typeof condition === "boolean" || typeof condition === "number") return true;
	if (typeof condition !== "string") return false;
	const expression = /^\$\{\{([\s\S]*)\}\}$/.exec(condition)?.[1] ?? condition;
	if (/\$\{\{|\}\}/.test(expression)) return false;
	for (let at = 0; at < expression.length; at++) {
		const char = expression[at] ?? "";
		if (char === "'") {
			at++;
			while (at < expression.length && (expression[at] !== "'" || expression[at + 1] === "'")) {
				at += expression[at] === "'" ? 2 : 1;
			}
			if (at >= expression.length) return false;
		} else if (/[0-9]/.test(char)) {
			while (/[\w.]/.test(expression[at + 1] ?? "")) at++;
		} else if (/[A-Za-z_]/.test(char)) {
			const name = /^[A-Za-z_][\w-]*/.exec(expression.slice(at))?.[0] ?? char;
			const property = /\.\s*$/.test(expression.slice(0, at));
			const call = /^\s*\(/.test(expression.slice(at + name.length));
			at += name.length - 1;
			const lower = name.toLowerCase();
			if (property || ["true", "false", "null"].includes(lower)) continue;
			if (!(call ? JOB_WIDE_FUNCTIONS : JOB_WIDE).has(lower)) return false;
		}
	}
	return true;
};
const uploadPin = `actions/upload-artifact@${actionPins["actions/upload-artifact"]?.[0]}`;
// release.yml's last three steps, which one failing suite must not hide. Each needs the step that
// fetches Node to have passed, and that one runs only after the gate, the pre-install check and every
// other step before it did.
const releaseSuite = (name: string, command: string): string =>
	`pnpm --filter @draftyak/${name} --fail-if-no-match ${command} --passWithNoTests=false | tee "$RUNNER_TEMP/${name}.log"`;
const releaseNodeReady = `\${{ !cancelled() && steps.node.outcome == 'success' }}`;
const releaseAfterFailure: readonly YamlMap[] = [
	{
		id: "release-guard",
		if: releaseNodeReady,
		env: { DRAFTYAK_TEST_NODE_CACHE: `\${{ steps.node.outputs.cache }}` },
		run: releaseSuite("release-guard", "run test:heavy --maxWorkers=1"),
	},
	{ id: "packaging", if: releaseNodeReady, run: releaseSuite("packaging", "run test:heavy") },
	{
		if: releaseNodeReady,
		env: {
			BUNDLE_HUB: `\${{ steps.bundle-hub.outcome }}`,
			RELEASE_GUARD: `\${{ steps.release-guard.outcome }}`,
			PACKAGING: `\${{ steps.packaging.outcome }}`,
		},
		run: [
			"{",
			'  echo "### Heavy suites on $RUNNER_OS $RUNNER_ARCH"',
			"  echo",
			'  echo "- bundle-hub: $BUNDLE_HUB"',
			'  echo "- release-guard: $RELEASE_GUARD"',
			'  echo "- packaging: $PACKAGING"',
			"  echo",
			"  echo '```json'",
			`  sed -n '/{"check":/p' "$RUNNER_TEMP/bundle-hub.log" "$RUNNER_TEMP/release-guard.log"`,
			"  echo '```'",
			'} >> "$GITHUB_STEP_SUMMARY"',
			"",
		].join("\n"),
	},
];
// After the gate, the only steps that may run when an earlier one failed: the CI receipt's upload,
// which reports refused trees too, and spikes.yml's evidence check and upload, which need its heavy
// step to have run, and its shell-only elapsed-time line, and release.yml's last three.
const afterFailure: Readonly<Record<string, Readonly<Record<string, readonly YamlMap[]>>>> = {
	".github/workflows/ci.yml": {
		required: [
			{
				if: "always()",
				uses: uploadPin,
				with: {
					name: `ci-verification-\${{ github.run_id }}-\${{ github.run_attempt }}`,
					path: `\${{ runner.temp }}/ci-verification.json`,
					"if-no-files-found": "error",
					"retention-days": 7,
				},
			},
		],
	},
	".github/workflows/spikes.yml": {
		run: [
			{
				id: "evidence",
				if: "always() && (steps.heavy.outcome == 'success' || steps.heavy.outcome == 'failure')",
				run: "node tools/ci-checks/src/spikes-run.ts --check-evidence",
			},
			{
				uses: uploadPin,
				if: "always() && steps.evidence.outcome == 'success'",
				with: {
					name: `evidence_\${{ matrix.spike }}_\${{ matrix.os }}`,
					path: "spikes/*/evidence/",
					"if-no-files-found": "warn",
					overwrite: true,
					"retention-days": 7,
				},
			},
			{
				if: "always()",
				env: { STARTED: `\${{ steps.start.outputs.at }}`, RUNNER: `\${{ matrix.os }}` },
				run: [
					'if [ -z "$STARTED" ]; then',
					'  line="Elapsed runner time unavailable on $RUNNER: the first step did not record a start time"',
					"else",
					"  minutes=$(( ($(date +%s) - STARTED + 59) / 60 ))",
					'  line="about $minutes min of elapsed runner time on $RUNNER, counted from the first step"',
					"fi",
					'echo "$line"',
					`printf '### Elapsed runner time\\n\\n%s\\n' "$line" >> "$GITHUB_STEP_SUMMARY"`,
					"",
				].join("\n"),
			},
		],
	},
	".github/workflows/release.yml": {
		windows: releaseAfterFailure,
		macos: releaseAfterFailure,
		ubuntu: releaseAfterFailure,
	},
};
// The gate step inherits these, so nothing may set another shell or a working folder.
const bashDefaults = { run: { shell: "bash" } };
// The one step of each reserved job that carries the flag, and nothing else in it.
const flag = { DRAFTYAK_RESERVED_TESTS: "1" };
const unitProof = { env: flag, run: "node tools/verify/reserved-proof.ts --tier unit" };
// The reserved heavy shard's proof of its package; a shard without one says so and passes.
const heavyProof = {
	env: { ...flag, DRAFTYAK_STRICT_SKIPS: "1", RESERVED_PACKAGE: `\${{ matrix.package }}` },
	run: [
		'if [ -z "$RESERVED_PACKAGE" ]; then',
		'  echo "reserved heavy: no reserved package has a heavy inventory row, so nothing ran"',
		"  exit 0",
		"fi",
		'node tools/verify/reserved-proof.ts --tier heavy --within "$RESERVED_PACKAGE"',
		"",
	].join("\n"),
};
// Whether a value names the opt-in flag, in any case, as a key or in any string inside it.
const flagName = /DRAFTYAK_RESERVED_TESTS/i;
const namesFlag = (value: Yaml | undefined): boolean =>
	typeof value === "string"
		? flagName.test(value)
		: Array.isArray(value)
			? value.some(namesFlag)
			: isMap(value) &&
				Object.entries(value).some(([key, inner]) => flagName.test(key) || namesFlag(inner));
// A Windows test partition's commands: its profile decides what it runs, so none takes gateTests.
const windowsTestCommands = (profile: string): readonly YamlMap[] => [
	{ run: preinstall },
	{ run: install },
	{ run: `pnpm verify --profile ${profile}`, env: { TURBO_CONCURRENCY: "1" } },
];
// Each ci.yml job's own commands, after the gate and, in every job but required, the source
// capture, which the check puts first; the shard, collector and ordinary-heavy jobs list their
// own checkout and setup-node, and the gate right after them.
const ciCommands: Record<string, readonly YamlMap[]> = {
	changes: [
		{
			id: "areas",
			env: {
				BASE_SHA: `\${{ github.event.pull_request.base.sha || github.event.before }}`,
				HEAD_SHA: `\${{ github.event.pull_request.head.sha || github.sha }}`,
			},
			run: "node tools/ci-checks/src/changes.ts",
		},
		{
			id: "native",
			env: {
				HEAVY: `\${{ steps.areas.outputs.heavy }}`,
				RUST: `\${{ steps.areas.outputs.rust }}`,
			},
			run: "node tools/ci-checks/src/native-transport.ts select",
		},
		{
			id: "shards",
			env: { SPIKES: `\${{ steps.areas.outputs.spikes }}` },
			run: "node tools/ci-checks/src/heavy-shards.ts plan",
		},
	],
	cheap: [
		{
			if: "needs.changes.outputs.docs-only == 'true'",
			run: "node tools/verify/verify.ts --profile docs",
		},
		{ if: nonDocs, run: preinstall },
		{ if: nonDocs, run: install },
		{ if: nonDocs, env: gateTests, run: "pnpm verify --profile cheap" },
	],
	full: [{ run: preinstall }, { run: install }, { run: "pnpm build" }],
	"spike-run": [
		ciCheckout,
		ciNode,
		{ run: gate },
		{ run: "node tools/ci-checks/src/heavy-shards.ts validate" },
		{ run: preinstall },
		ciPnpm,
		turboRestore(`turbo-\${{ runner.os }}-\${{ github.job }}-\${{ matrix.id }}-`),
		{ run: "pnpm install --frozen-lockfile" },
		{ run: "pnpm build" },
		offlineNodePreparation,
		{
			id: "browser-setup",
			env: {
				SPIKES: `\${{ matrix.spike }}`,
				PLAYWRIGHT_BROWSERS_PATH: `\${{ runner.temp }}/draftyak-playwright`,
			},
			run: "node tools/ci-checks/src/browser-setup.ts plan",
		},
		browserCache,
		{
			if: browserRequired,
			env: {
				SPIKES: `\${{ matrix.spike }}`,
				PLAYWRIGHT_BROWSERS_PATH: browserPath,
			},
			run: "node tools/ci-checks/src/browser-setup.ts install",
		},
		browserSave,
		{
			id: "heavy-test",
			env: {
				PLAYWRIGHT_BROWSERS_PATH: browserPath,
				DRAFTYAK_TEST_NODE_CACHE: `\${{ steps.offline-node.outputs.cache }}`,
				DRAFTYAK_CACHE_DIR: `\${{ runner.temp }}/draftyak-node-scratch`,
			},
			run: [
				'node tools/verify/turbo.ts run test:heavy --concurrency=1 --log-order=stream --log-prefix=task "--filter=./$SPIKE"',
				"",
			].join("\n"),
		},
		{
			id: "receipt",
			env: { SHARD_COMMAND_RESULT: `\${{ steps.heavy-test.outcome }}` },
			run: "node tools/ci-checks/src/heavy-shards.ts receipt",
		},
		spikeUpload,
		turboSave,
	],
	spikes: [
		ciCheckout,
		ciNode,
		{ run: gate },
		sourceCapture,
		{
			env: { SHARD_RESULT: `\${{ needs.spike-run.result }}` },
			run: `node --input-type=module -e 'if (process.env.SHARD_RESULT !== "success") process.exit(1)'`,
		},
		{
			uses: `actions/download-artifact@${actionPins["actions/download-artifact"]?.[0]}`,
			with: {
				pattern: `ci-spike-\${{ github.run_id }}-\${{ github.run_attempt }}-*`,
				path: `\${{ runner.temp }}/spike-receipts`,
				"merge-multiple": true,
			},
		},
		{
			id: "collect",
			env: {
				SPIKES: `\${{ needs.changes.outputs.spikes }}`,
				SHARD_RECEIPTS: `\${{ runner.temp }}/spike-receipts`,
			},
			run: "node tools/ci-checks/src/heavy-shards.ts collect",
		},
	],
	heavy: [
		ciCheckout,
		ciNode,
		{ run: gate },
		sourceCapture,
		{ run: preinstall },
		ciPnpm,
		{ run: "pnpm install --frozen-lockfile" },
		{ run: "pnpm build" },
		{
			id: "offline-node",
			env: { DRAFTYAK_CACHE_DIR: `\${{ runner.temp }}/draftyak-node-input` },
			run: offlineNodePreparation.run ?? "",
		},
		{ run: "cargo fetch --locked --manifest-path crates/Cargo.toml" },
		{
			id: "browser-setup",
			env: {
				SPIKES: `\${{ needs.changes.outputs.spikes }}`,
				PLAYWRIGHT_BROWSERS_PATH: `\${{ runner.temp }}/draftyak-playwright`,
			},
			run: "node tools/ci-checks/src/browser-setup.ts plan",
		},
		browserCache,
		{
			if: browserRequired,
			env: {
				SPIKES: `\${{ needs.changes.outputs.spikes }}`,
				PLAYWRIGHT_BROWSERS_PATH: browserPath,
			},
			run: "node tools/ci-checks/src/browser-setup.ts install",
		},
		browserSave,
		{
			id: "heavy-test",
			env: {
				HEAVY: `\${{ needs.changes.outputs.ordinary-heavy }}`,
				SMOKE: `\${{ needs.changes.outputs.template-smoke == 'true' || github.ref == 'refs/heads/main' || github.base_ref == 'main' }}`,
				PLAYWRIGHT_BROWSERS_PATH: browserPath,
				DRAFTYAK_TEST_NODE_CACHE: `\${{ steps.offline-node.outputs.cache }}`,
				DRAFTYAK_CACHE_DIR: `\${{ runner.temp }}/draftyak-node-scratch`,
			},
			run: [
				"filters=()",
				"while IFS= read -r filter; do",
				'  if [ -n "$filter" ]; then filters+=("--filter=$filter"); fi',
				'done <<< "$HEAVY"',
				'if [ "$SMOKE" != true ] && [ -f packages/create-plugin/package.json ]; then',
				'  filters+=("--filter=!./packages/create-plugin")',
				"fi",
				`node tools/verify/turbo.ts run test:heavy --concurrency=1 --log-order=stream --log-prefix=task "\${filters[@]}"`,
				"",
			].join("\n"),
		},
		{
			id: "complete",
			env: {
				HEAVY: `\${{ needs.changes.outputs.ordinary-heavy }}`,
				HEAVY_COMMAND_RESULT: `\${{ steps.heavy-test.outcome }}`,
			},
			run: [
				"node --input-type=module <<'NODE'",
				"import { appendFileSync } from 'node:fs';",
				"if (process.env.HEAVY_COMMAND_RESULT !== 'success') process.exit(1);",
				"appendFileSync(process.env.GITHUB_OUTPUT, `completed=${JSON.stringify(process.env.HEAVY.split('\\n'))}\\n`);",
				"NODE",
				"",
			].join("\n"),
		},
	],
	"windows-tests": windowsTestCommands("windows-tests"),
	"windows-gate-tests": windowsTestCommands("windows-gate-tests"),
	"windows-hub-tests": windowsTestCommands("windows-hub-tests"),
	"windows-hub-mail-tests": windowsTestCommands("windows-hub-mail-tests"),
	windows: [
		{ run: preinstall },
		{ run: install },
		{ run: "pnpm verify --profile windows-core", env: { TURBO_CONCURRENCY: "1" } },
		{
			"working-directory": "apps/hub",
			env: { DRAFTYAK_STRICT_SKIPS: "1" },
			run: [
				'node "$GITHUB_WORKSPACE/node_modules/vitest/vitest.mjs"',
				"run test/api/events-native-page.heavy.test.ts",
				"--mode heavy --reporter=default --passWithNoTests=false",
				"--exclude '**/*siwc*/**' --exclude '**/*siwc*'",
				"--exclude '**/*dynamic-agent*' --exclude '**/*dynamic_agent*'",
			].join(" "),
		},
	],
	reserved: [
		{
			if: "github.event_name == 'pull_request'",
			env: {
				BASE_SHA: `\${{ github.event.pull_request.base.sha || github.event.before }}`,
				BASE_REPO: `\${{ github.repository }}`,
				HEAD_REPO: `\${{ github.event.pull_request.head.repo.full_name }}`,
				HEAD_REF: `\${{ github.event.pull_request.head.ref }}`,
			},
			run: "node tools/ci-checks/src/reserved-inventory.ts",
		},
		{ run: preinstall },
		{ run: install },
		unitProof,
	],
	"reserved-windows": [{ run: preinstall }, { run: install }, unitProof],
	"reserved-heavy": [
		ciCheckout,
		ciNode,
		{ run: gate },
		sourceCapture,
		{ run: preinstall },
		{ run: install },
		heavyProof,
	],
	required: [
		hubCrashRequired,
		{
			env: {
				CI_NEEDS: `\${{ toJSON(needs) }}`,
				CI_HEAD_SHA: `\${{ github.event.pull_request.head.sha || github.sha }}`,
				CI_BASE_SHA: `\${{ github.event.pull_request.base.sha || github.event.before }}`,
				CI_PR_DRAFT: `\${{ github.event.pull_request.draft == true }}`,
			},
			run: "node tools/ci-checks/src/verification-receipt.ts report",
		},
	],
};
// spikes.yml's run job may start its clock, test the item's commit, clear its evidence and turn
// off Spotlight before the gate, with exactly these steps; the gate then checks the tested tree.
const spikesStart: readonly YamlMap[] = [
	{ id: "start", run: 'echo "at=$(date +%s)" >> "$GITHUB_OUTPUT"' },
	{
		if: "github.event_name == 'push'",
		run: [
			'if [ "$(git diff --name-only HEAD^ HEAD)" != spikes/run.json ]; then',
			'  echo "::error::a spikes-run branch holds HEAD plus spikes/run.json: start runs with pnpm spikes:run"',
			"  exit 1",
			"fi",
			"git checkout --quiet --detach HEAD^",
			"",
		].join("\n"),
	},
	{
		run: [
			"git ls-files -z -- 'spikes/*/evidence/*' | git update-index -z --skip-worktree --stdin",
			"rm -rf spikes/*/evidence",
			"",
		].join("\n"),
	},
	{
		if: "runner.os == 'macOS'",
		run: `sudo mdutil -a -i off || echo "::warning::mdutil couldn't turn off Spotlight indexing"`,
	},
];
const spikesRunStrategy: YamlMap = {
	"fail-fast": false,
	matrix: `\${{ fromJSON(needs.plan.outputs.matrix) }}`,
};
// The one install that isn't pnpm's own: the JavaScript pnpm for Intel macOS, without its scripts.
const intelMacPnpm = [
	'dest="$RUNNER_TEMP/pnpm-js"',
	'mkdir -p "$dest"',
	'cp .github/pnpm-js/package.json .github/pnpm-js/package-lock.json "$dest/"',
	'npm ci --prefix "$dest" --ignore-scripts --no-audit --no-fund',
	`want="$(node -p "require('./package.json').packageManager.replace(/^pnpm@/, '').split('+')[0]")"`,
	'got="$("$dest/node_modules/.bin/pnpm" --version)"',
	'if [ "$got" != "$want" ]; then',
	'  echo "::error::.github/pnpm-js installs pnpm $got, but packageManager pins $want"',
	"  exit 1",
	"fi",
	'echo "$dest/node_modules/.bin" >> "$GITHUB_PATH"',
	"",
].join("\n");
// The files that step installs from, each held to its reviewed text: they decide what it puts first on
// PATH, pnpm 11.28.6 from the registry by its integrity and its four names, where another package's
// bin, a node, say, would go too.
const pnpmJs: Readonly<Record<string, string>> = {
	".github/pnpm-js/package.json": [
		"{",
		'  "private": true,',
		'  "dependencies": {',
		'    "pnpm": "11.28.6"',
		"  }",
		"}",
		"",
	].join("\n"),
	".github/pnpm-js/package-lock.json": [
		"{",
		'  "name": "pnpm-js",',
		'  "lockfileVersion": 3,',
		'  "requires": true,',
		'  "packages": {',
		'    "": {',
		'      "dependencies": {',
		'        "pnpm": "11.28.6"',
		"      }",
		"    },",
		'    "node_modules/pnpm": {',
		'      "version": "11.28.6",',
		'      "resolved": "https://registry.npmjs.org/pnpm/-/pnpm-11.28.6.tgz",',
		'      "integrity": "sha512-VdkDkMOzkELxUFoml3ifAlbG2Vuyi918tzGvGIfJ8mKe9YGsufTk7HcgJMggPCrtIqAymblxA/3PMmaOkF0AJA==",',
		'      "license": "MIT",',
		'      "bin": {',
		'        "pn": "bin/pnpm.mjs",',
		'        "pnpm": "bin/pnpm.mjs",',
		'        "pnpx": "bin/pnpx.mjs",',
		'        "pnx": "bin/pnpx.mjs"',
		"      },",
		'      "engines": {',
		'        "node": ">=22.13"',
		"      },",
		'      "funding": {',
		'        "url": "https://opencollective.com/pnpm"',
		"      }",
		"    }",
		"  }",
		"}",
		"",
	].join("\n"),
};
// The problems with a file of .github/pnpm-js: any but the two above, or another text.
export function checkPnpmJs(file: string, source: string): string[] {
	return source === pnpmJs[file]
		? []
		: [
				`${file}: .github/pnpm-js may hold only package.json and package-lock.json, each with its reviewed text, which installs pnpm 11.28.6 alone`,
			];
}
// A name as the gate reads it without case, then in upper and lower case, which reads a long s as an
// s, as case-insensitive APFS is taken to.
export const caseFree = (name: string): string => anyCase(name).toUpperCase().toLowerCase();
// The problems with a checkout's tracked paths: one in a folder that caseFree reads as .github/pnpm-js
// but that is spelled otherwise, in either name, which a checkout on such a file system writes over
// the reviewed files when it sorts after them, as a long s or a dotless i does.
export function checkPnpmJsPaths(paths: readonly string[]): string[] {
	return paths
		.filter((file) => {
			const [top = "", folder = ""] = file.split("/");
			return (
				caseFree(top) === ".github" &&
				caseFree(folder) === "pnpm-js" &&
				`${top}/${folder}` !== ".github/pnpm-js"
			);
		})
		.map(
			(file) =>
				`${file}: .github/pnpm-js may be tracked in no other spelling, which a case-insensitive file system checks out over its reviewed files`,
		);
}
// The root .gitattributes, held to its reviewed text: an encoding, a filter or a line-end rule on a
// workflow would make its working copy differ from the committed text GitHub reads.
const gitattributes = [
	"* text=auto eol=lf",
	"",
	"*.eml -text",
	"spec/vectors/** -text",
	"spikes/*/vectors/** -text",
	"security/** -text",
	"spikes/**/fixtures/** -text",
	"",
	"*.bat eol=crlf",
	"*.cmd eol=crlf",
	"",
	...[
		"7z",
		"bin",
		"dll",
		"dylib",
		"exe",
		"gif",
		"gpg",
		"gz",
		"icns",
		"ico",
		"jar",
		"jpeg",
		"jpg",
		"kbx",
		"node",
		"pdf",
		"png",
		"sig",
		"so",
		"sqlite",
		"tgz",
		"ttf",
		"wasm",
		"webp",
		"whl",
		"woff",
		"woff2",
		"xz",
		"zip",
	].map((extension) => `*.${extension} binary`),
	"",
].join("\n");
// Whether a tracked path is a .gitattributes: its name read through caseFree, as a checkout on a file
// system that folds case, the long s with it, reads it.
export const gitattributesFile = (file: string): boolean =>
	caseFree(file.slice(file.lastIndexOf("/") + 1)) === ".gitattributes";
// The problems with a tracked .gitattributes, by any spelling gitattributesFile reads as its name: the
// root one with another text, and one at the root by another spelling or in a folder caseFree reads
// as .github, or below it, which a checkout on a system that folds case reads too, so its rules reach
// the workflows; one elsewhere reaches none.
export function checkGitattributes(file: string, source: string): string[] {
	if (file === ".gitattributes") {
		return source === gitattributes
			? []
			: [
					".gitattributes must hold its reviewed text, which gives no workflow an encoding, filter or line-end rule that its working copy would read differently from its committed text",
				];
	}
	return !file.includes("/") || caseFree(file.slice(0, file.indexOf("/"))) === ".github"
		? [
				`${file}: no other .gitattributes may sit at the root or in .github, whose rules would reach the workflows`,
			]
		: [];
}
const dockerWarmUp: YamlMap = {
	shell: "pwsh",
	"timeout-minutes": 2,
	run: [
		"Start-Service -Name docker -ErrorAction Stop",
		"(Get-Service -Name docker).WaitForStatus('Running', [TimeSpan]::FromSeconds(60))",
		"$dockerOs = docker version --format '{{.Server.Os}}'",
		"if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
		"if ($dockerOs -notin @('windows', 'linux')) { throw 'Docker engine did not report its platform' }",
		'Write-Output "Docker engine platform: $dockerOs"',
		"",
	].join("\n"),
};
const linuxPackages: YamlMap = {
	if: "matrix.tauriLinux || matrix.apt != ''",
	env: { TAURI: `\${{ matrix.tauriLinux }}`, PACKAGES: `\${{ matrix.apt }}` },
	run: [
		'if [ "$TAURI" = true ]; then',
		'  PACKAGES="libwebkit2gtk-4.1-dev libgtk-3-dev libxdo-dev libayatana-appindicator3-dev librsvg2-dev xvfb xauth $PACKAGES"',
		"fi",
		"sudo apt-get update",
		"# shellcheck disable=SC2086",
		"sudo apt-get install --yes --no-install-recommends $PACKAGES",
		"",
	].join("\n"),
};
const dockerInfo: YamlMap = {
	if: "matrix.docker",
	run: "docker info --format 'Docker {{.ServerVersion}}, {{.OSType}}/{{.Architecture}}'\n",
};
const fetchNodes: YamlMap = {
	run: [
		"versions=$DRAFTYAK_NODES",
		`if [ "$versions" = both ]; then versions='minimum bundled'; fi`,
		"for version in $versions; do",
		'  node tools/fetch-node/fetch-node.mjs --version "$version" --print-path',
		"done",
		"",
	].join("\n"),
};
const bindingTests: YamlMap = {
	"working-directory": "apps/hub",
	run: [
		'node "$GITHUB_WORKSPACE/node_modules/vitest/vitest.mjs" run \\',
		"  test/model/send-approval-binding.test.ts \\",
		"  --mode test --config vitest.config.ts --no-file-parallelism \\",
		"  --maxWorkers=1 --reporter=default \\",
		"  --exclude '**/*siwc*/**' --exclude '**/*siwc*' \\",
		"  --exclude '**/*dynamic-agent*' --exclude '**/*dynamic_agent*'",
		"",
	].join("\n"),
};
// The steps after the gate whose words expand, or that start another listed shell, each read whole: by
// its workflow, its jobs and the step exactly, name aside, with what bounds every value it expands, so
// that none names a program or reaches a shell again. Any other form of one is read as any other step.
const expandingSteps: readonly {
	readonly file: string;
	readonly jobs: readonly string[];
	readonly step: YamlMap;
	readonly reason: string;
}[] = [
	{
		file: ".github/workflows/ci.yml",
		jobs: [
			"windows",
			"windows-tests",
			"windows-gate-tests",
			"windows-hub-tests",
			"windows-hub-mail-tests",
			"reserved-windows",
		],
		step: dockerWarmUp,
		reason:
			"$dockerOs holds docker's own report of its engine's platform and $LASTEXITCODE docker's exit code, and the step only compares, prints and exits with them",
	},
	{
		file: ".github/workflows/spikes.yml",
		jobs: ["run"],
		step: linuxPackages,
		reason:
			"$TAURI is only compared, and $PACKAGES reaches only apt-get install, as package names that the plan job's spikes-run.ts --plan checks against a Debian package name's characters, so apt-get gets no option, path or shell text",
	},
	{
		file: ".github/workflows/spikes.yml",
		jobs: ["run"],
		step: dockerInfo,
		reason:
			"the braces are docker's own template for the line it prints, in single quotes, which bash hands docker info as written, and the comma between them is outside every brace pair, so no shell reading the text again expands it",
	},
	{
		file: ".github/workflows/spikes.yml",
		jobs: ["run"],
		step: fetchNodes,
		reason:
			"$DRAFTYAK_NODES, split into $versions, reaches only fetch-node.mjs's --version, in double quotes, after node by its own name",
	},
	{
		file: ".github/workflows/security.yml",
		jobs: ["approval-binding"],
		step: bindingTests,
		reason:
			"$GITHUB_WORKSPACE is the runner's own path to the checkout, naming the installed vitest that node runs, and the globs are vitest's exclusions in single quotes, which bash hands it as written",
	},
];
// Whether a step of `job` in `file` is one of those, exactly.
const expandsAsReviewed = (file: string, job: string, step: YamlMap): boolean =>
	expandingSteps.some(
		(entry) =>
			entry.file === file &&
			entry.jobs.includes(job) &&
			isDeepStrictEqual(unnamed(step), entry.step),
	);
const spikesCommands: Readonly<Record<string, readonly YamlMap[]>> = {
	plan: [
		{ run: gate },
		{
			id: "plan",
			env: {
				RUN_SPIKES: `\${{ inputs.spikes }}`,
				RUN_OS: `\${{ inputs.os }}`,
				RUN_NODE: `\${{ inputs.node }}`,
				RUN_TESTS: `\${{ inputs.tests }}`,
			},
			run: "node tools/ci-checks/src/spikes-run.ts --plan",
		},
	],
	run: [
		{ run: gate },
		// Before pnpm/action-setup starts pnpm, and again as the last command before the install.
		{ run: preinstall },
		{ if: "runner.os == 'macOS' && runner.arch == 'X64'", run: intelMacPnpm },
		{ run: preinstall },
		{ run: install },
		{
			id: "heavy",
			env: {
				SPIKE: `\${{ matrix.spike }}`,
				XVFB: `\${{ matrix.tauriLinux }}`,
				TESTS: `\${{ matrix.tests }}`,
			},
			run: [
				'heavy=(pnpm --filter "./spikes/$SPIKE" --fail-if-no-match run test:heavy)',
				'read -r -a tests <<< "$TESTS"',
				`if [ "\${#tests[@]}" -gt 0 ]; then heavy+=(-- "\${tests[@]}"); fi`,
				`if [ "$XVFB" = true ]; then heavy=(xvfb-run --auto-servernum "\${heavy[@]}"); fi`,
				`"\${heavy[@]}"`,
				"",
			].join("\n"),
		},
	],
};

// A cargo-deny bump changes the version and its published SHA-256 here and in ci.yml together.
const cargoDenyDownload: YamlMap = {
	if: `${cratesSelected} || contains(fromJSON(needs.changes.outputs.areas), 'workflows')`,
	env: {
		DENY_VERSION: "0.20.2",
		DENY_SHA256: "9f12ed4c49936e09b48bf862b595cde2fe64fcbd9d74dfacac6131ca824c8d5f",
	},
	run: [
		'name="cargo-deny-$DENY_VERSION-x86_64-unknown-linux-musl"',
		'dir="$RUNNER_TEMP/cargo-deny"',
		'mkdir -p "$dir"',
		'url="https://github.com/EmbarkStudios/cargo-deny/releases/download/$DENY_VERSION/$name.tar.gz"',
		`curl --fail --silent --show-error --location --retry 3 --proto '=https' --tlsv1.2 --output "$dir/$name.tar.gz" "$url"`,
		'echo "$DENY_SHA256  $dir/$name.tar.gz" | sha256sum --check --strict',
		'tar -xzf "$dir/$name.tar.gz" -C "$dir" --strip-components=1 "$name/cargo-deny"',
		'"$dir/cargo-deny" --version',
		"",
	].join("\n"),
};
const rustChecks: readonly YamlMap[] = [
	{ if: cratesSelected, run: "cargo fetch --locked --manifest-path crates/Cargo.toml" },
	{
		if: cratesSelected,
		run: "sudo apt-get update && sudo apt-get install --yes --no-install-recommends libwebkit2gtk-4.1-dev libgtk-3-dev",
	},
	{
		id: "desktop-app",
		if: cratesSelected,
		env: { CARGO_NET_OFFLINE: "true" },
		run: 'DRAFTYAK_CARGO_DENY="$RUNNER_TEMP/cargo-deny/cargo-deny" node tools/verify/verify.ts --profile rust',
	},
];
ciCommands.full = [...(ciCommands.full ?? []), cargoDenyDownload, ...rustChecks];

const nativePlatforms = {
	full: { platform: "linux", architecture: "x64", runner: "ubuntu-24.04", minutes: 30 },
	windows: { platform: "win32", architecture: "x64", runner: "windows-2025", minutes: 90 },
	macos: { platform: "darwin", architecture: "arm64", runner: "macos-15", minutes: 30 },
} as const;
for (const [job, platform] of Object.entries(nativePlatforms)) {
	const conditional: YamlMap = { if: nativeSelected };
	const env = { NATIVE_PLATFORM: platform.platform, NATIVE_ARCHITECTURE: platform.architecture };
	const platformCheck: YamlMap = {
		...conditional,
		env,
		run: "node tools/ci-checks/src/native-transport.ts platform",
	};
	const execute: YamlMap = {
		id: "native",
		...conditional,
		env,
		run: "pnpm exec node tools/ci-checks/src/native-transport.ts run",
	};
	ciCommands[job] =
		job === "macos"
			? [
					platformCheck,
					{ run: preinstall },
					{ run: install },
					hubCrashTest,
					hubSupervisorTest,
					desktopAppTest,
					execute,
				]
			: [
					platformCheck,
					...(ciCommands[job] ?? []),
					...(job === "windows" ? [hubCrashTest, hubSupervisorTest, desktopAppTest] : []),
					execute,
				];
}
const prTitleCommands: readonly YamlMap[] = [
	{ run: gate },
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
];
// Each gated job's steps after its reserved gate, held whole, by workflow and job: the job runs there
// exactly its list, in order, each step equal to its entry but for its name. A job no list names, in
// these workflows or any other, runs nothing after its gate; an exact contract's job, which its
// contract holds whole, runs its own steps once the contract matched. ci.yml's and spikes.yml's lists
// slice each job's listed commands, in order, and put the steps the job runs between them in their
// places.
const heldSteps = (
	file: string,
	toolchain: string,
): Readonly<Record<string, readonly YamlMap[]>> => {
	const rustSetup = (inputs: YamlMap): YamlMap => ({
		uses: `dtolnay/rust-toolchain@${actionPins["dtolnay/rust-toolchain"]?.[0]}`,
		with: { toolchain, ...inputs, components: "clippy, rustfmt" },
	});
	const rustCache = (inputs: YamlMap): YamlMap => ({
		uses: `Swatinem/rust-cache@${actionPins["Swatinem/rust-cache"]?.[0]}`,
		with: { ...inputs, "save-if": onMainValue },
	});
	if (file === ".github/workflows/ci.yml") {
		const listed = (job: string, from: number, to?: number): readonly YamlMap[] =>
			(ciCommands[job] ?? []).slice(from, to);
		const turbo = turboRestore(`turbo-\${{ runner.os }}-\${{ github.job }}-`);
		const selected = "needs.changes.outputs.rust != ''";
		const rust = [
			{ ...rustSetup({}), if: selected },
			{ ...rustCache({ workspaces: `\${{ needs.changes.outputs.rust }}` }), if: selected },
		];
		const windowsTests = (job: string): readonly YamlMap[] => [
			sourceCapture,
			{ ...rustSetup({}), if: windowsRust },
			{ ...rustCache({ workspaces: "crates" }), if: nativeSelected },
			...listed(job, 0, 1),
			ciPnpm,
			turbo,
			...listed(job, 1, 2),
			dockerWarmUp,
			...listed(job, 2),
			turboSave,
		];
		return {
			changes: [sourceCapture, ...listed("changes", 0)],
			cheap: [
				sourceCapture,
				...listed("cheap", 0, 2),
				{ ...ciPnpm, if: nonDocs },
				{ ...turbo, if: nonDocs },
				...listed("cheap", 2),
				{ ...turboSave, if: `${onMain} && ${nonDocs} && steps.turbo.outputs.cache-hit != 'true'` },
			],
			full: [
				sourceCapture,
				...listed("full", 0, 2),
				ciPnpm,
				turbo,
				...rust,
				...listed("full", 2),
				turboSave,
			],
			"spike-run": [...listed("spike-run", 3, 7), ...rust, ...listed("spike-run", 7)],
			spikes: listed("spikes", 3),
			heavy: [...listed("heavy", 3, 6), turbo, ...rust, ...listed("heavy", 6), turboSave],
			windows: [
				sourceCapture,
				...listed("windows", 0, 1),
				{ ...rustSetup({}), if: windowsRust },
				{ ...rustCache({ workspaces: "crates" }), if: rustSelected },
				...listed("windows", 1, 2),
				ciPnpm,
				turbo,
				...listed("windows", 2, 3),
				dockerWarmUp,
				...listed("windows", 3),
				turboSave,
			],
			"windows-tests": windowsTests("windows-tests"),
			"windows-gate-tests": windowsTests("windows-gate-tests"),
			"windows-hub-tests": windowsTests("windows-hub-tests"),
			"windows-hub-mail-tests": windowsTests("windows-hub-mail-tests"),
			macos: [
				sourceCapture,
				...listed("macos", 0, 2),
				ciPnpm,
				{ ...rustSetup({}), if: rustSelected },
				{ ...rustCache({ workspaces: "crates" }), if: rustSelected },
				...listed("macos", 2),
			],
			reserved: [sourceCapture, ...listed("reserved", 0, 2), ciPnpm, ...listed("reserved", 2)],
			"reserved-windows": [
				sourceCapture,
				...listed("reserved-windows", 0, 1),
				ciPnpm,
				...listed("reserved-windows", 1, 2),
				dockerWarmUp,
				...listed("reserved-windows", 2),
			],
			"reserved-heavy": [...listed("reserved-heavy", 3, 5), ciPnpm, ...listed("reserved-heavy", 5)],
			required: [...listed("required", 0), ...(afterFailure[file]?.required ?? [])],
		};
	}
	if (file === ".github/workflows/spikes.yml") {
		const listed = (job: string, from: number, to?: number): readonly YamlMap[] =>
			(spikesCommands[job] ?? []).slice(from, to);
		const restore = `actions/cache/restore@${actionPins["actions/cache"]?.[0]}`;
		const save = `actions/cache/save@${actionPins["actions/cache"]?.[0]}`;
		const lockFiles = "hashFiles(format('spikes/{0}/**/runtime.lock.json', matrix.spike))";
		return {
			plan: listed("plan", 1),
			run: [
				...listed("run", 1, 2),
				{ ...ciPnpm, if: "runner.os != 'macOS' || runner.arch != 'X64'" },
				...listed("run", 2, 3),
				{
					id: "nodes",
					uses: restore,
					with: {
						path: ".cache/draftyak/node",
						key: `fetch-node-\${{ runner.os }}-\${{ runner.arch }}-\${{ hashFiles('tools/fetch-node/versions.json') }}`,
					},
				},
				{
					id: "pyodide",
					if: `${lockFiles} != ''`,
					uses: restore,
					with: {
						path: ".cache/draftyak/pyodide",
						key: `pyodide-\${{ runner.os }}-\${{ ${lockFiles} }}`,
					},
				},
				{ ...rustSetup({ targets: `\${{ matrix.rustTargets }}` }), if: "matrix.rust" },
				{
					...rustCache({
						key: `\${{ matrix.rustKey }}`,
						workspaces: `\${{ matrix.rustWorkspaces }}`,
					}),
					if: "matrix.rust",
				},
				{
					uses: `actions/setup-java@${actionPins["actions/setup-java"]?.[0]}`,
					if: "matrix.java",
					with: { distribution: "temurin", "java-version": "21" },
				},
				{
					if: "matrix.androidPackages != ''",
					uses: `android-actions/setup-android@${actionPins["android-actions/setup-android"]?.[0]}`,
					with: { "accept-android-sdk-licenses": true, packages: `\${{ matrix.androidPackages }}` },
				},
				linuxPackages,
				dockerInfo,
				...listed("run", 3, 5),
				fetchNodes,
				{
					if: `${onMain} && steps.nodes.outputs.cache-hit != 'true'`,
					uses: save,
					with: {
						path: ".cache/draftyak/node",
						key: `\${{ steps.nodes.outputs.cache-primary-key }}`,
					},
				},
				...listed("run", 5),
				{
					if: `${onMain} && steps.pyodide.outcome == 'success' && steps.pyodide.outputs.cache-hit != 'true'`,
					uses: save,
					with: {
						path: ".cache/draftyak/pyodide",
						key: `\${{ steps.pyodide.outputs.cache-primary-key }}`,
					},
				},
				...(afterFailure[file]?.run ?? []),
			],
		};
	}
	if (file === ".github/workflows/e2e.yml") {
		const browsers = `\${{ runner.temp }}/draftyak-playwright`;
		const installed: readonly YamlMap[] = [{ run: preinstall }, ciPnpm, { run: install }];
		const tests = (folder: string, projects: string): YamlMap => ({
			env: { PLAYWRIGHT_BROWSERS_PATH: folder },
			run: `pnpm --filter @draftyak/web test:e2e -- ${projects}`,
		});
		const fetched = (browser: string): readonly YamlMap[] => [
			...installed,
			{
				id: "playwright",
				uses: `actions/cache/restore@${actionPins["actions/cache"]?.[0]}`,
				with: {
					path: browsers,
					key: `playwright-\${{ runner.os }}-\${{ runner.arch }}-\${{ hashFiles('pnpm-lock.yaml') }}`,
				},
			},
			{
				env: { PLAYWRIGHT_BROWSERS_PATH: browsers },
				run: `node apps/web/e2e/install.ts ${browser}`,
			},
			{
				if: `${onMain} && steps.playwright.outputs.cache-hit != 'true'`,
				uses: `actions/cache/save@${actionPins["actions/cache"]?.[0]}`,
				with: { path: browsers, key: `\${{ steps.playwright.outputs.cache-primary-key }}` },
			},
			tests(browsers, `--project=${browser}`),
		];
		return {
			linux: [...installed, tests("/ms-playwright", "--project=chromium --project=webkit")],
			macos: fetched("webkit"),
			windows: fetched("chromium"),
		};
	}
	const base = `\${{ github.event.pull_request.base.sha }}`;
	const head = `\${{ github.event.pull_request.head.sha }}`;
	if (file === ".github/workflows/pr-title.yml") {
		return {
			"pr-title": [
				...prTitleCommands.slice(1),
				{
					env: {
						BASE_SHA: base,
						HEAD_SHA: head,
						BASE_REPO: `\${{ github.repository }}`,
						HEAD_REPO: `\${{ github.event.pull_request.head.repo.full_name }}`,
						BASE_REF: `\${{ github.event.pull_request.base.ref }}`,
						HEAD_REF: `\${{ github.event.pull_request.head.ref }}`,
					},
					run: "node tools/ci-checks/src/commit-identity.ts",
				},
			],
		};
	}
	if (file === ".github/workflows/dco.yml") {
		return {
			dco: [{ env: { BASE_SHA: base, HEAD_SHA: head }, run: "node tools/ci-checks/src/dco.ts" }],
		};
	}
	if (file === ".github/workflows/docs.yml") {
		// The build runs directly, since through Turbo a cached result could stand in for it.
		return {
			docs: [
				{ run: preinstall },
				ciPnpm,
				{ run: install },
				{ run: "pnpm --filter @draftyak/docs --fail-if-no-match run typecheck" },
				{ run: "pnpm --filter @draftyak/docs --fail-if-no-match run test" },
				{ run: "pnpm --filter @draftyak/docs --fail-if-no-match run build" },
				{ run: "pnpm --filter @draftyak/launch-checks --fail-if-no-match run docs" },
			],
		};
	}
	if (file === ".github/workflows/security.yml") {
		return {
			"approval-binding": [
				{ run: preinstall },
				ciPnpm,
				{ run: install },
				{ run: "pnpm build --filter=@draftyak/hub..." },
				bindingTests,
			],
		};
	}
	return {};
};
// Each gated job's checkout before its gate, its inputs held exactly as reviewed, by workflow and job;
// an exact contract holds its own. A job no table names takes persist-credentials: false alone.
const heldCheckouts = (file: string): Readonly<Record<string, YamlMap>> => {
	const tested = asMap(ciCheckout.with);
	const history = { "fetch-depth": 0, "persist-credentials": false };
	if (file === ".github/workflows/ci.yml") {
		return Object.fromEntries(
			Object.keys(ciControls).map((job) => [
				job,
				job === "changes" || job === "reserved" ? { "fetch-depth": 0, ...tested } : tested,
			]),
		);
	}
	if (file === ".github/workflows/spikes.yml") {
		return {
			plan: { "persist-credentials": false },
			run: { "fetch-depth": 2, "persist-credentials": false },
		};
	}
	if (file === ".github/workflows/e2e.yml") {
		return { linux: tested, macos: tested, windows: tested };
	}
	if (file === ".github/workflows/security.yml") return { "approval-binding": tested };
	if (file === ".github/workflows/pr-title.yml") return { "pr-title": history };
	if (file === ".github/workflows/dco.yml") return { dco: history };
	return {};
};

// Each ci.yml job's outputs, as reviewed: the classifier's for changes, none for the shards and the
// required job, and for every other job its source capture, with its completion or native result.
const ciOutputs = (job: string): YamlMap | undefined =>
	job === "changes"
		? ciChangesOutputs
		: job === "spike-run" || job === "required"
			? undefined
			: {
					source: `\${{ steps.source.outputs.source }}`,
					...(job === "spikes" ? { completed: `\${{ steps.collect.outputs.completed }}` } : {}),
					...(job === "heavy" ? { completed: `\${{ steps.complete.outputs.completed }}` } : {}),
					...(job in nativePlatforms
						? {
								"native-transport": `\${{ steps.native.outputs.native-transport }}`,
								"desktop-app": `\${{ steps.desktop-app.outcome }}`,
							}
						: {}),
				};
// Each ci.yml job's runner, as reviewed.
const ciRunners: Readonly<Record<string, string>> = {
	windows: "windows-2025",
	"windows-tests": "windows-2025",
	"windows-gate-tests": "windows-2025",
	"windows-hub-tests": "windows-2025",
	"windows-hub-mail-tests": "windows-2025",
	"reserved-windows": "windows-2025",
	macos: "macos-15",
};
// The GitHub-hosted runners the reviewed workflows run on, by label. Every gated job runs on one, tabled
// or not, since even its gate runs the checkout's code on that machine; spikes.yml's run job takes its
// matrix's os, which spikes-run.ts --plan checks against its own list of hosted labels.
const hostedRunners = new Set(["ubuntu-24.04", "windows-2025", "macos-15"]);
// Each gated job's job-level if, needs, continue-on-error, outputs, runs-on, concurrency, env and
// strategy, held exactly as reviewed, by workflow and job: a job skipped by its condition, or one marked
// continue-on-error, reports success, so a required check passes without its steps; an output set to a
// literal replaces what its step validated for the jobs that need it; another runner runs the job on
// another image; another run's group cancels that run or the one waiting there; another env value,
// which each step inherits, changes what they run and check; and a matrix hands each step its values
// and runs the job once for each, under other check names. A job reviewed without one stays without
// it, as does a job no table names, whose runner only the hosted labels hold, since it runs nothing
// after its gate; an exact contract holds its own.
const controlKeys = [
	"if",
	"needs",
	"continue-on-error",
	"outputs",
	"runs-on",
	"concurrency",
	"env",
	"strategy",
];
const heldControls = (file: string): Readonly<Record<string, YamlMap>> => {
	const linux = { "runs-on": "ubuntu-24.04" };
	if (file === ".github/workflows/ci.yml") {
		return Object.fromEntries(
			Object.entries(ciControls).map(([job, controls]) => {
				const outputs = ciOutputs(job);
				return [
					job,
					{
						...controls,
						...(outputs === undefined ? {} : { outputs }),
						"runs-on": ciRunners[job] ?? "ubuntu-24.04",
					},
				];
			}),
		);
	}
	if (file === ".github/workflows/spikes.yml") {
		return {
			plan: {
				...linux,
				outputs: {
					matrix: `\${{ steps.plan.outputs.matrix }}`,
					node: `\${{ steps.plan.outputs.node }}`,
				},
			},
			run: {
				needs: "plan",
				"runs-on": `\${{ matrix.os }}`,
				env: {
					DRAFTYAK_STRICT_SKIPS: "1",
					DRAFTYAK_NODES: `\${{ needs.plan.outputs.node }}`,
					DRAFTYAK_CACHE_DIR: `\${{ github.workspace }}/.cache/draftyak`,
				},
				strategy: spikesRunStrategy,
			},
		};
	}
	const ready = { if: "github.event_name != 'pull_request' || !github.event.pull_request.draft" };
	if (file === ".github/workflows/security.yml") {
		return { "approval-binding": { ...linux, ...ready } };
	}
	if (file === ".github/workflows/e2e.yml") {
		return {
			linux: { ...linux, ...ready },
			macos: { "runs-on": "macos-15", ...ready },
			windows: { "runs-on": "windows-2025", ...ready },
		};
	}
	if (file === ".github/workflows/pr-title.yml") return { "pr-title": linux };
	if (file === ".github/workflows/dco.yml") return { dco: linux };
	if (file === ".github/workflows/docs.yml") return { docs: linux };
	return {};
};

// Each job that runs no command, by workflow and job, held whole as reviewed: zizmor.yml's, whose two
// actions run no repository code. Any other job without the gate, a new one or one of a new workflow,
// has no entry, so it is refused: its env, a container or services could run code no gate checked.
const heldUngated: Readonly<Record<string, Readonly<Record<string, YamlMap>>>> = {
	".github/workflows/zizmor.yml": {
		zizmor: {
			"runs-on": "ubuntu-24.04",
			"timeout-minutes": 10,
			steps: [
				{
					uses: `actions/checkout@${actionPins["actions/checkout"]?.[0]}`,
					with: { "persist-credentials": false },
				},
				{
					uses: `zizmorcore/zizmor-action@${actionPins["zizmorcore/zizmor-action"]?.[0]}`,
					with: {
						inputs: ".github",
						version: "1.31.1",
						"online-audits": true,
						"advanced-security": false,
					},
				},
			],
		},
	},
};
// And each such workflow's keys but its jobs, held whole as reviewed: a pull request that changes
// .github runs zizmor.yml as its head has it, so another concurrency could take a group another run
// uses, as nightly.yml's or main's CI run's, and cancel that run, and another on could run it elsewhere.
const heldUngatedWorkflows: Readonly<Record<string, YamlMap>> = {
	".github/workflows/zizmor.yml": {
		name: "zizmor",
		on: {
			pull_request: { paths: [".github/**"] },
			push: { branches: ["main"], paths: [".github/**"] },
			schedule: [{ cron: "17 6 * * 1" }],
		},
		permissions: { contents: "read" },
		concurrency: {
			group: `zizmor-\${{ github.event.pull_request.number || github.ref }}`,
			"cancel-in-progress": `\${{ github.event_name == 'pull_request' }}`,
		},
		env: { DO_NOT_TRACK: "1", TURBO_TELEMETRY_DISABLED: "1" },
	},
};

const readOnly = (permissions: Yaml | undefined): boolean => {
	const map = asMap(permissions);
	return Object.keys(map).join() === "contents" && map.contents === "read";
};

const nativeStoreFile = ".github/workflows/native-store.yml";
// The receipt-only upload exception requires the complete trusted execution contract.
const nativeStoreContract: Yaml = {
	name: "Native macOS store",
	on: {
		workflow_dispatch: {
			inputs: {
				pr: { description: "Open owner PR into m2", required: true, type: "string" },
				head: {
					description: "Exact current PR head (40 lowercase hex characters)",
					required: true,
					type: "string",
				},
			},
		},
	},
	permissions: { contents: "read" },
	env: { DO_NOT_TRACK: "1", TURBO_TELEMETRY_DISABLED: "1" },
	defaults: { run: { shell: "bash" } },
	jobs: {
		"native-store": {
			if: `\${{ github.event_name == 'workflow_dispatch' && github.repository == 'draftyak/draftyak' && github.actor == 'nicksavov' && github.triggering_actor == 'nicksavov' && github.ref == 'refs/heads/m0' }}`,
			"runs-on": "macos-15",
			"timeout-minutes": 15,
			steps: [
				{
					name: "Check out trusted controls",
					uses: `actions/checkout@${actionPins["actions/checkout"]?.[0]}`,
					with: { ref: `\${{ github.sha }}`, "persist-credentials": false },
				},
				{
					name: "Set up Node",
					uses: `actions/setup-node@${actionPins["actions/setup-node"]?.[0]}`,
					with: pinnedNode,
				},
				{ name: "Reserved paths and execution inputs", run: gate },
				{ name: "Pre-install script check", run: preinstall },
				{
					name: "Admit the exact owner PR head",
					id: "source",
					env: { NATIVE_STORE_PR: `\${{ inputs.pr }}`, NATIVE_STORE_HEAD: `\${{ inputs.head }}` },
					run: "node tools/ci-checks/src/native-store.ts admit",
				},
				{
					name: "Check out admitted source",
					uses: `actions/checkout@${actionPins["actions/checkout"]?.[0]}`,
					with: {
						repository: "draftyak/draftyak",
						ref: `\${{ steps.source.outputs.head }}`,
						path: "source",
						"persist-credentials": false,
					},
				},
				{
					name: "Verify the source checkout",
					env: {
						NATIVE_STORE_PR: `\${{ steps.source.outputs.pr }}`,
						NATIVE_STORE_HEAD: `\${{ steps.source.outputs.head }}`,
					},
					run: "node tools/ci-checks/src/native-store.ts verify-source",
				},
				// The trusted gate and pre-install check on the admitted source, from this checkout.
				{ name: "Reserved paths and execution inputs of the source", run: sourceGate },
				{ name: "Pre-install script check of the source", run: sourcePreinstall },
				{
					name: "Set up pnpm",
					uses: `pnpm/action-setup@${actionPins["pnpm/action-setup"]?.[0]}`,
				},
				{
					name: "Install locked source dependencies",
					"working-directory": "source",
					run: "pnpm install --frozen-lockfile",
				},
				{
					name: "Run and verify the native store case",
					id: "native",
					env: {
						NATIVE_STORE_PR: `\${{ steps.source.outputs.pr }}`,
						NATIVE_STORE_HEAD: `\${{ steps.source.outputs.head }}`,
					},
					run: "node tools/ci-checks/src/native-store.ts run",
				},
				{
					name: "Upload the verified native receipt",
					if: `\${{ success() && steps.native.outputs.receipt == 'ready' }}`,
					uses: `actions/upload-artifact@${actionPins["actions/upload-artifact"]?.[0]}`,
					with: {
						name: `native-store-receipt-\${{ github.run_id }}-\${{ github.run_attempt }}`,
						path: `\${{ runner.temp }}/native-store-receipt.json`,
						"if-no-files-found": "error",
						"retention-days": 1,
					},
				},
			],
		},
	},
};

const nightlyFile = ".github/workflows/nightly.yml";
// The nightly approval binding run checks m2 out at source/ after the gate and the pre-install check
// on its own commit, and checks it there with that commit's gate and pre-install check before pnpm
// starts.
const nightlyContract: Yaml = {
	name: "nightly",
	on: { schedule: [{ cron: "0 3 * * *" }], workflow_dispatch: null },
	permissions: { contents: "read" },
	concurrency: { group: "approval-binding-nightly-m2", "cancel-in-progress": false },
	env: {
		CI: "true",
		DO_NOT_TRACK: "1",
		TURBO_TELEMETRY_DISABLED: "1",
		DRAFTYAK_STRICT_SKIPS: "1",
		DRAFTYAK_APPROVAL_BINDING_RUNS: "10000",
	},
	defaults: { run: { shell: "bash" } },
	jobs: {
		"approval-binding": {
			name: "Approval statement binding (10000 runs per channel)",
			"runs-on": "ubuntu-24.04",
			"timeout-minutes": 30,
			steps: [
				{ name: "Check out trusted controls", ...ciCheckout },
				ciNode,
				{ name: "Reserved paths and execution inputs", run: gate },
				{ name: "Pre-install script check", run: preinstall },
				{
					name: "Check out m2",
					uses: `actions/checkout@${actionPins["actions/checkout"]?.[0]}`,
					with: { "persist-credentials": false, ref: "m2", path: "source" },
				},
				{ name: "Node version pin of m2", run: sourceNodePin },
				{ name: "Reserved paths and execution inputs of m2", run: sourceGate },
				{ name: "Pre-install script check of m2", run: sourcePreinstall },
				ciPnpm,
				{ "working-directory": "source", run: install },
				{ "working-directory": "source", run: "pnpm build --filter=@draftyak/hub..." },
				{
					name: "Check approval statement binding",
					"working-directory": "source/apps/hub",
					run: [
						'node "$GITHUB_WORKSPACE/source/node_modules/vitest/vitest.mjs" run \\',
						"  test/model/send-approval-binding.test.ts \\",
						"  --mode test --config vitest.config.ts --no-file-parallelism \\",
						"  --maxWorkers=1 --reporter=default \\",
						"  --exclude '**/*siwc*/**' --exclude '**/*siwc*' \\",
						"  --exclude '**/*dynamic-agent*' --exclude '**/*dynamic_agent*'",
						"",
					].join("\n"),
				},
			],
		},
	},
};

const releaseFile = ".github/workflows/release.yml";
// The release candidate run, started by an owner-approved m10-rc-* tag: the same steps on the three
// desktop systems, each after the gate and the pre-install check. It restores no cache and uploads
// nothing.
const releaseJob = (
	name: string,
	runner: string,
	platform: string,
	architecture: string,
	rustToolchain: string,
): YamlMap => ({
	name,
	"runs-on": runner,
	"timeout-minutes": 30,
	env: {
		NATIVE_PLATFORM: platform,
		NATIVE_ARCHITECTURE: architecture,
		DRAFTYAK_CACHE_DIR: `\${{ github.workspace }}/.cache/draftyak`,
	},
	steps: [
		{
			uses: `actions/checkout@${actionPins["actions/checkout"]?.[0]}`,
			with: { "persist-credentials": false },
		},
		ciNode,
		{ name: "Reserved paths and execution inputs", run: gate },
		{
			name: "Require this job's platform",
			run: "node tools/ci-checks/src/native-transport.ts platform",
		},
		{ name: "Pre-install script check", run: preinstall },
		{ uses: `pnpm/action-setup@${actionPins["pnpm/action-setup"]?.[0]}` },
		{
			uses: `dtolnay/rust-toolchain@${actionPins["dtolnay/rust-toolchain"]?.[0]}`,
			with: { toolchain: rustToolchain, components: "clippy, rustfmt" },
		},
		{ run: install },
		{ run: "pnpm build" },
		{
			name: "Fetch the crates that the guard compiles offline",
			run: "cargo fetch --locked --manifest-path crates/Cargo.toml",
		},
		{
			name: "Fetch the bundled Node that the guard authenticates",
			id: "node",
			run: [
				'binary="$(node tools/fetch-node/fetch-node.mjs --version bundled --print-path)"',
				`echo "cache=\${binary%[!a-z0-9.-]*[!a-z0-9.-]*}" >> "$GITHUB_OUTPUT"`,
				"",
			].join("\n"),
		},
		{
			name: "Load the native module and the CLI on the packaged Node",
			id: "bundle-hub",
			run: releaseSuite("bundle-hub", "exec vitest run --mode heavy --maxWorkers=1"),
		},
		{ name: "Run the release guard", ...releaseAfterFailure[0] },
		{ name: "Install the npm archive offline", ...releaseAfterFailure[1] },
		{ name: "Summarize the results", ...releaseAfterFailure[2] },
	],
});
const releaseContract = (rustToolchain: string): Yaml => ({
	name: "release",
	on: { push: { tags: ["m10-rc-*"] } },
	permissions: { contents: "read" },
	env: { DO_NOT_TRACK: "1", TURBO_TELEMETRY_DISABLED: "1", DRAFTYAK_STRICT_SKIPS: "1" },
	defaults: { run: { shell: "bash" } },
	jobs: {
		windows: releaseJob("Windows x64", "windows-2025", "win32", "x64", rustToolchain),
		macos: releaseJob("macOS arm64", "macos-15", "darwin", "arm64", rustToolchain),
		ubuntu: releaseJob("Ubuntu 24.04 x64", "ubuntu-24.04", "linux", "x64", rustToolchain),
	},
});

const labelsFile = ".github/workflows/labels.yml";
// The sole write-permission exception pins the whole execution context, including every step.
// A one-line condition retains the parser's refusal of folded and multiline scalars.
const labelsContract: Yaml = {
	name: "Sync approved labels",
	on: { workflow_dispatch: null },
	permissions: { contents: "read" },
	env: { DO_NOT_TRACK: "1", TURBO_TELEMETRY_DISABLED: "1" },
	jobs: {
		"sync-labels": {
			if: `\${{ github.event_name == 'workflow_dispatch' && github.repository == 'draftyak/draftyak' && github.actor == 'nicksavov' && github.triggering_actor == 'nicksavov' && github.ref == 'refs/heads/m11' }}`,
			permissions: { contents: "read", issues: "write" },
			"runs-on": "ubuntu-24.04",
			steps: [
				{
					name: "Check out source",
					uses: `actions/checkout@${actionPins["actions/checkout"]?.[0]}`,
					with: { ref: `\${{ github.sha }}`, "persist-credentials": false },
				},
				{
					name: "Set up Node",
					uses: `actions/setup-node@${actionPins["actions/setup-node"]?.[0]}`,
					with: pinnedNode,
				},
				{ name: "Reserved paths and execution inputs", run: gate },
				{ name: "Pre-install script check", run: preinstall },
				{
					name: "Set up pnpm",
					uses: `pnpm/action-setup@${actionPins["pnpm/action-setup"]?.[0]}`,
				},
				{ name: "Install locked dependencies", run: "pnpm install --frozen-lockfile" },
				{
					name: "Validate metadata",
					run: "pnpm --filter @draftyak/launch-checks --fail-if-no-match metadata",
				},
				{
					name: "Validate issue drafts and labels",
					// Without `run`, pnpm starts its own `issues` command, which fails with --filter.
					run: "pnpm --filter @draftyak/launch-checks --fail-if-no-match run issues",
				},
				{
					name: "Synchronize approved labels",
					id: "sync-approved-labels",
					env: { GH_TOKEN: `\${{ github.token }}` },
					run: "node tools/launch-checks/src/issues-cli.ts --sync-labels",
				},
			],
		},
	},
};

// Problems in one workflow file, as `file:line: message`.
export function checkWorkflow(file: string, source: string, rustToolchain: string): string[] {
	let doc: YamlDocument;
	try {
		doc = parseYaml(source);
	} catch (error) {
		return [`${file}: ${error instanceof Error ? error.message : String(error)}`];
	}
	const problems: string[] = [];
	const held = heldSteps(file, rustToolchain);
	const report = (prefix: YamlPath, message: string): void => {
		const scalar = doc.scalars.find((s) => prefix.every((part, at) => s.path[at] === part));
		problems.push(`${file}${scalar ? `:${scalar.line}` : ""}: ${message}`);
	};
	const checkCommands = (job: string, definition: YamlMap, commands: readonly YamlMap[]): void => {
		const steps = asList(definition.steps).map(asMap);
		let previous = -1;
		// A command listed more than once must appear exactly that often, its nth listing matching its
		// nth step; an action is listed by its uses and its id.
		const listed: YamlMap[] = [];
		for (const expected of commands) {
			const kind = typeof expected.run === "string" ? "run" : "uses";
			const same = (other: YamlMap): boolean =>
				other[kind] === expected[kind] && (kind === "run" || other.id === expected.id);
			const nth = listed.filter(same).length;
			listed.push(expected);
			const wanted = commands.filter(same).length;
			const matches = steps.flatMap((step, index) => (same(step) ? [index] : []));
			const index = matches[nth] ?? -1;
			const step = unnamed(steps[index] ?? {});
			const duplicateId =
				typeof expected.id === "string" &&
				steps.filter((step) => step.id === expected.id).length !== 1;
			if (
				matches.length !== wanted ||
				index <= previous ||
				duplicateId ||
				!isDeepStrictEqual(step, expected)
			) {
				report(
					["jobs", job, "steps"],
					`must preserve ${job} command and its execution controls: ${expected[kind]}`,
				);
			}
			previous = index;
		}
	};
	// Before the gate, only checkout, setup-node and the given reviewed steps; the gate step itself
	// bare, and no checkout after it, except the one source checkout of an exact native or nightly
	// contract, which its own gate and pre-install check read with --root, and no git command that
	// changes the working tree.
	const gateFirst = (
		job: string,
		definition: YamlMap,
		start: readonly YamlMap[],
		sourceCheckout = false,
	): void => {
		const steps = asList(definition.steps).map(asMap);
		const at = steps.findIndex((step) =>
			isAction(step)
				? !beforeGate.has(actionOf(step))
				: !start.some((reviewed) => isDeepStrictEqual(unnamed(step), reviewed)),
		);
		const first = steps[at];
		if (first?.run !== gate) {
			const allowed =
				start.length === 0
					? "checkout and setup-node"
					: "checkout, setup-node and its reviewed start steps";
			report(
				["jobs", job, "steps"],
				`${job} must run the reserved gate (${gate}) first; only ${allowed} may come before it`,
			);
			return;
		}
		if (!only(first, ["name", "run"])) {
			report(
				["jobs", job, "steps", at],
				`${job}'s reserved gate step may set only its name and run, with no if, env or continue-on-error`,
			);
		}
		for (const [index, step] of steps.slice(0, at).entries()) {
			if (isAction(step) && !plainBeforeGate(step)) {
				report(
					["jobs", job, "steps", index],
					`${job}'s checkout and setup-node before the reserved gate may set only their name, uses and with, and setup-node only node-version: ${reviewedNode}`,
				);
			}
		}
		// The gate lists the one checkout at the root: another, say into an ignored folder, it never sees.
		const early = steps.slice(0, at).filter((step) => actionOf(step) === "actions/checkout");
		const elsewhere = (step: YamlMap): boolean =>
			Object.keys(asMap(step.with)).some((key) =>
				["path", "repository"].includes(key.toLowerCase()),
			);
		if (early.length > 1 || early.some(elsewhere)) {
			report(
				["jobs", job, "steps"],
				`${job} may check out only once before the reserved gate, at the root and with no path or repository`,
			);
		}
		// And with exactly its reviewed inputs: another ref tests another commit's tree, and a deeper
		// fetch, submodules, lfs files or a tree not cleaned bring files no reviewed step expects.
		const inputs = heldCheckouts(file)[job] ?? { "persist-credentials": false };
		for (const [index, step] of steps.slice(0, at).entries()) {
			if (
				!contract &&
				actionOf(step) === "actions/checkout" &&
				!isDeepStrictEqual(step.with, inputs)
			) {
				report(
					["jobs", job, "steps", index],
					`${job}'s checkout before the reserved gate must take exactly its reviewed inputs: no ref, fetch-depth, submodules, clean, lfs or other input added, changed or left out`,
				);
			}
		}
		const later = steps.slice(at + 1).filter((step) => actionOf(step) === "actions/checkout");
		const reviewed =
			sourceCheckout && later.length === 1 && asMap(later[0]?.with).path === "source";
		if (later.length > 0 && !reviewed) {
			report(["jobs", job, "steps"], `${job} must not check out again after the reserved gate`);
		}
		// After it, the job's reviewed list whole, whatever a step's words: each step equal to its entry
		// in its place, name aside, and none added or left out.
		const list = contract ? steps.slice(at + 1).map(unnamed) : (held[job] ?? []);
		const after = steps.slice(at + 1);
		const differs = after.findIndex(
			(step, offset) => !isDeepStrictEqual(unnamed(step), list[offset]),
		);
		if (differs >= 0 || after.length !== list.length) {
			report(
				["jobs", job, "steps", ...(differs >= 0 ? [at + 1 + differs] : [])],
				`${job} must run after the reserved gate exactly its reviewed list of steps, each as reviewed in its place but for its name: no step added, left out, moved or changed`,
			);
		}
		// The job's and the workflow's env, and the job's matrix, reach each of its steps.
		const inheritedFiles =
			namesGithubFiles(definition.env) ||
			namesGithubFiles(definition.strategy) ||
			namesGithubFiles(asMap(doc.value).env);
		const inheritedValues = [
			...textsOf(definition.env),
			...textsOf(definition.strategy),
			...textsOf(asMap(doc.value).env),
		];
		// After it, git only as a read, in a step that gives it no environment or folder, and no gh: no
		// gh command was read to show it leaves the tree. Each rule reads the step as every shell it
		// may run in would.
		for (const [offset, step] of steps.slice(at + 1).entries()) {
			const commands = readings(step, definition, asMap(doc.value));
			const words = commands.flatMap((command) => toolWords(command));
			// Every tool word but gh's and a package manager's runs git.
			const git = words.filter((word) => !word.manager && word.tool !== "gh");
			const where = ["jobs", job, "steps", at + 1 + offset];
			if (git.some((word) => !gitRead(word))) {
				report(
					where,
					`${job} must not change its working tree with git after the reserved gate: git may only run diff, log, show or status there, after --work-tree, --namespace, --attr-source or --shallow-file with a plain value, and only plain words after it`,
				);
			}
			// A working folder may be a tracked one laid out as a repository, which git takes as its git
			// dir, config included, or hold a git.cmd, which cmd runs in place of git.
			if (git.length > 0 && step["working-directory"] !== undefined) {
				report(
					where,
					`${job} must not run git in a working folder of its own after the reserved gate: a step that runs git there may set no working-directory`,
				);
			}
			// git takes its config, its git dir and the programs a read may run from its environment as
			// it takes them from -c and --git-dir.
			if (
				git.length > 0 &&
				(step.env !== undefined || commands.some((command) => setsEnvironment.test(command)))
			) {
				report(
					where,
					`${job} must not set an environment for git after the reserved gate: a step that runs git there may set no env and assign no variable`,
				);
			}
			// Any other command there, run first, may give git a variable, or a folder, by a form no list
			// holds: read HOME, for HOME in, cd.
			if (
				git.length > 0 &&
				commands.some((command) =>
					commandsOf(command).some((part) => part.trim() !== "" && !gitFirst.test(part)),
				)
			) {
				report(
					where,
					`${job} must run nothing but git in a step that runs git after the reserved gate: each line, and each part of one after &&, starts with git`,
				);
			}
			if (words.some((word) => word.tool === "gh")) {
				report(
					where,
					`${job} must not run gh after the reserved gate: no gh subcommand is reviewed`,
				);
			}
			if (shellsOf(step, definition, asMap(doc.value)).includes("cmd") && commands.some(holdsRem)) {
				report(
					where,
					`${job} must not run REM in a cmd step after the reserved gate: cmd goes on to the next line at a REM line's caret only in REM's first argument`,
				);
			}
			if (commands.some((command) => settingNames.test(command))) {
				report(
					where,
					`${job} must not set pnpm's or npm's settings, turbo's env mode or its root turbo.json after the reserved gate: no step may name pnpm_config_*, npm_config_*, TURBO_ENV_MODE or TURBO_ROOT_TURBO_JSON`,
				);
			}
			if (commands.some((command) => turboOptions.test(command))) {
				report(
					where,
					`${job} must not give turbo --env-mode or --root-turbo-json after the reserved gate`,
				);
			}
			// Windows gives a file an 8.3 name, as YARN-4~1.CJS for a yarn release, which no reading here
			// knows.
			if (commands.some((command) => /~\d/.test(command))) {
				report(
					where,
					`${job} must not name a file by a short name after the reserved gate: no word may hold a ~ before a digit, as Windows' 8.3 names do`,
				);
			}
			// A command whose name the shell builds may run any program, by a name no reading here holds.
			if (
				step.run !== install &&
				step.run !== intelMacPnpm &&
				!isReviewed(job, step) &&
				commandWords(step, definition, asMap(doc.value)).some(builtName)
			) {
				report(
					where,
					`${job} must not run a command by a name the shell builds after the reserved gate: a command's word may hold no glob, expansion, brace, tilde, parenthesis or backtick, but a variable naming a folder before a plain name`,
				);
			}
			// Or by one it builds as another command's argument: eval, bash -c and trap read their text
			// again, env, nice, xargs, find -exec and pnpm exec run their arguments, and so do iex and
			// Start-Process, so no word expands there but in a step the policy reads whole.
			const shells = shellsOf(step, definition, asMap(doc.value));
			if (
				step.run !== install &&
				step.run !== intelMacPnpm &&
				!isReviewed(job, step) &&
				!expandsAsReviewed(file, job, step) &&
				shells.some((shell) => commands.some((text) => expands(shell, text)))
			) {
				report(
					where,
					`${job} must not expand a word after the reserved gate, in any quoting, but in a step the policy reads whole: no $, backtick, glob or brace in bash or sh, no $, @, parenthesis, bracket, brace, glob or string operator in PowerShell, and no %, !, glob or brace in cmd`,
				);
			}
			// The rules below read every bash or sh step but its job's reviewed ones, the table's entries
			// included, since their reasons bound only what they expand.
			const shellText =
				(shells.includes("bash") || shells.includes("sh")) && !isReviewed(job, step);
			// Or by a value bash evaluates as arithmetic, a step's env value or the workflow's name, which
			// GitHub hands every step, among them.
			if (shellText && commands.some((text) => arithmetic.test(text))) {
				report(
					where,
					`${job} must not evaluate arithmetic after the reserved gate, but in a reviewed step: bash and sh read a variable's value there as an expression, whose subscript runs a command, so no ((, let, or declare, typeset or local given -i or -n`,
				);
			}
			// Or by an earlier line its history runs again, joined or changed, with no word that names it.
			if (shellText && commands.some((text) => historyRead.test(text))) {
				report(
					where,
					`${job} must not turn on or read the shell's history after the reserved gate, but in a reviewed step: its ! expansion and fc run earlier lines again as commands, so no set -H, history, histexpand or fc`,
				);
			}
			// Or by an alias's text, read in place of its name, with the next line when it ends in a
			// backslash, which no reading here joins.
			if (shellText && commands.some((text) => aliasSet.test(text))) {
				report(
					where,
					`${job} must not define an alias after the reserved gate, but in a reviewed step: bash and sh read an alias's text again in place of its name, so no alias or BASH_ALIASES`,
				);
			}
			// Or by PS4's value, which set -x expands as it traces, a value the step reads among them.
			if (shellText && commands.some((text) => traceText.test(text))) {
				report(
					where,
					`${job} must not set PS4 after the reserved gate, but in a reviewed step: bash and sh expand its value before each line set -x traces, so a value read into it runs as a command`,
				);
			}
			// Or by text it hands another listed shell, which reads it with that shell's expansions:
			// pwsh -c, powershell -c, cmd /c, bash -c and sh -c read their text again as their own.
			if (
				step.run !== install &&
				step.run !== intelMacPnpm &&
				!isReviewed(job, step) &&
				!expandsAsReviewed(file, job, step) &&
				commands.some((text) =>
					[...text.matchAll(shellName)].some(
						([, name = ""]) => !shells.includes(name.toLowerCase()),
					),
				)
			) {
				report(
					where,
					`${job} must not start another listed shell after the reserved gate, but in a step the policy reads whole: a step names bash, sh, pwsh, powershell or cmd, by any path or case and with or without .exe, only as its own shell`,
				);
			}
			// The Intel macOS step puts a folder that the tracked .github/pnpm-js lockfile fills first on
			// PATH, so after it git's bare name may run a program of that folder.
			const pathSet = steps
				.slice(0, at + 1 + offset)
				.some((earlier) => earlier.run === intelMacPnpm);
			if (pathSet && git.some((word) => !/^["']?\/usr\/bin\/$/.test(word.path))) {
				report(
					where,
					`${job} must run git only as /usr/bin/git after the reviewed Intel macOS pnpm step, which puts its own folder first on PATH`,
				);
			}
			// A variable or a PATH entry one step writes reaches every later step, git's reads included,
			// as a step's own env would: through GITHUB_ENV or GITHUB_PATH, or the workflow commands
			// that set them, which ACTIONS_ALLOW_UNSECURE_COMMANDS turns back on, and through the
			// files they name, which an expression or an env value may hand a step under another name.
			const values = [...textsOf(step.env), ...inheritedValues];
			const filesNamed = namesGithubFiles(step) || inheritedFiles;
			const valuesNamed = values.some((value) => runnerFiles.test(value));
			if (
				filesNamed ||
				valuesNamed ||
				(step.run !== intelMacPnpm &&
					(commands.some((command) => runnerFiles.test(command)) ||
						Object.keys(asMap(step.env)).some(
							(name) => name.toUpperCase() === "ACTIONS_ALLOW_UNSECURE_COMMANDS",
						)))
			) {
				report(
					where,
					`${job} must not set a later step's environment or PATH after the reserved gate: only the reviewed Intel macOS pnpm step may name GITHUB_ENV, GITHUB_PATH, ::set-env or ::add-path, and no step the runner's file commands or the github context's env or path`,
				);
			}
			// Or by a name or a path the shell builds over the folder those files are in.
			if ([...commands, ...values].some(tempPath)) {
				report(
					where,
					`${job} must not build a name or a path over the runner's temp folder after the reserved gate: no \${!...}, the folder only as RUNNER_TEMP/<plain name> and never as _temp, and GITHUB_OUTPUT, GITHUB_STATE and GITHUB_STEP_SUMMARY only whole`,
				);
			}
			// Or by a copy of a variable that names one of them, which a later word may trim to their
			// folder.
			if (
				[...commands, ...values].some((text) => fileVariable.test(text.replace(fileTarget, "")))
			) {
				report(
					where,
					`${job} may name GITHUB_OUTPUT, GITHUB_STATE and GITHUB_STEP_SUMMARY after the reserved gate only as a redirection's whole target or as process.env.<name>, given whole as an argument`,
				);
			}
			// Or by a working folder there, which no rule reads with the step's words.
			const folder = step["working-directory"];
			if (folder !== undefined && !(typeof folder === "string" && checkoutFolder.test(folder))) {
				report(
					where,
					`${job}'s steps after the reserved gate may set working-directory only to a folder below the checkout, by a relative path of plain names`,
				);
			}
		}
		// A later setup-node would run the later steps on another Node than the gate's.
		for (const [offset, step] of steps.slice(at + 1).entries()) {
			if (actionOf(step) === "actions/setup-node") {
				report(
					["jobs", job, "steps", at + 1 + offset],
					`${job} may set up Node only before the reserved gate`,
				);
			}
		}
		// A later step that runs after a failure would run after a refused gate or check too.
		const late = afterFailure[file]?.[job] ?? [];
		for (const [offset, step] of steps.slice(at + 1).entries()) {
			if (
				!onSuccessOnly(step.if) &&
				!late.some((allowed) => isDeepStrictEqual(unnamed(step), allowed))
			) {
				report(
					["jobs", job, "steps", at + 1 + offset],
					`${job}'s steps after the reserved gate may not use always(), failure() or cancelled(), or success() other than first before &&, except its reviewed ones`,
				);
			}
		}
	};
	const workflow = asMap(doc.value);
	for (const key of Object.keys(workflow).filter((key) => !WORKFLOW_KEYS.has(key))) {
		report([key], `a workflow may hold only ${inWords([...WORKFLOW_KEYS])}, each spelled so`);
	}
	for (const key of ["name", "run-name"]) {
		if (Object.hasOwn(workflow, key) && typeof workflow[key] !== "string") {
			report([key], `a workflow's ${key} must be a string`);
		}
	}
	const reviewedLabels = file === labelsFile && isDeepStrictEqual(doc.value, labelsContract);
	if (file === labelsFile && !reviewedLabels) {
		report([], "labels.yml must exactly match the reviewed owner-only labels contract");
	}
	const reviewedNativeStore =
		file === nativeStoreFile && isDeepStrictEqual(doc.value, nativeStoreContract);
	if (file === nativeStoreFile && !reviewedNativeStore) {
		report([], "native-store.yml must exactly match the trusted native receipt contract");
	}
	const reviewedNativeSupervisor =
		file === nativeSupervisorWorkflowFile &&
		isDeepStrictEqual(doc.value, nativeSupervisorWorkflowContract(actionPins));
	if (file === nativeSupervisorWorkflowFile && !reviewedNativeSupervisor) {
		report([], "native-supervisor.yml must exactly match the trusted native supervisor contract");
	}
	const reviewedNightly = file === nightlyFile && isDeepStrictEqual(doc.value, nightlyContract);
	if (file === nightlyFile && !reviewedNightly) {
		report([], "nightly.yml must exactly match the reviewed nightly approval binding contract");
	}
	const reviewedRelease =
		file === releaseFile && isDeepStrictEqual(doc.value, releaseContract(rustToolchain));
	if (file === releaseFile && !reviewedRelease) {
		report([], "release.yml must exactly match the reviewed release candidate contract");
	}
	// The one job of each exact native contract, which checks out the admitted source at source/
	// after its gate and checks it there with --root before pnpm starts, and the nightly run's,
	// which checks out m2 there.
	const admittedSource = (job: string): boolean =>
		(reviewedNativeStore && job === "native-store") ||
		(reviewedNativeSupervisor && job === "native-supervisor") ||
		(reviewedNightly && job === "approval-binding");
	const ci = file === ".github/workflows/ci.yml";
	const spikes = file === ".github/workflows/spikes.yml";
	// The steps the policy pins for a job, each read as the reviewed whole it is: ci.yml's gate,
	// source capture and listed commands, and its full job's browser cache, which later milestones'
	// full jobs keep, spikes.yml's gate, start steps and commands, pr-title.yml's commands, the
	// reviewed steps that may run after a failure, and every step of an exact contract that matched.
	const contract =
		reviewedLabels ||
		reviewedNativeStore ||
		reviewedNativeSupervisor ||
		reviewedNightly ||
		reviewedRelease;
	const reviewedSteps = (job: string): readonly YamlMap[] => {
		if (contract) {
			return asList(asMap(asMap(workflow.jobs)[job]).steps).map((step) => unnamed(asMap(step)));
		}
		const pinned = ci
			? [
					{ run: gate },
					sourceCapture,
					...(ciCommands[job] ?? []),
					...(job === "full" ? [browserCache, browserSave] : []),
				]
			: spikes
				? [{ run: gate }, ...(job === "run" ? spikesStart : []), ...(spikesCommands[job] ?? [])]
				: file === ".github/workflows/pr-title.yml" && job === "pr-title"
					? prTitleCommands
					: [];
		return [...pinned, ...(afterFailure[file]?.[job] ?? [])];
	};
	const isReviewed = (job: string, step: YamlMap): boolean =>
		reviewedSteps(job).some((pinned) => isDeepStrictEqual(unnamed(step), pinned));
	if (ci) {
		const checkFailurePolicy = (value: Yaml, at: YamlPath): void => {
			if (Array.isArray(value)) {
				for (const [index, entry] of value.entries()) checkFailurePolicy(entry, [...at, index]);
			} else if (isMap(value)) {
				for (const [key, entry] of Object.entries(value)) {
					const child = [...at, key];
					if (key === "continue-on-error") {
						report(child, "ci.yml must not contain continue-on-error");
					}
					checkFailurePolicy(entry, child);
				}
			}
		};
		checkFailurePolicy(doc.value, []);
	}

	if (!readOnly(workflow.permissions)) {
		report(["permissions"], "top-level permissions must be exactly `contents: read`");
	}
	const env = asMap(workflow.env);
	if (telemetryOff.some((name) => String(env[name]) !== "1")) {
		report(["env"], "env must set DO_NOT_TRACK and TURBO_TELEMETRY_DISABLED to '1'");
	}

	const on = workflow.on;
	const events =
		typeof on === "string" ? [on] : Array.isArray(on) ? on.map(String) : Object.keys(asMap(on));
	for (const event of forbiddenEvents.filter((name) => events.includes(name))) {
		report(["on", event], `${event} is not allowed`);
	}
	const requiredTypes = requiredPrTypes[file];
	if (requiredTypes) {
		const trigger = asMap(asMap(on).pull_request);
		const types = asList(trigger.types);
		if (
			Object.keys(trigger).join() !== "types" ||
			types.length !== requiredTypes.length ||
			!requiredTypes.every((type) => types.includes(type))
		) {
			report(
				["on", "pull_request"],
				"must preserve required PR events without path/branch filters",
			);
		}
	}
	if (events.includes("push")) {
		const push = asMap(asMap(on).push);
		const branches = asList(push.branches);
		const hasTags = Object.hasOwn(push, "tags");
		const m10Tags =
			hasTags &&
			(file === ".github/workflows/release.yml" || file === ".github/workflows/mobile.yml") &&
			Array.isArray(push.tags) &&
			push.tags.length === 1 &&
			push.tags[0] === "m10-rc-*";
		const filters = Object.keys(push).filter(
			(key) => !["branches", "paths", "paths-ignore", "tags"].includes(key),
		);
		if (
			filters.length > 0 ||
			(hasTags && !m10Tags) ||
			(branches.length === 0 && (Object.hasOwn(push, "branches") || !m10Tags)) ||
			branches.some((b) => !pushBranches.has(String(b)))
		) {
			report(
				["on", "push"],
				"push may only run on the branches main or spikes-run/**, or the single m10-rc-* tag pattern in release.yml or mobile.yml",
			);
		}
	}
	if (ci) {
		if (!isDeepStrictEqual(workflow.defaults, { run: { shell: "bash" } })) {
			report(["defaults"], "must preserve the CI execution shell");
		}
		if (!isDeepStrictEqual(asMap(asMap(workflow.jobs).changes).outputs, ciChangesOutputs)) {
			report(["jobs", "changes", "outputs"], "must preserve classifier job output mappings");
		}
		for (const [job, controls] of Object.entries(ciControls)) {
			const definition = asMap(asMap(workflow.jobs)[job]);
			const actual = Object.fromEntries(
				Object.entries(definition).filter(
					([key]) =>
						["if", "needs", "strategy", "env"].includes(key) || Object.hasOwn(controls, key),
				),
			);
			const allowed = [
				"name",
				"runs-on",
				"timeout-minutes",
				"outputs",
				"steps",
				...Object.keys(controls),
			];
			if (
				!isMap(asMap(workflow.jobs)[job]) ||
				!isDeepStrictEqual(actual, controls) ||
				Object.keys(definition).some((key) => !allowed.includes(key))
			) {
				report(["jobs", job], `must preserve ${job} job execution controls`);
			}
			if (job === "spike-run" && definition.outputs !== undefined)
				report(
					["jobs", job, "outputs"],
					"spike-run completion must come from its validated receipt",
				);
			if (job !== "required" && job !== "changes" && job !== "spike-run") {
				if (!isDeepStrictEqual(definition.outputs, ciOutputs(job)))
					report(["jobs", job, "outputs"], "must preserve source and native completion outputs");
			}
			// Every job starts with the gate, required too, since it runs after every other job even
			// when another job's gate refused the tree; every other job then captures its source. The
			// shard, collector, ordinary-heavy and reserved heavy jobs list the gate after their checkout
			// and setup-node.
			const ownStart = ["spike-run", "spikes", "heavy", "reserved-heavy"].includes(job);
			checkCommands(job, definition, [
				...(ownStart ? [] : [{ run: gate }]),
				...(ownStart || job === "required" ? [] : [sourceCapture]),
				...(ciCommands[job] ?? []),
			]);
			if (ownStart) {
				const budget = job === "spikes" ? 5 : 30;
				if (definition["runs-on"] !== "ubuntu-24.04" || definition["timeout-minutes"] !== budget)
					report(["jobs", job], "must preserve the standard shard runner and time budget");
			}
			if (job === "cheap" && definition["timeout-minutes"] !== 90)
				report(["jobs", job], "must preserve its time budget");
			if (job === "spike-run" || job === "heavy") {
				const steps = asList(definition.steps).map(asMap);
				const rustAt = steps.findIndex((step) => actionOf(step) === "dtolnay/rust-toolchain");
				const cacheAt = steps.findIndex((step) => actionOf(step) === "Swatinem/rust-cache");
				const nodeAt = steps.findIndex((step) => step.uses === ciNode.uses);
				const installAt = steps.findIndex((step) => step.run === "pnpm install --frozen-lockfile");
				const withoutName = (step: YamlMap | undefined): YamlMap =>
					Object.fromEntries(Object.entries(step ?? {}).filter(([key]) => key !== "name"));
				if (
					steps.filter((step) => actionOf(step) === "dtolnay/rust-toolchain").length !== 1 ||
					steps.filter((step) => actionOf(step) === "Swatinem/rust-cache").length !== 1 ||
					rustAt <= nodeAt ||
					cacheAt <= rustAt ||
					cacheAt >= installAt ||
					!isDeepStrictEqual(withoutName(steps[rustAt]), {
						uses: `dtolnay/rust-toolchain@${actionPins["dtolnay/rust-toolchain"]?.[0]}`,
						if: "needs.changes.outputs.rust != ''",
						with: { toolchain: rustToolchain, components: "clippy, rustfmt" },
					}) ||
					!isDeepStrictEqual(withoutName(steps[cacheAt]), {
						uses: `Swatinem/rust-cache@${actionPins["Swatinem/rust-cache"]?.[0]}`,
						if: "needs.changes.outputs.rust != ''",
						with: { workspaces: `\${{ needs.changes.outputs.rust }}`, "save-if": onMainValue },
					})
				)
					report(
						["jobs", job, "steps"],
						"must preserve selected Rust setup and cache before install",
					);
			}
			if (job in nativePlatforms || windowsTestJobs.has(job)) {
				const platform = windowsTestJobs.has(job)
					? nativePlatforms.windows
					: nativePlatforms[job as keyof typeof nativePlatforms];
				const budget = windowsTestJobs.get(job) ?? platform.minutes;
				if (definition["runs-on"] !== platform.runner || definition["timeout-minutes"] !== budget)
					report(["jobs", job], "must preserve the native runner and time budget");
				const rustSteps = asList(definition.steps)
					.map(asMap)
					.filter((step) => actionOf(step) === "dtolnay/rust-toolchain");
				const expectedRust: YamlMap = {
					uses: `dtolnay/rust-toolchain@${actionPins["dtolnay/rust-toolchain"]?.[0]}`,
					...(job === "full"
						? { if: "needs.changes.outputs.rust != ''" }
						: job === "windows" || windowsTestJobs.has(job)
							? { if: windowsRust }
							: { if: rustSelected }),
					with: { toolchain: rustToolchain, components: "clippy, rustfmt" },
				};
				if (rustSteps.length !== 1 || !isDeepStrictEqual(rustSteps[0], expectedRust))
					report(["jobs", job, "steps"], "must preserve the pinned native Rust setup");
				if (windowsTestJobs.has(job)) {
					const steps = asList(definition.steps).map(asMap);
					const rustAt = steps.findIndex((step) => actionOf(step) === "dtolnay/rust-toolchain");
					const installAt = steps.findIndex((step) => step.run === install);
					if (rustAt < 0 || installAt < 0 || rustAt >= installAt)
						report(["jobs", job, "steps"], "must preserve Windows test Rust setup before install");
				}
				if (job === "macos" || job === "windows") {
					const caches = asList(definition.steps)
						.map(asMap)
						.filter((step) => actionOf(step) === "Swatinem/rust-cache");
					if (caches.length !== 1 || caches[0]?.if !== rustSelected)
						report(["jobs", job, "steps"], "must preserve the selected native Rust cache");
				}
				for (const step of asList(definition.steps).map(asMap)) {
					const ordinaryCondition = Object.hasOwn(asMap(step.env), "SPIKES")
						? "needs.changes.outputs.spikes != '' || needs.changes.outputs.ordinary-heavy != ''"
						: "needs.changes.outputs.ordinary-heavy != ''";
					if (
						job === "full" &&
						String(step.run).includes("tools/verify/turbo.ts run test:heavy") &&
						Object.hasOwn(asMap(step.env), "HEAVY") &&
						(asMap(step.env).HEAVY !== `\${{ needs.changes.outputs.ordinary-heavy }}` ||
							step.if !== ordinaryCondition)
					)
						report(
							["jobs", job, "steps"],
							"ordinary heavy suites must exclude the dedicated native selector",
						);
				}
			}
		}
		// The full job may hold the browser cache that later milestones' full jobs keep only as the heavy
		// job holds it: after the one step whose output names the cache's path, and before the install
		// that uses it, each exactly as the heavy job pins it.
		const heavyPins = (step: YamlMap | undefined): boolean =>
			(ciCommands.heavy ?? []).some((pinned) => isDeepStrictEqual(unnamed(step ?? {}), pinned));
		for (const job of ["spike-run", "heavy", "full"]) {
			const steps = asList(asMap(asMap(workflow.jobs)[job]).steps).map(asMap);
			const caches = steps.flatMap((step, index) => (step.id === "browser-cache" ? [index] : []));
			if (job === "full" && caches.length === 0) continue;
			const cacheAt = caches[0] ?? -1;
			const cache = Object.fromEntries(
				Object.entries(steps[cacheAt] ?? {}).filter(([key]) => key !== "name"),
			);
			const planAt = steps.findIndex((step) => step.id === "browser-setup");
			const installAt = steps.findIndex(
				(step) => step.run === "node tools/ci-checks/src/browser-setup.ts install",
			);
			// As in the heavy job, the step that names the path comes after the install.
			const pinned =
				job !== "full" ||
				(steps.filter((step) => step.id === "browser-setup").length === 1 &&
					planAt > steps.findIndex((step) => step.run === install) &&
					heavyPins(steps[planAt]) &&
					heavyPins(steps[installAt]));
			if (
				caches.length !== 1 ||
				!isDeepStrictEqual(cache, browserCache) ||
				cacheAt <= planAt ||
				cacheAt >= installAt ||
				!pinned
			) {
				report(
					["jobs", job, "steps"],
					"must preserve the selected browser cache between its plan and install",
				);
			}
		}
	}
	if (spikes) {
		// A shell that isn't bash would skip the gate as surely as removing it.
		if (!isDeepStrictEqual(workflow.defaults, bashDefaults)) {
			report(["defaults"], "must preserve the spikes execution shell");
		}
		for (const [job, commands] of Object.entries(spikesCommands)) {
			checkCommands(job, asMap(asMap(workflow.jobs)[job]), commands);
		}
		// The run job's matrix, whose values its rust cache restores into, comes from the pinned plan.
		const run = asMap(asMap(workflow.jobs).run);
		if (run.needs !== "plan" || !isDeepStrictEqual(run.strategy, spikesRunStrategy)) {
			report(["jobs", "run"], "must preserve the run job's matrix from its pinned plan");
		}
	}
	if (file === ".github/workflows/pr-title.yml") {
		if (workflow.defaults !== undefined) {
			report(["defaults"], "pr-title.yml must not define workflow execution defaults");
		}
		checkCommands("pr-title", asMap(asMap(workflow.jobs)["pr-title"]), prTitleCommands);
		// Its one job is a protected check: another job, which it may need, could skip it.
		for (const job of Object.keys(asMap(workflow.jobs)).filter((id) => id !== "pr-title")) {
			report(["jobs", job], "pr-title.yml may hold only its pr-title job");
		}
	}
	// Every job that runs a command, or an action that may run a tool in the checkout, starts with the
	// gate, in any workflow; a job of inert actions alone, such as zizmor's, runs no repository code.
	const gated = Object.entries(asMap(workflow.jobs))
		.map(([job, definition]) => [job, asMap(definition)] as const)
		.filter(([, definition]) =>
			asList(definition.steps).some((step) => startsCommand(asMap(step))),
		);
	const contractOn: Readonly<Record<string, Yaml | undefined>> = {
		[nativeStoreFile]: asMap(nativeStoreContract).on,
		[nativeSupervisorWorkflowFile]: nativeSupervisorWorkflowContract(actionPins).on,
		[nightlyFile]: asMap(nightlyContract).on,
		[releaseFile]: asMap(releaseContract(rustToolchain)).on,
		[labelsFile]: asMap(labelsContract).on,
	};
	if (
		gated.length > 0 &&
		!isDeepStrictEqual(
			workflow.on,
			Object.hasOwn(reviewedOn, file) ? reviewedOn[file] : contractOn[file],
		)
	) {
		report(
			["on"],
			"on must stay exactly as reviewed in a workflow whose jobs run the gate: no event, type, paths, branches or branches-ignore added, changed or left out",
		);
	}
	if (
		gated.length > 0 &&
		!contract &&
		!isDeepStrictEqual(workflow.concurrency, reviewedConcurrency[file])
	) {
		report(
			["concurrency"],
			"concurrency must stay exactly as reviewed in a workflow whose jobs run the gate: no group or cancel-in-progress added, changed or left out",
		);
	}
	for (const key of ["name", "run-name"]) {
		if (
			gated.length > 0 &&
			!contract &&
			!isDeepStrictEqual(workflow[key], reviewedTitles[file]?.[key])
		) {
			report(
				[key],
				`${key} must stay exactly as reviewed in a workflow whose jobs run the gate, as GitHub runs none of its jobs if it refuses the file's ${key}`,
			);
		}
	}
	if (
		gated.length > 0 &&
		Object.hasOwn(workflow, "defaults") &&
		!isDeepStrictEqual(workflow.defaults, bashDefaults)
	) {
		report(
			["defaults"],
			"workflow defaults may set only the bash shell, since each reserved gate step inherits them",
		);
	}
	for (const [job, definition] of gated) {
		if (Object.hasOwn(definition, "defaults")) {
			report(
				["jobs", job, "defaults"],
				`${job} must not set defaults, since its reserved gate step inherits them`,
			);
		}
		gateFirst(job, definition, spikes && job === "run" ? spikesStart : [], admittedSource(job));
		const reviewedControls = heldControls(file)[job];
		const controls = (map: YamlMap): YamlMap =>
			Object.fromEntries(
				Object.entries(map).filter(
					([key]) =>
						controlKeys.includes(key) && (reviewedControls !== undefined || key !== "runs-on"),
				),
			);
		if (!contract && !isDeepStrictEqual(controls(definition), controls(reviewedControls ?? {}))) {
			report(
				["jobs", job],
				`${job} must keep its job-level if, needs, continue-on-error, outputs, runs-on, concurrency, env and strategy exactly as reviewed: a job reviewed without one stays without it`,
			);
		}
		const runner = definition["runs-on"];
		if (
			!(typeof runner === "string" && hostedRunners.has(runner)) &&
			!(spikes && job === "run" && runner === `\${{ matrix.os }}`)
		) {
			report(
				Object.hasOwn(definition, "runs-on") ? ["jobs", job, "runs-on"] : ["jobs", job],
				`${job} must run on a reviewed GitHub-hosted runner, named by its label alone: ubuntu-24.04, windows-2025 or macos-15, or in spikes.yml's run job its matrix's os; no self-hosted runner, group, list, expression or other label`,
			);
		}
	}
	// Each gate step inherits its workflow's env, its job's env and its job container's, and so does
	// each step of a job that runs no gate, which a loader's preload, git's config or PATH there makes
	// run code no gate checked. So in every workflow the workflow env holds only the telemetry switches
	// and the workflow's reviewed names, and every job's env only its reviewed names, with no container but
	// the reviewed one; and a job that runs no gate is held whole as reviewed.
	const preloads = (value: Yaml | undefined): boolean =>
		Object.keys(asMap(value)).some((name) => preloadEnv.includes(name.toUpperCase()));
	const workflowEnv = [...telemetryOff, ...(reviewedWorkflowEnv[file] ?? [])];
	const noPreload =
		"may not set NODE_OPTIONS, NODE_PATH, BASH_ENV or ENV, which make Node or bash load a file before a step's command";
	if (gated.length === 0 && preloads(workflow.env)) report(["env"], `env ${noPreload}`);
	if (
		Object.hasOwn(workflow, "env") &&
		(!isMap(workflow.env) ||
			Object.keys(asMap(workflow.env)).some((name) => !workflowEnv.includes(name)))
	) {
		report(
			["env"],
			`env may hold only ${inWords(workflowEnv)}, since ${gated.length > 0 ? "each reserved gate step" : "each step of its jobs"} inherits it`,
		);
	}
	if (gated.length > 0 && !contract && !isDeepStrictEqual(workflow.env, reviewedEnvValues(file))) {
		report(
			["env"],
			"env must hold exactly its reviewed values in a workflow whose jobs run the gate, since each of its steps inherits them: no value changed, and no name added or left out",
		);
	}
	const gatedIds = new Set(gated.map(([job]) => job));
	for (const [job, definition] of Object.entries(asMap(workflow.jobs))) {
		const jobMap = asMap(definition);
		const gatedJob = gatedIds.has(job);
		const inherits = gatedJob
			? "its reserved gate step inherits it"
			: "each of its steps inherits it";
		if (!gatedJob && preloads(jobMap.env))
			report(["jobs", job, "env"], `${job}'s env ${noPreload}`);
		if (!gatedJob && !isDeepStrictEqual(definition, heldUngated[file]?.[job])) {
			report(
				["jobs", job],
				`${job} runs no command, so it must stay exactly as reviewed: a job without the gate may only be one the policy holds whole, unchanged, as zizmor.yml's`,
			);
		}
		const reviewed = reviewedJobEnv[file]?.[job] ?? [];
		if (
			Object.hasOwn(jobMap, "env") &&
			(!isMap(jobMap.env) ||
				Object.keys(asMap(jobMap.env)).some((name) => !reviewed.includes(name)))
		) {
			report(
				["jobs", job, "env"],
				reviewed.length === 0
					? `${job} must not set env, since ${inherits}`
					: `${job}'s env may hold only ${inWords(reviewed)}, since ${inherits}`,
			);
		}
		const container = reviewedContainers[file]?.[job];
		if (container !== undefined) {
			if (!isDeepStrictEqual(jobMap.container, container)) {
				report(
					Object.hasOwn(jobMap, "container") ? ["jobs", job, "container"] : ["jobs", job],
					`${job} must run in its container exactly as reviewed: no other image or options, no key added, and none left out`,
				);
			}
		} else if (Object.hasOwn(jobMap, "container")) {
			report(
				["jobs", job, "container"],
				`${job} must not run in a container, whose env and options ${gatedJob ? "its reserved gate step" : "each of its steps"} would inherit`,
			);
		}
	}
	// The opt-in flag only on the reviewed proof steps, each unchanged in its own job: in no other
	// step, job setting or workflow setting, as a name or in any text.
	const flagOnly =
		"DRAFTYAK_RESERVED_TESTS may appear only on the reviewed reserved proof steps, unchanged";
	const without = (map: YamlMap, key: string): YamlMap =>
		Object.fromEntries(Object.entries(map).filter(([name]) => name !== key));
	if (namesFlag(without(workflow, "jobs"))) report([], flagOnly);
	const ungatedWorkflow = heldUngatedWorkflows[file];
	if (
		ungatedWorkflow !== undefined &&
		!isDeepStrictEqual(without(workflow, "jobs"), ungatedWorkflow)
	) {
		report(
			[],
			"a workflow whose jobs the policy holds whole keeps every other key exactly as reviewed, as zizmor.yml's: no name, on, permissions, concurrency or env added, changed or left out",
		);
	}
	const reviewedCommands: Readonly<Record<string, readonly YamlMap[]>> = ci
		? ciCommands
		: spikes
			? spikesCommands
			: {};
	for (const [job, definition] of Object.entries(asMap(workflow.jobs))) {
		const jobMap = asMap(definition);
		if (namesFlag(without(jobMap, "steps"))) report(["jobs", job], flagOnly);
		const flagged = (reviewedCommands[job] ?? []).filter(namesFlag);
		for (const [index, step] of asList(jobMap.steps).map(asMap).entries()) {
			const own = unnamed(step);
			// Read too as each shell that drops a continuation reads the step's command, so a name split
			// there is the flag's, and as the names its quotes and escapes spell.
			const run = own.run;
			const forms =
				typeof run === "string"
					? spelledToo([run, ...droppedForms(run)]).map((form) => ({ ...own, run: form }))
					: [];
			if (
				[own, ...forms].some(namesFlag) &&
				!flagged.some((reviewed) => isDeepStrictEqual(own, reviewed))
			) {
				report(["jobs", job, "steps", index], flagOnly);
			}
		}
	}

	for (const scalar of doc.scalars) {
		if (scalar.path.at(-1) !== "uses") continue;
		const uses = parseUses(scalar.value);
		const action = uses?.action ?? "";
		const pin = Object.hasOwn(actionPins, action) ? actionPins[action] : undefined;
		const where = `${file}:${scalar.line}`;
		if (!uses || !/^[0-9a-f]{40}$/.test(uses.ref)) {
			problems.push(`${where}: uses must be owner/repo@<40-hex SHA> # <version>`);
		} else if (!pin) problems.push(`${where}: ${action} is not in the pinned actions table`);
		else if (uses.path !== "" && !SUB_ACTIONS.has(action + uses.path)) {
			problems.push(
				`${where}: uses may name a path in an action's repository only as actions/cache/restore or actions/cache/save`,
			);
		} else if (uses.ref !== pin[0] || scalar.comment !== pin[1]) {
			problems.push(`${where}: ${action} must be @${pin[0]} # ${pin[1]}`);
		}
	}

	for (const [job, definition] of Object.entries(asMap(workflow.jobs))) {
		const jobMap = asMap(definition);
		const name = jobMap.name ?? job;
		if (
			typeof name !== "string" ||
			(name.includes("${{") &&
				!computedNames.some(
					([owner, id, reviewed]) => file === owner && job === id && name === reviewed,
				))
		) {
			report(["jobs", job, "name"], "unreviewed computed job name");
		}
		// A check is reported by its job's name, else its id; a ruleset may require either job's. Each is
		// read in any case.
		for (const [protectedName, owner, id] of [
			["required", ".github/workflows/ci.yml", "required"],
			["pr-title", ".github/workflows/pr-title.yml", "pr-title"],
			["dco", ".github/workflows/dco.yml", "dco"],
		] as const) {
			if (
				[String(name), job].some((text) => text.toLowerCase().includes(protectedName)) &&
				(file !== owner || job !== id)
			) {
				report(["jobs", job, "name"], "protected check name belongs to its required workflow job");
			}
		}
		// toLowerCase() leaves a letter outside ASCII, such as a dotless i (U+0131), as it is where
		// toUpperCase() makes it I, so a ruleset that folds case so could read such a name or id as a
		// protected one.
		if (gated.length > 0 && [String(name), job].some((text) => outsideAscii.test(text))) {
			report(
				["jobs", job, "name"],
				`${job}'s name and id may hold no letter outside ASCII in a workflow whose jobs run the gate, since a ruleset may fold its case into a protected check's name`,
			);
		}
		if (
			Object.hasOwn(jobMap, "permissions") &&
			!readOnly(jobMap.permissions) &&
			!(reviewedLabels && job === "sync-labels")
		) {
			report(["jobs", job, "permissions"], "job permissions may only be `contents: read`");
		}
		// A reusable workflow's steps aren't in this file, so no rule here reads them.
		if (Object.hasOwn(jobMap, "uses")) {
			report(["jobs", job, "uses"], `${job} must not call a reusable workflow`);
		}
		if (Object.keys(jobMap).some((key) => !JOB_KEYS.has(key))) {
			report(["jobs", job], `${job} may hold only ${inWords([...JOB_KEYS])}`);
		}
		const steps = asList(jobMap.steps).map(asMap);
		const gateAt = steps.findIndex((step) => step.run === gate);
		for (const [index, step] of steps.entries()) {
			const at = ["jobs", job, "steps", index];
			if (
				gatedIds.has(job) &&
				step.shell !== undefined &&
				!(typeof step.shell === "string" && SHELLS.has(step.shell))
			) {
				report(
					[...at, "shell"],
					`${job}'s step shell must be bash, sh, pwsh, powershell or cmd, exactly`,
				);
			}
			if (file === ".github/workflows/ci.yml" && String(step.run).includes("test:heavy")) {
				const selected = (ciCommands[job] ?? []).find((command) =>
					String(command.run).includes("test:heavy"),
				);
				if (
					!["spike-run", "heavy"].includes(job) ||
					!isDeepStrictEqual(
						Object.fromEntries(Object.entries(step).filter(([key]) => key !== "name")),
						selected,
					)
				)
					report(at, "test:heavy must preserve the selected shard or ordinary-heavy command");
			}
			const action = actionOf(step);
			const inputs = asMap(step.with);
			const persist = inputs["persist-credentials"];
			if (action === "actions/checkout" && persist !== false && persist !== "false") {
				report(at, "actions/checkout needs persist-credentials: false");
			}
			if (action === "dtolnay/rust-toolchain" && String(inputs.toolchain) !== rustToolchain) {
				report(at, `dtolnay/rust-toolchain needs toolchain: ${rustToolchain}`);
			}
			// A cache or download may bring files the gate and the pre-install check never saw, so only
			// into its reviewed folders, unless the step is one the policy pins.
			if (
				gatedIds.has(job) &&
				cacheActions.has(action) &&
				!isReviewed(job, step) &&
				!cacheInputs(step, file, job)
			) {
				// Named by its repository, or as a reviewed sub-action, never by a path the step gives.
				const named = SUB_ACTIONS.has(usesName(step)) ? usesName(step) : action;
				report(at, `${job}'s ${named} may restore or download only into its reviewed paths`);
			}
			// A cache saves only on main's runs: a pull request's run restores what main saved, and its own
			// writes reach no later run.
			const saves =
				usesName(step) === "actions/cache" ||
				(usesName(step) === "actions/cache/save" && !savesOnMain(step.if)) ||
				(action === "Swatinem/rust-cache" && inputs["save-if"] !== onMainValue) ||
				(action === "pnpm/action-setup" &&
					Object.entries(inputs).some(
						([key, value]) =>
							key.toLowerCase() === "cache" && value !== false && value !== onMainValue,
					));
			if (saves) {
				report(
					at,
					`${job}'s ${usesName(step)} may save a cache only on main's runs, as ${onMain} says, so a pull request's run can't seed what a later run restores`,
				);
			}
			const toolchainForm = toolchainInputs[action];
			if (
				gatedIds.has(job) &&
				toolchainForm !== undefined &&
				(!isDeepStrictEqual(step.with, toolchainForm) || Object.hasOwn(step, "env"))
			) {
				report(
					at,
					`${job}'s ${action} may set only its reviewed inputs, with no env: ${Object.entries(
						toolchainForm,
					)
						.map(([key, value]) => `${key}: ${String(value)}`)
						.join(", ")}`,
				);
			}
			// Every setup-node, in any job, takes the reviewed Node as a literal and nothing else.
			if (action === "actions/setup-node" && !isDeepStrictEqual(step.with, pinnedNode)) {
				report(
					at,
					`${job}'s setup-node must take node-version: ${reviewedNode} alone, the reviewed literal .node-version holds too: no node-version-file, other version, expression or other input`,
				);
			}
			// GitHub takes a step's uses only as a string, and the pin check reads only one.
			if (Array.isArray(step.uses) || isMap(step.uses)) {
				report([...at, "uses"], "uses must be owner/repo@<40-hex SHA> # <version>");
			}
			const uploads = String(inputs.path ?? "")
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean);
			const receipt =
				ci &&
				job === "required" &&
				uploads.length === 1 &&
				uploads[0] === `\${{ runner.temp }}/ci-verification.json` &&
				inputs["retention-days"] === 7 &&
				inputs["if-no-files-found"] === "error";
			const nativeReceipt =
				(reviewedNativeStore && job === "native-store") ||
				(reviewedNativeSupervisor && job === "native-supervisor");
			const shardReceipt =
				file === ".github/workflows/ci.yml" &&
				job === "spike-run" &&
				isDeepStrictEqual(
					Object.fromEntries(Object.entries(step).filter(([key]) => key !== "name")),
					spikeUpload,
				);
			if (
				action === "actions/upload-artifact" &&
				!receipt &&
				!nativeReceipt &&
				!shardReceipt &&
				(uploads.length === 0 || uploads.some((p) => !evidence.test(p) || p.includes("..")))
			) {
				report(
					at,
					"upload-artifact may only upload spikes/*/evidence/, the fixed CI receipt or the trusted native receipt, never an installable build",
				);
			}
			for (const [expression, body = ""] of String(step.run ?? "").matchAll(expressions)) {
				if (untrusted.test(body)) {
					report(at, `run must not expand ${expression}; pass it through env`);
				}
			}
			// GitHub puts an expression's value into the text before the shell starts, so a command or a
			// shell computed by one is no text the rules here read.
			if (
				gatedIds.has(job) &&
				[step.run, step.shell].some((text) => String(text ?? "").includes("${{"))
			) {
				report(
					at,
					`${job} must not compute run or shell with an expression; pass the value through env`,
				);
			}
			// The pre-install check is the last command before each install and runs whenever it does;
			// in every workflow the gate and the check, with no condition or the step's own, also come
			// before each step that may start a package manager in the checkout. Only the exact native
			// and nightly contracts set up pnpm for their source checkout, checked there with --root,
			// and only native-store's and the nightly run's install in it. pnpm/action-setup starts pnpm
			// in their trusted checkout too, so there it needs both checks.
			const nativeSource = admittedSource(job);
			if (step.run === install) {
				let before = index - 1;
				while (before >= 0 && isAction(steps[before])) before--;
				const check = steps[before];
				const wanted = nativeSource ? sourcePreinstall : preinstall;
				if (check?.run !== wanted) {
					report(at, `${job} must run ${wanted} as the last command before ${install}`);
				} else if (
					!only(check, ["name", "if", "run"]) ||
					(check.if !== undefined && !isDeepStrictEqual(check.if, step.if)) ||
					// A condition that may run after a failure is refused as such after the gate.
					(onSuccessOnly(check.if) && !checkIf(check.if))
				) {
					report(
						["jobs", job, "steps", before],
						`${job}'s pre-install check may set only its name, run and its install's if, which reads only job-wide values`,
					);
				}
				const source = nativeSource && step["working-directory"] === "source";
				if (
					!only(step, source ? ["name", "if", "run", "working-directory"] : ["name", "if", "run"])
				) {
					report(at, `${job}'s ${install} step may set only its name, if and run`);
				}
			}
			// A command before the gate is a reviewed start step, or refused as any other would be.
			const starts = step.run !== undefined && index < gateAt ? null : packageManagerStart(step);
			if (starts !== null) {
				const earlier = steps.slice(0, index);
				for (const wanted of nativeSource ? [preinstall, sourcePreinstall] : [preinstall]) {
					const checks = earlier.filter((other) => other.run === wanted);
					// As before an install, only a check that sets nothing but its name, if and run counts:
					// one marked continue-on-error, say, can't stop what follows it.
					const plain = checks.filter((check) => only(check, ["name", "if", "run"]));
					if (checks.length === 0) {
						report(at, `${job} must run ${wanted} before ${starts}`);
					} else if (plain.length === 0) {
						report(
							at,
							`${job}'s pre-install check before ${starts} may set only its name, if and run`,
						);
					} else if (
						!plain.some(
							(check) =>
								(check.if === undefined || isDeepStrictEqual(check.if, step.if)) &&
								(checkIf(check.if) || !onSuccessOnly(check.if)),
						)
					) {
						report(
							at,
							`${job}'s pre-install check before ${starts} must run whenever it does, with no if or the same if, which reads only job-wide values`,
						);
					}
				}
				if (!earlier.some((other) => other.run === gate)) {
					report(at, `${job} must run ${gate} before ${starts}`);
				}
			}
			// pnpm reads its settings from a step's env over the workspace's.
			if (
				packageManagerStart(step) !== null &&
				!isReviewed(job, step) &&
				Object.keys(asMap(step.env)).some((name) => /^(?:pnpm|npm)_config_/i.test(name))
			) {
				report(
					[...at, "env"],
					`${job}'s step that names a package manager may not set pnpm_config_* or npm_config_* in its env`,
				);
			}
			// Input names are case-insensitive.
			if (
				actionOf(step) === "pnpm/action-setup" &&
				Object.keys(inputs).some((key) => key.toUpperCase() === "RUN_INSTALL")
			) {
				report([...at, "with"], "pnpm/action-setup must not set run_install");
			}
			if (
				actionOf(step) === "pnpm/action-setup" &&
				Object.keys(inputs).some((key) => !pnpmSetupInputs.includes(key.toLowerCase()))
			) {
				report([...at, "with"], "pnpm/action-setup may set only cache");
			}
			// Only the keys the rules read, and with and env as mappings whose names hold no expression:
			// one computed whole, or an ${{ insert }} key, holds inputs no rule here reads.
			if (Object.keys(step).some((key) => !STEP_KEYS.has(key))) {
				report(at, `${job}'s steps may hold only ${inWords([...STEP_KEYS])}`);
			}
			for (const key of ["with", "env"]) {
				const value = step[key];
				if (value !== undefined && !isMap(value)) {
					report([...at, key], `${job}'s step ${key} must be a mapping`);
				} else if (Object.keys(asMap(value)).some((name) => /\$\{\{|\}\}/.test(name))) {
					report([...at, key], `${job}'s step ${key} names must hold no expression`);
				}
			}
			if (preloads(step.env)) report([...at, "env"], `${job}'s step env ${noPreload}`);
			if (
				!isReviewed(job, step) &&
				Object.keys(asMap(step.env)).some((name) => !REVIEWED_STEP_ENV.has(name))
			) {
				report(
					[...at, "env"],
					`${job}'s step env may hold only names the reviewed workflows give a step, none of which has a program load a file or take its settings`,
				);
			}
			// Every install is exactly the checked one, or Intel macOS's scriptless pnpm, and every other
			// package manager in a step's command or shell is pnpm as reviewed, unless the step is one of
			// its job's reviewed steps; the command is read with its shell's continuations joined, with
			// each that a shell drops taken out with no blank, and as the names its quotes and escapes
			// spell.
			const run = typeof step.run === "string" ? step.run : "";
			const commands = spelledToo([
				joined(step, shellOf(step, jobMap, workflow)),
				...droppedForms(run),
				typeof step.shell === "string" ? step.shell : "",
			]);
			// Where only bash or sh runs the step, an @ in an option's value is plain.
			const plain = shellsOf(step, jobMap, workflow).every((name) => ["bash", "sh"].includes(name))
				? POSIX_PLAIN
				: PLAIN;
			if (
				step.run !== install &&
				step.run !== intelMacPnpm &&
				!isReviewed(job, step) &&
				commands.some((command) =>
					toolWords(command).some((word) => word.manager && !pnpmReviewed(word, plain)),
				)
			) {
				report(
					at,
					`install commands must be exactly ${install}, or the reviewed Intel macOS pnpm step, and any other package manager command pnpm by its bare name with no version, running verify, build, fetch-node, exec or run after only --filter with a plain value and --fail-if-no-match, or asked for its version alone`,
				);
			}
			// A package manager's bare name runs the program PATH finds, and cmd looks in the working
			// folder first, so a step that names one changes neither, as a step that runs git doesn't.
			if (
				step.run !== install &&
				step.run !== intelMacPnpm &&
				packageManagerStart(step) !== null &&
				!isReviewed(job, step) &&
				(Object.hasOwn(step, "working-directory") ||
					commands.some((command) => folderOrPath.test(command)))
			) {
				report(
					at,
					`${job}'s step that names a package manager may not change its folder or PATH: no working-directory, cd, pushd, chdir or Set-Location, and no PATH set`,
				);
			}
		}
	}
	return problems;
}
