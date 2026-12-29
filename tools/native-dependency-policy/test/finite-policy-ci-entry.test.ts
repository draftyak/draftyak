import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Fixed-entry wiring only. The tools, the inputs and the dependency graph are invented; the entry
// and what it decides with them are the real ones, on the repository's own policy file.
const entry = fileURLToPath(new URL("../src/finite-policy-ci.ts", import.meta.url));
const preload = new URL("./fixtures/finite-policy-entry/preload.mjs", import.meta.url).href;
const repository = path.resolve(path.dirname(entry), "../../..");
type Row = Record<string, unknown>;
let root: string, parent: string, childrenJoined: boolean;

beforeEach(async () => {
	parent = await fs.realpath(os.tmpdir());
	root = await fs.realpath(await fs.mkdtemp(path.join(parent, "draftyak-entry-test-")));
	await fs.mkdir(path.join(root, "cargo-home"));
	childrenJoined = true;
});
afterEach(async () => {
	expect(childrenJoined).toBe(true);
	expect(
		path.dirname(root) === parent && path.basename(root).startsWith("draftyak-entry-test-"),
	).toBe(true);
	const info = await fs.lstat(root);
	expect(info.isDirectory() && !info.isSymbolicLink() && (await fs.realpath(root)) === root).toBe(
		true,
	);
	await fs.rm(root, { recursive: true, force: false });
	let absent = false;
	try {
		await fs.lstat(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") absent = true;
		else throw error;
	}
	expect(absent).toBe(true);
});
function environment(mode: string): NodeJS.ProcessEnv {
	return {
		HOME: root,
		USERPROFILE: root,
		TEMP: root,
		TMP: root,
		TMPDIR: root,
		CARGO: path.join(root, "cargo"),
		CARGO_HOME: path.join(root, "cargo-home"),
		RUSTUP_HOME: path.join(root, "rustup"),
		RUSTUP_TOOLCHAIN: "test-only-toolchain",
		CARGO_NET_OFFLINE: "true",
		CARGO_TERM_COLOR: "never",
		NO_COLOR: "1",
		PATH: path.join(root, "search"),
		// Windows needs its real folder for random numbers.
		SystemRoot: process.env.SystemRoot ?? path.join(root, "system"),
		DRAFTYAK_CARGO_DENY: path.join(root, "deny"),
		DRAFTYAK_TEST_SELECTOR: "must-not-forward",
		TEST_ONLY_POLICY_ENTRY_ROOT: root,
		TEST_ONLY_POLICY_ENTRY_TRACE: path.join(root, "trace.json"),
		TEST_ONLY_POLICY_ENTRY_CASE: mode,
	};
}
function parsed(text: string): Row | null {
	try {
		const value: unknown = JSON.parse(text);
		return value !== null && typeof value === "object" && !Array.isArray(value)
			? (value as Row)
			: null;
	} catch {
		return null;
	}
}
async function run(
	mode = "success",
	adjust?: (env: NodeJS.ProcessEnv) => void,
	operands: string[] = [],
	imported = false,
) {
	const env = environment(mode);
	adjust?.(env);
	const args = [
		"--import",
		preload,
		...(imported
			? [
					"--input-type=module",
					"--eval",
					`await import(${JSON.stringify(new URL("../src/finite-policy-ci.ts", import.meta.url).href)})`,
				]
			: [entry, ...operands]),
	];
	childrenJoined = false;
	const child = spawnSync(process.execPath, args, {
		cwd: repository,
		env,
		shell: false,
		windowsHide: true,
		encoding: "utf8",
		timeout: 25_000,
		maxBuffer: 131072,
	});
	childrenJoined = !child.error && child.signal === null && Number.isInteger(child.status);
	expect(childrenJoined).toBe(true);
	const diagnosticCodes = [
		...new Set((child.stderr ?? "").match(/\b(?:ERR_[A-Z_]+|TEST_ONLY_[A-Z_]+)\b/g) ?? []),
	];
	expect(diagnosticCodes).toEqual([]);
	let trace: Row | null = null;
	try {
		trace = parsed(await fs.readFile(path.join(root, "trace.json"), "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return {
		status: child.status,
		stdout: typeof child.stdout === "string" ? child.stdout : "",
		stderr: typeof child.stderr === "string" ? child.stderr : "",
		trace,
	};
}
function refusal(code: string, resourcesKnown = true): Row {
	return {
		code,
		refused: true,
		resourcesKnown,
		resourcesComplete: resourcesKnown,
		processUnconfirmed: false,
		resourceUncertain: !resourcesKnown,
	};
}
function entryRefused(result: Awaited<ReturnType<typeof run>>): void {
	expect(result.status !== null && result.status !== 0).toBe(true);
	expect(result.stdout.length === 0).toBe(true);
	expect(parsed(result.stderr)).toEqual(refusal("FINITE_POLICY_CI_ENTRY_REFUSED", false));
}

describe("fixed policy CI entry with TEST_ONLY service substitutions", () => {
	it("keeps importing the actual module inert", async () => {
		const result = await run("success", undefined, [], true);
		expect(result.status).toBe(0);
		expect(result.trace === null && result.stdout.length === 0 && result.stderr.length === 0).toBe(
			true,
		);
	});
	it.each(["CARGO", "CARGO_HOME", "DRAFTYAK_CARGO_DENY"])(
		"refuses a missing or relative %s before any service constructor",
		async (key) => {
			for (const value of [undefined, "relative"]) {
				const result = await run("success", (env) => {
					if (value === undefined) delete env[key];
					else env[key] = value;
				});
				entryRefused(result);
				expect(result.trace === null).toBe(true);
			}
		},
	);
	it("refuses an extra operand before constructors", async () => {
		const result = await run("success", undefined, ["unexpected"]);
		entryRefused(result);
		expect(result.trace === null).toBe(true);
	});
	it("audits the locked graph with the approved policy in a sealed environment", async () => {
		const result = await run();
		expect(result.stderr).toBe("");
		expect(result.status).toBe(0);
		expect(result.stdout).toBe(
			"  |  advisories ok\nAccepted until 2027-01-31T23:59:59.000Z: RUSTSEC-2024-0370 (proc-macro-error 1.0.4), RUSTSEC-2024-0429 (glib 0.18.5)\n",
		);
		const { DRAFTYAK_CARGO_DENY, SystemRoot, ...forwarded } = environment("success");
		const env = Object.fromEntries(
			Object.entries({ ...forwarded, SYSTEMROOT: SystemRoot }).filter(
				([name]) => !/^(?:DRAFTYAK|TEST_ONLY)_/.test(name),
			),
		);
		const manifest = path.join(repository, "crates/Cargo.toml");
		expect(result.trace?.inputs).toEqual([repository, env.CARGO_HOME]);
		expect(result.trace?.deny).toBe(DRAFTYAK_CARGO_DENY);
		expect(result.trace?.commands).toEqual([
			{
				id: "full-locked-metadata",
				executable: env.CARGO,
				args: expect.arrayContaining([manifest, "--locked", "--all-features"]),
				cwd: repository,
				env,
			},
			{
				id: "finite-policy-check",
				executable: DRAFTYAK_CARGO_DENY,
				args: expect.arrayContaining([manifest, "--locked", "--all-features", "check"]),
				cwd: repository,
				env,
			},
		]);
		const policy = await fs.readFile(path.join(repository, "crates/deny.toml"), "utf8");
		expect(result.trace?.config).toBe(policy.replace('    { name = "reqwest" },\n', ""));
	});
	it("fails with the audit's exit code and none of its text read as a CI command", async () => {
		const result = await run("finding");
		expect(result.status).toBe(1);
		expect(result.stdout).toBe(
			"  | error[unsound]: a third advisory\n  | ::error::injected\n  |  advisories FAILED\n",
		);
	});
	it.each([
		[
			"another version of a crate with a known advisory",
			"other-version",
			"FINITE_POLICY_CI_ADVISORIES",
			"RUSTSEC-2024-0429 is accepted only for glib 0.18.5 from crates.io; crates/Cargo.lock has 0.18.6 from registry+https://github.com/rust-lang/crates.io-index.",
			["full-locked-metadata"],
		],
		[
			"any run after the last day",
			"expired",
			"FINITE_POLICY_CI_EXPIRED",
			"The known advisories were accepted until 2027-01-31T23:59:59.000Z; each one needs a new decision.",
			undefined,
		],
	])("refuses %s before the audit and says why", async (_, mode, code, sentence, commands) => {
		const result = await run(mode);
		expect(result.status).toBe(1);
		expect(result.stdout).toBe("");
		const [problem, summary] = result.stderr.split("\n");
		expect(problem).toBe(sentence);
		expect(parsed(summary ?? "")).toEqual(refusal(code));
		const started = result.trace?.commands as readonly Row[] | undefined;
		expect(started?.map(({ id }) => id)).toEqual(commands);
	});
	it("maps an unknown service throw to a fixed nonzero refusal without exposing its payload", async () => {
		entryRefused(await run("throw"));
	});
});
