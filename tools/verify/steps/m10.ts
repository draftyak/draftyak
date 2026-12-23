import { existsSync, globSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { cacheDir } from "../../../spikes/kit/repo.ts";
import type { Step, StepContext } from "../lib/registry.ts";
import { findOnPath } from "./rust.ts";

// A suite the gate runs, under the backlog item (row) that owns it. heavy: one file of the
// package's test:heavy script. cargo: the #[ignore]d cases of one of the desktop crate's test
// targets. A pending suite names the item it waits for; the change that lands it sets it to run.
export interface Suite {
	readonly id: string;
	readonly row: string;
	readonly kind: "heavy" | "cargo";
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

const cargo = (id: string, row: string, target: string, state: State = "run"): Suite => ({
	id,
	row,
	kind: "cargo",
	folder: "apps/app/src-tauri",
	file: `tests/${target}.rs`,
	state,
});

const byHand = (id: string, row: string, check: string): HandCheck => ({
	id,
	row,
	kind: "by hand",
	check,
	state: "real machine",
});

// What the desktop pilot keeps of M10. Postponed items have no cell, and neither do unit tests,
// which the test step runs.
export const cells: readonly Cell[] = Object.freeze([
	heavy("cli-payload-adversarial", "M10.2", "apps/cli", "payload-adversarial"),
	heavy("cli-payload-build", "M10.2", "apps/cli", "payload-build"),
	heavy("cli-runtime-loaders", "M10.2", "apps/cli", "runtime-loaders"),
	heavy("cli-runtime-parent-loader", "M10.2", "apps/cli", "runtime-parent-loader"),
	heavy("bundle-cli-payload", "M10.4", "tools/bundle-hub", "cli-payload"),
	heavy("bundle-native-load", "M10.4", "tools/bundle-hub", "native-load"),
	heavy("installer-upgrade", "M10.5", "tools/installers", "upgrade", pending("M10.5")),
	cargo("native-shutdown", "M10.5", "shutdown_hub", pending("M10.5")),
	heavy("cli-restore", "M10.7", "apps/cli", "recovery/restore", pending("M10.7")),
	cargo("native-backup", "M10.7", "backup", pending("M10.7")),
	cargo("native-restore", "M10.7", "restore", pending("M10.7")),
	heavy("guard-node-signature", "M10.8", "tools/release-guard", "node-signature"),
	heavy("guard-schedule", "M10.8", "tools/release-guard", "schedule"),
	heavy("guard-trusted-node", "M10.8", "tools/release-guard", "trusted-node"),
	heavy("release-dry-run", "M10.8", "tools/release-guard", "release-dry-run", pending("M10.8")),
	heavy("npm-launcher", "M10.10", "tools/packaging", "npm"),
	heavy("installed-cli-argv", "M10.10", "tools/packaging", "installed-cli-argv", pending("M10.10")),
	heavy("compiled-doctor", "M10.11", "tools/doctor", "compiled-consumer", pending("M10.11")),
	heavy("desktop-assertions", "M10.14", "tools/release-guard", "desktop", pending("M10.14")),
	byHand("windows-install", "M10.5", "Windows: install, upgrade while running, key store"),
	byHand("macos-install", "M10.5", "Apple silicon: install, upgrade while running, key store"),
	byHand("ubuntu-install", "M10.5", "Ubuntu 24.04: install, upgrade while running, key store"),
	byHand("windows-restore", "M10.7", "Windows: restore a backup on a second machine"),
	byHand("macos-restore", "M10.7", "Apple silicon: restore a backup on a second machine"),
	byHand("ubuntu-restore", "M10.7", "Ubuntu 24.04: restore a backup on a second machine"),
	byHand("cross-system-restore", "M10.7", "restore a backup on a machine with another system"),
]);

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

// The release-guard suites read the bundled Node from fetch-node's cache and never download it.
function suiteEnv({ root, env }: StepContext): NodeJS.ProcessEnv {
	const versions = readFileSync(path.join(root, "tools/fetch-node/versions.json"), "utf8");
	const { bundled } = JSON.parse(versions) as { bundled: string };
	const cache = cacheDir(env);
	return {
		DRAFTYAK_STRICT_SKIPS: "1",
		DRAFTYAK_CACHE_DIR: cache,
		DRAFTYAK_TEST_NODE_CACHE: path.join(cache, "node", bundled),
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

// cargo exits with 0 when a target has no ignored case, so its totals must show some that passed.
async function runCargo(ctx: StepContext, { file }: Suite): Promise<Verdict> {
	const command = findOnPath("cargo", ctx.env);
	if (command === undefined) return failed("cargo not found on PATH");
	const target = path.basename(file, ".rs");
	const selected = ["--manifest-path", "crates/Cargo.toml", "-p", "draftyak-desktop"];
	const args = ["test", "--locked", ...selected, "--test", target, "--", "--ignored"];
	const { code, stdout, stderr } = await ctx.capture(command, args, { env: suiteEnv(ctx) });
	console.log(`${stderr}${stdout}`.trimEnd());
	if (code !== 0) return failed(`exit code ${code}`);
	const totals = /^test result: ok\. (\d+) passed; 0 failed; 0 ignored;/m.exec(stdout);
	const tests = Number(totals?.[1] ?? 0);
	return tests > 0 ? passed(tests) : failed("no ignored case ran");
}

async function settle(ctx: StepContext, cell: Cell): Promise<Verdict> {
	if (cell.kind === "by hand") return { status: "real machine", detail: cell.check };
	const file = `${cell.folder}/${cell.file}`;
	const exists = existsSync(path.join(ctx.root, file));
	if (cell.state !== "run") {
		const detail = exists
			? "the file is there now: set it to run"
			: `waits for ${cell.state.pending}`;
		return { status: "pending", detail: `${file}: ${detail}` };
	}
	console.log(`\n${label}: ${cell.id}`);
	let verdict: Verdict;
	try {
		if (!exists) verdict = failed("the file doesn't exist");
		else verdict = await (cell.kind === "heavy" ? runHeavy : runCargo)(ctx, cell);
	} catch (error) {
		verdict = failed(error instanceof Error ? error.message : String(error));
	}
	return { ...verdict, detail: `${file}: ${verdict.detail}` };
}

function tableProblems(root: string, table: readonly Cell[]): string[] {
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
