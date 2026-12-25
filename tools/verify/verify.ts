import path from "node:path";
import { parseArgs } from "node:util";
import type { StartProblem } from "./lib/bootstrap.ts";
import type { GateResult } from "./lib/gate.ts";
import type { Profile, Step, StepContext, StepOutcome } from "./lib/registry.ts";

// Static imports are node: built-ins and types only. main() parses its arguments, then runs the
// start check, the flag check and the input gate on this checkout, in that order, and only then
// loads the registry, which imports every step and profile, and the steps' context; every child of a
// step gets DRAFTYAK_GATE_ROOT.

const here = import.meta.dirname;
const root = path.resolve(here, "..", "..");
const usage = [
	"usage: pnpm verify [--profile <name>] | [--list] | [-h | --help]",
	"       node tools/verify/verify.ts --profile docs   (before pnpm install)",
].join("\n");

export interface Dirs {
	readonly steps: string;
	readonly profiles: string;
}

interface Result {
	readonly step: Step;
	readonly outcome: StepOutcome;
	readonly ms: number;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function duration(ms: number): string {
	return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

async function runStep(step: Step, ctx: StepContext, label: string): Promise<Result> {
	console.log(`\nverify: ${label}`);
	const started = performance.now();
	let outcome: StepOutcome;
	try {
		outcome = await step.run(ctx);
	} catch (error) {
		outcome = { status: "failed", reason: message(error) };
	}
	const ms = performance.now() - started;
	const reason = outcome.status === "passed" ? "" : ` (${outcome.reason})`;
	console.log(`verify: ${label} ${outcome.status} in ${duration(ms)}${reason}`);
	return { step, outcome, ms };
}

function list(profiles: readonly Profile[], steps: readonly Step[]): void {
	for (const profile of profiles) {
		const names = profile.select(steps).map((step) => step.name);
		console.log(`${profile.name}: ${profile.description}`);
		console.log(`  steps: ${names.join(", ") || "none"}`);
	}
}

export interface VerifyDeps {
	// checkStart on this entry and HELPERS.verify; by default the inline start check, then that.
	readonly startCheck?: () => readonly StartProblem[];
	// The input gate on this checkout; by default lib/gate.ts's runGate.
	readonly gate?: () => Promise<GateResult>;
}

export async function main(
	argv: readonly string[],
	dirs: Dirs = { steps: path.join(here, "steps"), profiles: path.join(here, "profiles") },
	deps: VerifyDeps = {},
): Promise<number> {
	// pnpm passes a leading `--` through from bash and cmd; PowerShell's pnpm.ps1 drops it.
	const args = argv[0] === "--" ? argv.slice(1) : [...argv];
	let options: { profile: string; list: boolean; help: boolean };
	try {
		({ values: options } = parseArgs({
			args,
			options: {
				profile: { type: "string", default: "default" },
				list: { type: "boolean", default: false },
				help: { type: "boolean", short: "h", default: false },
			},
		}));
	} catch (error) {
		console.error(`verify: ${message(error)}\n${usage}`);
		return 2;
	}
	// Each ends the run with 0 before any step, so neither may come with another argument: a script or
	// a workflow that adds one to the other's, such as --profile cheap, gets a usage error instead.
	if ((options.help || options.list) && args.length !== 1) {
		console.error(`verify: --help and --list take no other argument\n${usage}`);
		return 2;
	}
	if (options.help) {
		console.log(usage);
		return 0;
	}
	// The start check before any helper loads, a refused flag value before any step, and the
	// input gate before the registry loads the steps and profiles.
	if (deps.startCheck === undefined) {
		const early = startCheckLines(root, {
			execArgv: process.execArgv,
			options: process.env.NODE_OPTIONS,
		});
		if (early.length > 0) {
			for (const line of early) console.error(line);
			return 1;
		}
	}
	const bootstrap = await import("./lib/bootstrap.ts");
	const startCheck =
		deps.startCheck ??
		(() =>
			bootstrap.checkStart(
				bootstrap.realRoot(here, 2),
				process.argv[1] ?? "",
				bootstrap.HELPERS.verify,
			));
	const problems = startCheck();
	if (problems.length > 0) {
		for (const line of bootstrap.startLines(problems)) console.error(line);
		return 1;
	}
	const { reservedTestsOn } = await import("../../reserved-tests.ts");
	try {
		reservedTestsOn(process.env);
	} catch (error) {
		console.error(`verify: ${message(error)}`);
		return 2;
	}
	const gate =
		deps.gate ??
		(async () => (await import("./lib/gate.ts")).runGate({ root: bootstrap.realRoot(here, 2) }));
	let result: GateResult | null;
	try {
		result = await gate();
	} catch {
		result = null;
	}
	const listing = result?.ok === true ? result.listing : null;
	if (listing === null) {
		for (const line of result?.lines ?? [bootstrap.GATE_FAILED, bootstrap.START_STOP_LINE]) {
			console.error(line);
		}
		return 1;
	}
	for (const line of result?.lines ?? []) console.log(line);

	const [{ loadProfiles, loadSteps }, { context }, { run }, { telemetryOff }] = await Promise.all([
		import("./lib/registry.ts"),
		import("./lib/context.ts"),
		import("./lib/spawn.ts"),
		import("./lib/tools.ts"),
	]);
	Object.assign(process.env, telemetryOff);

	let steps: Step[];
	let profiles: Profile[];
	try {
		[steps, profiles] = await Promise.all([loadSteps(dirs.steps), loadProfiles(dirs.profiles)]);
	} catch (error) {
		console.error(`verify: ${message(error)}`);
		return 2;
	}
	if (options.list) {
		list(profiles, steps);
		return 0;
	}
	const profile = profiles.find((candidate) => candidate.name === options.profile);
	if (profile === undefined) {
		const known = profiles.map((candidate) => candidate.name).join(", ");
		console.error(`verify: unknown profile "${options.profile}" (known: ${known})`);
		return 2;
	}

	const selected = profile.select(steps);
	console.log(
		`verify: profile ${profile.name}: ${selected.map((s) => s.name).join(", ") || "no steps"}`,
	);
	let activeStep = "none";
	// The steps' children, and turbo's tasks through them, get the launcher marker.
	const marked = { ...process.env, [bootstrap.GATE_ROOT_ENV]: listing.root };
	const ctx = context(profile, run, marked, undefined, undefined, () => activeStep);
	const results: Result[] = [];
	for (const [index, step] of selected.entries()) {
		activeStep = step.name;
		try {
			results.push(await runStep(step, ctx, `[${index + 1}/${selected.length}] ${step.name}`));
		} finally {
			activeStep = "none";
		}
	}

	const width = Math.max(0, ...results.map((result) => result.step.name.length));
	const statusWidth = Math.max(7, ...results.map((result) => result.outcome.status.length));
	console.log(`\nverify: summary (profile ${profile.name})`);
	for (const { step, outcome, ms } of results) {
		const reason = outcome.status === "passed" ? "" : `  ${outcome.reason}`;
		const status = outcome.status.padEnd(statusWidth);
		console.log(`  ${status}  ${step.name.padEnd(width)}  ${duration(ms)}${reason}`);
	}
	const count = (status: StepOutcome["status"]): number =>
		results.filter((result) => result.outcome.status === status).length;
	const [passed, failed, skipped] = [count("passed"), count("failed"), count("skipped")];
	const incomplete = count("incomplete");
	const total = results.reduce((sum, result) => sum + result.ms, 0);
	console.log(`verify: total ${duration(total)}`);
	const notes = [
		...(incomplete > 0 ? [`, ${incomplete} incomplete`] : []),
		...(skipped > 0 ? [`, ${skipped} skipped`] : []),
	];
	console.log(`verify: ${passed}/${passed + failed + incomplete} steps passed${notes.join("")}`);
	// An incomplete step is never a pass (the reserved files' maintainer's run is missing), and
	// 3 tells it apart from a failure.
	return failed > 0 ? 1 : incomplete > 0 ? 3 : 0;
}

// start check
function startCheckLines(
	root: string,
	node: { readonly execArgv: readonly string[]; readonly options: string | undefined },
): string[] {
	const nodeFs = process.getBuiltinModule("node:fs");
	const nodePath = process.getBuiltinModule("node:path");
	const fold = (file: string): string => {
		const slashed = file.split(nodePath.sep).join("/");
		if (process.platform === "win32") return slashed.toLowerCase();
		return process.platform === "darwin" ? slashed.normalize("NFC").toLowerCase() : slashed;
	};
	const stop =
		"reserved tripwire: stopped before anything was built or tested. Reserved code may sit only in the allowed reserved roots, and no Rust or Cargo may use a reserved name or feature, until that code has its own reviewed gating design; every listed file, every file one of them names and every file a tool would pick up from a folder it scans must be a regular, listed file of this checkout, inside real folders. Don't open the files or follow the links: send this log's path to the reserved files' maintainer.";
	// Node runs these before an entry's first line, or they change which files it loads: a module to
	// preload, a loader, a startup snapshot, a config file that may name them, an OpenSSL config, the
	// export conditions, a package map, a link's own path kept in place of its target, a virtual file
	// system and an entry read as a URL. No check after that can tell what it reached, so the entry
	// stops. NODE_OPTIONS splits as Node splits it: at spaces outside double quotes, which it drops,
	// and a backslash inside quotes takes the next character as it is. One string, so no scan for
	// import specifiers reads an option's name as one.
	const preloads = [
		"--require -r --import --loader --experimental-loader --snapshot-blob --config-file",
		"--experimental-config-file --experimental-default-config-file --openssl-config",
		"--conditions -C --experimental-package-map --preserve-symlinks --preserve-symlinks-main",
		"--experimental-vfs --entry-url",
	]
		.join(" ")
		.split(" ");
	const words: string[] = [];
	const options = node.options ?? "";
	let quoted = false;
	let fresh = true;
	for (let index = 0; index < options.length; index++) {
		let char = options.charAt(index);
		if (char === String.fromCharCode(92) && quoted) char = options.charAt(++index);
		else if (char === " " && !quoted) {
			fresh = true;
			continue;
		} else if (char === '"') {
			quoted = !quoted;
			continue;
		}
		if (fresh) words.push(char);
		else words[words.length - 1] += char;
		fresh = false;
	}
	const loads = (arg: string): boolean =>
		preloads.includes((arg.split("=")[0] ?? "").replaceAll("_", "-"));
	if ([...node.execArgv, ...words].some(loads)) {
		return [
			"reserved tripwire: Node loaded code or options before this entry's first line, or was told to load its files another way (--require, --import, --loader, a startup snapshot, a config file, --conditions or another such option, on its command line or in NODE_OPTIONS); nothing was checked",
			stop,
		];
	}
	const stopped = [
		"reserved tripwire: 1 start file(s) or folder(s) failed their kind check; nothing was loaded",
		stop,
	];
	// From the root's real path down: a link or 8.3 alias above the root changes nothing below it.
	let folder: string;
	try {
		folder = nodeFs.realpathSync.native(root);
	} catch {
		return stopped;
	}
	for (const [index, name] of ["tools", "verify", "lib", "bootstrap.ts"].entries()) {
		const at = nodePath.join(folder, name);
		let plain = false;
		try {
			const entry = nodeFs
				.readdirSync(folder, { withFileTypes: true })
				.find((item) => fold(item.name) === fold(name));
			const stat = nodeFs.lstatSync(at, { bigint: true });
			const kind = index === 3 ? stat.isFile() && stat.nlink === 1n : stat.isDirectory();
			plain =
				entry !== undefined &&
				!entry.isSymbolicLink() &&
				!stat.isSymbolicLink() &&
				kind &&
				fold(nodeFs.realpathSync.native(at)) === fold(at);
		} catch {
			plain = false;
		}
		if (!plain) return stopped;
		folder = at;
	}
	return [];
}
// end start check

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
