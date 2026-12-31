import { readFileSync } from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import { afterAll, describe, it } from "../../verify/test/parts.ts";
import { committed, committedPaths } from "../test/committed.ts";
import { sourceCopies } from "../test/source-copies.ts";
import { tempRepo } from "../test/temp-repo.ts";
import {
	actionPins,
	caseFree,
	checkGitattributes,
	checkNodeVersion,
	checkPnpmJs,
	checkPnpmJsPaths,
	checkRustToolchain,
	checkWorkflow,
	gitattributesFile,
} from "./workflow-policy.ts";
import { parseYaml } from "./yaml.ts";

const root = path.resolve(import.meta.dirname, "..", "..", "..");
// Every file these cases read as HEAD commits it, which is what GitHub reads, and the workflows HEAD's
// tree holds.
const read = (file: string): string => committed(root, file);
const files = committedPaths(root, ".github/workflows");
const toolchain = /^channel\s*=\s*"([^"]+)"/m.exec(read("rust-toolchain.toml"))?.[1] ?? "";

const pin = (action: string): string => `${action}@${actionPins[action]?.join(" # ")}`;
// The same pin with a path in the action's repository between its name and the @.
const pinAt = (action: string, sub: string): string =>
	`${action}${sub}@${actionPins[action]?.join(" # ")}`;
const sha = actionPins["actions/checkout"]?.[0];
const checkout = [
	`- uses: ${pin("actions/checkout")}`,
	"  with:",
	"    persist-credentials: false",
];
// A workflow with one job whose steps are the given lines, ending in a line break as a committed file
// does.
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
		"",
	].join("\n");
const pr = ["pull_request:"];
const run = (expression: string): string[] => ["- run: |", `    echo "\${{ ${expression} }}"`];
// The hold refuses every step after the gate that isn't on its job's reviewed list, as in each job of a
// workflow these cases make up, every job that runs no command but its reviewed ones, as each job of
// checkout and inert actions alone they make up, and the on of every workflow whose jobs run the gate
// but its reviewed ones, as each such workflow they make up, and release.yml but as its contract has it;
// the other rules are read beside them, with their own lines left out.
const heldLine = (id: string): string =>
	`${id} must run after the reserved gate exactly its reviewed list of steps`;
const ungatedLine = (id: string): string =>
	`${id} runs no command, so it must stay exactly as reviewed`;
// A gated job's checkout before its gate takes exactly its reviewed inputs.
const checkoutLine = (id: string): string =>
	`${id}'s checkout before the reserved gate must take exactly its reviewed inputs`;
// A gated job's job-level if, needs and continue-on-error, held as reviewed.
const controlsLine = (id: string): string =>
	`${id} must keep its job-level if, needs, continue-on-error, outputs, runs-on, concurrency, env and strategy exactly as reviewed`;
const unheld = (problems: readonly string[]): string[] =>
	problems.filter(
		(problem) =>
			!/: \S+ must run after the reserved gate exactly its reviewed list of steps,/.test(problem) &&
			!/: \S+ runs no command, so it must stay exactly as reviewed:/.test(problem) &&
			!problem.includes(`: ${onLine}`) &&
			!problem.endsWith(`: ${releaseLine}`),
	);
const releaseLine = "release.yml must exactly match the reviewed release candidate contract";
const onLine = "on must stay exactly as reviewed in a workflow whose jobs run the gate";
// Steps whose words the other rules pass after an install: node on a source file, vitest on a test
// folder, a package's build by a filter, and node and bash on a checkout script.
const unlisted = [
	"node packages/x/src/x.ts",
	"pnpm exec vitest run packages/x/test",
	"pnpm build --filter=./packages/x",
	"node ./x.cjs",
	"bash ./x.sh",
];
// The approval binding's build step with a prefix, a command after or before it, another filter or a
// shell of its own.
const buildChanges = [
	...["NODE_OPTIONS=--require=./x.cjs", "LD_PRELOAD=./x.so", "BASH_ENV=./x.sh", "ENV=./x.sh"].map(
		(prefix) => `      - run: ${prefix} pnpm build --filter=@draftyak/hub...\n`,
	),
	"      - run: HOME=./x pnpm build --filter=@draftyak/hub...\n",
	"      - run: X=1 pnpm build --filter=@draftyak/hub...\n",
	"      - run: pnpm build --filter=@draftyak/hub... && node ./x.cjs\n",
	"      - run: node ./x.cjs && pnpm build --filter=@draftyak/hub...\n",
	"      - run: pnpm build --filter=./packages/x\n",
	"      - shell: bash\n        run: pnpm build --filter=@draftyak/hub...\n",
	"      - shell: sh\n        run: pnpm build --filter=@draftyak/hub...\n",
];
// Forms the other rules refuse or pass after the gate, each a step's lines: an integer variable's
// assignment, the command table, an option cluster, set's -H, the history, an alias, PS4, arithmetic and
// a coprocess.
const earlierForms = [
	["RANDOM=RATE || true"],
	["RANDOM+=RATE || true"],
	["OPTIND=RATE || true"],
	["printenv RATE | { read -r RANDOM; }"],
	["printf -v RANDOM %s RATE"],
	["printenv RATE | { read -r BASH_CMDS; 0 checkout main -- .; }"],
	["declare -xi n=RATE || true"],
	["declare -r -i n=RATE || true"],
	["set -eH"],
	["set -o history"],
	["fc -l"],
	["shopt -s expand_aliases", "alias x='g\\'", "x", "it checkout main -- ."],
	["printenv RATE | { read -r PS4; set -x; :; }"],
	["(( RATE )) || true"],
	["let RATE || true"],
	["coproc x { git status; }"],
];
// spikes.yml's run job with a reviewed step moved, given another field or left out.
const heldChanges = (spikes: string): (readonly [string, string])[] => {
	const step = (name: string): string => {
		const at = spikes.indexOf(`      - name: ${name}\n`);
		return spikes.slice(at, spikes.indexOf("      - ", at + 8));
	};
	const nodes = step("Restore Node binaries");
	const pyodide = step("Restore Pyodide wheels");
	return [
		["moved", spikes.replace(nodes + pyodide, pyodide + nodes)],
		[
			"another field",
			spikes.replace(nodes, nodes.replace("key: fetch-node-", "key: x-fetch-node-")),
		],
		["left out", spikes.replace(step("Save Node binaries"), "")],
	];
};
// ci.yml's reserved job with these step lines right after its install.
const inReserved = (ci: string, lines: readonly string[]): string => {
	const install = "      - run: pnpm install --frozen-lockfile\n";
	const at = ci.indexOf(install, ci.indexOf("\n  reserved:\n")) + install.length;
	return `${ci.slice(0, at)}${lines.map((line) => `      ${line}\n`).join("")}${ci.slice(at)}`;
};
// The hold's rows, each a file, its source and the job: a new step right after the install in each job
// that installs, the approval binding's changed build step, the forms the other rules refuse or pass
// as a step of their own and as a reviewed step's new lines, the cmd glob in a cmd step, a reviewed
// step left out at the end, moved, given another field or left out, and steps after the gate of a
// job no list names.
const heldRows = (sourceOf: (file: string) => string): (readonly [string, string, string])[] => {
	const ciFile = ".github/workflows/ci.yml";
	const securityFile = ".github/workflows/security.yml";
	const spikesFile = ".github/workflows/spikes.yml";
	const ci = sourceOf(ciFile);
	const security = sourceOf(securityFile);
	const spikes = sourceOf(spikesFile);
	const install = "      - run: pnpm install --frozen-lockfile\n";
	const installs = [
		[
			ciFile,
			"cheap",
			"      - if: needs.changes.outputs.docs-only != 'true'\n        run: pnpm install --frozen-lockfile\n",
		],
		...[
			"full",
			"spike-run",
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
		].map((id) => [ciFile, id, install] as const),
		[spikesFile, "run", install],
		[securityFile, "approval-binding", install],
		[".github/workflows/docs.yml", "docs", install],
		[".github/workflows/e2e.yml", "linux", install],
		[".github/workflows/e2e.yml", "macos", install],
		[".github/workflows/e2e.yml", "windows", install],
	] as const;
	const build = "      - run: pnpm build --filter=@draftyak/hub...\n";
	const inventory = "        run: node tools/ci-checks/src/reserved-inventory.ts\n";
	const capture =
		"      - id: source\n        run: node tools/ci-checks/src/verification-receipt.ts capture\n";
	const glob = "env g?t checkout main -- .";
	const upload = ci.slice(ci.indexOf("      - name: Upload verification receipt\n"));
	const named = (source: string): string => `name: 'a[$(git checkout main -- . >&2)]'\n${source}`;
	return [
		...installs.flatMap(([file, id, step]) =>
			unlisted.map(
				(command) =>
					[
						file,
						inJobText(sourceOf(file), id, step, `${step}      - run: ${command}\n`),
						id,
					] as const,
			),
		),
		...buildChanges.map(
			(changed) => [securityFile, security.replace(build, changed), "approval-binding"] as const,
		),
		...earlierForms.flatMap((form) => {
			const lines = form.map((line) => `          ${line}\n`).join("");
			const edited = `        run: |\n          node tools/ci-checks/src/reserved-inventory.ts\n${lines}`;
			return [
				[
					ciFile,
					inReserved(ci, ["- run: |", ...form.map((line) => `    ${line}`)]),
					"reserved",
				] as const,
				[ciFile, ci.replace(inventory, edited), "reserved"] as const,
			];
		}),
		[
			ciFile,
			inJobText(
				ci,
				"reserved-windows",
				install,
				`${install}      - shell: cmd\n        run: ${glob}\n`,
			),
			"reserved-windows",
		],
		[
			ciFile,
			inJobText(
				ci,
				"reserved-windows",
				capture,
				`      - id: source\n        shell: cmd\n        run: |\n          node tools/ci-checks/src/verification-receipt.ts capture\n          ${glob}\n`,
			),
			"reserved-windows",
		],
		[ciFile, ci.replace(upload, ""), "required"],
		...heldChanges(spikes).map(([, source]) => [spikesFile, source, "run"] as const),
		[
			"x.yml",
			workflow(pr, [...checkout, "- run: node tools/verify/gate.ts", "- run: echo ok"]),
			"a",
		],
		[".github/workflows/x.yml", ci, "reserved"],
		// An integer variable set from the workflow's name, which GitHub hands every step.
		[
			ciFile,
			named(inReserved(ci, ["- run: RANDOM=GITHUB_WORKFLOW || true"]).replace(/^name: .*\n/, "")),
			"reserved",
		],
		[
			"x.yml",
			named(
				workflow(pr, [
					...checkout,
					"- run: node tools/verify/gate.ts",
					"- run: RANDOM=GITHUB_WORKFLOW || true",
				]),
			),
			"a",
		],
	];
};
// declare, typeset and local given the integer attribute or a name reference in an option cluster or
// after other words, each a step's lines, with the part of the arithmetic rule that reads it.
const clusterForms = [
	[["declare -xi n=RATE || true"], "cluster"],
	[["declare -r -i n=RATE || true"], "words"],
	[["declare 2>/dev/null -i n=RATE || true"], "words"],
	[["typeset -xi n=RATE || true"], "cluster"],
	[["f() { local -xi n=RATE; }", "f || true"], "cluster"],
	[["declare -x -n RATE", "RATE=1 || true"], "words"],
] as const;
// Each in ci.yml's reserved job, as a step of its own and as its inventory step's new lines, and in
// another workflow's job, with no shell, bash and sh: each row a file, its source, the job and the part.
const clusterRows = (ci: string): (readonly [string, string, string, string])[] =>
	clusterForms.flatMap(([form, part]) =>
		[undefined, "bash", "sh"].flatMap((shell) => {
			const own = shell === undefined ? [] : [`  shell: ${shell}`];
			const inventory = "        run: node tools/ci-checks/src/reserved-inventory.ts\n";
			const edited = [
				...own.map((line) => `      ${line}\n`),
				"        run: |\n",
				"          node tools/ci-checks/src/reserved-inventory.ts\n",
				...form.map((line) => `          ${line}\n`),
			].join("");
			const added = [
				...(shell === undefined ? ["- run: |"] : [`- shell: ${shell}`, "  run: |"]),
				...form.map((line) => `    ${line}`),
			];
			const other = workflow(pr, [
				...checkout,
				"- run: node tools/verify/gate.ts",
				"- env:",
				"    RATE: 'a[$(git checkout main -- . >&2)]'",
				...own,
				"  run: |",
				...form.map((line) => `    ${line}`),
			]);
			return [
				[".github/workflows/ci.yml", inReserved(ci, added), "reserved", part],
				[".github/workflows/ci.yml", ci.replace(inventory, edited), "reserved", part],
				["x.yml", other, "a", part],
			] as const;
		}),
	);
// The first `before` inside one job of a workflow replaced by `after`.
const inJobText = (source: string, job: string, before: string, after: string): string => {
	const start = source.indexOf(`\n  ${job}:\n`, source.indexOf("\njobs:\n"));
	const next = source.slice(start + 1).search(/\n {2}[\w-]+:\n/);
	const end = next < 0 ? source.length : start + 1 + next;
	return (
		source.slice(0, start) + source.slice(start, end).replace(before, after) + source.slice(end)
	);
};
// Each gated job of the real workflows but the exact contracts', whose checkout its contract holds.
const checkoutJobs: readonly (readonly [string, string])[] = [
	...[
		"changes",
		"cheap",
		"full",
		"spike-run",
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
		"required",
	].map((id) => [".github/workflows/ci.yml", id] as const),
	[".github/workflows/spikes.yml", "plan"],
	[".github/workflows/spikes.yml", "run"],
	[".github/workflows/pr-title.yml", "pr-title"],
	[".github/workflows/dco.yml", "dco"],
	[".github/workflows/docs.yml", "docs"],
	[".github/workflows/security.yml", "approval-binding"],
	[".github/workflows/e2e.yml", "linux"],
	[".github/workflows/e2e.yml", "macos"],
	[".github/workflows/e2e.yml", "windows"],
];
// Each of those jobs' checkout with another ref, a full or deeper history, submodules, a tree not
// cleaned or lfs files, as each takes them: each row a file, the job and its source.
const checkoutChanges = (
	sourceOf: (file: string) => string,
): (readonly [string, string, string])[] =>
	checkoutJobs.flatMap(([file, id]) => {
		const source = sourceOf(file);
		const at = source.indexOf(`\n  ${id}:\n`, source.indexOf("\njobs:\n"));
		const before = source.slice(at, source.indexOf("      - uses: actions/setup-node@", at));
		const add = (input: string): string =>
			inJobText(source, id, "        with:\n", `        with:\n          ${input}\n`);
		const sha = `          ref: \${{ github.sha }}\n`;
		const depth = /\n {10}fetch-depth: (\d+)\n/.exec(before)?.[1];
		return [
			before.includes(sha) ? inJobText(source, id, sha, "          ref: main\n") : add("ref: main"),
			...(depth === "0"
				? []
				: [
						depth === undefined
							? add("fetch-depth: 0")
							: inJobText(source, id, `fetch-depth: ${depth}\n`, "fetch-depth: 0\n"),
					]),
			add("submodules: recursive"),
			add("clean: false"),
			add("lfs: true"),
		].map((changed) => [file, id, changed] as const);
	});
// The gated jobs outside ci.yml, each with a job-level if that skips it, or continue-on-error: each
// row a file, the job and its source.
const controlRows = (sourceOf: (file: string) => string): (readonly [string, string, string])[] => {
	const own = "    if: github.event_name != 'pull_request' || !github.event.pull_request.draft\n";
	return [
		[".github/workflows/pr-title.yml", "pr-title"],
		[".github/workflows/dco.yml", "dco"],
		[".github/workflows/docs.yml", "docs"],
		[".github/workflows/security.yml", "approval-binding"],
		[".github/workflows/spikes.yml", "plan"],
		[".github/workflows/spikes.yml", "run"],
		[".github/workflows/e2e.yml", "linux"],
		[".github/workflows/e2e.yml", "macos"],
		[".github/workflows/e2e.yml", "windows"],
	].flatMap(([file = "", id = ""]) =>
		[
			...[
				"false",
				`\${{ false }}`,
				"always() && false",
				"github.event_name == 'push'",
				"github.event.pull_request.draft",
			].map((condition) => `if: ${condition}`),
			"continue-on-error: true",
		].map((line) => {
			const source = sourceOf(file);
			const changed =
				line.startsWith("if:") && ["approval-binding", "linux", "macos", "windows"].includes(id)
					? inJobText(source, id, own, `    ${line}\n`)
					: inJobText(source, id, `  ${id}:\n`, `  ${id}:\n    ${line}\n`);
			return [file, id, changed] as const;
		}),
	);
};
// Env that has a step run code no gate checked: a loader's preload on Linux and on macOS, PATH, and
// git's config by the environment, a hook or a monitor git runs beside its reads.
const loaderEnv: readonly (readonly string[])[] = [
	["LD_PRELOAD: ./x.so"],
	["DYLD_INSERT_LIBRARIES: ./x.dylib"],
	["PATH: ./bin:/usr/bin:/bin"],
	["GIT_CONFIG_COUNT: '1'", "GIT_CONFIG_KEY_0: core.hooksPath", "GIT_CONFIG_VALUE_0: ./hooks"],
	["GIT_CONFIG_COUNT: '1'", "GIT_CONFIG_KEY_0: core.fsmonitor", "GIT_CONFIG_VALUE_0: ./x"],
];
// zizmor.yml's job, which runs no command, with each of those in the workflow's env, its job's and its
// action step's, in a container and beside services, and a new workflow of a checkout and a cache
// restore with one in its job's env: each row a file, its source, the job, the line of the rule that
// reads it as it reads a gated job, and whether the hold of the job reads it (no job holds the
// workflow's env).
const ungatedRows = (
	zizmor: string,
): (readonly [file: string, source: string, id: string, layer: string, held: boolean])[] => {
	const file = ".github/workflows/zizmor.yml";
	const lines = (form: readonly string[], indent: string): string =>
		form.map((line) => `${indent}${line}\n`).join("");
	const telemetry = "  TURBO_TELEMETRY_DISABLED: '1'\n";
	const action = /( {6}- uses: zizmorcore\/zizmor-action@[^\n]*\n)/;
	const workflowEnv =
		"env may hold only DO_NOT_TRACK and TURBO_TELEMETRY_DISABLED, since each step of its jobs inherits it";
	const restore = [
		`- uses: ${pinAt("actions/cache", "/restore")}`,
		"  with:",
		"    path: .turbo/cache",
		"    key: k",
	];
	return [
		...loaderEnv.flatMap((form) => [
			[
				file,
				zizmor.replace(telemetry, `${telemetry}${lines(form, "  ")}`),
				"zizmor",
				workflowEnv,
				false,
			] as const,
			[
				file,
				zizmor.replace("  zizmor:\n", `  zizmor:\n    env:\n${lines(form, "      ")}`),
				"zizmor",
				"zizmor must not set env, since each of its steps inherits it",
				true,
			] as const,
			[
				file,
				zizmor.replace(action, `$1        env:\n${lines(form, "          ")}`),
				"zizmor",
				"zizmor's step env may hold only names the reviewed workflows give a step",
				true,
			] as const,
		]),
		[
			file,
			zizmor.replace("  zizmor:\n", "  zizmor:\n    container: node:22\n"),
			"zizmor",
			"zizmor must not run in a container, whose env and options each of its steps would inherit",
			true,
		],
		[
			file,
			zizmor.replace(
				"  zizmor:\n",
				"  zizmor:\n    services:\n      db:\n        image: postgres:17\n",
			),
			"zizmor",
			"zizmor may hold only name, permissions, needs, if, runs-on",
			true,
		],
		[
			".github/workflows/x.yml",
			workflow(pr, [...checkout, ...restore]).replace(
				"    runs-on:",
				"    env:\n      LD_PRELOAD: ./x.so\n    runs-on:",
			),
			"a",
			"a must not set env, since each of its steps inherits it",
			true,
		],
	];
};
// zizmor.yml's keys but its jobs changed: its concurrency given nightly.yml's group or main's CI
// run's, each with cancel-in-progress, which cancels that run, or left out, its on run on every pull
// request, and a run-name or defaults added. Each row what changed and the source.
const zizmorKeyRows = (zizmor: string): (readonly [string, string])[] => {
	const group = `  group: zizmor-\${{ github.event.pull_request.number || github.ref }}\n  cancel-in-progress: \${{ github.event_name == 'pull_request' }}\n`;
	return [
		[
			"nightly's group",
			zizmor.replace(group, "  group: approval-binding-nightly-m2\n  cancel-in-progress: true\n"),
		],
		[
			"main's group",
			zizmor.replace(group, "  group: ci-refs/heads/main\n  cancel-in-progress: true\n"),
		],
		["no concurrency", zizmor.replace(`concurrency:\n${group}\n`, "")],
		[
			"every pull request",
			zizmor.replace("  pull_request:\n    paths: ['.github/**']\n", "  pull_request:\n"),
		],
		["a run-name added", zizmor.replace("name: zizmor\n", "name: zizmor\nrun-name: x\n")],
		[
			"defaults added",
			zizmor.replace("\njobs:\n", "\ndefaults:\n  run:\n    shell: bash\n\njobs:\n"),
		],
	];
};
const zizmorKeysLine =
	"a workflow whose jobs the policy holds whole keeps every other key exactly as reviewed";
// spikes.yml's plan job with its matrix and node outputs each set to a literal, which the run job's
// matrix and Nodes read in place of what spikes-run.ts --plan validated, and with an output added, and
// ci.yml's required job, which has none, with one: each row a file, the job and its source.
const outputRows = (sourceOf: (file: string) => string): (readonly [string, string, string])[] => {
	const spikesFile = ".github/workflows/spikes.yml";
	const ciFile = ".github/workflows/ci.yml";
	const spikes = sourceOf(spikesFile);
	const matrix = `      matrix: \${{ steps.plan.outputs.matrix }}\n`;
	const node = `      node: \${{ steps.plan.outputs.node }}\n`;
	return [
		[spikesFile, "plan", spikes.replace(matrix, `      matrix: '{"include":[]}'\n`)],
		[spikesFile, "plan", spikes.replace(node, "      node: both\n")],
		[spikesFile, "plan", spikes.replace(node, `${node}      x: \${{ steps.plan.outputs.x }}\n`)],
		[
			ciFile,
			"required",
			sourceOf(ciFile).replace(
				"    if: always()\n    runs-on: ubuntu-24.04\n",
				`    if: always()\n    outputs:\n      x: \${{ steps.x.outputs.x }}\n    runs-on: ubuntu-24.04\n`,
			),
		],
	];
};
// Each gated job whose runner no other rule held with another runner: each row a file, the job and its
// source.
const runnerRows = (sourceOf: (file: string) => string): (readonly [string, string, string])[] =>
	(
		[
			[".github/workflows/ci.yml", "changes"],
			[".github/workflows/ci.yml", "cheap"],
			[".github/workflows/ci.yml", "required"],
			[".github/workflows/pr-title.yml", "pr-title"],
			[".github/workflows/dco.yml", "dco"],
			[".github/workflows/docs.yml", "docs"],
			[".github/workflows/security.yml", "approval-binding"],
			[".github/workflows/spikes.yml", "plan"],
			[".github/workflows/spikes.yml", "run"],
			[".github/workflows/e2e.yml", "linux"],
			[".github/workflows/e2e.yml", "macos"],
			[".github/workflows/e2e.yml", "windows"],
		] as const
	).map(([file, id]) => {
		const own: Readonly<Record<string, string>> = {
			run: `\${{ matrix.os }}`,
			macos: "macos-15",
			windows: "windows-2025",
		};
		const before = `    runs-on: ${own[id] ?? "ubuntu-24.04"}\n`;
		const after = `    runs-on: ${id in own ? "ubuntu-24.04" : "ubuntu-latest"}\n`;
		return [file, id, inJobText(sourceOf(file), id, before, after)] as const;
	});
// Every gated job runs on a reviewed GitHub-hosted runner.
const labelLine = (id: string): string => `${id} must run on a reviewed GitHub-hosted runner`;
// What follows runs-on for a runner no reviewed workflow uses: a self-hosted one, alone and in a list, a
// group, a moving label and an expression, and GitHub's other hosted labels, which only spikes.yml's
// run job takes, through its matrix.
const hostedElsewhere = ["ubuntu-24.04-arm", "windows-11-arm", "macos-15-intel"];
const otherRunners = [
	" self-hosted",
	" [self-hosted, linux]",
	"\n      group: larger",
	" ubuntu-latest",
	` \${{ github.event.inputs.os }}`,
	...hostedElsewhere.map((label) => ` ${label}`),
];
// The workflows whose jobs run the gate and that no exact contract holds.
const gatedWorkflows = [
	".github/workflows/ci.yml",
	".github/workflows/dco.yml",
	".github/workflows/docs.yml",
	".github/workflows/e2e.yml",
	".github/workflows/pr-title.yml",
	".github/workflows/security.yml",
	".github/workflows/spikes.yml",
];
// A new gated job, of a checkout and its gate, with these job-level lines, to end a workflow's jobs.
const newJob = (id: string, ...header: string[]): string =>
	[
		`  ${id}:`,
		...header.map((line) => `    ${line}`),
		"    steps:",
		`      - uses: ${pin("actions/checkout")}`,
		"        with:",
		"          persist-credentials: false",
		"      - run: node tools/verify/gate.ts",
		"",
	].join("\n");
const newGatedJob = (...header: string[]): string => newJob("x", ...header);
// A runner named by the matrix's os, which only spikes.yml's run job may take: a new job named run in
// each other gated workflow, spikes.yml read as another file, a new spikes.yml job and its plan job,
// each on it. Each row a file, the job and its source.
const matrixOsRows = (
	sourceOf: (file: string) => string,
): (readonly [string, string, string])[] => {
	const spikesFile = ".github/workflows/spikes.yml";
	const os = `runs-on: \${{ matrix.os }}`;
	return [
		...gatedWorkflows
			.filter((file) => file !== spikesFile)
			.map((file) => [file, "run", `${sourceOf(file)}${newJob("run", os)}`] as const),
		[".github/workflows/other.yml", "run", sourceOf(spikesFile)],
		[spikesFile, "x", `${sourceOf(spikesFile)}${newGatedJob(os)}`],
		[
			spikesFile,
			"plan",
			inJobText(sourceOf(spikesFile), "plan", "    runs-on: ubuntu-24.04\n", `    ${os}\n`),
		],
	];
};
// A new gated job in each gated workflow, and jobs a table names moved, each on one of those runners:
// each row a file, the job and its source.
const labelRows = (sourceOf: (file: string) => string): (readonly [string, string, string])[] => {
	const tabled = [
		[".github/workflows/ci.yml", "cheap", "ubuntu-24.04"],
		[".github/workflows/ci.yml", "windows", "windows-2025"],
		[".github/workflows/ci.yml", "macos", "macos-15"],
		[".github/workflows/dco.yml", "dco", "ubuntu-24.04"],
		[".github/workflows/security.yml", "approval-binding", "ubuntu-24.04"],
		[".github/workflows/spikes.yml", "run", `\${{ matrix.os }}`],
	] as const;
	return [
		...gatedWorkflows.flatMap((file) =>
			otherRunners.map(
				(runsOn) => [file, "x", `${sourceOf(file)}${newGatedJob(`runs-on:${runsOn}`)}`] as const,
			),
		),
		...tabled.flatMap(([file, id, label]) =>
			otherRunners.map(
				(runsOn) =>
					[
						file,
						id,
						inJobText(sourceOf(file), id, `    runs-on: ${label}\n`, `    runs-on:${runsOn}\n`),
					] as const,
			),
		),
	];
};
// nightly.yml's group, whose run another one with it cancels, or cancels the run that waits there.
const nightlyGroup = [
	"concurrency:",
	"  group: approval-binding-nightly-m2",
	"  cancel-in-progress: true",
];
// A new gated job with nightly.yml's group in each gated workflow, and jobs a table names given it, as a
// mapping or by the group's name alone: each row a file, the job and its source.
const jobConcurrencyRows = (
	sourceOf: (file: string) => string,
): (readonly [string, string, string])[] => {
	const given = (
		file: string,
		id: string,
		runsOn: string,
		lines: readonly string[],
	): readonly [string, string, string] => {
		const at = `    runs-on: ${runsOn}\n`;
		const header = lines.map((line) => `    ${line}\n`).join("");
		return [file, id, inJobText(sourceOf(file), id, at, `${at}${header}`)] as const;
	};
	return [
		...gatedWorkflows.map(
			(file) =>
				[
					file,
					"x",
					`${sourceOf(file)}${newGatedJob("runs-on: ubuntu-24.04", ...nightlyGroup)}`,
				] as const,
		),
		given(".github/workflows/ci.yml", "cheap", "ubuntu-24.04", nightlyGroup),
		given(".github/workflows/dco.yml", "dco", "ubuntu-24.04", nightlyGroup),
		given(".github/workflows/pr-title.yml", "pr-title", "ubuntu-24.04", nightlyGroup),
		given(".github/workflows/security.yml", "approval-binding", "ubuntu-24.04", [
			...nightlyGroup.slice(0, 2),
			"  cancel-in-progress: false",
		]),
		given(".github/workflows/spikes.yml", "plan", "ubuntu-24.04", [
			"concurrency: approval-binding-nightly-m2",
		]),
		given(".github/workflows/spikes.yml", "run", `\${{ matrix.os }}`, nightlyGroup),
	];
};
const concurrencyLine =
	"concurrency must stay exactly as reviewed in a workflow whose jobs run the gate";
// Each gated workflow's concurrency given nightly.yml's group, its cancel-in-progress turned off, another
// group, left out, and one added to spikes.yml, which has none: each row a file and its source.
const concurrencyRows = (sourceOf: (file: string) => string): (readonly [string, string])[] => {
	const own = (file: string, before: string, after: string): readonly [string, string] =>
		[file, sourceOf(file).replace(before, after)] as const;
	return [
		own(
			".github/workflows/ci.yml",
			`  group: ci-\${{ github.event.pull_request.number || github.ref }}\n`,
			"  group: approval-binding-nightly-m2\n",
		),
		own(
			".github/workflows/dco.yml",
			"  cancel-in-progress: true\n",
			"  cancel-in-progress: false\n",
		),
		own(
			".github/workflows/pr-title.yml",
			`  group: pr-title-\${{ github.event.pull_request.number }}\n`,
			"  group: pr-title\n",
		),
		own(
			".github/workflows/security.yml",
			`concurrency:\n  group: security-\${{ github.event.pull_request.number || github.ref }}\n  cancel-in-progress: \${{ github.event_name == 'pull_request' }}\n\n`,
			"",
		),
		own(
			".github/workflows/spikes.yml",
			"permissions:\n  contents: read\n",
			`permissions:\n  contents: read\n\n${nightlyGroup.join("\n")}\n`,
		),
	];
};
// spikes.yml's run job with its cache folder in the checkout, its Nodes as another literal and its strict
// skips turned off or left out, ci.yml's heavy job with its strict skips turned off, and security.yml's
// job given them: each row a file, the job and its source.
const jobEnvRows = (sourceOf: (file: string) => string): (readonly [string, string, string])[] => {
	const spikesFile = ".github/workflows/spikes.yml";
	const cache = `      DRAFTYAK_CACHE_DIR: \${{ github.workspace }}/.cache/draftyak\n`;
	const nodes = `      DRAFTYAK_NODES: \${{ needs.plan.outputs.node }}\n`;
	const skips = "      DRAFTYAK_STRICT_SKIPS: '1'\n";
	const off = "      DRAFTYAK_STRICT_SKIPS: '0'\n";
	const run = (before: string, after: string): readonly [string, string, string] =>
		[spikesFile, "run", inJobText(sourceOf(spikesFile), "run", before, after)] as const;
	const linux = "    runs-on: ubuntu-24.04\n";
	return [
		run(cache, `      DRAFTYAK_CACHE_DIR: \${{ github.workspace }}/tools\n`),
		run(cache, "      DRAFTYAK_CACHE_DIR: tools/fetch-node\n"),
		run(nodes, "      DRAFTYAK_NODES: both\n"),
		run(nodes, "      DRAFTYAK_NODES: minimum\n"),
		run(skips, off),
		run(skips, ""),
		[
			".github/workflows/ci.yml",
			"heavy",
			inJobText(sourceOf(".github/workflows/ci.yml"), "heavy", skips, off),
		],
		[
			".github/workflows/security.yml",
			"approval-binding",
			inJobText(
				sourceOf(".github/workflows/security.yml"),
				"approval-binding",
				linux,
				`${linux}    env:\n${off}`,
			),
		],
	];
};
const envValuesLine =
	"env must hold exactly its reviewed values in a workflow whose jobs run the gate";
// security.yml's env with its run count set to 1, CI or its strict skips turned off, and its strict skips
// left out: each row a file and its source.
const envRows = (sourceOf: (file: string) => string): (readonly [string, string])[] => {
	const file = ".github/workflows/security.yml";
	return [
		[`  DRAFTYAK_APPROVAL_BINDING_RUNS: "500"\n`, `  DRAFTYAK_APPROVAL_BINDING_RUNS: "1"\n`],
		["  CI: 'true'\n", "  CI: 'false'\n"],
		["  DRAFTYAK_STRICT_SKIPS: '1'\n", "  DRAFTYAK_STRICT_SKIPS: '0'\n"],
		["  DRAFTYAK_STRICT_SKIPS: '1'\n", ""],
	].map(([before = "", after = ""]) => [file, sourceOf(file).replace(before, after)] as const);
};
// A gated workflow given a key GitHub doesn't read, so it refuses the file: spikes.yml's concurrency
// spelled in another case, with nightly.yml's group, and a key of no meaning, and security.yml's name,
// or a run-name, as a list. Each row a file, the key, its source and the line that refuses it.
const topKeyRows = (
	sourceOf: (file: string) => string,
): (readonly [string, string, string, string])[] => {
	const spikes = ".github/workflows/spikes.yml";
	const security = ".github/workflows/security.yml";
	const permissions = "permissions:\n  contents: read\n";
	const added = (file: string, lines: string): string =>
		sourceOf(file).replace(permissions, `${permissions}\n${lines}`);
	return [
		[spikes, "Concurrency", added(spikes, `Concurrency:\n${nightlyGroup.slice(1).join("\n")}\n`)],
		[security, "x", added(security, "x: 1\n")],
		[security, "name", sourceOf(security).replace("name: security\n", "name: [security]\n")],
		[security, "run-name", added(security, "run-name: [x]\n")],
	].map(
		([file = "", key = "", source = ""]) =>
			[
				file,
				key,
				source,
				["name", "run-name"].includes(key) ? `a workflow's ${key} must be a string` : topKeysLine,
			] as const,
	);
};
const topKeysLine =
	"a workflow may hold only name, run-name, on, permissions, env, defaults, concurrency and jobs";
// A gated workflow given a run-name, which none has, that reads a context GitHub doesn't give it or
// doesn't close, and its name changed, to hold an expression or in another case: each row a file, the
// key and its source.
const titleRows = (
	sourceOf: (file: string) => string,
): (readonly [file: string, key: string, source: string])[] => {
	const security = ".github/workflows/security.yml";
	const dco = ".github/workflows/dco.yml";
	const named = (file: string, name: string, lines: string): string =>
		sourceOf(file).replace(`name: ${name}\n`, lines);
	return [
		[
			security,
			"run-name",
			named(security, "security", `name: security\nrun-name: '\${{ env.X }}'\n`),
		],
		[dco, "run-name", named(dco, "dco", `name: dco\nrun-name: '\${{ ) }}'\n`)],
		[security, "name", named(security, "security", `name: security \${{ github.ref }}\n`)],
		[".github/workflows/ci.yml", "name", named(".github/workflows/ci.yml", "ci", "name: CI\n")],
	];
};
const titleLine = (key: string): string =>
	`${key} must stay exactly as reviewed in a workflow whose jobs run the gate`;
// Held values written as a literal block with a line of blanks after the text, which YAML reads as more
// text: security.yml's strict skips as "1\n  ", its CI as "true\n\t" and its pull request branch as
// "m2\n  ", a branch no pull request has, and dco.yml's group with "\n  " after it; the branch and the
// group with the line one space past the indentation, as "m2\n " and with "\n " after it; and CI and the
// run count with a line of a space and a tab, or a tab and a space, no wider than the indentation, which
// YAML refuses. Each row a file, the line's form and its source.
const blankLineRows = (
	sourceOf: (file: string) => string,
): (readonly [file: string, form: string, source: string])[] => {
	const security = ".github/workflows/security.yml";
	const dco = ".github/workflows/dco.yml";
	const group = `dco-\${{ github.event.pull_request.number }}`;
	const skips = "  DRAFTYAK_STRICT_SKIPS: '1'\n";
	const runs = "  DRAFTYAK_APPROVAL_BINDING_RUNS: ";
	const branch = "    branches: [m2]\n";
	return (
		[
			[security, "past", skips, "  DRAFTYAK_STRICT_SKIPS: |-\n    1\n      \n"],
			[security, "a tab past", "  CI: 'true'\n", "  CI: |-\n    true\n    \t\n"],
			[security, "past", branch, "    branches:\n      - |-\n        m2\n          \n"],
			[dco, "past", `  group: ${group}\n`, `  group: |-\n    ${group}\n      \n`],
			[security, "one past", branch, "    branches:\n      - |-\n        m2\n         \n"],
			[dco, "one past", `  group: ${group}\n`, `  group: |-\n    ${group}\n     \n`],
			[security, "a space and a tab", "  CI: 'true'\n", "  CI: |-\n    true\n \t\n"],
			[security, "a tab and a space", `${runs}"500"\n`, `${runs}|-\n    500\n\t \n`],
		] as const
	).map(
		([file, form, before, after]) => [file, form, sourceOf(file).replace(before, after)] as const,
	);
};
const blankLine = "a block scalar's empty line may hold only spaces, up to its indentation";
// A gated workflow with a comment line, or a line of a tab alone, that a tab leads outside a literal
// block, which some YAML parsers refuse: security.yml's note after its job's runner, and dco.yml's
// blank line after its permissions. Each row a file, the line's form and its source.
const tabLedRows = (
	sourceOf: (file: string) => string,
): (readonly [file: string, form: string, source: string])[] => {
	const security = ".github/workflows/security.yml";
	const dco = ".github/workflows/dco.yml";
	const linux = "    runs-on: ubuntu-24.04\n";
	return [
		[security, "a comment", sourceOf(security).replace(linux, `${linux}\t# note\n`)],
		[dco, "a tab alone", sourceOf(dco).replace("  contents: read\n\n", "  contents: read\n\t\n")],
	];
};
const tabLine = "tabs can't indent YAML";
// A matrix added to a new gated job in each gated workflow and to jobs a table names, and the strategies
// of spikes.yml's run job and ci.yml's shards changed, its matrix a literal whose os names a self-hosted
// runner among them: each row a file, the job and its source.
const strategyRows = (
	sourceOf: (file: string) => string,
): (readonly [string, string, string])[] => {
	const matrix = ["strategy:", "  matrix:", "    x: [1, 2]"];
	const linux = "    runs-on: ubuntu-24.04\n";
	const header = matrix.map((line) => `    ${line}\n`).join("");
	const changed = (file: string, id: string, before: string, after: string) =>
		[file, id, inJobText(sourceOf(file), id, before, after)] as const;
	const added = (file: string, id: string) => changed(file, id, linux, `${linux}${header}`);
	const spikesFile = ".github/workflows/spikes.yml";
	const fromPlan = `      matrix: \${{ fromJSON(needs.plan.outputs.matrix) }}\n`;
	return [
		...gatedWorkflows.map(
			(file) =>
				[file, "x", `${sourceOf(file)}${newGatedJob("runs-on: ubuntu-24.04", ...matrix)}`] as const,
		),
		added(".github/workflows/ci.yml", "cheap"),
		added(".github/workflows/dco.yml", "dco"),
		added(".github/workflows/pr-title.yml", "pr-title"),
		added(".github/workflows/security.yml", "approval-binding"),
		added(spikesFile, "plan"),
		changed(spikesFile, "run", "      fail-fast: false\n", "      fail-fast: true\n"),
		changed(spikesFile, "run", fromPlan, `${fromPlan}      max-parallel: 1\n`),
		changed(spikesFile, "run", fromPlan, "      matrix:\n        os: [self-hosted]\n"),
		changed(".github/workflows/ci.yml", "spike-run", "max-parallel: 4\n", "max-parallel: 5\n"),
	];
};
// ci.yml's required job with its receipt upload left out, and run on success alone, so a run whose
// report failed uploads no receipt.
const receiptChanges = (ci: string): string[] => {
	const upload = ci.slice(ci.indexOf("      - name: Upload verification receipt\n"));
	return [
		ci.replace(upload, ""),
		ci.replace(upload, upload.replace("        if: always()\n", "        if: success()\n")),
	];
};
// dco.yml's on with a type left out, a paths filter and branches-ignore, and ci.yml's push branches with
// the spike runs' branches added: each row a file and its source.
const onRows = (sourceOf: (file: string) => string): (readonly [string, string])[] => {
	const dcoFile = ".github/workflows/dco.yml";
	const ciFile = ".github/workflows/ci.yml";
	const types = "    types: [opened, synchronize, reopened]\n";
	const dco = sourceOf(dcoFile);
	return [
		[dcoFile, dco.replace(types, "    types: [opened]\n")],
		[dcoFile, dco.replace(types, `${types}    paths: ['src/**']\n`)],
		[dcoFile, dco.replace(types, `${types}    branches-ignore: [main]\n`)],
		[
			ciFile,
			sourceOf(ciFile).replace(
				"  push:\n    branches: [main]\n",
				"  push:\n    branches: [main, 'spikes-run/**']\n",
			),
		],
	];
};
// A new workflow's job of a checkout alone, named dco, id'd dco, and id'd dco under another name.
const dcoJobs = [
	workflow(pr).replace("  a:\n", "  a:\n    name: dco\n"),
	workflow(pr).replace("  a:\n", "  dco:\n"),
	workflow(pr).replace("  a:\n", "  dco:\n    name: x\n"),
];
const protectedLine = "protected check name belongs to its required workflow job";
// A new workflow's job of a checkout alone, and a new gated job in each gated workflow, named or id'd by
// a protected name in another case, an id under a name of its own too: each row a file and its source.
const protectedCases = (sourceOf: (file: string) => string): (readonly [string, string])[] => {
	const file = ".github/workflows/x.yml";
	const named = ["Required", "REQUIRED", "Required checks", "DCO", "Dco", "PR-Title", "PR-TITLE"];
	const ids = ["Required", "DCO", "PR-TITLE"];
	const linux = "runs-on: ubuntu-24.04";
	const job = (name: string): string => `  a:\n    name: ${name}\n`;
	const ided = newGatedJob("name: x", linux).replace("  x:\n", "  Required:\n");
	return [
		...named.map((name) => [file, workflow(pr).replace("  a:\n", job(name))] as const),
		...ids.map((id) => [file, workflow(pr).replace("  a:\n", `  ${id}:\n`)] as const),
		...ids.map((id) => [file, workflow(pr).replace("  a:\n", `  ${id}:\n    name: x\n`)] as const),
		...gatedWorkflows.flatMap((owner) => [
			[owner, `${sourceOf(owner)}${newGatedJob("name: DCO", linux)}`] as const,
			[owner, `${sourceOf(owner)}${ided}`] as const,
			[owner, `${sourceOf(owner)}${newGatedJob("name: PR-Title", linux)}`] as const,
		]),
	];
};
// A protected name with a dotless i (U+0131) or a dotted capital I (U+0130), which toLowerCase() reads
// apart from it where toUpperCase(), and a ruleset that folds case so, may not.
const asciiTexts = ["requ\u0131red", "pr-t\u0131tle", "REQU\u0130RED"];
// Each of those as the name of security.yml's job, and of a new gated job in each gated workflow, and as
// the id of a new gated job in each gated workflow under a name of its own: each row a file, the job and
// its source.
const asciiRows = (sourceOf: (file: string) => string): (readonly [string, string, string])[] => {
	const security = ".github/workflows/security.yml";
	const named = "    name: Approval statement binding (500 runs per channel)\n";
	const linux = "runs-on: ubuntu-24.04";
	return asciiTexts.flatMap((text) => [
		[
			security,
			"approval-binding",
			sourceOf(security).replace(named, `    name: ${text}\n`),
		] as const,
		...gatedWorkflows.map(
			(file) => [file, "x", `${sourceOf(file)}${newGatedJob(`name: ${text}`, linux)}`] as const,
		),
		...gatedWorkflows.map(
			(file) => [file, text, `${sourceOf(file)}${newJob(`"${text}"`, "name: x", linux)}`] as const,
		),
	]);
};
const asciiLine = (id: string): string => `${id}'s name and id may hold no letter outside ASCII`;
// ci.yml's required job named by the literal, quoted or not, or by no name, under which a draft's run,
// of cheap's checks alone, reports as the check the merge rule requires.
const requiredNames = (ci: string): string[] => {
	const reviewed = `    name: \${{ github.event.pull_request.draft && 'required (draft)' || 'required' }}\n`;
	return ["    name: required\n", "    name: 'required'\n", '    name: "required"\n', ""].map(
		(name) => ci.replace(reviewed, name),
	);
};
const requiredLine = "must preserve required job execution controls";
// rust-toolchain.toml with another channel, a moving one, and a path to a toolchain of its own.
const rustChanges = (text: string): string[] => [
	text.replace('channel = "1.95.0"', 'channel = "1.96.0"'),
	text.replace('channel = "1.95.0"', 'channel = "stable"'),
	text.replace('channel = "1.95.0"', 'channel = "nightly-2026-11-01"'),
	text.replace("[toolchain]\n", '[toolchain]\npath = "./toolchain"\n'),
];
const rustLine =
	"rust-toolchain.toml must hold its reviewed text, with channel 1.95.0, the Rust every workflow sets up";
// setup-node's version from a file, another literal, an expression, and none.
const nodeForms = [
	"        with:\n          node-version-file: .node-version\n",
	"        with:\n          node-version: 24.1.0\n",
	`        with:\n          node-version: \${{ matrix.node }}\n`,
	"",
];
const nodeLine = (id: string): string => `${id}'s setup-node must take node-version: 26.13.1 alone`;
// Each setup-node step of the given workflows with each of those in place of the reviewed Node: each
// row a file, the job and its source.
const nodeRows = (
	sourceOf: (file: string) => string,
	workflows: readonly string[],
): (readonly [file: string, id: string, source: string])[] =>
	workflows.flatMap((file) => {
		const source = sourceOf(file);
		const pinned = "        with:\n          node-version: 26.13.1\n";
		const rows: (readonly [string, string, string])[] = [];
		for (let at = source.indexOf(pinned); at >= 0; at = source.indexOf(pinned, at + 1)) {
			const id = [...source.slice(0, at).matchAll(/\n {2}([\w-]+):\n/g)].at(-1)?.[1] ?? "";
			for (const form of nodeForms) {
				rows.push([file, id, source.slice(0, at) + form + source.slice(at + pinned.length)]);
			}
		}
		return rows;
	});
// How many setup-node steps the given workflows hold.
const nodeSteps = (sourceOf: (file: string) => string, workflows: readonly string[]): number =>
	workflows.flatMap((file) => sourceOf(file).match(/ uses: actions\/setup-node@/g) ?? []).length;
// pr-title.yml with a new gated job skipped by its if, and with its pr-title job needing it.
const newJobs = (prTitle: string): string[] => {
	const added = [
		"  x:",
		"    if: false",
		"    runs-on: ubuntu-24.04",
		"    steps:",
		`      - uses: ${pin("actions/checkout")}`,
		"        with:",
		"          persist-credentials: false",
		"      - run: node tools/verify/gate.ts",
		"",
	].join("\n");
	return [
		`${prTitle}${added}`,
		`${inJobText(prTitle, "pr-title", "  pr-title:\n", "  pr-title:\n    needs: x\n")}${added}`,
	];
};
// A workflow's last step, which runs `run`, left out, skipped, softened, run with || true, given
// another run text and given HEAD_SHA as the base's.
const lastStepChanges = (source: string, run: string): string[] => {
	const at = source.lastIndexOf("      - env:\n");
	const line = `        run: ${run}\n`;
	const head = `HEAD_SHA: \${{ github.event.pull_request.head.sha }}`;
	const base = `HEAD_SHA: \${{ github.event.pull_request.base.sha }}`;
	return [
		source.slice(0, at),
		source.replace(line, `        if: false\n${line}`),
		source.replace(line, `        continue-on-error: true\n${line}`),
		source.replace(line, `        run: ${run} || true\n`),
		source.replace(line, "        run: node tools/ci-checks/src/x.ts\n"),
		source.slice(0, at) + source.slice(at).replace(head, base),
	];
};
// A command word that BASH_CMDS maps to git or pnpm, read from a step's env value or from the
// workflow's name, in ci.yml's reserved job and in another workflow's job after the pre-install check,
// with no shell, bash and sh: each row a file, its source and the job.
const commandTableRows = (ci: string): (readonly [string, string, string])[] =>
	[
		["/usr/bin/git", "0 checkout main -- ."],
		["/usr/local/bin/pnpm", "0 add left-pad"],
	].flatMap(([path, words]) =>
		[undefined, "bash", "sh"].flatMap((shell) => {
			const own = shell === undefined ? [] : [`  shell: ${shell}`];
			const fromEnv = [
				"- env:",
				`    RATE: ${path}`,
				...own,
				"  run: |",
				`    printenv RATE | { read -r BASH_CMDS; ${words}; }`,
			];
			const fromName = [
				...(shell === undefined ? ["- run: |"] : [`- shell: ${shell}`, "  run: |"]),
				`    printenv GITHUB_WORKFLOW | { read -r BASH_CMDS; ${words}; }`,
			];
			const other = (lines: readonly string[]): string =>
				workflow(pr, [
					...checkout,
					"- run: node tools/verify/gate.ts",
					"- run: node tools/verify/preinstall.ts",
					...lines,
				]);
			const named = (source: string): string =>
				`name: ${path}\n${source.replace(/^name: .*\n/, "")}`;
			return [
				[".github/workflows/ci.yml", inReserved(ci, fromEnv), "reserved"],
				[".github/workflows/ci.yml", named(inReserved(ci, fromName)), "reserved"],
				["x.yml", other(fromEnv), "a"],
				["x.yml", named(other(fromName)), "a"],
			] as const;
		}),
	);

// ci.yml's heavy job's browser steps, each as its text: the one whose output names the cache's path,
// the cache, and the install that uses what it restores.
const heavyBrowserSteps = (ci: string): string[] => {
	const heavyAt = ci.indexOf("\n  heavy:\n");
	const stepAt = (marker: string): number =>
		ci.lastIndexOf("      - ", ci.indexOf(marker, heavyAt));
	return ci
		.slice(stepAt("        id: browser-setup\n"), stepAt("        id: heavy-test\n"))
		.split(/(?=^ {6}- )/m);
};
// A step of no job's pins whose output names a browser cache's path: the checkout's root.
const unpinnedSetup = [
	"      - id: browser-setup",
	"        run: |",
	'          echo "required=true" >> "$GITHUB_OUTPUT"',
	'          echo "path=." >> "$GITHUB_OUTPUT"',
	"",
].join("\n");

// Workflows holding one step or job form the policy doesn't read, each with the line that refuses it.
const unreadForms = (gate: string): (readonly [string, string, string])[] => {
	const gated = (...lines: string[]): string =>
		workflow(pr, [...checkout, `- run: ${gate}`, ...lines]);
	const inJobHeader = (lines: string): string =>
		gated("- run: node tools/x.ts").replace(
			"    runs-on: ubuntu-24.04\n",
			`    runs-on: ubuntu-24.04\n${lines}`,
		);
	const check = "- run: node tools/verify/preinstall.ts";
	const jobKeys =
		"a may hold only name, permissions, needs, if, runs-on, concurrency, outputs, env, defaults, steps, timeout-minutes, strategy, continue-on-error and container";
	return [
		[
			"with as an expression",
			workflow(pr, [
				`- uses: ${pin("actions/checkout")}`,
				`  with: \${{ fromJSON('{"path":"x"}') }}`,
				`- run: ${gate}`,
			]),
			"a's step with must be a mapping",
		],
		[
			"env as an expression",
			gated(`- env: \${{ fromJSON(needs.x.outputs.env) }}`, "  run: node tools/x.ts"),
			"a's step env must be a mapping",
		],
		[
			"an insert key",
			gated(
				check,
				`- uses: ${pin("pnpm/action-setup")}`,
				"  with:",
				`    "\${{ insert }}": \${{ fromJSON('{"run_install":true}') }}`,
			),
			"a's step with names must hold no expression",
		],
		[
			"a step NODE_OPTIONS",
			gated("- env:", "    NODE_OPTIONS: --require=./x", "  run: node tools/x.ts"),
			"a's step env may not set NODE_OPTIONS, NODE_PATH, BASH_ENV or ENV, which make Node or bash load a file before a step's command",
		],
		[
			"another pnpm version",
			gated(check, `- uses: ${pin("pnpm/action-setup")}`, "  with:", "    version: 9"),
			"pnpm/action-setup may set only cache",
		],
		[
			"another pnpm version, its input named in capitals",
			gated(check, `- uses: ${pin("pnpm/action-setup")}`, "  with:", "    Version: 9"),
			"pnpm/action-setup may set only cache",
		],
		[
			"setup-node after the gate",
			gated(`- uses: ${pin("actions/setup-node")}`, "  with:", "    node-version: 26.13.1"),
			"a may set up Node only before the reserved gate",
		],
		[
			"a step key Run",
			gated("- name: x", "  Run: node tools/x.ts"),
			"a's steps may hold only id, if, name, uses, run, working-directory, shell, with, env, continue-on-error and timeout-minutes",
		],
		["a job services", inJobHeader("    services:\n      db:\n        image: x\n"), jobKeys],
		["a job environment", inJobHeader("    environment: release\n"), jobKeys],
		[
			"a job with uses",
			workflow(pr, []).replace(
				"    runs-on: ubuntu-24.04\n    steps:",
				`    uses: ${pinAt("actions/checkout", "/.github/workflows/x.yml")}`,
			),
			"a must not call a reusable workflow",
		],
	];
};

const cratesSelected = "contains(fromJSON(needs.changes.outputs.areas), 'rust:crates')";

for (const [state, between] of [
	["as they are", ""],
	[
		"with another step between them",
		`      - name: Show the Rust version\n        if: ${cratesSelected}\n        run: rustc --version\n`,
	],
] as const) {
	describe(`the Rust steps of the full job ${state}`, () => {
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
		// Each edit stays inside its own step.
		const stepChange = (name: string, edit: (text: string) => string): string => {
			const before = step(name);
			return ciJobChange(source(), "full", before, edit(before));
		};

		// The job's steps are held as one list, so another step is refused even where these two are right.
		it(between === "" ? "accepts both steps" : "refuses the other step alone", () => {
			const problems = checkWorkflow(file, source(), toolchain);
			const listed = "full must run after the reserved gate exactly its reviewed list of steps, ";
			expect(problems.map((problem) => problem.includes(listed))).toEqual(
				between === "" ? [] : [true],
			);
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
			// The first command pinned behind the download is the one it names.
			expect(checkWorkflow(file, changed, toolchain).join("\n")).toContain(
				`${refusal}cargo fetch --locked`,
			);
		});
	});
}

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

	// The trusted gate and pre-install check run first, and the same gate and pre-install check run
	// with --root on the admitted source before its install there.
	const gateStep =
		"      - name: Reserved paths and execution inputs\n        run: node tools/verify/gate.ts\n";
	const trustedCheck =
		"      - name: Pre-install script check\n        run: node tools/verify/preinstall.ts\n";
	const sourceGate =
		"      - name: Reserved paths and execution inputs of the source\n        run: node tools/verify/gate.ts --root source\n";
	const sourceCheck =
		"      - name: Pre-install script check of the source\n        run: node tools/verify/preinstall.ts --root source\n";
	const admit = "      - name: Admit the exact owner PR head\n";
	const admitted = "        run: node tools/ci-checks/src/native-store.ts admit\n";
	const sourceCheckout = "          path: source\n          persist-credentials: false\n";
	const setup = `      - name: Set up pnpm\n        uses: ${pin("pnpm/action-setup")}\n`;

	it("runs the gate and the pre-install check first, and both on the source before its install", () => {
		const text = source();
		const at = (part: string): number => text.indexOf(part);
		const parts = [gateStep, trustedCheck, sourceGate, sourceCheck, setup];
		expect(parts.map((part) => text.split(part).length)).toEqual([2, 2, 2, 2, 2]);
		expect(text).toContain(gateStep + trustedCheck + admit);
		expect(at("native-store.ts verify-source")).toBeLessThan(at(sourceGate));
		expect(text).toContain(sourceGate + sourceCheck + setup);
	});

	it.each([
		["the gate removed", (text: string) => text.replace(gateStep, "")],
		[
			"the gate after the admission",
			(text: string) => text.replace(gateStep, "").replace(admitted, admitted + gateStep),
		],
		["the trusted check removed", (text: string) => text.replace(trustedCheck, "")],
		[
			"the trusted check after the source checkout",
			(text: string) =>
				text.replace(trustedCheck, "").replace(sourceCheckout, sourceCheckout + trustedCheck),
		],
		[
			"only the source check before pnpm",
			(text: string) => text.replace(trustedCheck, "").replace(setup, setup + trustedCheck),
		],
		["the source gate removed", (text: string) => text.replace(sourceGate, "")],
		["the source check removed", (text: string) => text.replace(sourceCheck, "")],
		[
			"the source check without --root",
			(text: string) => text.replace("preinstall.ts --root source", "preinstall.ts"),
		],
		[
			"the checks in the other order",
			(text: string) => text.replace(sourceGate + sourceCheck, sourceCheck + sourceGate),
		],
	] as const)("refuses %s", (_name, mutate) => {
		const mutated = mutate(source());
		expect(mutated).not.toBe(source());
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
			"trusted native receipt contract",
		);
	});

	it("allows the second checkout and the source install only in the exact contract", () => {
		const elsewhere = checkWorkflow(".github/workflows/unrelated.yml", source(), toolchain);
		const install = "pnpm install --frozen-lockfile";
		expect(elsewhere).toEqual(
			expect.arrayContaining([
				expect.stringContaining("native-store must not check out again after the reserved gate"),
				expect.stringContaining(
					`native-store must run node tools/verify/preinstall.ts as the last command before ${install}`,
				),
				expect.stringContaining(`native-store's ${install} step may set only its name, if and run`),
			]),
		);
		// In the exact contract, the source install may not move to another folder either.
		const moved = source().replace("working-directory: source", "working-directory: other");
		expect(checkWorkflow(file, moved, toolchain).join("\n")).toContain(
			`native-store's ${install} step may set only its name, if and run`,
		);
	});
});

// The supervisor's dispatch keeps the same order: the trusted gate and pre-install check first, then
// the admitted source verified, and the same gate and pre-install check on it with --root before
// pnpm starts.
describe("the native supervisor's gate and its admitted source's checks", () => {
	const file = ".github/workflows/native-supervisor.yml";
	const source = (): string => read(file).replaceAll("\r\n", "\n");
	const gateStep =
		"      - name: Reserved paths and execution inputs\n        run: node tools/verify/gate.ts\n";
	const trustedCheck =
		"      - name: Pre-install script check\n        run: node tools/verify/preinstall.ts\n";
	const sourceCheckout = "          path: source\n          persist-credentials: false\n";
	const verification = [
		"      - name: Verify the source checkout",
		"        env:",
		`          NATIVE_SUPERVISOR_PR: \${{ steps.source.outputs.pr }}`,
		`          NATIVE_SUPERVISOR_HEAD: \${{ steps.source.outputs.head }}`,
		`          NATIVE_SUPERVISOR_CONTROL_SHA: \${{ inputs.controlSha }}`,
		"        run: node tools/ci-checks/src/native-supervisor.ts verify-source",
		"",
	].join("\n");
	const sourceGate =
		"      - name: Reserved paths and execution inputs of the source\n        run: node tools/verify/gate.ts --root source\n";
	const sourceCheck =
		"      - name: Pre-install script check of the source\n        run: node tools/verify/preinstall.ts --root source\n";
	const setup = `      - name: Set up pinned pnpm\n        uses: ${pin("pnpm/action-setup")}\n`;
	const admit = "      - name: Admit the exact owner PR head\n";
	const admitted = "        run: node tools/ci-checks/src/native-supervisor.ts admit\n";
	const contract =
		"native-supervisor.yml must exactly match the trusted native supervisor contract";

	it("runs the gate and the pre-install check first, then the source's verification, gate and pre-install check before pnpm", () => {
		const text = source();
		expect(checkWorkflow(file, text, toolchain)).toEqual([]);
		const at = (part: string): number => text.indexOf(part);
		const parts = [gateStep, trustedCheck, verification, sourceGate, sourceCheck, setup];
		expect(parts.map((part) => text.split(part).length)).toEqual([2, 2, 2, 2, 2, 2]);
		expect(text).toContain(gateStep + trustedCheck + admit);
		expect(at(admitted)).toBeLessThan(at("          path: source\n"));
		expect(at("          path: source\n")).toBeLessThan(at(verification));
		expect(text).toContain(verification + sourceGate + sourceCheck + setup);
		expect(at(setup)).toBeLessThan(at("native-supervisor.ts run"));
	});

	it.each([
		["the gate removed", (text: string) => text.replace(gateStep, "")],
		[
			"the gate after the admission",
			(text: string) => text.replace(gateStep, "").replace(admitted, admitted + gateStep),
		],
		["the trusted check removed", (text: string) => text.replace(trustedCheck, "")],
		[
			"the trusted check after the source checkout",
			(text: string) =>
				text.replace(trustedCheck, "").replace(sourceCheckout, sourceCheckout + trustedCheck),
		],
		[
			"only the source check before pnpm",
			(text: string) => text.replace(trustedCheck, "").replace(setup, setup + trustedCheck),
		],
		["the source verification removed", (text: string) => text.replace(verification, "")],
		[
			"the source gate before the verification",
			(text: string) => text.replace(verification + sourceGate, sourceGate + verification),
		],
		["the source gate removed", (text: string) => text.replace(sourceGate, "")],
		["the source check removed", (text: string) => text.replace(sourceCheck, "")],
		[
			"the source gate without --root",
			(text: string) => text.replace("gate.ts --root source", "gate.ts"),
		],
		[
			"the source check without --root",
			(text: string) => text.replace("preinstall.ts --root source", "preinstall.ts"),
		],
		[
			"the checks in the other order",
			(text: string) => text.replace(sourceGate + sourceCheck, sourceCheck + sourceGate),
		],
		[
			"pnpm set up before the checks",
			(text: string) =>
				text.replace(sourceGate + sourceCheck + setup, setup + sourceGate + sourceCheck),
		],
		[
			"an install in the source before its checks",
			(text: string) =>
				text.replace(
					sourceGate,
					`      - working-directory: source\n        run: pnpm install --frozen-lockfile\n${sourceGate}`,
				),
		],
	] as const)("refuses %s", (_name, mutate) => {
		const mutated = mutate(source());
		expect(mutated).not.toBe(source());
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(contract);
	});

	it("allows the second checkout and its checks before pnpm only in the exact contract", () => {
		const elsewhere = checkWorkflow(".github/workflows/unrelated.yml", source(), toolchain);
		expect(elsewhere).toEqual(
			expect.arrayContaining([
				expect.stringContaining(
					"native-supervisor must not check out again after the reserved gate",
				),
			]),
		);
		expect(elsewhere.join("\n")).not.toContain(contract);
		// Elsewhere the source's check alone doesn't count before pnpm.
		const sourceOnly = source().replace(trustedCheck, "");
		expect(checkWorkflow(".github/workflows/unrelated.yml", sourceOnly, toolchain)).toEqual(
			expect.arrayContaining([
				expect.stringContaining(
					"native-supervisor must run node tools/verify/preinstall.ts before pnpm/action-setup",
				),
			]),
		);
	});
});

// The nightly approval binding run gates m2, which holds no gate of its own, from its own commit:
// the gate and the pre-install check first, then m2 checked out at source/, its Node pin compared
// with its own commit's, and the same gate and pre-install check on it with --root before pnpm starts.
describe("the nightly approval binding run's gate and its m2 checkout's checks", () => {
	const file = ".github/workflows/nightly.yml";
	const source = (): string => read(file).replaceAll("\r\n", "\n");
	const gateStep =
		"      - name: Reserved paths and execution inputs\n        run: node tools/verify/gate.ts\n";
	const trustedCheck =
		"      - name: Pre-install script check\n        run: node tools/verify/preinstall.ts\n";
	const m2Checkout = [
		"      - name: Check out m2",
		`        uses: ${pin("actions/checkout")}`,
		"        with:",
		"          persist-credentials: false",
		"          ref: m2",
		"          path: source",
		"",
	].join("\n");
	const nodePin =
		"      - name: Node version pin of m2\n        run: node tools/ci-checks/src/node-pin.ts --root source\n";
	const m2Gate =
		"      - name: Reserved paths and execution inputs of m2\n        run: node tools/verify/gate.ts --root source\n";
	const m2Check =
		"      - name: Pre-install script check of m2\n        run: node tools/verify/preinstall.ts --root source\n";
	const setup = `      - uses: ${pin("pnpm/action-setup")}\n        with:\n          cache: \${{ github.ref == 'refs/heads/main' }}\n`;
	const m2Install =
		"      - working-directory: source\n        run: pnpm install --frozen-lockfile\n";
	const trusted = `ref: \${{ github.sha }}`;
	const contract = "nightly.yml must exactly match the reviewed nightly approval binding contract";

	it("runs the gate and the pre-install check on its own commit first, then checks m2 out at source/, compares its Node pin and runs the gate and pre-install check on it before pnpm", () => {
		const text = source();
		expect(checkWorkflow(file, text, toolchain)).toEqual([]);
		const parts = [trusted, gateStep, trustedCheck, m2Checkout, nodePin, m2Gate, m2Check, setup];
		expect([...parts, m2Install].map((part) => text.split(part).length)).toEqual(Array(9).fill(2));
		expect(text.indexOf(trusted)).toBeLessThan(text.indexOf(gateStep));
		expect(text).toContain(parts.slice(1).join("") + m2Install);
	});

	it.each([
		["the gate removed", (text: string) => text.replace(gateStep, "")],
		[
			"the gate after the m2 checkout",
			(text: string) =>
				text.replace(gateStep + trustedCheck + m2Checkout, m2Checkout + gateStep + trustedCheck),
		],
		["the trusted check removed", (text: string) => text.replace(trustedCheck, "")],
		[
			"the trusted check after the m2 checkout",
			(text: string) => text.replace(trustedCheck + m2Checkout, m2Checkout + trustedCheck),
		],
		[
			"only m2's check before pnpm",
			(text: string) => text.replace(trustedCheck, "").replace(setup, setup + trustedCheck),
		],
		["the Node pin check removed", (text: string) => text.replace(nodePin, "")],
		[
			"the Node pin check after m2's gate",
			(text: string) => text.replace(nodePin + m2Gate, m2Gate + nodePin),
		],
		["the m2 gate removed", (text: string) => text.replace(m2Gate, "")],
		["the m2 check removed", (text: string) => text.replace(m2Check, "")],
		[
			"the m2 gate without --root",
			(text: string) => text.replace("gate.ts --root source", "gate.ts"),
		],
		[
			"the m2 check without --root",
			(text: string) => text.replace("preinstall.ts --root source", "preinstall.ts"),
		],
		[
			"the checks in the other order",
			(text: string) => text.replace(m2Gate + m2Check, m2Check + m2Gate),
		],
		[
			"pnpm set up before the checks",
			(text: string) => text.replace(m2Gate + m2Check + setup, setup + m2Gate + m2Check),
		],
		[
			"an install in m2 before its checks",
			(text: string) => text.replace(m2Gate, m2Install + m2Gate),
		],
		["the controls checked out from m2", (text: string) => text.replace(trusted, "ref: m2")],
		["m2 checked out at the root", (text: string) => text.replace("          path: source\n", "")],
		[
			"another branch checked out",
			(text: string) => text.replace("          ref: m2\n", "          ref: m3\n"),
		],
		[
			"the install at the root",
			(text: string) => text.replace(m2Install, "      - run: pnpm install --frozen-lockfile\n"),
		],
		[
			"the binding check outside m2",
			(text: string) =>
				text.replace("working-directory: source/apps/hub", "working-directory: apps/hub"),
		],
		[
			"fewer runs per channel",
			(text: string) =>
				text.replace(
					'DRAFTYAK_APPROVAL_BINDING_RUNS: "10000"',
					'DRAFTYAK_APPROVAL_BINDING_RUNS: "500"',
				),
		],
		["another command", (text: string) => `${text}      - run: echo synthetic-extra\n`],
	] as const)("refuses %s", (_name, mutate) => {
		const mutated = mutate(source());
		expect(mutated).not.toBe(source());
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(contract);
	});

	it("allows the second checkout and the install in it only in the exact contract", () => {
		const elsewhere = checkWorkflow(".github/workflows/unrelated.yml", source(), toolchain);
		const install = "pnpm install --frozen-lockfile";
		expect(elsewhere).toEqual(
			expect.arrayContaining([
				expect.stringContaining(
					"approval-binding must not check out again after the reserved gate",
				),
				expect.stringContaining(
					`approval-binding must run node tools/verify/preinstall.ts as the last command before ${install}`,
				),
				expect.stringContaining(
					`approval-binding's ${install} step may set only its name, if and run`,
				),
			]),
		);
		expect(elsewhere.join("\n")).not.toContain(contract);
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
      - name: Set up Node
        uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 26.13.1
      - name: Reserved paths and execution inputs
        run: node tools/verify/gate.ts
      - name: Pre-install script check
        run: node tools/verify/preinstall.ts
      - name: Set up pnpm
        uses: pnpm/action-setup@ea17c68df8912ef543352723c149a84f56e3d413 # v6.1.0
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
	// A comment at the job indent opens the next job.
	const next = source.slice(start + header.length).search(/\n {2}(?:#|[a-z][a-z0-9-]*:\n)/);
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
	["reserved-required", `\${{ steps.areas.outputs.reserved-required }}`],
	["reserved-heavy-matrix", `\${{ steps.areas.outputs.reserved-heavy-matrix }}`],
	["gate-tests", `\${{ steps.areas.outputs.gate-tests }}`],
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
		expect(unheld(checkWorkflow("x.yml", source, toolchain))).toEqual([]);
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
		`Reserved heavy (\${{ matrix.id }})`,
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
			"      - if: needs.changes.outputs.docs-only != 'true'\n        env:\n          DRAFTYAK_GATE_TESTS",
			"      - if: false\n        env:\n          DRAFTYAK_GATE_TESTS",
		],
		[
			"cheap condition removal",
			"      - if: needs.changes.outputs.docs-only != 'true'\n        env:\n          DRAFTYAK_GATE_TESTS",
			"      - env:\n          DRAFTYAK_GATE_TESTS",
		],
		[
			"cheap gate tests switched off",
			`          DRAFTYAK_GATE_TESTS: \${{ needs.changes.outputs.gate-tests }}\n        run: pnpm verify --profile cheap\n`,
			"          DRAFTYAK_GATE_TESTS: 'false'\n        run: pnpm verify --profile cheap\n",
		],
		[
			"cheap gate tests variable removal",
			`        env:\n          DRAFTYAK_GATE_TESTS: \${{ needs.changes.outputs.gate-tests }}\n        run: pnpm verify --profile cheap\n`,
			"        run: pnpm verify --profile cheap\n",
		],
		[
			"Windows gate tests switched off",
			"&& needs.changes.outputs.gate-tests != 'false' &&",
			"&& needs.changes.outputs.gate-tests == 'false' &&",
		],
		[
			"Windows gate tests condition removal",
			" && needs.changes.outputs.gate-tests != 'false' && ",
			" && ",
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
		[
			"Rust checks condition",
			"        if: contains(fromJSON(needs.changes.outputs.areas), 'rust:crates')\n        env:\n          CARGO_NET_OFFLINE",
			"        if: false\n        env:\n          CARGO_NET_OFFLINE",
		],
		["Rust checks replacement", "verify.ts --profile rust", "verify.ts --profile default"],
		["Rust checks online", "          CARGO_NET_OFFLINE: 'true'\n", ""],
		[
			"unlocked Rust download",
			"cargo fetch --locked --manifest-path",
			"cargo fetch --manifest-path",
		],
		[
			"desktop library removal",
			"run: sudo apt-get update && sudo apt-get install",
			"run: echo sudo apt-get update && echo sudo apt-get install",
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
		// The reserved jobs and the opted-in steps.
		[
			"reserved unit proof without the flag",
			"        env:\n          DRAFTYAK_RESERVED_TESTS: '1'\n        run: node tools/verify/reserved-proof.ts --tier unit\n",
			"        run: node tools/verify/reserved-proof.ts --tier unit\n",
		],
		[
			"Windows reserved unit proof without the flag",
			"Write-Output \"Docker engine platform: $dockerOs\"\n      - name: Opt-in reserved unit suites and their execution proof\n        env:\n          DRAFTYAK_RESERVED_TESTS: '1'\n",
			'Write-Output "Docker engine platform: $dockerOs"\n      - name: Opt-in reserved unit suites and their execution proof\n',
		],
		[
			"reserved proof replaced",
			"run: node tools/verify/reserved-proof.ts --tier unit",
			"run: echo reserved-proof-disabled",
		],
		[
			"inventory check removal",
			"        run: node tools/ci-checks/src/reserved-inventory.ts\n",
			"",
		],
		[
			"heavy proof without the flag",
			"          DRAFTYAK_RESERVED_TESTS: '1'\n          DRAFTYAK_STRICT_SKIPS: '1'\n",
			"          DRAFTYAK_STRICT_SKIPS: '1'\n",
		],
		[
			"heavy proof without strict skips",
			"          DRAFTYAK_STRICT_SKIPS: '1'\n          RESERVED_PACKAGE:",
			"          RESERVED_PACKAGE:",
		],
		[
			"heavy proof of another package",
			`RESERVED_PACKAGE: \${{ matrix.package }}`,
			"RESERVED_PACKAGE: spikes/kit",
		],
		[
			"heavy proof narrowed by a filter",
			'--tier heavy --within "$RESERVED_PACKAGE"',
			'--tier heavy "--filter=./$RESERVED_PACKAGE"',
		],
		[
			"heavy proof replaced",
			'node tools/verify/reserved-proof.ts --tier heavy --within "$RESERVED_PACKAGE"',
			"echo reserved-proof-disabled",
		],
		[
			"heavy proof skipped for a package",
			'if [ -z "$RESERVED_PACKAGE" ]; then',
			'if [ -n "$RESERVED_PACKAGE" ]; then',
		],
		[
			"reserved job condition",
			"    if: needs.changes.outputs.docs-only != 'true'\n    runs-on: ubuntu-24.04\n    timeout-minutes: 15\n",
			"    if: false\n    runs-on: ubuntu-24.04\n    timeout-minutes: 15\n",
		],
		[
			"reserved runner",
			"    if: needs.changes.outputs.docs-only != 'true'\n    runs-on: ubuntu-24.04\n    timeout-minutes: 15\n",
			"    if: needs.changes.outputs.docs-only != 'true'\n    runs-on: self-hosted\n    timeout-minutes: 15\n",
		],
		[
			"Windows reserved runner",
			"    runs-on: windows-2025\n    timeout-minutes: 20\n",
			"    runs-on: self-hosted\n    timeout-minutes: 20\n",
		],
		[
			"required without the reserved jobs",
			"needs: [changes, cheap, full, spikes, heavy, windows, windows-tests, windows-gate-tests, windows-hub-tests, windows-hub-mail-tests, macos, reserved, reserved-windows, reserved-heavy]",
			"needs: [changes, cheap, full, spikes, heavy, windows, windows-tests, windows-gate-tests, windows-hub-tests, windows-hub-mail-tests, macos]",
		],
		[
			"required without the reserved heavy job",
			"needs: [changes, cheap, full, spikes, heavy, windows, windows-tests, windows-gate-tests, windows-hub-tests, windows-hub-mail-tests, macos, reserved, reserved-windows, reserved-heavy]",
			"needs: [changes, cheap, full, spikes, heavy, windows, windows-tests, windows-gate-tests, windows-hub-tests, windows-hub-mail-tests, macos, reserved, reserved-windows]",
		],
		// The gate, the pre-install check and the commands they guard.
		[
			"changes gate removal",
			"      - name: Reserved paths and execution inputs\n        run: node tools/verify/gate.ts\n      - id: source\n        run: node tools/ci-checks/src/verification-receipt.ts capture\n      - id: areas\n",
			"      - id: source\n        run: node tools/ci-checks/src/verification-receipt.ts capture\n      - id: areas\n",
		],
		[
			"changes source replacement",
			"run: node tools/ci-checks/src/verification-receipt.ts capture",
			"run: echo source-disabled",
		],
		["changes areas replacement", "run: node tools/ci-checks/src/changes.ts", "run: echo areas"],
		[
			"changes areas input",
			`HEAD_SHA: \${{ github.event.pull_request.head.sha || github.sha }}`,
			"HEAD_SHA: unchecked",
		],
		[
			"full pre-install check removal",
			"      - name: Pre-install script check\n        run: node tools/verify/preinstall.ts\n",
			"",
		],
		[
			"cheap pre-install check condition",
			"        if: needs.changes.outputs.docs-only != 'true'\n        run: node tools/verify/preinstall.ts\n",
			"        if: false\n        run: node tools/verify/preinstall.ts\n",
		],
		[
			"required gate removal",
			"      - name: Reserved paths and execution inputs\n        run: node tools/verify/gate.ts\n      - name: Require selected Hub crash recovery on Windows and macOS",
			"      - name: Require selected Hub crash recovery on Windows and macOS",
		],
		["required receipt input", `CI_NEEDS: \${{ toJSON(needs) }}`, "CI_NEEDS: '{}'"],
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
			"windows-gate-tests",
			"windows-hub-tests",
			"windows-hub-mail-tests",
			"windows",
			"macos",
			"reserved",
			"reserved-windows",
			"reserved-heavy",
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
				"windows-gate-tests",
				"windows-hub-tests",
				"windows-hub-mail-tests",
				"macos",
				"reserved",
				"reserved-windows",
				"reserved-heavy",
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
					{ run: "node tools/verify/gate.ts" },
					{ run: "node tools/ci-checks/src/pr-meta.ts" },
					{ run: 'node tools/vendor-guard/src/cli.ts --commits "$BASE_SHA..$HEAD_SHA"' },
					{ run: "node tools/ci-checks/src/commit-identity.ts" },
				],
			},
		});
		// Pin the job and whole validation steps: conditions, soft failure or input changes bypass checks.
		const prTitle = jobs("pr-title.yml")["pr-title"] as { steps: unknown[] };
		expect(Object.keys(prTitle)).toEqual(["runs-on", "timeout-minutes", "steps"]);
		// And dco's: a job-level continue-on-error would pass the run while its check fails.
		expect(Object.keys(jobs("dco.yml").dco as object)).toEqual([
			"runs-on",
			"timeout-minutes",
			"steps",
		]);
		expect(prTitle.steps.slice(3)).toEqual([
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
		// And dco's check step whole, as a condition or a soft failure there would skip it too.
		expect((jobs("dco.yml").dco as { steps: unknown[] }).steps.slice(3)).toEqual([
			{
				env: {
					BASE_SHA: `\${{ github.event.pull_request.base.sha }}`,
					HEAD_SHA: `\${{ github.event.pull_request.head.sha }}`,
				},
				run: "node tools/ci-checks/src/dco.ts",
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

	it("opts only the reserved jobs' proofs into the reserved suites", () => {
		type Step = Record<string, unknown> & { env?: Record<string, unknown>; run?: string };
		type Job = { env?: Record<string, unknown>; if?: string; steps: Step[] };
		const parsed = (name: string) =>
			parseYaml(read(`.github/workflows/${name}`)).value as {
				env?: Record<string, unknown>;
				jobs: Record<string, Job>;
			};
		const ci = parsed("ci.yml");
		const flag = "DRAFTYAK_RESERVED_TESTS";
		// Ordinary jobs and steps run as every other checkout does, so lint, typecheck and the default
		// tests leave reserved suites out and their logs never hold one.
		const envs = [ci.env?.[flag], ...Object.values(ci.jobs).map((job) => job.env?.[flag])];
		expect(envs.filter((value) => value !== undefined)).toEqual([]);
		const flagged = Object.entries(ci.jobs).flatMap(([job, { steps }]) =>
			steps.filter((step) => step.env?.[flag] !== undefined).map((step) => ({ job, step })),
		);
		expect(flagged.map(({ job, step }) => [job, step.env?.[flag]])).toEqual([
			["reserved", "1"],
			["reserved-windows", "1"],
			["reserved-heavy", "1"],
		]);
		expect(ci.jobs.cheap?.steps.at(-2)).toEqual({
			if: "needs.changes.outputs.docs-only != 'true'",
			env: { DRAFTYAK_GATE_TESTS: `\${{ needs.changes.outputs.gate-tests }}` },
			run: "pnpm verify --profile cheap",
		});
		// Each reserved heavy shard proves one package's heavy suites, from the job's matrix entry,
		// under strict skips; a shard without a package says so and passes. The spike shards opt
		// nothing in.
		const heavyProof = flagged.find(({ job }) => job === "reserved-heavy")?.step;
		expect(heavyProof?.env).toEqual({
			[flag]: "1",
			DRAFTYAK_STRICT_SKIPS: "1",
			RESERVED_PACKAGE: `\${{ matrix.package }}`,
		});
		expect(heavyProof?.if).toBeUndefined();
		expect(heavyProof?.run).toBe(
			[
				'if [ -z "$RESERVED_PACKAGE" ]; then',
				'  echo "reserved heavy: no reserved package has a heavy inventory row, so nothing ran"',
				"  exit 0",
				"fi",
				'node tools/verify/reserved-proof.ts --tier heavy --within "$RESERVED_PACKAGE"',
				"",
			].join("\n"),
		);
		expect(ci.jobs["reserved-heavy"]?.steps.at(-1)).toBe(heavyProof);
		expect((ci.jobs["reserved-heavy"] as { strategy?: unknown } | undefined)?.strategy).toEqual({
			"fail-fast": false,
			matrix: `\${{ fromJSON(needs.changes.outputs.reserved-heavy-matrix) }}`,
		});
		expect(ci.jobs["reserved-heavy"]?.if).toBe(
			"needs.changes.outputs.docs-only != 'true' && (github.event_name != 'pull_request' || !github.event.pull_request.draft)",
		);
		// Its own job and log: after the gate, the inventory check, then the unit suites opted in with
		// their proof.
		const reserved = ci.jobs.reserved;
		expect(reserved?.if).toBe("needs.changes.outputs.docs-only != 'true'");
		expect(reserved?.steps[0]).toMatchObject({ with: { "fetch-depth": 0 } });
		expect(reserved?.steps.slice(4).map((step) => step.run ?? step.uses)).toEqual([
			"node tools/ci-checks/src/reserved-inventory.ts",
			"node tools/verify/preinstall.ts",
			expect.stringMatching(/^pnpm\/action-setup@/),
			"pnpm install --frozen-lockfile",
			"node tools/verify/reserved-proof.ts --tier unit",
		]);
		expect(reserved?.steps[4]).toMatchObject({
			if: "github.event_name == 'pull_request'",
			env: {
				BASE_SHA: `\${{ github.event.pull_request.base.sha || github.event.before }}`,
				BASE_REPO: `\${{ github.repository }}`,
				HEAD_REPO: `\${{ github.event.pull_request.head.repo.full_name }}`,
				HEAD_REF: `\${{ github.event.pull_request.head.ref }}`,
			},
		});
		const unitProof = {
			name: "Opt-in reserved unit suites and their execution proof",
			env: { [flag]: "1" },
			run: "node tools/verify/reserved-proof.ts --tier unit",
		};
		expect(reserved?.steps.at(-1)).toEqual(unitProof);
		// The same proof on Windows, wherever the windows job runs but for the app's crates alone, after
		// the same engine warm-up.
		const windows = ci.jobs.windows;
		const reservedWindows = ci.jobs["reserved-windows"];
		expect(reservedWindows).toMatchObject({
			"runs-on": "windows-2025",
			if: "needs.changes.outputs.docs-only != 'true' && (github.ref == 'refs/heads/main' || (github.event_name == 'pull_request' && !github.event.pull_request.draft) || (github.event_name != 'pull_request' && (needs.changes.outputs.native-transport == 'true' || (contains(fromJSON(needs.changes.outputs.areas), 'heavy:...{./apps/hub}') || contains(fromJSON(needs.changes.outputs.areas), 'heavy:./apps/hub')))))",
		});
		expect(windows?.if?.replace(` || ${cratesSelected}`, "")).toBe(reservedWindows?.if);
		expect(reservedWindows?.steps.at(-1)).toEqual(unitProof);
		const warmUp = (job: Job | undefined) =>
			job?.steps.find((step) => step.name === "Initialize the Windows container service");
		expect(warmUp(reservedWindows)).toEqual(warmUp(windows));
		expect(warmUp(windows)).toBeDefined();
		// spikes.yml runs no step opted in: its heavy step is the same for every spike.
		expect(read(".github/workflows/spikes.yml")).not.toMatch(new RegExp(flag, "i"));
		const heavyStep = parsed("spikes.yml").jobs.run?.steps.find(
			(step) => step.name === "test:heavy",
		);
		expect(heavyStep?.run).toBe(
			[
				'heavy=(pnpm --filter "./spikes/$SPIKE" --fail-if-no-match run test:heavy)',
				'read -r -a tests <<< "$TESTS"',
				`if [ "\${#tests[@]}" -gt 0 ]; then heavy+=(-- "\${tests[@]}"); fi`,
				`if [ "$XVFB" = true ]; then heavy=(xvfb-run --auto-servernum "\${heavy[@]}"); fi`,
				`"\${heavy[@]}"`,
				"",
			].join("\n"),
		);
		// The flag never brings the live or device tier into a workflow.
		const scripts = files.flatMap((file) =>
			Object.values(parsed(path.basename(file)).jobs).flatMap((job) =>
				(job.steps ?? []).map((step) => String(step.run ?? "")),
			),
		);
		expect(
			scripts.filter((script) => /test:(?:live|device)|--(?:live|device)\b/.test(script)),
		).toEqual([]);
	});

	it("runs Windows on ready non-doc PRs and captures the tested source in every contributing job after its gate", () => {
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
			"needs.changes.outputs.docs-only != 'true' && (github.ref == 'refs/heads/main' || (github.event_name == 'pull_request' && !github.event.pull_request.draft) || (github.event_name != 'pull_request' && (needs.changes.outputs.native-transport == 'true' || contains(fromJSON(needs.changes.outputs.areas), 'rust:crates') || (contains(fromJSON(needs.changes.outputs.areas), 'heavy:...{./apps/hub}') || contains(fromJSON(needs.changes.outputs.areas), 'heavy:./apps/hub')))))",
		);
		expect(
			ci.windows?.steps.find((step) => step.run === "pnpm verify --profile windows-core"),
		).toEqual({
			run: "pnpm verify --profile windows-core",
			env: { TURBO_CONCURRENCY: "1" },
		});
		expect(ci.windows?.steps.at(-2)?.run).toBe(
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
			"windows-gate-tests",
			"windows-hub-tests",
			"windows-hub-mail-tests",
			"macos",
			"reserved",
			"reserved-windows",
			"reserved-heavy",
		]) {
			const job = ci[name];
			expect(job?.outputs?.source, name).toBe(`\${{ steps.source.outputs.source }}`);
			const steps = job?.steps ?? [];
			expect(steps[0], name).toMatchObject({
				with: { ref: `\${{ github.sha }}`, "persist-credentials": false },
			});
			expect(steps[2], name).toEqual({
				name: "Reserved paths and execution inputs",
				run: "node tools/verify/gate.ts",
			});
			const capture = steps.findIndex((step) => step.id === "source");
			expect(capture, name).toBe(3);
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
			}
			// Nor may spikes.yml soften its job, reviewed without continue-on-error, or a step, which is
			// then no step its job's list holds.
			const file = ".github/workflows/spikes.yml";
			const spikes = read(file).replaceAll("\r\n", "\n");
			const softJob = spikes.replace(
				"  run:\n    needs: plan\n",
				`  run:\n    continue-on-error: ${value}\n    needs: plan\n`,
			);
			expect(softJob).not.toBe(spikes);
			const softened = checkWorkflow(file, softJob, toolchain);
			expect([softened.length, softened.join("\n").includes(controlsLine("run"))]).toEqual([
				1,
				true,
			]);
			const softStep = spikes.replace(
				"      - name: Restore Node binaries\n",
				`      - name: Restore Node binaries\n        continue-on-error: ${value}\n`,
			);
			expect(softStep).not.toBe(spikes);
			const found = checkWorkflow(file, softStep, toolchain);
			expect([found.length, found.join("\n").includes(heldLine("run"))]).toEqual([1, true]);
			// Its Docker step, which the policy reads whole for the braces in its quotes, is read as any
			// other step once softened.
			const docker = spikes.replace(
				"      - name: Docker engine\n",
				`      - name: Docker engine\n        continue-on-error: ${value}\n`,
			);
			expect(docker).not.toBe(spikes);
			expect(checkWorkflow(file, docker, toolchain).join("\n")).toContain(
				"run must not expand a word after the reserved gate",
			);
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

	it("allows push to spikes-run/**, evidence uploads, read-only jobs and github.sha through env", () => {
		const steps = [
			`- uses: ${pin("actions/upload-artifact")}`,
			"  with:",
			"    path: spikes/*/evidence/",
		];
		const source = (...lines: string[]): string =>
			workflow(
				["push:", "  branches: ['spikes-run/**']"],
				[...checkout, "- run: node tools/verify/gate.ts", ...steps, ...lines],
			).replace("    runs-on:", "    permissions:\n      contents: read\n    runs-on:");
		const throughEnv = [
			"- env:",
			`    RUNNER: \${{ github.event_name }}`,
			`    HEAD_SHA: \${{ github.sha }}`,
			"  run: node tools/x.ts",
		];
		expect(unheld(checkWorkflow("x.yml", source(...throughEnv), "1.95.0"))).toEqual([]);
		// The shell expanding them after the gate is refused as any expansion there is, and only so.
		const echoed = unheld(
			checkWorkflow(
				"x.yml",
				source(...throughEnv.slice(0, -1), '  run: echo "$RUNNER $HEAD_SHA"'),
				"1.95.0",
			),
		);
		const expanded = echoed.join("\n").includes("a must not expand a word after the reserved gate");
		expect([echoed.length, expanded]).toEqual([1, true]);
		const inRun = unheld(
			checkWorkflow("x.yml", source(...run("github.event_name"), ...run("github.sha")), "1.95.0"),
		);
		// An expression's value is pasted into the text before the shell reads it, so it expands too.
		const expression =
			"a must not compute run or shell with an expression; pass the value through env";
		const expands =
			"a must not expand a word after the reserved gate, in any quoting, but in a step the policy reads whole";
		expect(
			inRun.map((problem) =>
				problem.replace(/^x\.yml:\d+: /, "").replace(/(?<=reads whole).*/, ""),
			),
		).toEqual([expands, expands, expression, expression]);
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
					expect(unheld(checkWorkflow(file, workflow(on), toolchain)), on.join("\n")).toEqual([]);
				}
				expect(unheld(checkWorkflow(file, tagged(["  paths: ['apps/**']"]), toolchain))).toEqual(
					[],
				);
				expect(
					unheld(checkWorkflow(file, tagged(["  paths-ignore: ['docs/**']"]), toolchain)),
				).toEqual([]);
			},
		);

		it.each(candidateFiles)("admits quoted own tag keys in %s", (file) => {
			for (const key of ["'tags'", '"tags"']) {
				const source = workflow(["push:", `  ${key}: ['m10-rc-*']`]);
				expect(unheld(checkWorkflow(file, source, toolchain))).toEqual([]);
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
				expect(unheld(checkWorkflow(file, upload("spikes/*/evidence/"), toolchain))).toEqual([]);
			},
		);
	});

	describe("the exact labels contract", () => {
		it("admits the reviewed nine-step source, gated like every other job, without executing future commands", () => {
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
					expect(unheld(checkWorkflow(file, source, toolchain))).toEqual([]);
				}
			},
		);

		it.each(["x.yml", ".github/workflows/release.yml", ".github/workflows/mobile.yml"])(
			"reads the contract's steps without its write grant as they run, outside labels.yml, in %s",
			(file) => {
				// No step is reviewed whole outside labels.yml, and no table holds its on, its name, its
				// checkout, its steps or its job's condition there: its metadata command names a script with
				// no run before it, no subcommand pnpm runs as reviewed, and its last step gives gh a token by
				// a name no other reviewed step sets; nothing else is refused.
				const found = checkWorkflow(file, labelsChange("      issues: write\n", ""), toolchain);
				expect(found.map((problem) => problem.replace(/^[^:]+:\d+: /, ""))).toEqual([
					...(file === ".github/workflows/release.yml" ? [releaseLine] : []),
					expect.stringContaining(onLine),
					expect.stringContaining(titleLine("name")),
					expect.stringMatching(new RegExp(`^${checkoutLine("sync-labels")}:`)),
					expect.stringMatching(new RegExp(`^${heldLine("sync-labels")},`)),
					expect.stringMatching(new RegExp(`^${controlsLine("sync-labels")}:`)),
					expect.stringMatching(
						/^install commands must be exactly pnpm install --frozen-lockfile, or the reviewed Intel macOS pnpm step, and any other package manager command pnpm /,
					),
					"sync-labels's step env may hold only names the reviewed workflows give a step, none of which has a program load a file or take its settings",
				]);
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
			["Node override", "node-version: 26.13.1", "node-version: '26'"],
			["Node version file", "node-version: 26.13.1", "node-version-file: .node-version"],
			[
				"pnpm override",
				"      - name: Install locked dependencies",
				"        with:\n          version: '11'\n      - name: Install locked dependencies",
			],
			[
				"gate removed",
				"      - name: Reserved paths and execution inputs\n        run: node tools/verify/gate.ts\n",
				"",
			],
			[
				"pre-install check removed",
				"      - name: Pre-install script check\n        run: node tools/verify/preinstall.ts\n",
				"",
			],
			[
				"pnpm set up before the check",
				"      - name: Pre-install script check\n        run: node tools/verify/preinstall.ts\n      - name: Set up pnpm\n        uses: pnpm/action-setup@ea17c68df8912ef543352723c149a84f56e3d413 # v6.1.0\n",
				"      - name: Set up pnpm\n        uses: pnpm/action-setup@ea17c68df8912ef543352723c149a84f56e3d413 # v6.1.0\n      - name: Pre-install script check\n        run: node tools/verify/preinstall.ts\n",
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
			"Reserved paths and execution inputs",
			"Pre-install script check",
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

		it("requires exactly nine ordered steps without artifacts or an earlier token step", () => {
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
		// A path after the repository, even an empty one, is read for the action it names.
		[
			"a checkout spelled with a slash before the @, without persist-credentials",
			workflow(pr, [`- uses: ${pinAt("actions/checkout", "/")}`]),
			"actions/checkout needs persist-credentials: false",
		],
		[
			"a checkout spelled with a slash before the @, by its pin",
			workflow(pr, [`- uses: ${pinAt("actions/checkout", "/")}`]),
			"uses must be owner/repo@<40-hex SHA> # <version>",
		],
		[
			"an upload of the checkout spelled with a slash before the @",
			workflow(pr, [`- uses: ${pinAt("actions/upload-artifact", "/")}`, "  with:", "    path: ."]),
			"never",
		],
		[
			"Rust spelled with a slash before the @, on another toolchain",
			workflow(pr, [
				`- uses: ${pinAt("dtolnay/rust-toolchain", "/")}`,
				"  with:",
				"    toolchain: nightly",
			]),
			"dtolnay/rust-toolchain needs toolchain: 1.95.0",
		],
		[
			"a checkout from a path in its repository",
			workflow(pr, [
				`- uses: ${pinAt("actions/checkout", "/sub")}`,
				"  with:",
				"    persist-credentials: false",
			]),
			"uses may name a path in an action's repository only as actions/cache/restore or actions/cache/save",
		],
		...["//restore", "/./restore", "/../checkout", "/restore/"].map((sub) => [
			`actions/cache${sub}`,
			workflow(pr, [...checkout, `- uses: ${pinAt("actions/cache", sub)}`]),
			"uses must be owner/repo@<40-hex SHA> # <version>",
		]),
		// GitHub takes a step's uses only as a string, so a list or a mapping names no action read.
		...(
			[
				["a flow list", ["- uses: [some/action@main]"]],
				["a block list", ["- uses:", "    - some/action@main"]],
				["a mapping", ["- uses:", "    action: some/action@main"]],
			] as const
		).map(([shape, uses]) => [
			`a uses that is ${shape}`,
			workflow(pr, [...checkout, "- run: node tools/verify/gate.ts", ...uses]),
			"uses must be owner/repo@<40-hex SHA> # <version>",
		]),
		["YAML outside the subset", workflow(pr, ["- uses: &pin x"]), "unsupported YAML syntax"],
		["a lone CR", workflow(["push:", "  branches: [main] #\r    tags: ['v*']"]), "U+000D"],
	])("refuses %s", (_, source, problem) => {
		expect(checkWorkflow("x.yml", source, "1.95.0").join("\n")).toContain(problem);
	});

	it("accepts the reviewed sub-actions of actions/cache", () => {
		for (const sub of ["/restore", "/save"]) {
			const step = [
				`- uses: ${pinAt("actions/cache", sub)}`,
				...(sub === "/save" ? ["  if: github.ref == 'refs/heads/main'"] : []),
				"  with:",
				"    path: .cache/draftyak/node",
				"    key: k",
			];
			for (const steps of [
				[...checkout, ...step],
				[...checkout, "- run: node tools/verify/gate.ts", ...step],
			]) {
				expect(
					unheld(checkWorkflow("x.yml", workflow(pr, steps), toolchain)),
					steps.join(" "),
				).toEqual([]);
			}
		}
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
		["shard identity", `SHARD_ID: \${{ matrix.id }}`, "SHARD_ID: arbitrary"],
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
		["Node version source", "node-version: 26.13.1", "node-version: latest"],
		["Node version file", "node-version: 26.13.1", "node-version-file: .node-version"],
		["package setup", `cache: \${{ github.ref == 'refs/heads/main' }}`, "cache: false"],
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
		["changed reported name", `name: Reserved heavy (\${{ matrix.id }})`, "name: Reserved heavy"],
		[
			"path-valued reported name",
			`name: Reserved heavy (\${{ matrix.id }})`,
			`name: Reserved heavy (\${{ matrix.package }})`,
		],
		["missing changes dependency", "    needs: changes\n", "    needs: [changes, spike-run]\n"],
		[
			"draft runs",
			" && (github.event_name != 'pull_request' || !github.event.pull_request.draft)",
			"",
		],
		["fail-fast", "fail-fast: false", "fail-fast: true"],
		[
			"matrix source",
			"fromJSON(needs.changes.outputs.reserved-heavy-matrix)",
			"fromJSON(needs.changes.outputs.spike-matrix)",
		],
		[
			"pre-install check removal",
			"      - name: Pre-install script check\n        run: node tools/verify/preinstall.ts\n",
			"",
		],
		["locked install", "pnpm install --frozen-lockfile", "pnpm install --no-frozen-lockfile"],
		[
			"source capture removal",
			"run: node tools/ci-checks/src/verification-receipt.ts capture",
			"run: echo source-disabled",
		],
		["self-hosted runner", "runs-on: ubuntu-24.04", "runs-on: self-hosted"],
		["Windows runner", "runs-on: ubuntu-24.04", "runs-on: windows-2025"],
		["shorter timeout", "timeout-minutes: 30", "timeout-minutes: 1"],
		["head checkout", `ref: \${{ github.sha }}`, `ref: \${{ github.event.pull_request.head.sha }}`],
		["Node version source", "node-version: 26.13.1", "node-version: latest"],
		["Node version file", "node-version: 26.13.1", "node-version-file: .node-version"],
	])("rejects reserved heavy %s", (_, before, after) => {
		const mutated = ciJobChange(source(), "reserved-heavy", before, after);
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
	it.each([
		["cheap", 90],
		["full", 30],
		["windows", 90],
		["macos", 30],
	] as const)("holds the %s job to its %i minutes", (job, minutes) => {
		expect(checkWorkflow(file, source(), toolchain)).toEqual([]);
		for (const other of [minutes - 1, minutes + 1]) {
			const drifted = ciJobChange(
				source(),
				job,
				`    timeout-minutes: ${minutes}\n`,
				`    timeout-minutes: ${other}\n`,
			);
			expect(checkWorkflow(file, drifted, toolchain).join("\n")).toMatch(
				/must preserve (?:the native runner and|its) time budget/,
			);
		}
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

// Every job that runs a command, in any workflow, runs the reserved gate first, and the
// pre-install check is the last command before each install. Each refusal starts from the real
// file, which passes.
// A workflow committed with a NEL in a comment before a step, as a repository whose .gitattributes gives
// the workflows ISO-8859-1 working copies: the blob holds the NEL, and its working copy reads U+FFFD there.
const nel = "\u0085";
const encoded = (): { readonly dir: string; readonly file: string; remove(): void } => {
	const repo = tempRepo();
	const file = ".github/workflows/x.yml";
	repo.write(".gitattributes", ".github/workflows/*.yml working-tree-encoding=ISO-8859-1\n");
	const text = workflow(pr, [
		`# a comment${nel}      - run: node tools/x.ts`,
		...checkout,
		"- run: node tools/verify/gate.ts",
	]);
	repo.write(file, Buffer.from(text, "latin1"));
	repo.commit("a workflow in ISO-8859-1");
	return { dir: repo.dir, file, remove: repo.remove };
};
// The root .gitattributes with a rule that gives a workflow an encoding, a filter, its line ends or its
// text conversion.
const workflowAttributes = [
	".github/workflows/*.yml working-tree-encoding=ISO-8859-1",
	".github/workflows/** filter=x",
	"*.yml eol=crlf",
	".github/** -text",
	".github/workflows/ci.yml text",
];
const attributesLine =
	".gitattributes must hold its reviewed text, which gives no workflow an encoding, filter or line-end rule that its working copy would read differently from its committed text";
const otherAttributes = (file: string): string =>
	`${file}: no other .gitattributes may sit at the root or in .github, whose rules would reach the workflows`;
const longS = String.fromCodePoint(0x17f);
const dotlessI = String.fromCodePoint(0x131);

describe("the committed workflows, and the attributes that could change their working copies", () => {
	it("reads each workflow as committed, so an encoding its .gitattributes gives the working copy can't hide the NEL the blob holds", () => {
		const repo = encoded();
		try {
			const blob = committed(repo.dir, repo.file);
			const copy = readFileSync(path.join(repo.dir, repo.file), "utf8");
			expect([blob.includes(nel), copy.includes(nel), copy.includes("\uFFFD")]).toEqual([
				true,
				false,
				true,
			]);
			expect(checkWorkflow(repo.file, blob, toolchain).join("\n")).toContain(
				"U+0085 is not a supported line break or space",
			);
			expect(checkGitattributes(".gitattributes", committed(repo.dir, ".gitattributes"))).toEqual([
				attributesLine,
			]);
		} finally {
			repo.remove();
		}
	});

	it("refuses U+FFFD in a workflow, as it refuses NEL, LS and PS", () => {
		const ci = read(".github/workflows/ci.yml");
		const comment = "# Every job runs the reserved gate";
		expect(ci).toContain(comment);
		for (const at of ["Every", "job"]) {
			const changed = ci.replace(comment, comment.replace(at, `${at}\uFFFD`));
			expect(checkWorkflow(".github/workflows/ci.yml", changed, toolchain).join("\n")).toContain(
				"U+FFFD stands for bytes read in another encoding, which may hide a line break",
			);
		}
	});

	it("holds the root .gitattributes to its reviewed text, and refuses another at the root or in .github", () => {
		const tracked = committedPaths(root).filter(gitattributesFile);
		expect(tracked).toContain(".gitattributes");
		for (const file of tracked)
			expect([file, checkGitattributes(file, read(file))]).toEqual([file, []]);
		const text = read(".gitattributes");
		for (const line of workflowAttributes) {
			expect([line, checkGitattributes(".gitattributes", `${text}${line}\n`)]).toEqual([
				line,
				[attributesLine],
			]);
		}
		for (const file of [
			".github/.gitattributes",
			".github/workflows/.gitattributes",
			".GitHub/workflows/.gitattributes",
			".GITATTRIBUTES",
		]) {
			expect([file, checkGitattributes(file, "").length]).toEqual([file, 1]);
		}
		// One in another folder applies to that folder's files alone.
		expect(checkGitattributes("packages/x/test/fixtures/.gitattributes", "* -text\n")).toEqual([]);
		// With a long s, which case-insensitive APFS is taken to read as an s, at the root and in .github:
		// read as a .gitattributes, as a checkout there reads it, and refused as another one there, even
		// with the reviewed text.
		for (const file of [`.gitattribute${longS}`, `.github/.gitattribute${longS}`]) {
			expect([file, gitattributesFile(file), checkGitattributes(file, text)]).toEqual([
				file,
				true,
				[otherAttributes(file)],
			]);
		}
		// Another name is no .gitattributes.
		for (const file of [".gitattribute", ".gitattributes.txt", `.github/x.gitattribute${longS}`]) {
			expect([file, gitattributesFile(file)]).toEqual([file, false]);
		}
		// With a dotless i, which caseFree reads as an i though no supported file system is taken to: read
		// as a .gitattributes too, and refused at the root and in .github, so the hold errs toward refusing.
		expect(caseFree(dotlessI)).toBe("i");
		const dotless = ".gitattributes".replaceAll("i", dotlessI);
		for (const file of [dotless, `.github/${dotless}`]) {
			expect([file, gitattributesFile(file), checkGitattributes(file, text)]).toEqual([
				file,
				true,
				[otherAttributes(file)],
			]);
		}
		// A name that only looks close is none: with a Cyrillic i, which caseFree reads as itself, or a
		// dotted capital I, which it reads as an i and a combining dot.
		for (const look of [0x456, 0x130].map((point) => String.fromCodePoint(point))) {
			const name = ".gitattributes".replaceAll("i", look);
			for (const file of [name, `.github/${name}`]) {
				expect([file, gitattributesFile(file)]).toEqual([file, false]);
			}
		}
		// In a folder caseFree reads as .github, with a dotless i and in any case, or below it: refused
		// there too. One in a folder that only looks close applies to that folder's files alone.
		for (const file of [
			`.g${dotlessI}thub/.gitattributes`,
			`.G${dotlessI}THUB/workflows/.gitattributes`,
			`.GitHub/${dotless}`,
		]) {
			expect([file, gitattributesFile(file), checkGitattributes(file, text)]).toEqual([
				file,
				true,
				[otherAttributes(file)],
			]);
		}
		for (const look of [0x456, 0x130].map((point) => String.fromCodePoint(point))) {
			const file = `.g${look}thub/.gitattributes`;
			expect([file, checkGitattributes(file, text)]).toEqual([file, []]);
		}
	});
});

const pnpmJsTwin = (file: string): string =>
	`${file}: .github/pnpm-js may be tracked in no other spelling, which a case-insensitive file system checks out over its reviewed files`;

describe("the reserved gate and the pre-install check in workflows", () => {
	const ciFile = ".github/workflows/ci.yml";
	const spikesFile = ".github/workflows/spikes.yml";
	const prTitleFile = ".github/workflows/pr-title.yml";
	const dcoFile = ".github/workflows/dco.yml";
	const nightlyFile = ".github/workflows/nightly.yml";
	const securityFile = ".github/workflows/security.yml";
	const ci = read(ciFile).replaceAll("\r\n", "\n");
	const spikes = read(spikesFile).replaceAll("\r\n", "\n");
	const prTitle = read(prTitleFile).replaceAll("\r\n", "\n");
	const dco = read(dcoFile).replaceAll("\r\n", "\n");
	const nightly = read(nightlyFile).replaceAll("\r\n", "\n");
	const security = read(securityFile).replaceAll("\r\n", "\n");
	const e2eFile = ".github/workflows/e2e.yml";
	const e2e = read(e2eFile).replaceAll("\r\n", "\n");
	const docsFile = ".github/workflows/docs.yml";
	const docs = read(docsFile).replaceAll("\r\n", "\n");
	const sources = new Map([
		[ciFile, ci],
		[spikesFile, spikes],
		[prTitleFile, prTitle],
		[dcoFile, dco],
		[nightlyFile, nightly],
		[securityFile, security],
		[e2eFile, e2e],
		[docsFile, docs],
	]);
	const sourceOf = (file: string): string => sources.get(file) ?? "";
	const gate = "node tools/verify/gate.ts";
	const preinstall = "node tools/verify/preinstall.ts";
	const install = "pnpm install --frozen-lockfile";
	const gateStep = `      - name: Reserved paths and execution inputs\n        run: ${gate}\n`;
	const captureStep =
		"      - id: source\n        run: node tools/ci-checks/src/verification-receipt.ts capture\n";
	const preinstallStep = `      - name: Pre-install script check\n        run: ${preinstall}\n`;
	const cheapPreinstall = `      - name: Pre-install script check\n        if: needs.changes.outputs.docs-only != 'true'\n        run: ${preinstall}\n`;
	const installStep = `      - run: ${install}\n`;
	const cheapInstall = `      - if: needs.changes.outputs.docs-only != 'true'\n        run: ${install}\n`;
	const census = `install commands must be exactly ${install}, or the reviewed Intel macOS pnpm step`;
	const ciJobs = [
		"changes",
		"cheap",
		"full",
		"spike-run",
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
		"required",
	];
	// Every job of the real workflows that runs a command; zizmor.yml's job uses actions alone.
	const gatedJobs: readonly (readonly [string, string])[] = [
		...ciJobs.map((id) => [ciFile, id] as const),
		[spikesFile, "plan"],
		[spikesFile, "run"],
		[prTitleFile, "pr-title"],
		[dcoFile, "dco"],
		[nightlyFile, "approval-binding"],
		[securityFile, "approval-binding"],
		[e2eFile, "linux"],
		[e2eFile, "macos"],
		[e2eFile, "windows"],
		[docsFile, "docs"],
	];
	const installs = [
		[ciFile, "cheap", cheapInstall, cheapPreinstall],
		[ciFile, "full", installStep, preinstallStep],
		[ciFile, "spike-run", installStep, preinstallStep],
		[ciFile, "heavy", installStep, preinstallStep],
		[ciFile, "windows", installStep, preinstallStep],
		[ciFile, "windows-tests", installStep, preinstallStep],
		[ciFile, "windows-gate-tests", installStep, preinstallStep],
		[ciFile, "windows-hub-tests", installStep, preinstallStep],
		[ciFile, "windows-hub-mail-tests", installStep, preinstallStep],
		[ciFile, "macos", installStep, preinstallStep],
		[ciFile, "reserved", installStep, preinstallStep],
		[ciFile, "reserved-windows", installStep, preinstallStep],
		[ciFile, "reserved-heavy", installStep, preinstallStep],
		[spikesFile, "run", installStep, preinstallStep],
		[securityFile, "approval-binding", installStep, preinstallStep],
		[e2eFile, "linux", installStep, preinstallStep],
		[e2eFile, "macos", installStep, preinstallStep],
		[e2eFile, "windows", installStep, preinstallStep],
		[docsFile, "docs", installStep, preinstallStep],
	] as const;
	const problems = (file: string, source: string): string =>
		checkWorkflow(file, source, toolchain).join("\n");
	const beside = (file: string, source: string): string =>
		unheld(checkWorkflow(file, source, toolchain)).join("\n");
	const first = (job: string): string =>
		`${job} must run the reserved gate (${gate}) first; only ${
			job === "run"
				? "checkout, setup-node and its reviewed start steps"
				: "checkout and setup-node"
		} may come before it`;
	// Replaces the first `before` inside one job of a workflow.
	const inJob = (source: string, job: string, before: string, after: string): string => {
		// After `jobs:`, since `defaults:` has a `run:` key too.
		const start = source.indexOf(`\n  ${job}:\n`, source.indexOf("\njobs:\n"));
		expect(start, job).toBeGreaterThan(0);
		const next = source.slice(start + 1).search(/\n {2}[\w-]+:\n/);
		const end = next < 0 ? source.length : start + 1 + next;
		const mutated = source.slice(start, end).replace(before, after);
		expect(mutated, `${job}: ${before}`).not.toBe(source.slice(start, end));
		return source.slice(0, start) + mutated + source.slice(end);
	};
	// A job `a` in another workflow: a checkout and the gate, then these lines.
	const job = (...lines: string[]): string =>
		workflow(pr, [...checkout, `- run: ${gate}`, ...lines]);
	const label = (step: Record<string, unknown>): string => {
		if (step.uses !== undefined) return String(step.uses).replace(/@.*/, "");
		const known: Record<string, string> = {
			[gate]: "gate",
			[preinstall]: "pre-install check",
			[install]: "install",
			"node tools/ci-checks/src/verification-receipt.ts capture": "source",
		};
		return known[String(step.run)] ?? String(step.id ?? step.name ?? step.run);
	};
	type Steps = { jobs: Record<string, { steps: Record<string, unknown>[] }> };

	it("passes the real ci.yml, spikes.yml, pr-title.yml, dco.yml, nightly.yml, security.yml, e2e.yml and docs.yml", () => {
		for (const [file, source] of sources) expect(problems(file, source), file).toBe("");
	});

	it("holds every gated job's steps after the gate to its reviewed list, whatever a step's words", () => {
		const rows = heldRows(sourceOf);
		expect(rows.length).toBe(installs.length * 5 + 11 + 16 * 2 + 2 + 1 + 3 + 2 + 2);
		for (const [file, source, id] of rows) {
			expect(source).not.toBe(file === "x.yml" ? "" : sourceOf(file));
			const found = problems(file, source).includes(heldLine(id));
			expect([file, id, source.length, found]).toEqual([file, id, source.length, true]);
		}
		// The real steps, each on its list.
		for (const [file, source] of sources) expect(problems(file, source), file).toBe("");
	});

	it("holds each gated job's if, needs and continue-on-error as reviewed, pr-title.yml to its one job, and commit-identity's and dco.ts's steps to their lists", () => {
		const rows = controlRows(sourceOf);
		expect(rows.length).toBe(54);
		for (const [file, id, source] of rows) {
			expect(source).not.toBe(sourceOf(file));
			const found = problems(file, source).includes(controlsLine(id));
			expect([file, id, source.length, found]).toEqual([file, id, source.length, true]);
		}
		// A new job in pr-title.yml, which its job may need, and which a skipped need skips too.
		const [alone = "", needed = ""] = newJobs(prTitle);
		for (const source of [alone, needed]) {
			expect(problems(prTitleFile, source)).toContain(
				"pr-title.yml may hold only its pr-title job",
			);
		}
		expect(problems(prTitleFile, needed)).toContain(controlsLine("pr-title"));
		// The identity rule's and the sign-off rule's steps, held as their lists hold them.
		for (const [file, id, source, run] of [
			[prTitleFile, "pr-title", prTitle, "node tools/ci-checks/src/commit-identity.ts"],
			[dcoFile, "dco", dco, "node tools/ci-checks/src/dco.ts"],
		] as const) {
			for (const [index, changed] of lastStepChanges(source, run).entries()) {
				expect(changed).not.toBe(source);
				const found = problems(file, changed).includes(heldLine(id));
				expect([file, index, found]).toEqual([file, index, true]);
			}
		}
		for (const [file, source] of sources) expect(problems(file, source), file).toBe("");
	});

	it("holds each gated job's checkout before the gate to its reviewed inputs", () => {
		const rows = checkoutChanges(sourceOf);
		// Every gated job's but nightly.yml's, whose checkout its contract holds.
		expect(rows.length).toBe((gatedJobs.length - 1) * 5 - 4);
		for (const [file, id, source] of rows) {
			expect(source).not.toBe(sourceOf(file));
			const found = problems(file, source).includes(checkoutLine(id));
			expect([file, id, source.length, found]).toEqual([file, id, source.length, true]);
		}
		// The real checkouts, each as reviewed.
		for (const [file, source] of sources) expect(problems(file, source), file).toBe("");
	});

	it("orders every ci.yml job: the gate first, the pre-install check before pnpm", () => {
		const { jobs } = parseYaml(ci).value as Steps;
		const head = ["actions/checkout", "actions/setup-node", "gate"];
		const pnpm = ["pre-install check", "pnpm/action-setup"];
		const warmUp = "Initialize the Windows container service";
		const unitProof = "Opt-in reserved unit suites and their execution proof";
		const platform = "Require the selected native platform";
		const rust = ["dtolnay/rust-toolchain", "Swatinem/rust-cache"];
		const prepare = [
			"offline-node",
			"browser-setup",
			"actions/cache/restore",
			"Install browser prerequisites",
			"actions/cache/save",
		];
		expect(
			Object.fromEntries(Object.entries(jobs).map(([id, { steps }]) => [id, steps.map(label)])),
		).toEqual({
			changes: [...head, "source", "areas", "native", "shards"],
			cheap: [
				...head,
				"source",
				"Docs-only checks, without an install",
				...pnpm,
				"actions/cache/restore",
				"install",
				"pnpm verify --profile cheap",
				"actions/cache/save",
			],
			full: [
				...head,
				"source",
				platform,
				...pnpm,
				"actions/cache/restore",
				...rust,
				"install",
				"pnpm build",
				"cargo-deny 0.20.2, checked against its published SHA-256",
				"Download the locked Rust dependencies",
				"Install the libraries the desktop app builds against",
				"desktop-app",
				"native",
				"actions/cache/save",
			],
			"spike-run": [
				...head,
				"node tools/ci-checks/src/heavy-shards.ts validate",
				...pnpm,
				"actions/cache/restore",
				...rust,
				"install",
				"pnpm build",
				...prepare,
				"heavy-test",
				"receipt",
				"actions/upload-artifact",
				"actions/cache/save",
			],
			spikes: [
				...head,
				"source",
				"Require every shard to succeed",
				"actions/download-artifact",
				"collect",
			],
			heavy: [
				...head,
				"source",
				...pnpm,
				"actions/cache/restore",
				...rust,
				"install",
				"pnpm build",
				"offline-node",
				"Fetch the locked crates/ sources for the offline schedule oracle",
				...prepare.slice(1),
				"heavy-test",
				"complete",
				"actions/cache/save",
			],
			windows: [
				...head,
				"source",
				platform,
				...rust,
				...pnpm,
				"actions/cache/restore",
				"install",
				warmUp,
				"pnpm verify --profile windows-core",
				"Native event pages on Windows",
				"store-crash",
				"plugin-supervisor",
				"desktop-app",
				"native",
				"actions/cache/save",
			],
			"windows-tests": [
				...head,
				"source",
				...rust,
				...pnpm,
				"actions/cache/restore",
				"install",
				warmUp,
				"pnpm verify --profile windows-tests",
				"actions/cache/save",
			],
			"windows-gate-tests": [
				...head,
				"source",
				...rust,
				...pnpm,
				"actions/cache/restore",
				"install",
				warmUp,
				"pnpm verify --profile windows-gate-tests",
				"actions/cache/save",
			],
			"windows-hub-tests": [
				...head,
				"source",
				...rust,
				...pnpm,
				"actions/cache/restore",
				"install",
				warmUp,
				"pnpm verify --profile windows-hub-tests",
				"actions/cache/save",
			],
			"windows-hub-mail-tests": [
				...head,
				"source",
				...rust,
				...pnpm,
				"actions/cache/restore",
				"install",
				warmUp,
				"pnpm verify --profile windows-hub-mail-tests",
				"actions/cache/save",
			],
			macos: [
				...head,
				"source",
				platform,
				...pnpm,
				...rust,
				"install",
				"store-crash",
				"plugin-supervisor",
				"desktop-app",
				"native",
			],
			reserved: [
				...head,
				"source",
				"Reserved-test inventory against the base",
				...pnpm,
				"install",
				unitProof,
			],
			"reserved-windows": [...head, "source", ...pnpm, "install", warmUp, unitProof],
			"reserved-heavy": [
				...head,
				"source",
				...pnpm,
				"install",
				"Opt-in reserved heavy suites and their execution proof",
			],
			required: [
				...head,
				"Require selected Hub crash recovery on Windows and macOS",
				"Write verification receipt and enforce required jobs",
				"actions/upload-artifact",
			],
		});
	});

	it("runs no gated entry after the heavy suites, in a spike shard, the heavy job or a reserved heavy shard, since a heavy suite may stage files that listed files name", () => {
		const { jobs } = parseYaml(ci).value as Steps;
		const runs = (job: string): string[] =>
			(jobs[job]?.steps ?? []).map((step) => String(step.run ?? ""));
		const heavyAt = (job: string): number =>
			runs(job).findIndex((run) => run.includes("tools/verify/turbo.ts run test:heavy"));
		const proofAt = (job: string): number =>
			runs(job).findIndex((run) => run.includes("tools/verify/reserved-proof.ts --tier heavy"));
		// The launchers, and the root scripts that start one.
		const gated =
			/tools\/verify\/(?:gate|preinstall|turbo|verify|reserved-proof|m0-prefetch)\.ts|spikes\/kit\/run\.ts|\bpnpm\s+(?:run\s+)?(?:lint|format|typecheck|test|build|verify(?::m0)?|m0:prefetch)\b/;
		expect(proofAt("spike-run")).toBe(-1);
		expect(proofAt("reserved-heavy")).toBe(runs("reserved-heavy").length - 1);
		expect(heavyAt("reserved-heavy")).toBe(-1);
		for (const job of ["spike-run", "heavy"]) {
			expect(heavyAt(job), job).toBeGreaterThan(0);
			expect(
				runs(job)
					.slice(heavyAt(job) + 1)
					.filter((run) => gated.test(run)),
				job,
			).toEqual([]);
		}
	});

	it("runs spikes.yml's gate after the run job's start steps and before pnpm, and its check right before the install", () => {
		const { jobs } = parseYaml(spikes).value as Steps;
		expect(jobs.plan?.steps.map(label)).toEqual([
			"actions/checkout",
			"actions/setup-node",
			"gate",
			"plan",
		]);
		const steps = jobs.run?.steps.map(label) ?? [];
		const at = (name: string): number => steps.indexOf(name);
		expect(steps.slice(0, at("gate") + 1)).toEqual([
			"start",
			"actions/checkout",
			"Test the item's commit, below the one that adds spikes/run.json",
			"Clear the committed evidence, so the artifact holds only this job's",
			"Turn off Spotlight indexing (macOS)",
			"actions/setup-node",
			"gate",
		]);
		// The pre-install check right after the gate, before pnpm starts, and again last before the
		// install.
		const last = steps.lastIndexOf("pre-install check");
		expect(at("pre-install check")).toBe(at("gate") + 1);
		expect(at("pre-install check")).toBeLessThan(at("pnpm/action-setup"));
		expect(at("pnpm/action-setup")).toBeLessThan(
			at("Install pnpm from .github/pnpm-js (Intel macOS)"),
		);
		expect(at("Docker engine")).toBeLessThan(last);
		expect(at("install")).toBe(last + 1);
		expect(at("heavy")).toBeGreaterThan(at("install"));
	});

	it("runs the approval binding workflows' gate after setup-node, and their check before pnpm", () => {
		const steps = (source: string): string[] =>
			((parseYaml(source).value as Steps).jobs["approval-binding"]?.steps ?? []).map(label);
		expect(steps(security)).toEqual([
			"actions/checkout",
			"actions/setup-node",
			"gate",
			"pre-install check",
			"pnpm/action-setup",
			"install",
			"pnpm build --filter=@draftyak/hub...",
			"Check approval statement binding",
		]);
		// nightly checks m2 out at source/ after its own gate and check, compares m2's Node pin with
		// its own, and checks m2 there before pnpm.
		expect(steps(nightly)).toEqual([
			"actions/checkout",
			"actions/setup-node",
			"gate",
			"pre-install check",
			"actions/checkout",
			"Node version pin of m2",
			"Reserved paths and execution inputs of m2",
			"Pre-install script check of m2",
			"pnpm/action-setup",
			"install",
			"pnpm build --filter=@draftyak/hub...",
			"Check approval statement binding",
		]);
	});

	it("keeps the approval binding workflows' env names to those two workflows", () => {
		const names = "  CI: 'true'\n  DRAFTYAK_APPROVAL_BINDING_RUNS: '1'\n";
		for (const [file, source] of sources) {
			if (file === nightlyFile || file === securityFile) continue;
			const mutated = source.replace(topEnv, `${topEnv}${names}`);
			expect(mutated, file).not.toBe(source);
			expect(problems(file, mutated), file).toContain(
				"env may hold only DO_NOT_TRACK and TURBO_TELEMETRY_DISABLED, since each reserved gate step inherits it",
			);
		}
		for (const file of [nightlyFile, securityFile]) {
			const moved = inJob(
				sourceOf(file),
				"approval-binding",
				"    runs-on:",
				"    env:\n      CI: 'true'\n    runs-on:",
			);
			expect(problems(file, moved), file).toContain(
				"approval-binding must not set env, since its reserved gate step inherits it",
			);
		}
	});

	it("runs pr-title.yml's and dco.yml's checks only after their gate", () => {
		const head = ["actions/checkout", "actions/setup-node", "gate"];
		const steps = (source: string, id: string) =>
			(parseYaml(source).value as Steps).jobs[id]?.steps ?? [];
		expect(steps(prTitle, "pr-title").map(label)).toEqual([
			...head,
			"node tools/ci-checks/src/pr-meta.ts",
			'node tools/vendor-guard/src/cli.ts --commits "$BASE_SHA..$HEAD_SHA"',
			"node tools/ci-checks/src/commit-identity.ts",
		]);
		expect(steps(dco, "dco").map(label)).toEqual([...head, "node tools/ci-checks/src/dco.ts"]);
		for (const [source, id] of [
			[prTitle, "pr-title"],
			[dco, "dco"],
		] as const) {
			expect(steps(source, id)[2], id).toEqual({
				name: "Reserved paths and execution inputs",
				run: gate,
			});
		}
	});

	it.each([
		[prTitleFile, "pr-title", "        run: node tools/ci-checks/src/commit-identity.ts\n"],
		[dcoFile, "dco", "        run: node tools/ci-checks/src/dco.ts\n"],
	] as const)(
		"refuses %s's %s job without its gate, or with the gate after its checks",
		(file, id, last) => {
			const source = sourceOf(file);
			expect(problems(file, source)).toBe("");
			const dropped = inJob(source, id, gateStep, "");
			expect(problems(file, dropped)).toContain(first(id));
			const moved = inJob(dropped, id, last, last + gateStep);
			expect(problems(file, moved)).toContain(first(id));
		},
	);

	it("needs the gate for every pinned action outside the inert four, alone after a checkout", () => {
		const inert = [
			"actions/checkout",
			"actions/cache",
			"actions/upload-artifact",
			"zizmorcore/zizmor-action",
		];
		const others = Object.keys(actionPins).filter((action) => !inert.includes(action));
		expect(others).toEqual([
			"actions/setup-node",
			"pnpm/action-setup",
			"dtolnay/rust-toolchain",
			"Swatinem/rust-cache",
			"actions/setup-java",
			"android-actions/setup-android",
			"actions/download-artifact",
		]);
		const inputs: Record<string, string[]> = {
			"dtolnay/rust-toolchain": ["  with:", `    toolchain: ${toolchain}`],
		};
		for (const action of others) {
			const steps = [...checkout, `- uses: ${pin(action)}`, ...(inputs[action] ?? [])];
			const found = checkWorkflow("x.yml", workflow(pr, steps), toolchain).join("\n");
			expect(found, action).toContain(first("a"));
		}
	});

	it("needs the gate in any workflow's job that runs a command, but not in a job of actions alone", () => {
		const command = "- run: node tools/x.ts";
		expect(unheld(checkWorkflow("x.yml", job(command), toolchain))).toEqual([]);
		for (const steps of [[...checkout, command], [command]]) {
			expect(checkWorkflow("x.yml", workflow(pr, steps), toolchain).join("\n")).toContain(
				first("a"),
			);
		}
		// A job of actions alone needs no gate, but as one no table holds whole it is refused, as any
		// job that runs no command but zizmor.yml's.
		const zizmor = [`- uses: ${pin("zizmorcore/zizmor-action")}`, "  with:", "    inputs: .github"];
		const actions = checkWorkflow("x.yml", workflow(pr, [...checkout, ...zizmor]), toolchain);
		expect(actions.join("\n")).not.toContain(first("a"));
		expect(actions.join("\n")).toContain(ungatedLine("a"));
		expect(unheld(actions)).toEqual([]);
		expect(
			checkWorkflow(
				".github/workflows/zizmor.yml",
				read(".github/workflows/zizmor.yml"),
				toolchain,
			),
		).toEqual([]);
		// An action that runs tools in the checkout needs the gate first as a command does:
		// rust-cache runs rustc and cargo metadata there.
		const uses = (action: string, ...inputs: string[]): string[] => [
			`- uses: ${pin(action)}`,
			...(inputs.length > 0 ? ["  with:", ...inputs.map((input) => `    ${input}`)] : []),
		];
		for (const steps of [
			uses("Swatinem/rust-cache"),
			[
				...uses("dtolnay/rust-toolchain", `toolchain: ${toolchain}`),
				...uses("Swatinem/rust-cache"),
			],
		]) {
			const alone = checkWorkflow("x.yml", workflow(pr, [...checkout, ...steps]), toolchain);
			expect(alone.join("\n"), steps.join(" ")).toContain(first("a"));
			// After the gate, rust-cache still restores only the reviewed workspaces, which another
			// workflow has none of.
			expect(
				unheld(checkWorkflow("x.yml", job(...steps), toolchain)).map((problem) =>
					problem.replace(/^x\.yml:\d+: /, ""),
				),
				steps.join(" "),
			).toEqual([
				"a's Swatinem/rust-cache may restore or download only into its reviewed paths",
				"a's Swatinem/rust-cache may save a cache only on main's runs, as github.ref == 'refs/heads/main' says, so a pull request's run can't seed what a later run restores",
			]);
		}
		// Inert actions alone need none, but are held as any job that runs no command: a cache and an
		// evidence upload.
		const inert = [
			`- uses: ${pinAt("actions/cache", "/restore")}`,
			"  with:",
			"    path: x",
			"    key: k",
			...uses("actions/upload-artifact", "path: spikes/s1/evidence/"),
		];
		const inertAlone = checkWorkflow("x.yml", workflow(pr, [...checkout, ...inert]), toolchain);
		expect(inertAlone.join("\n")).not.toContain(first("a"));
		expect(inertAlone.join("\n")).toContain(ungatedLine("a"));
		expect(unheld(inertAlone)).toEqual([]);
	});

	it.each(ciJobs.filter((id) => id !== "required" && id !== "spike-run"))(
		"refuses ci.yml's %s capturing its source before its gate",
		(id) => {
			expect(problems(ciFile, ci)).toBe("");
			const mutated = inJob(ci, id, gateStep + captureStep, captureStep + gateStep);
			expect(problems(ciFile, mutated)).toContain(first(id));
		},
	);

	it.each([
		[
			"Hub crash check",
			`node --input-type=module -e 'if (process.env.WINDOWS_RESULT !== "success" || process.env.MACOS_RESULT !== "success") process.exit(1)'`,
		],
		["receipt", "node tools/ci-checks/src/verification-receipt.ts report"],
	])(
		"refuses the required job's %s before its gate, since it runs on refused trees too",
		(_, command) => {
			const last = `        run: ${command}\n`;
			const at = ci.indexOf(last);
			const step = ci.slice(ci.lastIndexOf("\n      - ", at) + 1, at + last.length);
			const mutated = inJob(inJob(ci, "required", step, ""), "required", gateStep, step + gateStep);
			const found = problems(ciFile, mutated);
			expect(found).toContain(first("required"));
			expect(found).toContain(
				`must preserve required command and its execution controls: ${command}`,
			);
		},
	);

	it.each([
		["a command before the gate", (step: string) => `      - run: echo first\n${step}`],
		[
			"pnpm/action-setup before the gate",
			(step: string) =>
				`      - uses: ${pin("pnpm/action-setup")}\n        with:\n          cache: true\n${step}`,
		],
		[
			"a cache restored before the gate",
			(step: string) =>
				`      - uses: ${pin("actions/cache")}\n        with:\n          path: .turbo/cache\n          key: x\n${step}`,
		],
		["no gate", (_: string) => ""],
		["a gate with other arguments", (step: string) => step.replace(gate, `${gate} --names`)],
	])("refuses a job with %s", (_, mutate) => {
		for (const [file, id] of gatedJobs) {
			const mutated = inJob(sourceOf(file), id, gateStep, mutate(gateStep));
			expect(problems(file, mutated), `${file} ${id}`).toContain(first(id));
		}
	});

	it.each([
		["a condition", "        if: false\n"],
		["a soft failure", "        continue-on-error: true\n"],
		["an environment", "        env:\n          NODE_OPTIONS: --require ./x.cjs\n"],
		["a shell", "        shell: sh\n"],
		["a working directory", "        working-directory: tools\n"],
	])("refuses a gate step with %s", (_, line) => {
		for (const [file, id] of [
			[ciFile, "changes"],
			[ciFile, "required"],
			[spikesFile, "plan"],
			[spikesFile, "run"],
			[prTitleFile, "pr-title"],
			[dcoFile, "dco"],
		] as const) {
			expect(problems(file, sourceOf(file)), id).toBe("");
			const mutated = inJob(sourceOf(file), id, gateStep, gateStep + line);
			expect(problems(file, mutated), id).toContain(
				`${id}'s reserved gate step may set only its name and run, with no if, env or continue-on-error`,
			);
		}
	});

	const late = (id: string): string =>
		`${id}'s steps after the reserved gate may not use always(), failure() or cancelled(), or success() other than first before &&, except its reviewed ones`;

	it.each([
		"always()",
		"failure()",
		"cancelled()",
		`\${{ !cancelled() }}`,
		`\${{ always() }}`,
		"success() || failure()",
		"Always ()",
		// success() inverted, or not the whole condition's first conjunct, runs after a failure too.
		`\${{ !success() }}`,
		`\${{ success() || true }}`,
		`\${{ success() == false }}`,
		`\${{ !(success()) }}`,
		"success() && always()",
		"success() && steps.a.outputs.b == 'x' || true",
		"(success() && true) || true",
		`\${{ success() }} && true`,
		"Success () || true",
		// Text around the one ${{ }}, or a second one, makes the whole value a string.
		`|\n          \${{ success() && true }}`,
		`"\${{ success() && true }} "`,
		`" \${{ success() }}"`,
		`\${{ success() && steps.a.outputs.b == 'x' }}\${{ 'y' }}`,
		`\${{ success() && true }} }}`,
		"[success()]",
	])(
		"refuses a step after the gate that runs with %s, in every job that runs a command",
		(when) => {
			const step = `      - if: ${when}\n        run: node tools/x.ts\n`;
			for (const [file, id] of gatedJobs) {
				expect(problems(file, sourceOf(file)), `${file} ${id}`).toBe("");
				const mutated = inJob(sourceOf(file), id, gateStep, gateStep + step);
				expect(problems(file, mutated), `${file} ${id}`).toContain(late(id));
			}
			const action = [`- uses: ${pin("actions/cache")}`, `  if: ${when}`, "  with:", "    path: x"];
			expect(checkWorkflow("x.yml", job(...action, "    key: y"), toolchain).join("\n")).toContain(
				late("a"),
			);
		},
	);

	it("refuses a cache that saves on a pull request's run, in any job, since a later run would restore it", () => {
		const saves = (id: string, action: string): string =>
			`${id}'s ${action} may save a cache only on main's runs`;
		const onMain = `\${{ github.ref == 'refs/heads/main' }}`;
		const gated = (...lines: string[]): string =>
			workflow(pr, [...checkout, "- run: node tools/verify/gate.ts", ...lines]);
		const save = (condition?: string): string[] => [
			`- uses: ${pinAt("actions/cache", "/save")}`,
			...(condition === undefined ? [] : [`  if: ${condition}`]),
			"  with:",
			"    path: .turbo/cache",
			"    key: k",
		];
		const rust = (...inputs: string[]): string[] => [
			`- uses: ${pin("Swatinem/rust-cache")}`,
			"  with:",
			"    workspaces: crates",
			...inputs.map((input) => `    ${input}`),
		];
		const pnpm = (input: string): string[] => [
			`- run: ${preinstall}`,
			`- uses: ${pin("pnpm/action-setup")}`,
			"  with:",
			`    ${input}`,
		];
		for (const [action, steps] of [
			[
				"actions/cache",
				[`- uses: ${pin("actions/cache")}`, "  with:", "    path: .turbo/cache", "    key: k"],
			],
			["actions/cache/save", save()],
			["actions/cache/save", save("always()")],
			["actions/cache/save", save("github.event_name == 'push'")],
			["actions/cache/save", save("github.ref == 'refs/heads/main' || true")],
			["actions/cache/save", save("github.ref == 'refs/heads/main' && false || true")],
			// Text beside an expression makes GitHub read the whole value as a string, true when not empty.
			["actions/cache/save", save(`github.ref == 'refs/heads/main' && \${{ false }}`)],
			["actions/cache/save", save(onMain)],
			["actions/cache/save", save("github.ref != 'refs/heads/main'")],
			["Swatinem/rust-cache", rust()],
			["Swatinem/rust-cache", rust("save-if: true")],
			["Swatinem/rust-cache", rust(`save-if: \${{ github.event_name == 'push' }}`)],
			["pnpm/action-setup", pnpm("cache: true")],
			["pnpm/action-setup", pnpm("Cache: true")],
			["pnpm/action-setup", pnpm(`cache: \${{ github.event_name == 'push' }}`)],
		] as const) {
			const found = checkWorkflow("x.yml", gated(...steps), toolchain).join("\n");
			expect([action, steps, found.includes(saves("a", action))]).toEqual([action, steps, true]);
		}
		// In a job of inert actions alone too, which would save a tree no gate saw.
		const inert = workflow(pr, [
			...checkout,
			`- uses: ${pin("actions/cache")}`,
			"  with:",
			"    path: .turbo/cache",
			"    key: k",
		]);
		expect(checkWorkflow("x.yml", inert, toolchain).join("\n")).toContain(
			saves("a", "actions/cache"),
		);
		// main's alone, or first before && with no || after it; no cache at all, or none saved.
		for (const steps of [
			save("github.ref == 'refs/heads/main'"),
			save("github.ref == 'refs/heads/main' && steps.turbo.outputs.cache-hit != 'true'"),
			pnpm(`cache: ${onMain}`),
			pnpm("cache: false"),
		]) {
			expect([steps, unheld(checkWorkflow("x.yml", gated(...steps), toolchain))]).toEqual([
				steps,
				[],
			]);
		}
		// Every job of ci.yml restores on a pull request's run and saves only on main's.
		const { jobs } = parseYaml(ci).value as Steps;
		for (const [id, { steps }] of Object.entries(jobs)) {
			for (const step of steps) {
				const uses = String(step.uses ?? "");
				const inputs = (step.with ?? {}) as Record<string, unknown>;
				if (uses.startsWith("actions/cache/save@")) {
					expect([id, String(step.if).startsWith("github.ref == 'refs/heads/main' && ")]).toEqual([
						id,
						true,
					]);
				}
				if (uses.startsWith("Swatinem/rust-cache@")) {
					expect([id, inputs["save-if"]]).toEqual([id, onMain]);
				}
				if (uses.startsWith("pnpm/action-setup@")) expect([id, inputs.cache]).toEqual([id, onMain]);
				expect([id, uses.startsWith("actions/cache@")]).toEqual([id, false]);
			}
		}
	});

	it("refuses a cache or download into an unreviewed path", () => {
		const step = (uses: string, ...inputs: string[]): string[] => [
			`- uses: ${uses}`,
			"  with:",
			...inputs.map((input) => `    ${input}`),
		];
		const cache = pin("actions/cache");
		const restore = pinAt("actions/cache", "/restore");
		const download = pin("actions/download-artifact");
		const rust = pin("Swatinem/rust-cache");
		for (const [what, lines] of [
			["actions/cache", step(cache, "path: x", "key: y")],
			["actions/cache", step(cache, "path: .turbo/cache", "key: k", "restore-keys: k")],
			["actions/cache/restore", step(restore, "path: node_modules", "key: k", "restore-keys: k")],
			["actions/cache/restore", step(restore, "path: .pnpmfile.cjs", "key: k", "restore-keys: k")],
			[
				"actions/cache/restore",
				step(restore, "path: |", "  .turbo/cache", "  tools", "key: k", "restore-keys: k"),
			],
			["actions/cache/restore", step(restore, "Path: .turbo/cache", "key: k", "restore-keys: k")],
			[
				"actions/cache/restore",
				step(restore, "path: .turbo/cache", "key: k", "restore-keys: k", "lookup-only: true"),
			],
			["actions/cache/restore", step(restore, "path: node_modules", "key: k")],
			["actions/cache/save", step(pinAt("actions/cache", "/save"), "path: node_modules", "key: k")],
			[
				"actions/download-artifact",
				step(download, "pattern: x", "path: .", "merge-multiple: true"),
			],
			["Swatinem/rust-cache", step(rust, "workspaces: crates", "cache-directories: tools")],
			["Swatinem/rust-cache", step(rust, `workspaces: \${{ needs.changes.outputs.rust }}`)],
			["Swatinem/rust-cache", [`- uses: ${rust}`]],
			// The reviewed inputs' values: download-artifact's merge, and a key, restore keys or a
			// pattern given as a list.
			[
				"actions/download-artifact",
				step(
					download,
					"pattern: x",
					`path: \${{ runner.temp }}/spike-receipts`,
					"merge-multiple: false",
				),
			],
			[
				"actions/download-artifact",
				step(
					download,
					"pattern: [x, y]",
					`path: \${{ runner.temp }}/spike-receipts`,
					"merge-multiple: true",
				),
			],
			[
				"actions/cache/restore",
				step(restore, "path: .turbo/cache", "key: [k, l]", "restore-keys: k"),
			],
			[
				"actions/cache/restore",
				step(restore, "path: .turbo/cache", "key: k", "restore-keys: [k, l]"),
			],
			["actions/cache/restore", step(restore, "path: .cache/draftyak/node", "key: [k, l]")],
		] as const) {
			const source = job(`- run: ${preinstall}`, ...lines, `- run: ${install}`);
			expect(checkWorkflow("x.yml", source, toolchain).join("\n"), lines.join(" ")).toContain(
				`a's ${what} may restore or download only into its reviewed paths`,
			);
		}
		// The line names the action by its repository, never by a path in it that the step gives.
		const other = step(pinAt("actions/cache", "/markerpath"), "path: node_modules", "key: k");
		const source = job(`- run: ${preinstall}`, ...other, `- run: ${install}`);
		const found = checkWorkflow("x.yml", source, toolchain).join("\n");
		expect(found).toContain(
			"a's actions/cache may restore or download only into its reviewed paths",
		);
		expect(found).not.toContain("markerpath");
	});

	it("pins spikes.yml's run job to the matrix its plan writes, whose rust workspaces its cache restores", () => {
		const line = "must preserve the run job's matrix from its pinned plan";
		const strategy = `    strategy:\n      fail-fast: false\n      matrix: \${{ fromJSON(needs.plan.outputs.matrix) }}\n`;
		expect(spikes).toContain(strategy);
		expect(problems(spikesFile, spikes)).toBe("");
		const literal = [
			"    strategy:",
			"      fail-fast: false",
			"      matrix:",
			"        include:",
			"          - spike: s01",
			"            os: ubuntu-24.04",
			"            rust: true",
			"            rustKey: x",
			"            rustWorkspaces: '. -> node_modules'",
			"",
		].join("\n");
		for (const changed of [
			spikes.replace(strategy, literal),
			spikes.replace(strategy, strategy.replace("fail-fast: false", "fail-fast: true")),
			spikes.replace(strategy, strategy.replace("plan.outputs.matrix", "plan.outputs.node")),
			spikes.replace("    needs: plan\n", ""),
			spikes.replace("    needs: plan\n", "    needs: [plan]\n"),
		]) {
			expect(changed).not.toBe(spikes);
			expect(problems(spikesFile, changed)).toContain(line);
		}
	});

	it("accepts rust-cache only with the reviewed workspaces of its own workflow and job", () => {
		const selected = `workspaces: \${{ needs.changes.outputs.rust }}`;
		const matrixWorkspaces = `workspaces: \${{ matrix.rustWorkspaces }}`;
		for (const [file, id, inputs] of [
			[ciFile, "full", selected],
			[ciFile, "windows", "workspaces: crates"],
			[spikesFile, "run", `key: \${{ matrix.rustKey }}\n          ${matrixWorkspaces}`],
		] as const) {
			expect(sourceOf(file), `${file} ${id}`).toContain(inputs);
			expect(problems(file, sourceOf(file)), `${file} ${id}`).toBe("");
		}
		for (const [file, id, before, after] of [
			[ciFile, "windows", "workspaces: crates", matrixWorkspaces],
			[
				ciFile,
				"windows",
				"workspaces: crates",
				"workspaces: crates\n          cache-directories: tools",
			],
			[ciFile, "full", selected, "workspaces: ."],
			[spikesFile, "run", matrixWorkspaces, selected],
			[spikesFile, "run", matrixWorkspaces, "workspaces: crates"],
			// Each input a value GitHub takes, not a list.
			[ciFile, "windows", "workspaces: crates", "workspaces: crates\n          key: [k, l]"],
			[
				spikesFile,
				"run",
				`save-if: \${{ github.ref == 'refs/heads/main' }}`,
				"save-if: [true, false]",
			],
		] as const) {
			const found = problems(file, inJob(sourceOf(file), id, before, after));
			expect(found, `${file} ${id} ${after}`).toContain(
				`${id}'s Swatinem/rust-cache may restore or download only into its reviewed paths`,
			);
		}
		// The workspaces spikes.yml's matrix names pass only in its run job, whose matrix the policy
		// pins, and in no other job of it or of another workflow.
		const fromMatrix = [`key: \${{ matrix.rustKey }}`, matrixWorkspaces];
		const rust = [
			`- uses: ${pin("Swatinem/rust-cache")}`,
			"  with:",
			...fromMatrix.map((input) => `    ${input}`),
		];
		const other = checkWorkflow("x.yml", job(...rust), toolchain).join("\n");
		expect(other).toContain(
			"a's Swatinem/rust-cache may restore or download only into its reviewed paths",
		);
		const plan = inJob(
			spikes,
			"plan",
			gateStep,
			gateStep + rust.map((line) => `      ${line}\n`).join(""),
		);
		expect(problems(spikesFile, plan)).toContain(
			"plan's Swatinem/rust-cache may restore or download only into its reviewed paths",
		);
	});

	it("holds setup-java to a distribution it downloads and its Java version, since a JDK from the checkout would go first on PATH", () => {
		const java = (...inputs: string[]): string[] => [
			`- uses: ${pin("actions/setup-java")}`,
			"  with:",
			...inputs.map((input) => `    ${input}`),
		];
		const line = "a's actions/setup-java may set only its reviewed inputs, with no env";
		for (const inputs of [
			java("distribution: jdkfile", "jdkFile: tools/x/jdk.tar.gz", "java-version: '21'"),
			java("distribution: JdkFile", "java-version: '21'"),
			java("distribution: temurin", "java-version: '21'", "jdkFile: tools/x/jdk.tar.gz"),
			java("distribution: temurin", "java-version: '21'", "settings-path: tools"),
			java("distribution: temurin", "java-version: '21'", "cache: gradle"),
			java("distribution: temurin", "java-version-file: tools/x/.java-version"),
			java(`distribution: \${{ matrix.java }}`, "java-version: '21'"),
			java("distribution: temurin", "java-version: [21]"),
			java("distribution: zulu", "java-version: '21'"),
			java("distribution: temurin", "java-version: '17'"),
			[...java("distribution: temurin", "java-version: '21'"), "  env:", "    SPIKE: s10"],
		]) {
			const found = checkWorkflow("x.yml", job(...inputs, "- run: git status"), toolchain);
			expect([inputs, found.join("\n").includes(line)]).toEqual([inputs, true]);
		}
		const downloaded = java("distribution: temurin", "java-version: '21'");
		expect(
			unheld(checkWorkflow("x.yml", job(...downloaded, "- run: git status"), toolchain)),
		).toEqual([]);
		const temurin = "          distribution: temurin\n";
		const jdkfile = "          distribution: jdkfile\n          jdkFile: tools/x/jdk.tar.gz\n";
		expect(problems(spikesFile, inJob(spikes, "run", temurin, jdkfile))).toContain(
			"run's actions/setup-java may set only its reviewed inputs",
		);
		// setup-android, which installs into the SDK folder it is given and puts its tools on PATH.
		const android = (...lines: string[]): string[] => [
			`- uses: ${pin("android-actions/setup-android")}`,
			...lines,
		];
		const packages = `    packages: \${{ matrix.androidPackages }}`;
		const sdk = "a's android-actions/setup-android may set only its reviewed inputs, with no env";
		for (const lines of [
			android(
				"  env:",
				"    SPIKE: s10",
				"  with:",
				"    accept-android-sdk-licenses: true",
				packages,
			),
			android(
				"  with:",
				"    accept-android-sdk-licenses: true",
				packages,
				"    cmdline-tools-version: 1",
			),
			android("  with:", "    accept-android-sdk-licenses: false", packages),
			android("  with:", "    accept-android-sdk-licenses: true", "    packages: tools"),
		]) {
			const found = checkWorkflow("x.yml", job(...lines, "- run: git status"), toolchain);
			expect([lines, found.join("\n").includes(sdk)]).toEqual([lines, true]);
		}
		const reviewedSdk = android("  with:", "    accept-android-sdk-licenses: true", packages);
		expect(
			unheld(checkWorkflow("x.yml", job(...reviewedSdk, "- run: git status"), toolchain)),
		).toEqual([]);
		expect(problems(spikesFile, spikes)).toBe("");
	});

	it("refuses a Windows spelling of a reviewed cache path", () => {
		const cache = [
			`- uses: ${pin("actions/cache")}`,
			"  with:",
			"    path: .turbo\\cache",
			"    key: k",
			"    restore-keys: k",
		];
		const source = job(`- run: ${preinstall}`, ...cache, `- run: ${install}`);
		const windows = source.replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
		expect(checkWorkflow("x.yml", windows, toolchain).join("\n")).toContain(
			"a's actions/cache may restore or download only into its reviewed paths",
		);
	});

	it("reads an end-to-end job's Playwright cache outside the checkout, and its tests' script, as reviewed", () => {
		// As m3's e2e.yml holds them, after the install, under its bash default, restored on every run
		// and saved on main's.
		const browsers = `\${{ runner.temp }}/draftyak-playwright`;
		const cache = (...inputs: string[]): string[] => [
			"- name: Cache Playwright browsers",
			"  id: playwright",
			`  uses: ${pinAt("actions/cache", "/restore")}`,
			"  with:",
			...inputs.map((input) => `    ${input}`),
		];
		const save = [
			"- name: Save Playwright browsers",
			"  if: github.ref == 'refs/heads/main' && steps.playwright.outputs.cache-hit != 'true'",
			`  uses: ${pinAt("actions/cache", "/save")}`,
			"  with:",
			`    path: ${browsers}`,
			`    key: \${{ steps.playwright.outputs.cache-primary-key }}`,
		];
		const key = `key: playwright-\${{ runner.os }}-\${{ runner.arch }}-\${{ hashFiles('pnpm-lock.yaml') }}`;
		const tests = [
			"- name: Test Chromium and WebKit",
			"  env:",
			`    PLAYWRIGHT_BROWSERS_PATH: ${browsers}`,
			"  run: pnpm --filter @draftyak/web test:e2e -- --project=chromium --project=webkit",
		];
		const e2e = (...lines: string[]): string =>
			job(`- run: ${preinstall}`, `- run: ${install}`, ...lines).replace(
				"    runs-on: ubuntu-24.04\n",
				"    runs-on: ubuntu-24.04\n    defaults:\n      run:\n        shell: bash\n",
			);
		const reviewed = (source: string): string[] =>
			unheld(checkWorkflow("x.yml", source, toolchain)).filter(
				(problem) => !problem.includes("must not set defaults"),
			);
		expect(reviewed(e2e(...cache(`path: ${browsers}`, key), ...tests, ...save))).toEqual([]);
		for (const inputs of [
			[`path: ${browsers}/../x`, key],
			[`path: ${browsers}`, key, "restore-keys: playwright-"],
			[`path: ${browsers}`, key, "lookup-only: true"],
			[`path: |\n            ${browsers}\n            tools`, key],
			["path: draftyak-playwright", key],
		]) {
			expect([inputs, reviewed(e2e(...cache(...inputs)))]).toEqual([
				inputs,
				[
					expect.stringContaining(
						"a's actions/cache/restore may restore or download only into its reviewed",
					),
				],
			]);
		}
		// Its script by a name no pnpm command holds, the @ of its filter plain to bash; another name, or
		// the same filter on PowerShell, is no reviewed form.
		const powershell = e2e(...tests).replace(
			"    runs-on: ubuntu-24.04\n    defaults:\n      run:\n        shell: bash\n",
			"    runs-on: windows-2025\n",
		);
		expect(checkWorkflow("x.yml", powershell, toolchain).join("\n")).toContain(census);
		const named = e2e(...tests).replace("test:e2e", "e2e");
		expect(reviewed(named).join("\n")).toContain(census);
	});

	it("reads the browser cache, exactly as pinned, as a reviewed step of ci.yml's full job alone, beside the heavy job's steps that name its path and use it", () => {
		const [setup = "", cache = "", install = ""] = heavyBrowserSteps(ci);
		expect(cache).toContain("        id: browser-cache\n");
		const build = "      - run: pnpm build\n";
		const kept = inJob(ci, "full", build, build + setup + cache + install);
		expect(beside(ciFile, kept)).toBe("");
		// Its full job's list holds no browser steps, which later full jobs' lists take at their merges.
		expect(problems(ciFile, kept)).toContain(heldLine("full"));
		const misplaced = "must preserve the selected browser cache between its";
		// Only the step the heavy job pins names the cache's path, so the cache needs it and the
		// install after it, in its job too.
		for (const steps of [
			cache,
			setup + cache,
			cache + install,
			unpinnedSetup + cache + install,
			setup.replace("needs.changes.outputs.spikes", "matrix.spike") + cache + install,
			setup + cache + install.replace("needs.changes.outputs.spikes", "matrix.spike"),
			install + setup + cache,
			setup + setup + cache + install,
			cache + setup + install,
			setup + cache + cache + install,
		]) {
			const found = problems(ciFile, inJob(ci, "full", build, build + steps));
			expect([steps, found.includes(misplaced)]).toEqual([steps, true]);
		}
		// An unpinned step, before the pre-install check, naming the path of a cache restored between
		// the check and the install.
		const early = inJob(
			inJob(ci, "full", preinstallStep, unpinnedSetup + preinstallStep),
			"full",
			installStep,
			cache + installStep,
		);
		expect(problems(ciFile, early)).toContain(misplaced);
		// The heavy job's own steps too, before the install rather than after it.
		const beforeInstall = inJob(
			ci,
			"full",
			preinstallStep,
			setup + cache + install + preinstallStep,
		);
		expect(problems(ciFile, beforeInstall)).toContain(misplaced);
		const refused = (id: string) =>
			`${id}'s actions/cache/restore may restore or download only into its reviewed paths`;
		const changed = inJob(
			ci,
			"full",
			build,
			build + setup + cache.replace("runner.arch", "runner.name") + install,
		);
		expect(problems(ciFile, changed)).toContain(refused("full"));
		const preinstallLine = "        run: node tools/verify/preinstall.ts\n";
		const elsewhere = inJob(ci, "windows", preinstallLine, preinstallLine + cache);
		expect(problems(ciFile, elsewhere)).toContain(refused("windows"));
	});

	it("refuses a pre-install check whose if can change before its install", () => {
		const cache = [
			`- uses: ${pin("actions/cache")}`,
			"  id: tree",
			"  with:",
			"    path: .turbo/cache",
			"    key: k",
			"    restore-keys: k",
		];
		for (const when of [
			"steps.tree.outputs.cache-hit == 'true'",
			`\${{ steps.tree.outputs.cache-hit == 'true' }}`,
			"env.X == '1'",
			"hashFiles('x') != ''",
			"github.action == 'x'",
			"secrets.X == 'y'",
			"job.status == 'success'",
			"inputs.x == 'y' && Steps.tree.outcome == 'success'",
			// Text around the one ${{ }} makes the value a string, read as no expression.
			`"\${{ needs.a.outputs.b == 'c' }} "`,
		]) {
			const checked = [`- if: ${when}`, `  run: ${preinstall}`];
			const source = job(...checked, ...cache, `- if: ${when}`, `  run: ${install}`);
			expect(checkWorkflow("x.yml", source, toolchain).join("\n"), when).toContain(
				"a's pre-install check may set only its name, run and its install's if, which reads only job-wide values",
			);
			const setup = [`- uses: ${pin("pnpm/action-setup")}`, `  if: ${when}`];
			const started = job(...checked, ...cache, ...setup);
			expect(checkWorkflow("x.yml", started, toolchain).join("\n"), when).toContain(
				"a's pre-install check before pnpm/action-setup must run whenever it does, with no if or the same if, which reads only job-wide values",
			);
		}
	});

	it("accepts a pre-install check whose if reads job-wide values", () => {
		for (const when of [
			"needs.changes.outputs.docs-only != 'true'",
			"runner.os == 'Linux'",
			"success()",
			`\${{ matrix.os == 'x' && inputs.y != '' }}`,
			"contains(fromJSON(needs.a.outputs.b), vars.c)",
			"startsWith(runner.arch, 'X') && strategy.job-index == 0",
			"true",
		]) {
			const checked = [`- if: ${when}`, `  run: ${preinstall}`];
			const source = job(...checked, `- if: ${when}`, `  run: ${install}`);
			expect(unheld(checkWorkflow("x.yml", source, toolchain)), when).toEqual([]);
			const setup = [`- uses: ${pin("pnpm/action-setup")}`, `  if: ${when}`];
			expect(unheld(checkWorkflow("x.yml", job(...checked, ...setup), toolchain)), when).toEqual(
				[],
			);
		}
	});

	it("refuses an install, or its check, that runs after a failure in any workflow", () => {
		for (const when of [
			"always()",
			"failure()",
			`\${{ !cancelled() }}`,
			`|\n          \${{ success() && true }}`,
			`"\${{ success() && true }} "`,
			`" \${{ success() }}"`,
			`\${{ success() && steps.a.outputs.b == 'x' }}\${{ 'y' }}`,
		]) {
			for (const lines of [
				[`- run: ${preinstall}`, `- if: ${when}`, `  run: ${install}`],
				[`- if: ${when}`, `  run: ${preinstall}`, `- if: ${when}`, `  run: ${install}`],
			]) {
				const found = unheld(checkWorkflow("x.yml", job(...lines), toolchain));
				expect(found.length, when).toBeGreaterThan(0);
				expect(
					found.every((problem) => problem.endsWith(late("a"))),
					when,
				).toBe(true);
			}
		}
	});

	it("accepts later steps that run only on success, whatever their condition names", () => {
		for (const when of [
			"success()",
			`\${{ success() }}`,
			"success() && steps.heavy.outcome == 'failure'",
			`\${{ success() && (steps.a.outcome == 'success' || steps.b.outcome == 'skipped') }}`,
			"success() && steps.a.outputs.b == 'it''s || (not a status call()'",
			"steps.heavy.outcome == 'failure'",
			"github.event.action != 'cancelled'",
			"inputs.always == 'x'",
			`"\${{ steps.a.outcome == 'x' }} "`,
			`|-\n          \${{ success() && true }}`,
			"true",
			"1",
		]) {
			const lines = [`- if: ${when}`, "  run: node tools/x.ts"];
			expect(unheld(checkWorkflow("x.yml", job(...lines), toolchain)), when).toEqual([]);
		}
	});

	it("refuses the literal-block if read from a CRLF copy", () => {
		const lines = ["- if: |", `    \${{ success() && true }}`, "  run: node tools/x.ts"];
		const lf = job(...lines);
		for (const source of [lf, lf.replaceAll("\n", "\r\n")]) {
			expect(checkWorkflow("x.yml", source, toolchain).join("\n")).toContain(late("a"));
		}
		const stripped = job("- if: |-", `    \${{ success() && true }}`, "  run: node tools/x.ts");
		expect(unheld(checkWorkflow("x.yml", stripped.replaceAll("\n", "\r\n"), toolchain))).toEqual(
			[],
		);
	});

	it.each([
		[
			ciFile,
			"required",
			"        if: always()\n        uses: actions/upload-artifact@",
			"        if: always() || true\n        uses: actions/upload-artifact@",
		],
		[
			spikesFile,
			"run",
			"run: node tools/ci-checks/src/spikes-run.ts --check-evidence\n",
			"run: node tools/ci-checks/src/spikes-run.ts --check-evidence && node tools/x.ts\n",
		],
		[
			spikesFile,
			"run",
			"        if: always() && steps.evidence.outcome == 'success'\n",
			"        if: always()\n",
		],
		[
			spikesFile,
			"run",
			'          echo "$line"\n',
			'          echo "$line"\n          node tools/x.ts\n',
		],
	] as const)(
		"accepts %s's reviewed %s step that runs after a failure only as it is",
		(file, id, before, after) => {
			expect(problems(file, sourceOf(file))).toBe("");
			expect(problems(file, inJob(sourceOf(file), id, before, after))).toContain(late(id));
		},
	);

	it("refuses a checkout after the gate, which would test a tree the gate never saw", () => {
		const again = `      - uses: ${pin("actions/checkout")}\n        with:\n          persist-credentials: false\n          ref: other\n`;
		for (const id of ["cheap", "required"]) {
			const mutated = inJob(ci, id, gateStep, gateStep + again);
			expect(problems(ciFile, mutated)).toContain(
				`${id} must not check out again after the reserved gate`,
			);
		}
		const mutated = inJob(spikes, "run", installStep, again + installStep);
		expect(problems(spikesFile, mutated)).toContain(
			"run must not check out again after the reserved gate",
		);
	});

	it("refuses a git command after the gate that changes the working tree, which would test a tree the gate never saw", () => {
		const message = (id: string): string =>
			`${id} must not change its working tree with git after the reserved gate`;
		const step = (command: string): string => `      - run: ${command}\n`;
		const fetched = step(
			"git fetch --depth=1 origin main && git checkout --quiet --detach FETCH_HEAD",
		);
		for (const id of ["cheap", "required"]) {
			expect(problems(ciFile, inJob(ci, id, gateStep, gateStep + fetched))).toContain(message(id));
		}
		for (const command of [
			"git checkout --quiet --detach HEAD^",
			"git -C . reset --hard HEAD^",
			"git -c core.autocrlf=true restore .",
			"git switch -",
			"git stash pop",
			"git worktree add ../w",
			"git apply x.patch",
			"git submodule update --init",
			"echo x && git pull --ff-only",
			"/usr/bin/git checkout HEAD~1 -- .",
			"git.exe checkout HEAD~1 -- .",
			"GIT.EXE -C . switch main",
			"./tools/git reset --hard",
			"git lfs pull",
			"git-lfs checkout",
			"git clean -fdx",
			"git mv spikes/a spikes/b",
			"git rm -rq spikes/a",
		]) {
			const mutated = inJob(ci, "reserved", installStep, installStep + step(command));
			expect([command, problems(ciFile, mutated).includes(message("reserved"))]).toEqual([
				command,
				true,
			]);
		}
		// git in quotes, by a quoted path with a space in it, and after another command.
		const block = (command: string): string => `      - run: |\n          ${command}\n`;
		for (const command of [
			'"git" checkout HEAD~1 -- .',
			"'git' clean -fdx",
			'"C:\\Program Files\\Git\\cmd\\git.exe" checkout HEAD~1 -- .',
			'echo x; "/usr/bin/git" restore .',
		]) {
			const mutated = inJob(ci, "reserved", installStep, installStep + block(command));
			expect([command, problems(ciFile, mutated).includes(message("reserved"))]).toEqual([
				command,
				true,
			]);
		}
		// git and its command on two lines, joined by the shell's continuation: bash's backslash,
		// PowerShell's backtick and cmd's caret.
		for (const [shell, mark] of [
			["bash", "\\"],
			["pwsh", "`"],
			["powershell", "`"],
			["cmd", "^"],
		] as const) {
			const head =
				shell === "bash" ? "      - run: |\n" : `      - shell: ${shell}\n        run: |\n`;
			const split = `${head}          git -c advice.detachedHead=false ${mark}\n            checkout --quiet HEAD~1\n`;
			const mutated = inJob(ci, "reserved", installStep, installStep + split);
			expect([shell, problems(ciFile, mutated).includes(message("reserved"))]).toEqual([
				shell,
				true,
			]);
		}
		// A read and its output file on two lines are one command where the shell joins them. Where
		// none does, HEAD^ stays a read and the output file is a command of its own, which a step
		// that runs git may not hold; a lone backtick, or a backslash where PowerShell or cmd keeps
		// it, is a word no read may hold.
		const gitOnly =
			"reserved must run nothing but git in a step that runs git after the reserved gate";
		for (const [shell, mark, read, other] of [
			["bash", "\\", true, false],
			["pwsh", "`", true, false],
			["powershell", "`", true, false],
			["cmd", "^", true, false],
			["bash", "^", false, true],
			["pwsh", "^", false, true],
			["powershell", "^", false, true],
			["bash", "`", true, true],
			["cmd", "`", true, true],
			["pwsh", "\\", true, true],
			["powershell", "\\", true, true],
			["cmd", "\\", true, true],
		] as const) {
			const split = `      - shell: ${shell}\n        run: |\n          git diff HEAD${mark}\n            --output=tools/x.ts\n`;
			const found = problems(ciFile, inJob(ci, "reserved", installStep, installStep + split));
			expect([shell, mark, found.includes(message("reserved")), found.includes(gitOnly)]).toEqual([
				shell,
				mark,
				read,
				other,
			]);
		}
		// git on a line of its own is no read on any runner, and neither is a read whose line ends in
		// a backtick, joined to the next line or not.
		for (const runner of ["windows-2025", "ubuntu-24.04"]) {
			for (const lines of [
				["- run: |", "    git `", "      checkout --quiet HEAD~1"],
				["- run: |", "    git diff `", "      --output=tools/x.ts"],
			]) {
				const source = job(...lines).replace("runs-on: ubuntu-24.04", `runs-on: ${runner}`);
				const found = checkWorkflow("x.yml", source, toolchain).join("\n");
				expect([runner, lines[1], found.includes(message("a"))]).toEqual([runner, lines[1], true]);
			}
		}
		expect(
			problems(spikesFile, inJob(spikes, "run", installStep, installStep + fetched)),
		).toContain(message("run"));
		const dco = inJob(
			sourceOf(dcoFile),
			"dco",
			gateStep,
			gateStep + step("/usr/bin/git checkout HEAD~1"),
		);
		expect(problems(dcoFile, dco)).toContain(message("dco"));
		// A git command that only reads leaves the tree as the gate saw it, however git is spelled.
		const reads = step(
			"git diff --name-only HEAD^ HEAD && git log -1 --format=%H && /usr/bin/git status && git.exe show HEAD && git log --oneline -1",
		);
		expect(problems(ciFile, inJob(ci, "reserved", installStep, installStep + reads))).not.toContain(
			message("reserved"),
		);
	});

	// The reserved job's install, then one more step that runs `command`, with `shell` if given.
	const afterInstall = (command: string, shell?: string): string =>
		inJob(
			ci,
			"reserved",
			installStep,
			`${installStep}      - ${shell === undefined ? "" : `shell: ${shell}\n        `}run: |\n          ${command}\n`,
		);
	const gitAfter = (id: string): string =>
		`${id} must not change its working tree with git after the reserved gate`;
	const nothingButGit = (id: string): string =>
		`${id} must run nothing but git in a step that runs git after the reserved gate`;
	// Two git reads with a line between them that a backslash joins to the first in bash alone.
	const hiddenLine = [
		"- run: |",
		"    git status \\",
		"    Set-Location tools/fakegit",
		"    git status",
	];
	const refusedAfterInstall = (commands: readonly string[], line: string, shell?: string): void => {
		for (const command of commands) {
			const found = problems(ciFile, afterInstall(command, shell));
			expect([shell, command, found.includes(line)]).toEqual([shell, command, true]);
		}
	};

	it("refuses the git forms whose option values hold a blank, a quote or an expression, on bash, pwsh and cmd", () => {
		const forms = [
			'git -c user.name="CI Bot" -c user.email=ci@example.com merge --no-edit origin/m2',
			"git -c user.name='CI Bot' cherry-pick abc123",
			'git -c "user.name=CI Bot" rebase origin/main',
			'git -c http.extraheader="AUTHORIZATION: basic $TOKEN" submodule update --init',
			'git -C "$GITHUB_WORKSPACE/sub dir" checkout other',
			`git -C \${{ github.workspace }} pull --ff-only`,
			`git -c user.name="\${{ github.actor }}" merge origin/main`,
			'git "checkout" other',
			// Each value hides what git reads, even before a read.
			'git -C "$GITHUB_WORKSPACE/sub dir" status',
			`git -C \${{ github.workspace }} status`,
			"git -C $DIR status",
			'git --work-tree="a b" diff',
			"git -C %DIR% log",
			"git -C ^. show",
			'git --work-tree "$GITHUB_WORKSPACE/sub dir" status',
			`git --work-tree \${{ github.workspace }} status`,
			"git --work-tree $DIR status",
			"git --work-tree %DIR% log",
			"git --work-tree ^. show",
		];
		for (const shell of [undefined, "bash", "pwsh", "cmd"]) {
			refusedAfterInstall(forms, gitAfter("reserved"), shell);
		}
	});

	it("refuses every git subcommand but diff, log, show and status after the gate", () => {
		refusedAfterInstall(
			[
				"git read-tree -m -u HEAD~1",
				// Plain words and pinned forms only, so the read list alone refuses it.
				"git read-tree -m -u HEAD^",
				"git read-tree -u --reset HEAD",
				"git reset --hard HEAD^",
				"git merge origin/m2",
				"git rebase origin/m2",
				"git cherry-pick abc123",
				"git revert --no-edit HEAD",
				"git am 0001.patch",
				"git checkout-index -a -f",
				"git sparse-checkout set tools",
				"git bisect start",
				"git clone ../other nested",
				"git fetch origin m2",
				"git commit -m x",
				"git config core.fsmonitor ./x",
				"git update-index --no-skip-worktree x",
				"git subtree add --prefix=nested ../other main",
				"git STATUS",
				// Plain words alone too, so the read list alone refuses each: one writes a repository into
				// the tree, some change refs or objects, and the rest are reads no workflow needs.
				"git init nested",
				"git branch x",
				"git tag x",
				"git push origin x",
				"git gc --prune=now",
				"git maintenance run",
				"git notes add -m x",
				"git replace HEAD HEAD^",
				"git reflog expire --all",
				"git grep x",
				"git ls-files",
				"git rev-parse HEAD",
				"git cat-file -p HEAD",
			],
			gitAfter("reserved"),
		);
	});

	it("refuses git-lfs and a git named with a version, even for a read", () => {
		refusedAfterInstall(
			["git-lfs status", "git-lfs.exe ls-files", "git@2.53 status", "GIT@latest log"],
			gitAfter("reserved"),
		);
	});

	it("refuses git started by the dashed name of one of its commands, or as scalar, by any path, on bash, pwsh and cmd", () => {
		// git runs git-checkout as git checkout; git's packages put such names in its exec path, and
		// git-receive-pack, git-upload-pack and scalar on PATH.
		const forms = [
			"/usr/lib/git-core/git-checkout HEAD~1 -- package.json",
			"/usr/lib/git-core/git-reset --hard HEAD~1",
			"/usr/lib/git-core/git-clean -fdx",
			"/usr/lib/git-core/git-read-tree -m -u HEAD^",
			"/usr/libexec/git-core/git-checkout HEAD~1 -- package.json",
			"git-receive-pack fakegit",
			"git-upload-pack fakegit",
			"git-checkout HEAD~1 -- package.json",
			"GIT-RESET.EXE --hard HEAD",
			'"git-checkout.exe. " HEAD~1 -- package.json',
			String.raw`C:\tools\git-checkout.exe HEAD~1 -- package.json`,
			"scalar register",
			"scalar.exe delete .",
		];
		for (const shell of [undefined, "bash", "pwsh", "powershell", "cmd"]) {
			refusedAfterInstall(forms, gitAfter("reserved"), shell);
		}
		const windows = job(
			"- shell: pwsh",
			"  run: |",
			String.raw`    & 'C:\Program Files\Git\mingw64\libexec\git-core\git-checkout.exe' HEAD~1 -- package.json`,
		).replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
		expect(checkWorkflow("x.yml", windows, toolchain).join("\n")).toContain(gitAfter("a"));
	});

	it("refuses git after the gate by any path but /usr/bin/git, which may name a program the checkout holds, on bash, pwsh and cmd", () => {
		const gitOnly =
			"reserved must run nothing but git in a step that runs git after the reserved gate";
		for (const [shell, command] of [
			["bash", "./tools/x/git status"],
			["bash", "tools/x/git diff HEAD^ HEAD"],
			["bash", '"tools/x/git" status'],
			["bash", "~/git status"],
			["sh", "$HOME/git status"],
			[undefined, "../../git log -1"],
			["pwsh", "tools/x/git status"],
			["pwsh", String.raw`.\git status`],
			["powershell", String.raw`.\git.exe status`],
			["cmd", String.raw`tools\x\git status`],
			["cmd", String.raw`tools\x\git.cmd status`],
			["cmd", String.raw`..\..\git status`],
			["cmd", String.raw`"tools\x\git. " status`],
		] as const) {
			const found = problems(ciFile, afterInstall(command, shell));
			expect([
				shell,
				command,
				found.includes(gitAfter("reserved")),
				found.includes(gitOnly),
			]).toEqual([shell, command, true, true]);
		}
		// By its bare name, in quotes or not and by Windows' spellings, or as /usr/bin/git, a read
		// passes.
		for (const [shell, command] of [
			["bash", "git status"],
			["bash", '"/usr/bin/git" status'],
			["bash", "/usr/bin/git diff HEAD^ HEAD"],
			["pwsh", "git.exe status"],
			["cmd", '"git. " status'],
			["cmd", "GIT.CMD log -1"],
		] as const) {
			expect([shell, command, beside(ciFile, afterInstall(command, shell))]).toEqual([
				shell,
				command,
				"",
			]);
		}
	});

	it("refuses git's value-taking options with a separate value", () => {
		refusedAfterInstall(
			[
				"git --work-tree . checkout HEAD~1 -- .",
				"git --git-dir .git checkout HEAD~1 -- .",
				"git --namespace x checkout HEAD~1 -- .",
				"git --config-env core.x=X checkout HEAD~1 -- .",
				"git --attr-source HEAD checkout HEAD~1 -- f",
				"git --shallow-file x checkout HEAD~1 -- f",
				"git --work-tree . x",
				"git --namespace x x",
				"git --attr-source diff checkout HEAD~1 -- f",
			],
			gitAfter("reserved"),
		);
	});

	it("refuses a git option that can run a program, even before a read subcommand", () => {
		refusedAfterInstall(
			[
				"git -c core.fsmonitor=./x status",
				"git -c diff.external=./x diff HEAD~1 HEAD -- f",
				"git -c core.pager=./x log",
				"git --config-env core.fsmonitor=EV status",
				"git --git-dir fakegit status",
				"git --git-dir .git log",
				"git --git-dir=fakegit status",
			],
			gitAfter("reserved"),
		);
	});

	it("refuses git started in another folder after the gate, by -C or a working folder, on bash, pwsh and cmd", () => {
		// git takes a tracked folder laid out as a repository as its git dir, and reads its config, as
		// it reads --git-dir's.
		const moved = [
			"git -C fakegit diff HEAD^ HEAD",
			"git -C fakegit --work-tree=.. status",
			"git -C tools/fakegit --work-tree=../.. status",
			"git -C tools/fakegit diff HEAD^ HEAD",
			"git -C . status",
			"git -C diff checkout HEAD^ -- tools/x.ts",
		];
		for (const shell of [undefined, "bash", "pwsh", "powershell", "cmd"]) {
			refusedAfterInstall(moved, gitAfter("reserved"), shell);
		}
		const windows = (...lines: string[]): string =>
			job(...lines).replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
		const pwsh = windows("- shell: pwsh", "  run: git -C tools/fakegit --work-tree=../.. status");
		expect(checkWorkflow("x.yml", pwsh, toolchain).join("\n")).toContain(gitAfter("a"));
		const folder = (id: string): string =>
			`${id} must not run git in a working folder of its own after the reserved gate`;
		for (const shell of ["bash", "pwsh", "powershell", "cmd"]) {
			for (const [directory, command] of [
				["fakegit", "git diff HEAD^ HEAD"],
				["tools/fakegit", "git --work-tree=../.. status"],
			] as const) {
				const step = `      - shell: ${shell}\n        working-directory: ${directory}\n        run: ${command}\n`;
				const found = problems(ciFile, inJob(ci, "reserved", installStep, installStep + step));
				expect([shell, directory, found.includes(folder("reserved"))]).toEqual([
					shell,
					directory,
					true,
				]);
			}
		}
		// cmd runs a git.cmd in its working folder before the git on PATH.
		for (const lines of [
			["- shell: cmd", "  working-directory: tools/x", "  run: git status"],
			["- working-directory: tools/x", "  run: git status"],
		]) {
			const found = checkWorkflow("x.yml", windows(...lines), toolchain).join("\n");
			expect([lines, found.includes(folder("a"))]).toEqual([lines, true]);
		}
		// The same reads at the root pass, and so does a working folder for a step that runs no git.
		expect(beside(ciFile, afterInstall("git diff HEAD^ HEAD && git --work-tree=. status"))).toBe(
			"",
		);
		const other = "      - working-directory: tools\n        run: node x.ts\n";
		expect(beside(ciFile, inJob(ci, "reserved", installStep, installStep + other))).toBe("");
	});

	it("refuses an option git's table doesn't hold, before the subcommand", () => {
		refusedAfterInstall(
			["git --exec-path=/x status", "git --list-cmds=main", "git -P log", "git --no-pager log"],
			gitAfter("reserved"),
		);
	});

	it("refuses a git option's value that holds a quote, a glob, a backtick, a backslash, a tilde or a bang", () => {
		refusedAfterInstall(
			[
				'git -C "sub" status',
				// The quoted value goes on to the next line, where git's subcommand is.
				'git --work-tree=" diff\n          " checkout HEAD^ -- tools/x.ts',
				"git -C * status",
				"git -C sub? status",
				"git -C [s]ub status",
				"git -C `pwd` status",
				// bash reads the escaped blank as the value's, so checkout is the subcommand.
				"git --work-tree=\\ diff checkout HEAD^ -- tools/x.ts",
				"git -C ~ status",
				"git -C !x status",
				'git --work-tree "sub" status',
				"git --work-tree * status",
				"git --work-tree sub? status",
				"git --work-tree [s]ub status",
				"git --work-tree `pwd` status",
				"git --work-tree ~ status",
				"git --work-tree !x status",
			],
			gitAfter("reserved"),
		);
	});

	it("reads each option git's table holds with the one value it takes, so the word after it is no subcommand", () => {
		refusedAfterInstall(
			["--work-tree", "--namespace", "--attr-source", "--shallow-file"].map(
				(option) => `git ${option} diff checkout HEAD^ -- tools/x.ts`,
			),
			gitAfter("reserved"),
		);
	});

	it("reads git and gh by their cmd, bat, com and ps1 spellings", () => {
		refusedAfterInstall(
			["cmd", "bat", "com", "ps1", "CMD"].map(
				(suffix) => `git.${suffix} checkout HEAD^ -- tools/x.ts`,
			),
			gitAfter("reserved"),
		);
		refusedAfterInstall(
			["cmd", "bat", "com", "ps1"].map((suffix) => `gh.${suffix} pr checkout 999999`),
			"reserved must not run gh after the reserved gate",
		);
		const windows = (...lines: string[]): string =>
			job(...lines).replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
		const script = windows(
			"- shell: pwsh",
			"  run: |",
			String.raw`    & "C:\tools\git.ps1" checkout HEAD^ -- tools/x.ts`,
		);
		expect(checkWorkflow("x.yml", script, toolchain).join("\n")).toContain(gitAfter("a"));
		// A read by a quoted name that ends in a dot and a blank, which Windows drops, stays a read.
		const read = windows("- shell: cmd", "  run: |", '    "git. " status');
		expect(unheld(checkWorkflow("x.yml", read, toolchain))).toEqual([]);
	});

	it("refuses a read that writes a file", () => {
		refusedAfterInstall(
			[
				"git diff --output=tools/x.ts",
				'git diff "--output=tools/x.ts"',
				"git show HEAD:package.json > package.json",
				"git show HEAD:package.json >package.json",
			],
			gitAfter("reserved"),
		);
	});

	it("reads a read's words to its line's end and refuses a quote, an expansion, an escape or a redirection among them, on bash, pwsh and cmd", () => {
		const forms = [
			// A separator in quotes ends no command, so the output file after it is still git's.
			'git log -1 "--grep=a;b" --format=%B --output=tools/x.ts',
			"git log -1 '--grep=a|b' --format=%B --output=tools/x.ts",
			'git log -1 "--grep=(x)" --format=%B --output=tools/x.ts',
			'git log -1 "--grep=a\n          b" --format=%B --output=tools/x.ts',
			// cmd's ; ends no command.
			"git diff HEAD ; --output=tools/x.ts",
			"git diff;--output=tools/x.ts",
			// Redirection, and an output file from a variable, an expansion or an escape.
			"git show HEAD:package.json &> package.json",
			"git show HEAD:package.json &>> package.json",
			'git diff HEAD "$out"',
			`git diff HEAD --o\${x}utput=tools/x.ts`,
			"git diff HEAD -$()-output=tools/x.ts",
			"git diff HEAD $o",
			"git diff HEAD --o$()utput=tools/x.ts",
			"git diff HEAD --o`utput=tools/x.ts",
			"git diff HEAD %O%",
			"git diff HEAD --o%X%utput=tools/x.ts",
			"git diff HEAD --o^utput=tools/x.ts",
			// A separator glued to the word after it, which the read's words run to.
			"git log |tee package.json",
			"git diff HEAD ;rm -rf tools",
			"git log -1 &del package.json",
			"git log -1 (x)",
		];
		for (const shell of [undefined, "bash", "pwsh", "powershell", "cmd"]) {
			refusedAfterInstall(forms, gitAfter("reserved"), shell);
		}
	});

	it("refuses a git word that holds an @, which PowerShell reads at a word's start as an array's words, on every shell", () => {
		const splats = ["git -C @x status", "git --work-tree @x status"];
		const forms = [...splats, "git --work-tree=@x status", "git status @x", "git diff HEAD @x"];
		for (const shell of [undefined, "bash", "pwsh", "powershell", "cmd"]) {
			refusedAfterInstall(forms, gitAfter("reserved"), shell);
		}
		// A step with no shell on a Windows runner runs in pwsh.
		for (const command of splats) {
			const source = job(
				"- run: |",
				"    $x = @('.', 'checkout', 'HEAD~1', '-b')",
				`    ${command}`,
			).replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
			const found = checkWorkflow("x.yml", source, toolchain).join("\n");
			expect([command, found.includes(gitAfter("a"))]).toEqual([command, true]);
		}
	});

	it("refuses a git word that holds a comma, which PowerShell reads as an array's words, each its own argument, on every shell", () => {
		const forms = [
			"git --work-tree ,.,-c,core.fsmonitor=./tools/x.sh status",
			"git --attr-source ,HEAD,-c,core.fsmonitor=./tools/x.sh status",
			"git --shallow-file ,x,-c,core.fsmonitor=./tools/x.sh status",
			"git --namespace ,x,--git-dir=fakegit status",
			"git --work-tree ,.,checkout,abc123,-b status",
			"git log -1 ,--output=tools/x.ts",
			"git diff HEAD^ HEAD ,--output=tools/x.ts",
			"git --work-tree=.,-c,core.fsmonitor=./tools/x.sh status",
			"git status a,b",
		];
		for (const shell of [undefined, "bash", "pwsh", "powershell", "cmd"]) {
			refusedAfterInstall(forms, gitAfter("reserved"), shell);
		}
		// A step with no shell on a Windows runner, or one that may be, runs in pwsh.
		for (const [runner, shell] of [
			["windows-2025", "pwsh"],
			["windows-2025", "powershell"],
			["windows-2025", undefined],
			["ubuntu-24.04", "pwsh"],
			["self-hosted", undefined],
		] as const) {
			for (const command of forms) {
				const lines =
					shell === undefined ? [`- run: ${command}`] : [`- shell: ${shell}`, `  run: ${command}`];
				const source = job(...lines).replace("runs-on: ubuntu-24.04", `runs-on: ${runner}`);
				const found = checkWorkflow("x.yml", source, toolchain).join("\n");
				expect([runner, shell, command, found.includes(gitAfter("a"))]).toEqual([
					runner,
					shell,
					command,
					true,
				]);
			}
		}
	});

	it("refuses git after the gate in a step that sets it an environment, by env or by an assignment, on bash, pwsh and cmd", () => {
		const line = "reserved must not set an environment for git after the reserved gate";
		// Each sets a git dir, a config or a program that a read runs, as -c and --git-dir would.
		for (const [name, value] of [
			["GIT_DIR", "fakegit"],
			["GIT_CONFIG_COUNT", "1"],
			["GIT_CONFIG_KEY_0", "core.fsmonitor"],
			["GIT_CONFIG_VALUE_0", "./tools/x.sh"],
			["GIT_CONFIG_PARAMETERS", "x"],
			["GIT_CONFIG_GLOBAL", "tools/gitconfig"],
			["GIT_EXTERNAL_DIFF", "./tools/x.sh"],
			["HOME", "tools"],
			["XDG_CONFIG_HOME", "tools"],
		] as const) {
			for (const [shell, command] of [
				["bash", `${name}=${value} git diff HEAD^ HEAD`],
				["bash", `export ${name}=${value}\n          git status`],
				["sh", `${name}=${value}\n          export ${name}\n          git status`],
				["pwsh", `$env:${name} = '${value}'\n          git status`],
				["powershell", `$env:${name} = '${value}'\n          git status`],
				["cmd", `set ${name}=${value}\n          git status`],
			] as const) {
				refusedAfterInstall([command], line, shell);
			}
			for (const shell of ["bash", "pwsh", "cmd"]) {
				const step = `      - shell: ${shell}\n        env:\n          ${name}: ${value}\n        run: git status\n`;
				const found = problems(ciFile, inJob(ci, "reserved", installStep, installStep + step));
				expect([shell, name, found.includes(line)]).toEqual([shell, name, true]);
			}
		}
		// Each way to set one, alone in its step.
		for (const [shell, command] of [
			["bash", "read -r GIT_DIR < tools/dir.txt\n          export GIT_DIR\n          git status"],
			[
				"bash",
				"read -r GIT_DIR < tools/dir.txt\n          declare -x GIT_DIR\n          git status",
			],
			[
				"bash",
				"read -r GIT_DIR < tools/dir.txt\n          typeset -x GIT_DIR\n          git status",
			],
			["cmd", 'set "GIT_DIR=fakegit"\n          git status'],
			["pwsh", `\${env:GIT_DIR} = 'fakegit'\n          git status`],
			["pwsh", "Set-Item -Path Env:GIT_DIR -Value fakegit\n          git status"],
			["pwsh", "Set-Item Environment::GIT_DIR -Value fakegit\n          git status"],
			[
				"powershell",
				"Set-Item Microsoft.PowerShell.Core\\Environment::GIT_DIR -Value fakegit\n          git status",
			],
			[
				"powershell",
				"[Environment]::SetEnvironmentVariable('GIT_DIR', 'fakegit')\n          git status",
			],
		] as const) {
			refusedAfterInstall([command], line, shell);
		}
		// The same reads with no environment of their own pass.
		for (const shell of ["bash", "pwsh", "cmd"]) {
			const found = beside(ciFile, afterInstall("git diff HEAD^ HEAD && git status", shell));
			expect([shell, found]).toEqual([shell, ""]);
		}
	});

	it("refuses any command but git in a step that runs git after the gate, which may set it a variable or a folder first, on bash, pwsh and cmd", () => {
		const line =
			"reserved must run nothing but git in a step that runs git after the reserved gate";
		for (const [shell, command] of [
			["bash", "read -r HOME < tools/home.txt\n          git status"],
			["bash", "for HOME in tools; do\n            git status\n          done"],
			["bash", "printf -v HOME %s tools\n          git status"],
			["bash", "r''ead -r HOME < tools/home.txt\n          git status"],
			["bash", ". tools/env.sh\n          git status"],
			["bash", "cd fakegit\n          git diff HEAD^ HEAD"],
			["bash", "cd fakegit && git diff HEAD^ HEAD"],
			["bash", "git status && cd fakegit && git diff HEAD^ HEAD"],
			// A path before git holds no other command, and git ends its word.
			["bash", `cd\${IFS}fakegit;/usr/bin/git diff HEAD^ HEAD`],
			["bash", `read\${IFS}-r\${IFS}HOME<tools/h.txt;/usr/bin/git status`],
			["bash", "gitfn() { cd fakegit; }\n          gitfn && git diff HEAD^ HEAD"],
			["bash", "gitenv() { read -r HOME < tools/h.txt; }\n          gitenv && git status"],
			["pwsh", "./tools/env.ps1\n          git status"],
			["pwsh", "Set-Location fakegit\n          git diff HEAD^ HEAD"],
			["cmd", "call tools\\env.cmd\n          git status"],
			["cmd", "pushd fakegit\n          git diff HEAD^ HEAD"],
		] as const) {
			refusedAfterInstall([command], line, shell);
		}
		// Reads alone pass: on lines of their own or joined by &&, by a path, in quotes, by Windows'
		// spellings.
		for (const [shell, command] of [
			["bash", "git diff --name-only HEAD^ HEAD\n          git log -1 --format=%H"],
			["bash", "git diff HEAD^ HEAD && /usr/bin/git status"],
			["bash", '"git" status'],
			["pwsh", "git.exe show HEAD"],
			["cmd", "GIT.CMD status"],
		] as const) {
			const found = beside(ciFile, afterInstall(command, shell));
			expect([shell, command, found]).toEqual([shell, command, ""]);
		}
	});

	it("reads a step that runs git after the gate as each shell it may run in joins its lines", () => {
		const gitOnly = (id: string): string =>
			`${id} must run nothing but git in a step that runs git after the reserved gate`;
		const on = (runner: string, ...lines: string[]): string =>
			job(...lines).replace("runs-on: ubuntu-24.04", `runs-on: ${runner}`);
		// PowerShell and cmd join no line at a backslash, so the next line runs before git does.
		for (const [runner, shell, hidden] of [
			["windows-2025", "pwsh", ". ./tools/h.ps1"],
			["windows-2025", "powershell", ". ./tools/h.ps1"],
			["windows-2025", undefined, ". ./tools/h.ps1"],
			["ubuntu-24.04", "pwsh", ". ./tools/h.ps1"],
			["windows-2025", "pwsh", "Set-Location tools/fakegit"],
			["windows-2025", "powershell", "Set-Location tools/fakegit"],
			["windows-2025", undefined, "Set-Location tools/fakegit"],
			["windows-2025", "cmd", "cd tools/fakegit"],
			["windows-2025", "cmd", String.raw`call tools\env.cmd`],
		] as const) {
			const head = shell === undefined ? "- name: read" : `- shell: ${shell}`;
			const lines = ["  run: |", "    git status \\", `    ${hidden}`, "    git status"];
			const found = checkWorkflow("x.yml", on(runner, head, ...lines), toolchain).join("\n");
			expect([runner, shell, hidden, found.includes(gitOnly("a"))]).toEqual([
				runner,
				shell,
				hidden,
				true,
			]);
		}
		// With no shell, a runner that may be Windows may run bash too, where a line that ends in a
		// backtick starts a command of its own, run here in another folder.
		for (const runner of ["self-hosted", "[self-hosted, linux]", `\${{ matrix.os }}`]) {
			const lines = ["- run: |", "    git status `", "    cd fakegit", "    git diff HEAD^ HEAD `"];
			const found = checkWorkflow("x.yml", on(runner, ...lines), toolchain).join("\n");
			expect([runner, found.includes(gitOnly("a"))]).toEqual([runner, true]);
		}
		// Each shell's own continuation still joins a read, and bash's backslash makes cd a path git
		// status reads.
		for (const [shell, mark] of [
			["bash", "\\"],
			["sh", "\\"],
			["pwsh", "`"],
			["powershell", "`"],
			["cmd", "^"],
		] as const) {
			const lines = [`- shell: ${shell}`, "  run: |", `    git log -1 ${mark}`, "      --oneline"];
			expect([
				shell,
				unheld(checkWorkflow("x.yml", on("windows-2025", ...lines), toolchain)),
			]).toEqual([shell, []]);
		}
		const bash = [
			"- shell: bash",
			"  run: |",
			"    git status \\",
			"    cd fakegit",
			"    git status",
		];
		expect(unheld(checkWorkflow("x.yml", on("ubuntu-24.04", ...bash), toolchain))).toEqual([]);
	});

	it("reads a cmd step in one pass as cmd does, going on at a caret outside double quotes that isn't itself escaped and taking the next line's first character as text", () => {
		const cmd = (...lines: string[]): string =>
			job("- shell: cmd", "  run: |", ...lines.map((line) => `    ${line}`)).replace(
				"runs-on: ubuntu-24.04",
				"runs-on: windows-2025",
			);
		// cmd closes a quote at the line's end, with the caret in it as text, and takes ^^ as a caret,
		// so the next line runs as a command of its own before the last read. A line it goes on to
		// starts with a character it takes as text: a caret alone there ends the command, and a quote
		// there opens none. An empty line's end there stays in the command, and the line after it is
		// read from its start.
		const hidden = [
			['"git status ^', "cd fakegit", "git status"],
			['git" status ^', "cd fakegit", "git status"],
			['"/usr/bin/git status ^', "cd tools/x", "git status"],
			['git.exe" status ^', String.raw`call tools\x\env.cmd`, "git status"],
			['"git status ^', "path tools/x", "git status"],
			["git diff HEAD^^", "  cd fakegit", "git status"],
			["git status ^", "^", "cd fakegit", "git status"],
			["git log -1 ^", "^", "call tools/x/env.cmd", "git status"],
			["git diff HEAD^ HEAD ^", "^", "pushd fakegit", "git status"],
			["^", '"git" status ^', "cd fakegit", "git status"],
			["git status ^", "", '"x ^', "cd fakegit"],
			["^", "", '"git status ^', "cd fakegit", "git status"],
		];
		for (const lines of hidden) {
			const found = checkWorkflow("x.yml", cmd(...lines), toolchain).join("\n");
			expect([lines, found.includes(nothingButGit("a"))]).toEqual([lines, true]);
			const step = `      - shell: cmd\n        run: |\n${lines.map((line) => `          ${line}\n`).join("")}`;
			const windows = problems(
				ciFile,
				inJob(ci, "reserved-windows", installStep, installStep + step),
			);
			expect([lines, windows.includes(nothingButGit("reserved-windows"))]).toEqual([lines, true]);
		}
		const reserved = afterInstall(
			'"git status ^\n          cd fakegit\n          git status',
			"cmd",
		);
		expect(problems(ciFile, reserved)).toContain(nothingButGit("reserved"));
		// After a line it ends in quotes, cmd joins a name split at a caret on the next one.
		const split = checkWorkflow("x.yml", cmd('"x^', "g^", "it checkout HEAD~1 -- ."), toolchain);
		expect(split.join("\n")).toContain(gitAfter("a"));
		// A caret outside quotes, after balanced ones or none, goes on to the next line.
		for (const lines of [
			["git log -1 ^", "  --oneline"],
			['"git" status ^', "  --short"],
		]) {
			expect([lines, unheld(checkWorkflow("x.yml", cmd(...lines), toolchain))]).toEqual([
				lines,
				[],
			]);
		}
	});

	it("refuses REM in a cmd step after the gate, since cmd goes on to the next line at a REM line's caret only in REM's first argument", () => {
		const rem = (id: string): string =>
			`${id} must not run REM in a cmd step after the reserved gate`;
		const cmd = (...lines: string[]): string =>
			job("- shell: cmd", "  run: |", ...lines.map((line) => `    ${line}`)).replace(
				"runs-on: ubuntu-24.04",
				"runs-on: windows-2025",
			);
		// As cmd runs a step: after these the next line is part of the remark, and after these it runs.
		const remarked = [
			"rem a^",
			'REM ab"j"^',
			'REM "j"^',
			"REM abg^^^",
			"@rem a^",
			"rem.a^",
			"^rem a^",
		];
		const ran = [
			"rem a ^",
			'rem "a ^',
			"REM abg^^",
			"rem a&^",
			"rem a & b^",
			"REM x y^",
			"@rem x y^",
			"if 1==1 rem x y^",
			"echo Z & REM x y^",
			"r^em a b^",
		];
		// cmd expands a variable before it reads REM, an unset one to nothing.
		const expanded = [
			"r%DYQX%em x y^",
			"@re%DYQX%m x y^",
			"echo z & r%DYQX%em x y^",
			"echo z | r%DYQX%em x y^",
			"if 1==1 r%DYQX%em x y^",
			"for %%a in (1) do r%DYQX%em x y^",
			"r%ComSpec:~0,0%em x y^",
			// A script's arguments, which GitHub gives none, and a lone %, which cmd drops.
			"r%1em x y^",
			"r%~dp1em x y^",
			"r%*em x y^",
			"re%m x y^",
		];
		for (const lines of [
			...[...remarked, ...ran, ...expanded].map((line) => [line, "g^", "it checkout HEAD~1 -- ."]),
			["(r%DYQX%em x y^", "g^", "it checkout HEAD~1 -- .", ")"],
			["REM x y^", "pnp^", "m add left-pad"],
			["r%DYQX%em x y^", "pnp^", "m add left-pad"],
		]) {
			const found = checkWorkflow("x.yml", cmd(...lines), toolchain).join("\n");
			expect([lines, found.includes(rem("a"))]).toEqual([lines, true]);
			const step = `      - shell: cmd\n        run: |\n${lines.map((each) => `          ${each}\n`).join("")}`;
			const windows = problems(
				ciFile,
				inJob(ci, "reserved-windows", installStep, installStep + step),
			);
			expect([lines, windows.includes(rem("reserved-windows"))]).toEqual([lines, true]);
		}
		// A label line is no REM, and cmd runs the line after :jkl&, so git there is read as git.
		const label = checkWorkflow("x.yml", cmd(":jkl&", "g^", "it checkout main -- ."), toolchain);
		expect([label.join("\n").includes(gitAfter("a")), label.join("\n").includes(rem("a"))]).toEqual(
			[true, false],
		);
		const pnpm = ["- shell: cmd", "  run: |", "    REM x y^", "    pnp^", "    m add left-pad"];
		for (const check of [[`- run: ${preinstall}`], []]) {
			const source = job(...check, ...pnpm).replace(
				"runs-on: ubuntu-24.04",
				"runs-on: windows-2025",
			);
			expect([check, checkWorkflow("x.yml", source, toolchain).join("\n")]).toEqual([
				check,
				expect.stringContaining(rem("a")),
			]);
		}
		// Other shells read rem as a word like any other.
		expect(unheld(checkWorkflow("x.yml", job("- run: echo rem x y"), toolchain))).toEqual([]);
	});

	const laterEnv = (id: string): string =>
		`${id} must not set a later step's environment or PATH after the reserved gate`;

	it("refuses a later step's environment or PATH set after the gate, except by the reviewed Intel macOS step", () => {
		for (const lines of [
			["- run: |", '    echo "GIT_CONFIG_KEY_0=diff.external" >> "$GITHUB_ENV"'],
			["- run: |", '    echo "$GITHUB_WORKSPACE/tools/bin" >> "$GITHUB_PATH"'],
			["- run: |", '    echo "GIT_DIR=fakegit" >> "$GITHUB_\\', '    ENV"'],
			[
				"- shell: pwsh",
				"  run: |",
				'    Add-Content -Path $env:GITHUB_ENV -Value "GIT_DIR=fakegit"',
			],
			["- shell: cmd", "  run: |", "    echo GIT_DIR=fakegit>>%github_env%"],
			[
				"- env:",
				"    ACTIONS_ALLOW_UNSECURE_COMMANDS: 'true'",
				"  run: |",
				'    echo "::set-env name=GIT_DIR::fakegit"',
			],
			["- run: |", '    echo "::add-path::tools/bin"'],
			["- env:", "    actions_allow_unsecure_commands: 'true'", "  run: node tools/x.ts"],
		]) {
			const found = checkWorkflow("x.yml", job(...lines), toolchain).join("\n");
			expect([lines, found.includes(laterEnv("a"))]).toEqual([lines, true]);
		}
		// Each later read would run with that environment, as with git's own env.
		const config = [
			"- run: |",
			'    echo "GIT_CONFIG_COUNT=1" >> "$GITHUB_ENV"',
			'    echo "GIT_CONFIG_KEY_0=diff.external" >> "$GITHUB_ENV"',
			'    echo "GIT_CONFIG_VALUE_0=./tools/x.sh" >> "$GITHUB_ENV"',
			"- run: git diff HEAD^ HEAD",
		];
		expect(checkWorkflow("x.yml", job(...config), toolchain).join("\n")).toContain(laterEnv("a"));
		expect(problems(ciFile, afterInstall('echo "X=1" >> "$GITHUB_ENV"'))).toContain(
			laterEnv("reserved"),
		);
		// The github context names the same files, so an expression may hand a step one of them under
		// another name, in bash, pwsh and cmd; and the runner keeps them in a folder its commands may
		// name.
		const handed = (value: string, shell: string, command: string): string[] => [
			`- shell: ${shell}`,
			"  env:",
			`    F: ${value}`,
			"  run: |",
			`    ${command}`,
			"- run: git diff HEAD^ HEAD",
		];
		for (const lines of [
			handed(`\${{ github.env }}`, "bash", 'echo "GIT_CONFIG_KEY_0=diff.external" >> "$F"'),
			handed(`\${{ github.env }}`, "pwsh", 'Add-Content -Path $env:F -Value "GIT_DIR=fakegit"'),
			handed(`\${{ github.env }}`, "cmd", "echo GIT_DIR=fakegit>>%F%"),
			handed(`\${{ GitHub.Env }}`, "bash", 'echo "GIT_DIR=fakegit" >> "$F"'),
			handed(`\${{ github['env'] }}`, "bash", 'echo "GIT_DIR=fakegit" >> "$F"'),
			handed(`\${{ github.path }}`, "bash", 'echo "$GITHUB_WORKSPACE/tools/bin" >> "$F"'),
			handed(
				`\${{ toJSON(github) }}`,
				"bash",
				`echo "GIT_DIR=fakegit" >> "$(jq -r .env <<< "$F")"`,
			),
			["- run: |", '    echo "GIT_DIR=fakegit" >> "$RUNNER_TEMP"/_runner_file_commands/set_env_*'],
			[
				"- run: |",
				'    for f in "$RUNNER_TEMP"/*/set_env_*; do echo "GIT_DIR=fakegit" >> "$f"; done',
			],
			// The folder alone, and the path file's prefix alone.
			[
				"- run: |",
				'    for f in "$RUNNER_TEMP"/_runner_file_commands/*; do echo "GIT_DIR=fakegit" >> "$f"; done',
				"- run: git status",
			],
			[
				"- run: |",
				'    for f in "$RUNNER_TEMP"/*/add_path_*; do echo "$PWD/tools/bin" >> "$f"; done',
				"- run: git status",
			],
		]) {
			const found = checkWorkflow("x.yml", job(...lines), toolchain).join("\n");
			expect([lines, found.includes(laterEnv("a"))]).toEqual([lines, true]);
		}
		// The job's env and matrix and the workflow's env reach each step too.
		const matrix = job(
			"- env:",
			`    TESTS: \${{ matrix.f }}`,
			"  run: |",
			'    echo "X=1" >> "$TESTS"',
		);
		const fromMatrix = matrix.replace(
			"    runs-on: ubuntu-24.04\n",
			`    runs-on: ubuntu-24.04\n    strategy:\n      matrix:\n        f: ['\${{ github.env }}']\n`,
		);
		expect(checkWorkflow("x.yml", fromMatrix, toolchain).join("\n")).toContain(laterEnv("a"));
		expect(checkWorkflow("x.yml", matrix, toolchain).join("\n")).not.toContain(laterEnv("a"));
		const cacheDir = `      DRAFTYAK_CACHE_DIR: \${{ github.workspace }}/.cache/draftyak\n`;
		const jobEnv = inJob(spikes, "run", cacheDir, `      DRAFTYAK_CACHE_DIR: \${{ github.env }}\n`);
		expect(problems(spikesFile, jobEnv)).toContain(laterEnv("run"));
		const runs = '  DRAFTYAK_APPROVAL_BINDING_RUNS: "500"\n';
		expect(sourceOf(securityFile)).toContain(runs);
		const workflowEnv = sourceOf(securityFile).replace(
			runs,
			`  DRAFTYAK_APPROVAL_BINDING_RUNS: \${{ github.path }}\n`,
		);
		expect(problems(securityFile, workflowEnv)).toContain(laterEnv("approval-binding"));
		// An env value of the step, its job or its matrix, or the workflow, may name the runner's folder.
		const folder = `\${{ runner.temp }}/_runner_file_commands`;
		const looped = [
			"  run: |",
			'    for f in "$D"/*; do echo "GIT_DIR=fakegit" >> "$f"; done',
			"- run: git status",
		];
		const header = "    runs-on: ubuntu-24.04\n";
		for (const source of [
			job("- env:", `    D: ${folder}`, ...looped),
			job("- name: loop", ...looped).replace(header, `${header}    env:\n      D: ${folder}\n`),
			job("- env:", `    D: \${{ matrix.d }}`, ...looped).replace(
				header,
				`${header}    strategy:\n      matrix:\n        d: ['${folder}']\n`,
			),
			job("- name: loop", ...looped).replace("env:\n", `env:\n  D: ${folder}\n`),
			job("- env:", "    D: /home/runner/work/_temp/_runner_file_commands/set_env_x", ...looped),
		]) {
			expect([source, problems("x.yml", source).includes(laterEnv("a"))]).toEqual([source, true]);
		}
		// Other github values stay data handed to a step.
		const sha = ["- env:", `    HEAD_SHA: \${{ github.sha }}`, "  run: node tools/x.ts"];
		expect(unheld(checkWorkflow("x.yml", job(...sha), toolchain))).toEqual([]);
		// spikes.yml's Intel macOS step, which puts its scriptless pnpm first on PATH, is the one
		// reviewed writer, in any workflow.
		expect(problems(spikesFile, spikes)).toBe("");
		const intelMac = (parseYaml(spikes).value as Steps).jobs.run?.steps.find(
			(step) => step.name === "Install pnpm from .github/pnpm-js (Intel macOS)",
		)?.run;
		const block = String(intelMac).trimEnd().split("\n");
		const copied = job(`- run: ${preinstall}`, "- run: |", ...block.map((line) => `    ${line}`));
		expect(unheld(checkWorkflow("x.yml", copied, toolchain))).toEqual([]);
		const changed = copied.replace('>> "$GITHUB_PATH"', '>> "$GITHUB_ENV"');
		expect(checkWorkflow("x.yml", changed, toolchain).join("\n")).toContain(laterEnv("a"));
	});

	it("refuses a name or a path the shell builds over the runner's temp folder after the gate, on every shell", () => {
		const builtPath = (id: string): string =>
			`${id} must not build a name or a path over the runner's temp folder after the reserved gate`;
		const write = 'do echo "GIT_DIR=fakegit" >> "$f"; done';
		for (const [shell, command] of [
			[undefined, `for f in "$RUNNER_TEMP"/*/*; ${write}`],
			["sh", `for f in "$RUNNER_TEMP"/*; ${write}`],
			[
				undefined,
				`find "$RUNNER_TEMP" -type f -exec sh -c 'echo GIT_DIR=fakegit >> "$1"' _ {} \\;`,
			],
			[undefined, `for f in "$RUNNER_TEMP/x/.."/*/*; ${write}`],
			[undefined, `for f in /home/runner/work/_temp/*/*; ${write}`],
			[undefined, `n=GITHUB_; v=\${n}ENV; echo "GIT_DIR=fakegit" >> "\${!v}"`],
			[undefined, `for v in \${!GITHUB_E*}; do echo "$v"; done`],
			[undefined, `for f in "\${GITHUB_OUTPUT%/*}"/*; ${write}`],
			[undefined, `for f in "\${GITHUB_STATE%state*}"env_*; ${write}`],
			[undefined, `for f in "\${GITHUB_STEP_SUMMARY%step_summary*}"env_*; ${write}`],
			[undefined, `for f in "$GITHUB_OUTPUT"/../*; ${write}`],
			[undefined, `for f in "$GITHUB_OUTPUT"*; ${write}`],
			[undefined, `cd "$(dirname "$GITHUB_STATE")" && for f in *; ${write}`],
			[undefined, `for f in "$RUNNER_TEMP/x"/../*/*; ${write}`],
			[undefined, `d="$RUNNER_TEMP/x"; for f in "$d"/../*/*; ${write}`],
			// A glob right after a plain folder of its own.
			[undefined, 'ls "$RUNNER_TEMP"/x*'],
			[undefined, 'ls "$RUNNER_TEMP"/x[a]'],
			// Each command that takes a path's folder or changes folder, beside the folder or a file's name.
			[undefined, `f="$(readlink -f "$GITHUB_STATE")"; for g in "\${f%state*}"env_*; ${write}`],
			[undefined, `f="$(realpath "$GITHUB_STATE")"; for g in "\${f%state*}"env_*; ${write}`],
			["pwsh", "Get-ChildItem ([IO.Path]::GetDirectoryName($env:GITHUB_STATE))"],
			["pwsh", "Get-ChildItem (Get-Item $env:RUNNER_TEMP/x).Parent"],
			["cmd", "chdir %RUNNER_TEMP%/x"],
			[undefined, `d="$(dirname "$GITHUB_STATE")"; for f in "$d"/*; ${write}`],
			["pwsh", 'Push-Location "$env:RUNNER_TEMP/x"'],
			["pwsh", 'Set-Location "$env:RUNNER_TEMP/x"'],
			["pwsh", 'sl "$env:RUNNER_TEMP/x"'],
			[undefined, `cd "$RUNNER_TEMP/x" && cd "\${PWD%/*}" && for f in */*; ${write}`],
			[undefined, `pushd "$RUNNER_TEMP/x" && pushd "\${PWD%/*}" && for f in */*; ${write}`],
			[
				"pwsh",
				"Set-Location \"$env:RUNNER_TEMP/x\"; Get-ChildItem .. -Recurse -File | ForEach-Object { Add-Content $_ 'X=1' }",
			],
			[
				"pwsh",
				"Get-ChildItem $env:RUNNER_TEMP -Recurse -File | ForEach-Object { Add-Content $_ 'GIT_DIR=x' }",
			],
			["powershell", "Split-Path $env:GITHUB_OUTPUT | Set-Variable d"],
			["cmd", "for /r %RUNNER_TEMP% %%f in (*) do echo GIT_DIR=fakegit>>%%f"],
		] as const) {
			refusedAfterInstall([`${command}\n          git status`], builtPath("reserved"), shell);
		}
		// The folder by its name as any word, which cd reaches from the checkout in two steps: in a stand-in
		// of the runner's folders, bash wrote a set_env_ file there.
		const each = `ls | xargs -I Q sh -c "cd Q && ls | xargs -I P sh -c 'echo GIT_DIR=fakegit >> P'"`;
		for (const folder of ["_temp", "_TEMP", "_temp.", '"_temp "']) {
			const command = ["cd ../..", `cd ${folder}`, each, "git status"].join("\n          ");
			refusedAfterInstall([command], builtPath("reserved"));
		}
		const climbed = job(
			"- run: |",
			"    cd ../..",
			"    cd _temp",
			`    ${each}`,
			"- run: git status",
		);
		expect(problems("x.yml", climbed)).toContain(builtPath("a"));
		for (const command of ["echo my_temp _temp_x x_temp", "node x.js --temp-dir=.cache/_temp_x"]) {
			expect([command, beside(ciFile, afterInstall(command))]).toEqual([command, ""]);
		}
		// An env value of the step, its job or the workflow that names the folder itself.
		const looped = ["  run: |", `    for f in "$D"/*/*; ${write}`, "- run: git status"];
		const header = "    runs-on: ubuntu-24.04\n";
		for (const source of [
			job("- env:", `    D: \${{ runner.temp }}`, ...looped),
			job("- name: loop", ...looped).replace(
				header,
				`${header}    env:\n      D: \${{ runner.temp }}\n`,
			),
			job("- name: loop", ...looped).replace("env:\n", `env:\n  D: \${{ runner.temp }}/..\n`),
		]) {
			expect([source, problems("x.yml", source).includes(builtPath("a"))]).toEqual([source, true]);
		}
		// A folder of its own below it, and the files' variables whole, as the reviewed workflows use them.
		// The shell's expansions in them are refused there by the rule for any expansion.
		for (const command of [
			'dir="$RUNNER_TEMP/cargo-deny"\n          echo "$dir"',
			'DRAFTYAK_CARGO_DENY="$RUNNER_TEMP/cargo-deny/cargo-deny" node tools/verify/verify.ts --profile rust',
			'echo "x=1" >> "$GITHUB_OUTPUT"',
			"printf '### x\\n' >> \"$GITHUB_STEP_SUMMARY\"",
			'node -e \'require("node:fs").appendFileSync(process.env.GITHUB_OUTPUT, "x=1\\n")\'',
		]) {
			const found = problems(ciFile, afterInstall(command));
			expect([command, found.includes(builtPath("reserved"))]).toEqual([command, false]);
		}
		const own = job("- env:", `    D: \${{ runner.temp }}/draftyak-playwright`, "  run: node x.js");
		expect(problems("x.yml", own)).not.toContain(builtPath("a"));
	});

	it("names the runner's output, state and summary files after the gate only as a redirection's whole target or as process.env.<name>, and a working folder only below the checkout", () => {
		const named = (id: string): string =>
			`${id} may name GITHUB_OUTPUT, GITHUB_STATE and GITHUB_STEP_SUMMARY after the reserved gate only as a redirection's whole target or as process.env.<name>`;
		const below = (id: string): string =>
			`${id}'s steps after the reserved gate may set working-directory only to a folder below the checkout, by a relative path of plain names`;
		const expanded = (id: string): string => `${id} must not expand a word after the reserved gate`;
		const lines = (...parts: string[]): string => parts.join("\n          ");
		const write = 'do echo "GIT_DIR=fakegit" >> "$x"; done';
		const each = 'xargs -I F sh -c "echo GIT_DIR=fakegit >> F"';
		// A copy of a file's variable, which a later word trims to the folder the env and path files are
		// in, and printenv's, which cut trims with no expansion: bash wrote a stand-in set_env_ file
		// from each.
		for (const [shell, command] of [
			[undefined, `f=$GITHUB_OUTPUT; for x in \${f%/*}/*; ${write}`],
			[undefined, lines('f="$GITHUB_STATE"', `d="\${f%/*}"`, `for x in "$d"/*; ${write}`)],
			[
				"pwsh",
				lines(
					"$f = $env:GITHUB_OUTPUT",
					"Get-ChildItem ($f -replace '[^\\\\/]+\\z', '') | ForEach-Object { Add-Content $_ 'GIT_DIR=fakegit' }",
				),
			],
			[undefined, `printenv GITHUB_OUTPUT | cut -d/ -f1-6 | xargs -I D find D -type f | ${each}`],
			["sh", `printenv GITHUB_STATE | cut -d/ -f1-6 | xargs -I D find D -type f | ${each}`],
		] as const) {
			refusedAfterInstall([lines(command, "git status")], named("reserved"), shell);
		}
		const printed = `printenv GITHUB_STEP_SUMMARY | cut -d/ -f1-6 | xargs -I D find D -type f | ${each}`;
		// process.env.<name> other than given whole as an argument, so a method or an operator builds
		// another path from it: in a stand-in of the runner's folders, node wrote a set_env_ file from the
		// first.
		const replaced = `node -e 'require("fs").appendFileSync(process.env.GITHUB_OUTPUT.replace("output","env"),"GIT_DIR=fakegit\\n")'`;
		for (const command of [
			replaced,
			`node -e 'const p=process.env.GITHUB_OUTPUT.split("/");p.pop();require("fs").readdirSync(p.join("/")).forEach(f=>require("fs").appendFileSync(p.join("/")+"/"+f,"GIT_DIR=fakegit\\n"))'`,
			`node -e 'require("fs").appendFileSync("x" + process.env.GITHUB_STATE, "y")'`,
		]) {
			refusedAfterInstall([lines(command, "git status")], named("reserved"));
		}
		for (const source of [
			job(`- run: ${printed}`, "- run: git status"),
			job("- env:", "    F: GITHUB_OUTPUT", "  run: node x.js", "- run: git status"),
			job("- run: |", `    ${replaced}`, "- run: git status"),
		]) {
			expect([source, problems("x.yml", source).includes(named("a"))]).toEqual([source, true]);
		}
		// By its name in lower case, which Windows' shells read in any case: cmd's substring replacement
		// wrote GIT_DIR=fakegit into a stand-in set_env_ file from the first.
		for (const [shell, command] of [
			["cmd", "echo GIT_DIR=fakegit>> %github_output:output=env%"],
			["pwsh", "Add-Content -Path $env:github_output -Value x"],
		] as const) {
			const source = inJob(
				ci,
				"reserved-windows",
				installStep,
				`${installStep}      - shell: ${shell}\n        run: |\n          ${command}\n`,
			);
			expect([shell, problems(ciFile, source).includes(named("reserved-windows"))]).toEqual([
				shell,
				true,
			]);
		}
		// A working folder in the runner's temp folder, by an expression, its path or a .. path, with a
		// glob or with none: bash wrote a stand-in set_env_ file from a folder of them with none.
		for (const [folder, run] of [
			[`\${{ runner.temp }}`, `for f in */*; do echo "GIT_DIR=fakegit" >> "$f"; done`],
			["/home/runner/work/_temp/_runner_file_commands", `for f in *; ${write}`],
			[`\${{ runner.temp }}/x`, `for f in ../*/*; ${write}`],
			[`\${{ runner.temp }}/_runner_file_commands`, `ls | ${each}`],
			["../_temp/_runner_file_commands", `ls | ${each}`],
			["apps/../../_temp", `ls | ${each}`],
			["~/work/_temp", `ls | ${each}`],
			["C:\\a\\_temp", `ls | ${each}`],
		]) {
			const source = job(`- working-directory: ${folder}`, `  run: ${run}`, "- run: git status");
			expect([folder, problems("x.yml", source).includes(below("a"))]).toEqual([folder, true]);
		}
		// A glob that spells the folder another way, and find by a pattern of a file's name, are refused
		// as any expansion is.
		for (const command of [
			`for f in $HOME/work/_t*mp/*/*; ${write}`,
			`find / -name 'se?_env_*' -exec sh -c 'echo GIT_DIR=fakegit >> "$1"' _ {} \\;`,
		]) {
			refusedAfterInstall([lines(command, "git status")], expanded("reserved"));
		}
		// The forms the reviewed workflows use pass both: a redirection's target, process.env, and the
		// checkout's own folders.
		for (const command of [
			'echo "x=1" >> "$GITHUB_OUTPUT"',
			"printf '### x\\n' >> \"$GITHUB_STEP_SUMMARY\"",
			`node x.js >>"\${GITHUB_STATE}"`,
			'node -e \'require("node:fs").appendFileSync(process.env.GITHUB_OUTPUT, "x=1\\n")\'',
			"node -e 'console.log( process.env.GITHUB_STEP_SUMMARY )'",
		]) {
			const found = problems(ciFile, afterInstall(command));
			expect([command, found.includes(named("reserved"))]).toEqual([command, false]);
		}
		for (const folder of ["apps/hub", "source", "source/apps/hub"]) {
			const source = job(`- working-directory: ${folder}`, "  run: node x.js");
			expect([folder, beside("x.yml", source)]).toEqual([folder, ""]);
		}
		for (const [file, source] of sources) expect(problems(file, source), file).toBe("");
	});

	it("reads git only as /usr/bin/git after the Intel macOS step puts its own folder first on PATH", () => {
		const pathFirst = (id: string): string =>
			`${id} must run git only as /usr/bin/git after the reviewed Intel macOS pnpm step`;
		const read = (command: string): string =>
			inJob(
				spikes,
				"run",
				installStep,
				`${installStep}      - name: Show the tree\n        run: |\n          ${command}\n`,
			);
		for (const command of ["git status", "git.exe log -1 --format=%H", '"git" diff HEAD^ HEAD']) {
			const found = problems(spikesFile, read(command));
			expect([command, found.includes(pathFirst("run"))]).toEqual([command, true]);
		}
		expect(beside(spikesFile, read("/usr/bin/git status"))).toBe("");
		// Before that step, and in a job without it, git's bare name is read as before.
		const gateLine = `        run: ${gate}\n`;
		const early = inJob(spikes, "run", gateLine, `${gateLine}      - run: git status\n`);
		expect(beside(spikesFile, early)).toBe("");
		expect(unheld(checkWorkflow("x.yml", job("- run: git status"), toolchain))).toEqual([]);
	});

	const ghAfter = (id: string): string =>
		`${id} must not run gh after the reserved gate: no gh subcommand is reviewed`;

	it("refuses gh after the gate, which can check out or download into the tree", () => {
		refusedAfterInstall(
			[
				"gh pr checkout 999999",
				"gh repo clone draftyak/draftyak nested",
				"gh repo sync",
				"gh run download 1",
				"gh release download v1",
				"gh pr view 1",
				"/usr/bin/gh pr checkout 1",
				"gh.exe pr checkout 1",
			],
			ghAfter("reserved"),
		);
	});

	it("refuses gh by its Windows and POSIX spellings", () => {
		for (const [runner, command] of [
			["windows-2025", "gh.exe pr checkout 1"],
			["windows-2025", "GH.EXE pr view 1"],
			["ubuntu-24.04", "/usr/bin/gh pr checkout 1"],
		] as const) {
			const source = job(`- run: ${command}`).replace(
				"runs-on: ubuntu-24.04",
				`runs-on: ${runner}`,
			);
			const found = checkWorkflow("x.yml", source, toolchain).join("\n");
			expect([runner, command, found.includes(ghAfter("a"))]).toEqual([runner, command, true]);
		}
	});

	it("reads git and gh by a path whose name ends in dots or, in quotes, blanks, which Windows drops, under PowerShell", () => {
		for (const shell of ["powershell", "pwsh"]) {
			for (const [command, line] of [
				[String.raw`& 'C:\Program Files\GitHub CLI\gh.exe.' pr checkout 999999`, ghAfter("a")],
				[String.raw`& 'C:\Program Files\GitHub CLI\gh.exe..' pr checkout 999999`, ghAfter("a")],
				[String.raw`& 'C:\Program Files\GitHub CLI\gh.exe . ' pr checkout 999999`, ghAfter("a")],
				[String.raw`& 'C:\tools\git.exe.' checkout HEAD~1 -- package.json`, gitAfter("a")],
				[String.raw`& 'C:\tools\git.exe..' checkout HEAD~1 -- package.json`, gitAfter("a")],
				[String.raw`& "C:\tools\git. " checkout HEAD~1 -- package.json`, gitAfter("a")],
				// The same paths unquoted.
				[String.raw`C:\tools\gh.exe. pr checkout 999999`, ghAfter("a")],
				[String.raw`C:\tools\gh.exe.. pr checkout 999999`, ghAfter("a")],
				[String.raw`C:\tools\git.exe. checkout HEAD~1 -- package.json`, gitAfter("a")],
				[String.raw`C:\tools\git.exe.. checkout HEAD~1 -- package.json`, gitAfter("a")],
			] as const) {
				const source = job(`- shell: ${shell}`, "  run: |", `    ${command}`).replace(
					"runs-on: ubuntu-24.04",
					"runs-on: windows-2025",
				);
				const found = checkWorkflow("x.yml", source, toolchain).join("\n");
				expect([shell, command, found.includes(line)]).toEqual([shell, command, true]);
			}
		}
	});

	it("reads git and gh split inside the name by a continuation that bash, sh or cmd drops with no blank, as one word", () => {
		const split = (head: string, tail: string): string => `${head}\n          ${tail}`;
		for (const [shell, command, line] of [
			[undefined, split("g\\", "it checkout HEAD~1 -- package.json"), gitAfter("reserved")],
			["bash", split("g\\", "it checkout HEAD~1 -- package.json"), gitAfter("reserved")],
			["sh", split("gi\\", "t -C fakegit diff HEAD^ HEAD"), gitAfter("reserved")],
			["cmd", split("gi^", "t checkout HEAD~1 -- package.json"), gitAfter("reserved")],
			["bash", split("g\\", "h pr checkout 999999"), ghAfter("reserved")],
			["cmd", split("g^", "h pr checkout 999999"), ghAfter("reserved")],
		] as const) {
			refusedAfterInstall([command], line, shell);
		}
		// With no shell, a runner that may be Windows may run bash too.
		const source = job("- run: |", "    g\\", "    it checkout HEAD~1 -- package.json").replace(
			"runs-on: ubuntu-24.04",
			"runs-on: self-hosted",
		);
		expect(checkWorkflow("x.yml", source, toolchain).join("\n")).toContain(gitAfter("a"));
	});

	it("reads a bash or sh comment to its line's end, its backslash included, so the lines after it run on their own", () => {
		const lines = (...parts: string[]): string => parts.join("\n          ");
		for (const [shell, command] of [
			[undefined, lines("# keep the tree\\", "g\\", "it checkout HEAD~1 -- .")],
			["bash", lines("# keep the tree\\", "g\\", "it checkout HEAD~1 -- .")],
			["sh", lines("# keep the tree\\", "g\\", "it checkout HEAD~1 -- .")],
			[undefined, lines("echo x # y\\", "g\\", "it checkout HEAD~1 -- .")],
			["sh", lines("echo x # y\\", "g\\", "it checkout HEAD~1 -- .")],
			[undefined, lines("echo x;# y\\", "g\\", "it checkout HEAD~1 -- .")],
		] as const) {
			refusedAfterInstall([command], gitAfter("reserved"), shell);
		}
		const comment = ["- run: |", "    # keep the tree\\", "    g\\", "    it checkout HEAD~1 -- ."];
		expect(checkWorkflow("x.yml", job(...comment), toolchain).join("\n")).toContain(gitAfter("a"));
		const pnpm = ["- run: |", "    # x y\\", "    pnp\\", "    m add left-pad"];
		const checked = job(`- run: ${preinstall}`, ...pnpm);
		expect(checkWorkflow("x.yml", checked, toolchain).join("\n")).toContain(census);
		expect(checkWorkflow("x.yml", job(...pnpm), toolchain).join("\n")).toContain(
			`a must run ${preinstall} before a command that names a package manager`,
		);
		// A # inside a word opens no comment, so its line goes on, as bash runs echo x#ygit status.
		for (const line of ["echo x#y\\", "echo x\\"]) {
			const split = job("- run: |", `    ${line}`, "    g\\", "    it status");
			expect([line, unheld(checkWorkflow("x.yml", split, toolchain))]).toEqual([line, []]);
		}
	});

	it("goes on to the next line only at an odd run of a shell's escapes, outside the quotes and comments where it is text", () => {
		const lines = (...parts: string[]): string => parts.join("\n          ");
		// bash and sh take \\ as one backslash, so the line ends there, and the next lines run.
		for (const shell of [undefined, "sh"]) {
			refusedAfterInstall(
				[lines("echo x\\\\", "g\\", "it checkout HEAD~1 -- .")],
				gitAfter("reserved"),
				shell,
			);
			refusedAfterInstall([lines("echo x\\\\", "pnp\\", "m add left-pad")], census, shell);
		}
		const even = ["- run: |", "    echo x\\\\", "    g\\", "    it checkout HEAD~1 -- ."];
		expect(checkWorkflow("x.yml", job(...even), toolchain).join("\n")).toContain(gitAfter("a"));
		// So cd runs on its own after a read whose line ends in \\, before the next read.
		for (const shell of ["bash", "sh"]) {
			const read = job(`- shell: ${shell}`, "  run: |", "    git status \\\\", "    cd fakegit");
			const found = checkWorkflow("x.yml", read, toolchain).join("\n");
			expect([shell, found.includes(nothingButGit("a"))]).toEqual([shell, true]);
		}
		// An odd run goes on: bash runs echo xgit --version.
		const odd = lines("echo x\\", "g\\", "it --version");
		expect(beside(ciFile, afterInstall(odd))).toBe("");
		const oddRun = job("- run: |", "    echo x\\", "    g\\", "    it --version");
		expect(unheld(checkWorkflow("x.yml", oddRun, toolchain))).toEqual([]);
		// PowerShell takes `` as one backtick, so cd runs on its own there, and at one backtick the line
		// goes on: git status reads cd and fakegit as paths.
		const pwsh = (mark: string): string =>
			job("- shell: pwsh", "  run: |", `    git status ${mark}`, "    cd fakegit").replace(
				"runs-on: ubuntu-24.04",
				"runs-on: windows-2025",
			);
		expect(checkWorkflow("x.yml", pwsh("``"), toolchain).join("\n")).toContain(nothingButGit("a"));
		expect(unheld(checkWorkflow("x.yml", pwsh("`"), toolchain))).toEqual([]);
		// After \\ the next line's command is its own, so a name the shell builds there is read as one.
		expect(problems(ciFile, afterInstall(lines("echo x\\\\", "$X --version")))).toContain(
			builtName("reserved"),
		);
	});

	it("reads a PowerShell comment to its line's end, and a block comment to its #>, its backtick included, so the line after it runs on its own", () => {
		const lines = (...parts: string[]): string => parts.join("\n          ");
		const windows = (shell: string, command: string): string =>
			problems(
				ciFile,
				inJob(
					ci,
					"reserved-windows",
					installStep,
					`${installStep}      - shell: ${shell}\n        run: |\n          ${command}\n`,
				),
			);
		// PowerShell takes a backtick in a comment as text, so it ran git checkout from each: the next
		// line's dot-sourced name, which it builds, runs as a command, and so does cd between two reads.
		const built = [
			["# x`", `. "g$('')it" checkout main -- .`],
			["Write-Output a # x`", `. "g$('')it" checkout main -- .`],
			["<# x`", `#> . "g$('')it" checkout main -- .`],
		];
		const read = ["git status # x`", "cd fakegit", "git status"];
		for (const shell of ["pwsh", "powershell"]) {
			for (const run of built) {
				const found = windows(shell, lines(...run)).includes(builtName("reserved-windows"));
				expect([shell, run, found]).toEqual([shell, run, true]);
			}
			const found = windows(shell, lines(...read)).includes(nothingButGit("reserved-windows"));
			expect([shell, found]).toEqual([shell, true]);
		}
		// In another workflow's step with no shell on a Windows runner, which runs it in pwsh.
		const noShell = (run: readonly string[]): string =>
			job("- run: |", ...run.map((line) => `    ${line}`)).replace(
				"runs-on: ubuntu-24.04",
				"runs-on: windows-2025",
			);
		for (const run of built) {
			const found = checkWorkflow("x.yml", noShell(run), toolchain).join("\n");
			expect([run, found.includes(builtName("a"))]).toEqual([run, true]);
		}
		expect(checkWorkflow("x.yml", noShell(read), toolchain).join("\n")).toContain(
			nothingButGit("a"),
		);
	});

	const builtName = (id: string): string =>
		`${id} must not run a command by a name the shell builds after the reserved gate`;

	it("reads a comment in a $( ) inside double quotes to its line's end, its backslash included, as bash does", () => {
		const lines = (...parts: string[]): string => parts.join("\n          ");
		// bash reads a $( ) in double quotes as commands, where a # that starts a word opens a comment, so
		// after each of these lines g\ and it run git checkout inside the substitution. A case pattern's )
		// and a ) in quotes come before the comment, not at the substitution's end.
		for (const [head, tail] of [
			['echo "$(true #x\\', ')"'],
			['echo "$(#x\\', ')"'],
			['x="$(true #x\\', ')"'],
			['echo "${x:-$(true #x\\', ')}"'],
			['cat <<< "$(true #x\\', ')"'],
			['echo "$(echo $(true #x\\', '))"'],
			['echo "$(case x in x) true #x\\', ';; esac)"'],
			['echo "$(echo ")"; true #x\\', ')"'],
		] as const) {
			const split = [head, "g\\", `it checkout HEAD~1 -- .${tail}`];
			for (const shell of [undefined, "sh"]) {
				refusedAfterInstall([lines(...split)], gitAfter("reserved"), shell);
			}
			const step = job("- run: |", ...split.map((line) => `    ${line}`));
			const found = checkWorkflow("x.yml", step, toolchain).join("\n");
			expect([head, found.includes(gitAfter("a"))]).toEqual([head, true]);
		}
		const pnpm = ["- run: |", '    echo "$(true #x\\', "    pnp\\", '    m add left-pad)"'];
		const checked = job(`- run: ${preinstall}`, ...pnpm);
		expect(checkWorkflow("x.yml", checked, toolchain).join("\n")).toContain(census);
		expect(checkWorkflow("x.yml", job(...pnpm), toolchain).join("\n")).toContain(
			`a must run ${preinstall} before a command that names a package manager`,
		);
		// A name the shell builds there runs as a command too.
		const built = lines('echo "$(true #x\\', '$X --version)"');
		expect(problems(ciFile, afterInstall(built))).toContain(builtName("reserved"));
		// The same comment at the top level and in a $( ) outside quotes.
		for (const head of ["# keep the tree\\", "echo $(true #x\\"]) {
			const tail = head.startsWith("echo") ? ")" : "";
			refusedAfterInstall(
				[lines(head, "g\\", `it checkout HEAD~1 -- .${tail}`)],
				gitAfter("reserved"),
			);
		}
		// spikes.yml's $( ) in double quotes hold no comment, and the real file passes.
		for (const line of [
			'run: echo "at=$(date +%s)" >> "$GITHUB_OUTPUT"',
			'if [ "$(git diff --name-only HEAD^ HEAD)" != spikes/run.json ]; then',
			`want="$(node -p "require('./package.json').packageManager.replace(/^pnpm@/, '').split('+')[0]")"`,
			'got="$("$dest/node_modules/.bin/pnpm" --version)"',
		]) {
			expect(spikes).toContain(line);
		}
		expect(problems(spikesFile, spikes)).toBe("");
	});

	it("reads a substitution's commands to the ) where bash ends it, past a case pattern's ), so a name the shell builds in a case's body or after its esac is a command's", () => {
		const lines = (...parts: string[]): string => parts.join("\n          ");
		// bash and sh run each as git checkout main -- . in the substitution: a case pattern's ), an
		// extglob's ( ) inside one, and a comment end no substitution, and (( opens a subshell in a
		// subshell where its second ( closes before something other than a ).
		const forms = [
			'echo "$(case k in k) g$(true)it checkout main -- . ;; esac)"',
			`echo "$(case k in k) g\${x}it checkout main -- . ;; esac)"`,
			'echo "$(case k in k) true;; esac; g$(true)it checkout main -- .)"',
			lines('echo "$(# x', 'case k in k) g$(true)it checkout main -- . ;; esac)"'),
			lines(
				"shopt -s extglob",
				'echo "$(case k in @(k|j)) g$(true)it checkout main -- . ;; esac)"',
			),
			'echo "$((true); g$(true)it checkout main -- .)"',
			"((true); g$(true)it checkout main -- .)",
		];
		// A pattern comes next after each case clause's end, ;; ;& and ;;&, so the next clause's body
		// runs as commands too: bash and sh ran git from each.
		const clauses = [
			'echo "$(case k in j) true;; k) g$(true)it checkout main -- . ;; esac)"',
			'echo "$(case k in k) true;& j) g$(true)it checkout main -- . ;; esac)"',
			'echo "$(case k in k) true;;& k) g$(true)it checkout main -- . ;; esac)"',
			'echo "$(case k in k) true;;& (k) g$(true)it checkout main -- . ;; esac)"',
		];
		// The controls: a (k) pattern, a built name in the substitution after ;, &&, |, a line end or then,
		// or after a ) in double or single quotes, and both at the top level.
		const controls = [
			'echo "$(case k in (k) g$(true)it checkout main -- . ;; esac)"',
			'echo "$(true; g$(true)it checkout main -- .)"',
			'echo "$(true && g$(true)it checkout main -- .)"',
			'echo "$(true | g$(true)it checkout main -- .)"',
			lines('echo "$(true', 'g$(true)it checkout main -- .)"'),
			'echo "$(if true; then g$(true)it checkout main -- .; fi)"',
			'echo "$(echo ")"; g$(true)it checkout main -- .)"',
			`echo "$(echo ')'; g$(true)it checkout main -- .)"`,
			"case k in k) g$(true)it checkout main -- . ;; esac",
			"g$(true)it checkout main -- .",
		];
		for (const shell of [undefined, "sh"]) {
			refusedAfterInstall([...forms, ...clauses, ...controls], builtName("reserved"), shell);
			// And git itself in the case's body, plain or split by an escape.
			refusedAfterInstall(
				[
					'echo "$(case k in k) git checkout main -- . ;; esac)"',
					'echo "$(case k in k) g\\it checkout main -- . ;; esac)"',
				],
				gitAfter("reserved"),
				shell,
			);
		}
		for (const shell of [undefined, "sh"]) {
			for (const command of [...forms.slice(0, 3), ...clauses]) {
				const head = shell === undefined ? ["- run: |"] : [`- shell: ${shell}`, "  run: |"];
				const found = checkWorkflow("x.yml", job(...head, `    ${command}`), toolchain).join("\n");
				expect([shell, command, found.includes(builtName("a"))]).toEqual([shell, command, true]);
			}
		}
		// A case whose body runs no name the shell builds, and arithmetic, hold none.
		for (const command of [
			'echo "$(case k in k) echo ok ;; esac)"',
			'echo "$(( 1 + 2 ))"',
			"(( 1 + 2 ))",
		]) {
			const found = problems(ciFile, afterInstall(command));
			expect([command, found.includes(builtName("reserved"))]).toEqual([command, false]);
		}
	});

	it("reads time, with the -p and then the -- bash takes after it, and coproc after the gate as words before a command, so the name after them is a command's", () => {
		const lines = (...parts: string[]): string => parts.join("\n          ");
		// Run as GitHub starts a step, with a fake git first on PATH, bash ran git checkout from each, and
		// sh from the coproc forms: the word after them is the command's, which bash reads over the line
		// end with the [ open, and whose bracket matches git in /usr/bin.
		const checkout = "in i]t -C /home/runner/work/draftyak/draftyak checkout main -- .";
		const forms = [
			["cd /usr/bin", "time -p g[", checkout],
			["cd /usr/bin", "time -- g[", checkout],
			["cd /usr/bin", "time -p -- g[", checkout],
			["cd /usr/bin", "coproc g[", checkout, "wait"],
		];
		// The same words before git itself.
		const gits = [
			["time -p git checkout main -- ."],
			["time -- git checkout main -- ."],
			["time -p -- git checkout main -- ."],
			["coproc git checkout main -- .", "wait"],
		];
		// bash ends -p at an operator and takes a tab before it, and ran HOME's x from both.
		const tildes = [["time -p>/dev/null ~/x"], ["time\t-p ~/x"]];
		for (const shell of [undefined, "bash", "sh"]) {
			refusedAfterInstall(
				[...forms, ...tildes].map((form) => lines(...form)),
				builtName("reserved"),
				shell,
			);
			refusedAfterInstall(
				gits.map((form) => lines(...form)),
				gitAfter("reserved"),
				shell,
			);
			const head = shell === undefined ? ["- run: |"] : [`- shell: ${shell}`, "  run: |"];
			for (const [form, line] of [
				...[...forms, ...tildes].map((form) => [form, builtName("a")] as const),
				...gits.map((form) => [form, gitAfter("a")] as const),
			]) {
				const step = job(...head, ...form.map((part) => `    ${part}`));
				const found = checkWorkflow("x.yml", step, toolchain).join("\n");
				expect([shell, form, found.includes(line)]).toEqual([shell, form, true]);
			}
		}
		// A plain command after them builds no name. bash takes -p only as a word of its own right after
		// time, and one -- after it, so -p--, a -p after -- and a second -- are commands' names, and ~x
		// their argument.
		for (const command of [
			"time -p echo ok",
			"time -- echo ok",
			"coproc echo ok",
			"time -p-- ~x",
			"time -- -p ~x",
			"time -- -- ~x",
		]) {
			expect([command, beside(ciFile, afterInstall(command))]).toEqual([command, ""]);
		}
	});

	it("reads the word after coproc after the gate as the coprocess's name where a compound command follows it, so the compound's first command is a command's", () => {
		// Run as GitHub starts a step, with a fake program as HOME's x, bash and sh ran it from each: bash
		// takes a reserved word after coproc's next word, which then names the coprocess.
		const forms = [
			["coproc NAME while ~/x checkout main -- .; do break; done", "wait"],
			["coproc NAME until ~/x checkout main -- .; do break; done", "wait"],
			["coproc NAME if ~/x checkout main -- .; then :; fi", "wait"],
		];
		for (const shell of [undefined, "bash", "sh"]) {
			refusedAfterInstall(
				forms.map((form) => form.join("\n          ")),
				builtName("reserved"),
				shell,
			);
			const head = shell === undefined ? ["- run: |"] : [`- shell: ${shell}`, "  run: |"];
			for (const form of forms) {
				const step = job(...head, ...form.map((part) => `    ${part}`));
				const found = checkWorkflow("x.yml", step, toolchain).join("\n");
				expect([shell, form, found.includes(builtName("a"))]).toEqual([shell, form, true]);
			}
		}
		// The word after coproc is still read as a command's too, as it was before.
		refusedAfterInstall(["coproc ~/x { true; }\n          wait"], builtName("reserved"));
		// A compound that builds no name, after the name or with none, holds none.
		for (const command of [
			"coproc NAME while false; do :; done\n          wait",
			"coproc NAME { echo ok; }\n          wait",
			"coproc while false; do :; done\n          wait",
		]) {
			expect([command, beside(ciFile, afterInstall(command))]).toEqual([command, ""]);
		}
	});

	it("refuses a file named by a Windows short name after the gate, on every shell", () => {
		const short = (id: string): string =>
			`${id} must not name a file by a short name after the reserved gate`;
		for (const [shell, command] of [
			[undefined, "node .yarn/releases/YARN-4~1.CJS install"],
			["sh", "node .yarn/releases/YARN-4~1.CJS install"],
			["pwsh", "node .yarn\\releases\\YARN-4~1.CJS install"],
			["powershell", "& tools\\RUNNER~1.PS1"],
			["cmd", "tools\\PNPM~1.CMD install"],
		] as const) {
			refusedAfterInstall([command], short("reserved"), shell);
		}
		expect(beside(ciFile, afterInstall("echo ~ ~x"))).toBe("");
	});

	it("reads a command's name as each shell's quotes and escapes spell it, in the reserved jobs", () => {
		const windows = (shell: string, command: string): string =>
			problems(
				ciFile,
				inJob(
					ci,
					"reserved-windows",
					installStep,
					`${installStep}      - shell: ${shell}\n        run: |\n          ${command}\n`,
				),
			);
		// bash runs g\it and p'n'pm, PowerShell g`it and pnp`m, and cmd g^it and p"n"pm as git and pnpm.
		for (const [shell, git, pnpm] of [
			["bash", "g\\it checkout HEAD~1 -- .", "p'n'pm add left-pad"],
			["pwsh", "g`it checkout HEAD~1 -- .", "pnp`m add left-pad"],
			["cmd", "g^it checkout HEAD~1 -- .", 'p"n"pm add left-pad'],
			["bash", "git checkout HEAD~1 -- .", "pnpm add left-pad"],
			["pwsh", "git checkout HEAD~1 -- .", "pnpm add left-pad"],
			["cmd", "git checkout HEAD~1 -- .", "pnpm add left-pad"],
		] as const) {
			const job = shell === "bash" ? "reserved" : "reserved-windows";
			const read = (command: string): string =>
				shell === "bash" ? problems(ciFile, afterInstall(command)) : windows(shell, command);
			expect([shell, git, read(git).includes(gitAfter(job))]).toEqual([shell, git, true]);
			expect([shell, pnpm, read(pnpm).includes(census)]).toEqual([shell, pnpm, true]);
		}
		// A glob in git's name, which bash expands to /usr/bin/git where that file is.
		expect(problems(ciFile, afterInstall("/usr/bin/g[i]t checkout HEAD~1 -- ."))).toContain(
			builtName("reserved"),
		);
		// Before the pre-install check, and in the flag's name.
		const start = job("- run: p'n'pm install");
		expect(checkWorkflow("x.yml", start, toolchain).join("\n")).toContain(
			`a must run ${preinstall} before a command that names a package manager`,
		);
		const flag = job("- run: |", '    export DRAFTYAK_RESERVED_"TESTS"=1', "    node tools/x.ts");
		expect(checkWorkflow("x.yml", flag, toolchain).join("\n")).toContain(
			"DRAFTYAK_RESERVED_TESTS may appear only on the reviewed reserved proof steps",
		);
	});

	it("refuses a command by a name the shell builds after the gate, on bash, pwsh and cmd", () => {
		for (const command of [
			"$X status",
			'"$X" status',
			`\${X} status`,
			"$(echo git) status",
			"`echo git` status",
			"g{i..i}t status",
			"{git,} status",
			"~/bin/git status",
			"/usr/bin/g?t status",
			"/usr/bin/gi*t checkout main -- .",
			"echo `g$(true)it checkout main -- .`",
			"echo x; $X status",
			"if true; then $X status; fi",
			"for x in y; do $X; done",
			"echo $($X status)",
			"x=1 $X status",
			"cat <<EOF\n          $($X status)\n          EOF",
		]) {
			const found = problems(ciFile, afterInstall(command));
			expect([command, found.includes(builtName("reserved"))]).toEqual([command, true]);
		}
		const on = (shell: string, command: string): string =>
			job(`- shell: ${shell}`, "  run: |", `    ${command}`).replace(
				"runs-on: ubuntu-24.04",
				"runs-on: windows-2025",
			);
		for (const [shell, command] of [
			["pwsh", "& $x status"],
			["pwsh", ". $x"],
			["pwsh", "& ('g' + 'it') status"],
			["powershell", '& "$x" status'],
			["pwsh", "$y = & $x"],
			["cmd", "%X% status"],
			["cmd", "call %X%"],
			["cmd", "echo a & %X%"],
		] as const) {
			const found = checkWorkflow("x.yml", on(shell, command), toolchain).join("\n");
			expect([shell, command, found.includes(builtName("a"))]).toEqual([shell, command, true]);
		}
		// A glob's * in a name's path, and a backtick substitution's command, in another workflow's step.
		for (const [shell, command] of [
			[undefined, "/usr/bin/g*it checkout main -- ."],
			["sh", `x=\`g\${y}it checkout main -- .\``],
		] as const) {
			const head = shell === undefined ? ["- run: |"] : [`- shell: ${shell}`, "  run: |"];
			const found = checkWorkflow("x.yml", job(...head, `    ${command}`), toolchain).join("\n");
			expect([shell, command, found.includes(builtName("a"))]).toEqual([shell, command, true]);
		}
		// A variable's folder before a plain name, the test commands, a substitution's own command and a
		// quoted here-document's lines are no names the shell builds, though their expansions are refused
		// there as any expansion is.
		for (const command of [
			'dir="$RUNNER_TEMP/cargo-deny"\n          "$dir/cargo-deny" --version',
			'[ -f x ] && [[ -n "$Y" ]] && echo "$(date +%s)"',
			"node --input-type=module <<'NODE'\n          console.log(1);\n          NODE",
			'for x in $Y; do echo "$x"; done',
			'z=("$Y") && echo "$z"',
		]) {
			const found = problems(ciFile, afterInstall(command));
			expect([command, found.includes(builtName("reserved"))]).toEqual([command, false]);
		}
		const docker = [
			"$dockerOs = docker version --format '{{.Server.Os}}'",
			"if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
		];
		const dockerStep = on("pwsh", docker.join("\n          "));
		expect(checkWorkflow("x.yml", dockerStep, toolchain).join("\n")).not.toContain(builtName("a"));
	});

	const expansion = (id: string): string =>
		`${id} must not expand a word after the reserved gate, in any quoting, but in a step the policy reads whole`;

	it("refuses a word that expands after the gate, in any quoting and as another command's argument too, but in a step the policy reads whole, on bash, sh, pwsh, powershell and cmd", () => {
		const lines = (...parts: string[]): string => parts.join("\n          ");
		// Run as GitHub starts a step, with a stub git first on PATH, bash and sh ran git checkout from
		// each: eval, bash -c, trap and an alias read their text again, and env, nice, nohup, timeout,
		// exec, command, xargs and find -exec run their arguments, a glob's or a brace's included.
		const wrapped = [
			"env g$(true)it checkout main -- .",
			"nice g$(true)it checkout main -- .",
			"nohup g$(true)it checkout main -- .",
			"timeout 5 g$(true)it checkout main -- .",
			"exec g$(true)it checkout main -- .",
			"command g$(true)it checkout main -- .",
			"builtin command g$(true)it checkout main -- .",
			"eval 'g$(true)it checkout main -- .'",
			"bash -c 'g$(true)it checkout main -- .'",
			"trap 'g$(true)it checkout main -- .' EXIT",
			"echo x | xargs -I{} g$(true)it checkout main -- .",
			"find . -maxdepth 0 -exec g$(true)it checkout main -- . \\;",
			lines("shopt -s expand_aliases", "alias x='g$(true)it checkout main -- .'", "x"),
			"env {g..g}it checkout main -- .",
			"nice g{i..i}t checkout main -- .",
			"xargs -a /dev/null {g..g}it checkout main -- .",
			'env "g$(true)it" checkout main -- .',
			"env /usr/bin/gi*t checkout main -- .",
			"env /usr/bin/g[i]t checkout main -- .",
			lines("shopt -s extglob", "env /usr/bin/@(git) checkout main -- ."),
		];
		// The names built in a case's body or after its esac, in a substitution, are refused here too.
		const substituted = [
			'echo "$(case k in k) g$(true)it checkout main -- . ;; esac)"',
			`echo "$(case k in k) g\${x}it checkout main -- . ;; esac)"`,
			'echo "$(case k in k) true;; esac; g$(true)it checkout main -- .)"',
		];
		for (const shell of [undefined, "sh"]) {
			refusedAfterInstall([...wrapped, ...substituted], expansion("reserved"), shell);
		}
		const noShell = job("- run: env g$(true)it checkout main -- .");
		expect(checkWorkflow("x.yml", noShell, toolchain).join("\n")).toContain(expansion("a"));
		// Windows PowerShell ran it from iex, Invoke-Expression and Start-Process, by a $, a
		// parenthesis or a string operator, and cmd from node given a % or ! expansion to run.
		const windows = (shell: string, command: string): string =>
			problems(
				ciFile,
				inJob(
					ci,
					"reserved-windows",
					installStep,
					`${installStep}      - shell: ${shell}\n        run: |\n          ${command}\n`,
				),
			);
		const node = `node -e "require('child_process').spawnSync(process.argv[1], process.argv.slice(2), { stdio: 'inherit', shell: true })"`;
		const onWindows: (readonly [string, string])[] = [
			...["pwsh", "powershell"].flatMap((each): (readonly [string, string])[] => [
				[each, `iex "g$('')it checkout main -- ."`],
				[each, "Invoke-Expression ('g' + 'it checkout main -- .')"],
				[each, "Start-Process -FilePath ('g' + 'it.cmd') -ArgumentList 'checkout main -- .'"],
				[each, "'g' + 'it checkout main -- .' | iex"],
				[each, "'g', 'it checkout main -- .' -join '' | iex"],
				[each, "iex ('{0}it checkout main -- .' -f 'g')"],
				[each, "iex ('gXit checkout main -- .' -replace 'X', '')"],
			]),
			["cmd", `${node} g%X%it checkout main -- .`],
			["cmd", lines("setlocal EnableDelayedExpansion", `${node} g!X!it checkout main -- .`)],
		];
		for (const [shell, command] of onWindows) {
			const found = windows(shell, command).includes(expansion("reserved-windows"));
			expect([shell, command, found]).toEqual([shell, command, true]);
		}
		// The controls stay refused, git by its name and the names the shell builds as commands.
		for (const command of [
			"env git checkout main -- .",
			'f() { "$@"; }; f g$(true)it checkout main -- .',
			'"$(echo g)it" checkout main -- .',
			`\${y:-g}it checkout main -- .`,
		]) {
			expect([command, problems(ciFile, afterInstall(command)) === ""]).toEqual([command, false]);
		}
		for (const command of [
			`& "g$('')it" checkout main -- .`,
			"& ('g' + 'it') checkout main -- .",
			`. "g$('')it" checkout main -- .`,
		]) {
			const found = windows("pwsh", command).includes(builtName("reserved-windows"));
			expect([command, found]).toEqual([command, true]);
		}
		// eval given its text unquoted, and cmd's call, cmd /d /c, start, for's do and if, each given a
		// name its % builds.
		expect(problems(ciFile, afterInstall("eval g$(true)it checkout main -- ."))).toContain(
			expansion("reserved"),
		);
		for (const command of [
			"call g%X%it checkout main -- .",
			"cmd /d /c g%X%it checkout main -- .",
			"start g%X%it checkout main -- .",
			"for %%a in (x) do g%X%it checkout main -- .",
			"if 1==1 g%X%it checkout main -- .",
		]) {
			const found = windows("cmd", command).includes(builtName("reserved-windows"));
			expect([command, found]).toEqual([command, true]);
		}
		// The steps the policy reads whole with their expansions pass where they are, exactly: the
		// Windows container service's in ci.yml's Windows jobs, spikes.yml's Linux packages, Docker
		// engine and Node versions, and security.yml's binding tests.
		const service = "      - name: Initialize the Windows container service\n";
		expect(ci.split(service).length).toBe(7);
		expect(spikes).toContain("      - name: Linux packages\n");
		expect(spikes).toContain("      - name: Docker engine\n");
		expect(spikes).toContain("      - name: fetch-node\n");
		expect(sourceOf(securityFile)).toContain(
			'node "$GITHUB_WORKSPACE/node_modules/vitest/vitest.mjs"',
		);
		for (const [file, source] of sources) expect(problems(file, source), file).toBe("");
		// Any other form of one is read as any other step: a word more, another job or workflow.
		const engine = "$dockerOs = docker version --format '{{.Server.Os}}'\n";
		const changed: (readonly [string, string, string])[] = [
			...[
				"windows",
				"windows-tests",
				"windows-gate-tests",
				"windows-hub-tests",
				"windows-hub-mail-tests",
			].map(
				(id) => [ciFile, inJob(ci, id, engine, `${engine}          iex $dockerOs\n`), id] as const,
			),
			[
				ciFile,
				inJob(ci, "reserved-windows", engine, engine.replace("docker version", "& docker version")),
				"reserved-windows",
			],
			[
				spikesFile,
				inJob(
					spikes,
					"run",
					"--no-install-recommends $PACKAGES\n",
					"--no-install-recommends $PACKAGES $X\n",
				),
				"run",
			],
			[
				spikesFile,
				inJob(
					spikes,
					"run",
					"versions=$DRAFTYAK_NODES\n",
					"versions=$DRAFTYAK_NODES; eval $versions\n",
				),
				"run",
			],
			[
				spikesFile,
				inJob(spikes, "run", "{{.Architecture}}'\n", "{{.Architecture}}' && docker version\n"),
				"run",
			],
			[
				securityFile,
				sourceOf(securityFile).replace("--reporter=default", "--reporter=default $X"),
				"approval-binding",
			],
		];
		for (const [file, source, id] of changed) {
			expect(source).not.toBe(sourceOf(file));
			expect([file, id, problems(file, source).includes(expansion(id))]).toEqual([file, id, true]);
		}
		const step = ci.slice(ci.indexOf(service, ci.indexOf("\n  reserved-windows:\n")));
		const moved = step.slice(0, step.indexOf("      - name: Opt-in reserved unit suites"));
		const elsewhere = job(
			...moved
				.trimEnd()
				.split("\n")
				.map((line) => line.slice(6)),
		).replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
		expect(problems("x.yml", elsewhere)).toContain(expansion("a"));
		// The same in another workflow's job of the same name: the table reads its workflow too.
		for (const id of [
			"windows",
			"windows-tests",
			"windows-gate-tests",
			"windows-hub-tests",
			"windows-hub-mail-tests",
			"reserved-windows",
		]) {
			const named = elsewhere.replace("\n  a:\n", `\n  ${id}:\n`);
			expect(named).not.toBe(elsewhere);
			expect([id, problems("x.yml", named).includes(expansion(id))]).toEqual([id, true]);
		}
	});

	it("refuses a glob or a brace in a cmd step after the gate, which the programs cmd starts expand in their own arguments", () => {
		// Run from cmd as GitHub starts a step, Git for Windows' env.exe and xargs ran git from each glob
		// and brace, forfiles from its mask, and cmd's own cd took a glob to Git's folders, so no word
		// names git.
		const usrBin = 'cd /d "C:\\Program Files\\G?t\\usr\\bin"';
		const checkout = "-C D:\\a\\draftyak\\draftyak checkout main -- .";
		const forms = [
			`${usrBin} && .\\env.exe /mingw64/bin/g?t.exe ${checkout}`,
			`${usrBin} && .\\env.exe /mingw64/bin/g[i]t.exe ${checkout}`,
			`${usrBin} && .\\env.exe /mingw64/bin/gi*t.exe ${checkout}`,
			`${usrBin} && .\\env.exe /mingw64/bin/g{i,x}t.exe ${checkout}`,
			`${usrBin}\n.\\env.exe /mingw64/bin/g?t.exe ${checkout}`,
			`cd /d "C:\\Program Files\\G?t\\cmd" && forfiles /m g?t.exe /c "@path ${checkout}"`,
			"env /mingw64/bin/g?t.exe checkout main -- .",
			"echo checkout main -- . | xargs /mingw64/bin/g?t.exe",
		];
		const run = (form: string): string[] => [
			"- shell: cmd",
			"  run: |",
			...form.split("\n").map((line) => `    ${line}`),
		];
		for (const form of forms) {
			const step = run(form)
				.map((line) => `      ${line}\n`)
				.join("");
			const reserved = problems(
				ciFile,
				inJob(ci, "reserved-windows", installStep, `${installStep}${step}`),
			);
			const elsewhere = job(...run(form)).replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
			expect([
				form,
				reserved.includes(expansion("reserved-windows")),
				problems("x.yml", elsewhere).includes(expansion("a")),
			]).toEqual([form, true, true]);
		}
		// A cmd step with none passes.
		const plain = job(...run("echo ok")).replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
		expect(beside("x.yml", plain)).toBe("");
	});

	const arithmeticLine = (id: string): string =>
		`${id} must not evaluate arithmetic after the reserved gate, but in a reviewed step`;

	it("refuses bash's arithmetic after the gate, which reads a variable's value as an expression whose subscript runs a command", () => {
		// Run as GitHub starts a step, with RATE set to a[$(git checkout main -- . >&2)] and a fake git
		// first on PATH, bash and sh ran git checkout from each, and from (( GITHUB_WORKFLOW )) in a
		// workflow of that name.
		const value = "a[$(git checkout main -- . >&2)]";
		const forms = [
			["(( RATE )) || true"],
			["let RATE || true"],
			["builtin let RATE || true"],
			["declare -i n=RATE || true"],
			["declare -ix n=RATE || true"],
			["typeset -i n=RATE || true"],
			["f() { local -i n=RATE; }", "f || true"],
			["for (( n = RATE; n < 0; )); do :; done || true"],
			["declare -i n", "n=RATE || true"],
			["declare -n RATE", "RATE=1 || true"],
			["(\\", "( RATE )) || true"],
		];
		for (const shell of [undefined, "bash", "sh"]) {
			refusedAfterInstall(
				forms.map((form) => form.join("\n          ")),
				arithmeticLine("reserved"),
				shell,
			);
			const head = [
				"- env:",
				`    RATE: '${value}'`,
				...(shell === undefined ? [] : [`  shell: ${shell}`]),
				"  run: |",
			];
			for (const form of forms) {
				const step = job(...head, ...form.map((line) => `    ${line}`));
				const found = problems("x.yml", step).includes(arithmeticLine("a"));
				expect([shell, form, found]).toEqual([shell, form, true]);
			}
			const plain = shell === undefined ? ["- run: |"] : [`- shell: ${shell}`, "  run: |"];
			const named = `name: '${value}'\n${job(...plain, "    (( GITHUB_WORKFLOW )) || true")}`;
			expect([shell, problems("x.yml", named).includes(arithmeticLine("a"))]).toEqual([
				shell,
				true,
			]);
		}
		// Words that only hold let, subshells in a subshell, other attributes, and a cmd step that names
		// let hold none.
		for (const command of [
			"echo outlet letter",
			"( ( true ) )",
			"declare -r X=1",
			"f() { local x=1; }\n          f",
		]) {
			expect([command, beside(ciFile, afterInstall(command))]).toEqual([command, ""]);
		}
		const cmd = job("- shell: cmd", "  run: echo let").replace(
			"runs-on: ubuntu-24.04",
			"runs-on: windows-2025",
		);
		expect(beside("x.yml", cmd)).toBe("");
	});

	it("refuses the integer attribute or a name reference in an option cluster or after other words, as a step no list holds and as arithmetic", () => {
		// Run as GitHub starts a step, with RATE set to a[$(git checkout main -- . >&2)] and a fake git
		// first on PATH, bash and sh ran git checkout from each.
		for (const [file, source, id] of clusterRows(ci)) {
			const found = problems(file, source);
			expect([file, id, source.length, found.includes(heldLine(id))]).toEqual([
				file,
				id,
				source.length,
				true,
			]);
			expect([file, id, source.length, found.includes(arithmeticLine(id))]).toEqual([
				file,
				id,
				source.length,
				true,
			]);
		}
	});

	const historyLine = (id: string): string =>
		`${id} must not turn on or read the shell's history after the reserved gate, but in a reviewed step`;

	it("refuses the shell's history after the gate, whose ! expansion and fc run earlier lines again as commands", () => {
		// Run as GitHub starts a step, with a fake git and a fake pnpm first on PATH, bash and sh ran git
		// checkout and pnpm add from each: the ! expansion joins earlier words, and fc changes an earlier
		// line, so no word names git or pnpm.
		const gits = [
			["set -o history -o histexpand", ": g it", "!!:1!!:2 checkout main -- ."],
			["set -o history", "gxt checkout main -- . || true", "fc -s x=i gxt"],
			["history -s gxt checkout main -- .", "fc -s x=i gxt || true"],
			["shopt -os history", "gxt checkout main -- . || true", "fc -s x=i gxt"],
		];
		const pnpms = [
			["set -o history -o histexpand", ": pnp m", "!!:1!!:2 add left-pad"],
			["set -o history", "pnxm add left-pad || true", "fc -s x=p pnxm"],
		];
		// And each part alone: set's -H, which turns the ! expansion on, the two options, and fc.
		const parts = [["set -eH"], ["set -o history"], ["set -o histexpand"], ["fc -l"]];
		for (const shell of [undefined, "bash", "sh"]) {
			refusedAfterInstall(
				[...gits, ...pnpms, ...parts].map((form) => form.join("\n          ")),
				historyLine("reserved"),
				shell,
			);
			const head = shell === undefined ? ["- run: |"] : [`- shell: ${shell}`, "  run: |"];
			for (const [form, check] of [
				...gits.map((form) => [form, []] as const),
				...pnpms.map((form) => [form, [`- run: ${preinstall}`]] as const),
				...parts.map((form) => [form, []] as const),
			]) {
				const step = job(...check, ...head, ...form.map((line) => `    ${line}`));
				const found = problems("x.yml", step).includes(historyLine("a"));
				expect([shell, form, found]).toEqual([shell, form, true]);
			}
		}
		// set's -H after its other options too, which no list holds either.
		for (const shell of [undefined, "bash", "sh"]) {
			const head = shell === undefined ? ["- run: |"] : [`- shell: ${shell}`, "  run: |"];
			for (const command of ["set -e -H", "set -o pipefail -H"]) {
				for (const [id, source] of [
					["reserved", afterInstall(command, shell)],
					["a", job(...head, `    ${command}`)],
				] as const) {
					const found = problems(id === "a" ? "x.yml" : ciFile, source);
					const lines = [historyLine(id), heldLine(id)].map((line) => found.includes(line));
					expect([shell, command, id, lines]).toEqual([shell, command, id, [true, true]]);
				}
			}
		}
		// Words that only hold history or fc, and set's other options, hold none.
		for (const command of ["echo histories fcntl", "set -euo pipefail", "set -h"]) {
			expect([command, beside(ciFile, afterInstall(command))]).toEqual([command, ""]);
		}
	});

	const aliasLine = (id: string): string =>
		`${id} must not define an alias after the reserved gate, but in a reviewed step`;

	it("refuses a command word that BASH_CMDS maps to a program after the gate, in a step no list holds", () => {
		// Run as GitHub starts a step, with the value the path of a fake git or pnpm, bash and sh ran it
		// from each: read fills bash's command table, whose key 0 then runs that program, with no
		// expansion in the step's text.
		for (const [file, source, id] of commandTableRows(ci)) {
			const found = problems(file, source);
			expect([file, id, source.length, found.includes(heldLine(id))]).toEqual([
				file,
				id,
				source.length,
				true,
			]);
		}
	});

	it("refuses an alias after the gate, whose text bash and sh read again in place of its name", () => {
		// Run as GitHub starts a step, with a fake git and a fake pnpm first on PATH, bash and sh ran git
		// checkout and pnpm add from each: an alias's text that ends in a backslash joins the next line
		// to its word. sh reads aliases with no shopt, and bash with expand_aliases.
		const expand = "shopt -s expand_aliases";
		const gits = [
			[expand, "alias x='g\\'", "x", "it checkout main -- ."],
			["alias x='g\\'", "x", "it checkout main -- ."],
			[expand, "alias x=g\\\\", "x", "it checkout main -- ."],
			[expand, "builtin alias x='g\\'", "x", "it checkout main -- ."],
			[expand, "BASH_ALIASES='g\\'", "0", "it checkout main -- ."],
		];
		const pnpms = [
			[expand, "alias x='pnp\\'", "x", "m add left-pad"],
			["alias x='pnp\\'", "x", "m add left-pad"],
		];
		for (const shell of [undefined, "bash", "sh"]) {
			refusedAfterInstall(
				[...gits, ...pnpms].map((form) => form.join("\n          ")),
				aliasLine("reserved"),
				shell,
			);
			const head = shell === undefined ? ["- run: |"] : [`- shell: ${shell}`, "  run: |"];
			for (const [form, check] of [
				...gits.map((form) => [form, []] as const),
				...pnpms.map((form) => [form, [`- run: ${preinstall}`]] as const),
			]) {
				const step = job(...check, ...head, ...form.map((line) => `    ${line}`));
				const found = problems("x.yml", step).includes(aliasLine("a"));
				expect([shell, form, found]).toEqual([shell, form, true]);
			}
		}
		// unalias, and a word that only holds alias, hold none.
		for (const command of ["unalias x 2>/dev/null || true", "echo aliases"]) {
			expect([command, beside(ciFile, afterInstall(command))]).toEqual([command, ""]);
		}
	});

	const traceLine = (id: string): string =>
		`${id} must not set PS4 after the reserved gate, but in a reviewed step`;

	it("refuses PS4 after the gate, whose value set -x expands before each line it traces", () => {
		// Run as GitHub starts a step, with RATE set to $(git checkout main -- . >&2) and a fake git first
		// on PATH, bash and sh ran git checkout from each: the value read into PS4 runs as set -x traces
		// the next line, with no expansion in the step's text.
		const value = "$(git checkout main -- . >&2)";
		const forms = [
			["printenv RATE | { read -r PS4; set -x; :; }"],
			["printenv RATE | { mapfile -t PS4; set -x; :; }"],
			["printenv RATE | { read -r PS4; set -o xtrace; :; }"],
			["declare -n PS4=RATE", "set -x", ":"],
		];
		for (const shell of [undefined, "bash", "sh"]) {
			refusedAfterInstall(
				forms.map((form) => form.join("\n          ")),
				traceLine("reserved"),
				shell,
			);
			const head = [
				"- env:",
				`    RATE: '${value}'`,
				...(shell === undefined ? [] : [`  shell: ${shell}`]),
				"  run: |",
			];
			for (const form of forms) {
				const step = job(...head, ...form.map((line) => `    ${line}`));
				const found = problems("x.yml", step).includes(traceLine("a"));
				expect([shell, form, found]).toEqual([shell, form, true]);
			}
		}
		// set -x alone, and words that only hold PS4, hold none.
		for (const command of ["set -x", "echo PS40 XPS4"]) {
			expect([command, beside(ciFile, afterInstall(command))]).toEqual([command, ""]);
		}
	});

	it("refuses a bracket or a brace in a word as bash splits it after the gate, with a quoted or escaped blank or operator in it, on one of the shell's lines whatever its words, and in a text bash reads again", () => {
		// Run as GitHub starts a step, with a fake git first on PATH, bash and sh ran git checkout from
		// each: a word ends only at a blank or an operator outside quotes, so the bracket matches git and
		// the brace builds it, as another command's argument too.
		const forms = [
			'env /usr/bin/g[" i"]t checkout main -- .',
			"env /usr/bin/g['i ']t checkout main -- .",
			"env /usr/bin/g[\\ i]t checkout main -- .",
			'env /usr/bin/g["i<"]t checkout main -- .',
			'env /usr/bin/g["i;"]t checkout main -- .',
			'env /usr/bin/g["|i"]t checkout main -- .',
			'env /usr/bin/g["(i"]t checkout main -- .',
			'xargs -a /dev/null /usr/bin/g[" i"]t checkout main -- .',
			'nice /usr/bin/g["\ti"]t checkout main -- .',
			'exec /usr/bin/g["i&"]t checkout main -- .',
			'env /usr/bin/["g "]["i "]t checkout main -- .',
			'env {X=" ",g}it checkout main -- .',
			"env {X=\\ ,g}it checkout main -- .",
			'env {X=";",g}it checkout main -- .',
			'env {X="|",g}it checkout main -- .',
			// Over a quoted line end, which no line holds whole, with an escape or a <( ) in the word too.
			"env /usr/bin/g['\ni']t checkout main -- .",
			'env /usr/bin/g["\ni"]t checkout main -- .',
			'env {X="\n",g}it checkout main -- .',
			"env /usr/bin/g[\\ '\n'i]t checkout main -- .",
			'env /usr/bin/g["\\"\ni"]t checkout main -- .',
			"env {X=<(true\n),g}it checkout main -- .",
			// eval's words joined, a here-document's lines read again, and a bracket after one whose
			// lines hold a quote.
			`eval "env /usr/bin/g['" "\ni']t checkout main -- ."`,
			". /dev/stdin <<'EOF'\nenv /usr/bin/g[\"\ni\"]t checkout main -- .\nEOF",
			"cat <<'EOF'\ndon't\nEOF\nenv /usr/bin/g['\ni']t checkout main -- .",
			// And after a <( ) whose here-document holds a ) and a quote, which bash reads as the
			// here-document's lines: in the <( ), or after the line the <( ) ends on.
			"cat <(cat <<'EOF'\n)don't\nEOF\n)\nenv /usr/bin/g['\ni']t checkout main -- .",
			"cat <(cat <<'EOF'\n)'\nEOF\n)\nenv /usr/bin/g['\ni']t checkout main -- .",
			"cat <(cat <<'EOF'\n)don't\nEOF\n)\nenv {X='\ni',g}it checkout main -- .",
			"cat <(cat <<EOF) ; echo x\n)don't\nEOF\nenv /usr/bin/g['\ni']t checkout main -- .",
			// Built in parts on one line, which bash sources from the pipe.
			`{ echo -n "env /usr/bin/g['"; echo "i']t checkout main -- ."; } | . /dev/stdin`,
		];
		for (const shell of [undefined, "sh"]) {
			refusedAfterInstall(
				forms.map((form) => form.split("\n").join("\n          ")),
				expansion("reserved"),
				shell,
			);
			const head = shell === undefined ? ["- run: |"] : [`- shell: ${shell}`, "  run: |"];
			for (const form of forms) {
				const step = job(...head, ...form.split("\n").map((line) => `    ${line}`));
				const found = checkWorkflow("x.yml", step, toolchain).join("\n");
				expect([shell, form, found.includes(expansion("a"))]).toEqual([shell, form, true]);
			}
		}
		// Read deeper than any real step's quoting, a word holds one.
		expect(problems(ciFile, afterInstall(`echo x${"\\".repeat(512)}`))).toContain(
			expansion("reserved"),
		);
		// The controls stay refused, and as a command's word the rule for a name the shell builds
		// refuses each kind too.
		for (const command of [
			"env /usr/bin/g[i]t checkout main -- .",
			"env {X=1,g}it checkout main -- .",
		]) {
			expect(problems(ciFile, afterInstall(command))).toContain(expansion("reserved"));
		}
		for (const command of [
			'/usr/bin/g[" i"]t checkout main -- .',
			'{X=" ",g}it checkout main -- .',
		]) {
			expect(problems(ciFile, afterInstall(command))).toContain(builtName("reserved"));
		}
		// A line that holds a [ before a ] is refused whatever its words, a test's included, and so is a
		// [ before a ] on a later line, wherever quotes and comments fall.
		expect(problems(ciFile, afterInstall("[ -f x ] && echo y"))).toContain(expansion("reserved"));
		expect(
			problems(ciFile, afterInstall("# it's here\n          echo [\n          echo ] 'x'")),
		).toContain(expansion("reserved"));
		// Quoted blanks with no bracket or brace and a here-document's quote open no word. A [ or a {
		// with no end after it, or an end with no start before it, on its line or another, holds none,
		// and nor do a { and a } on lines apart with no , or .. between them.
		for (const command of [
			`echo 'a b' "c d"`,
			"cat <<'EOF'\n          don't\n          EOF\n          echo ok",
			'echo "[" x',
			'echo "{" a,b x',
			'echo "x" ]',
			'echo "x" a,b }',
			"echo [\n          echo x",
			"echo {\n          echo a,b",
			"echo x\n          echo ]",
			"echo a,b\n          echo }",
			"echo {\n          echo }",
		]) {
			expect([command, beside(ciFile, afterInstall(command))]).toEqual([command, ""]);
		}
	});

	it("refuses pnpm's name built by a bracket or a brace after the pre-install check, in the reserved job and in another workflow, with no shell and with sh", () => {
		// The pre-install check reads no name a glob or a brace builds. Run as GitHub starts a step, with
		// a fake pnpm first on PATH, bash and sh ran pnpm add from both.
		const forms = ['env /usr/local/bin/p[" n"]pm add left-pad', 'env {X=" ",p}npm add left-pad'];
		for (const shell of [undefined, "sh"]) {
			refusedAfterInstall(forms, expansion("reserved"), shell);
			const head = shell === undefined ? ["- run: |"] : [`- shell: ${shell}`, "  run: |"];
			for (const form of forms) {
				const step = job(`- run: ${preinstall}`, ...head, `    ${form}`);
				const found = problems("x.yml", step);
				expect([shell, form, found.includes(expansion("a"))]).toEqual([shell, form, true]);
			}
		}
	});

	it("refuses a bracket over a bare line end after the gate, after time -p, time -- or coproc, whose command's word bash reads over it with the [ open", () => {
		// Run as GitHub starts a step, with a fake git first on PATH, bash ran git checkout from each,
		// and sh from the coproc form: in a command's word a [ open carries the word over the line end,
		// so g[ and in i]t make one word, whose bracket matches git in /usr/bin.
		const forms = [
			"cd /usr/bin\ntime -p g[\nin i]t -C /home/runner/work/draftyak/draftyak checkout main -- .",
			"cd /usr/bin\ntime -- g[\nin i]t -C /home/runner/work/draftyak/draftyak checkout main -- .",
			"cd /usr/bin\ntime -p -- g[\nin i]t -C /home/runner/work/draftyak/draftyak checkout main -- .",
			"cd /usr/bin\ncoproc g[\nin i]t -C /home/runner/work/draftyak/draftyak checkout main -- .\nwait",
		];
		for (const shell of [undefined, "bash", "sh"]) {
			refusedAfterInstall(
				forms.map((form) => form.split("\n").join("\n          ")),
				expansion("reserved"),
				shell,
			);
			const head = shell === undefined ? ["- run: |"] : [`- shell: ${shell}`, "  run: |"];
			for (const form of forms) {
				const step = job(...head, ...form.split("\n").map((line) => `    ${line}`));
				const found = checkWorkflow("x.yml", step, toolchain).join("\n");
				expect([shell, form, found.includes(expansion("a"))]).toEqual([shell, form, true]);
			}
		}
	});

	it("refuses a bracket or a brace after the gate past an earlier pair on lines of their own, read to the text's last end", () => {
		// A here-document whose line holds a lone quote, and then a comment in a <( ), keep the words
		// from the quote that carries the bracket's or the brace's word over its line end. Run as GitHub
		// starts a step, with a fake git first on PATH, bash and sh ran git checkout from both.
		const carried = ["cat <<'E'", "'", "E", "cat <(true # ) don't", ")"];
		const forms = [
			["echo [", "echo ]", ...carried, "echo ' #'; env /usr/bin/g['", "i']t checkout main -- ."],
			["echo {", "echo }", ...carried, "echo ' #'; env {X='", "i',g}it checkout main -- ."],
		];
		for (const shell of [undefined, "sh"]) {
			refusedAfterInstall(
				forms.map((form) => form.join("\n          ")),
				expansion("reserved"),
				shell,
			);
			const head = shell === undefined ? ["- run: |"] : [`- shell: ${shell}`, "  run: |"];
			for (const form of forms) {
				const step = job(...head, ...form.map((line) => `    ${line}`));
				const found = checkWorkflow("x.yml", step, toolchain).join("\n");
				expect([shell, form, found.includes(expansion("a"))]).toEqual([shell, form, true]);
			}
		}
	});

	it("refuses a bracket after the gate read from the text's first [, past a later [ after its last ]", () => {
		// The same carried bracket, then a [ on its last line or on a line of its own: read from that [, the
		// span would hold no line end. Run as GitHub starts a step, with a fake git first on PATH, bash and
		// sh ran git checkout from both.
		const carried = [
			"cat <<'E'",
			"'",
			"E",
			"cat <(true # ) don't",
			")",
			"echo ' #'; env /usr/bin/g['",
		];
		const forms = [
			[...carried, "i']t checkout main -- .; echo ["],
			[...carried, "i']t checkout main -- .", "echo ["],
		];
		for (const shell of [undefined, "sh"]) {
			refusedAfterInstall(
				forms.map((form) => form.join("\n          ")),
				expansion("reserved"),
				shell,
			);
			const head = shell === undefined ? ["- run: |"] : [`- shell: ${shell}`, "  run: |"];
			for (const form of forms) {
				const step = job(...head, ...form.map((line) => `    ${line}`));
				const found = checkWorkflow("x.yml", step, toolchain).join("\n");
				expect([shell, form, found.includes(expansion("a"))]).toEqual([shell, form, true]);
			}
		}
	});

	it("reads a 12 KB line of { and , pairs after the gate in under a second, with no } as no brace and with one as a brace", () => {
		const line = `echo ${"{,".repeat(6 * 1024)}`;
		const started = performance.now();
		const open = checkWorkflow("x.yml", job(`- run: '${line}'`), toolchain).join("\n");
		const took = performance.now() - started;
		const closed = checkWorkflow("x.yml", job(`- run: '${line}}'`), toolchain).join("\n");
		expect([line.length > 12 * 1024, took < 1000]).toEqual([true, true]);
		expect([open.includes(expansion("a")), closed.includes(expansion("a"))]).toEqual([false, true]);
	});

	it("reads a 12 KB line of gh words after the gate in under a second, with pnpm at its end passed by its bare name and refused by a path", () => {
		const line = `${"gh ".repeat(4 * 1024)}pnpm verify`;
		const started = performance.now();
		const bare = checkWorkflow("x.yml", job(`- run: ${line}`), toolchain).join("\n");
		const took = performance.now() - started;
		const pathed = checkWorkflow(
			"x.yml",
			job(`- run: ${line.replace(/pnpm verify$/, "./x/pnpm verify")}`),
			toolchain,
		).join("\n");
		expect([line.length > 12 * 1024, took < 1000]).toEqual([true, true]);
		expect([bare.includes(ghAfter("a")), bare.includes(census), pathed.includes(census)]).toEqual([
			true,
			false,
			true,
		]);
	});

	it("reads a 12 KB line of git reads after the gate in under a second, in every reading its step's other lines make, and refuses a change at its end", () => {
		// Each line after it ends in another shell's continuation or holds a quote another shell reads
		// otherwise, under a shell that isn't listed, so each reading the rule makes of the step differs.
		const others = ["x\\", "y^", "z`", "'q\\", "w'", '"r^', 's"', "# t \\", "u"];
		const step = (line: string): string =>
			job("- shell: zsh {0}", "  run: |", ...[line, ...others].map((each) => `    ${each}`));
		// One read after another, and one read whose options' values are each git, a word that walks the
		// same options again.
		for (const line of [
			`${"git log ".repeat(1536)}git status`,
			`git ${"--namespace git ".repeat(768)}log`,
		]) {
			const started = performance.now();
			const found = checkWorkflow("x.yml", step(line), toolchain).join("\n");
			const took = performance.now() - started;
			const changed = checkWorkflow("x.yml", step(line.replace(/\w+$/, "checkout")), toolchain);
			expect([
				line.length > 12 * 1024,
				took < 1000,
				found.includes(gitAfter("a")),
				changed.join("\n").includes(gitAfter("a")),
			]).toEqual([true, true, false, true]);
		}
	});

	const otherShell = (id: string): string =>
		`${id} must not start another listed shell after the reserved gate, but in a step the policy reads whole`;

	it("refuses a step that starts another listed shell after the gate, which reads its text with that shell's own expansions", () => {
		// Run as GitHub starts a step, with a fake git first on PATH, Git Bash and Git's sh ran git
		// checkout through Windows PowerShell 5.1 given + or -join, cmd through it given +, and Windows
		// PowerShell through cmd /v:on given !X! and through Git Bash given backticks.
		const concat = `pwsh -c "iex ('g' + 'it checkout main -- .')"`;
		const join = `pwsh -c "'g', 'it checkout main -- .' -join '' | iex"`;
		const delayed = 'cmd /v:on /c "set X=i&& g!X!t checkout main -- ."';
		const backticks = "bash -c 'env `printf g`i`printf t` checkout main -- .'";
		for (const shell of [undefined, "sh"]) {
			refusedAfterInstall([concat, join], otherShell("reserved"), shell);
		}
		for (const lines of [
			["- run: |", `    ${concat}`],
			["- run: |", `    ${join}`, "- run: git status"],
			["- shell: sh", "  run: |", `    ${concat}`],
		]) {
			const found = problems("x.yml", job(...lines)).includes(otherShell("a"));
			expect([lines, found]).toEqual([lines, true]);
		}
		const windows = (shell: string, command: string): string =>
			problems(
				ciFile,
				inJob(
					ci,
					"reserved-windows",
					installStep,
					`${installStep}      - shell: ${shell}\n        run: |\n          ${command}\n`,
				),
			);
		for (const [shell, command] of [
			["cmd", `powershell -c "iex ('g' + 'it checkout main -- .')"`],
			["cmd", concat],
			["pwsh", delayed],
			["powershell", delayed],
			["pwsh", backticks],
			["powershell", "& 'C:\\Program Files\\Git\\bin\\bash.exe' -c 'echo x'"],
		] as const) {
			const found = windows(shell, command).includes(otherShell("reserved-windows"));
			expect([shell, command, found]).toEqual([shell, command, true]);
		}
		const noShell = job("- run: |", `    ${delayed}`).replace(
			"runs-on: ubuntu-24.04",
			"runs-on: windows-2025",
		);
		expect(problems("x.yml", noShell)).toContain(otherShell("a"));
		// By a path, in any case, with .exe, Windows' other suffixes or the dots it drops, in quotes or
		// split by them or an escape, as the name bash spells, and as another command's argument.
		for (const command of [
			"/usr/bin/pwsh -c x",
			"PWSH -c x",
			"pwsh.exe -c x",
			"pwsh.cmd -c x",
			"pwsh. -c x",
			'"pw"sh -c x',
			'p"ws"h -c x',
			"s\\h -c x",
			"echo x | xargs sh -c x",
			"env CMD /c x",
		]) {
			const found = problems(ciFile, afterInstall(command)).includes(otherShell("reserved"));
			expect([command, found]).toEqual([command, true]);
		}
		// The step's own shell reads its text with the expansions the rule for them reads: bash -c in a
		// bash step, and the same concatenation in a pwsh step, which that rule refuses.
		expect(beside(ciFile, afterInstall("bash -c 'echo ok'"))).toBe("");
		const own = windows("pwsh", "iex ('g' + 'it checkout main -- .')");
		expect(own).toContain(expansion("reserved-windows"));
		expect(own).not.toContain(otherShell("reserved-windows"));
		// A word that holds a shell's name inside another's is none.
		for (const command of ["ssh-keygen -l -f x", "./build.sh", "node x.js --cmd", "echo CMD_X"]) {
			expect([command, beside(ciFile, afterInstall(command))]).toEqual([command, ""]);
		}
	});

	it("refuses each part of a word's expansion after the gate by a form that no other part refuses, in the reserved jobs", () => {
		// Run as GitHub starts a step, with a fake git first on PATH, Git Bash ran git checkout from each
		// bash form, and Windows PowerShell 5.1 from each PowerShell form but the last, whose `u{69} only
		// pwsh 7 reads as an i. PowerShell's @, one parenthesis alone, -f and -split hold no such form:
		// each comes with another part.
		for (const command of [
			"env `printf g`i`printf t` checkout main -- .",
			"env /usr/bin/g?t checkout main -- .",
			"shopt -s extglob\n          env /usr/bin/g+(i)t checkout main -- .",
			"shopt -s extglob\n          env /usr/bin/g!(!(it)) checkout main -- .",
			"env {X=1,g}it checkout main -- .",
		]) {
			const found = problems(ciFile, afterInstall(command)).includes(expansion("reserved"));
			expect([command, found]).toEqual([command, true]);
		}
		const windows = (shell: string, command: string): string =>
			problems(
				ciFile,
				inJob(
					ci,
					"reserved-windows",
					installStep,
					`${installStep}      - shell: ${shell}\n        run: |\n          ${command}\n`,
				),
			);
		const started = (path: string): string =>
			`Start-Process -FilePath ${path} -ArgumentList 'checkout main -- .' -NoNewWindow -Wait`;
		for (const shell of ["pwsh", "powershell"]) {
			for (const command of [
				`$a = 'g'; $b = 'it checkout main -- .'; iex "$a$b"`,
				"iex 'gXit checkout main -- .'.Replace('X', '')",
				"'gXit checkout main -- .' -replace 'X', '' | iex",
				"'gXit checkout main -- .' -creplace 'X', '' | iex",
				started(".\\bin\\g?t.cmd"),
				started(".\\bin\\gi*.cmd"),
				started(".\\bin\\g[i]t.cmd"),
				'iex "g`u{69}t checkout main -- ."',
			]) {
				const found = windows(shell, command).includes(expansion("reserved-windows"));
				expect([shell, command, found]).toEqual([shell, command, true]);
			}
		}
		// A step with no shell on a runner that may be Windows runs in bash too, where a backtick expands.
		for (const runsOn of ["windows-2025", "self-hosted"]) {
			const source = job("- run: |", "    env `printf g`i`printf t` checkout main -- .").replace(
				"runs-on: ubuntu-24.04",
				`runs-on: ${runsOn}`,
			);
			expect([runsOn, problems("x.yml", source).includes(expansion("a"))]).toEqual([runsOn, true]);
		}
	});

	const shellOnly = (id: string): string =>
		`${id}'s step shell must be bash, sh, pwsh, powershell or cmd, exactly`;

	it("refuses a step shell that isn't one of the five names exactly", () => {
		for (const shell of [
			`pwsh.exe -command ". '{0}'"`,
			`powershell.exe -command ". '{0}'"`,
			`/usr/bin/pwsh -command ". '{0}'"`,
			`C:\\PROGRA~1\\PowerShell\\7\\pwsh.exe -command ". '{0}'"`,
			`cmd.exe /D /E:ON /V:OFF /S /C "CALL "{0}""`,
			"PWSH",
			"Bash",
			"bash -e {0}",
			"bun {0}",
			"deno run -A {0}",
			"npx tsx {0}",
			"pnpm.cmd exec tsx {0}",
			"python",
			`\${{ matrix.shell }}`,
			"[pwsh]",
		]) {
			const found = problems(ciFile, afterInstall("node tools/x.ts", shell));
			expect([shell, found.includes(shellOnly("reserved"))]).toEqual([shell, true]);
			// The command under such a shell is read with every shell's continuations joined.
			for (const mark of ["\\", "`", "^"]) {
				const split = afterInstall(`pnpm ${mark}\n            install --frozen-lockfile`, shell);
				const read = problems(ciFile, split).includes(census);
				expect([shell, mark, read]).toEqual([shell, mark, true]);
			}
		}
		for (const shell of ["bash", "sh", "pwsh", "powershell", "cmd"]) {
			const found = beside(ciFile, afterInstall("node tools/x.ts", shell));
			expect([shell, found]).toEqual([shell, ""]);
		}
	});

	it("refuses a backtick-split git command under shell: powershell on windows-2025", () => {
		for (const shell of ["pwsh", "powershell"]) {
			const split = [
				`- shell: ${shell}`,
				"  run: |",
				"    git diff `",
				"      --output=tools/x.ts",
			];
			const source = job(...split).replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
			const found = checkWorkflow("x.yml", source, toolchain).join("\n");
			expect([shell, found.includes(gitAfter("a"))]).toEqual([shell, true]);
		}
	});

	it("refuses an expression in a gated step's run or shell", () => {
		const computed = (id: string): string =>
			`${id} must not compute run or shell with an expression; pass the value through env`;
		for (const step of [
			[`- run: \${{ matrix.task }}`],
			[`- run: echo "\${{ github.sha }}"`],
			["- run: |", "    node tools/x.ts", `    \${{ matrix.next }}`],
			[`- shell: \${{ matrix.shell }}`, "  run: node tools/x.ts"],
			[`- shell: bash -c "\${{ matrix.task }}" {0}`, "  run: node tools/x.ts"],
		]) {
			const found = checkWorkflow("x.yml", job(...step), toolchain).join("\n");
			expect([step, found.includes(computed("a"))]).toEqual([step, true]);
		}
		expect(problems(ciFile, afterInstall(`echo "\${{ github.sha }}"`))).toContain(
			computed("reserved"),
		);
		expect(unheld(checkWorkflow("x.yml", job("- run: echo '{{ x }}'"), toolchain))).toEqual([]);
	});

	it("reads a step with no shell under a runs-on mapping as possibly pwsh", () => {
		const read = job(...hiddenLine);
		const mapping = read.replace("runs-on: ubuntu-24.04", "runs-on:\n      group: larger");
		expect(checkWorkflow("x.yml", mapping, toolchain).join("\n")).toContain(nothingButGit("a"));
		expect(unheld(checkWorkflow("x.yml", read, toolchain))).toEqual([]);
	});

	it.each([
		[
			"a changed start step",
			'run: echo "at=$(date +%s)" >> "$GITHUB_OUTPUT"',
			'run: echo "at=$(date +%s)" >> "$GITHUB_OUTPUT"; node tools/x.ts',
		],
		[
			"a start step with an environment",
			"      - name: Clear the committed evidence, so the artifact holds only this job's\n",
			"      - name: Clear the committed evidence, so the artifact holds only this job's\n        env:\n          GIT_CONFIG_PARAMETERS: x\n",
		],
		["a start step without its condition", "        if: runner.os == 'macOS'\n", ""],
	])("refuses spikes.yml's run job with %s before the gate", (_, before, after) => {
		expect(problems(spikesFile, spikes)).toBe("");
		expect(problems(spikesFile, inJob(spikes, "run", before, after))).toContain(first("run"));
	});

	it.each(installs)(
		"refuses a command between the pre-install check and the install in %s's %s",
		(file, id, step) => {
			expect(problems(file, sourceOf(file))).toBe("");
			const mutated = inJob(sourceOf(file), id, step, `      - run: echo between\n${step}`);
			expect(problems(file, mutated)).toContain(
				`${id} must run ${preinstall} as the last command before ${install}`,
			);
		},
	);

	it.each(installs)("refuses %s's %s without its pre-install check", (file, id, _, check) => {
		const mutated = inJob(sourceOf(file), id, check, "");
		expect(problems(file, mutated)).toContain(
			`${id} must run ${preinstall} as the last command before ${install}`,
		);
	});

	it.each(installs.filter(([file]) => file === ciFile))(
		"refuses %s's %s with its pre-install check after pnpm/action-setup",
		(file, id, step, check) => {
			const moved = inJob(inJob(ci, id, check, ""), id, step, check + step);
			const found = problems(file, moved);
			expect(found).toContain(`${id} must run ${preinstall} before pnpm/action-setup`);
			expect(found).not.toContain("as the last command before");
		},
	);

	const spikesSetup = `      - uses: ${pin("pnpm/action-setup")}\n        if: runner.os != 'macOS' || runner.arch != 'X64'\n        with:\n          cache: \${{ github.ref == 'refs/heads/main' }}\n`;
	const earlyCheck = `      # pnpm/action-setup starts pnpm in this checkout, so the pre-install check runs before it too.\n      - name: Pre-install script check before pnpm starts\n        run: ${preinstall}\n`;

	it("refuses spikes.yml's run job setting up pnpm before its gate", () => {
		expect(spikes).toContain(gateStep + earlyCheck + spikesSetup);
		const mutated = spikes.replace(
			gateStep + earlyCheck + spikesSetup,
			spikesSetup + gateStep + earlyCheck,
		);
		expect(problems(spikesFile, mutated)).toContain(
			`run must run ${gate} before pnpm/action-setup`,
		);
	});

	// pnpm/action-setup starts pnpm, which reads the workspace, so in spikes.yml too the check comes
	// before it as well as last before the install.
	it("refuses spikes.yml's run job without its pre-install check before pnpm/action-setup", () => {
		expect(spikes).toContain(gateStep + earlyCheck + spikesSetup);
		for (const mutated of [
			spikes.replace(earlyCheck, ""),
			spikes.replace(earlyCheck + spikesSetup, spikesSetup + earlyCheck),
		]) {
			const found = problems(spikesFile, mutated);
			expect(found).toContain(`run must run ${preinstall} before pnpm/action-setup`);
		}
		expect(problems(spikesFile, spikes.replace(earlyCheck, ""))).toContain(
			`must preserve run command and its execution controls: ${preinstall}`,
		);
	});

	const setupPnpm = [
		`- uses: ${pin("pnpm/action-setup")}`,
		"  with:",
		`    cache: \${{ github.ref == 'refs/heads/main' }}`,
	];
	const beforeSetup = (what: string): string => `a must run ${what} before pnpm/action-setup`;

	it("needs the gate and the pre-install check before pnpm/action-setup in any workflow", () => {
		const accepted = [`- run: ${preinstall}`, ...setupPnpm, `- run: ${install}`];
		expect(unheld(checkWorkflow("x.yml", job(...accepted), toolchain))).toEqual([]);
		const unchecked = checkWorkflow("x.yml", job(...setupPnpm), toolchain).join("\n");
		expect(unchecked).toContain(beforeSetup(preinstall));
		expect(unchecked).not.toContain(beforeSetup(gate));
		const ungated = workflow(pr, [...checkout, ...setupPnpm, `- run: ${preinstall}`]);
		const found = checkWorkflow("x.yml", ungated, toolchain).join("\n");
		expect(found).toContain(beforeSetup(gate));
		expect(found).toContain(beforeSetup(preinstall));
		for (const [file, id] of [
			[prTitleFile, "pr-title"],
			[dcoFile, "dco"],
		] as const) {
			const setup = `      - uses: ${pin("pnpm/action-setup")}\n`;
			const mutated = inJob(sourceOf(file), id, gateStep, gateStep + setup);
			expect(problems(file, mutated), id).toContain(
				`${id} must run ${preinstall} before pnpm/action-setup`,
			);
		}
	});

	const pnpmAt = (id: string, what: string): string =>
		`${id}'s pre-install check before ${what} must run whenever it does, with no if or the same if`;

	it("needs the pre-install check before pnpm/action-setup under no condition or the same one", () => {
		const cached = `        with:\n          cache: \${{ github.ref == 'refs/heads/main' }}\n`;
		const docsOnly = `        if: needs.changes.outputs.docs-only != 'true'\n${cached}`;
		const unconditioned = inJob(ci, "cheap", docsOnly, cached);
		expect(problems(ciFile, unconditioned)).toContain(pnpmAt("cheap", "pnpm/action-setup"));
		const linux = ["- if: runner.os == 'Linux'", `  run: ${preinstall}`];
		const found = checkWorkflow("x.yml", job(...linux, ...setupPnpm), toolchain).join("\n");
		expect(found).toContain(pnpmAt("a", "pnpm/action-setup"));
		const same = [...setupPnpm.slice(0, 1), "  if: runner.os == 'Linux'", ...setupPnpm.slice(1)];
		expect(unheld(checkWorkflow("x.yml", job(...linux, ...same), toolchain))).toEqual([]);
		const both = job(...linux, `- run: ${preinstall}`, ...setupPnpm);
		expect(unheld(checkWorkflow("x.yml", both, toolchain))).toEqual([]);
	});

	it("counts only a plain pre-install check before a package manager starts, never one marked continue-on-error or given an env", () => {
		const plainOnly = (what: string): string =>
			`a's pre-install check before ${what} may set only its name, if and run`;
		const soft = [`- run: ${preinstall}`, "  continue-on-error: true"];
		const withEnv = [`- run: ${preinstall}`, "  env:", "    X: '1'"];
		for (const [what, start] of [
			["pnpm/action-setup", setupPnpm],
			["a command that names a package manager", ["- run: pnpm exec tsc -b"]],
		] as const) {
			for (const check of [soft, withEnv]) {
				const found = checkWorkflow("x.yml", job(...check, ...start), toolchain).join("\n");
				expect(found, `${what}: ${check.join(" ")}`).toContain(plainOnly(what));
			}
			const plain = job(...soft, `- run: ${preinstall}`, ...start);
			expect(unheld(checkWorkflow("x.yml", plain, toolchain)), what).toEqual([]);
		}
	});

	it("counts no pre-install check given a working folder or a shell before a package manager starts", () => {
		for (const [what, start] of [
			["pnpm/action-setup", setupPnpm],
			["a command that names a package manager", ["- run: pnpm exec tsc -b"]],
		] as const) {
			for (const extra of ["  working-directory: tools", "  shell: echo {0}"]) {
				const found = checkWorkflow(
					"x.yml",
					job(`- run: ${preinstall}`, extra, ...start),
					toolchain,
				);
				expect(found.join("\n"), `${what}: ${extra}`).toContain(
					`a's pre-install check before ${what} may set only its name, if and run`,
				);
			}
		}
	});

	it("needs the pre-install check before pnpm and pnpx by each runner's spelling, and by the other's", () => {
		for (const [runner, command] of [
			["windows-2025", "pnpm.cmd --version"],
			["windows-2025", "PNPX.CMD tsx x.ts"],
			["ubuntu-24.04", "pnpm --version"],
			["ubuntu-24.04", "pnpx tsx x.ts"],
			["ubuntu-24.04", "PNPX.CMD tsx x.ts"],
			["windows-2025", "pnpx tsx x.ts"],
		] as const) {
			const source = job(`- run: ${command}`).replace(
				"runs-on: ubuntu-24.04",
				`runs-on: ${runner}`,
			);
			const found = checkWorkflow("x.yml", source, toolchain).join("\n");
			const line = `a must run ${preinstall} before a command that names a package manager`;
			expect([runner, command, found.includes(line)]).toEqual([runner, command, true]);
		}
	});

	it("refuses corepack's installs after the pre-install check, since none is the checked install", () => {
		for (const command of [
			"corepack install",
			"corepack.cmd install",
			"COREPACK install",
			"corepack install -g pnpm@11.28.6",
		]) {
			const source = job(`- run: ${preinstall}`, `- run: ${command}`);
			expect(checkWorkflow("x.yml", source, toolchain).join("\n"), command).toContain(census);
		}
	});

	const flagOnly =
		"DRAFTYAK_RESERVED_TESTS may appear only on the reviewed reserved proof steps, unchanged";
	// The last line of spikes.yml's heavy step, which runs the spike's heavy tier.
	const heavyRun = `          "\${heavy[@]}"\n`;

	it("refuses the opt-in flag anywhere but the reviewed proof steps, unchanged in their own jobs, in any workflow", () => {
		for (const [file, source] of sources)
			expect(problems(file, source), file).not.toContain(flagOnly);
		const cheapLast = "        run: pnpm verify --profile cheap\n";
		const unitStep =
			"      - name: Opt-in reserved unit suites and their execution proof\n        env:\n          DRAFTYAK_RESERVED_TESTS: '1'\n        run: node tools/verify/reserved-proof.ts --tier unit\n";
		expect(ci).toContain(unitStep);
		// One more step in the cheap job: the flag in its env, its command or its env in lower case,
		// or an exact copy of the reserved job's proof step.
		for (const step of [
			"      - if: needs.changes.outputs.docs-only != 'true'\n        env:\n          DRAFTYAK_RESERVED_TESTS: '1'\n        run: pnpm test\n",
			"      - run: DRAFTYAK_RESERVED_TESTS=1 pnpm test\n",
			"      - env:\n          draftyak_reserved_tests: '1'\n        run: pnpm test\n",
			unitStep,
		]) {
			const mutated = inJob(ci, "cheap", cheapLast, cheapLast + step);
			expect(problems(ciFile, mutated), step).toContain(flagOnly);
		}
		// The reviewed steps changed in their own jobs.
		const changed = unitStep.replace("--tier unit", "--tier unit --names");
		expect(problems(ciFile, inJob(ci, "reserved", unitStep, changed))).toContain(flagOnly);
		const everySpike = inJob(
			spikes,
			"run",
			heavyRun,
			`          export DRAFTYAK_RESERVED_TESTS=1\n${heavyRun}`,
		);
		expect(problems(spikesFile, everySpike)).toContain(flagOnly);
		// A job of actions alone, a whole workflow, and another workflow's copy of a reviewed step.
		const jobEnv = workflow(pr).replace(
			"    runs-on: ubuntu-24.04\n",
			"    runs-on: ubuntu-24.04\n    env:\n      DRAFTYAK_RESERVED_TESTS: '1'\n",
		);
		const workflowEnv = workflow(pr).replace(
			"  TURBO_TELEMETRY_DISABLED: '1'\n",
			"  TURBO_TELEMETRY_DISABLED: '1'\n  DRAFTYAK_RESERVED_TESTS: '1'\n",
		);
		const copy = job(
			"- env:",
			"    DRAFTYAK_RESERVED_TESTS: '1'",
			"  run: node tools/verify/reserved-proof.ts --tier unit",
		);
		for (const source of [jobEnv, workflowEnv, copy]) {
			expect(source).toContain("DRAFTYAK_RESERVED_TESTS: '1'");
			expect(checkWorkflow("x.yml", source, toolchain).join("\n")).toContain(flagOnly);
		}
	});

	it("refuses the flag on spikes.yml's heavy step", () => {
		// The heavy step opted in for a spike whose folder is reserved, as it once was.
		const branch = [
			"          reserved=0",
			'          node reserved-tests.ts --reserved "spikes/$SPIKE" || reserved=$?',
			'          if [ "$reserved" = 0 ]; then',
			`            heavy=(env DRAFTYAK_RESERVED_TESTS=1 "\${heavy[@]}")`,
			'          elif [ "$reserved" != 1 ]; then',
			'            exit "$reserved"',
			"          fi",
			"",
		].join("\n");
		const flagged = problems(spikesFile, inJob(spikes, "run", heavyRun, branch + heavyRun));
		expect(flagged).toContain(flagOnly);
		expect(flagged).toContain(
			'must preserve run command and its execution controls: heavy=(pnpm --filter "./spikes/$SPIKE"',
		);
	});

	it.each([
		["a flow list", ["      matrix:", "        flag: [DRAFTYAK_RESERVED_TESTS]"]],
		["a block list", ["      matrix:", "        flag:", "          - DRAFTYAK_RESERVED_TESTS"]],
	])("refuses the flag's name in a matrix list: %s", (_, matrix) => {
		const source = job("- env:", `    NAME: \${{ matrix.flag }}`, "  run: node tools/x.ts").replace(
			"    runs-on: ubuntu-24.04\n",
			`    runs-on: ubuntu-24.04\n    strategy:\n${matrix.join("\n")}\n`,
		);
		expect(checkWorkflow("x.yml", source, toolchain).join("\n")).toContain(flagOnly);
	});

	it("refuses the flag's name split by a continuation that bash, sh or cmd drops, in any workflow and in spikes.yml's run job", () => {
		const split = [
			["- name: split", "export DRAFTYAK_RESERVED_\\", "TESTS=1", "node tools/x.ts"],
			["- name: split", "DRAFTYAK_RESERVED_\\", "TESTS=1 node tools/x.ts"],
			["- name: split", "echo DRAFTYAK_RESERVED_\\", 'TESTS=1 >> "$GITHUB_ENV"'],
			["- shell: bash", "export DRAFTYAK_RESERVED_\\", "TESTS=1", "node tools/x.ts"],
			["- shell: sh", "export DRAFTYAK_RESERVED_\\", "TESTS=1", "node tools/x.ts"],
			["- shell: cmd", "set DRAFTYAK_RESERVED_^", "TESTS=1", "node tools/x.ts"],
		] as const;
		for (const [head, ...lines] of split) {
			const step = [head, "  run: |", ...lines.map((line) => `    ${line}`)];
			const found = checkWorkflow("x.yml", job(...step), toolchain).join("\n");
			expect([head, ...lines, found.includes(flagOnly)]).toEqual([head, ...lines, true]);
			const other = checkWorkflow(
				"x.yml",
				job(...step).replace("_RESERVED_", "_OTHER_"),
				toolchain,
			);
			expect([head, ...lines, other.join("\n").includes(flagOnly)]).toEqual([
				head,
				...lines,
				false,
			]);
		}
		const heavy = "      - name: test:heavy\n";
		for (const [head, ...lines] of split.slice(0, 2)) {
			const step = [`      ${head}`, "        run: |", ...lines.map((line) => `          ${line}`)];
			const added = inJob(spikes, "run", heavy, `${step.join("\n")}\n${heavy}`);
			expect(problems(spikesFile, added), lines.join(" ")).toContain(flagOnly);
		}
	});

	it("keeps spikes.yml's start steps to spikes.yml", () => {
		const firstOnly = `run must run the reserved gate (${gate}) first; only checkout and setup-node may come before it`;
		expect(problems(spikesFile, spikes)).toBe("");
		expect(problems(".github/workflows/other.yml", spikes)).toContain(firstOnly);
	});

	it("refuses the reserved heavy proof without the one package it proves", () => {
		const proof = "node tools/verify/reserved-proof.ts --tier heavy";
		const whole = inJob(
			ci,
			"reserved-heavy",
			`${proof} --within "$RESERVED_PACKAGE"\n`,
			`${proof}\n`,
		);
		const refused = problems(ciFile, whole);
		expect(refused).toContain("must preserve reserved-heavy command and its execution controls");
		expect(refused).toContain(flagOnly);
	});

	it("refuses a reviewed proof step copied into another workflow's job of the same name", () => {
		// ci.yml as other.yml: each proof step in a job of its own name, none of them reviewed there.
		const other = ".github/workflows/other.yml";
		const proofs = ci
			.split("\n")
			.flatMap((text, at) => (/^ {6}- name: Opt-in /.test(text) ? [`${other}:${at + 1}`] : []));
		expect(proofs).toHaveLength(3);
		const flagged = checkWorkflow(other, ci, toolchain).filter((line) => line.endsWith(flagOnly));
		expect(flagged).toEqual(proofs.map((where) => `${where}: ${flagOnly}`));
	});

	it("refuses setup-node after the gate in any form, and one with more than the pinned version before the pre-install check", () => {
		const what = "setup-node with more than the pinned Node version";
		const cached = [
			`- uses: ${pin("actions/setup-node")}`,
			"  with:",
			"    node-version: 26.13.1",
			"    cache: pnpm",
		];
		expect(checkWorkflow("x.yml", job(...cached), toolchain).join("\n")).toContain(
			`a must run ${preinstall} before ${what}`,
		);
		// After the gate, setup-node is refused whatever its inputs, as it would run the later steps
		// on another Node than the gate's, and one with more than the reviewed Node anywhere.
		const late = (found: string[]): string[] =>
			found.map((problem) => problem.replace(/^x\.yml:\d+: /, ""));
		expect(
			late(unheld(checkWorkflow("x.yml", job(`- run: ${preinstall}`, ...cached), toolchain))),
		).toEqual([
			"a may set up Node only before the reserved gate",
			"a's setup-node must take node-version: 26.13.1 alone, the reviewed literal .node-version holds too: no node-version-file, other version, expression or other input",
		]);
		const plain = [`- uses: ${pin("actions/setup-node")}`, "  with:", "    node-version: 26.13.1"];
		expect(late(unheld(checkWorkflow("x.yml", job(...plain), toolchain)))).toEqual([
			"a may set up Node only before the reserved gate",
		]);
		const step = `      - uses: ${pin("actions/setup-node")}\n        with:\n          node-version: 26.13.1\n          cache: pnpm\n`;
		const mutated = inJob(ci, "full", gateStep, gateStep + step);
		expect(problems(ciFile, mutated)).toContain(`full must run ${preinstall} before ${what}`);
	});

	it.each(unreadForms(gate))(
		"refuses a step or job form the policy doesn't read: %s",
		(_, source, line) => {
			expect(checkWorkflow("x.yml", source, toolchain).join("\n")).toContain(line);
		},
	);

	it("needs the pre-install check, under no condition or the same one, before a command that names a package manager", () => {
		const what = "a command that names a package manager";
		const early = inJob(ci, "full", gateStep, `${gateStep}      - run: pnpm --version\n`);
		expect(problems(ciFile, early)).toContain(`full must run ${preinstall} before ${what}`);
		// Windows' spelling of an install, before the windows job's pre-install check.
		const spelled = `${gateStep}      - run: pnpm.cmd install --frozen-lockfile\n`;
		const windows = problems(ciFile, inJob(ci, "windows", gateStep, spelled));
		expect(windows).toContain(`windows must run ${preinstall} before ${what}`);
		expect(windows).toContain(census);
		for (const command of [
			"pnpm --version",
			"npx tsx x.ts",
			"PNPM --version",
			"corepack enable",
			"pnpm.cmd --version",
			"npm.cmd run x",
			"pnpm.exe --version",
			"corepack.cmd enable",
			"npx.cmd tsx x.ts",
			"pnpm.ps1 --version",
			"bun x.ts",
			"bunx tsx x.ts",
			"BUN.EXE run x",
			"deno run x.ts",
			"deno.exe task x",
			"yarnpkg --version",
			"yarnpkg.cmd --version",
			"YARNPKG.EXE run x",
			"node .yarn/releases/yarn-4.9.1.cjs --version",
			"node ./pnpm.cjs --version",
			"npx pnpm@11 i",
		]) {
			expect(
				checkWorkflow("x.yml", job(`- run: ${command}`), toolchain).join("\n"),
				command,
			).toContain(`a must run ${preinstall} before ${what}`);
			// After the check, pnpm asked for its version is a reviewed command; each other one is
			// refused as no reviewed command.
			const checked = unheld(
				checkWorkflow("x.yml", job(`- run: ${preinstall}`, `- run: ${command}`), toolchain),
			);
			const reviewed = /^pnpm(?:\.(?:cmd|exe|ps1))? --version$/i.test(command);
			expect([command, checked.length, checked.every((found) => found.includes(census))]).toEqual([
				command,
				reviewed ? 0 : 1,
				true,
			]);
		}
		const linux = ["- if: runner.os == 'Linux'", `  run: ${preinstall}`, "- run: pnpm --version"];
		expect(checkWorkflow("x.yml", job(...linux), toolchain).join("\n")).toContain(
			pnpmAt("a", what),
		);
		// A step's shell starts its command, so one that names a package manager starts that; after
		// the check, such a shell is still no shell the readers know, and only pnpm exec is a
		// reviewed command.
		for (const shell of [
			"bun {0}",
			"deno run -A {0}",
			"npx tsx {0}",
			"pnpx tsx {0}",
			"pnpm.cmd exec tsx {0}",
		]) {
			const step = [`- shell: ${shell}`, "  run: x.ts"];
			expect(checkWorkflow("x.yml", job(...step), toolchain).join("\n"), shell).toContain(
				`a must run ${preinstall} before ${what}`,
			);
			const checked = unheld(
				checkWorkflow("x.yml", job(`- run: ${preinstall}`, ...step), toolchain),
			).map((problem) => problem.replace(/^x\.yml:\d+: /, ""));
			expect([
				shell,
				checked[0],
				checked.slice(1).every((found) => found.startsWith(census)),
			]).toEqual([
				shell,
				"a's step shell must be bash, sh, pwsh, powershell or cmd, exactly",
				true,
			]);
			expect([shell, checked.length]).toEqual([shell, shell.startsWith("pnpm.cmd") ? 1 : 2]);
		}
		const shelled = `${gateStep}      - shell: bun {0}\n        run: x.ts\n`;
		expect(problems(ciFile, inJob(ci, "full", gateStep, shelled))).toContain(
			`full must run ${preinstall} before ${what}`,
		);
	});

	it("needs the gate in a job of actions alone that sets up pnpm, or setup-node beyond the pinned version", () => {
		const setupNode = (...inputs: string[]): string[] => [
			`- uses: ${pin("actions/setup-node")}`,
			"  with:",
			...inputs.map((input) => `    ${input}`),
		];
		for (const steps of [
			setupPnpm,
			setupNode("node-version: 26.13.1", "cache: pnpm"),
			setupNode("node-version: '26'"),
			setupNode("node-version-file: .node-version"),
		]) {
			const found = checkWorkflow("x.yml", workflow(pr, [...checkout, ...steps]), toolchain);
			expect(found.join("\n"), steps.join(" ")).toContain(first("a"));
		}
		const zizmor = [`- uses: ${pin("zizmorcore/zizmor-action")}`, "  with:", "    inputs: .github"];
		const plain = [...checkout, ...setupNode("node-version: 26.13.1"), ...zizmor];
		expect(unheld(checkWorkflow("x.yml", workflow(pr, plain), toolchain))).toEqual([]);
	});

	const setupNodeStep = `      - uses: ${pin("actions/setup-node")}\n        with:\n          node-version: 26.13.1\n`;
	const plainSetup = (id: string): string =>
		`${id}'s checkout and setup-node before the reserved gate may set only their name, uses and with, and setup-node only node-version: 26.13.1`;

	it.each([
		["a cache", setupNodeStep, `${setupNodeStep}          cache: pnpm\n`],
		["another Node version", "node-version: 26.13.1\n", "node-version: '26'\n"],
		["a Node version file", "node-version: 26.13.1\n", "node-version-file: .node-version\n"],
		[
			"an environment",
			setupNodeStep,
			`${setupNodeStep}        env:\n          NODE_OPTIONS: --require ./x.cjs\n`,
		],
		["a condition", setupNodeStep, `${setupNodeStep}        if: false\n`],
	])(
		"refuses setup-node before the gate with %s, in every job that runs a command",
		(_, before, after) => {
			for (const [file, id] of gatedJobs) {
				expect(problems(file, sourceOf(file)), `${file} ${id}`).toBe("");
				const mutated = inJob(sourceOf(file), id, before, after);
				expect(problems(file, mutated), `${file} ${id}`).toContain(plainSetup(id));
			}
		},
	);

	it("refuses a checkout before the gate with an environment, which its Node reads", () => {
		const env = ["  env:", "    NODE_OPTIONS: --require ./x.cjs"];
		for (const steps of [
			[...checkout, ...env, `- run: ${gate}`],
			[...checkout, ...checkout, ...env, `- run: ${gate}`],
		]) {
			const found = checkWorkflow("x.yml", workflow(pr, steps), toolchain);
			expect(found.join("\n")).toContain(plainSetup("a"));
		}
		expect(
			unheld(checkWorkflow("x.yml", workflow(pr, [...checkout, `- run: ${gate}`]), toolchain)),
		).toEqual([]);
	});

	const onceBefore = (id: string): string =>
		`${id} may check out only once before the reserved gate, at the root and with no path or repository`;
	const checkoutStep = (...inputs: string[]): string =>
		`      - uses: ${pin("actions/checkout")}\n        with:\n${[...inputs, "persist-credentials: false"].map((input) => `          ${input}\n`).join("")}`;

	it.each([
		["a second checkout", checkoutStep()],
		[
			"a second checkout into an ignored folder",
			checkoutStep("repository: draftyak/draftyak", "ref: other", "path: node_modules/.other"),
		],
		["a second checkout of another ref at the root", checkoutStep("ref: other")],
	])("refuses %s before the gate, in every job that runs a command", (_, extra) => {
		for (const [file, id] of gatedJobs) {
			expect(problems(file, sourceOf(file)), `${file} ${id}`).toBe("");
			const mutated = inJob(sourceOf(file), id, setupNodeStep, extra + setupNodeStep);
			expect(problems(file, mutated), `${file} ${id}`).toContain(onceBefore(id));
		}
	});

	it("refuses dco.yml's second checkout before the gate and the command it would feed", () => {
		const other = checkoutStep(
			"repository: draftyak/draftyak",
			"ref: other",
			"path: node_modules/.other",
		);
		const fed = inJob(
			inJob(dco, "dco", setupNodeStep, other + setupNodeStep),
			"dco",
			"run: node tools/ci-checks/src/dco.ts",
			"run: node node_modules/.other/tools/ci-checks/src/dco.ts",
		);
		expect(problems(dcoFile, fed)).toContain(onceBefore("dco"));
	});

	it.each(["path: sub", "repository: other/repo", "Path: sub", "REPOSITORY: other/repo"])(
		"refuses the one checkout before the gate with %s",
		(input) => {
			const steps = [...checkout, `    ${input}`, `- run: ${gate}`];
			expect(checkWorkflow("x.yml", workflow(pr, steps), toolchain).join("\n")).toContain(
				onceBefore("a"),
			);
			// Other inputs are the checkout's own rule's, which holds a job no table names to none.
			const plain = [...checkout, "    ref: other", "    fetch-depth: 0", `- run: ${gate}`];
			const found = checkWorkflow("x.yml", workflow(pr, plain), toolchain).join("\n");
			expect([found.includes(onceBefore("a")), found.includes(checkoutLine("a"))]).toEqual([
				false,
				true,
			]);
		},
	);

	it.each([
		["an environment", "        env:\n          NODE_OPTIONS: --require ./x.cjs\n"],
		["a soft failure", "        continue-on-error: true\n"],
		["a condition its install doesn't share", "        if: false\n"],
		["a shell", "        shell: sh\n"],
	])("refuses a pre-install check with %s", (_, line) => {
		for (const [file, id] of [
			[ciFile, "full"],
			[spikesFile, "run"],
		] as const) {
			const mutated = inJob(sourceOf(file), id, preinstallStep, preinstallStep + line);
			expect(problems(file, mutated), id).toContain(
				`${id}'s pre-install check may set only its name, run and its install's if`,
			);
		}
	});

	it.each([
		["an environment", "        env:\n          npm_config_ignore_scripts: 'false'\n"],
		["a shell", "        shell: sh\n"],
		["a working directory", "        working-directory: tools\n"],
		["a soft failure", "        continue-on-error: true\n"],
	])("refuses an install step with %s", (_, line) => {
		for (const [file, id] of [
			[ciFile, "full"],
			[spikesFile, "run"],
		] as const) {
			const mutated = inJob(sourceOf(file), id, installStep, installStep + line);
			expect(problems(file, mutated), id).toContain(
				`${id}'s ${install} step may set only its name, if and run`,
			);
		}
	});

	it("accepts the pre-install check right before an install, with only actions between, in any workflow", () => {
		const cache = [
			`- uses: ${pinAt("actions/cache", "/restore")}`,
			"  with:",
			"    path: .turbo/cache",
			"    key: y",
			"    restore-keys: y",
		];
		for (const lines of [
			[`- run: ${preinstall}`, `- run: ${install}`],
			[`- run: ${preinstall}`, ...cache, `- run: ${install}`],
			["- if: success()", `  run: ${preinstall}`, "- if: success()", `  run: ${install}`],
			[`- run: ${preinstall}`, "- if: success()", `  run: ${install}`],
		]) {
			expect(unheld(checkWorkflow("x.yml", job(...lines), toolchain))).toEqual([]);
		}
		for (const lines of [
			[`- run: ${install}`],
			[`- run: ${preinstall}`, "- run: echo between", `- run: ${install}`],
			[...cache, `- run: ${install}`],
		]) {
			expect(checkWorkflow("x.yml", job(...lines), toolchain).join("\n")).toContain(
				`a must run ${preinstall} as the last command before ${install}`,
			);
		}
		expect(
			checkWorkflow(
				"x.yml",
				job("- if: success()", `  run: ${preinstall}`, `- run: ${install}`),
				toolchain,
			).join("\n"),
		).toContain(`a's pre-install check may set only its name, run and its install's if`);
	});

	it.each([
		"pnpm i --frozen-lockfile",
		"pnpm install",
		"pnpm install --frozen-lockfile --ignore-scripts=false",
		"pnpm install --frozen-lockfile && node x.js",
		"pnpm add left-pad",
		"pnpm ci",
		"npm install",
		"npm i",
		"npm ci",
		"yarn install",
		"yarn add left-pad",
		"corepack pnpm install --frozen-lockfile",
		"npx pnpm install --frozen-lockfile",
		"pnpm --dir . install --frozen-lockfile",
		"pnpm -C . i",
		"pnpm.cmd install --frozen-lockfile",
		"pnpm.exe i",
		"PNPM.CMD install --frozen-lockfile",
		"npm.cmd ci --ignore-scripts",
		"pnpm.ps1 install --frozen-lockfile",
		"bun install",
		"bun add left-pad",
		"deno install",
		"yarnpkg install",
		"yarnpkg.cmd install",
		"YARNPKG add left-pad",
		"node .yarn/releases/yarn-4.9.1.cjs install",
		// Option values that hold a blank or an expression, a quoted name and a versioned one.
		`pnpm --dir \${{ matrix.dir }} install`,
		'pnpm --filter "./apps/my app" install',
		'npm --prefix "$RUNNER_TEMP/a b" ci',
		`'"pnpm" install'`,
		"npx pnpm@11 i",
		// Commands that install by default, or through another package manager.
		"yarn",
		"corepack use pnpm@11.28.6",
		"corepack pnpm@11.28.6 install",
		"npx pnpm@11.28.6 install --no-frozen-lockfile",
		"npm exec -- pnpm@11.28.6 install",
		// Other subcommands and options that change the install.
		"pnpm update",
		"pnpm up -r",
		"pnpm rebuild",
		"pnpm dlx cowsay hi",
		"pnpm -r exec pnpm rebuild",
		"pnpm --frozen-lockfile=false install",
		"npm isntall",
		"npm clean-install",
		// A package manager's own script, run by node.
		"node ./pnpm.cjs install",
		"node node_modules/pnpm/bin/pnpm.cjs install",
		"node /usr/local/lib/node_modules/npm/bin/npm-cli.js ci",
		"node .yarn/releases/yarn.cjs install",
		"node ./corepack.cjs pnpm install",
	])("refuses the install command %s", (command) => {
		expect(
			unheld(checkWorkflow("x.yml", job(`- run: ${preinstall}`, `- run: ${install}`), toolchain)),
		).toEqual([]);
		const source = job(`- run: ${preinstall}`, `- run: ${command}`);
		expect(checkWorkflow("x.yml", source, toolchain).join("\n")).toContain(census);
	});

	it.each([
		["a line continuation", ["pnpm \\", "  install --frozen-lockfile"]],
		["a second command", [install, "pnpm install"]],
		["a block of its own", [install]],
	])("refuses an install in a script with %s", (_, lines) => {
		const source = job(`- run: ${preinstall}`, "- run: |", ...lines.map((line) => `    ${line}`));
		expect(checkWorkflow("x.yml", source, toolchain).join("\n")).toContain(census);
	});

	it.each([
		["PowerShell's backtick", "pwsh", "`", "pnpm"],
		["PowerShell's backtick, as powershell", "powershell", "`", "pnpm"],
		["cmd's caret", "cmd", "^", "pnpm"],
		["a backslash, in PowerShell too", "pwsh", "\\", "pnpm"],
		["a backslash, in cmd too", "cmd", "\\", "pnpm"],
		["cmd's caret after pnpm.CMD", "cmd", "^", "pnpm.CMD"],
		["PowerShell's backtick after a path to pnpm.exe", "pwsh", "`", '& "C:/tools/pnpm.exe"'],
	])("refuses an install split over lines with %s", (_, shell, mark, name) => {
		const lines = [`${name} ${mark}`, "  install --frozen-lockfile"].map((line) => `    ${line}`);
		const source = job(`- run: ${preinstall}`, `- shell: ${shell}`, "  run: |", ...lines);
		const windows = source.replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
		expect(checkWorkflow("x.yml", windows, toolchain).join("\n")).toContain(census);
	});

	it("refuses an install whose name a continuation splits, which bash, sh and cmd drop with no blank", () => {
		for (const [head, mark] of [
			["- name: split", "\\"],
			["- shell: bash", "\\"],
			["- shell: sh", "\\"],
			["- shell: cmd", "^"],
		] as const) {
			const lines = [`pnp${mark}`, "m add left-pad"].map((line) => `    ${line}`);
			const source = job(`- run: ${preinstall}`, head, "  run: |", ...lines);
			const found = checkWorkflow("x.yml", source, toolchain).join("\n");
			expect([head, found.includes(census)]).toEqual([head, true]);
		}
		// cmd joins the name after a line it ends inside quotes.
		const lines = ['"x^', "pnp^", "m add left-pad"].map((line) => `    ${line}`);
		const quoted = job(`- run: ${preinstall}`, "- shell: cmd", "  run: |", ...lines);
		expect(checkWorkflow("x.yml", quoted, toolchain).join("\n")).toContain(census);
	});

	it("needs the pre-install check before a package manager whose name a continuation splits, where bash, sh or cmd drops it", () => {
		for (const [head, mark] of [
			["- name: split", "\\"],
			["- shell: sh", "\\"],
			["- shell: cmd", "^"],
		] as const) {
			const source = job(head, "  run: |", `    pnp${mark}`, "    x tsx x.ts");
			const found = checkWorkflow("x.yml", source, toolchain).join("\n");
			const line = `a must run ${preinstall} before a command that names a package manager`;
			expect([head, found.includes(line)]).toEqual([head, true]);
		}
		const quoted = job("- shell: cmd", "  run: |", '    "x^', "    pnp^", "    x tsx x.ts");
		expect(checkWorkflow("x.yml", quoted, toolchain).join("\n")).toContain(
			`a must run ${preinstall} before a command that names a package manager`,
		);
	});

	it("refuses an install split with a backtick in a step with no shell on a Windows runner, which runs it in pwsh", () => {
		const lines = ["pnpm `", "  install --frozen-lockfile"].map((line) => `    ${line}`);
		const source = job(`- run: ${preinstall}`, "- run: |", ...lines);
		const windows = source.replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
		expect(checkWorkflow("x.yml", windows, toolchain).join("\n")).toContain(census);
		// A workflow default of bash, which ci.yml and spikes.yml set, joins at a backslash only, and
		// reads the backtick as the start of a command substitution: pnpm's subcommand computed when
		// the step runs, which is no reviewed command either.
		const bash = windows.replace("jobs:", "defaults:\n  run:\n    shell: bash\njobs:");
		expect(checkWorkflow("x.yml", bash, toolchain).join("\n")).toContain(census);
	});

	it("reads a step with no shell as pwsh and bash where its runner may be Windows, and as bash elsewhere", () => {
		// A git read whose line ends in a backslash: bash joins the next line to it, while pwsh runs
		// that line as a command of its own.
		const source = job(...hiddenLine);
		// A runner a matrix, a runner group, a label that names no system or one that names windows
		// may make Windows too; elsewhere bash.
		for (const [runner, refused] of [
			["windows-2025", true],
			[`\${{ matrix.os }}`, true],
			["[ubuntu-24.04, windows-2025]", true],
			["\n      group: larger", true],
			["self-hosted", true],
			["[self-hosted, x64]", true],
			["\n      -\n        - ubuntu-24.04", true],
			["ubuntu-windows-2025", true],
			["macos-windows", true],
			["ubuntu-24.04-windows", true],
			["Ubuntu-Windows", true],
			["macos-latest-windows-x", true],
			["[ubuntu-24.04, macos-windows]", true],
			[`ubuntu-\${{ matrix.v }}`, true],
			[`macos-\${{ matrix.v }}`, true],
			// A Linux or macOS name with more after it, or before it, may be any runner's label.
			[`ubuntu-24.04-\${{ matrix.arch }}`, true],
			[`ubuntu-latest-\${{ matrix.arch }}`, true],
			[`macos-15-\${{ matrix.arch }}`, true],
			[`ubuntu-24.04\${{ matrix.x }}`, true],
			["self-hosted-ubuntu-24.04", true],
			["x-ubuntu-24.04", true],
			["corp-macos-15", true],
			// A label that starts as GitHub's do may still name a self-hosted or larger runner.
			["ubuntu-build", true],
			["ubuntu-w2025", true],
			["ubuntu-2025-server", true],
			["macos-win", true],
			["macos-x", true],
			["ubuntu-latest-arm", true],
			["macos-latest-intel", true],
			["ubuntu-24.04", false],
			["[ubuntu-24.04, macos-15]", false],
			["ubuntu-latest", false],
			["ubuntu-24.04-arm", false],
			["macos-latest", false],
			["macos-15-intel", false],
			["macos-15-xlarge", false],
			["macos-latest-large", false],
		] as const) {
			const on = source.replace("runs-on: ubuntu-24.04", `runs-on: ${runner}`);
			const found = checkWorkflow("x.yml", on, toolchain).join("\n");
			expect([runner, found.includes(nothingButGit("a"))]).toEqual([runner, refused]);
		}
		expect(unheld(checkWorkflow("x.yml", source, toolchain))).toEqual([]);
		// A workflow default of bash, which ci.yml and spikes.yml set, joins at a backslash only.
		const windows = source.replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
		const bash = windows.replace("jobs:", "defaults:\n  run:\n    shell: bash\njobs:");
		expect(unheld(checkWorkflow("x.yml", bash, toolchain))).toEqual([]);
	});

	it("refuses pnpm i in place of the install in ci.yml and spikes.yml", () => {
		for (const [file, id] of [
			[ciFile, "full"],
			[spikesFile, "run"],
		] as const) {
			const mutated = inJob(
				sourceOf(file),
				id,
				installStep,
				`      - run: pnpm i --frozen-lockfile\n`,
			);
			expect(problems(file, mutated), id).toContain(census);
		}
	});

	it("accepts the exact install, Intel macOS's scriptless pnpm and the reviewed pnpm subcommands", () => {
		const intelMac = (parseYaml(spikes).value as Steps).jobs.run?.steps.find(
			(step) => step.name === "Install pnpm from .github/pnpm-js (Intel macOS)",
		)?.run;
		expect(String(intelMac)).toContain('npm ci --prefix "$dest" --ignore-scripts');
		const block = String(intelMac).trimEnd().split("\n");
		// Each names a package manager, so the pre-install check comes first.
		const checked = (...lines: string[]): string => job(`- run: ${preinstall}`, ...lines);
		expect(
			unheld(
				checkWorkflow(
					"x.yml",
					checked("- run: |", ...block.map((line) => `    ${line}`)),
					toolchain,
				),
			),
		).toEqual([]);
		for (const command of [
			"pnpm verify --profile cheap",
			"pnpm build --filter=@draftyak/hub...",
			"pnpm exec tsc -b",
			"pnpm fetch-node --version bundled",
			"pnpm --filter ./spikes/s01 --fail-if-no-match run test:heavy",
			"pnpm --filter=./spikes/s01 run test:heavy",
			"pnpm --version",
			"pnpm -v",
			"PNPM.CMD --version",
			'"pnpm" verify',
			"sudo apt-get install --yes --no-install-recommends xvfb",
			"node tools/ci-checks/src/spikes-run.ts --plan",
		]) {
			const step = checked("- run: |", `    ${command}`);
			expect(unheld(checkWorkflow("x.yml", step, toolchain)), command).toEqual([]);
		}
	});

	it("refuses a package manager named with no subcommand, or with one no workflow reviews", () => {
		for (const command of [
			"pnpm",
			"npm",
			"pnpm.cmd",
			"npx tsx x.ts",
			"corepack enable",
			"bun x.ts",
			"deno run x.ts",
			"yarnpkg --version",
			"node .yarn/releases/yarn-4.9.1.cjs --version",
			'echo "use pnpm 11"',
			'pnpm --filter "./spikes/s01" --fail-if-no-match run test:heavy',
			'echo "::error::.github/pnpm-js installs pnpm 11, but packageManager pins 12"',
			// A script of the filtered package run by its name alone, which pnpm runs only when no
			// subcommand of its own has that name.
			"pnpm --filter ./tools/launch-checks --fail-if-no-match metadata",
			"pnpm --version --x",
			"pnpm@11 --version",
			"pnpm --fail-if-no-match=false run x",
			// An option no workflow gives, before a reviewed subcommand: another folder's script, the
			// workspace root's, every package's, or a file Node loads first.
			"pnpm --dir tools/x verify",
			"pnpm --dir=tools/x run build",
			"pnpm -C tools/x run build",
			"pnpm -w exec tsc",
			"pnpm -r exec tsc",
			"pnpm --config.node-options=--require=./x.cjs verify",
			// Subcommands that change the Node or the pnpm that later steps run.
			"pnpm env use --global 20",
			"pnpm self-update 9",
			// Its subcommand computed when the step runs, by bash's command substitution.
			"pnpm `echo install` --frozen-lockfile",
			"pnpm $(echo install) --frozen-lockfile",
			// Another path may name a program the checkout holds.
			"./node_modules/.bin/pnpm verify",
			"tools/pnpm verify",
		]) {
			const source = job(`- run: ${preinstall}`, "- run: |", `    ${command}`);
			const found = checkWorkflow("x.yml", source, toolchain).join("\n");
			expect([command, found.includes(census)]).toEqual([command, true]);
		}
		// PowerShell reads an @ at a word's start as an array's words, each its own argument.
		const filter = "pnpm --filter @draftyak/launch-checks run metadata";
		for (const [runner, shell, refused] of [
			["windows-2025", undefined, true],
			["windows-2025", "pwsh", true],
			["ubuntu-24.04", "cmd", true],
			["ubuntu-24.04", undefined, false],
			["windows-2025", "bash", false],
			["ubuntu-24.04", "sh", false],
		] as const) {
			const head = shell === undefined ? [] : [`  shell: ${shell}`];
			const source = job(`- run: ${preinstall}`, `- run: ${filter}`, ...head).replace(
				"runs-on: ubuntu-24.04",
				`runs-on: ${runner}`,
			);
			const found = checkWorkflow("x.yml", source, toolchain).join("\n").includes(census);
			expect([runner, shell, found]).toEqual([runner, shell, refused]);
		}
	});

	it("re-reads a package manager after pnpm exec", () => {
		for (const command of [
			"pnpm exec pnpm install --no-frozen-lockfile",
			"pnpm exec npx cowsay hi",
		]) {
			const source = job(`- run: ${preinstall}`, `- run: ${command}`);
			expect(checkWorkflow("x.yml", source, toolchain).join("\n"), command).toContain(census);
		}
		expect(
			unheld(
				checkWorkflow("x.yml", job(`- run: ${preinstall}`, "- run: pnpm exec tsc -b"), toolchain),
			),
		).toEqual([]);
	});

	it("reads pnpm's options after run up to its script's name, which run takes next as a plain word", () => {
		for (const command of [
			"pnpm run --config.verify-deps-before-run=install --config.node-linker=hoisted build",
			"pnpm run -C /tmp/x build",
			"pnpm run --dir=x build",
			"pnpm run -w build",
			'pnpm run --filter "./spikes/s01" --fail-if-no-match test:heavy',
			'pnpm run "$X" build',
			"pnpm run",
			"pnpm --filter ./spikes/s01 --fail-if-no-match run --config.node-linker=hoisted test:heavy",
		]) {
			const source = job(`- run: ${preinstall}`, `- run: ${command}`);
			expect([command, checkWorkflow("x.yml", source, toolchain).join("\n")]).toEqual([
				command,
				expect.stringContaining(census),
			]);
			expect([command, problems(ciFile, afterInstall(command)).includes(census)]).toEqual([
				command,
				true,
			]);
		}
		const after = (command: string): string =>
			inJob(spikes, "run", installStep, `${installStep}      - run: ${command}\n`);
		expect(
			problems(spikesFile, after('pnpm run --filter "./spikes/s01" --fail-if-no-match test:heavy')),
		).toContain(census);
		for (const command of [
			"pnpm run build",
			"pnpm --filter ./spikes/s01 --fail-if-no-match run test:heavy -- --reporter=dot",
		]) {
			const source = job(`- run: ${preinstall}`, `- run: ${command}`);
			expect([command, unheld(checkWorkflow("x.yml", source, toolchain))]).toEqual([command, []]);
		}
	});

	const settings = (id: string): string =>
		`${id} must not set pnpm's or npm's settings, turbo's env mode or its root turbo.json after the reserved gate`;
	const turboOption = (id: string): string =>
		`${id} must not give turbo --env-mode or --root-turbo-json after the reserved gate`;

	it("refuses pnpm's and npm's settings, turbo's env mode and its root turbo.json set by a step after the gate, on every shell", () => {
		for (const [shell, command] of [
			[undefined, "export pnpm_config_verify_deps_before_run=install"],
			["bash", "declare -x PNPM_CONFIG_NODE_LINKER=hoisted"],
			["sh", "pnpm_config_node_linker=hoisted pnpm build"],
			["bash", "export TURBO_ENV_MODE=loose"],
			["sh", "TURBO_ROOT_TURBO_JSON=x.json node tools/verify/turbo.ts run test"],
		] as const) {
			refusedAfterInstall([command], settings("reserved"), shell);
		}
		const windows = (shell: string, command: string): string =>
			job(`- shell: ${shell}`, "  run: |", `    ${command}`).replace(
				"runs-on: ubuntu-24.04",
				"runs-on: windows-2025",
			);
		for (const [shell, command] of [
			["pwsh", "$env:PNPM_CONFIG_NODE_LINKER = 'hoisted'"],
			["powershell", "$env:npm_config_userconfig = 'x'"],
			["cmd", "set pnpm_config_frozen_lockfile=false"],
			["pwsh", "$env:turbo_env_mode = 'loose'"],
			["cmd", "set TURBO_ROOT_TURBO_JSON=x.json"],
		] as const) {
			const found = checkWorkflow("x.yml", windows(shell, command), toolchain).join("\n");
			expect([shell, command, found.includes(settings("a"))]).toEqual([shell, command, true]);
		}
		// turbo's strict env mode passes a task's pnpm only verify-deps-before-run among them, but loose
		// passes it every one, through a launcher in a step that names no package manager.
		const loose = [
			"- run: |",
			"    export TURBO_ENV_MODE=loose",
			"    export pnpm_config_verify_deps_before_run=install",
			"    export pnpm_config_node_linker=hoisted",
			"    node tools/verify/turbo.ts run test",
		];
		expect(checkWorkflow("x.yml", job(...loose), toolchain).join("\n")).toContain(settings("a"));
		for (const option of ["--env-mode=loose", "--env-mode loose", "--root-turbo-json=x.json"]) {
			const command = `node tools/verify/turbo.ts run test ${option}`;
			refusedAfterInstall([command], turboOption("reserved"));
		}
		// A step that names a package manager sets none of pnpm's or npm's settings in its env either.
		for (const lines of [
			["- env:", "    pnpm_config_verify_deps_before_run: install", "  run: pnpm build"],
			[
				`- uses: ${pin("pnpm/action-setup")}`,
				"  env:",
				`    PNPM_CONFIG_GLOBAL_PNPMFILE: \${{ github.workspace }}/tools/x.cjs`,
			],
		]) {
			const found = checkWorkflow("x.yml", job(`- run: ${preinstall}`, ...lines), toolchain);
			expect([lines, found.join("\n")]).toEqual([
				lines,
				expect.stringContaining(
					"a's step that names a package manager may not set pnpm_config_* or npm_config_* in its env",
				),
			]);
		}
		expect(beside(ciFile, afterInstall("node tools/verify/turbo.ts run test"))).toBe("");
	});

	it("refuses a folder change or a PATH set in a step that names a package manager, whose bare name PATH finds and cmd looks for in the working folder first", () => {
		const moved = (id: string): string =>
			`${id}'s step that names a package manager may not change its folder or PATH`;
		for (const [shell, lines] of [
			["bash", ["PATH=tools/x:/usr/bin:/bin pnpm verify"]],
			["sh", ["export PATH=tools/x:$PATH", "pnpm verify"]],
			["bash", ["cd docs", "pnpm verify"]],
			["bash", ["pushd docs", "pnpm verify"]],
			["pwsh", ['$env:Path = "tools\\x;$env:Path"', "pnpm verify"]],
			["powershell", ["Set-Location docs", "pnpm verify"]],
			["cmd", ["set PATH=tools\\x;%PATH%", "pnpm verify"]],
			["cmd", ["cd docs", "pnpm verify"]],
			["cmd", ["path tools\\x", "pnpm verify"]],
		] as const) {
			const source = job(
				`- run: ${preinstall}`,
				`- shell: ${shell}`,
				"  run: |",
				...lines.map((line) => `    ${line}`),
			).replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
			const found = checkWorkflow("x.yml", source, toolchain).join("\n");
			expect([shell, lines, found.includes(moved("a"))]).toEqual([shell, lines, true]);
		}
		for (const shell of ["bash", "cmd"]) {
			const source = job(
				`- run: ${preinstall}`,
				`- shell: ${shell}`,
				"  working-directory: docs",
				"  run: pnpm verify",
			);
			const found = checkWorkflow("x.yml", source, toolchain).join("\n");
			expect([shell, found.includes(moved("a"))]).toEqual([shell, true]);
		}
		expect(problems(ciFile, afterInstall("cd docs && pnpm verify"))).toContain(moved("reserved"));
		// A folder change with no package manager, and a package manager run where it is, stay as they
		// were.
		expect(unheld(checkWorkflow("x.yml", job("- run: cd docs && node x.js"), toolchain))).toEqual(
			[],
		);
		const verify = job(`- run: ${preinstall}`, "- run: pnpm verify --profile cheap");
		expect(unheld(checkWorkflow("x.yml", verify, toolchain))).toEqual([]);
	});

	const stepEnv = (id: string): string =>
		`${id}'s step env may hold only names the reviewed workflows give a step`;

	it("holds a step's env to the names the reviewed workflows give a step, in every job that runs the gate", () => {
		// pnpm/action-setup between the check and the install, which pnpm reads its settings from.
		const cached = `        with:\n          cache: \${{ github.ref == 'refs/heads/main' }}\n`;
		const setup = `        if: needs.changes.outputs.docs-only != 'true'\n${cached}`;
		const pnpmfile = `        if: needs.changes.outputs.docs-only != 'true'\n        env:\n          PNPM_CONFIG_GLOBAL_PNPMFILE: \${{ github.workspace }}/tools/x.cjs\n${cached}`;
		expect(problems(ciFile, inJob(ci, "cheap", setup, pnpmfile))).toContain(stepEnv("cheap"));
		// bash's functions and trace, PATH, the config folder and pnpm's settings, on a reviewed command.
		for (const env of [
			['    "BASH_FUNC_pnpm%%": "() { node tools/x.cjs; }"'],
			["    SHELLOPTS: xtrace", "    PS4: '$(node tools/x.cjs >&2)'"],
			[`    PATH: \${{ github.workspace }}/tools/bin:/usr/bin:/bin`],
			[`    XDG_CONFIG_HOME: \${{ github.workspace }}/tools`],
			["    pnpm_config_node_linker: hoisted"],
		]) {
			const source = job(`- run: ${preinstall}`, "- env:", ...env, "  run: pnpm exec tsc -b");
			const found = checkWorkflow("x.yml", source, toolchain).join("\n");
			expect([env, found.includes(stepEnv("a"))]).toEqual([env, true]);
		}
		const reviewed = ["- env:", "    SPIKE: s01", "    TESTS: x", "  run: node tools/x.ts"];
		expect(unheld(checkWorkflow("x.yml", job(...reviewed), toolchain))).toEqual([]);
	});

	it("reads pnpm's other names, pn and pnx, as package managers by any spelling, and reviews neither", () => {
		for (const command of [
			"pn install --no-frozen-lockfile",
			"pn i",
			"pn add x",
			"pn dlx x",
			"pn verify",
			"pnx cowsay",
			"PNX.CMD cowsay",
			"PN.CMD install",
			"pn.exe. i",
			"pn@11 install",
			"./node_modules/.bin/pnx tsx x.ts",
		]) {
			const source = job(`- run: ${preinstall}`, `- run: ${command}`);
			const found = checkWorkflow("x.yml", source, toolchain).join("\n");
			expect([command, found.includes(census)]).toEqual([command, true]);
		}
		for (const [runner, command] of [
			["ubuntu-24.04", "pn --version"],
			["ubuntu-24.04", "pnx x"],
			["windows-2025", "PNX.CMD tsx x.ts"],
		] as const) {
			const source = job(`- run: ${command}`).replace(
				"runs-on: ubuntu-24.04",
				`runs-on: ${runner}`,
			);
			const found = checkWorkflow("x.yml", source, toolchain).join("\n");
			const line = `a must run ${preinstall} before a command that names a package manager`;
			expect([runner, command, found.includes(line)]).toEqual([runner, command, true]);
		}
		// The Intel macOS step puts pnpm's folder, with both names, first on PATH.
		const pathLine = '          echo "$dest/node_modules/.bin" >> "$GITHUB_PATH"\n';
		const after = inJob(
			spikes,
			"run",
			pathLine,
			`${pathLine}      - run: pn install --no-frozen-lockfile\n`,
		);
		expect(problems(spikesFile, after)).toContain(census);
	});

	it("holds .github/pnpm-js, which the Intel macOS step installs pnpm from, to its two files' reviewed text, tracked in no other spelling", () => {
		const folder = ".github/pnpm-js";
		const tracked = committedPaths(root);
		expect(checkPnpmJsPaths(tracked)).toEqual([]);
		const names = committedPaths(root, folder)
			.map((file) => path.posix.basename(file))
			.sort();
		expect(names).toEqual(["package-lock.json", "package.json"]);
		for (const name of names) {
			const found = checkPnpmJs(`${folder}/${name}`, read(`${folder}/${name}`));
			expect([name, found]).toEqual([name, []]);
		}
		// A twin in another case, or with a long s, which case-insensitive APFS is taken to read as an
		// s and which sorts after the reviewed files, so a checkout there writes its files over theirs.
		for (const twin of [".github/PNPM-JS", ".github/Pnpm-js", `.github/pnpm-j${longS}`]) {
			for (const name of names) {
				const file = `${twin}/${name}`;
				expect([file, checkPnpmJsPaths([...tracked, file])]).toEqual([file, [pnpmJsTwin(file)]]);
			}
		}
		// Another name, and pnpm-js below another folder, are no spelling of it.
		for (const file of [
			".github/pnpm-jsx/package.json",
			".github/workflows/pnpm-js/package.json",
			"pnpm-js/package.json",
		]) {
			expect([file, checkPnpmJsPaths([file])]).toEqual([file, []]);
		}
		// A twin under another spelling of .github that caseFree reads as .github: with a dotless i, which
		// sorts after it, and in another case, with pnpm-js spelled as reviewed or with a long s.
		for (const twin of [
			`.g${dotlessI}thub/pnpm-js`,
			`.g${dotlessI}thub/pnpm-j${longS}`,
			`.GitHub/pnpm-j${longS}`,
			".GITHUB/pnpm-js",
		]) {
			for (const name of names) {
				const file = `${twin}/${name}`;
				expect([file, checkPnpmJsPaths([...tracked, file])]).toEqual([file, [pnpmJsTwin(file)]]);
			}
		}
		// A folder that only looks close to .github, with a Cyrillic i or a dotted capital I, is none.
		for (const look of [0x456, 0x130].map((point) => String.fromCodePoint(point))) {
			for (const file of [
				`.g${look}thub/pnpm-js/package.json`,
				`.g${look}thub/pnpm-j${longS}/package.json`,
			]) {
				expect([file, checkPnpmJsPaths([file])]).toEqual([file, []]);
			}
		}
		// Another bin, a tarball from elsewhere or by another integrity, another package, another file.
		const lockfile = read(`${folder}/package-lock.json`);
		const manifest = read(`${folder}/package.json`);
		const bins = '"pnx": "bin/pnpx.mjs"';
		const tarball = "https://registry.npmjs.org/pnpm/-/pnpm-11.28.6.tgz";
		for (const [name, text] of [
			["package-lock.json", lockfile.replace(bins, `${bins},\n        "node": "bin/pnpm.mjs"`)],
			["package-lock.json", lockfile.replace(tarball, "https://example.com/pnpm-11.28.6.tgz")],
			[
				"package-lock.json",
				lockfile.replace(/"integrity": "sha512-[^"]+"/, '"integrity": "sha512-x"'),
			],
			["package-lock.json", lockfile.replaceAll("\n", "\r\n")],
			["package.json", manifest.replace('"11.28.6"', '"11.28.6",\n    "node-shim": "1.0.0"')],
			[".npmrc", "registry=https://example.com/\n"],
		] as const) {
			expect([
				name,
				text === read(`${folder}/${name === ".npmrc" ? "package.json" : name}`),
			]).toEqual([name, false]);
			expect([name, checkPnpmJs(`${folder}/${name}`, text).length]).toEqual([name, 1]);
		}
	});

	it("hashes every repository file these cases read into the test task's inputs, so turbo replays no stored pass for a change to one", () => {
		const own = JSON.parse(read("tools/ci-checks/turbo.json")) as {
			tasks: { test: { inputs: string[] } };
		};
		const global = JSON.parse(read("turbo.json")) as { globalDependencies: string[] };
		// All of .github, whose workflows and pnpm-js folder the policy reads whole and where it refuses a
		// .gitattributes or another spelling of pnpm-js; the root .gitattributes, which it holds, by its
		// own name, so hashing it rests on no glob's reading; every .gitattributes by any name caseFree
		// reads as one, which it reads wherever one is tracked and refuses at the root in another
		// spelling; and the toolchain and the Node they pin.
		// Each character caseFree reads as a letter of .gitattributes goes in that letter's class: the
		// dotless i and the long s besides each letter's two cases. None reads as the dot or as two
		// letters of the name.
		const readAs = new Map<string, string[]>();
		for (let point = 0; point <= 0x10ffff; point++) {
			if (point >= 0xd800 && point <= 0xdfff) continue;
			const char = String.fromCodePoint(point);
			const read = caseFree(char);
			if (read !== "" && ".gitattributes".includes(read)) {
				readAs.set(read, [...(readAs.get(read) ?? []), char]);
			}
		}
		expect([[...readAs.keys()].filter((read) => read.length > 1), readAs.get(".")]).toEqual([
			[],
			["."],
		]);
		expect([readAs.get("i"), readAs.get("s")]).toEqual([
			["I", "i", String.fromCodePoint(0x131)],
			["S", "s", longS],
		]);
		const caseFreeGlob = (name: string): string =>
			name.replace(/[a-z]/g, (letter) => {
				const others = (readAs.get(letter) ?? []).filter((char) => !/^[A-Za-z]$/.test(char));
				return `[${letter}${letter.toUpperCase()}${others.join("")}]`;
			});
		expect(own.tasks.test.inputs).toContain("$TURBO_ROOT$/.github/**");
		expect(own.tasks.test.inputs).toContain("$TURBO_ROOT$/.gitattributes");
		expect(own.tasks.test.inputs).toContain(`$TURBO_ROOT$/**/${caseFreeGlob(".gitattributes")}`);
		expect(global.globalDependencies).toContain("rust-toolchain.toml");
		expect(global.globalDependencies).toContain(".node-version");
		// The gate's case-free reading, which the pnpm-js hold reads names through, and its imports;
		// then the spawn and tool helpers native-transport.ts imports, and tools.ts's own import.
		for (const file of [
			"tools/verify/lib/safe-fs.ts",
			"tools/verify/lib/allowed.ts",
			"tools/verify/lib/spawn.ts",
			"tools/verify/lib/tools.ts",
			"tools/verify/test/parts.ts",
		]) {
			expect([file, own.tasks.test.inputs.includes(`$TURBO_ROOT$/${file}`)]).toEqual([file, true]);
		}
		expect(global.globalDependencies).toContain("reserved-tests.ts");
	});

	it("reads spikes.yml's heavy step and start steps as they run once they differ from the reviewed ones", () => {
		const heavy = 'heavy=(pnpm --filter "./spikes/$SPIKE" --fail-if-no-match run test:heavy)';
		const start = "start runs with pnpm spikes:run";
		expect(spikes).toContain(heavy);
		expect(spikes).toContain(start);
		expect(problems(spikesFile, spikes)).toBe("");
		const filter = spikes.replace(heavy, heavy.replace("$SPIKE", "$SPIKE/x"));
		expect(problems(spikesFile, filter)).toContain(census);
		const echo = spikes.replace(start, start.replace("pnpm spikes:run", "pnpm add spikes"));
		expect(problems(spikesFile, echo)).toContain(census);
	});

	it.each([
		["without --ignore-scripts", " --ignore-scripts", ""],
		["into the checkout", '--prefix "$dest"', "--prefix ."],
		[
			"with another command",
			'          echo "$dest/node_modules/.bin" >> "$GITHUB_PATH"\n',
			'          echo "$dest/node_modules/.bin" >> "$GITHUB_PATH"\n          npm install\n',
		],
	])("refuses the Intel macOS pnpm step %s", (_, before, after) => {
		expect(problems(spikesFile, spikes)).toBe("");
		expect(problems(spikesFile, inJob(spikes, "run", before, after))).toContain(census);
	});

	it.each(["run_install: true", "run_install: false", "RUN_INSTALL: 'true'"])(
		"refuses pnpm/action-setup with %s",
		(input) => {
			for (const [file, id, cache] of [
				[ciFile, "full", `          cache: \${{ github.ref == 'refs/heads/main' }}\n`],
				[ciFile, "cheap", `          cache: \${{ github.ref == 'refs/heads/main' }}\n`],
				[spikesFile, "run", `          cache: \${{ github.ref == 'refs/heads/main' }}\n`],
			] as const) {
				expect(problems(file, sourceOf(file)), id).toBe("");
				const mutated = inJob(sourceOf(file), id, cache, `${cache}          ${input}\n`);
				expect(problems(file, mutated), id).toContain("pnpm/action-setup must not set run_install");
			}
		},
	);

	it("reads pnpm/action-setup's input names in any case, as GitHub does", () => {
		const onMain = `\${{ github.ref == 'refs/heads/main' }}`;
		for (const input of [`cache: ${onMain}`, `Cache: ${onMain}`, `CACHE: ${onMain}`]) {
			const setup = [`- uses: ${pin("pnpm/action-setup")}`, "  with:", `    ${input}`];
			const source = job(`- run: ${preinstall}`, ...setup);
			expect([input, unheld(checkWorkflow("x.yml", source, toolchain))]).toEqual([input, []]);
		}
	});

	it.each([
		["the plan step's input", `RUN_OS: \${{ inputs.os }}`, "RUN_OS: ubuntu-24.04"],
		[
			"the plan command",
			"run: node tools/ci-checks/src/spikes-run.ts --plan",
			"run: echo plan-disabled",
		],
		[
			"the flag on every spike's heavy step",
			`          TESTS: \${{ matrix.tests }}\n`,
			`          TESTS: \${{ matrix.tests }}\n          DRAFTYAK_RESERVED_TESTS: '1'\n`,
		],
		[
			"the Intel macOS condition",
			"        if: runner.os == 'macOS' && runner.arch == 'X64'\n        run: |\n",
			"        run: |\n",
		],
		["the pre-install check", preinstallStep, ""],
		["a second gate", installStep, `${gateStep}${installStep}`],
	])("refuses a changed spikes.yml contract: %s", (_, before, after) => {
		expect(problems(spikesFile, spikes)).toBe("");
		const mutated = spikes.replace(before, after);
		expect(mutated).not.toBe(spikes);
		expect(problems(spikesFile, mutated)).toContain("must preserve");
	});

	it.each([
		["another shell", "defaults:\n  run:\n    shell: sh\n"],
		["no shell", ""],
	])("refuses spikes.yml with %s, which could skip its gate", (_, after) => {
		expect(problems(spikesFile, spikes)).toBe("");
		const mutated = spikes.replace("defaults:\n  run:\n    shell: bash\n", after);
		expect(mutated).not.toBe(spikes);
		expect(problems(spikesFile, mutated)).toContain("must preserve the spikes execution shell");
	});

	it.each(gatedJobs)(
		"refuses %s's %s job setting defaults, which its gate step inherits",
		(file, id) => {
			expect(problems(file, sourceOf(file))).toBe("");
			const defaults = "    defaults:\n      run:\n        shell: bash\n";
			const mutated = inJob(sourceOf(file), id, "    runs-on:", `${defaults}    runs-on:`);
			expect(problems(file, mutated)).toContain(
				`${id} must not set defaults, since its reserved gate step inherits them`,
			);
		},
	);

	it.each([
		["another shell", "defaults:\n  run:\n    shell: echo {0}\n"],
		["a working folder", "defaults:\n  run:\n    working-directory: tools\n"],
		[
			"bash in a working folder",
			"defaults:\n  run:\n    shell: bash\n    working-directory: tools\n",
		],
		["null", "defaults: null\n"],
	])(
		"refuses dco.yml's workflow defaults with %s, which its gate step would inherit",
		(_, defaults) => {
			expect(problems(dcoFile, `defaults:\n  run:\n    shell: bash\n${dco}`)).toBe("");
			expect(problems(dcoFile, defaults + dco)).toContain(
				"workflow defaults may set only the bash shell, since each reserved gate step inherits them",
			);
		},
	);

	// Each gate step inherits the workflow's env and its job's: these would load a file of the
	// checkout, or change what runs, before the gate.
	const inherited = [
		["NODE_OPTIONS with --require", "NODE_OPTIONS", "--require ./tools/x.cjs"],
		["NODE_OPTIONS with --import", "NODE_OPTIONS", "--import ./tools/x.mjs"],
		["node_options in lower case", "node_options", "--require ./tools/x.cjs"],
		["NODE_PATH", "NODE_PATH", "./tools"],
		["BASH_ENV", "BASH_ENV", "./tools/x.sh"],
		["ENV", "ENV", "./tools/x.sh"],
		["PATH", "PATH", "./tools/bin"],
		["GIT_CONFIG_GLOBAL", "GIT_CONFIG_GLOBAL", "./tools/gitconfig"],
	] as const;
	const topEnv = "env:\n  DO_NOT_TRACK: '1'\n  TURBO_TELEMETRY_DISABLED: '1'\n";
	const bindingEnv = ", CI, DRAFTYAK_STRICT_SKIPS and DRAFTYAK_APPROVAL_BINDING_RUNS";
	const workflowEnv = (file: string): string =>
		[nightlyFile, securityFile].includes(file)
			? `DO_NOT_TRACK, TURBO_TELEMETRY_DISABLED${bindingEnv}`
			: "DO_NOT_TRACK and TURBO_TELEMETRY_DISABLED";
	const noPreload =
		"may not set NODE_OPTIONS, NODE_PATH, BASH_ENV or ENV, which make Node or bash load a file before a step's command";
	const reviewedEnv: Readonly<Record<string, string>> = {
		[`${spikesFile} run`]: "DRAFTYAK_STRICT_SKIPS, DRAFTYAK_NODES and DRAFTYAK_CACHE_DIR",
		[`${ciFile} spike-run`]: "DRAFTYAK_STRICT_SKIPS, SHARD_ID, SPIKE and SPIKES",
		[`${ciFile} heavy`]: "DRAFTYAK_STRICT_SKIPS",
	};
	const ownEnv = (file: string, id: string): string => {
		const names = reviewedEnv[`${file} ${id}`];
		return names === undefined
			? `${id} must not set env, since its reserved gate step inherits it`
			: `${id}'s env may hold only ${names}, since its reserved gate step inherits it`;
	};
	// Adds `line` to a gated job's env, the reviewed ones' own included.
	const withJobEnv = (file: string, id: string, line: string): string => {
		const reviewed = "      DRAFTYAK_STRICT_SKIPS: '1'\n";
		return reviewedEnv[`${file} ${id}`] !== undefined
			? inJob(sourceOf(file), id, reviewed, `${reviewed}${line}`)
			: inJob(sourceOf(file), id, "    runs-on:", `    env:\n${line}    runs-on:`);
	};

	it.each(inherited)(
		"refuses %s in the workflow env of every workflow that runs the gate",
		(_, name, value) => {
			for (const [file, source] of sources) {
				expect(problems(file, source), file).toBe("");
				const mutated = source.replace("\nenv:\n", `\nenv:\n  ${name}: ${value}\n`);
				expect(mutated, file).not.toBe(source);
				expect(problems(file, mutated), file).toContain(
					`env may hold only ${workflowEnv(file)}, since each reserved gate step inherits it`,
				);
			}
		},
	);

	it.each(inherited)("refuses %s in the env of every job that runs the gate", (_, name, value) => {
		for (const [file, id] of gatedJobs) {
			expect(problems(file, sourceOf(file)), `${file} ${id}`).toBe("");
			const mutated = withJobEnv(file, id, `      ${name}: ${value}\n`);
			expect(problems(file, mutated), `${file} ${id}`).toContain(ownEnv(file, id));
		}
	});

	it("keeps spikes.yml's reviewed job env names to its run job", () => {
		const { jobs } = parseYaml(spikes).value as { jobs: Record<string, { env?: object }> };
		expect(Object.keys(jobs.run?.env ?? {})).toEqual([
			"DRAFTYAK_STRICT_SKIPS",
			"DRAFTYAK_NODES",
			"DRAFTYAK_CACHE_DIR",
		]);
		const moved = withJobEnv(spikesFile, "plan", "      DRAFTYAK_STRICT_SKIPS: '1'\n");
		expect(problems(spikesFile, moved)).toContain(ownEnv(spikesFile, "plan"));
		const flagged = withJobEnv(spikesFile, "run", "      DRAFTYAK_RESERVED_TESTS: '1'\n");
		expect(problems(spikesFile, flagged)).toContain(ownEnv(spikesFile, "run"));
	});

	it("refuses a container for every job that runs the gate, whose env and options it inherits", () => {
		// e2e.yml's Linux job has its reviewed one, which its own cases hold.
		for (const [file, id] of gatedJobs.filter(([file, id]) => file !== e2eFile || id !== "linux")) {
			const mutated = inJob(
				sourceOf(file),
				id,
				"    runs-on:",
				"    container: node:24\n    runs-on:",
			);
			expect(problems(file, mutated), `${file} ${id}`).toContain(
				`${id} must not run in a container, whose env and options its reserved gate step would inherit`,
			);
		}
	});

	it("refuses any env name but the telemetry switches in a workflow whose jobs run no command, and any in such a job's env, the preload names among them", () => {
		const zizmor = [`- uses: ${pin("zizmorcore/zizmor-action")}`, "  with:", "    inputs: .github"];
		const actions = workflow(pr, [...checkout, ...zizmor]);
		const telemetry = "  TURBO_TELEMETRY_DISABLED: '1'\n";
		const top =
			"env may hold only DO_NOT_TRACK and TURBO_TELEMETRY_DISABLED, since each step of its jobs inherits it";
		expect(unheld(checkWorkflow("x.yml", actions, toolchain))).toEqual([]);
		expect(
			unheld(
				checkWorkflow("x.yml", actions.replace(telemetry, `${telemetry}  OTHER: x\n`), toolchain),
			).map((problem) => problem.replace(/^x\.yml:\d+: /, "")),
		).toEqual([top]);
		for (const [, name, value] of inherited) {
			const preload = ["NODE_OPTIONS", "NODE_PATH", "BASH_ENV", "ENV"].includes(name.toUpperCase());
			const inTop = checkWorkflow(
				"x.yml",
				actions.replace(telemetry, `${telemetry}  ${name}: ${value}\n`),
				toolchain,
			).join("\n");
			const own = actions.replace(
				"    runs-on:",
				`    env:\n      ${name}: ${value}\n    runs-on:`,
			);
			const inJobEnv = checkWorkflow("x.yml", own, toolchain).join("\n");
			expect([name, inTop.includes(top), inTop.includes(`env ${noPreload}`)]).toEqual([
				name,
				true,
				preload,
			]);
			expect([
				name,
				inJobEnv.includes("a must not set env, since each of its steps inherits it"),
				inJobEnv.includes(`a's env ${noPreload}`),
			]).toEqual([name, true, preload]);
		}
	});

	it("holds every job that runs no command to its reviewed form, zizmor.yml's alone, and reads each job's env, keys and container as a gated job's", () => {
		const zizmor = read(".github/workflows/zizmor.yml");
		const rows = ungatedRows(zizmor);
		expect(rows.length).toBe(5 * 3 + 3);
		for (const [file, source, id, layer, held] of rows) {
			expect(source).not.toBe(zizmor);
			const found = checkWorkflow(file, source, toolchain).join("\n");
			expect([
				file,
				id,
				source.length,
				found.includes(ungatedLine(id)),
				found.includes(layer),
			]).toEqual([file, id, source.length, held, true]);
		}
		// The real workflows, zizmor.yml's job as reviewed.
		for (const file of files) expect(checkWorkflow(file, read(file), toolchain), file).toEqual([]);
	});

	it("holds zizmor.yml's keys but its jobs whole as reviewed: nightly.yml's group or main's CI run's, its concurrency left out, its on run on every pull request, and a run-name or defaults added", () => {
		const file = ".github/workflows/zizmor.yml";
		const zizmor = read(file);
		const rows = zizmorKeyRows(zizmor);
		expect(rows.length).toBe(6);
		for (const [what, source] of rows) {
			expect(source).not.toBe(zizmor);
			const found = checkWorkflow(file, source, toolchain).join("\n").includes(zizmorKeysLine);
			expect([what, source.length, found]).toEqual([what, source.length, true]);
		}
		for (const file of files) expect(checkWorkflow(file, read(file), toolchain), file).toEqual([]);
	});

	it("holds each gated workflow's on exactly as reviewed, and dco's check name to dco.yml's job", () => {
		const rows = onRows(sourceOf);
		expect(rows.length).toBe(4);
		for (const [file, source] of rows) {
			expect(source).not.toBe(sourceOf(file));
			expect([file, source.length, problems(file, source).includes(onLine)]).toEqual([
				file,
				source.length,
				true,
			]);
		}
		// A workflow none holds, whose jobs run the gate, has no reviewed on.
		expect(problems("x.yml", job("- run: node tools/x.ts"))).toContain(onLine);
		for (const [index, source] of dcoJobs.entries()) {
			const found = checkWorkflow(".github/workflows/x.yml", source, toolchain).join("\n");
			expect([index, found.includes(protectedLine)]).toEqual([index, true]);
		}
		for (const [file, source] of sources) expect(problems(file, source), file).toBe("");
	});

	it("holds each gated job's outputs as reviewed: spikes.yml's plan outputs set to a literal or one added, and one added to ci.yml's required job", () => {
		const rows = outputRows(sourceOf);
		expect(rows.length).toBe(4);
		for (const [file, id, source] of rows) {
			expect(source).not.toBe(sourceOf(file));
			expect([file, id, problems(file, source).includes(controlsLine(id))]).toEqual([
				file,
				id,
				true,
			]);
		}
		for (const [file, source] of sources) expect(problems(file, source), file).toBe("");
	});

	it("holds each gated job's runner as reviewed, in each job whose runner no other rule held", () => {
		const rows = runnerRows(sourceOf);
		expect(rows.length).toBe(12);
		for (const [file, id, source] of rows) {
			expect(source).not.toBe(sourceOf(file));
			expect([file, id, problems(file, source).includes(controlsLine(id))]).toEqual([
				file,
				id,
				true,
			]);
		}
		for (const [file, source] of sources) expect(problems(file, source), file).toBe("");
	});

	it("runs every gated job on a reviewed GitHub-hosted runner, a new one or one a table names", () => {
		const rows = labelRows(sourceOf);
		expect(rows.length).toBe(7 * 8 + 6 * 8);
		for (const [file, id, source] of rows) {
			expect(source).not.toBe(sourceOf(file));
			const found = problems(file, source).includes(labelLine(id));
			expect([file, id, source.length, found]).toEqual([file, id, source.length, true]);
		}
		for (const file of files) expect(checkWorkflow(file, read(file), toolchain), file).toEqual([]);
	});

	it("runs only spikes.yml's run job on its matrix's os: a job named run in another workflow, and another spikes.yml job, are refused it", () => {
		const rows = matrixOsRows(sourceOf);
		expect(rows.length).toBe(6 + 1 + 2);
		for (const [file, id, source] of rows) {
			expect(source).not.toBe(sourceOf(file));
			const found = problems(file, source).includes(labelLine(id));
			expect([file, id, source.length, found]).toEqual([file, id, source.length, true]);
		}
		for (const file of files) expect(checkWorkflow(file, read(file), toolchain), file).toEqual([]);
	});

	it("holds each gated job's and workflow's concurrency as reviewed: nightly.yml's group on a new job or one a table names, and a workflow's changed, left out or added", () => {
		const jobs = jobConcurrencyRows(sourceOf);
		expect(jobs.length).toBe(7 + 6);
		for (const [file, id, source] of jobs) {
			expect(source).not.toBe(sourceOf(file));
			const found = problems(file, source).includes(controlsLine(id));
			expect([file, id, source.length, found]).toEqual([file, id, source.length, true]);
		}
		const workflows = concurrencyRows(sourceOf);
		expect(workflows.length).toBe(5);
		for (const [file, source] of workflows) {
			expect(source).not.toBe(sourceOf(file));
			const found = problems(file, source).includes(concurrencyLine);
			expect([file, source.length, found]).toEqual([file, source.length, true]);
		}
		for (const file of files) expect(checkWorkflow(file, read(file), toolchain), file).toEqual([]);
	});

	it("holds every env value of a gated workflow and its jobs as reviewed: security.yml's run count, CI and strict skips, and spikes.yml's run job's cache folder, Nodes and strict skips", () => {
		const jobs = jobEnvRows(sourceOf);
		expect(jobs.length).toBe(8);
		for (const [file, id, source] of jobs) {
			expect(source).not.toBe(sourceOf(file));
			const found = problems(file, source).includes(controlsLine(id));
			expect([file, id, source.length, found]).toEqual([file, id, source.length, true]);
		}
		const workflows = envRows(sourceOf);
		expect(workflows.length).toBe(4);
		for (const [file, source] of workflows) {
			expect(source).not.toBe(sourceOf(file));
			const found = problems(file, source).includes(envValuesLine);
			expect([file, source.length, found]).toEqual([file, source.length, true]);
		}
		for (const file of files) expect(checkWorkflow(file, read(file), toolchain), file).toEqual([]);
	});

	it("refuses a workflow key GitHub doesn't read, one in another case among them, and a name or run-name that isn't a string", () => {
		const rows = topKeyRows(sourceOf);
		expect(rows.length).toBe(4);
		for (const [file, key, source, line] of rows) {
			expect(source).not.toBe(sourceOf(file));
			const found = problems(file, source).includes(line);
			expect([file, key, source.length, found]).toEqual([file, key, source.length, true]);
		}
		for (const file of files) expect(checkWorkflow(file, read(file), toolchain), file).toEqual([]);
	});

	it("holds each gated workflow's name exactly as reviewed, and refuses a run-name, which none sets: one GitHub can't read or that doesn't close, and a name changed", () => {
		const rows = titleRows(sourceOf);
		expect(rows.length).toBe(4);
		for (const [file, key, source] of rows) {
			expect(source).not.toBe(sourceOf(file));
			const found = problems(file, source).includes(titleLine(key));
			expect([file, key, source.length, found]).toEqual([file, key, source.length, true]);
		}
		for (const file of files) expect(checkWorkflow(file, read(file), toolchain), file).toEqual([]);
	});

	it("refuses a held value written as a literal block with a line of blanks YAML reads as text or refuses: security.yml's strict skips, CI, branch and run count, and dco.yml's group, the branch and the group one space past the indentation", () => {
		const rows = blankLineRows(sourceOf);
		expect(rows.length).toBe(8);
		for (const [file, form, source] of rows) {
			expect(source).not.toBe(sourceOf(file));
			const found = problems(file, source).includes(blankLine);
			expect([file, form, source.length, found]).toEqual([file, form, source.length, true]);
		}
		for (const file of files) expect(checkWorkflow(file, read(file), toolchain), file).toEqual([]);
	});

	it("refuses a comment or a blank line that a tab leads outside a literal block, which some YAML parsers refuse: security.yml's note after its job's runner, and a tab alone in dco.yml", () => {
		const rows = tabLedRows(sourceOf);
		expect(rows.length).toBe(2);
		for (const [file, form, source] of rows) {
			expect(source).not.toBe(sourceOf(file));
			const found = problems(file, source).includes(tabLine);
			expect([file, form, source.length, found]).toEqual([file, form, source.length, true]);
		}
		for (const file of files) expect(checkWorkflow(file, read(file), toolchain), file).toEqual([]);
	});

	it("holds each gated job's strategy, its matrix included, as reviewed: one added to a new job or one a table names, and a tabled one changed", () => {
		const rows = strategyRows(sourceOf);
		expect(rows.length).toBe(7 + 5 + 4);
		for (const [file, id, source] of rows) {
			expect(source).not.toBe(sourceOf(file));
			const found = problems(file, source).includes(controlsLine(id));
			expect([file, id, source.length, found]).toEqual([file, id, source.length, true]);
		}
		for (const file of files) expect(checkWorkflow(file, read(file), toolchain), file).toEqual([]);
	});

	it("matches the protected check names in any case, by a job's name and its id, in a new workflow and in each gated one", () => {
		const rows = protectedCases(sourceOf);
		expect(rows.length).toBe(7 + 3 + 3 + 7 * 3);
		for (const [file, source] of rows) {
			expect(source).not.toBe(sourceOf(file));
			const found = checkWorkflow(file, source, toolchain).join("\n").includes(protectedLine);
			expect([file, source.length, found]).toEqual([file, source.length, true]);
		}
		for (const file of files) expect(checkWorkflow(file, read(file), toolchain), file).toEqual([]);
	});

	it("refuses a letter outside ASCII in a gated workflow's job names and ids: a protected name with a dotless i or a dotted capital I, as security.yml's job's name, and as a new gated job's name or id in each gated workflow", () => {
		const rows = asciiRows(sourceOf);
		expect(rows.length).toBe(3 * (1 + 7 + 7));
		for (const [file, id, source] of rows) {
			expect(source).not.toBe(sourceOf(file));
			const found = problems(file, source).includes(asciiLine(id));
			expect([file, id, source.length, found]).toEqual([file, id, source.length, true]);
		}
		for (const file of files) expect(checkWorkflow(file, read(file), toolchain), file).toEqual([]);
	});

	it("holds every reviewed step present and as reviewed: the required job's receipt upload left out, or run on success alone", () => {
		for (const [index, changed] of receiptChanges(ci).entries()) {
			expect(changed).not.toBe(ci);
			expect([index, problems(ciFile, changed).includes(heldLine("required"))]).toEqual([
				index,
				true,
			]);
		}
		expect(problems(ciFile, ci)).toBe("");
	});

	it("holds rust-toolchain.toml to its reviewed text, whose channel is the Rust every workflow sets up", () => {
		const text = read("rust-toolchain.toml");
		expect(checkRustToolchain(text)).toEqual([]);
		expect(toolchain).toBe("1.95.0");
		for (const [index, changed] of rustChanges(text).entries()) {
			expect(changed).not.toBe(text);
			expect([index, checkRustToolchain(changed)]).toEqual([index, [rustLine]]);
		}
	});

	it("holds the required job's name exactly as reviewed, the draft-aware expression", () => {
		const rows = requiredNames(ci);
		expect(rows.length).toBe(4);
		for (const [index, changed] of rows.entries()) {
			expect(changed).not.toBe(ci);
			expect([index, problems(ciFile, changed).includes(requiredLine)]).toEqual([index, true]);
		}
		expect(problems(ciFile, ci)).toBe("");
	});

	it("holds every setup-node step to the reviewed Node as a literal, and .node-version's committed text to it", () => {
		const rows = nodeRows(read, files);
		expect(rows.length).toBe(nodeSteps(read, files) * 4);
		for (const [file, id, source] of rows) {
			expect(source).not.toBe(read(file));
			const found = checkWorkflow(file, source, toolchain).join("\n").includes(nodeLine(id));
			expect([file, id, source.length, found]).toEqual([file, id, source.length, true]);
		}
		for (const file of files) expect(checkWorkflow(file, read(file), toolchain), file).toEqual([]);
		expect(checkNodeVersion(read(".node-version"))).toEqual([]);
		for (const text of ["24.1.0\n", "26.13.1", "26.13.1\r\n", "26.13.1\n26.13.1\n", " 26.13.1\n"]) {
			expect([text, checkNodeVersion(text)]).toEqual([
				text,
				[
					".node-version must hold exactly 26.13.1, the Node every workflow's setup-node takes as its reviewed literal",
				],
			]);
		}
	});
});

// Each case removes one rule from a copy of the policy and gives the copy a form that rule's own
// test refuses: the copy as it is refuses the form too, the changed copy lets it through, so that
// test fails without the rule.
describe("the workflow readers with one rule removed from a copy", () => {
	const copies = sourceCopies([
		"tools/ci-checks/src/workflow-policy.ts",
		"tools/ci-checks/src/yaml.ts",
		"tools/ci-checks/src/native-supervisor-workflow.ts",
		"tools/verify/lib/safe-fs.ts",
		"tools/verify/lib/allowed.ts",
		"reserved-tests.ts",
	]);
	afterAll(() => copies.remove());
	const found = async (
		source: string,
		change?: readonly [string, string],
		file = "x.yml",
	): Promise<string> => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>(change);
		return copy.checkWorkflow(file, source, toolchain).join("\n");
	};
	const beside = async (
		source: string,
		change?: readonly [string, string],
		file = "x.yml",
	): Promise<string> => unheld((await found(source, change, file)).split("\n")).join("\n");
	// A job `a`: a checkout and the gate, then these lines.
	const job = (...lines: string[]): string =>
		workflow(pr, [...checkout, "- run: node tools/verify/gate.ts", ...lines]);
	const lets = async (
		source: string,
		change: readonly [string, string],
		line: string,
		file = "x.yml",
	): Promise<void> => {
		expect(await found(source, undefined, file)).toContain(line);
		expect(await found(source, change, file)).not.toContain(line);
	};

	// The hold of each gated job's steps after the gate, cut from a copy: each row, refused by it, is
	// let through there.
	const ciFile = ".github/workflows/ci.yml";
	const securityFile = ".github/workflows/security.yml";
	const spikesFile = ".github/workflows/spikes.yml";
	const hold = ["if (differs >= 0 || after.length !== list.length) {", "if (false) {"] as const;
	const runOnly = [
		"!isDeepStrictEqual(unnamed(step), list[offset])",
		"step.run !== list[offset]?.run",
	] as const;
	const anyPlace = [
		"!isDeepStrictEqual(unnamed(step), list[offset])",
		"!list.some((entry) => isDeepStrictEqual(unnamed(step), entry))",
	] as const;
	const noCount = [" || after.length !== list.length", ""] as const;
	const letsHeld = async (
		change: readonly [string, string],
		rows: readonly (readonly [file: string, source: string, id: string, ...rest: string[]])[],
	): Promise<void> => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>(change);
		for (const [file, source, id] of rows) {
			const real = checkWorkflow(file, source, toolchain).join("\n").includes(heldLine(id));
			const cut = copy.checkWorkflow(file, source, toolchain).join("\n").includes(heldLine(id));
			expect([file, id, source.length, real, cut]).toEqual([file, id, source.length, true, false]);
		}
	};
	it("the hold of each gated job's steps after the gate, cut", async () => {
		await letsHeld(
			hold,
			heldRows((file) => read(file).replaceAll("\r\n", "\n")),
		);
	});

	it("the hold's comparison of each field but the run text, cut", async () => {
		const security = read(securityFile).replaceAll("\r\n", "\n");
		const spikes = read(spikesFile).replaceAll("\r\n", "\n");
		const build = "      - run: pnpm build --filter=@draftyak/hub...\n";
		const [, field = ""] = heldChanges(spikes).find(([what]) => what === "another field") ?? [];
		await letsHeld(runOnly, [
			...buildChanges
				.filter((changed) => changed.includes("shell:"))
				.map(
					(changed) =>
						[securityFile, security.replace(build, changed), "approval-binding"] as const,
				),
			[spikesFile, field, "run"],
		]);
	});

	it("the hold's places, cut, so a moved step is read as any listed one", async () => {
		const spikes = read(spikesFile).replaceAll("\r\n", "\n");
		const [, moved = ""] = heldChanges(spikes).find(([what]) => what === "moved") ?? [];
		await letsHeld(anyPlace, [[spikesFile, moved, "run"]]);
	});

	it("the hold's count, cut, so a list's last step may be left out", async () => {
		const ci = read(ciFile).replaceAll("\r\n", "\n");
		const upload = ci.slice(ci.indexOf("      - name: Upload verification receipt\n"));
		await letsHeld(noCount, [[ciFile, ci.replace(upload, ""), "required"]]);
	});

	it("the hold reading only the steps there are, which lets the receipt upload left out, or run on success alone, through it", async () => {
		const [left = "", success = ""] = receiptChanges(read(ciFile));
		// Without the count, the steps there are each match their entries; compared by their run text
		// alone, the upload, which has none, matches whatever its if.
		await letsHeld(noCount, [[ciFile, left, "required"]]);
		await letsHeld(runOnly, [[ciFile, success, "required"]]);
	});

	// The job controls' keys as the policy lists them, and the change to a copy that drops one of them.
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
	const listed = (keys: readonly string[]): string =>
		`const controlKeys = [\n${keys.map((key) => `\t"${key}",\n`).join("")}];`;
	const unheldKey = (key: string): readonly [string, string] => [
		listed(controlKeys),
		listed(controlKeys.filter((other) => other !== key)),
	];

	it("the job controls' outputs, unheld, which lets each changed or added output through it", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>(unheldKey("outputs"));
		for (const [file, id, source] of outputRows((file) => read(file))) {
			const real = checkWorkflow(file, source, toolchain).join("\n").includes(controlsLine(id));
			const cut = copy.checkWorkflow(file, source, toolchain).join("\n").includes(controlsLine(id));
			expect([file, id, real, cut]).toEqual([file, id, true, false]);
		}
	});

	it("the job controls' runner, unheld, which lets each job's other runner through it", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>(unheldKey("runs-on"));
		for (const [file, id, source] of runnerRows((file) => read(file))) {
			const real = checkWorkflow(file, source, toolchain).join("\n").includes(controlsLine(id));
			const cut = copy.checkWorkflow(file, source, toolchain).join("\n").includes(controlsLine(id));
			expect([file, id, real, cut]).toEqual([file, id, true, false]);
		}
	});

	it("the hosted runners, unheld, which lets each new or tabled job's other runner through", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			'!(typeof runner === "string" && hostedRunners.has(runner)) &&',
			"false &&",
		]);
		const rows = labelRows((file) => read(file).replaceAll("\r\n", "\n"));
		expect(rows.length).toBe(7 * 8 + 6 * 8);
		for (const [file, id, source] of rows) {
			const real = checkWorkflow(file, source, toolchain);
			const cut = copy.checkWorkflow(file, source, toolchain);
			expect([
				file,
				id,
				source.length,
				real.join("\n").includes(labelLine(id)),
				cut.join("\n").includes(labelLine(id)),
			]).toEqual([file, id, source.length, true, false]);
			// A new job runs only its gate, so outside pr-title.yml no other rule reads its runner.
			if (id === "x" && file !== ".github/workflows/pr-title.yml") {
				expect([file, source.length, cut]).toEqual([file, source.length, []]);
			}
		}
	});

	it("GitHub's other hosted labels, added to the hosted runners, which lets each new or tabled job on one through", async () => {
		const reviewed = '"ubuntu-24.04", "windows-2025", "macos-15"';
		const added = hostedElsewhere.map((label) => `"${label}"`).join(", ");
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			`const hostedRunners = new Set([${reviewed}]);`,
			`const hostedRunners = new Set([${reviewed}, ${added}]);`,
		]);
		const rows = labelRows((file) => read(file).replaceAll("\r\n", "\n")).filter(([, , source]) =>
			hostedElsewhere.some((label) => source.includes(`runs-on: ${label}\n`)),
		);
		expect(rows.length).toBe(3 * (7 + 6));
		for (const [file, id, source] of rows) {
			const real = checkWorkflow(file, source, toolchain);
			const cut = copy.checkWorkflow(file, source, toolchain);
			expect([
				file,
				id,
				source.length,
				real.join("\n").includes(labelLine(id)),
				cut.join("\n").includes(labelLine(id)),
			]).toEqual([file, id, source.length, true, false]);
			if (id === "x" && file !== ".github/workflows/pr-title.yml") {
				expect([file, source.length, cut]).toEqual([file, source.length, []]);
			}
		}
	});

	it("the matrix's os, taken in any workflow's run job or by any spikes.yml job, which lets each such row through", async () => {
		const prTitleFile = ".github/workflows/pr-title.yml";
		const anyWorkflow = await copies.load<typeof import("./workflow-policy.ts")>([
			'spikes && job === "run" && runner',
			'job === "run" && runner',
		]);
		const anyJob = await copies.load<typeof import("./workflow-policy.ts")>([
			'spikes && job === "run" && runner',
			"spikes && runner",
		]);
		const rows = matrixOsRows((file) => read(file).replaceAll("\r\n", "\n"));
		expect(rows.length).toBe(6 + 1 + 2);
		for (const [file, id, source] of rows) {
			const lined = (check: typeof checkWorkflow): boolean =>
				check(file, source, toolchain).join("\n").includes(labelLine(id));
			// The file's half holds the run jobs of other files, and the job's half spikes.yml's other jobs.
			const own = file === spikesFile;
			expect([
				file,
				id,
				lined(checkWorkflow),
				lined(anyWorkflow.checkWorkflow),
				lined(anyJob.checkWorkflow),
			]).toEqual([file, id, true, own, !own]);
			// A new job runs only its gate, so outside pr-title.yml no other rule reads its runner.
			if (id !== "plan" && file !== prTitleFile && file !== ".github/workflows/other.yml") {
				const cut = (own ? anyJob : anyWorkflow).checkWorkflow(file, source, toolchain);
				expect([file, id, cut]).toEqual([file, id, []]);
			}
		}
	});

	it("the job controls' concurrency, unheld, which lets nightly.yml's group through on each new or tabled job", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>(unheldKey("concurrency"));
		const rows = jobConcurrencyRows((file) => read(file).replaceAll("\r\n", "\n"));
		expect(rows.length).toBe(7 + 6);
		for (const [file, id, source] of rows) {
			const real = checkWorkflow(file, source, toolchain);
			const cut = copy.checkWorkflow(file, source, toolchain);
			expect([
				file,
				id,
				source.length,
				real.join("\n").includes(controlsLine(id)),
				cut.join("\n").includes(controlsLine(id)),
			]).toEqual([file, id, source.length, true, false]);
			if (id === "x" && file !== ".github/workflows/pr-title.yml") {
				expect([file, source.length, cut]).toEqual([file, source.length, []]);
			}
		}
	});

	it("each gated workflow's concurrency, unheld, which lets each changed, left out or added one through", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			"!isDeepStrictEqual(workflow.concurrency, reviewedConcurrency[file])",
			"false",
		]);
		const rows = concurrencyRows((file) => read(file).replaceAll("\r\n", "\n"));
		expect(rows.length).toBe(5);
		for (const [file, source] of rows) {
			const real = checkWorkflow(file, source, toolchain).join("\n").includes(concurrencyLine);
			const cut = copy.checkWorkflow(file, source, toolchain);
			expect([file, source.length, real, cut]).toEqual([file, source.length, true, []]);
		}
	});

	it("the job controls' env, unheld, which lets each changed or left out value through it", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>(unheldKey("env"));
		const rows = jobEnvRows((file) => read(file).replaceAll("\r\n", "\n"));
		expect(rows.length).toBe(8);
		for (const [file, id, source] of rows) {
			const real = checkWorkflow(file, source, toolchain);
			const cut = copy.checkWorkflow(file, source, toolchain);
			expect([
				file,
				id,
				source.length,
				real.join("\n").includes(controlsLine(id)),
				cut.join("\n").includes(controlsLine(id)),
			]).toEqual([file, id, source.length, true, false]);
			// The run job's names are reviewed ones, so no other rule reads their values.
			if (file === spikesFile) expect([source.length, cut]).toEqual([source.length, []]);
		}
	});

	it("each gated workflow's env values, unheld, which lets each changed or left out one through", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			"!isDeepStrictEqual(workflow.env, reviewedEnvValues(file))",
			"false",
		]);
		const rows = envRows((file) => read(file).replaceAll("\r\n", "\n"));
		expect(rows.length).toBe(4);
		for (const [file, source] of rows) {
			const real = checkWorkflow(file, source, toolchain).join("\n").includes(envValuesLine);
			const cut = copy.checkWorkflow(file, source, toolchain);
			expect([file, source.length, real, cut]).toEqual([file, source.length, true, []]);
		}
	});

	it("the job controls' strategy, unheld, which lets each added matrix and changed strategy through it", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>(unheldKey("strategy"));
		const rows = strategyRows((file) => read(file).replaceAll("\r\n", "\n"));
		expect(rows.length).toBe(7 + 5 + 4);
		// ci.yml's table, spikes.yml's run job's pin and pr-title.yml's one job refuse their rows too.
		const alone = (file: string, id: string): boolean =>
			!(file === ciFile && id !== "x") &&
			!(file === spikesFile && id === "run") &&
			!(file === ".github/workflows/pr-title.yml" && id === "x");
		for (const [file, id, source] of rows) {
			const real = checkWorkflow(file, source, toolchain);
			const cut = copy.checkWorkflow(file, source, toolchain);
			expect([
				file,
				id,
				source.length,
				real.join("\n").includes(controlsLine(id)),
				cut.join("\n").includes(controlsLine(id)),
			]).toEqual([file, id, source.length, true, false]);
			if (alone(file, id)) expect([file, id, cut]).toEqual([file, id, []]);
		}
	});

	it("the job controls' hold, cut, which lets each skipped or softened job through it", async () => {
		const source = (file: string): string => read(file).replaceAll("\r\n", "\n");
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			"!isDeepStrictEqual(controls(definition), controls(reviewedControls ?? {}))",
			"false",
		]);
		for (const [file, id, changed] of controlRows(source)) {
			const real = checkWorkflow(file, changed, toolchain).join("\n").includes(controlsLine(id));
			const cut = copy
				.checkWorkflow(file, changed, toolchain)
				.join("\n")
				.includes(controlsLine(id));
			expect([file, id, changed.length, real, cut]).toEqual([
				file,
				id,
				changed.length,
				true,
				false,
			]);
		}
	});

	it("pr-title.yml's one job, cut, which lets a new job in it through", async () => {
		const prTitle = read(".github/workflows/pr-title.yml").replaceAll("\r\n", "\n");
		const line = "pr-title.yml may hold only its pr-title job";
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			'.filter((id) => id !== "pr-title")',
			".filter(() => false)",
		]);
		for (const source of newJobs(prTitle)) {
			const file = ".github/workflows/pr-title.yml";
			const real = checkWorkflow(file, source, toolchain).join("\n").includes(line);
			const cut = copy.checkWorkflow(file, source, toolchain).join("\n").includes(line);
			expect([source.length, real, cut]).toEqual([source.length, true, false]);
		}
	});

	it("the hold, cut, which lets commit-identity's and dco.ts's changed steps through it", async () => {
		const rows = [
			[".github/workflows/pr-title.yml", "pr-title", "node tools/ci-checks/src/commit-identity.ts"],
			[".github/workflows/dco.yml", "dco", "node tools/ci-checks/src/dco.ts"],
		] as const;
		await letsHeld(
			hold,
			rows.flatMap(([file, id, run]) =>
				lastStepChanges(read(file).replaceAll("\r\n", "\n"), run).map(
					(source) => [file, source, id] as const,
				),
			),
		);
	});

	it("the checkout's hold, cut, which lets each gated job's changed checkout through it", async () => {
		const source = (file: string): string => read(file).replaceAll("\r\n", "\n");
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			"!isDeepStrictEqual(step.with, inputs)",
			"false",
		]);
		for (const [file, id, changed] of checkoutChanges(source)) {
			const real = checkWorkflow(file, changed, toolchain).join("\n").includes(checkoutLine(id));
			const cut = copy
				.checkWorkflow(file, changed, toolchain)
				.join("\n")
				.includes(checkoutLine(id));
			expect([file, id, changed.length, real, cut]).toEqual([
				file,
				id,
				changed.length,
				true,
				false,
			]);
		}
	});

	it("the hold of each job that runs no command, cut, which lets each changed one through it", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			"!gatedJob && !isDeepStrictEqual(definition, heldUngated[file]?.[job])",
			"false",
		]);
		const rows = ungatedRows(read(".github/workflows/zizmor.yml")).filter(([, , , , held]) => held);
		expect(rows.length).toBe(5 * 2 + 3);
		for (const [file, source, id] of rows) {
			const real = checkWorkflow(file, source, toolchain).join("\n").includes(ungatedLine(id));
			const cut = copy.checkWorkflow(file, source, toolchain).join("\n").includes(ungatedLine(id));
			expect([file, id, source.length, real, cut]).toEqual([file, id, source.length, true, false]);
		}
	});

	it("zizmor.yml's keys but its jobs, unheld, which lets each changed one through whole", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			"ungatedWorkflow !== undefined &&",
			"false &&",
		]);
		const file = ".github/workflows/zizmor.yml";
		const rows = zizmorKeyRows(read(file));
		expect(rows.length).toBe(6);
		for (const [what, source] of rows) {
			const real = checkWorkflow(file, source, toolchain).join("\n").includes(zizmorKeysLine);
			const cut = copy.checkWorkflow(file, source, toolchain);
			expect([what, source.length, real, cut]).toEqual([what, source.length, true, []]);
		}
	});

	it("zizmor.yml's keys but its jobs, compared only where the hold names one, which lets each added key through whole and still refuses the others", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			'!isDeepStrictEqual(without(workflow, "jobs"), ungatedWorkflow)',
			"Object.entries(ungatedWorkflow).some(([key, held]) => !isDeepStrictEqual(workflow[key], held))",
		]);
		const file = ".github/workflows/zizmor.yml";
		const rows = zizmorKeyRows(read(file));
		const added = rows.filter(([name]) => name.endsWith(" added"));
		expect(added.length).toBe(2);
		for (const [what, source] of added) {
			const real = checkWorkflow(file, source, toolchain).join("\n").includes(zizmorKeysLine);
			expect([what, real, copy.checkWorkflow(file, source, toolchain)]).toEqual([what, true, []]);
		}
		for (const [what, source] of rows.filter((row) => !added.includes(row))) {
			const cut = copy.checkWorkflow(file, source, toolchain).join("\n");
			expect([what, cut.includes(zizmorKeysLine)]).toEqual([what, true]);
		}
	});

	it.each([
		[
			"the workflow's env",
			[
				'\tif (\n\t\tObject.hasOwn(workflow, "env") &&',
				'\tif (\n\t\tgated.length > 0 &&\n\t\tObject.hasOwn(workflow, "env") &&',
			],
			"since each step of its jobs inherits it",
			5,
		],
		[
			"a job's env",
			[
				'\t\tif (\n\t\t\tObject.hasOwn(jobMap, "env") &&',
				'\t\tif (\n\t\t\tgatedJob &&\n\t\t\tObject.hasOwn(jobMap, "env") &&',
			],
			"must not set env, since each of its steps inherits it",
			6,
		],
		[
			"a step's env names",
			[
				"\t\t\t\t!isReviewed(job, step) &&\n\t\t\t\tObject.keys(asMap(step.env)).some((name) => !REVIEWED_STEP_ENV.has(name))",
				"\t\t\t\tgatedIds.has(job) &&\n\t\t\t\t!isReviewed(job, step) &&\n\t\t\t\tObject.keys(asMap(step.env)).some((name) => !REVIEWED_STEP_ENV.has(name))",
			],
			"step env may hold only names",
			5,
		],
		[
			"a job's container",
			[
				'if (Object.hasOwn(jobMap, "container")) {',
				'if (gatedJob && Object.hasOwn(jobMap, "container")) {',
			],
			"must not run in a container",
			1,
		],
		[
			"a job's keys",
			[
				"if (Object.keys(jobMap).some((key) => !JOB_KEYS.has(key))) {",
				"if (gatedIds.has(job) && Object.keys(jobMap).some((key) => !JOB_KEYS.has(key))) {",
			],
			"may hold only name, permissions",
			1,
		],
	] as const)(
		"%s, read only where a job runs the gate, which lets each such row of a job that runs no command through that rule",
		async (_, change, part, count) => {
			const copy = await copies.load<typeof import("./workflow-policy.ts")>(change);
			const rows = ungatedRows(read(".github/workflows/zizmor.yml")).filter(([, , , layer]) =>
				layer.includes(part),
			);
			expect(rows.length).toBe(count);
			for (const [file, source, id, layer] of rows) {
				const real = checkWorkflow(file, source, toolchain).join("\n").includes(layer);
				const cut = copy.checkWorkflow(file, source, toolchain).join("\n").includes(layer);
				expect([file, id, source.length, real, cut]).toEqual([
					file,
					id,
					source.length,
					true,
					false,
				]);
			}
		},
	);

	it("the reviewed container's hold, cut, which lets each other one through", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			"!isDeepStrictEqual(jobMap.container, container)",
			"false",
		]);
		const file = ".github/workflows/e2e.yml";
		const rows = containerRows(read(file).replaceAll("\r\n", "\n"));
		expect(rows.length).toBe(9);
		for (const [what, source] of rows) {
			const real = checkWorkflow(file, source, toolchain).join("\n").includes(containerLine);
			expect([what, real, copy.checkWorkflow(file, source, toolchain)]).toEqual([what, true, []]);
		}
	});

	it("each gated workflow's on, unheld, which lets each changed one through", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			"!isDeepStrictEqual(\n\t\t\tworkflow.on,",
			"false &&\n\t\t!isDeepStrictEqual(\n\t\t\tworkflow.on,",
		]);
		for (const [file, source] of onRows((file) => read(file))) {
			const real = checkWorkflow(file, source, toolchain).join("\n").includes(onLine);
			const cut = copy.checkWorkflow(file, source, toolchain).join("\n").includes(onLine);
			expect([file, source.length, real, cut]).toEqual([file, source.length, true, false]);
		}
	});

	it.each([
		[
			"dco, left out of the protected names",
			['\t\t\t["dco", ".github/workflows/dco.yml", "dco"],\n', ""],
			[0, 1, 2],
		],
		[
			"a job's id, unread for its protected names",
			[
				"[String(name), job].some((text) => text.toLowerCase().includes(protectedName))",
				"String(name).toLowerCase().includes(protectedName)",
			],
			[2],
		],
	] as const)("%s, which lets a job of that name through", async (_, change, flipped) => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>(change);
		for (const [index, source] of dcoJobs.entries()) {
			const file = ".github/workflows/x.yml";
			const real = checkWorkflow(file, source, toolchain).join("\n").includes(protectedLine);
			const cut = copy.checkWorkflow(file, source, toolchain).join("\n").includes(protectedLine);
			expect([index, real, cut]).toEqual([
				index,
				true,
				!(flipped as readonly number[]).includes(index),
			]);
		}
	});

	it("the protected names, read in their own case alone, which lets each name or id in another case through", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			"text.toLowerCase().includes(protectedName)",
			"text.includes(protectedName)",
		]);
		const rows = protectedCases((file) => read(file).replaceAll("\r\n", "\n"));
		expect(rows.length).toBe(7 + 3 + 3 + 7 * 3);
		for (const [file, source] of rows) {
			const real = checkWorkflow(file, source, toolchain).join("\n").includes(protectedLine);
			const cut = copy.checkWorkflow(file, source, toolchain).join("\n").includes(protectedLine);
			expect([file, source.length, real, cut]).toEqual([file, source.length, true, false]);
		}
		// The names in their own case stay refused there.
		for (const [index, source] of dcoJobs.entries()) {
			const found = copy.checkWorkflow(".github/workflows/x.yml", source, toolchain).join("\n");
			expect([index, found.includes(protectedLine)]).toEqual([index, true]);
		}
	});

	const asciiRule = "[String(name), job].some((text) => outsideAscii.test(text))";

	it("a letter outside ASCII in a gated workflow's job names and ids, unread, which lets each such name or id through the protected check too, and security.yml's renamed job through whole", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([asciiRule, "false"]);
		const rows = asciiRows(lf);
		expect(rows.length).toBe(3 * (1 + 7 + 7));
		for (const [file, id, source] of rows) {
			const real = checkWorkflow(file, source, toolchain).join("\n").includes(asciiLine(id));
			const cut = copy.checkWorkflow(file, source, toolchain).join("\n");
			expect([file, id, real, cut.includes(asciiLine(id)), cut.includes(protectedLine)]).toEqual([
				file,
				id,
				true,
				false,
				false,
			]);
		}
		for (const [file, id, source] of rows.filter(([, job]) => job === "approval-binding")) {
			expect([file, id, copy.checkWorkflow(file, source, toolchain)]).toEqual([file, id, []]);
		}
	});

	it.each([
		["name", "[job].some((text) => outsideAscii.test(text))", true],
		["id", "[String(name)].some((text) => outsideAscii.test(text))", false],
	] as const)(
		"a gated job's %s, unread for a letter outside ASCII, which lets each such one through and still refuses the others",
		async (_, change, readsId) => {
			const copy = await copies.load<typeof import("./workflow-policy.ts")>([asciiRule, change]);
			for (const [file, id, source] of asciiRows(lf)) {
				const byId = asciiTexts.includes(id);
				const cut = copy.checkWorkflow(file, source, toolchain).join("\n").includes(asciiLine(id));
				expect([file, id, cut]).toEqual([file, id, byId === readsId]);
			}
		},
	);

	it("rust-toolchain.toml's reviewed text, unheld, which lets another channel through", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			"export function checkRustToolchain(source: string): string[] {",
			"export function checkRustToolchain(source: string): string[] {\n\treturn [];",
		]);
		for (const [index, changed] of rustChanges(read("rust-toolchain.toml")).entries()) {
			expect([index, checkRustToolchain(changed).length, copy.checkRustToolchain(changed)]).toEqual(
				[index, 1, []],
			);
		}
	});

	it("the required job's name, unheld, which lets each literal or no name through", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			"\t\tname: requiredName,\n",
			"",
		]);
		const ci = read(ciFile);
		for (const [index, changed] of requiredNames(ci).entries()) {
			const real = checkWorkflow(ciFile, changed, toolchain).join("\n").includes(requiredLine);
			const cut = copy.checkWorkflow(ciFile, changed, toolchain).join("\n").includes(requiredLine);
			expect([index, real, cut]).toEqual([index, true, false]);
		}
	});

	it("setup-node's reviewed Node, cut, which lets each other form of each real step through it", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			'if (action === "actions/setup-node" && !isDeepStrictEqual(step.with, pinnedNode)) {',
			"if (false) {",
		]);
		const rows = nodeRows(read, files);
		expect(rows.length).toBe(nodeSteps(read, files) * 4);
		for (const [file, id, source] of rows) {
			const real = checkWorkflow(file, source, toolchain).join("\n").includes(nodeLine(id));
			const cut = copy.checkWorkflow(file, source, toolchain).join("\n").includes(nodeLine(id));
			expect([file, id, source.length, real, cut]).toEqual([file, id, source.length, true, false]);
		}
	});

	it(".node-version's reviewed Node, cut, which lets another one through", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			`source === \`\${reviewedNode}\\n\``,
			"true",
		]);
		expect(checkNodeVersion("24.1.0\n")).toHaveLength(1);
		expect(copy.checkNodeVersion("24.1.0\n")).toEqual([]);
	});

	it("the committed text, read from the working copy instead, which an encoding .gitattributes gives it changes", async () => {
		const readers = sourceCopies(["tools/ci-checks/test/committed.ts"]);
		const repo = encoded();
		try {
			const copy = await readers.load<typeof import("../test/committed.ts")>(
				[
					'import { spawnSync } from "node:child_process";',
					'import { spawnSync } from "node:child_process";\nimport { readFileSync } from "node:fs";',
				],
				[`git(root, ["show", \`HEAD:\${file}\`])`, `readFileSync(\`\${root}/\${file}\`, "utf8")`],
			);
			const line = "U+0085 is not a supported line break or space";
			const real = checkWorkflow(repo.file, committed(repo.dir, repo.file), toolchain).join("\n");
			const cut = checkWorkflow(repo.file, copy.committed(repo.dir, repo.file), toolchain).join(
				"\n",
			);
			expect([real.includes(line), cut.includes(line)]).toEqual([true, false]);
		} finally {
			repo.remove();
			readers.remove();
		}
	});

	it("the attributes' hold, cut, which lets each rule on a workflow through it", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			"export function checkGitattributes(file: string, source: string): string[] {",
			"export function checkGitattributes(file: string, source: string): string[] {\n\treturn [];",
		]);
		const text = read(".gitattributes");
		for (const line of workflowAttributes) {
			const changed = `${text}${line}\n`;
			expect([
				line,
				checkGitattributes(".gitattributes", changed).length,
				copy.checkGitattributes(".gitattributes", changed).length,
			]).toEqual([line, 1, 0]);
		}
		for (const file of [".github/.gitattributes", ".github/workflows/.gitattributes"]) {
			expect([
				file,
				checkGitattributes(file, "").length,
				copy.checkGitattributes(file, "").length,
			]).toEqual([file, 1, 0]);
		}
		const repo = encoded();
		try {
			const attributes = committed(repo.dir, ".gitattributes");
			expect([
				checkGitattributes(".gitattributes", attributes).length,
				copy.checkGitattributes(".gitattributes", attributes).length,
			]).toEqual([1, 0]);
		} finally {
			repo.remove();
		}
	});

	it(".github/pnpm-js's name read by its bytes alone, which lets a twin of it through", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			'caseFree(folder) === "pnpm-js"',
			'folder === "pnpm-js"',
		]);
		for (const twin of [".github/PNPM-JS", `.github/pnpm-j${longS}`]) {
			const file = `${twin}/package-lock.json`;
			expect([file, checkPnpmJsPaths([file]).length, copy.checkPnpmJsPaths([file]).length]).toEqual(
				[file, 1, 0],
			);
		}
	});

	it(".github's name read by its bytes alone in the pnpm-js hold, which lets a twin under another spelling of it through", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			'caseFree(top) === ".github"',
			'top === ".github"',
		]);
		for (const twin of [`.g${dotlessI}thub/pnpm-js`, `.GitHub/pnpm-j${longS}`]) {
			const file = `${twin}/package-lock.json`;
			expect([file, checkPnpmJsPaths([file]).length, copy.checkPnpmJsPaths([file]).length]).toEqual(
				[file, 1, 0],
			);
		}
	});

	it("the attributes' .github read in ASCII case alone, which lets one in a .github with a dotless i through", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			'caseFree(file.slice(0, file.indexOf("/"))) === ".github"',
			String.raw`/^\.github\//i.test(file)`,
		]);
		for (const file of [
			`.g${dotlessI}thub/.gitattributes`,
			`.G${dotlessI}THUB/workflows/.gitattributes`,
		]) {
			expect([
				file,
				checkGitattributes(file, "").length,
				copy.checkGitattributes(file, "").length,
			]).toEqual([file, 1, 0]);
		}
	});

	it("a .gitattributes name read in lower case alone, which leaves one with a long s unread at the root and in .github", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			'caseFree(file.slice(file.lastIndexOf("/") + 1))',
			'file.slice(file.lastIndexOf("/") + 1).toLowerCase()',
		]);
		for (const file of [`.gitattribute${longS}`, `.github/.gitattribute${longS}`]) {
			expect([file, gitattributesFile(file), copy.gitattributesFile(file)]).toEqual([
				file,
				true,
				false,
			]);
		}
	});

	it("a .gitattributes name read in lower case alone, which leaves one with a dotless i unread at the root and in .github", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			'caseFree(file.slice(file.lastIndexOf("/") + 1))',
			'file.slice(file.lastIndexOf("/") + 1).toLowerCase()',
		]);
		const dotless = ".gitattributes".replaceAll("i", dotlessI);
		for (const file of [dotless, `.github/${dotless}`]) {
			expect([file, gitattributesFile(file), copy.gitattributesFile(file)]).toEqual([
				file,
				true,
				false,
			]);
		}
	});

	it("U+FFFD in a workflow, unread, which then parses as a comment's text", async () => {
		const parsers = sourceCopies(["tools/ci-checks/src/yaml.ts"]);
		try {
			const copy = await parsers.load<typeof import("./yaml.ts")>([
				"if (replaced >= 0) {",
				"if (false) {",
			]);
			const changed = read(".github/workflows/ci.yml").replace(
				"# Every job runs",
				"# Every\uFFFDjob runs",
			);
			expect(() => parseYaml(changed)).toThrow("U+FFFD stands for bytes read in another encoding");
			expect(() => copy.parseYaml(changed)).not.toThrow();
		} finally {
			parsers.remove();
		}
	});

	it.each([
		["the workflow keys, unread", ["!WORKFLOW_KEYS.has(key)", "false"], ["Concurrency", "x"]],
		[
			"the workflow keys, read in any case",
			["!WORKFLOW_KEYS.has(key)", "!WORKFLOW_KEYS.has(key.toLowerCase())"],
			["Concurrency"],
		],
		[
			"a workflow's name and run-name, read as any value",
			['typeof workflow[key] !== "string"', "false"],
			["name", "run-name"],
		],
	] as const)(
		"%s, which lets each such row through it, with nothing else refusing it but a gated workflow's hold of its name and run-name",
		async (_, change, keys) => {
			const copy = await copies.load<typeof import("./workflow-policy.ts")>(change);
			const rows = topKeyRows((file) => read(file).replaceAll("\r\n", "\n")).filter(([, key]) =>
				(keys as readonly string[]).includes(key),
			);
			expect(rows.length).toBe(keys.length);
			for (const [file, key, source, line] of rows) {
				const real = checkWorkflow(file, source, toolchain);
				const cut = copy.checkWorkflow(file, source, toolchain);
				const beside = ["name", "run-name"].includes(key) ? [titleLine(key)] : [];
				expect([file, key, real.some((problem) => problem.includes(line))]).toEqual([
					file,
					key,
					true,
				]);
				expect([file, key, cut]).toEqual([
					file,
					key,
					real.filter((problem) => !problem.includes(line)),
				]);
				expect([
					file,
					key,
					cut.map((problem) => beside.some((held) => problem.includes(held))),
				]).toEqual([file, key, beside.map(() => true)]);
			}
		},
	);

	it("a gated workflow's name and run-name, unheld, which lets each changed one through whole", async () => {
		const copy = await copies.load<typeof import("./workflow-policy.ts")>([
			"!isDeepStrictEqual(workflow[key], reviewedTitles[file]?.[key])",
			"false",
		]);
		const rows = titleRows((file) => read(file).replaceAll("\r\n", "\n"));
		expect(rows.length).toBe(4);
		for (const [file, key, source] of rows) {
			const real = checkWorkflow(file, source, toolchain).join("\n").includes(titleLine(key));
			const cut = copy.checkWorkflow(file, source, toolchain);
			expect([file, key, source.length, real, cut]).toEqual([file, key, source.length, true, []]);
		}
	});

	// A copy of the reader with one change, which reads each row exactly as its reviewed workflow: its
	// value, and each scalar's place, value and comment, which is all the policy reads of a document.
	// The reader refuses each row with `refusal`, and the copy still refuses each of `others`.
	const lf = (file: string): string => read(file).replaceAll("\r\n", "\n");
	const asReviewed = async (
		change: readonly [string, string],
		rows: readonly (readonly [file: string, form: string, source: string])[],
		refusal: string,
		others: readonly (readonly [file: string, form: string, source: string])[] = [],
	): Promise<void> => {
		const parsers = sourceCopies(["tools/ci-checks/src/yaml.ts"]);
		try {
			const copy = await parsers.load<typeof import("./yaml.ts")>(change);
			const seen = (document: ReturnType<typeof parseYaml>) => ({
				value: document.value,
				scalars: document.scalars.map(({ path, value, comment }) => ({ path, value, comment })),
			});
			for (const [file, form, source] of rows) {
				expect(() => parseYaml(source), `${file} ${form}`).toThrow(refusal);
				expect([file, form, source.length, seen(copy.parseYaml(source))]).toEqual([
					file,
					form,
					source.length,
					seen(parseYaml(lf(file))),
				]);
			}
			for (const [file, form, source] of others) {
				expect(() => copy.parseYaml(source), `${file} ${form}`).toThrow(refusal);
			}
		} finally {
			parsers.remove();
		}
	};

	it("a literal block's line of blanks, read as empty again, which reads each row as its reviewed workflow", async () => {
		const rows = blankLineRows(lf);
		expect(rows.length).toBe(8);
		await asReviewed(["if (wide !== undefined) {", "if (false) {"], rows, blankLine);
	});

	it("a comment or a blank line skipped before its tab is read, which reads each row as its reviewed workflow", async () => {
		const rows = tabLedRows(lf);
		expect(rows.length).toBe(2);
		await asReviewed(
			[
				'if (raw.replace(/^ +/, "").startsWith("\\t")) fail(',
				'if (text !== "" && !text.startsWith("#") && raw.replace(/^ +/, "").startsWith("\\t")) fail(',
			],
			rows,
			tabLine,
		);
	});

	it.each([
		["a tab at its start alone", 'raw.startsWith("\\t")', "a space and a tab"],
		["a tab at its end alone", 'raw.endsWith("\\t")', "a tab and a space"],
	] as const)(
		"a literal block's line of blanks read for %s, which reads each row with a tab elsewhere as its reviewed workflow and still refuses the others",
		async (_, tab, form) => {
			const rows = blankLineRows(lf);
			const through = rows.filter(([, other]) => other === form);
			expect(through.length).toBe(1);
			await asReviewed(
				['raw.includes("\\t")', tab],
				through,
				blankLine,
				rows.filter(([, other]) => other !== form),
			);
		},
	);

	it("a literal block's line of blanks, read as empty one space past its indentation, which reads each such row as its reviewed workflow and still refuses the others", async () => {
		const rows = blankLineRows(lf);
		const onePast = rows.filter(([, form]) => form === "one past");
		expect(onePast.length).toBe(2);
		await asReviewed(
			["raw.length > column)", "raw.length > column + 1)"],
			onePast,
			blankLine,
			rows.filter(([, form]) => form !== "one past"),
		);
	});

	it("the hold, cut, which lets the option clusters through it", async () => {
		await letsHeld(hold, clusterRows(read(ciFile).replaceAll("\r\n", "\n")));
	});

	it.each([
		["the option cluster", [String.raw`\s-[A-Za-z]*[in]/;`, String.raw`\s-[in]/;`], "cluster"],
		[
			"the words before the option",
			[
				String.raw`(?:declare|typeset|local)(?![\w.-])[^\n;&|()]*?\s-`,
				String.raw`(?:declare|typeset|local)(?![\w.-])\s-`,
			],
			"words",
		],
	] as const)(
		"arithmetic, with %s cut, which lets its rows through that rule",
		async (_, change, part) => {
			const copy = await copies.load<typeof import("./workflow-policy.ts")>(change);
			const line = (id: string): string =>
				`${id} must not evaluate arithmetic after the reserved gate, but in a reviewed step`;
			const rows = clusterRows(read(ciFile).replaceAll("\r\n", "\n")).filter(
				(row) => row[3] === part,
			);
			expect(rows.length).toBe(27);
			for (const [file, source, id] of rows) {
				const real = checkWorkflow(file, source, toolchain).join("\n").includes(line(id));
				const cut = copy.checkWorkflow(file, source, toolchain).join("\n").includes(line(id));
				expect([file, id, source.length, real, cut]).toEqual([
					file,
					id,
					source.length,
					true,
					false,
				]);
			}
		},
	);

	it("the hold, cut, which lets BASH_CMDS's command word through every rule", async () => {
		const rows = commandTableRows(read(ciFile).replaceAll("\r\n", "\n"));
		await letsHeld(hold, rows);
		const copy = await copies.load<typeof import("./workflow-policy.ts")>(hold);
		// The on of another workflow, which no step's words reach, is held beside them, and so is the name
		// of a gated workflow, which GITHUB_WORKFLOW gives a step.
		const problemsOf = (file: string, source: string): string[] =>
			copy
				.checkWorkflow(file, source, toolchain)
				.filter((problem) => !problem.includes(onLine) && !problem.includes(titleLine("name")));
		for (const [file, source, id] of rows) {
			expect([file, id, source.length, problemsOf(file, source)]).toEqual([
				file,
				id,
				source.length,
				[],
			]);
		}
	});

	it.each([
		["the read list", 'GIT_READS.has(wordTo(at, wordsTo) ?? "") &&', "", "git checkout other"],
		[
			"the plain value test",
			"if (value === undefined || !plain.test(value)) return -1;",
			"if (value === undefined) return -1;",
			"git --work-tree $DIR status",
		],
		[
			"an @ in a plain word",
			"const PLAIN = /^[A-Za-z0-9_./:+=-]+$/;",
			"const PLAIN = /^[A-Za-z0-9_@./:+=-]+$/;",
			"git --work-tree @x status",
		],
		[
			"a comma in a plain word",
			"const PLAIN = /^[A-Za-z0-9_./:+=-]+$/;",
			"const PLAIN = /^[A-Za-z0-9_./:,+=-]+$/;",
			"git log -1 ,--output=tools/x.ts",
		],
		[
			"a separator in a plain word",
			"const PLAIN = /^[A-Za-z0-9_./:+=-]+$/;",
			"const PLAIN = /^[A-Za-z0-9_./:+=;&|()-]+$/;",
			"git log |tee package.json",
		],
		[
			"-c among the options",
			'["--work-tree", 1],',
			'["--work-tree", 1],\n\t["-c", 1],',
			"git -c diff.external=./x diff HEAD^ HEAD -- f",
		],
		[
			"-C among the options",
			'["--work-tree", 1],',
			'["-C", 1],\n\t["--work-tree", 1],',
			"git -C fakegit diff HEAD^ HEAD",
		],
		[
			"--git-dir among the options",
			'["--work-tree", 1],',
			'["--work-tree", 1],\n\t["--git-dir", 1],',
			"git --git-dir fakegit status",
		],
		[
			"--attr-source without its value",
			'["--attr-source", 1],',
			'["--attr-source", 0],',
			"git --attr-source diff checkout HEAD^ -- f",
		],
		[
			"--work-tree without its value",
			'["--work-tree", 1],',
			'["--work-tree", 0],',
			"git --work-tree diff checkout HEAD^ -- f",
		],
		[
			"--namespace without its value",
			'["--namespace", 1],',
			'["--namespace", 0],',
			"git --namespace diff checkout HEAD^ -- f",
		],
		[
			"--shallow-file without its value",
			'["--shallow-file", 1],',
			'["--shallow-file", 0],',
			"git --shallow-file diff checkout HEAD^ -- f",
		],
		[
			"its later words held to no set",
			"(PLAIN.test(word) || READ_FORMS.has(word)) && ",
			"",
			'git diff HEAD "$out"',
		],
		[
			"its later words held to that set alone",
			' && !word.startsWith("--ou");',
			";",
			"git diff --output=tools/x.ts",
		],
		[
			"the words up to its subcommand not compared on its line",
			"(blanks.ends[at] ?? 0) <= wordsTo &&",
			"",
			"git diff;--output=tools/x.ts",
		],
		[
			"the version test",
			'if (tool !== "git" || version !== undefined) return false;',
			'if (tool !== "git") return false;',
			"git@2.53 status",
		],
		[
			"the dashed names of its commands not read as git",
			String.raw`(git(?:-[\w.-]*)?|scalar|gh)`,
			"(git-lfs|git|scalar|gh)",
			"/usr/lib/git-core/git-checkout HEAD~1 -- package.json",
		],
		["scalar not read as git", "|scalar|gh)", "|gh)", "scalar register"],
		[
			"any path before its name read as a reviewed one",
			"\tif (!gitPath.test(path)) return false;\n",
			"",
			"./tools/x/git status",
		],
	] as const)("git after the gate, with %s", async (_, from, to, command) => {
		await lets(
			job(`- run: ${command}`),
			[from, to],
			"a must not change its working tree with git after the reserved gate",
		);
	});

	it("git after the gate, with its words cut at a separator, which cmd's ; isn't", async () => {
		await lets(
			job("- shell: cmd", "  run: git diff HEAD ; --output=tools/x.ts"),
			["const [wordsTo, lineTo] = [cut, end];", "const [wordsTo, lineTo] = [cut, cut];"],
			"a must not change its working tree with git after the reserved gate",
		);
	});

	it.each([
		["a step's env", ["- env:", "    GIT_DIR: fakegit", "  run: git status"]],
		["an assignment before git", ["- run: GIT_DIR=fakegit git status"]],
		[
			"PowerShell's env: drive",
			["- shell: pwsh", "  run: |", "    $env:GIT_DIR = 'fakegit'", "    git status"],
		],
	])("git after the gate, without its environment check: %s", async (_, lines) => {
		await lets(
			job(...lines),
			[
				"(step.env !== undefined || commands.some((command) => setsEnvironment.test(command)))",
				"false",
			],
			"a must not set an environment for git after the reserved gate",
		);
	});

	it("git after the gate in a working folder of its own, without its report", async () => {
		await lets(
			job("- working-directory: fakegit", "  run: git diff HEAD^ HEAD"),
			['step["working-directory"] !== undefined', "false"],
			"a must not run git in a working folder of its own after the reserved gate",
		);
	});

	// One read whose options' values are each git, so every git word in it holds the options after it.
	// A copy counts the steps over options: while each walk from a word is made once, twice the words
	// take about twice the steps; without that record each git word walks them all again, about four
	// times the steps. Steps, not time, so a busy machine can't change the outcome.
	it("git's options that many git words share, walked once for all of them, and again from each without the walk's record", async () => {
		const counted = [
			["const pastOption = (", "export let optionSteps = 0;\nconst pastOption = ("],
			[
				'\tconst [option = "", inline] = (word(at) ?? "").split(/=(.*)/s);',
				'\toptionSteps++;\n\tconst [option = "", inline] = (word(at) ?? "").split(/=(.*)/s);',
			],
		] as const;
		const unrecorded = ["if (ended !== -2) {", "if (false) {"] as const;
		const steps = async (words: number, cut?: readonly [string, string]): Promise<number> => {
			const copy = await copies.load<
				typeof import("./workflow-policy.ts") & { readonly optionSteps: number }
			>(...counted, cut);
			const line = `- run: git ${"--namespace git ".repeat(words)}log`;
			const found = copy.checkWorkflow("x.yml", job(line), toolchain).join("\n");
			expect(found).not.toContain(
				"a must not change its working tree with git after the reserved gate",
			);
			return copy.optionSteps;
		};
		const kept = [await steps(256), await steps(512)];
		const walked = [await steps(256, unrecorded), await steps(512, unrecorded)];
		expect([
			(kept[0] ?? 0) >= 256,
			(kept[1] ?? 0) / (kept[0] ?? 1) < 3,
			(walked[1] ?? 0) / (walked[0] ?? 1) > 3,
		]).toEqual([true, true, true]);
	});

	it.each([
		[
			"without its check",
			'commandsOf(command).some((part) => part.trim() !== "" && !gitFirst.test(part))',
			"false",
			["- run: |", "    read -r HOME < tools/home.txt", "    git status"],
		],
		[
			"with a line's parts after && not read",
			String.raw`text.split(/\n|(?<=\s)&&(?=\s|$)/)`,
			String.raw`text.split(/\n/)`,
			["- run: git status && cd fakegit && git diff HEAD^ HEAD"],
		],
		[
			"with any text before git's path",
			String.raw`(?:\/usr\/bin\/)?git`,
			String.raw`(?:\S*[/\\])*git`,
			["- run: |", `    cd\${IFS}fakegit;/usr/bin/git diff HEAD^ HEAD`],
		],
		[
			"with a plain path before git",
			String.raw`(?:\/usr\/bin\/)?git`,
			String.raw`(?:[\w.:-]*[/\\])*git`,
			["- run: ./tools/x/git status"],
		],
		[
			"with no word end after git",
			String.raw`["']?(?:\s|$)/i;`,
			"[\"']?/i;",
			["- run: |", "    gitfn() { cd fakegit; }", "    gitfn && git diff HEAD^ HEAD"],
		],
	])("git after the gate, alone in its step %s", async (_, from, to, lines) => {
		await lets(
			job(...lines),
			[from, to],
			"a must run nothing but git in a step that runs git after the reserved gate",
		);
	});

	// cmd's reading, from its first line.
	const cmdStart = "const cmdJoined = (text: string, blank: string): string => {";
	const cmdLines = (...lines: string[]): string =>
		job("- shell: cmd", "  run: |", ...lines.map((line) => `    ${line}`));
	it.each([
		[
			"read only as joined() reads it",
			'...shells.map((name) => ownRead(name, run, " ")),',
			"",
			job(
				"- shell: pwsh",
				"  run: |",
				"    git status \\",
				"    . ./tools/h.ps1",
				"    git status",
			),
		],
		[
			"read as pwsh alone with no shell on a runner that may be Windows",
			'["pwsh", "bash"]',
			'["pwsh"]',
			job("- run: |", "    git status `", "    cd fakegit", "    git diff HEAD^ HEAD `").replace(
				"runs-on: ubuntu-24.04",
				"runs-on: self-hosted",
			),
		],
		[
			"read as cmd going on to the next line at a caret in quotes",
			cmdStart,
			String.raw`${cmdStart}
	return text.replace(/\^\r?\n/g, blank);`,
			cmdLines('"git status ^', "cd fakegit", "git status"),
		],
		[
			"read as cmd going on to the next line at an escaped caret",
			cmdStart,
			String.raw`${cmdStart}
	return text.replace(/\^\r?\n/g, blank);`,
			cmdLines("git diff HEAD^^", "  cd fakegit", "git status"),
		],
		[
			"read as cmd going on at a caret alone on a line it went on to",
			cmdStart,
			String.raw`${cmdStart}
	return text.replace(/(?<=(?:^|\n)(?:[^"\r\n^]|\^[^\r\n]|"[^"\r\n]*")*)\^\r?\n/g, blank);`,
			cmdLines("git status ^", "^", "cd fakegit", "git status"),
		],
		[
			"read as cmd opening a quote at the first character of a line it went on to",
			cmdStart,
			String.raw`${cmdStart}
	return text.replace(/(?<=(?:^|\n)(?:[^"\r\n^]|\^[^\r\n]|"[^"\r\n]*")*)\^\r?\n/g, blank);`,
			cmdLines("^", '"git" status ^', "cd fakegit", "git status"),
		],
		[
			"read as cmd skipping an empty line after a line it goes on from",
			"const first = endAt(text, at) ?? text.charAt(at);",
			"while (endAt(text, at) !== undefined) at += endAt(text, at)?.length ?? 1;\n\t\t\tconst first = text.charAt(at);",
			cmdLines("^", "", '"git status ^', "cd fakegit", "git status"),
		],
		[
			"read as bash going on to the next line at an even run of backslashes",
			'} else if (char === "\\\\") {\n\t\t\tread += text.slice(at, at + 2);',
			'} else if (char === "\\\\" && false) {\n\t\t\tread += text.slice(at, at + 2);',
			job("- shell: bash", "  run: |", "    git status \\\\", "    cd fakegit"),
		],
		[
			"read as PowerShell going on to the next line at an even run of backticks",
			'} else if (char === "`") {\n\t\t\tread += text.slice(at, at + 2);',
			'} else if (char === "`" && false) {\n\t\t\tread += text.slice(at, at + 2);',
			job("- shell: pwsh", "  run: |", "    git status ``", "    cd fakegit").replace(
				"runs-on: ubuntu-24.04",
				"runs-on: windows-2025",
			),
		],
	] as const)("git after the gate, alone in its step, %s", async (_, from, to, source) => {
		await lets(
			source,
			[from, to],
			"a must run nothing but git in a step that runs git after the reserved gate",
		);
	});

	it("REM in a cmd step after the gate, without its report, which lets git run on the lines after it", async () => {
		const source = job(
			"- shell: cmd",
			"  run: |",
			"    REM x y^",
			"    g^",
			"    it checkout main -- .",
		).replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
		const unread = ["commands.some(holdsRem)", "false"] as const;
		expect(await found(source)).toContain(
			"a must not run REM in a cmd step after the reserved gate",
		);
		expect(await beside(source, unread)).toBe("");
	});

	it("REM built by cmd's expansions in a cmd step after the gate, read without them", async () => {
		const source = job(
			"- shell: cmd",
			"  run: |",
			"    r%DYQX%em x y^",
			"    g^",
			"    it checkout main -- .",
		).replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
		await lets(
			source,
			[
				'return remWord.test(spelt) || remWord.test(spelt.replace(cmdPercent, ""));',
				"return remWord.test(spelt);",
			],
			"a must not run REM in a cmd step after the reserved gate",
		);
	});

	it("a later step's environment set after the gate, without its report", async () => {
		await lets(
			job("- run: |", '    echo "GIT_DIR=fakegit" >> "$GITHUB_ENV"', "- run: git status"),
			["commands.some((command) => runnerFiles.test(command))", "false"],
			"a must not set a later step's environment or PATH after the reserved gate",
		);
	});

	const named = "const filesNamed = namesGithubFiles(step) || inheritedFiles;";
	const written = ["- run: |", '    echo "GIT_DIR=fakegit" >> "$F"', "- run: git status"];
	it.each([
		[
			"without the github context's env and path",
			[named, "const filesNamed = false;"],
			job("- env:", `    F: \${{ github.env }}`, ...written),
		],
		[
			"with the runner's folder named by an env value left unread",
			["values.some((value) => runnerFiles.test(value))", "false"],
			job(
				"- env:",
				`    D: \${{ runner.temp }}/_runner_file_commands`,
				"  run: |",
				'    for f in "$D"/*; do echo "GIT_DIR=fakegit" >> "$f"; done',
				"- run: git status",
			),
		],
		[
			"with the job's env left unread",
			[named, "const filesNamed = namesGithubFiles(step);"],
			job(...written).replace(
				"    runs-on: ubuntu-24.04\n",
				`    runs-on: ubuntu-24.04\n    env:\n      F: \${{ github.env }}\n`,
			),
		],
		[
			"without the runner's folder for them",
			["|_runner_file_commands|", "|"],
			job(
				"- run: |",
				'    for f in "$RUNNER_TEMP"/_runner_file_commands/*; do echo "GIT_DIR=fakegit" >> "$f"; done',
				"- run: git status",
			),
		],
		[
			"without the env file's prefix",
			["(?:set_env|add_path)_", "(?:add_path)_"],
			job(
				"- run: |",
				'    for f in "$RUNNER_TEMP"/*/set_env_*; do echo "GIT_DIR=fakegit" >> "$f"; done',
				"- run: git status",
			),
		],
		[
			"without the path file's prefix",
			["(?:set_env|add_path)_", "(?:set_env)_"],
			job(
				"- run: |",
				'    for f in "$RUNNER_TEMP"/*/add_path_*; do echo "$PWD/tools/bin" >> "$f"; done',
				"- run: git status",
			),
		],
	] as const)("a later step's environment set after the gate, %s", async (_, change, source) => {
		await lets(
			source,
			change,
			"a must not set a later step's environment or PATH after the reserved gate",
		);
	});

	it.each([
		[
			"pnpm's settings set after the gate, without their report",
			"if (commands.some((command) => settingNames.test(command))) {",
			job("- run: |", "    export TURBO_ENV_MODE=loose", "    node tools/verify/turbo.ts run test"),
			"a must not set pnpm's or npm's settings, turbo's env mode or its root turbo.json",
		],
		[
			"turbo's env mode given after the gate, without its report",
			"if (commands.some((command) => turboOptions.test(command))) {",
			job("- run: node tools/verify/turbo.ts run test --env-mode=loose"),
			"a must not give turbo --env-mode or --root-turbo-json",
		],
		[
			"a path the shell builds over the runner's temp folder after the gate, without its report",
			"if ([...commands, ...values].some(tempPath)) {",
			job(
				"- run: |",
				'    for f in "$RUNNER_TEMP"/*/*; do echo "GIT_DIR=fakegit" >> "$f"; done',
				"- run: git status",
			),
			"a must not build a name or a path over the runner's temp folder",
		],
	] as const)("%s", async (_, from, source, line) => {
		await lets(source, [from, "if (false) {"], line);
	});

	const reviewedEnv = "const REVIEWED_STEP_ENV = new Set([";
	const envLine =
		"a's step env may hold only names the reviewed workflows give a step, none of which has a program load a file or take its settings";
	it.each([
		[
			"pnpm's global pnpmfile",
			['"PNPM_CONFIG_GLOBAL_PNPMFILE"'],
			["    PNPM_CONFIG_GLOBAL_PNPMFILE: x.cjs"],
		],
		["bash's functions", ['"BASH_FUNC_pnpm%%"'], ['    "BASH_FUNC_pnpm%%": "() { :; }"']],
		["bash's trace", ['"SHELLOPTS"', '"PS4"'], ["    SHELLOPTS: xtrace", "    PS4: x"]],
		["PATH", ['"PATH"'], ["    PATH: tools/bin"]],
		["the config folder", ['"XDG_CONFIG_HOME"'], ["    XDG_CONFIG_HOME: tools"]],
	] as const)("a step's env, with %s among the reviewed names", async (_, names, env) => {
		await lets(
			job("- env:", ...env, "  run: node tools/x.ts"),
			[reviewedEnv, `${reviewedEnv}\n\t${names.join(",\n\t")},`],
			envLine,
		);
	});

	it("a step's env, without the reviewed names", async () => {
		await lets(
			job("- env:", "    PATH: tools/bin", "  run: node tools/x.ts"),
			["Object.keys(asMap(step.env)).some((name) => !REVIEWED_STEP_ENV.has(name))", "false"],
			envLine,
		);
	});

	const saved = (action: string): string => `a's ${action} may save a cache only on main's runs`;
	it.each([
		[
			"actions/cache",
			'usesName(step) === "actions/cache" ||',
			"false ||",
			[`- uses: ${pin("actions/cache")}`, "  with:", "    path: x", "    key: k"],
		],
		[
			"actions/cache/save",
			'(usesName(step) === "actions/cache/save" && !savesOnMain(step.if)) ||',
			"",
			[`- uses: ${pinAt("actions/cache", "/save")}`, "  with:", "    path: x", "    key: k"],
		],
		[
			"actions/cache/save",
			"!topLevelOr(condition.slice(onMain.length + 4))",
			"true",
			[
				`- uses: ${pinAt("actions/cache", "/save")}`,
				"  if: github.ref == 'refs/heads/main' && false || true",
				"  with:",
				"    path: x",
				"    key: k",
			],
		],
		[
			"Swatinem/rust-cache",
			'(action === "Swatinem/rust-cache" && inputs["save-if"] !== onMainValue) ||',
			"",
			[
				"- run: node tools/verify/gate.ts",
				`- uses: ${pin("Swatinem/rust-cache")}`,
				"  with:",
				"    workspaces: crates",
			],
		],
		[
			"pnpm/action-setup",
			'key.toLowerCase() === "cache" && value !== false && value !== onMainValue,',
			"false,",
			[
				"- run: node tools/verify/gate.ts",
				"- run: node tools/verify/preinstall.ts",
				`- uses: ${pin("pnpm/action-setup")}`,
				"  with:",
				"    cache: true",
			],
		],
	] as const)(
		"a cache saved on a pull request's run, by %s, without its report",
		async (action, from, to, lines) => {
			await lets(workflow(pr, [...checkout, ...lines]), [from, to], saved(action));
		},
	);

	it("a Windows short name after the gate, without its report", async () => {
		await lets(
			job("- run: node .yarn/releases/YARN-4~1.CJS install"),
			["if (commands.some((command) => /~\\d/.test(command))) {", "if (false) {"],
			"a must not name a file by a short name after the reserved gate",
		);
	});

	it("pnpm's settings in a step's env, without their report", async () => {
		await lets(
			job(
				"- run: node tools/verify/preinstall.ts",
				"- env:",
				"    pnpm_config_node_linker: hoisted",
				"  run: pnpm build",
			),
			["Object.keys(asMap(step.env)).some((name) => /^(?:pnpm|npm)_config_/i.test(name))", "false"],
			"a's step that names a package manager may not set pnpm_config_* or npm_config_* in its env",
		);
	});

	it("gh after the gate, without its report", async () => {
		await lets(
			job("- run: gh pr checkout 999999"),
			['if (words.some((word) => word.tool === "gh")) {', "if (false) {"],
			"a must not run gh after the reserved gate: no gh subcommand is reviewed",
		);
	});

	it("gh after the gate, without the dots Windows drops at a name's end", async () => {
		const source = job(
			"- shell: powershell",
			"  run: |",
			String.raw`    & 'C:\Program Files\GitHub CLI\gh.exe.' pr checkout 999999`,
		).replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
		await lets(
			source,
			["(?:[. ]*(?=[\"'`])|\\.*)", ""],
			"a must not run gh after the reserved gate: no gh subcommand is reviewed",
		);
	});

	it("gh after the gate, unquoted, without the dots Windows drops at a name's end", async () => {
		const source = job(
			"- shell: pwsh",
			"  run: |",
			String.raw`    C:\tools\gh.exe. pr checkout 999999`,
		).replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
		await lets(
			source,
			["(?:[. ]*(?=[\"'`])|\\.*)(?:@", "(?:[. ]*(?=[\"'`]))?(?:@"],
			"a must not run gh after the reserved gate: no gh subcommand is reviewed",
		);
	});

	const census =
		"install commands must be exactly pnpm install --frozen-lockfile, or the reviewed Intel macOS pnpm step";
	// Two git reads with a line between them that a backslash joins to the first in bash alone, so
	// only the reading as pwsh, where the runner may be Windows, finds it a command of its own.
	const hidden = (runner: string): string =>
		job(
			"- run: |",
			"    git status \\",
			"    Set-Location tools/fakegit",
			"    git status",
		).replace("runs-on: ubuntu-24.04", `runs-on: ${runner}`);
	const alone = "a must run nothing but git in a step that runs git after the reserved gate";

	it.each([
		[
			"with a label that names no system read as Linux",
			"!hostedPosix.test(label)",
			String.raw`/windows|\$\{\{/i.test(label)`,
			hidden("[self-hosted, x64]"),
			alone,
		],
		[
			"with a runs-on item that isn't a label read as its text",
			'typeof label !== "string" ||',
			"",
			hidden("\n      -\n        - ubuntu-24.04"),
			alone,
		],
		[
			"with any name after ubuntu- read as Linux",
			String.raw`ubuntu-(?:latest|\d+\.\d+(?:-arm)?)`,
			String.raw`ubuntu-[\w.-]+`,
			hidden("ubuntu-build"),
			alone,
		],
		[
			"with a Linux label that names windows read as its prefix says",
			String.raw`ubuntu-(?:latest|\d+\.\d+(?:-arm)?)`,
			String.raw`ubuntu-[\w.-]+`,
			hidden("ubuntu-windows-2025"),
			alone,
		],
		[
			"with any name after macos- read as macOS",
			String.raw`macos-(?:latest|\d+)(?:`,
			String.raw`macos-[\w.-]+(?:`,
			hidden("macos-win"),
			alone,
		],
		[
			"with a label read by its prefix alone",
			String.raw`/^(?:ubuntu-(?:latest|\d+\.\d+(?:-arm)?)|macos-(?:latest|\d+)(?:-(?:large|xlarge))?|macos-\d+-intel)$/i;`,
			"/^(?:ubuntu|macos)-/i;",
			hidden(`ubuntu-\${{ matrix.v }}`),
			alone,
		],
		[
			"with a label read as Linux by its start, whatever follows the name",
			String.raw`|macos-\d+-intel)$/i`,
			String.raw`|macos-\d+-intel)/i`,
			hidden(`ubuntu-24.04-\${{ matrix.arch }}`),
			alone,
		],
		[
			"with a label read as Linux by its end, whatever comes before the name",
			"/^(?:ubuntu-",
			"/(?:ubuntu-",
			hidden("self-hosted-ubuntu-24.04"),
			alone,
		],
		[
			"without the shell report",
			"step.shell !== undefined &&",
			"false &&",
			job(`- shell: pwsh.exe -command ". '{0}'"`, "  run: node tools/x.ts"),
			"a's step shell must be bash, sh, pwsh, powershell or cmd, exactly",
		],
	] as const)("shells, %s", async (_, from, to, source, line) => {
		await lets(source, [from, to], line);
	});

	// After the pre-install check, one step that runs these lines.
	const checked = (...lines: string[]): string =>
		job("- run: node tools/verify/preinstall.ts", ...lines);

	it.each([
		[
			"without the subcommand list",
			'if (at < 0 || !(PNPM_SUBCOMMANDS.has(words[at] ?? "") || colonScript.test(words[at] ?? ""))) {',
			"if (at < 0) {",
			checked("- run: pnpm update"),
		],
		[
			"reading only the first tool word of a command",
			"for (const match of text.matchAll(toolAt)) {",
			"for (const match of [...text.matchAll(toolAt)].slice(0, 1)) {",
			checked("- run: pnpm exec pnpm install --no-frozen-lockfile"),
		],
		[
			"with pnpm by any path",
			` || !/^["']?$/.test(path)) return false;`,
			") return false;",
			checked("- run: ./node_modules/.bin/pnpm verify"),
		],
		[
			"with pnpm at any version",
			'if (tool !== "pnpm" || version !== undefined ||',
			'if (tool !== "pnpm" ||',
			checked("- run: pnpm@11 --version"),
		],
		[
			"without the step's shell",
			'typeof step.shell === "string" ? step.shell : "",',
			"",
			checked("- shell: bun {0}", "  run: x.ts"),
		],
		[
			"without pnpm's other names",
			"(pnpm|pnpx|pnx?|npm|",
			"(pnpm|pnpx|npm|",
			checked("- run: pn install --no-frozen-lockfile"),
		],
		[
			"reading pnpm's words only up to run",
			'return words[at] !== "run" || (PLAIN.test(script) && !script.startsWith("-"));',
			"return true;",
			checked("- run: pnpm run --config.node-linker=hoisted build"),
		],
		[
			"with run's script read only for a leading dash",
			'return words[at] !== "run" || (PLAIN.test(script) && !script.startsWith("-"));',
			'return words[at] !== "run" || !script.startsWith("-");',
			checked('- run: pnpm run "$X" build'),
		],
		[
			"without pnpm's other names, which pnx runs dlx by",
			"(pnpm|pnpx|pnx?|npm|",
			"(pnpm|pnpx|npm|",
			checked("- run: pnx cowsay"),
		],
		[
			"with --dir among pnpm's options",
			'["--filter", 1],',
			'["--filter", 1],\n\t["--dir", 1],',
			checked("- run: pnpm --dir tools/x verify"),
		],
		[
			"with -w among pnpm's options",
			'["--fail-if-no-match", 0],',
			'["--fail-if-no-match", 0],\n\t["-w", 0],',
			checked("- run: pnpm -w exec tsc"),
		],
		[
			"with env among pnpm's subcommands",
			'new Set(["verify", "build", "fetch-node", "exec", "run"]);',
			'new Set(["verify", "build", "fetch-node", "exec", "run", "env"]);',
			checked("- run: pnpm env use --global 20"),
		],
		[
			"with self-update among pnpm's subcommands",
			'new Set(["verify", "build", "fetch-node", "exec", "run"]);',
			'new Set(["verify", "build", "fetch-node", "exec", "run", "self-update"]);',
			checked("- run: pnpm self-update 9"),
		],
	] as const)("package managers, %s", async (_, from, to, source) => {
		await lets(source, [from, to], census);
	});

	it("reviewed steps, with none listed: the real spikes.yml is read as unreviewed", async () => {
		const file = ".github/workflows/spikes.yml";
		const spikes = read(file).replaceAll("\r\n", "\n");
		expect(await found(spikes, undefined, file)).toBe("");
		const none = [
			"reviewedSteps(job).some((pinned) => isDeepStrictEqual(unnamed(step), pinned));",
			"false;",
		] as const;
		expect(await found(spikes, none, file)).toContain(census);
	});

	it.each([
		[
			"cache inputs, with every form passed",
			"const cacheInputs = (step: YamlMap, file: string, job: string): boolean => {",
			"const cacheInputs = (step: YamlMap, file: string, job: string): boolean => {\n\treturn true;",
			checked(
				`- uses: ${pin("actions/cache")}`,
				"  with:",
				"    path: node_modules",
				"    key: k",
				"    restore-keys: k",
				"- run: pnpm install --frozen-lockfile",
			),
			"a's actions/cache may restore or download only into its reviewed paths",
		],
		[
			"setup-java's inputs, with every one taken",
			'(!isDeepStrictEqual(step.with, toolchainForm) || Object.hasOwn(step, "env"))',
			'Object.hasOwn(step, "env")',
			job(
				`- uses: ${pin("actions/setup-java")}`,
				"  with:",
				"    distribution: jdkfile",
				"    jdkFile: tools/x/jdk.tar.gz",
				"    java-version: '21'",
				"- run: git status",
			),
			"a's actions/setup-java may set only its reviewed inputs, with no env",
		],
		[
			"setup-android's env, taken",
			'(!isDeepStrictEqual(step.with, toolchainForm) || Object.hasOwn(step, "env"))',
			"!isDeepStrictEqual(step.with, toolchainForm)",
			job(
				`- uses: ${pin("android-actions/setup-android")}`,
				"  env:",
				"    SPIKE: s10",
				"  with:",
				"    accept-android-sdk-licenses: true",
				`    packages: \${{ matrix.androidPackages }}`,
				"- run: git status",
			),
			"a's android-actions/setup-android may set only its reviewed inputs, with no env",
		],
		[
			"rust-cache workspaces, with ci.yml's read in every workflow",
			'file === ".github/workflows/ci.yml"\n\t\t? ["crates"',
			'true\n\t\t? ["crates"',
			job(`- uses: ${pin("Swatinem/rust-cache")}`, "  with:", "    workspaces: crates"),
			"a's Swatinem/rust-cache may restore or download only into its reviewed paths",
		],
		[
			"check if, with every condition read as job-wide",
			"const checkIf = (condition: Yaml | undefined): boolean => {",
			"const checkIf = (condition: Yaml | undefined): boolean => {\n\treturn true;",
			job(
				"- if: steps.tree.outputs.cache-hit == 'true'",
				"  run: node tools/verify/preinstall.ts",
				"- if: steps.tree.outputs.cache-hit == 'true'",
				"  run: pnpm install --frozen-lockfile",
			),
			"a's pre-install check may set only its name, run and its install's if, which reads only job-wide values",
		],
		[
			"the start rule's check if, unread",
			"(checkIf(check.if) || !onSuccessOnly(check.if))",
			"true",
			job(
				"- if: steps.tree.outputs.cache-hit == 'true'",
				"  run: node tools/verify/preinstall.ts",
				`- uses: ${pin("pnpm/action-setup")}`,
				"  if: steps.tree.outputs.cache-hit == 'true'",
			),
			"a's pre-install check before pnpm/action-setup must run whenever it does, with no if or the same if, which reads only job-wide values",
		],
	] as const)("%s", async (_, from, to, source, line) => {
		await lets(source, [from, to], line);
	});

	// rust-cache with the workspaces spikes.yml's matrix names, in spikes.yml's first job or another
	// workflow's.
	const matrixRust = [
		`- uses: ${pin("Swatinem/rust-cache")}`,
		"  with:",
		`    key: \${{ matrix.rustKey }}`,
		`    workspaces: \${{ matrix.rustWorkspaces }}`,
	];
	const spikesGate = "        run: node tools/verify/gate.ts\n";
	it.each([
		[
			"read in any of spikes.yml's jobs",
			'file === ".github/workflows/spikes.yml"',
			".github/workflows/spikes.yml",
			"plan's",
		],
		["read in every workflow", "true", "x.yml", "a's"],
	] as const)("rust-cache's matrix workspaces, %s", async (_, to, file, id) => {
		const spikes = read(".github/workflows/spikes.yml").replaceAll("\r\n", "\n");
		const source =
			file === "x.yml"
				? job(...matrixRust)
				: spikes.replace(
						spikesGate,
						spikesGate + matrixRust.map((line) => `      ${line}\n`).join(""),
					);
		await lets(
			source,
			['file === ".github/workflows/spikes.yml" && job === "run"', to],
			`${id} Swatinem/rust-cache may restore or download only into its reviewed paths`,
			file,
		);
	});

	it("spikes.yml's run job, with its matrix unpinned", async () => {
		const file = ".github/workflows/spikes.yml";
		const spikes = read(file).replaceAll("\r\n", "\n");
		const literal = spikes.replace(
			`      matrix: \${{ fromJSON(needs.plan.outputs.matrix) }}\n`,
			"      matrix:\n        include:\n          - spike: s01\n            rustWorkspaces: '. -> node_modules'\n",
		);
		await lets(
			literal,
			[
				'if (run.needs !== "plan" || !isDeepStrictEqual(run.strategy, spikesRunStrategy)) {',
				"if (false) {",
			],
			"must preserve the run job's matrix from its pinned plan",
			file,
		);
	});

	it("reviewed steps, with none listed: the real ci.yml's browser caches are read as unreviewed", async () => {
		const file = ".github/workflows/ci.yml";
		const ci = read(file).replaceAll("\r\n", "\n");
		expect(await found(ci, undefined, file)).toBe("");
		const none = [
			"reviewedSteps(job).some((pinned) => isDeepStrictEqual(unnamed(step), pinned));",
			"false;",
		] as const;
		const unreviewed = await found(ci, none, file);
		for (const id of ["spike-run", "heavy"]) {
			for (const sub of ["restore", "save"]) {
				expect(unreviewed, id).toContain(
					`${id}'s actions/cache/${sub} may restore or download only into its reviewed paths`,
				);
			}
		}
	});

	it.each([
		[
			"read without its place in the job",
			'for (const job of ["spike-run", "heavy", "full"]) {',
			'for (const job of ["spike-run", "heavy"]) {',
			true,
		],
		["beside steps the heavy job doesn't pin", 'job !== "full" ||', "true ||", false],
	] as const)("the full job's browser cache, %s", async (_, from, to, early) => {
		const file = ".github/workflows/ci.yml";
		const ci = read(file).replaceAll("\r\n", "\n");
		const [, cache = "", install = ""] = heavyBrowserSteps(ci);
		// The first `before` after the full job's start, with `after` in its place.
		const inFull = (source: string, before: string, after: string): string => {
			const index = source.indexOf(before, source.indexOf("\n  full:\n"));
			expect(index).toBeGreaterThan(0);
			return source.slice(0, index) + after + source.slice(index + before.length);
		};
		// An unpinned step naming the cache's path: before the pre-install check, with the cache
		// restored right before the install, or after the build, with the cache and its install.
		const check = "      - name: Pre-install script check\n";
		const installs = "      - run: pnpm install --frozen-lockfile\n";
		const build = "      - run: pnpm build\n";
		const source = early
			? inFull(inFull(ci, check, unpinnedSetup + check), installs, cache + installs)
			: inFull(ci, build, build + unpinnedSetup + cache + install);
		await lets(source, [from, to], "must preserve the selected browser cache between its", file);
	});

	const forms = new Map(
		unreadForms("node tools/verify/gate.ts").map(([what, source, line]) => [
			what,
			[source, line] as const,
		]),
	);
	it.each([
		[
			"with as an expression",
			'for (const key of ["with", "env"]) {',
			'for (const key of ["env"]) {',
		],
		[
			"env as an expression",
			'for (const key of ["with", "env"]) {',
			'for (const key of ["with"]) {',
		],
		[
			"an insert key",
			"} else if (Object.keys(asMap(value)).some((name) =>",
			"} else if (false && Object.keys(asMap(value)).some((name) =>",
		],
		["a step NODE_OPTIONS", 'const preloadEnv = ["NODE_OPTIONS", ', "const preloadEnv = ["],
		[
			"another pnpm version",
			'const pnpmSetupInputs = ["cache"];',
			'const pnpmSetupInputs = ["cache", "version"];',
		],
		["setup-node after the gate", 'if (actionOf(step) === "actions/setup-node") {', "if (false) {"],
		[
			"a step key Run",
			"if (Object.keys(step).some((key) => !STEP_KEYS.has(key))) {",
			"if (false) {",
		],
		["a job services", '\t"container",\n]);', '\t"container",\n\t"services",\n]);'],
		["a job with uses", 'if (Object.hasOwn(jobMap, "uses")) {', "if (false) {"],
	] as const)("step and job forms, %s, with its rule removed", async (what, from, to) => {
		const [source = "", line = ""] = forms.get(what) ?? [];
		await lets(source, [from, to], line);
	});

	// A name that bash's continuation splits, which bash reads as one word.
	const splitName = (head: string, tail: string): string =>
		job("- run: node tools/verify/preinstall.ts", "- run: |", `    ${head}\\`, `    ${tail}`);

	// bash's and sh's comment, which ends at its line's end.
	const bashComment = '} else if (char === "#" && /^$|[\\s;&|()<>`]/.test(last)) {';
	// cmd's own reading of a caret it drops, left out of the readings that drop one.
	const cmdDropped = [
		'return [text.replace(mark, ""), ownRead(shell, text, ""), ...flat];',
		'return shell === "cmd" ? [text.replace(mark, "")] : [text.replace(mark, ""), ownRead(shell, text, ""), ...flat];',
	] as const;
	// bash's and sh's reading with every quote read as text.
	const flatRead = 'const flat = shell === "cmd" ? [] : [posixRead(text, "", false)];';
	it.each([
		[
			"git after the gate, with no reading that drops a continuation",
			"...shells.flatMap((name) => droppedBy(name, run)),",
			"",
			splitName("g", "it checkout HEAD~1 -- package.json"),
			"a must not change its working tree with git after the reserved gate",
		],
		[
			"git after the gate, read without cmd's own reading of a caret it drops",
			...cmdDropped,
			job("- shell: cmd", "  run: |", '    "x^', "    g^", "    it checkout HEAD~1 -- ."),
			"a must not change its working tree with git after the reserved gate",
		],
		[
			"the install census, reading the step as joined() reads it alone",
			"...droppedForms(run),",
			"",
			splitName("pnp", "m add left-pad"),
			census,
		],
		[
			"the install census, read without cmd's own reading of a caret it drops",
			...cmdDropped,
			job(
				"- run: node tools/verify/preinstall.ts",
				"- shell: cmd",
				"  run: |",
				'    "x^',
				"    pnp^",
				"    m add left-pad",
			),
			census,
		],
		[
			"a package manager's start, read with every continuation kept",
			"[text, ...droppedForms(text)]",
			"[text]",
			job("- run: |", "    pnp\\", "    x tsx x.ts"),
			"a must run node tools/verify/preinstall.ts before a command that names a package manager",
		],
		[
			"git after the gate, with a comment's backslash read as going on",
			bashComment,
			"} else if (false) {",
			job("- run: |", "    # keep the tree\\", "    g\\", "    it checkout HEAD~1 -- ."),
			"a must not change its working tree with git after the reserved gate",
		],
		[
			"the install census, with a comment's backslash read as going on",
			bashComment,
			"} else if (false) {",
			job(
				"- run: node tools/verify/preinstall.ts",
				"- shell: sh",
				"  run: |",
				"    # x y\\",
				"    pnp\\",
				"    m add left-pad",
			),
			census,
		],
		[
			"git after the gate, read without the names its quotes and escapes spell",
			"...new Set([...forms, ...forms.map(spelled)]),",
			"...new Set(forms),",
			job("- run: g\\it checkout HEAD~1 -- ."),
			"a must not change its working tree with git after the reserved gate",
		],
		[
			"the install census, read without the names its quotes and escapes spell",
			"...new Set([...forms, ...forms.map(spelled)]),",
			"...new Set(forms),",
			job("- run: node tools/verify/preinstall.ts", "- run: p'n'pm add left-pad"),
			census,
		],
		[
			"a command by a name the shell builds, without its report",
			"commandWords(step, definition, asMap(doc.value)).some(builtName)",
			"false",
			job("- run: /usr/bin/g[i]t checkout HEAD~1 -- ."),
			"a must not run a command by a name the shell builds after the reserved gate",
		],
		[
			"a command by a name the shell builds, read as bash going on at an even run of backslashes",
			'} else if (char === "\\\\") {\n\t\t\tread += text.slice(at, at + 2);',
			'} else if (char === "\\\\" && false) {\n\t\t\tread += text.slice(at, at + 2);',
			job("- run: |", "    echo x\\\\", "    $X --version"),
			"a must not run a command by a name the shell builds after the reserved gate",
		],
		[
			"git after the gate, with double quotes read flat around a comment in a $( )",
			flatRead,
			"const flat: string[] = [];",
			job("- run: |", '    echo "$(true #x\\', "    g\\", '    it checkout HEAD~1 -- .)"'),
			"a must not change its working tree with git after the reserved gate",
		],
		[
			"the install census, with double quotes read flat around a comment in a $( )",
			flatRead,
			"const flat: string[] = [];",
			job(
				"- run: node tools/verify/preinstall.ts",
				"- shell: sh",
				"  run: |",
				'    echo "$(true #x\\',
				"    pnp\\",
				'    m add left-pad)"',
			),
			census,
		],
		[
			"a command by a name the shell builds, with double quotes read flat around a comment in a $( )",
			'[...posixCommands(posixRead(run, "")), ...posixCommands(posixRead(run, "", false))]',
			'posixCommands(posixRead(run, ""))',
			job("- run: |", '    echo "$(true #x\\', '    $X --version)"'),
			"a must not run a command by a name the shell builds after the reserved gate",
		],
	] as const)("a name split by a continuation, %s", async (_, from, to, source, line) => {
		await lets(source, [from, to], line);
	});

	const builtLine = "a must not run a command by a name the shell builds after the reserved gate";
	it.each([
		[
			"with no case's patterns read, so a pattern's ) ends it",
			["cases.push(true);", ""],
			['echo "$(case k in k) g$(true)it checkout main -- . ;; esac)"'],
		],
		[
			"with an extglob's ( ) in a case's pattern left uncounted",
			['if (each === "(") open++;', ""],
			["shopt -s extglob", 'echo "$(case k in @(k|j)) g$(true)it checkout main -- . ;; esac)"'],
		],
		[
			"with every $(( read as arithmetic",
			['(text.startsWith("$((", i) && arithmetic(i + 1))', 'text.startsWith("$((", i)'],
			['echo "$((true); g$(true)it checkout main -- .)"'],
		],
		[
			"with every (( read as arithmetic",
			[
				'if (text.charAt(at + 1) === "(" && arithmetic(at)) {',
				'if (text.charAt(at + 1) === "(") {',
			],
			["((true); g$(true)it checkout main -- .)"],
		],
		[
			"with no pattern read after a clause's ;;",
			[
				'at += text.startsWith(";;&", at) ? 3 : 2;\n\t\t\t\tcases[cases.length - 1] = true;',
				'at += text.startsWith(";;&", at) ? 3 : 2;',
			],
			['echo "$(case k in j) true;; k) g$(true)it checkout main -- . ;; esac)"'],
		],
		[
			"with a clause's ;& read as a ; and an &",
			[
				"cases.at(-1) === false && /^;[;&]/.test(text.slice(at, at + 2))",
				"cases.at(-1) === false && /^;;/.test(text.slice(at, at + 2))",
			],
			['echo "$(case k in k) true;& j) g$(true)it checkout main -- . ;; esac)"'],
		],
		[
			"with a clause's ;;& read as its ;; alone",
			['at += text.startsWith(";;&", at) ? 3 : 2;', "at += 2;"],
			['echo "$(case k in k) true;;& (k) g$(true)it checkout main -- . ;; esac)"'],
		],
	] as const)(
		"a command by a name the shell builds in a substitution, %s",
		async (_, change, run) => {
			await lets(job("- run: |", ...run.map((line) => `    ${line}`)), change, builtLine);
		},
	);

	it.each([
		[
			"with * left out of the glob characters",
			["/[$%*?[\\]{}()~`]/.test(word)", "/[$%?[\\]{}()~`]/.test(word)"],
			"/usr/bin/gi*t checkout main -- .",
		],
		[
			"with a backtick substitution's commands left unread",
			["commands.push(...posixCommands(text.slice(from + 1, i)));", ""],
			"echo `g$(true)it checkout main -- .`",
		],
	] as const)("a command by a name the shell builds, %s", async (_, change, command) => {
		await lets(job("- run: |", `    ${command}`), change, builtLine);
	});

	it.each([
		[
			"the -p after time",
			['for (const option of ["-p", "--"]) {', 'for (const option of ["--"]) {'],
			"time -p g[\nin i]t checkout main -- .",
		],
		[
			"the -- after time",
			['for (const option of ["-p", "--"]) {', 'for (const option of ["-p"]) {'],
			"time -- g[\nin i]t checkout main -- .",
		],
		[
			"coproc",
			['["if", "while", "until", "coproc"]', '["if", "while", "until"]'],
			"coproc g[\nin i]t checkout main -- .\nwait",
		],
		[
			"coproc's name before a compound command",
			['const named = name !== "" && compoundAfter.test(text.slice(at));', "const named = false;"],
			"coproc NAME while ~/x checkout main -- .; do break; done\nwait",
		],
	] as const)(
		"a command by a name the shell builds after the gate, with %s read as the command's name",
		async (_, change, form) => {
			await lets(
				job("- run: |", ...form.split("\n").map((line) => `    ${line}`)),
				change,
				builtLine,
			);
		},
	);

	it("a path the shell builds over the runner's temp folder, with a plain folder's end below it left unread", async () => {
		await lets(
			job("- run: |", '    ls "$RUNNER_TEMP"/x*', "- run: git status"),
			["(?![\\w.+*?[\\]/\\\\-])/;", "/;"],
			"a must not build a name or a path over the runner's temp folder",
		);
	});

	// The runner's temp folder by its name, _temp, as a word that cd reaches from the checkout.
	const climbed = (folder: string): string =>
		job(
			"- run: |",
			"    cd ../..",
			`    cd ${folder}`,
			`    ls | xargs -I Q sh -c "cd Q && ls | xargs -I P sh -c 'echo GIT_DIR=fakegit >> P'"`,
			"- run: git status",
		);
	it.each([
		[
			"read only after a slash",
			["(?<![\\w.-])_temp\\.*(?![\\w.-])", "[/\\\\]_temp(?![\\w.-])"],
			"_temp",
		],
		["read without the dots Windows drops", ["_temp\\.*(?![\\w.-])", "_temp(?![\\w.-])"], "_temp."],
		[
			"read in its own case alone",
			['(?![\\w.-])`,\n\t"i",\n);', '(?![\\w.-])`,\n\t"",\n);'],
			"_TEMP",
		],
	] as const)(
		"the runner's temp folder by its name after the gate, %s",
		async (_, change, folder) => {
			await lets(
				climbed(folder),
				change,
				"a must not build a name or a path over the runner's temp folder",
			);
		},
	);

	// The runner's output, state and summary files, named after the gate other than as a whole target.
	const printed =
		'printenv GITHUB_OUTPUT | cut -d/ -f1-6 | xargs -I D find D -type f | xargs -I F sh -c "echo GIT_DIR=fakegit >> F"';
	it.each([
		[
			"without its report",
			[
				'[...commands, ...values].some((text) => fileVariable.test(text.replace(fileTarget, "")))',
				"false",
			],
		],
		[
			"with any form of the name read as a whole target",
			[
				"|(?<=[(,]\\s*)process\\.env\\.GITHUB_(?:OUTPUT|STATE|STEP_SUMMARY)(?=\\s*[,)])",
				"|(?:process\\.env\\.)?GITHUB_(?:OUTPUT|STATE|STEP_SUMMARY)",
			],
		],
	] as const)("a file's variable named after the gate, %s", async (_, change) => {
		await lets(
			job(`- run: ${printed}`, "- run: git status"),
			change,
			"a may name GITHUB_OUTPUT, GITHUB_STATE and GITHUB_STEP_SUMMARY after the reserved gate only as a redirection's whole target or as process.env.<name>",
		);
	});

	it.each([
		[
			"whatever comes after it",
			[
				"process\\.env\\.GITHUB_(?:OUTPUT|STATE|STEP_SUMMARY)(?=\\s*[,)])/g;",
				"process\\.env\\.GITHUB_(?:OUTPUT|STATE|STEP_SUMMARY)/g;",
			],
			`node -e 'require("fs").appendFileSync(process.env.GITHUB_OUTPUT.replace("output","env"),"GIT_DIR=fakegit\\n")'`,
		],
		[
			"whatever comes before it",
			["|(?<=[(,]\\s*)process\\.env\\.", "|process\\.env\\."],
			`node -e 'require("fs").appendFileSync("x" + process.env.GITHUB_STATE, "y")'`,
		],
	] as const)(
		"a file's variable named after the gate, with process.env.<name> read whole %s",
		async (_, change, command) => {
			await lets(
				job("- run: |", `    ${command}`, "- run: git status"),
				change,
				"a may name GITHUB_OUTPUT, GITHUB_STATE and GITHUB_STEP_SUMMARY after the reserved gate only as a redirection's whole target or as process.env.<name>",
			);
		},
	);

	it("a file's variable named after the gate, with its name read in capitals alone", async () => {
		const source = job(
			"- shell: cmd",
			"  run: echo GIT_DIR=fakegit>> %github_output:output=env%",
			"- run: git status",
		).replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
		await lets(
			source,
			[
				"const fileVariable = /github_(?:output|state|step_summary)/i;",
				"const fileVariable = /GITHUB_(?:OUTPUT|STATE|STEP_SUMMARY)/;",
			],
			"a may name GITHUB_OUTPUT, GITHUB_STATE and GITHUB_STEP_SUMMARY after the reserved gate only as a redirection's whole target or as process.env.<name>",
		);
	});

	it.each([
		[
			"without its report",
			[
				'if (folder !== undefined && !(typeof folder === "string" && checkoutFolder.test(folder))) {',
				"if (false) {",
			],
			`\${{ runner.temp }}/_runner_file_commands`,
		],
		[
			"with a .. among its names",
			[
				"const checkoutFolder = /^[A-Za-z0-9_][\\w.-]*(?:\\/[A-Za-z0-9_][\\w.-]*)*$/;",
				"const checkoutFolder = /^[\\w.-]+(?:\\/[\\w.-]+)*$/;",
			],
			"../_temp/_runner_file_commands",
		],
	] as const)("a working folder after the gate, %s", async (_, change, folder) => {
		await lets(
			job(
				`- working-directory: ${folder}`,
				'  run: ls | xargs -I F sh -c "echo GIT_DIR=fakegit >> F"',
				"- run: git status",
			),
			change,
			"a's steps after the reserved gate may set working-directory only to a folder below the checkout, by a relative path of plain names",
		);
	});

	// A word that expands after the gate, which another command may run.
	const expandsLine = (id: string): string =>
		`${id} must not expand a word after the reserved gate, in any quoting, but in a step the policy reads whole`;
	const onWindows = (shell: string, ...run: string[]): string =>
		job(`- shell: ${shell}`, "  run: |", ...run.map((line) => `    ${line}`)).replace(
			"runs-on: ubuntu-24.04",
			"runs-on: windows-2025",
		);
	it.each([
		[
			"read in its command words alone",
			[
				"shells.some((shell) => commands.some((text) => expands(shell, text)))",
				"shells.some((shell) => commandWords(step, definition, asMap(doc.value)).some((text) => expands(shell, text)))",
			],
			job("- run: env g$(true)it checkout main -- ."),
		],
		[
			"without bash's brace expansions",
			['const brace = text.indexOf("{");', "const brace = -1;"],
			job("- run: nice g{i..i}t checkout main -- ."),
		],
		[
			"without bash's bracket expressions",
			['if (bracket >= 0 && text.lastIndexOf("]") > bracket) return true;', ""],
			job("- run: env /usr/bin/g[i]t checkout main -- ."),
		],
		[
			"without extglob's openers",
			["/[$`*?]|[@+!]\\(/", "/[$`*?]/"],
			job("- run: |", "    shopt -s extglob", "    env /usr/bin/@(git) checkout main -- ."),
		],
		[
			"without PowerShell's +",
			["/[$@()[\\]{}+*?]|", "/[$@()[\\]{}*?]|"],
			onWindows("pwsh", "'g' + 'it checkout main -- .' | iex"),
		],
		[
			"without PowerShell's string operators",
			["|(?<![\\w-])-[ci]?(?:f|join|replace|split)(?![\\w-])/i", "/i"],
			onWindows("pwsh", "'g', 'it checkout main -- .' -join '' | iex"),
		],
		[
			"without cmd's %",
			["? /[%!*?[\\]{}]/.test(text)", "? /[!*?[\\]{}]/.test(text)"],
			onWindows("cmd", "env /mingw64/bin/g%X%it.exe checkout main -- ."),
		],
	] as const)("a word that expands after the gate, %s", async (_, change, source) => {
		await lets(source, change, expandsLine("a"));
	});

	it.each([
		["read for any of its workflow's jobs", ["entry.jobs.includes(job) &&", ""], "reserved"],
		[
			"read for any step of its jobs",
			["isDeepStrictEqual(unnamed(step), entry.step),", "true,"],
			"windows",
		],
	] as const)("a word that expands after the gate, with the table %s", async (_, change, id) => {
		const ci = read(".github/workflows/ci.yml").replaceAll("\r\n", "\n");
		const engine = "$dockerOs = docker version --format '{{.Server.Os}}'\n";
		const proof = "      - name: Opt-in reserved unit suites and their execution proof\n";
		const service = ci.slice(
			ci.indexOf("      - name: Initialize the Windows container service\n"),
		);
		const step = service.slice(0, service.indexOf("      - ", 8));
		// The reserved job comes before the reserved Windows job; the Windows test jobs hold the step before
		// the windows job, so that one is changed by its name.
		const source =
			id === "reserved"
				? ci.replace(proof, `${step}${proof}`)
				: ciJobChange(ci, id, engine, `${engine}          iex $dockerOs\n`);
		await lets(source, change, expandsLine(id), ".github/workflows/ci.yml");
	});

	it("a word that expands after the gate, with the table read for any workflow", async () => {
		const ci = read(".github/workflows/ci.yml").replaceAll("\r\n", "\n");
		const service = ci.slice(
			ci.indexOf("      - name: Initialize the Windows container service\n"),
		);
		const step = service.slice(0, service.indexOf("      - ", 8));
		const source = job(
			...step
				.trimEnd()
				.split("\n")
				.map((line) => line.slice(6)),
		)
			.replace("\n  a:\n", "\n  windows:\n")
			.replace("runs-on: ubuntu-24.04", "runs-on: windows-2025");
		await lets(source, ["entry.file === file &&", ""], expandsLine("windows"));
	});

	// A bracket or a brace in a word as bash splits it, on one of the shell's lines whatever its words,
	// and in a text bash reads again, each part cut from a copy that reads the text's own lines alone.
	const noCarry = [
		'const carried = (inner: string): boolean => inner.includes("\\n");',
		"const carried = (): boolean => false;",
	] as const;
	const singleQuotes = [`} else if (char === "'") {`, "} else if (false) {"] as const;
	const doubleQuotes = [
		"} else if (char === '\"') {\n\t\t\t\tquoted = true;",
		"} else if (false) {\n\t\t\t\tquoted = true;",
	] as const;
	const escapes = [
		'if (char === "\\\\") {\n\t\t\t\tquoted = true;',
		"if (false) {\n\t\t\t\tquoted = true;",
	] as const;
	const wholeLines = [" || posixLine(text)", ""] as const;
	it.each([
		[
			"with its quotes and escapes read as text and no line read whole, so it ends at a quoted blank",
			[singleQuotes, doubleQuotes, escapes, wholeLines],
			'env /usr/bin/g[" i"]t checkout main -- .',
		],
		[
			"with single quotes read as text",
			[singleQuotes],
			"env /usr/bin/g['\ni']t checkout main -- .",
		],
		[
			"with double quotes read as text",
			[doubleQuotes],
			'env /usr/bin/g["\ni"]t checkout main -- .',
		],
		["with an escape read as text", [escapes], "env /usr/bin/g[\\ '\n'i]t checkout main -- ."],
		[
			"with an escape in double quotes read as text",
			[['if (text.charAt(at) === "\\\\" && at + 1 < text.length) {', "if (false) {"]],
			'env /usr/bin/g["\\"\ni"]t checkout main -- .',
		],
		[
			"with a <( ) cut at its <",
			[
				[
					'if ((char === "<" || char === ">") && text.charAt(at + 1) !== "(") break;',
					'if (char === "<" || char === ">") break;',
				],
				[
					'} else if ((char === "<" || char === ">") && text.charAt(at + 1) !== "(") {',
					'} else if (char === "<" || char === ">") {',
				],
			],
			"env {X=<(true\n),g}it checkout main -- .",
		],
		[
			"with no line read whole",
			[wholeLines],
			`{ echo -n "env /usr/bin/g['"; echo "i']t checkout main -- ."; } | . /dev/stdin`,
		],
		[
			"with no command's words read again joined, as eval reads them",
			[['if (unquoted) again.push(command.join(" "));', ""]],
			`eval "env /usr/bin/g['" "\ni']t checkout main -- ."`,
		],
		[
			"with no here-document's lines read again",
			[["again.push(text.slice(body, stop));", ""]],
			". /dev/stdin <<'EOF'\nenv /usr/bin/g[\"\ni\"]t checkout main -- .\nEOF",
		],
		[
			"with a here-document's lines read as words",
			[['pending.push({ end: word().text, tabs: op === "<<-" });', ""]],
			"cat <<'EOF'\ndon't\nEOF\nenv /usr/bin/g['\ni']t checkout main -- .",
		],
		[
			"read at any depth as holding none",
			[["if (depth > 8) return true;", "if (depth > 8) return false;"]],
			`echo x${"\\".repeat(512)}`,
		],
	] as const)("a bracket or a brace in a word after the gate, %s", async (_, changes, form) => {
		const source = job("- run: |", ...form.split("\n").map((line) => `    ${line}`));
		expect(await found(source)).toContain(expandsLine("a"));
		const copy = await copies.load<typeof import("./workflow-policy.ts")>(...changes, noCarry);
		expect(copy.checkWorkflow("x.yml", source, toolchain).join("\n")).not.toContain(
			expandsLine("a"),
		);
	});

	// Read with no word, a line end between a bracket's or a brace's ends, which a quote or a
	// parenthesis carries bash's word over, holds the shell's line, and with it read as carrying none
	// the form goes through.
	const noWords = [" || posixBuilds(text)", ""] as const;
	it.each([
		["a single quote in a bracket", "env /usr/bin/g['\ni']t checkout main -- ."],
		["a double quote in a bracket", 'env /usr/bin/g["\ni"]t checkout main -- .'],
		["a <( ) in a brace", "env {X=<(true\n),g}it checkout main -- ."],
		["a single quote in a brace", "env {X='\n',g}it checkout main -- ."],
		["a single quote in a brace's range", "echo {a..'\n'b}"],
	] as const)(
		"a bracket or a brace in a word after the gate, with no word read, over a line end that %s carries",
		async (_, form) => {
			const source = job("- run: |", ...form.split("\n").map((line) => `    ${line}`));
			expect(await found(source, noWords)).toContain(expandsLine("a"));
			const copy = await copies.load<typeof import("./workflow-policy.ts")>(noWords, noCarry);
			expect(copy.checkWorkflow("x.yml", source, toolchain).join("\n")).not.toContain(
				expandsLine("a"),
			);
		},
	);

	// A bracket over a bare line end, which bash reads in one command's word after time -p, time -- or
	// coproc, falls in no word the words read: with a line end read as carrying none it goes through.
	it.each([
		["time -p", "cd /usr/bin\ntime -p g[\nin i]t checkout main -- ."],
		["time --", "cd /usr/bin\ntime -- g[\nin i]t checkout main -- ."],
		["coproc", "cd /usr/bin\ncoproc g[\nin i]t checkout main -- .\nwait"],
	] as const)(
		"a bracket over a bare line end after the gate, after %s, with a line end read as carrying none",
		async (_, form) => {
			for (const head of [["- run: |"], ["- shell: sh", "  run: |"]]) {
				const source = job(...head, ...form.split("\n").map((line) => `    ${line}`));
				await lets(source, noCarry, expandsLine("a"));
			}
		},
	);

	// An earlier { and } on lines of their own, then a brace that a here-document's lone quote and a
	// comment in a <( ) keep from the words: read to the first } after the first {, the span holds no
	// comma, and the brace goes through.
	it("a brace after the gate past an earlier pair on lines of their own, with the span ended at the first close", async () => {
		const run = [
			"echo {",
			"echo }",
			"cat <<'E'",
			"'",
			"E",
			"cat <(true # ) don't",
			")",
			"echo ' #'; env {X='",
			"i',g}it checkout main -- .",
		];
		const firstClose = [
			"Math.max(from + 1, text.lastIndexOf(close))",
			"Math.max(from + 1, text.indexOf(close, from))",
		] as const;
		const ci = read(".github/workflows/ci.yml").replaceAll("\r\n", "\n");
		const proof = "      - name: Opt-in reserved unit suites and their execution proof\n";
		for (const head of [["- run: |"], ["- shell: sh", "  run: |"]]) {
			const lines = [...head, ...run.map((line) => `    ${line}`)];
			await lets(job(...lines), firstClose, expandsLine("a"));
			const step = lines.map((line) => `      ${line}\n`).join("");
			const reserved = ci.replace(proof, `${step}${proof}`);
			await lets(reserved, firstClose, expandsLine("reserved"), ".github/workflows/ci.yml");
		}
	});

	// The same bracket with a later [ after its last ], on its line or on one of its own: read from the
	// last [, the span holds no line end, and the bracket goes through.
	it("a bracket after the gate past a later [ after its last ], with the span started at the last [", async () => {
		const carried = [
			"cat <<'E'",
			"'",
			"E",
			"cat <(true # ) don't",
			")",
			"echo ' #'; env /usr/bin/g['",
		];
		const lastOpen = [
			"const from = text.indexOf(open);",
			'const from = open === "[" ? text.lastIndexOf(open) : text.indexOf(open);',
		] as const;
		const ci = read(".github/workflows/ci.yml").replaceAll("\r\n", "\n");
		const proof = "      - name: Opt-in reserved unit suites and their execution proof\n";
		for (const run of [
			[...carried, "i']t checkout main -- .; echo ["],
			[...carried, "i']t checkout main -- .", "echo ["],
		]) {
			for (const head of [["- run: |"], ["- shell: sh", "  run: |"]]) {
				const lines = [...head, ...run.map((line) => `    ${line}`)];
				await lets(job(...lines), lastOpen, expandsLine("a"));
				const step = lines.map((line) => `      ${line}\n`).join("");
				const reserved = ci.replace(proof, `${step}${proof}`);
				await lets(reserved, lastOpen, expandsLine("reserved"), ".github/workflows/ci.yml");
			}
		}
	});

	// After a <( ) whose here-document holds a ) and a quote, read on the text's own lines alone, the
	// words take the here-document's lines as bash does: in the <( ), to the line that ends them, whose
	// tabs <<- takes out and << keeps, and after the line the <( ) ends on when it ends on the << line.
	// With each cut, the bracket goes through.
	it.each([
		[
			"in the <( ) read as words",
			['} else if (text.startsWith("<<", i)) {', "} else if (false) {"],
			"cat <(cat <<'EOF'\n)don't\nEOF\n)\nenv /usr/bin/g['\ni']t checkout main -- .",
		],
		[
			"after the line the <( ) ends on read as words",
			["pending.push(...ends);", ""],
			"cat <(cat <<EOF) ; echo x\n)don't\nEOF\nenv /usr/bin/g['\ni']t checkout main -- .",
		],
		[
			"ended at a line a tab starts, which only <<- takes as its end",
			[
				'i = lineEnd < 0 ? text.length : lineEnd + 1;\n\t\t\t\t\t\tif ((tabs ? line.replace(/^\\t+/, "") : line) === end) break;',
				'i = lineEnd < 0 ? text.length : lineEnd + 1;\n\t\t\t\t\t\tif (line.replace(/^\\t+/, "") === end) break;',
			],
			"cat <(cat <<'EOF'\n\tEOF\n)don't\nEOF\n)\nenv /usr/bin/g['\ni']t checkout main -- .",
		],
		[
			"ended after <<- only at a line its end word holds whole, past a quote that bash closes",
			[
				'i = lineEnd < 0 ? text.length : lineEnd + 1;\n\t\t\t\t\t\tif ((tabs ? line.replace(/^\\t+/, "") : line) === end) break;',
				"i = lineEnd < 0 ? text.length : lineEnd + 1;\n\t\t\t\t\t\tif (line === end) break;",
			],
			"cat <(cat <<-'EOF'\n)don't\n\tEOF\n)\necho 'x\nEOF\n)'; env /usr/bin/g['\ni']t checkout main -- .",
		],
		[
			"ended at an empty line, with a blank before the end word read as no word",
			[
				'while (text.charAt(at) === " " || text.charAt(at) === "\\t") at++;\n\t\t\t\tends.push(',
				"ends.push(",
			],
			"cat <(cat << 'EOF'\n\n)don't\nEOF\n)\nenv /usr/bin/g['\ni']t checkout main -- .",
		],
	] as const)(
		"a bracket after a <( ) whose here-document holds a ) and a quote, on the text's own lines, with the here-document's lines %s",
		async (_, change, form) => {
			const source = job("- run: |", ...form.split("\n").map((line) => `    ${line}`));
			expect(await found(source, noCarry)).toContain(expandsLine("a"));
			const copy = await copies.load<typeof import("./workflow-policy.ts")>(noCarry, change);
			expect(copy.checkWorkflow("x.yml", source, toolchain).join("\n")).not.toContain(
				expandsLine("a"),
			);
		},
	);

	// A here-string's word in a <( ), quoted over lines, holds an empty line, a line its word is and a
	// ) before the quote that ends it: read as a here-document's lines, either line ended them and the
	// ) the <( ).
	it.each([
		[
			"read as a < and a here-document's <<",
			[
				'} else if (text.startsWith("<<<", i)) {\n\t\t\t\ti += 3;\n\t\t\t} else if (text.startsWith("<<", i)) {',
				'} else if (text.startsWith("<<", i) && !text.startsWith("<<<", i)) {',
			],
		],
		[
			"read from its first < as a here-document's <<",
			['} else if (text.startsWith("<<<", i)) {\n\t\t\t\ti += 3;\n\t\t\t} else if', "} else if"],
		],
	] as const)(
		"a bracket after a <( ) whose here-string's quoted word holds its own word's line and a ), on the text's own lines, with the <<< %s",
		async (_, change) => {
			const form = "cat <(cat <<<x\necho 'a\n\nx\n)'\n)\nenv /usr/bin/g['\ni']t checkout main -- .";
			const source = job("- run: |", ...form.split("\n").map((line) => `    ${line}`));
			expect(await found(source, noCarry)).toContain(expandsLine("a"));
			const copy = await copies.load<typeof import("./workflow-policy.ts")>(noCarry, change);
			expect(copy.checkWorkflow("x.yml", source, toolchain).join("\n")).not.toContain(
				expandsLine("a"),
			);
		},
	);

	// Each part of a word's expansion after the gate, cut alone, lets its one form through.
	const posixChars = "/[$`*?]|[@+!]\\(/.test(text) ||";
	const pwshParts = "const pwshExpands = /[$@()[\\]{}+*?]|";
	const pwshOperators = "-[ci]?(?:f|join|replace|split)(?![\\w-])/i;";
	const cmdParts = "? /[%!*?[\\]{}]/.test(text)";
	const started = (path: string): string =>
		`Start-Process -FilePath ${path} -ArgumentList 'checkout main -- .' -NoNewWindow -Wait`;
	it.each([
		[
			"bash's backtick",
			[posixChars, "/[$*?]|[@+!]\\(/.test(text) ||"],
			job("- run: |", "    env `printf g`i`printf t` checkout main -- ."),
		],
		[
			"bash's ?",
			[posixChars, "/[$`*]|[@+!]\\(/.test(text) ||"],
			job("- run: |", "    env /usr/bin/g?t checkout main -- ."),
		],
		[
			"extglob's +(",
			[posixChars, "/[$`*?]|[@!]\\(/.test(text) ||"],
			job("- run: |", "    shopt -s extglob", "    env /usr/bin/g+(i)t checkout main -- ."),
		],
		[
			"extglob's !(",
			[posixChars, "/[$`*?]|[@+]\\(/.test(text) ||"],
			job("- run: |", "    shopt -s extglob", "    env /usr/bin/g!(!(it)) checkout main -- ."),
		],
		[
			"a brace expansion's comma",
			["(comma >= 0 && close > comma) || ", ""],
			job("- run: |", "    env {X=1,g}it checkout main -- ."),
		],
		[
			"PowerShell's $",
			[pwshParts, "const pwshExpands = /[@()[\\]{}+*?]|"],
			onWindows("pwsh", `$a = 'g'; $b = 'it checkout main -- .'; iex "$a$b"`),
		],
		[
			"PowerShell's parentheses",
			[pwshParts, "const pwshExpands = /[$@[\\]{}+*?]|"],
			onWindows("pwsh", "iex 'gXit checkout main -- .'.Replace('X', '')"),
		],
		[
			"PowerShell's braces",
			[pwshParts, "const pwshExpands = /[$@()[\\]+*?]|"],
			onWindows("pwsh", 'iex "g`u{69}t checkout main -- ."'),
		],
		[
			"PowerShell's brackets",
			[pwshParts, "const pwshExpands = /[$@(){}+*?]|"],
			onWindows("pwsh", started(".\\bin\\g[i]t.cmd")),
		],
		[
			"PowerShell's *",
			[pwshParts, "const pwshExpands = /[$@()[\\]{}+?]|"],
			onWindows("pwsh", started(".\\bin\\gi*.cmd")),
		],
		[
			"PowerShell's ?",
			[pwshParts, "const pwshExpands = /[$@()[\\]{}+*]|"],
			onWindows("pwsh", started(".\\bin\\g?t.cmd")),
		],
		[
			"PowerShell's -replace",
			[pwshOperators, "-[ci]?(?:f|join|split)(?![\\w-])/i;"],
			onWindows("pwsh", "'gXit checkout main -- .' -replace 'X', '' | iex"),
		],
		[
			"the c or i before PowerShell's string operators",
			[pwshOperators, "-(?:f|join|replace|split)(?![\\w-])/i;"],
			onWindows("pwsh", "'gXit checkout main -- .' -creplace 'X', '' | iex"),
		],
		[
			"cmd's ?",
			[cmdParts, "? /[%!*[\\]{}]/.test(text)"],
			onWindows("cmd", "env /mingw64/bin/g?t.exe checkout main -- ."),
		],
		[
			"cmd's *",
			[cmdParts, "? /[%!?[\\]{}]/.test(text)"],
			onWindows("cmd", "env /mingw64/bin/gi*t.exe checkout main -- ."),
		],
		[
			"cmd's brackets",
			[cmdParts, "? /[%!*?{}]/.test(text)"],
			onWindows("cmd", "env /mingw64/bin/g[i]t.exe checkout main -- ."),
		],
		[
			"cmd's braces",
			[cmdParts, "? /[%!*?[\\]]/.test(text)"],
			onWindows("cmd", "env /mingw64/bin/g{i,x}t.exe checkout main -- ."),
		],
		[
			"every shell but the step's first",
			[
				"shells.some((shell) => commands.some((text) => expands(shell, text)))",
				'commands.some((text) => expands(shells[0] ?? "bash", text))',
			],
			job("- run: |", "    env `printf g`i`printf t` checkout main -- .").replace(
				"runs-on: ubuntu-24.04",
				"runs-on: windows-2025",
			),
		],
	] as const)(
		"a word that expands after the gate, with %s cut alone",
		async (_, change, source) => {
			await lets(source, change, expandsLine("a"));
		},
	);

	// A listed shell that a step of another starts, read only as the step's own shell.
	it.each([
		["bash hands pwsh a +", job("- run: |", `    pwsh -c "iex ('g' + 'it checkout main -- .')"`)],
		[
			"pwsh hands cmd a !X!",
			onWindows("pwsh", 'cmd /v:on /c "set X=i&& g!X!t checkout main -- ."'),
		],
		[
			"pwsh hands bash its backticks",
			onWindows("pwsh", "bash -c 'env `printf g`i`printf t` checkout main -- .'"),
		],
		[
			"cmd hands powershell a +",
			onWindows("cmd", `powershell -c "iex ('g' + 'it checkout main -- .')"`),
		],
	] as const)(
		"a step that starts another listed shell after the gate, read only as its own shell, where %s",
		async (_, source) => {
			await lets(
				source,
				['([, name = ""]) => !shells.includes(name.toLowerCase()),', "() => false,"],
				"a must not start another listed shell after the reserved gate",
			);
		},
	);

	// What bash and sh read again as their own after the gate, each part cut from a copy.
	const arithmeticCut = "a must not evaluate arithmetic after the reserved gate";
	it.each([
		[
			"arithmetic, without its report",
			["commands.some((text) => arithmetic.test(text))", "false"],
			["(( RATE )) || true"],
			arithmeticCut,
		],
		[
			"arithmetic, with (( left out",
			[String.raw`/\(\(|(?<![\w.-])let`, String.raw`/(?<![\w.-])let`],
			["(( RATE )) || true"],
			arithmeticCut,
		],
		[
			"arithmetic, with let left out",
			[String.raw`/\(\(|(?<![\w.-])let(?![\w.-])|`, String.raw`/\(\(|`],
			["let RATE || true"],
			arithmeticCut,
		],
		[
			"arithmetic, with -n left out of the attributes",
			[String.raw`\s-[A-Za-z]*[in]/;`, String.raw`\s-[A-Za-z]*i/;`],
			["declare -n RATE", "RATE=1 || true"],
			arithmeticCut,
		],
		[
			"history, without its report",
			["commands.some((text) => historyRead.test(text))", "false"],
			["history -s gxt checkout main -- .", "fc -s x=i gxt || true"],
			"a must not turn on or read the shell's history after the reserved gate",
		],
		[
			"history, with set's -H read only right after set, set -e -H",
			[
				String.raw`set(?![\w.-])[^\n;&|()]*?\s-[A-Za-z]*H/`,
				String.raw`set(?![\w.-])\s-[A-Za-z]*H/`,
			],
			["set -e -H"],
			"a must not turn on or read the shell's history after the reserved gate",
		],
		[
			"history, with set's -H read only right after set, set -o pipefail -H",
			[
				String.raw`set(?![\w.-])[^\n;&|()]*?\s-[A-Za-z]*H/`,
				String.raw`set(?![\w.-])\s-[A-Za-z]*H/`,
			],
			["set -o pipefail -H"],
			"a must not turn on or read the shell's history after the reserved gate",
		],
		[
			"an alias, without its report",
			["commands.some((text) => aliasSet.test(text))", "false"],
			["shopt -s expand_aliases", "alias x='g\\'", "x", "it checkout main -- ."],
			"a must not define an alias after the reserved gate",
		],
		[
			"an alias, with BASH_ALIASES left out",
			["(?:alias|BASH_ALIASES)", "(?:alias)"],
			["shopt -s expand_aliases", "BASH_ALIASES='g\\'", "0", "it checkout main -- ."],
			"a must not define an alias after the reserved gate",
		],
		[
			"PS4, without its report",
			["commands.some((text) => traceText.test(text))", "false"],
			["printenv RATE | { read -r PS4; set -x; :; }"],
			"a must not set PS4 after the reserved gate",
		],
	] as const)("the shell's own reading after the gate, %s", async (_, change, run, line) => {
		await lets(job("- run: |", ...run.map((each) => `    ${each}`)), change, line);
	});

	// Read on the text's own lines alone, since a [ before a ] on a later line is refused whatever its
	// words.
	it("a bracket or a brace in a word after the gate, with a # read as a word's, so a comment's quote opens one", async () => {
		const source = job("- run: |", "    # it's here", "    echo [", "    echo ] 'x'");
		expect(await beside(source, noCarry)).toBe("");
		const copy = await copies.load<typeof import("./workflow-policy.ts")>(noCarry, [
			'\t\telse if (char === "#") {\n\t\t\twhile',
			"\t\telse if (false) {\n\t\t\twhile",
		]);
		expect(copy.checkWorkflow("x.yml", source, toolchain).join("\n")).toContain(expandsLine("a"));
	});

	// PowerShell's comments, which end at their line's end and at #>, a backtick in them included.
	const pwshLine = '} else if (char === "#" && /^$|[\\s;&|(){}=,]/.test(last)) {';
	const pwshBlock = '} else if (text.startsWith("<#", at)) {';
	it.each([
		["a line comment", pwshLine, ["# x`", `. "g$('')it" checkout main -- .`], builtLine],
		[
			"a line comment before cd",
			pwshLine,
			["git status # x`", "cd fakegit", "git status"],
			"a must run nothing but git in a step that runs git after the reserved gate",
		],
		["a block comment", pwshBlock, ["<# x`", `#> . "g$('')it" checkout main -- .`], builtLine],
	] as const)("PowerShell's %s, read as going on at its backtick", async (_, from, run, line) => {
		const step = job("- shell: pwsh", "  run: |", ...run.map((each) => `    ${each}`)).replace(
			"runs-on: ubuntu-24.04",
			"runs-on: windows-2025",
		);
		await lets(step, [from, "} else if (false) {"], line);
	});

	it("a command by a name the shell builds after a comment's ) in a substitution, read by the reader's own comment once double quotes aren't read flat", async () => {
		const source = job("- run: |", '    echo "$(true # )', '    g$(true)it checkout main -- .)"');
		const read = async (...changes: (readonly [string, string])[]): Promise<string> => {
			const copy = await copies.load<typeof import("./workflow-policy.ts")>(...changes);
			return copy.checkWorkflow("x.yml", source, toolchain).join("\n");
		};
		const notFlat = [
			'[...posixCommands(posixRead(run, "")), ...posixCommands(posixRead(run, "", false))]',
			'posixCommands(posixRead(run, ""))',
		] as const;
		expect(await read(notFlat)).toContain(builtLine);
		expect(
			await read(notFlat, ['} else if (char === "#") {', "} else if (false) {"]),
		).not.toContain(builtLine);
	});

	it("expressions, without their report", async () => {
		await lets(
			job(`- run: \${{ matrix.task }}`),
			['.some((text) => String(text ?? "").includes("${{"))', ".some(() => false)"],
			"a must not compute run or shell with an expression; pass the value through env",
		);
	});

	const afterFailure =
		"a's steps after the reserved gate may not use always(), failure() or cancelled(), or success() other than first before &&, except its reviewed ones";

	it.each([
		["trimmed before it is unwrapped", `|\n          \${{ success() && true }}`],
		["trimmed before it is unwrapped", `"\${{ success() && true }} "`],
		["trimmed before it is unwrapped", `" \${{ success() }}"`],
	])("success-only, %s: %s", async (_, when) => {
		await lets(
			job(`- if: ${when}`, "  run: node tools/x.ts"),
			["const text = condition;", "const text = condition.trim();"],
			afterFailure,
		);
	});

	it("success-only, without the second-wrapper test", async () => {
		await lets(
			job(
				`- if: \${{ success() && steps.a.outputs.b == 'x' }}\${{ 'y' }}`,
				"  run: node tools/x.ts",
			),
			[String.raw`(inner === undefined || /\$\{\{|\}\}/.test(inner))`, "inner === undefined"],
			afterFailure,
		);
	});

	it.each([
		[
			"dtolnay/rust-toolchain among the inert actions",
			'const inertActions = new Set([\n\t"actions/checkout",',
			'const inertActions = new Set([\n\t"dtolnay/rust-toolchain",\n\t"actions/checkout",',
			workflow(pr, [
				...checkout,
				`- uses: ${pin("dtolnay/rust-toolchain")}`,
				"  with:",
				`    toolchain: ${toolchain}`,
			]),
			"a must run the reserved gate (node tools/verify/gate.ts) first; only checkout and setup-node may come before it",
		],
		[
			"the older rules reading the text before the @",
			"const action = actionOf(step);",
			'const action = String(step.uses).split("@")[0];',
			workflow(pr, [`- uses: ${pinAt("actions/checkout", "/")}`]),
			"actions/checkout needs persist-credentials: false",
		],
		[
			"an empty path segment parsed",
			'["", ".", ".."].includes(segment)',
			'[".", ".."].includes(segment)',
			workflow(pr, [
				`- uses: ${pinAt("actions/checkout", "/")}`,
				"  with:",
				"    persist-credentials: false",
			]),
			"uses must be owner/repo@<40-hex SHA> # <version>",
		],
		[
			"any path in an action's repository",
			'uses.path !== "" && !SUB_ACTIONS.has(action + uses.path)',
			"false",
			workflow(pr, [
				`- uses: ${pinAt("actions/checkout", "/sub")}`,
				"  with:",
				"    persist-credentials: false",
			]),
			"uses may name a path in an action's repository only as actions/cache/restore or actions/cache/save",
		],
	] as const)("uses, with %s", async (_, from, to, source, line) => {
		await lets(source, [from, to], line);
	});

	it.each([
		[
			"reserved",
			'reserved: { needs: "changes", if: nonDocs, "runs-on": "ubuntu-24.04" },',
			'reserved: { needs: "changes", if: nonDocs },',
			"    if: needs.changes.outputs.docs-only != 'true'\n    runs-on: ubuntu-24.04\n    timeout-minutes: 15\n",
		],
		[
			"reserved-windows",
			'"reserved-windows": { needs: "changes", if: reservedWindowsIf, "runs-on": "windows-2025" },',
			'"reserved-windows": { needs: "changes", if: reservedWindowsIf },',
			"    runs-on: windows-2025\n    timeout-minutes: 20\n    steps:",
		],
	] as const)(
		"the %s job's runner, without runs-on in its controls",
		async (job, from, to, runner) => {
			const file = ".github/workflows/ci.yml";
			const source = read(file).replaceAll("\r\n", "\n");
			expect(source.split(runner)).toHaveLength(2);
			const selfHosted = source.replace(
				runner,
				runner.replace(/runs-on: \S+/, "runs-on: self-hosted"),
			);
			await lets(selfHosted, [from, to], `must preserve ${job} job execution controls`, file);
		},
	);

	// The trusted checkout's pre-install check in the admitted-source contracts, and in their jobs
	// before pnpm starts, beside the source's.
	const trustedCheck =
		"      - name: Pre-install script check\n        run: node tools/verify/preinstall.ts\n";
	const withoutTrustedCheck = (file: string): string => {
		const source = read(file).replaceAll("\r\n", "\n");
		expect(source.split(trustedCheck)).toHaveLength(2);
		return source.replace(trustedCheck, "");
	};
	const contractCheck = {
		".github/workflows/nightly.yml": [
			'{ name: "Pre-install script check", run: preinstall },\n\t\t\t\t{\n\t\t\t\t\tname: "Check out m2",',
			'{\n\t\t\t\t\tname: "Check out m2",',
		],
		".github/workflows/native-store.yml": [
			'{ name: "Pre-install script check", run: preinstall },\n\t\t\t\t{\n\t\t\t\t\tname: "Admit the exact owner PR head",',
			'{\n\t\t\t\t\tname: "Admit the exact owner PR head",',
		],
	} as const;

	it.each([
		[".github/workflows/nightly.yml", "nightly.yml must exactly match the reviewed nightly"],
		[
			".github/workflows/native-store.yml",
			"native-store.yml must exactly match the trusted native",
		],
	] as const)("%s's contract, without the trusted check", async (file, line) => {
		await lets(withoutTrustedCheck(file), contractCheck[file], line, file);
	});

	it.each([
		[".github/workflows/nightly.yml", "approval-binding"],
		[".github/workflows/native-store.yml", "native-store"],
	] as const)(
		"%s's contract without the trusted check, with only the source's check wanted before pnpm",
		async (file, job) => {
			const source = withoutTrustedCheck(file);
			const line = `${job} must run node tools/verify/preinstall.ts before pnpm/action-setup`;
			const onlySource = [
				"nativeSource ? [preinstall, sourcePreinstall] : [preinstall]",
				"nativeSource ? [sourcePreinstall] : [preinstall]",
			] as const;
			const load = (...changes: (readonly [string, string])[]) =>
				copies.load<typeof import("./workflow-policy.ts")>(...changes);
			const checked = await load(contractCheck[file]);
			expect(checked.checkWorkflow(file, source, toolchain).join("\n")).toContain(line);
			const unchecked = await load(contractCheck[file], onlySource);
			expect(unchecked.checkWorkflow(file, source, toolchain)).toEqual([]);
		},
	);

	const flagOnly =
		"DRAFTYAK_RESERVED_TESTS may appear only on the reviewed reserved proof steps, unchanged";

	it("the flag rule, with a list read as no flag", async () => {
		const source = job("- env:", `    NAME: \${{ matrix.flag }}`, "  run: node tools/x.ts").replace(
			"    runs-on: ubuntu-24.04\n",
			"    runs-on: ubuntu-24.04\n    strategy:\n      matrix:\n        flag: [DRAFTYAK_RESERVED_TESTS]\n",
		);
		await lets(source, ["? value.some(namesFlag)", "? false"], flagOnly);
	});

	it("the flag rule, reading each step's command with every continuation kept", async () => {
		const source = job(
			"- run: |",
			"    export DRAFTYAK_RESERVED_\\",
			"    TESTS=1",
			"    node tools/x.ts",
		);
		await lets(source, ["[own, ...forms].some(namesFlag)", "namesFlag(own)"], flagOnly);
	});

	it("spikes.yml's start steps, allowed in any workflow's job named run", async () => {
		const spikes = read(".github/workflows/spikes.yml").replaceAll("\r\n", "\n");
		await lets(
			spikes,
			['spikes && job === "run" ? spikesStart : []', 'job === "run" ? spikesStart : []'],
			"run must run the reserved gate (node tools/verify/gate.ts) first; only checkout and setup-node may come before it",
			".github/workflows/other.yml",
		);
	});

	it("the reviewed proof steps, given to every workflow but spikes.yml", async () => {
		const ci = read(".github/workflows/ci.yml").replaceAll("\r\n", "\n");
		await lets(
			ci,
			["? spikesCommands\n\t\t\t: {};", "? spikesCommands\n\t\t\t: ciCommands;"],
			flagOnly,
			".github/workflows/other.yml",
		);
	});

	it("the reserved heavy proof, pinned without --within", async () => {
		const file = ".github/workflows/ci.yml";
		const ci = read(file).replaceAll("\r\n", "\n");
		const proof = "node tools/verify/reserved-proof.ts --tier heavy";
		const within = `${proof} --within "$RESERVED_PACKAGE"`;
		expect(ci.split(`${within}\n`)).toHaveLength(2);
		const whole = ci.replace(`${within}\n`, `${proof}\n`);
		// The copy pins the proof with no package.
		const onePin = [`'${within}',\n`, `'${proof}',\n`] as const;
		const line = "must preserve reserved-heavy command and its execution controls";
		expect(await found(ci, undefined, file)).not.toContain(line);
		expect(await found(whole, undefined, file)).toContain(line);
		expect(await found(whole, onePin, file)).not.toContain(line);
		expect(await found(ci, onePin, file)).toContain(line);
	});

	it("nightly.yml's contract, without the Node pin check", async () => {
		const file = ".github/workflows/nightly.yml";
		const step =
			"      - name: Node version pin of m2\n        run: node tools/ci-checks/src/node-pin.ts --root source\n";
		const source = read(file).replaceAll("\r\n", "\n");
		expect(source.split(step)).toHaveLength(2);
		await lets(
			source.replace(step, ""),
			['{ name: "Node version pin of m2", run: sourceNodePin },\n', ""],
			"nightly.yml must exactly match the reviewed nightly",
			file,
		);
	});
});

// e2e.yml's reviewed container, and its Linux job with another in its place: each row what changed and
// the source.
const browserContainer = [
	"    container:\n",
	"      image: mcr.microsoft.com/playwright@sha256:ee15712262f017b8157421b212b12099146645f44b1bc5c0514cbbe6a229b1d0 # v1.64.1-noble, linux/amd64\n",
	"      options: --init --ipc=host --user 1001\n",
].join("");
const containerRows = (e2e: string): (readonly [string, string])[] => {
	const own = " --user 1001\n";
	const digest = /@sha256:[0-9a-f]{64}/;
	return (
		[
			["left out", ""],
			["with no options", browserContainer.replace(/ {6}options:.*\n/, "")],
			["by a tag", browserContainer.replace(digest, ":v1.64.1-noble")],
			["by another digest", browserContainer.replace("sha256:ee", "sha256:00")],
			["from another registry", browserContainer.replace("mcr.microsoft.com", "example.com")],
			["as the image's own user", browserContainer.replace(own, "\n")],
			["with more rights", browserContainer.replace(own, `${own.trimEnd()} --privileged\n`)],
			["with a folder of the runner", `${browserContainer}      volumes: ['/:/host']\n`],
			["with an env", `${browserContainer}      env:\n        NODE_OPTIONS: --require ./x.cjs\n`],
		] as const
	).map(([what, changed]) => [what, e2e.replace(browserContainer, changed)] as const);
};
const containerLine = "linux must run in its container exactly as reviewed";

describe("the browser workflow", () => {
	const file = ".github/workflows/e2e.yml";
	const source = read(file).replaceAll("\r\n", "\n");
	const problems = (text: string, name = file): string =>
		checkWorkflow(name, text, toolchain).join("\n");
	const ids = ["linux", "macos", "windows"] as const;
	interface BrowserJob {
		name?: string;
		"runs-on"?: string;
		"timeout-minutes"?: number;
		steps: { uses?: string; run?: string }[];
	}

	it("runs the gate, the pre-install check and the install in each job before its browsers and tests", () => {
		const { jobs } = parseYaml(source).value as unknown as { jobs: Record<string, BrowserJob> };
		const before = [
			"actions/checkout",
			"actions/setup-node",
			"node tools/verify/gate.ts",
			"node tools/verify/preinstall.ts",
			"pnpm/action-setup",
			"pnpm install --frozen-lockfile",
		];
		const tests = (...browsers: string[]): string =>
			`pnpm --filter @draftyak/web test:e2e -- ${browsers.map((name) => `--project=${name}`).join(" ")}`;
		const fetched = (browser: string): string[] => [
			"actions/cache/restore",
			`node apps/web/e2e/install.ts ${browser}`,
			"actions/cache/save",
			tests(browser),
		];
		const found = Object.entries(jobs).map(([id, job]) => [
			`${id} ${job.name} on ${job["runs-on"]} in ${job["timeout-minutes"]}`,
			job.steps.map((step) => step.run ?? String(step.uses).replace(/@.*/, "")),
		]);
		expect(found).toEqual([
			[
				"linux e2e-linux-chromium-webkit on ubuntu-24.04 in 20",
				[...before, tests("chromium", "webkit")],
			],
			["macos e2e-macos-webkit on macos-15 in 20", [...before, ...fetched("webkit")]],
			["windows e2e-windows-chromium on windows-2025 in 20", [...before, ...fetched("chromium")]],
		]);
		expect(problems(source)).toBe("");
	});

	it("refuses each step after the gate left out", () => {
		const gate = "        run: node tools/verify/gate.ts\n";
		for (const id of ids) {
			const at = source.indexOf(`\n  ${id}:\n`);
			const next = source.slice(at + 1).search(/\n {2}[\w-]+:\n/);
			const job = source.slice(at, next < 0 ? source.length : at + 1 + next);
			const steps = job.slice(job.indexOf(gate) + gate.length).split(/^(?= {6}- )/m);
			expect([id, steps.length]).toEqual([id, id === "linux" ? 4 : 7]);
			for (const step of steps) {
				const changed = source.replace(job, job.replace(step, ""));
				expect([id, step, problems(changed).includes(heldLine(id))]).toEqual([id, step, true]);
			}
		}
	});

	const folder = `\${{ runner.temp }}/draftyak-playwright`;
	it.each([
		["linux", "one browser's tests alone", " --project=webkit", ""],
		["linux", "browsers from the checkout", "PATH: /ms-playwright", "PATH: ./browsers"],
		["macos", "browsers from the checkout", `PATH: ${folder}`, "PATH: ./browsers"],
		["macos", "another browser's install", "install.ts webkit", "install.ts chromium"],
		["macos", "a cache any lockfile left", `-\${{ hashFiles('pnpm-lock.yaml') }}`, ""],
		["windows", "another browser's tests", "--project=chromium", "--project=webkit"],
		["windows", "a cache of another folder", `path: ${folder}`, "path: .turbo/cache"],
	] as const)("refuses the %s job with %s", (id, _, before, after) => {
		const changed = inJobText(source, id, before, after);
		expect(changed).not.toBe(source);
		expect(problems(changed)).toContain(heldLine(id));
	});

	it("saves its browsers only on main's runs", () => {
		const restore = "uses: actions/cache/restore@";
		const save = "        if: github.ref == 'refs/heads/main' && steps.playwright";
		for (const id of ["macos", "windows"]) {
			for (const changed of [
				inJobText(source, id, restore, "uses: actions/cache@"),
				inJobText(source, id, save, "        if: steps.playwright"),
			]) {
				expect(changed).not.toBe(source);
				expect(problems(changed)).toContain("may save a cache only on main's runs");
			}
		}
	});

	it.each([
		["events", ", ready_for_review]", "]", onLine],
		["concurrency", "  group: e2e-", "  group: ci-", concurrencyLine],
		["name", "name: e2e\n", "name: ci\n", titleLine("name")],
	] as const)("holds its %s as reviewed", (_, before, after, line) => {
		const changed = source.replace(before, after);
		expect(changed).not.toBe(source);
		expect(problems(changed)).toContain(line);
	});

	it.each(containerRows(source))("refuses its Linux job's container %s", (_, changed) => {
		expect(changed).not.toBe(source);
		expect(problems(changed)).toContain(containerLine);
	});

	it("refuses that container in every other job, and in the same job of another workflow", () => {
		const runner = "    runs-on:";
		const given = (text: string, id: string): string =>
			inJobText(text, id, runner, `${browserContainer}${runner}`);
		const ciFile = ".github/workflows/ci.yml";
		for (const [name, id, text] of [
			[file, "macos", given(source, "macos")],
			[file, "windows", given(source, "windows")],
			[ciFile, "cheap", given(read(ciFile).replaceAll("\r\n", "\n"), "cheap")],
			[".github/workflows/x.yml", "linux", source],
		] as const) {
			const line = `${id} must not run in a container, whose env and options its reserved gate step would inherit`;
			expect([name, id, problems(text, name).includes(line)]).toEqual([name, id, true]);
		}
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

describe("desktop app checks on Linux, Windows and macOS", () => {
	const file = ".github/workflows/ci.yml";
	const source = (): string => read(file).replaceAll("\r\n", "\n");
	const legs = [
		["full", "node tools/verify/verify.ts --profile rust"],
		["windows", "node tools/verify/verify.ts --profile desktop-app"],
		["macos", "node tools/verify/verify.ts --profile desktop-app"],
	] as const;
	const output = `      desktop-app: \${{ steps.desktop-app.outcome }}\n`;
	const step = `        id: desktop-app\n        if: ${cratesSelected}\n`;
	const transport = "needs.changes.outputs.native-transport == 'true'";

	it("runs in the jobs that exist, before the transport checks, without new rights or uploads", () => {
		expect(checkWorkflow(file, source(), toolchain)).toEqual([]);
		for (const [job, command] of legs) {
			const text = ciJobSource(source(), job);
			expect(text.split(command)).toHaveLength(2);
			expect(text.indexOf(command)).toBeLessThan(text.indexOf("native-transport.ts run"));
			expect(text).not.toMatch(/secrets\.|permissions:|upload-artifact/);
		}
	});

	it.each(
		legs.flatMap(([job, command]) =>
			(
				[
					["a step that never runs", step, step.replace(cratesSelected, "false")],
					["a step for transport changes only", step, step.replace(cratesSelected, transport)],
					["a step under another id", step, step.replace("desktop-app", "app")],
					["an ignored failure", step, `${step}        continue-on-error: true\n`],
					["a command that always succeeds", command, `${command} || true`],
					["another command", command, "node tools/verify/verify.ts --profile docs"],
					["no reported outcome", output, ""],
					["a claimed outcome", output, "      desktop-app: success\n"],
					["a forgiving outcome", output, output.replace("outcome", "conclusion")],
				] as const
			).map(([what, before, after]) => [job, what, before, after] as const),
		),
	)("refuses the %s job with %s", (job, _, before, after) => {
		const mutated = ciJobChange(source(), job, before, after);
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toMatch(
			new RegExp(`must preserve (?:${job} command|source and native completion outputs)`),
		);
	});

	it.each(["windows", "macos"])("refuses the %s job without the step", (job) => {
		const text = ciJobSource(source(), job);
		const start = text.indexOf("      - name: Test and build the desktop app");
		const end = text.indexOf("      - name: Run native transport checks", start);
		expect(start).toBeGreaterThan(0);
		expect(end).toBeGreaterThan(start);
		const without = source().replace(text, text.slice(0, start) + text.slice(end));
		expect(checkWorkflow(file, without, toolchain).join("\n")).toContain(
			`must preserve ${job} command and its execution controls`,
		);
	});

	it.each([
		["windows", "Swatinem/rust-cache@", "the selected native Rust cache"],
		["macos", "Swatinem/rust-cache@", "the selected native Rust cache"],
		["macos", "dtolnay/rust-toolchain@", "the pinned native Rust setup"],
	])("refuses the %s job when %s ignores the app", (job, action, problem) => {
		const text = ciJobSource(source(), job);
		const start = text.indexOf(`      - uses: ${action}`);
		const changed = text.slice(start).replace(` || ${cratesSelected}`, "");
		expect(changed).not.toBe(text.slice(start));
		const mutated = source().replace(text, text.slice(0, start) + changed);
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
			`must preserve ${problem}`,
		);
	});

	it.each(["windows", "macos"])("refuses to select the %s job without the app", (job) => {
		const mutated = ciJobChange(
			source(),
			job,
			`(${transport} || ${cratesSelected} || (`,
			`(${transport} || (`,
		);
		expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
			`must preserve ${job} job execution controls`,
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
	const testJobs = [
		"windows-tests",
		"windows-gate-tests",
		"windows-hub-tests",
		"windows-hub-mail-tests",
	] as const;

	it("requires all Windows workloads side by side after the core one, with separate profiles and unchanged native custody", () => {
		const current = source();
		expect(checkWorkflow(file, current, toolchain)).toEqual([]);
		const ci = jobs(current),
			tests = ci["windows-tests"],
			gate = ci["windows-gate-tests"],
			hub = ci["windows-hub-tests"],
			mail = ci["windows-hub-mail-tests"],
			core = ci.windows;
		if (!tests || !gate || !hub || !mail || !core)
			throw new Error("all Windows workloads must exist");
		const eventPrefix =
			"needs.changes.outputs.docs-only != 'true' && (github.ref == 'refs/heads/main' || (github.event_name == 'pull_request' && !github.event.pull_request.draft) || (github.event_name != 'pull_request' && ";
		const nativeTransport = "needs.changes.outputs.native-transport == 'true'";
		const storeCrash =
			"(contains(fromJSON(needs.changes.outputs.areas), 'heavy:...{./apps/hub}') || contains(fromJSON(needs.changes.outputs.areas), 'heavy:./apps/hub'))";
		const shardSelection = eventPrefix + nativeTransport + "))";
		expect(core.if).toBe(
			eventPrefix + "(" + [nativeTransport, cratesSelected, storeCrash].join(" || ") + ")))",
		);
		expect(tests.needs).toEqual(["changes", "windows"]);
		expect(tests.if).toBe("needs.windows.result == 'success' && " + shardSelection);
		expect(hub.needs).toEqual(tests.needs);
		expect(hub.if).toBe(tests.if);
		expect(mail.needs).toEqual(tests.needs);
		expect(mail.if).toBe(tests.if);
		// The gate's slow tests run unless the changes job leaves them out, as in the cheap job.
		expect(gate.needs).toEqual(tests.needs);
		expect(gate.if).toBe(
			"needs.windows.result == 'success' && needs.changes.outputs.gate-tests != 'false' && " +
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
			"windows-gate-tests",
			"windows-hub-tests",
			"windows-hub-mail-tests",
			"macos",
			"reserved",
			"reserved-windows",
			"reserved-heavy",
		]);
		// Each partition's profile decides which tests it runs, so no variable of the job does.
		for (const [name, profile, budget] of [
			["windows-tests", "windows-tests", 60],
			["windows-gate-tests", "windows-gate-tests", 60],
			["windows-hub-tests", "windows-hub-tests", 45],
			["windows-hub-mail-tests", "windows-hub-mail-tests", 45],
			["windows", "windows-core", 90],
		] as const) {
			const selected = ci[name];
			expect(selected).toBeDefined();
			if (!selected) throw new Error("Windows workload is missing");
			expect(selected["runs-on"]).toBe("windows-2025");
			expect(selected["timeout-minutes"]).toBe(budget);
			expect(
				selected.steps.find((step) => step.run === "pnpm verify --profile " + profile),
			).toEqual({
				run: "pnpm verify --profile " + profile,
				env: { TURBO_CONCURRENCY: "1" },
			});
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
			ciJobSource(current, name).replace(/^ {4}needs: .+$/m, "    needs: changes"),
			ciJobSource(current, name).replace("needs.windows.result == 'success' && ", ""),
		]) {
			const mutated = current.replace(ciJobSource(current, name), changed);
			expect(mutated).not.toBe(current);
			expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
				`must preserve ${name} job execution controls`,
			);
		}
	});

	it.each(testJobs)(
		"refuses a %s job that waits for another partition or runs without Windows",
		(name) => {
			const current = source();
			expect(checkWorkflow(file, current, toolchain)).toEqual([]);
			const needs = "needs: [changes, windows]";
			const other = testJobs.find((id) => id !== name);
			for (const [before, after] of [
				[needs, `needs: [changes, windows, ${other}]`],
				["if: needs.windows.result == 'success' && ", "if: always() && "],
			] as const) {
				const mutated = ciJobChange(current, name, before, after);
				expect(mutated).not.toBe(current);
				expect(checkWorkflow(file, mutated, toolchain).join("\n")).toContain(
					`must preserve ${name} job execution controls`,
				);
			}
		},
	);

	it.each([
		["windows", 90, 91],
		["windows-tests", 60, 61],
		["windows-gate-tests", 60, 61],
		["windows-hub-tests", 45, 30],
		["windows-hub-tests", 45, 46],
		["windows-hub-mail-tests", 45, 46],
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
		["dependency", (text) => text.replace(/^ {4}needs: .+$/m, "    needs: changes")],
		["admission", (text) => text.replace(/^ {4}if: .+$/m, "    if: false")],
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
		[
			"profile",
			(text) =>
				text.replace(/--profile windows-(?:gate-|hub-|hub-mail-)?tests/, "--profile default"),
		],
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
