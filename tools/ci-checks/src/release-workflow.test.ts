import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { actionPins, checkWorkflow } from "./workflow-policy.ts";
import { parseYaml } from "./yaml.ts";

const root = path.resolve(import.meta.dirname, "..", "..", "..");
const read = (name: string): string =>
	readFileSync(path.join(root, name), "utf8").replaceAll("\r\n", "\n");
const file = ".github/workflows/release.yml";
const source = read(file);
const toolchain = /^channel\s*=\s*"([^"]+)"/m.exec(read("rust-toolchain.toml"))?.[1] ?? "";

interface Step {
	readonly name?: string;
	readonly id?: string;
	readonly uses?: string;
	readonly run?: string;
}
interface Job {
	readonly permissions?: unknown;
	readonly steps?: readonly Step[];
}
interface Workflow {
	readonly on: unknown;
	readonly permissions: unknown;
	readonly env: unknown;
	readonly defaults: unknown;
	readonly jobs: Readonly<Record<string, Job>>;
}
const parse = (text: string): Workflow => parseYaml(text).value as unknown as Workflow;

const system = (name: string, runner: string, platform: string, architecture: string): unknown => ({
	name,
	"runs-on": runner,
	"timeout-minutes": 30,
	env: {
		NATIVE_PLATFORM: platform,
		NATIVE_ARCHITECTURE: architecture,
		DRAFTYAK_CACHE_DIR: `\${{ github.workspace }}/.cache/draftyak`,
	},
});
const systems = {
	windows: system("Windows x64", "windows-2025", "win32", "x64"),
	macos: system("macOS arm64", "macos-15", "darwin", "arm64"),
	ubuntu: system("Ubuntu 24.04 x64", "ubuntu-24.04", "linux", "x64"),
};
const suite = (name: string, command: string): string =>
	`pnpm --filter @draftyak/${name} --fail-if-no-match ${command} --passWithNoTests=false | tee "$RUNNER_TEMP/${name}.log"`;
const suites = {
	"bundle-hub": suite("bundle-hub", "exec vitest run --mode heavy --maxWorkers=1"),
	"release-guard": suite("release-guard", "run test:heavy --maxWorkers=1"),
	packaging: suite("packaging", "run test:heavy"),
};
const pinned = (action: string): string => `${action}@${actionPins[action]?.[0]}`;
// One failing suite must not hide the next: every run needs its own approved tag.
const afterSetup = `\${{ !cancelled() && steps.node.outcome == 'success' }}`;
// Every job's steps in order, without their names.
const jobSteps = [
	{ uses: pinned("actions/checkout"), with: { "persist-credentials": false } },
	{
		uses: pinned("actions/setup-node"),
		with: { "node-version": read(".node-version").trim() },
	},
	{ run: "node tools/verify/gate.ts" },
	{ run: "node tools/ci-checks/src/native-transport.ts platform" },
	{ run: "node tools/verify/preinstall.ts" },
	{ uses: pinned("pnpm/action-setup") },
	{ uses: pinned("dtolnay/rust-toolchain"), with: { toolchain, components: "clippy, rustfmt" } },
	{ run: "pnpm install --frozen-lockfile" },
	{ run: "pnpm build" },
	{ run: "cargo fetch --locked --manifest-path crates/Cargo.toml" },
	{
		id: "node",
		run: [
			'binary="$(node tools/fetch-node/fetch-node.mjs --version bundled --print-path)"',
			`echo "cache=\${binary%[!a-z0-9.-]*[!a-z0-9.-]*}" >> "$GITHUB_OUTPUT"`,
			"",
		].join("\n"),
	},
	{ id: "bundle-hub", run: suites["bundle-hub"] },
	{
		id: "release-guard",
		if: afterSetup,
		env: { DRAFTYAK_TEST_NODE_CACHE: `\${{ steps.node.outputs.cache }}` },
		run: suites["release-guard"],
	},
	{ id: "packaging", if: afterSetup, run: suites.packaging },
	{
		if: afterSetup,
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
const publishes =
	/\b(?:publish|deploy|gh|docker|curl|semantic-release)\b|\bgit (?:push|tag)\b|\brelease (?:create|edit|upload)\b/i;

// The names of the rules that a workflow text breaks.
function broken(text: string): string[] {
	const workflow = parse(text);
	const jobs = Object.values(workflow.jobs);
	const perJob = jobs.map((job) => job.steps ?? []);
	const steps = perJob.flat();
	const rules: Record<string, boolean> = {
		policy: checkWorkflow(file, text, toolchain).length === 0,
		trigger: isDeepStrictEqual(workflow.on, { push: { tags: ["m10-rc-*"] } }),
		permissions: [workflow, ...jobs.filter((job) => Object.hasOwn(job, "permissions"))].every(
			({ permissions }) => isDeepStrictEqual(permissions, { contents: "read" }),
		),
		environment: isDeepStrictEqual(workflow.env, {
			DO_NOT_TRACK: "1",
			TURBO_TELEMETRY_DISABLED: "1",
			DRAFTYAK_STRICT_SKIPS: "1",
		}),
		shell: isDeepStrictEqual(workflow.defaults, { run: { shell: "bash" } }),
		systems: isDeepStrictEqual(
			Object.fromEntries(
				Object.entries(workflow.jobs).map(([id, { steps: _, ...job }]) => [id, job]),
			),
			systems,
		),
		"same steps": perJob.every((list) => isDeepStrictEqual(list, perJob[0])),
		steps: perJob.every((list) =>
			isDeepStrictEqual(
				list.map(({ name: _, ...step }) => step),
				jobSteps,
			),
		),
		"no upload": steps.every((step) => !/upload|artifact/i.test(step.uses ?? "")),
		"no publishing": steps.every((step) => !publishes.test(step.run ?? "")),
		"no secrets": !/secrets|token|toJSON/i.test(JSON.stringify(workflow)),
	};
	return Object.keys(rules).filter((rule) => !rules[rule]);
}

// The real text with one thing changed in every job that has it.
function change(before: string, after: string): string {
	if (!source.includes(before)) throw new Error(`release.yml has no ${JSON.stringify(before)}`);
	return source.replaceAll(before, () => after);
}

const tags = "    tags: ['m10-rc-*']\n";
const strict = "  DRAFTYAK_STRICT_SKIPS: '1'\n";
const macRunner = "    runs-on: macos-15\n";
const limit = "    timeout-minutes: 30\n";
const setup = source.slice(
	source.indexOf("      - uses: pnpm/"),
	source.indexOf("      - run: pnpm"),
);
const gate =
	"      - name: Reserved paths and execution inputs\n        run: node tools/verify/gate.ts\n";
const preinstall =
	"      - name: Pre-install script check\n        run: node tools/verify/preinstall.ts\n";
const node = `          node-version: ${read(".node-version").trim()}\n`;
const install = "      - run: pnpm install --frozen-lockfile\n";
const build = "      - run: pnpm build\n";
const condition = `        if: ${afterSetup}\n`;
const nodeCache = `        env:\n          DRAFTYAK_TEST_NODE_CACHE: \${{ steps.node.outputs.cache }}\n`;
const pnpmPin = `${actionPins["pnpm/action-setup"]?.join(" # ")}\n`;
const upload = (target: string): string =>
	`${build}      - uses: actions/upload-artifact@${actionPins["actions/upload-artifact"]?.join(" # ")}\n        with:\n          path: ${target}\n`;

describe("the release workflow", () => {
	it("keeps every rule", () => {
		expect(broken(source)).toEqual([]);
	});

	it.each([
		["a branch push", tags, `    branches: [main]\n${tags}`, "trigger"],
		["a wider tag pattern", "m10-rc-*", "m10-*", "trigger"],
		["a second tag pattern", "['m10-rc-*']", "['m10-rc-*', 'v*']", "trigger"],
		["a manual run", tags, `${tags}  workflow_dispatch:\n`, "trigger"],
		["a pull request run", tags, `${tags}  pull_request:\n`, "trigger"],
		["a scheduled run", tags, `${tags}  schedule:\n    - cron: '17 6 * * 1'\n`, "trigger"],
		["another Windows runner", "windows-2025", "windows-latest", "systems"],
		["an Intel Mac runner", "macos-15", "macos-15-intel", "systems"],
		["another Ubuntu runner", "ubuntu-24.04", "ubuntu-latest", "systems"],
		["a wrong platform claim", "ARCHITECTURE: arm64", "ARCHITECTURE: x64", "systems"],
		["a renamed job", "name: Windows x64", "name: Windows", "systems"],
		["a missing job", source.slice(source.indexOf("\n  ubuntu:\n")), "\n", "systems"],
		["a job without a time limit", limit, "", "systems"],
		["a job that may fail", limit, `${limit}    continue-on-error: true\n`, "systems"],
		["write permission", "contents: read", "contents: write", "permissions"],
		["another permission", "contents: read", "contents: read\n  id-token: write", "permissions"],
		["default permissions", "permissions:\n  contents: read\n", "", "permissions"],
		[
			"write permission in a job",
			macRunner,
			`${macRunner}    permissions:\n      contents: write\n`,
			"permissions",
		],
		["an upload step", build, upload("apps/app/bundle/"), "no upload"],
		["an upload that the policy admits", build, upload("spikes/s01/evidence/"), "no upload"],
		["an unlisted action", build, upload("spikes/s01/evidence/"), "steps"],
		["an npm cache", node, `${node}          package-manager-cache: true\n`, "steps"],
		["another Node", node, "          node-version: 26.12.0\n", "steps"],
		["a job without the gate", gate, "", "steps"],
		["a gate whose refusal is ignored", gate, `${gate}        continue-on-error: true\n`, "steps"],
		["a job without the pre-install check", preinstall, "", "steps"],
		[
			"pnpm before the pre-install check",
			`${preinstall}${setup}`,
			`${setup}${preinstall}`,
			"steps",
		],
		["a pnpm cache", pnpmPin, `${pnpmPin}        with:\n          cache: true\n`, "steps"],
		["an unpinned action", pnpmPin, "v6\n", "policy"],
		["a secret", strict, `${strict}  KEY: \${{ secrets.KEY }}\n`, "no secrets"],
		["the run's token", strict, `${strict}  KEY: \${{ github.token }}\n`, "no secrets"],
		["the whole context", strict, `${strict}  ALL: \${{ toJSON(github) }}\n`, "no secrets"],
		["lenient skips", strict, "  DRAFTYAK_STRICT_SKIPS: '0'\n", "environment"],
		["an unlisted command", "pnpm build", "pnpm verify", "steps"],
		["an install before pnpm is set up", `${setup}${install}`, `${install}${setup}`, "steps"],
		["a suite whose failure is ignored", " | tee", " || true | tee", "steps"],
		["a suite that may find no tests", " --passWithNoTests=false", "", "steps"],
		["a suite that may be skipped", "!cancelled()", "success()", "steps"],
		["a guard that a failure skips", `guard\n${condition}`, "guard\n", "steps"],
		["packaging that a failure skips", `packaging\n${condition}`, "packaging\n", "steps"],
		["a summary that a failure skips", `results\n${condition}`, "results\n", "steps"],
		["a build that is always skipped", build, `${build}${condition}`, "steps"],
		["a step that may fail", build, `${build}        continue-on-error: true\n`, "steps"],
		["a guard without the fetched Node", nodeCache, "", "steps"],
		[
			"lenient skips in one suite",
			nodeCache,
			`${nodeCache}          DRAFTYAK_STRICT_SKIPS: '0'\n`,
			"steps",
		],
		["another suite's outcome", "steps.packaging.", "steps.bundle-hub.", "steps"],
		["a summary without a suite", '            echo "- packaging: $PACKAGING"\n', "", "steps"],
		[
			"a summary that pushes",
			"          {\n",
			`          git -C "$GITHUB_WORKSPACE" push\n          {\n`,
			"steps",
		],
		["a shell without pipefail", "    shell: bash\n", "    shell: sh\n", "shell"],
	])("refuses %s, as the policy's contract does", (_name, before, after, rule) => {
		expect(broken(change(before, after))).toEqual(expect.arrayContaining(["policy", rule]));
	});

	it.each([
		"npm publish",
		"pnpm --recursive publish",
		"cargo publish",
		"gh release create m10-rc-1",
		"git push origin m10-rc-1",
		"docker push draftyak",
		"curl --upload-file bundle.tgz https://example.invalid",
	])("refuses to run %s, in the summary step too", (command) => {
		expect(broken(change("pnpm build", command))).toEqual(["policy", "steps", "no publishing"]);
		expect(broken(change("          {\n", `          ${command}\n          {\n`))).toEqual([
			"policy",
			"steps",
			"no publishing",
		]);
	});

	it("refuses a step that only one job runs", () => {
		expect(broken(source.replace(build, `${build}      - run: pnpm build\n`))).toContain(
			"same steps",
		);
	});
});

describe("the release workflow's shell steps", () => {
	const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash";
	const steps = parse(source).jobs.windows?.steps ?? [];
	const script = (id: string): string => steps.find((step) => step.id === id)?.run ?? "";
	const result = '{"check":"stand-in"}';
	let temp = "";
	beforeEach(() => {
		temp = mkdtempSync(path.join(tmpdir(), "draftyak-release-workflow-"));
	});
	afterEach(() => {
		rmSync(temp, { recursive: true, force: true });
	});

	// Runs a script with the flags of GitHub's `shell: bash`. pnpm and node only print and exit.
	function run(text: string, env: Record<string, string>): number | null {
		const standIn = `() { echo "$PRINTS"; return "$EXITS"; }`;
		const command = `PATH=/usr/bin:/bin\npnpm${standIn}\nnode${standIn}\n${text}`;
		const child = spawnSync(
			bash,
			["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", command],
			{
				cwd: temp,
				encoding: "utf8",
				env: {
					...(process.platform === "win32"
						? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }
						: {}),
					PATH: "",
					RUNNER_TEMP: temp,
					GITHUB_OUTPUT: path.join(temp, "output"),
					GITHUB_STEP_SUMMARY: path.join(temp, "summary"),
					...env,
				},
			},
		);
		expect(child.error).toBeUndefined();
		expect(child.stderr).toBe("");
		return child.status;
	}
	const written = (name: string): string => readFileSync(path.join(temp, name), "utf8");

	it.each(Object.keys(suites))("logs the %s suite and still fails when it fails", (name) => {
		for (const exits of [0, 7]) {
			expect(run(script(name), { PRINTS: result, EXITS: String(exits) })).toBe(exits);
			expect(written(`${name}.log`)).toBe(`${result}\n`);
		}
	});

	it("hands the guard the version folder of the fetched Node, or fails with the fetch", () => {
		const PRINTS = "/cache/node/26.12.0/linux-x64/node";
		expect(run(script("node"), { PRINTS, EXITS: "2" })).toBe(2);
		expect(existsSync(path.join(temp, "output"))).toBe(false);
		expect(run(script("node"), { PRINTS, EXITS: "0" })).toBe(0);
		expect(written("output")).toBe("cache=/cache/node/26.12.0\n");
		const windows = "D:\\cache\\node\\26.12.0\\win-x64\\node.exe";
		expect(run(script("node"), { PRINTS: windows, EXITS: "0" })).toBe(0);
		expect(written("output").split("\n")[1]).toBe("cache=D:\\cache\\node\\26.12.0");
	});

	it("writes each suite's outcome and the printed results to the step summary", () => {
		for (const name of ["bundle-hub", "release-guard"])
			writeFileSync(path.join(temp, `${name}.log`), `noise\n${result}\n`);
		const env = {
			RUNNER_OS: "Linux",
			RUNNER_ARCH: "X64",
			BUNDLE_HUB: "success",
			RELEASE_GUARD: "failure",
			PACKAGING: "skipped",
		};
		expect(run(steps.at(-1)?.run ?? "", env)).toBe(0);
		expect(written("summary")).toBe(
			[
				"### Heavy suites on Linux X64",
				"",
				"- bundle-hub: success",
				"- release-guard: failure",
				"- packaging: skipped",
				"",
				"```json",
				result,
				result,
				"```",
				"",
			].join("\n"),
		);
	});
});
