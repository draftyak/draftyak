import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { ALLOWED_CRATES } from "../lib/allowed.ts";
import type { Step, StepContext, StepOutcome } from "../lib/registry.ts";

const exe = process.platform === "win32" ? ".exe" : "";
const appManifest = "apps/app/src-tauri/Cargo.toml";

// What cargo test runs of the desktop app, by Cargo feature: its library and each file in tests/.
// Every system takes its runs from here, and a test file that is missing here fails the step.
const appTests: Readonly<Record<string, readonly string[]>> = {
	"desktop-tests": [
		"--lib",
		"backup",
		"bundled_hub",
		"restore",
		"shell_acl",
		"sidecar",
		"window_security",
	],
	// The library once more with its windows and its tray, whose own tests need both.
	"desktop,desktop-tests": ["--lib"],
	desktop: ["app_start", "shutdown_hub"],
	"native-engine-tests": ["approval_window"],
};

// The app's tests that only run when asked, because they need the built hub or a desktop. A test
// file with such tests that is missing here fails the step too. `systems` are those that have some.
const askedTests: readonly {
	readonly features: string;
	readonly targets: readonly string[];
	readonly systems?: readonly NodeJS.Platform[];
}[] = [
	{ features: "desktop-tests", targets: ["bundled_hub", "restore"] },
	{ features: "native-engine-tests", targets: ["--lib", "approval_window"] },
	{ features: "desktop", targets: ["app_start"], systems: ["win32"] },
];

function isFile(file: string): boolean {
	try {
		return statSync(file).isFile();
	} catch {
		return false;
	}
}

// A native executable on PATH, found as spawn finds it without a shell.
export function findOnPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
	return (env.PATH ?? env.Path ?? "")
		.split(path.delimiter)
		.filter((dir) => dir !== "")
		.map((dir) => path.join(dir, `${name}${exe}`))
		.find(isFile);
}

export interface CargoDeny {
	readonly file?: string;
	readonly problem?: string;
}

// DRAFTYAK_CARGO_DENY, taken from the repo root, wins over PATH: CI points it at the release binary
// it checked against the pinned SHA-256.
export function findCargoDeny(root: string, env: NodeJS.ProcessEnv): CargoDeny {
	const configured = env.DRAFTYAK_CARGO_DENY;
	if (!configured) return { file: findOnPath("cargo-deny", env) };
	const file = path.resolve(root, configured);
	return isFile(file)
		? { file }
		: { problem: `DRAFTYAK_CARGO_DENY is ${configured}, which doesn't exist` };
}

// Every Cargo.toml under crates/, target/ and hidden folders aside.
export function crateManifests(root: string): string[] {
	const found: string[] = [];
	const visit = (dir: string): void => {
		for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
			const child = `${dir}/${entry.name}`;
			if (entry.isFile() && entry.name === "Cargo.toml") found.push(child);
			else if (entry.isDirectory() && entry.name !== "target" && !entry.name.startsWith(".")) {
				visit(child);
			}
		}
	};
	const crates = statSync(path.join(root, "crates"), { throwIfNoEntry: false });
	if (crates?.isDirectory()) visit("crates");
	return found.toSorted();
}

// A file that isn't on disk is named from its folder's real path, so that a link or 8.3 alias above
// it resolves as it does for the files that are there.
const real = (file: string): string => {
	try {
		return realpathSync.native(file);
	} catch {
		const { dir, base } = path.parse(path.resolve(file));
		return base === "" ? dir : path.join(real(dir), base);
	}
};

const hasApp = (root: string): boolean => isFile(path.join(root, appManifest));

export interface Check {
	readonly where: string;
	readonly shown: string;
	run(): Promise<number>;
}

// Everything the dependency check reads from its caller. The rest is removed, so that nothing
// inherited, such as NODE_OPTIONS, can change what it checks.
const policyVariables = new Set([
	"HOME",
	"USERPROFILE",
	"TEMP",
	"TMP",
	"TMPDIR",
	"RUSTUP_HOME",
	"RUSTUP_TOOLCHAIN",
	"CARGO_NET_OFFLINE",
]);

// The desktop app's dependencies are approved as one exact list with a few dated exceptions, which
// plain cargo-deny refuses.
export function dependencyCheck(ctx: StepContext, cargo: string, deny: string): Check {
	if (!hasApp(ctx.root)) {
		const args = ["--locked", "check"];
		const cwd = path.join(ctx.root, "crates");
		return {
			where: "crates",
			shown: `cargo-deny ${args.join(" ")}`,
			run: () => ctx.run(deny, args, { cwd }),
		};
	}
	const env = Object.fromEntries(
		Object.entries(ctx.env).map(([name, value]) => [
			name,
			policyVariables.has(name) ? value : undefined,
		]),
	);
	return {
		where: "crates",
		shown: "cargo-deny with the approved desktop dependencies",
		run: () =>
			ctx.node([path.join(ctx.root, "tools/native-dependency-policy/src/finite-policy-ci.ts")], {
				env: {
					...env,
					PATH: ctx.env.PATH ?? ctx.env.Path,
					SYSTEMROOT: ctx.env.SystemRoot ?? ctx.env.SYSTEMROOT,
					CARGO: cargo,
					CARGO_HOME: path.resolve(ctx.env.CARGO_HOME ?? path.join(homedir(), ".cargo")),
					CARGO_TERM_COLOR: "never",
					NO_COLOR: "1",
					DRAFTYAK_CARGO_DENY: deny,
				},
			}),
	};
}

// The shell is behind Cargo features, so the workspace commands don't compile it. It embeds the
// built web app, and it needs nothing the dependency check hasn't already seen. Its last tests run
// the built hub with the Node that the app brings, which fetch-node checks before it keeps it.
function appChecks(ctx: StepContext, cargo: string): Check[] {
	const full = (command: string, features: string, ...rest: string[]): string[] => [
		...[command, "--manifest-path", appManifest, "--locked", "--offline"],
		...["--no-default-features", "--features", features, ...rest],
	];
	const app = (args: readonly string[]): Check => ({
		where: "apps/app",
		shown: `cargo ${args.join(" ")}`,
		run: () => ctx.run(cargo, args, { cwd: ctx.root }),
	});
	const tests = (features: string, targets: readonly string[], ...rest: string[]): string[] =>
		full(
			"test",
			features,
			...targets.flatMap((target) => (target === "--lib" ? [target] : ["--test", target])),
			...rest,
		);
	// cargo test passes a program that finds none of its tests, so what each one lists is counted.
	const asked = (features: string, targets: readonly string[]): Check => {
		const check = app(tests(features, targets, "--", "--ignored", "--test-threads=1"));
		const run = async (): Promise<number> => {
			const code = await check.run();
			if (code !== 0) return code;
			const list = tests(features, targets, "--", "--ignored", "--list");
			const { stdout } = await ctx.capture(cargo, list, { cwd: ctx.root });
			const counts = [...stdout.matchAll(/^(\d+) tests?, /gm)].map(([, count]) => Number(count));
			if (counts.length === targets.length && !counts.includes(0)) return 0;
			console.error(`rust: ${targets.join(" and ")} ran ${counts.join(" and ") || "no"} tests`);
			return 1;
		};
		return { ...check, run };
	};
	const node = (where: string, script: string, ...args: string[]): Check => ({
		where,
		shown: `node ${[script, ...args].join(" ")}`,
		run: () => ctx.node([path.join(ctx.root, script), ...args]),
	});
	// Starts the built app and looks at its window from outside. On Linux that takes a session bus.
	const start = "apps/app/test/e2e/native-smoke.ts";
	const onBus = ["--", "node", start];
	const started: Check =
		process.platform === "linux"
			? {
					where: "apps/app",
					shown: `dbus-run-session ${onBus.join(" ")}`,
					run: () => ctx.run("dbus-run-session", onBus, { cwd: ctx.root }),
				}
			: node("apps/app", start);
	const built = ["run", "build", "--filter=@draftyak/web", "--filter=@draftyak/hub"];
	const linted = ctx.profile === "rust" ? ["desktop-tests", "native-engine-tests"] : [];
	return [
		{ where: "apps", shown: `turbo ${built.join(" ")}`, run: () => ctx.turbo(built) },
		...linted.map((features) =>
			app(full("clippy", features, "--all-targets", "--", "-D", "warnings")),
		),
		...Object.entries(appTests).map(([features, targets]) => app(tests(features, targets))),
		app(full("build", "desktop", "--bin", "draftyak-desktop")),
		node("tools/fetch-node", "tools/fetch-node/fetch-node.mjs", "--version", "bundled"),
		node("apps/app", "apps/app/scripts/stage-hub.ts"),
		...askedTests
			.filter(({ systems }) => systems?.includes(process.platform) ?? true)
			.map(({ features, targets }) => asked(features, targets)),
		started,
	];
}

interface CargoPackage {
	readonly manifest_path: string;
	readonly targets: readonly {
		readonly name: string;
		readonly kind: readonly string[];
		readonly src_path: string;
		readonly test: boolean;
		readonly "required-features"?: readonly string[];
	}[];
}

// The files Cargo takes for integration tests: tests/*.rs and tests/*/main.rs.
function testFiles(dir: string): string[] {
	const tests = path.join(dir, "tests");
	if (!statSync(tests, { throwIfNoEntry: false })?.isDirectory()) return [];
	return readdirSync(tests, { withFileTypes: true })
		.map((entry) => path.join(tests, entry.name, entry.isDirectory() ? "main.rs" : ""))
		.filter((file) => file.endsWith(".rs") && isFile(file));
}

// Whether a test file has tests that only run when asked: ignored ones, or those that the app's own
// tests/engine runs.
const waits = (file: string): boolean =>
	isFile(file) && /^\s*#\[ignore\b|\bengine::run\(/m.test(readFileSync(file, "utf8"));

// cargo test says nothing about a test it leaves out: one whose features are off, an ignored one,
// one with `test = false`, or a file that no target names. The app's tests are the ones in appTests
// and askedTests.
function untestedFiles(root: string, packages: readonly CargoPackage[]): string[] {
	const listed = new Set(Object.values(appTests).flat());
	const asked = new Set(askedTests.flatMap(({ targets }) => targets));
	return packages.flatMap(({ manifest_path, targets }) => {
		const isApp = real(manifest_path) === real(path.join(root, appManifest));
		const tests = targets.filter(({ kind }) => kind.includes("test"));
		const tested = tests
			.filter((target) =>
				isApp
					? listed.has(target.name) && (asked.has(target.name) || !waits(target.src_path))
					: target.test && (target["required-features"] ?? []).length === 0,
			)
			.map(({ src_path }) => real(src_path));
		const files = [
			...tests.map(({ src_path }) => src_path),
			...testFiles(path.dirname(manifest_path)),
		];
		return [...new Set(files.map(real))]
			.filter((file) => !tested.includes(file))
			.map((file) => path.relative(real(root), file).replaceAll("\\", "/"));
	});
}

// crates/ is one Cargo workspace. A Cargo.toml under it that is neither the root nor a member's is
// something no command here builds or tests, and so is a member's test file that cargo leaves out.
async function untestedCode(
	ctx: StepContext,
	cargo: string,
	manifests: readonly string[],
): Promise<string | undefined> {
	const cwd = path.join(ctx.root, "crates");
	const args = ["metadata", "--no-deps", "--format-version", "1", "--locked"];
	const { code, stdout, stderr } = await ctx.capture(cargo, args, { cwd });
	if (code !== 0) {
		console.error(stderr.trimEnd());
		return `cargo ${args.join(" ")} failed in crates (exit code ${code})`;
	}
	const metadata = JSON.parse(stdout) as {
		readonly workspace_root: string;
		readonly packages: readonly CargoPackage[];
	};
	if (real(metadata.workspace_root) !== real(cwd)) {
		return `crates/Cargo.toml belongs to the workspace at ${metadata.workspace_root}; it must be the root`;
	}
	const known = new Set(
		[path.join(cwd, "Cargo.toml"), ...metadata.packages.map((pkg) => pkg.manifest_path)].map(real),
	);
	const strays = manifests.filter((manifest) => !known.has(real(path.join(ctx.root, manifest))));
	if (strays.length > 0) {
		return `not members of the crates/ workspace, so nothing builds or tests them: ${strays.join(", ")}`;
	}
	const untested = untestedFiles(ctx.root, metadata.packages);
	return untested.length === 0
		? undefined
		: `no check runs these test files: ${untested.join(", ")}; the desktop app's belong in appTests, and in askedTests if they have ignored tests, in tools/verify/steps/rust.ts`;
}

async function runChecks(checks: readonly Check[]): Promise<StepOutcome> {
	for (const { where, shown, run } of checks) {
		console.log(`rust: ${where}: ${shown}`);
		const code = await run();
		if (code !== 0) {
			return { status: "failed", reason: `${shown} failed in ${where} (exit code ${code})` };
		}
	}
	return { status: "passed" };
}

// The reserved crates among these manifests, by name. The reserved proof runs clippy and their tests; cargo
// would print their names here.
const leftToProof = (manifests: readonly string[]): string[] =>
	ALLOWED_CRATES.filter(({ root }) => manifests.includes(`${root}Cargo.toml`)).map(({ root }) =>
		path.posix.basename(root),
	);

// pnpm verify skips it without cargo; verify:m1 and CI's own two profiles need cargo. The rust
// profile runs everything, on Linux, and also needs cargo-deny. The desktop-app profile runs what
// depends on the system, on macOS and Windows: every crate's tests but draftyak-protocol's, and
// the app with its features on.
export const step: Step = {
	name: "rust",
	order: 35,
	profiles: ["default", "m1", "rust", "desktop-app"],
	async run(ctx) {
		const app = hasApp(ctx.root);
		const native = ctx.profile === "desktop-app";
		if (native && !app) return { status: "failed", reason: `no ${appManifest}` };
		const manifests = [...crateManifests(ctx.root), ...(app ? [appManifest] : [])];
		if (manifests.length === 0) {
			console.log("rust: no Cargo workspaces under crates/");
			return { status: "passed" };
		}
		if (!manifests.includes("crates/Cargo.toml")) {
			const reason = `no crates/Cargo.toml, the workspace root, for ${manifests.join(", ")}`;
			return { status: "failed", reason };
		}
		const cargo = findOnPath("cargo", ctx.env);
		if (cargo === undefined) {
			const reason =
				"cargo not found on PATH: install Rust with rustup (rust-toolchain.toml pins it)";
			return ["m1", "rust", "desktop-app"].includes(ctx.profile)
				? { status: "failed", reason }
				: { status: "skipped", reason };
		}
		const deny = findCargoDeny(ctx.root, ctx.env);
		if (deny.problem !== undefined) return { status: "failed", reason: deny.problem };
		if (deny.file === undefined && ctx.profile === "rust") {
			const reason = "cargo-deny not found: the rust profile needs DRAFTYAK_CARGO_DENY or PATH";
			return { status: "failed", reason };
		}
		const untested = await untestedCode(ctx, cargo, manifests);
		if (untested !== undefined) return { status: "failed", reason: untested };
		const reserved = leftToProof(manifests);
		if (reserved.length > 0) {
			console.log(`rust: reserved crates left to the reserved proof: ${reserved.length}`);
		}
		const exclusions = reserved.flatMap((name) => ["--exclude", name]);
		const cwd = path.join(ctx.root, "crates");
		const crates = (...args: string[]): Check => {
			const full = args.flatMap((arg) => (arg === "--workspace" ? [arg, ...exclusions] : [arg]));
			return {
				where: "crates",
				shown: `cargo ${args.join(" ")}`,
				run: () => ctx.run(cargo, full, { cwd }),
			};
		};
		if (native) {
			return runChecks([
				crates("fetch", "--locked"),
				crates("test", "--workspace", "--exclude", "draftyak-protocol", "--locked", "--offline"),
				...appChecks(ctx, cargo),
			]);
		}
		const checks = [crates("fmt", "--all", "--check")];
		if (deny.file === undefined) {
			console.log(
				"rust: cargo-deny isn't on PATH or at DRAFTYAK_CARGO_DENY; CI runs cargo deny check",
			);
		} else {
			const { stdout } = await ctx.capture(deny.file, ["--version"]);
			console.log(`rust: ${stdout.trim() || "cargo-deny"} at ${deny.file}`);
			// Ahead of clippy and the tests, so no dependency's build code runs before the policy check.
			checks.push(dependencyCheck(ctx, cargo, deny.file));
		}
		checks.push(
			crates("clippy", "--workspace", "--all-targets", "--locked", "--", "-D", "warnings"),
			crates("test", "--workspace", "--locked"),
		);
		// Only CI's profile builds the shell: on Linux it needs the system's WebKitGTK libraries.
		if (app && ctx.profile === "rust") checks.push(...appChecks(ctx, cargo));
		return runChecks(checks);
	},
};
