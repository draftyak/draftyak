import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkWorkflow } from "./workflow-policy.ts";
import { parseYaml, type Yaml } from "./yaml.ts";

const read = (file: string): string =>
	readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const file = ".github/workflows/ci.yml";
const source = read(file);
const toolchain = /^channel\s*=\s*"([^"]+)"/m.exec(read("rust-toolchain.toml"))?.[1] ?? "";
const gateName = "Require selected Hub crash recovery on Windows and macOS";
const hub =
	"(contains(fromJSON(needs.changes.outputs.areas), 'heavy:...{./apps/hub}') || contains(fromJSON(needs.changes.outputs.areas), 'heavy:./apps/hub'))";
const nonDocs = "needs.changes.outputs.docs-only != 'true'";
const ready = "(github.event_name != 'pull_request' || !github.event.pull_request.draft)";
const native = "needs.changes.outputs.native-transport == 'true'";
const crates = "contains(fromJSON(needs.changes.outputs.areas), 'rust:crates')";
const selected = `${nonDocs} && ${ready} && ${hub}`;
const run = (...files: readonly string[]) =>
	[
		'node "$GITHUB_WORKSPACE/node_modules/vitest/vitest.mjs" run \\',
		...files.map((file) => `  ${file} \\`),
		"  --mode heavy --maxWorkers=1 --reporter=default --passWithNoTests=false \\",
		"  --exclude '**/*siwc*/**' --exclude '**/*siwc*' \\",
		"  --exclude '**/*dynamic-agent*' --exclude '**/*dynamic_agent*'",
		"",
	].join("\n");
const storeCrash = run("test/model/store-crash-recovery.heavy.test.ts");
const supervisor = run(
	"test/plugins/supervisor.heavy.test.ts",
	"test/plugins/supervisor-platform.heavy.test.ts",
);

function map(value: Yaml | undefined): Record<string, Yaml> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Expected workflow mapping");
	}
	return value;
}

const workflow = map(parseYaml(source).value);
const jobs = map(workflow.jobs);

function definition(name: string) {
	return map(jobs[name]);
}

function steps(name: string) {
	const value = definition(name).steps;
	if (!Array.isArray(value)) throw new Error("Missing workflow steps");
	return value.map(map);
}

// The committed workflow with only the gate step edited. A renamed step, or an edit that changes
// nothing, throws instead of checking the committed text again.
function editGate(edit: (step: string) => string): string {
	const start = source.indexOf(`      - name: ${gateName}\n`);
	const end = source.indexOf("\n      - ", start) + 1;
	if (start < 0 || end === 0) throw new Error("Missing Hub crash gate step");
	const step = source.slice(start, end);
	const edited = edit(step);
	if (edited === step) throw new Error("Unchanged Hub crash gate step");
	return source.slice(0, start) + edited + source.slice(end);
}

describe("selected Hub store process-crash coverage", () => {
	it("keeps the ordinary shell, existing jobs and source-bound aggregation", () => {
		expect(map(map(workflow.defaults).run).shell).toBe("bash");
		expect(Object.keys(jobs)).toEqual([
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
		expect(definition("required").needs).toEqual([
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
		expect(definition("required").if).toBe("always()");
		expect(definition("windows")["runs-on"]).toBe("windows-2025");
		expect(definition("macos")["runs-on"]).toBe("macos-15");
	});

	it("admits selected Hub work without weakening draft or documentation conditions", () => {
		expect(definition("windows").if).toBe(
			`${nonDocs} && (github.ref == 'refs/heads/main' || (github.event_name == 'pull_request' && !github.event.pull_request.draft) || (github.event_name != 'pull_request' && (${native} || ${crates} || ${hub})))`,
		);
		expect(definition("macos").if).toBe(
			`${nonDocs} && ${ready} && (${native} || ${crates} || ${hub})`,
		);
		// The reserved suites hold nothing of the app's.
		expect(definition("reserved-windows").if).toBe(
			`${nonDocs} && (github.ref == 'refs/heads/main' || (github.event_name == 'pull_request' && !github.event.pull_request.draft) || (github.event_name != 'pull_request' && (${native} || ${hub})))`,
		);
	});

	it.each([
		["windows", "store-crash", storeCrash],
		["windows", "plugin-supervisor", supervisor],
		["macos", "store-crash", storeCrash],
		["macos", "plugin-supervisor", supervisor],
	])("runs the exact selected heavy files on %s in %s and refuses zero tests", (name, id, run) => {
		const all = steps(name);
		const selectedSteps = all.filter((step) => step.id === id);
		expect(selectedSteps).toHaveLength(1);
		expect(
			Object.fromEntries(Object.entries(selectedSteps[0] ?? {}).filter(([key]) => key !== "name")),
		).toEqual({
			id,
			if: hub,
			"working-directory": "apps/hub",
			env: { DRAFTYAK_STRICT_SKIPS: "1" },
			run,
		});
		const install = all.findIndex((step) => step.run === "pnpm install --frozen-lockfile");
		expect(install).toBeGreaterThanOrEqual(0);
		expect(install).toBeLessThan(all.findIndex((step) => step.id === id));
		expect(all.find((step) => step.id === "native")?.if).toBe(native);
	});

	it.each(["windows", "macos"])("refuses a missing or narrowed supervisor step on %s", (name) => {
		const file = ".github/workflows/ci.yml";
		const text = source.replaceAll("\r\n", "\n");
		expect(checkWorkflow(file, text, "1.95.0")).toEqual([]);
		const start = text.indexOf(`\n  ${name}:\n`);
		for (const [before, after] of [
			["id: plugin-supervisor", "id: other"],
			["            test/plugins/supervisor-platform.heavy.test.ts \\\n", ""],
		] as const) {
			const at = text.indexOf(before, start);
			expect(at).toBeGreaterThan(start);
			const changed = text.slice(0, at) + after + text.slice(at + before.length);
			expect(checkWorkflow(file, changed, "1.95.0").join("\n")).toContain(
				`must preserve ${name} command and its execution controls`,
			);
		}
	});

	it("keeps Mac native work conditional when only the Hub suite is selected", () => {
		const all = steps("macos");
		const conditions: readonly [string, (step: Record<string, Yaml>) => boolean][] = [
			[native, (step) => step.run === "node tools/ci-checks/src/native-transport.ts platform"],
			[`${native} || ${crates}`, (step) => String(step.uses).startsWith("dtolnay/rust-toolchain@")],
			[`${native} || ${crates}`, (step) => String(step.uses).startsWith("Swatinem/rust-cache@")],
			[crates, (step) => step.id === "desktop-app"],
			[native, (step) => step.id === "native"],
		];
		for (const [condition, predicate] of conditions) {
			const matching = all.filter(predicate);
			expect(matching).toHaveLength(1);
			expect(matching[0]?.if).toBe(condition);
		}
	});

	it("requires both selected platforms before the unchanged receipt report", () => {
		const all = steps("required");
		const gate = all.findIndex((step) => step.name === gateName);
		const report = all.findIndex(
			(step) => step.run === "node tools/ci-checks/src/verification-receipt.ts report",
		);
		expect(gate).toBeGreaterThanOrEqual(0);
		expect(report).toBeGreaterThan(gate);
		expect(all[gate]?.if).toBe(selected);
		expect(all[gate]?.env).toEqual({
			WINDOWS_RESULT: "${{ needs.windows.result }}",
			MACOS_RESULT: "${{ needs.macos.result }}",
		});
		expect(all[gate]?.run).toBe(
			`node --input-type=module -e 'if (process.env.WINDOWS_RESULT !== "success" || process.env.MACOS_RESULT !== "success") process.exit(1)'`,
		);
		expect(all[report]?.env).toEqual({
			CI_NEEDS: "${{ toJSON(needs) }}",
			CI_HEAD_SHA: "${{ github.event.pull_request.head.sha || github.sha }}",
			CI_BASE_SHA: "${{ github.event.pull_request.base.sha || github.event.before }}",
			CI_PR_DRAFT: "${{ github.event.pull_request.draft == true }}",
		});
	});

	it.each([
		["both successful", "success", "success", 0],
		["Windows failure", "failure", "success", 1],
		["macOS failure", "success", "failure", 1],
		["Windows skipped", "skipped", "success", 1],
		["macOS skipped", "success", "skipped", 1],
		["Windows empty", "", "success", 1],
		["macOS empty", "success", "", 1],
	] as const)(
		"enforces %s through the actual required Hub crash gate",
		(_name, windows, macos, status) => {
			const gate = steps("required").find((step) => step.name === gateName);
			const program =
				/^node --input-type=module -e '(if \(process\.env\.WINDOWS_RESULT !== "success" (?:\|\||&&) process\.env\.MACOS_RESULT !== "success"\) process\.exit\(1\))'$/.exec(
					String(gate?.run),
				)?.[1];
			if (program === undefined) throw new Error("Unknown fixed Hub crash gate program");
			const result = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
				env: { WINDOWS_RESULT: windows, MACOS_RESULT: macos },
				windowsHide: true,
				stdio: ["ignore", "pipe", "pipe"],
				encoding: "utf8",
			});
			expect(result.error).toBeUndefined();
			expect(result.signal).toBeNull();
			expect(result.status).toBe(status);
			expect(result.stdout).toBe("");
			expect(result.stderr).toBe("");
		},
	);

	it("accepts the committed workflow", () => {
		expect(checkWorkflow(file, source, toolchain)).toEqual([]);
	});

	it.each([
		["a missing gate", (_: string) => ""],
		["a missing Windows result", (step: string) => step.replace(/^ +WINDOWS_RESULT: .*\n/m, "")],
		["a missing macOS result", (step: string) => step.replace(/^ +MACOS_RESULT: .*\n/m, "")],
		["an assumed macOS result", (step: string) => step.replace(/( MACOS_RESULT: ).*/, "$1success")],
		["a condition that is never true", (step: string) => step.replace(/^( +if: ).*/m, "$1false")],
		["an ignored failure", (step: string) => `${step}        continue-on-error: true\n`],
		[
			"a command that needs only one platform",
			(step: string) => step.replace('"success" ||', '"success" &&'),
		],
		[
			"a command that always exits 0",
			(step: string) => step.replace("process.exit(1)", "process.exit(0)"),
		],
	])("refuses %s", (_name, edit) => {
		expect(checkWorkflow(file, editGate(edit), toolchain).join("\n")).toContain(
			"must preserve required command and its execution controls",
		);
	});
});
