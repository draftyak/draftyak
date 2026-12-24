import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Step, StepContext } from "../lib/registry.ts";

const exe = process.platform === "win32" ? ".exe" : "";
const appManifest = "apps/app/src-tauri/Cargo.toml";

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

const real = (file: string): string => {
	try {
		return realpathSync.native(file);
	} catch {
		return path.resolve(file);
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
// plain cargo-deny refuses. Returns the reason when the check can't start.
export function dependencyCheck(ctx: StepContext, cargo: string, deny: string): Check | string {
	if (!hasApp(ctx.root)) {
		const args = ["--locked", "check"];
		const cwd = path.join(ctx.root, "crates");
		return {
			where: "crates",
			shown: `cargo-deny ${args.join(" ")}`,
			run: () => ctx.run(deny, args, { cwd }),
		};
	}
	const database = ctx.env.DRAFTYAK_NATIVE_POLICY_DATABASE_ROOT;
	if (database === undefined || !path.isAbsolute(database)) {
		return "the desktop dependency check needs DRAFTYAK_NATIVE_POLICY_DATABASE_ROOT, the full path of an advisory database from tools/native-dependency-policy/src/database-materializer-cli.ts";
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
					DRAFTYAK_NATIVE_POLICY_DATABASE_ROOT: path.resolve(database),
				},
			}),
	};
}

// The shell is behind Cargo features, so the workspace commands don't compile it. It embeds the
// built web app, and it needs nothing the dependency check hasn't already seen.
function appChecks(ctx: StepContext, cargo: string): Check[] {
	const app = (command: string, feature: string, ...rest: string[]): Check => {
		const args = [
			...[command, "--manifest-path", appManifest, "--locked", "--offline"],
			...["--no-default-features", "--features", feature, ...rest],
		];
		return {
			where: "apps/app",
			shown: `cargo ${args.join(" ")}`,
			run: () => ctx.run(cargo, args, { cwd: ctx.root }),
		};
	};
	const web = ["run", "build", "--filter=@draftyak/web"];
	return [
		{ where: "apps/web", shown: `turbo ${web.join(" ")}`, run: () => ctx.turbo(web) },
		app("clippy", "desktop-tests", "--all-targets", "--", "-D", "warnings"),
		app("clippy", "desktop", "--all-targets", "--", "-D", "warnings"),
		app("test", "desktop-tests", "--lib", "--test", "shell_acl", "--test", "window_security"),
		app("build", "desktop", "--bin", "draftyak-desktop"),
	];
}

// crates/ is one Cargo workspace. A Cargo.toml under it that is neither the root nor a member's is
// something no command here builds or tests.
async function outsideWorkspace(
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
		readonly packages: readonly { readonly manifest_path: string }[];
	};
	if (real(metadata.workspace_root) !== real(cwd)) {
		return `crates/Cargo.toml belongs to the workspace at ${metadata.workspace_root}; it must be the root`;
	}
	const known = new Set(
		[path.join(cwd, "Cargo.toml"), ...metadata.packages.map((pkg) => pkg.manifest_path)].map(real),
	);
	const strays = manifests.filter((manifest) => !known.has(real(path.join(ctx.root, manifest))));
	return strays.length === 0
		? undefined
		: `not members of the crates/ workspace, so nothing builds or tests them: ${strays.join(", ")}`;
}

// pnpm verify skips it without cargo; verify:m1 and CI's rust profile need cargo, and the rust
// profile, which only CI runs, also needs cargo-deny.
export const step: Step = {
	name: "rust",
	order: 35,
	profiles: ["default", "m1", "rust"],
	async run(ctx) {
		const manifests = crateManifests(ctx.root);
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
			return ["m1", "rust"].includes(ctx.profile)
				? { status: "failed", reason }
				: { status: "skipped", reason };
		}
		const deny = findCargoDeny(ctx.root, ctx.env);
		if (deny.problem !== undefined) return { status: "failed", reason: deny.problem };
		if (deny.file === undefined && ctx.profile === "rust") {
			const reason = "cargo-deny not found: the rust profile needs DRAFTYAK_CARGO_DENY or PATH";
			return { status: "failed", reason };
		}
		const app = hasApp(ctx.root);
		const members = app ? [...manifests, appManifest] : manifests;
		const stray = await outsideWorkspace(ctx, cargo, members);
		if (stray !== undefined) return { status: "failed", reason: stray };
		const cwd = path.join(ctx.root, "crates");
		const crates = (...args: string[]): Check => ({
			where: "crates",
			shown: `cargo ${args.join(" ")}`,
			run: () => ctx.run(cargo, args, { cwd }),
		});
		const checks = [crates("fmt", "--all", "--check")];
		if (deny.file === undefined) {
			console.log(
				"rust: cargo-deny isn't on PATH or at DRAFTYAK_CARGO_DENY; CI runs cargo deny check",
			);
		} else {
			const { stdout } = await ctx.capture(deny.file, ["--version"]);
			console.log(`rust: ${stdout.trim() || "cargo-deny"} at ${deny.file}`);
			// Ahead of clippy and the tests, so no dependency's build code runs before the policy check.
			const check = dependencyCheck(ctx, cargo, deny.file);
			if (typeof check === "string") return { status: "failed", reason: check };
			checks.push(check);
		}
		checks.push(
			crates("clippy", "--workspace", "--all-targets", "--locked", "--", "-D", "warnings"),
			crates("test", "--workspace", "--locked"),
		);
		// Only CI's profile builds the shell: on Linux it needs the system's WebKitGTK libraries.
		if (app && ctx.profile === "rust") checks.push(...appChecks(ctx, cargo));
		for (const { where, shown, run } of checks) {
			console.log(`rust: ${where}: ${shown}`);
			const code = await run();
			if (code !== 0) {
				return { status: "failed", reason: `${shown} failed in ${where} (exit code ${code})` };
			}
		}
		return { status: "passed" };
	},
};
