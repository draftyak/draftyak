import { existsSync, globSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { withoutReservedTests } from "../../../reserved-tests.ts";
import { cacheDir } from "../../../spikes/kit/repo.ts";
import type { Step, StepContext } from "../lib/registry.ts";

// A suite under the backlog item (row) that owns it. heavy: one file of the package's test:heavy
// script, which the gate runs. unit: one file of its unit tier, which the test step runs, so the
// gate only checks that it exists. A pending suite names the item it waits for; the change that
// lands it sets it to run, and m10.test.ts fails until then.
export interface Suite {
	readonly id: string;
	readonly row: string;
	readonly kind: "heavy" | "unit";
	readonly folder: string;
	readonly file: string;
	readonly state: "run" | { readonly pending: string };
}

// A check a person does on a real machine before the release candidate; the gate only lists it.
export interface HandCheck {
	readonly id: string;
	readonly row: string;
	readonly kind: "by hand";
	readonly check: string;
	readonly state: "real machine";
}

export type Cell = Suite | HandCheck;

type State = Suite["state"];
const pending = (item: string): State => ({ pending: item });

const heavy = (
	id: string,
	row: string,
	folder: string,
	name: string,
	state: State = "run",
): Suite => ({ id, row, kind: "heavy", folder, file: `test/${name}.heavy.test.ts`, state });

const unit = (
	id: string,
	row: string,
	folder: string,
	file: string,
	state: State = "run",
): Suite => ({ id, row, kind: "unit", folder, file, state });

const byHand = (id: string, row: string, check: string): HandCheck => ({
	id,
	row,
	kind: "by hand",
	check,
	state: "real machine",
});

// What the desktop pilot keeps of M10. The desktop crate's ignored cases have no cell of their own:
// the backlog has the upgrade and restore suites run them, under a test identity.
export const cells: readonly Cell[] = Object.freeze([
	unit("cli-outbox", "M10.2", "apps/cli", "test/commands/outbox.test.ts", pending("M10.2")),
	unit("cli-doctor-offline", "M10.2", "apps/cli", "test/doctor/offline.test.ts"),
	heavy("cli-build-provenance", "M10.2", "apps/cli", "build-provenance"),
	heavy("cli-payload-adversarial", "M10.2", "apps/cli", "payload-adversarial"),
	heavy("cli-payload-build", "M10.2", "apps/cli", "payload-build"),
	heavy("cli-runtime-loaders", "M10.2", "apps/cli", "runtime-loaders"),
	heavy("cli-runtime-parent-loader", "M10.2", "apps/cli", "runtime-parent-loader"),
	unit("bundle-pilot", "M10.4", "tools/bundle-hub", "test/pilot-bundle.test.ts"),
	unit("bundle-signing", "M10.4", "tools/bundle-hub", "test/signing.test.ts", pending("M10.4")),
	heavy("bundle-cli-payload", "M10.4", "tools/bundle-hub", "cli-payload"),
	heavy("bundle-native-load", "M10.4", "tools/bundle-hub", "native-load"),
	unit("installer-overlay", "M10.5", "tools/installers", "test/overlay.test.ts"),
	unit("installer-stage", "M10.5", "tools/installers", "test/stage.test.ts"),
	unit("installer-hooks", "M10.5", "tools/installers", "test/hooks.test.ts"),
	unit("installer-build", "M10.5", "tools/installers", "test/build.test.ts"),
	unit(
		"translocation",
		"M10.5",
		"tools/installers",
		"test/translocation.test.ts",
		pending("M10.5"),
	),
	unit(
		"local-network",
		"M10.5",
		"tools/installers",
		"test/local-network.test.ts",
		pending("M10.5"),
	),
	heavy("installer-upgrade", "M10.5", "tools/installers", "upgrade", pending("M10.5")),
	unit("hub-restore", "M10.7", "apps/hub", "test/recovery/backup-install.test.ts"),
	unit("cli-restore-unit", "M10.7", "apps/cli", "test/recovery/restore.test.ts", pending("M10.7")),
	heavy("cli-restore", "M10.7", "apps/cli", "recovery/restore", pending("M10.7")),
	unit("web-backup", "M10.7", "apps/web", "test/recovery/backup.test.ts", pending("M10.7")),
	unit("web-restore", "M10.7", "apps/web", "test/recovery/restore.test.ts", pending("M10.7")),
	unit("workflow-policy-1", "M10.8", "tools/ci-checks", "src/workflow-policy.1.test.ts"),
	unit("workflow-policy-2", "M10.8", "tools/ci-checks", "src/workflow-policy.2.test.ts"),
	unit("workflow-policy-3", "M10.8", "tools/ci-checks", "src/workflow-policy.3.test.ts"),
	unit("release-workflow", "M10.8", "tools/ci-checks", "src/release-workflow.test.ts"),
	unit("guard-pilot-surfaces", "M10.8", "tools/release-guard", "test/pilot-surfaces.test.ts"),
	unit("guard-desktop-scope", "M10.8", "tools/release-guard", "test/desktop-scope.test.ts"),
	heavy("guard-node-signature", "M10.8", "tools/release-guard", "node-signature"),
	unit("guard-notices", "M10.8", "tools/release-guard", "test/sbom.test.ts"),
	heavy("guard-notices-real", "M10.8", "tools/release-guard", "sbom"),
	heavy("guard-schedule", "M10.8", "tools/release-guard", "schedule"),
	heavy("guard-trusted-node", "M10.8", "tools/release-guard", "trusted-node"),
	heavy("release-dry-run", "M10.8", "tools/release-guard", "release-dry-run", pending("M10.8")),
	unit("launcher", "M10.10", "tools/packaging", "test/launcher.test.ts"),
	unit("launcher-callers", "M10.10", "tools/packaging", "test/launcher-callers.test.ts"),
	unit("launcher-key", "M10.10", "tools/packaging", "test/launcher-key.test.ts"),
	unit("launcher-renderer", "M10.10", "tools/packaging", "test/launcher-renderer.test.ts"),
	heavy("npm-launcher", "M10.10", "tools/packaging", "npm"),
	heavy("installed-cli-argv", "M10.10", "tools/packaging", "installed-cli-argv", pending("M10.10")),
	heavy("compiled-doctor", "M10.11", "tools/doctor", "compiled-consumer"),
	unit("verify-m10", "M10.12", "tools/verify", "test/m10.test.ts"),
	unit("hub-dev-key-class", "M10.14", "apps/hub", "test/authz/dev-key-class.test.ts"),
	unit(
		"desktop-assertions-unit",
		"M10.14",
		"tools/release-guard",
		"test/desktop.test.ts",
		pending("M10.14"),
	),
	heavy("desktop-assertions", "M10.14", "tools/release-guard", "desktop", pending("M10.14")),
	byHand("windows-install", "M10.5", "Windows: install, upgrade while running, key store"),
	byHand("macos-install", "M10.5", "Apple silicon: install, upgrade while running, key store"),
	byHand("ubuntu-install", "M10.5", "Ubuntu 24.04: install, upgrade while running, key store"),
	byHand("windows-restore", "M10.7", "Windows: restore a backup on a second machine"),
	byHand("macos-restore", "M10.7", "Apple silicon: restore a backup on a second machine"),
	byHand("ubuntu-restore", "M10.7", "Ubuntu 24.04: restore a backup on a second machine"),
	byHand("cross-system-restore", "M10.7", "restore a backup on a machine with another system"),
]);

// The items the backlog postpones for the desktop pilot.
const postponed = ["M10.3", "M10.6", "M10.9", "M10.13a", "M10.13b", "M10.13c"];

// All heavy suites of these packages belong to the gate, so one that no cell names fails it.
const packages = [
	"apps/cli",
	"tools/bundle-hub",
	"tools/doctor",
	"tools/installers",
	"tools/packaging",
	"tools/release-guard",
];

const label = "verify:m10";
// Vitest resolves this against the package folder. .cache/ is git-ignored.
const reportFile = ".cache/verify-m10.json";

interface Report {
	readonly testResults: readonly {
		readonly name: string;
		readonly assertionResults: readonly { readonly status: string; readonly fullName: string }[];
	}[];
}

interface Verdict {
	readonly status: "passed" | "failed" | "pending" | "real machine";
	readonly detail: string;
}

const failed = (detail: string): Verdict => ({ status: "failed", detail });
const passed = (tests: number): Verdict => ({
	status: "passed",
	detail: `${tests} ${tests === 1 ? "test" : "tests"}`,
});

const slashed = (file: string): string => file.replaceAll("\\", "/");

// The release-guard suites read the bundled Node from fetch-node's cache and never download it. Without
// DRAFTYAK_RESERVED_TESTS, as in every gate's heavy step.
function suiteEnv({ root, env }: StepContext): NodeJS.ProcessEnv {
	const versions = readFileSync(path.join(root, "tools/fetch-node/versions.json"), "utf8");
	const { bundled } = JSON.parse(versions) as { bundled: string };
	const cache = cacheDir(env);
	return {
		DRAFTYAK_STRICT_SKIPS: "1",
		DRAFTYAK_CACHE_DIR: cache,
		DRAFTYAK_TEST_NODE_CACHE: path.join(cache, "node", bundled),
		...withoutReservedTests(env),
	};
}

// Exit code 0 isn't enough: turbo passes a package without the script, the heavy tier passes when
// no file matches, and most of these packages ignore DRAFTYAK_STRICT_SKIPS. So the suite's report
// must show that this file ran and that every test in it passed. A requires: tag's skip fails too:
// cases for another system need a suite and a cell of their own.
async function runHeavy(ctx: StepContext, { folder, file }: Suite): Promise<Verdict> {
	const manifest = readFileSync(path.join(ctx.root, folder, "package.json"), "utf8");
	const { scripts } = JSON.parse(manifest) as { scripts?: Readonly<Record<string, string>> };
	if (!scripts?.["test:heavy"]) return failed(`${folder} has no test:heavy script`);
	const report = path.join(ctx.root, folder, reportFile);
	rmSync(report, { force: true });
	const args = [
		"run",
		"test:heavy",
		`--filter=./${folder}`,
		"--concurrency=1",
		"--",
		file,
		"--reporter=default",
		"--reporter=json",
		`--outputFile=${reportFile}`,
	];
	const code = await ctx.turbo(args, { env: suiteEnv(ctx) });
	if (!existsSync(report)) return failed(`no test report (exit code ${code})`);
	const { testResults } = JSON.parse(readFileSync(report, "utf8")) as Report;
	rmSync(report);
	const ran = testResults.map(({ name }) => slashed(name));
	if (ran.length !== 1 || !ran[0]?.endsWith(`/${folder}/${file}`)) {
		return failed(`the run covered ${ran.join(", ") || "no file"}`);
	}
	const tests = testResults.flatMap(({ assertionResults }) => assertionResults);
	const missed = tests.filter(({ status }) => status !== "passed");
	for (const { status, fullName } of missed) console.log(`${label}: ${status}: ${fullName}`);
	if (missed.length > 0) {
		return failed(`${missed.length} of ${tests.length} tests failed or were skipped`);
	}
	if (code !== 0) return failed(`exit code ${code}`);
	return tests.length > 0 ? passed(tests.length) : failed("no tests");
}

// As in vitest.shared.ts: the unit tier leaves out the files of the other tiers.
const inUnitTier = (file: string): boolean =>
	file.endsWith(".test.ts") && !/\.(?:heavy|live|device)\.test\.ts$/.test(file);

async function settle(ctx: StepContext, cell: Cell): Promise<Verdict> {
	if (cell.kind === "by hand") return { status: "real machine", detail: cell.check };
	const file = `${cell.folder}/${cell.file}`;
	if (cell.kind === "unit" && !inUnitTier(file)) {
		return failed(`${file}: the unit tier doesn't run it`);
	}
	const exists = existsSync(path.join(ctx.root, file));
	if (cell.state !== "run") {
		const detail = exists
			? "the file is there now: set it to run"
			: `waits for ${cell.state.pending}`;
		return { status: "pending", detail: `${file}: ${detail}` };
	}
	if (!exists) return failed(`${file}: the file doesn't exist`);
	if (cell.kind === "unit") return { status: "passed", detail: `${file}: runs in the test step` };
	console.log(`\n${label}: ${cell.id}`);
	let verdict: Verdict;
	try {
		verdict = await runHeavy(ctx, cell);
	} catch (error) {
		verdict = failed(error instanceof Error ? error.message : String(error));
	}
	return { ...verdict, detail: `${file}: ${verdict.detail}` };
}

export function tableProblems(root: string, table: readonly Cell[]): string[] {
	const ids = table.map(({ id }) => id);
	const repeated = ids.filter((id, index) => ids.indexOf(id) !== index);
	const named = new Set(
		table.flatMap((cell) => (cell.kind === "heavy" ? [`${cell.folder}/${cell.file}`] : [])),
	);
	const patterns = packages.map((folder) => `${folder}/**/*.heavy.test.ts`);
	const suites = globSync(patterns, { cwd: root, exclude: ["**/node_modules"] }).map(slashed);
	return [
		...repeated.map((id) => `two cells are called ${id}`),
		...suites
			.filter((file) => !named.has(file))
			.toSorted()
			.map((file) => `no cell runs ${file}`),
	];
}

// The M10 suites, one at a time. The step fails when a suite fails, skips a test or is missing, and
// while one is pending. Checks for a real machine are listed as open and don't fail it.
export function gateStep(table: readonly Cell[] = cells): Step {
	return {
		name: "m10",
		order: 45,
		profiles: [],
		async run(ctx) {
			const problems = tableProblems(ctx.root, table);
			const results: (Verdict & { readonly cell: Cell })[] = [];
			for (const cell of table) results.push({ ...(await settle(ctx, cell)), cell });

			const width = Math.max(...table.map(({ id }) => id.length));
			console.log(`\n${label}: ${table.length} cells`);
			for (const { cell, status, detail } of results) {
				const columns = [status.padEnd(12), cell.row.padEnd(6), cell.id.padEnd(width), detail];
				console.log(`  ${columns.join("  ")}`);
			}
			const count = (status: Verdict["status"]): number =>
				results.filter((result) => result.status === status).length;
			const counts = `${count("passed")} passed, ${count("failed")} failed, ${count("pending")} pending`;
			const open = `${count("real machine")} open for a person on a real machine before the release candidate`;
			console.log(`${label}: ${counts}, ${open}`);
			console.log(`${label}: postponed, not part of this gate: ${postponed.join(", ")}`);

			const failures = results
				.filter(({ status }) => status === "failed")
				.map(({ cell }) => cell.id);
			const waiting = table.flatMap(({ id, state }) =>
				typeof state === "object" ? [`${id} (${state.pending})`] : [],
			);
			if (failures.length > 0) problems.push(`failed: ${failures.join(", ")}`);
			if (waiting.length > 0) problems.push(`pending: ${waiting.join(", ")}`);
			return problems.length === 0
				? { status: "passed" }
				: { status: "failed", reason: problems.join("; ") };
		},
	};
}

export const step: Step = gateStep();
