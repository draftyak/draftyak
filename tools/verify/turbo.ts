import path from "node:path";
import type { reservedTurboArgs } from "../../reserved-tests.ts";
import type { StartProblem } from "./lib/bootstrap.ts";
import type { GateResult } from "./lib/gate.ts";
import type { run } from "./lib/spawn.ts";

// The root typecheck, test and build scripts run turbo through here, and so does the one-time
// `telemetry disable`: from the repository root, with telemetry off, none of git's repository
// variables and a PATH with no entry inside the checkout, and a run with every reserved package left
// out unless DRAFTYAK_RESERVED_TESTS=1.
// Static imports are node: built-ins and types only. turboMain runs the start check, the flag check
// and the input gate on this checkout, in that order, and only then launch(), which gives turbo's
// tasks DRAFTYAK_GATE_ROOT. A refusal, an argument the launcher doesn't pin (reserved-tests.ts) or a
// refused flag value exits 2 before turbo is resolved.

export async function launch(
	argv: readonly string[],
	env: NodeJS.ProcessEnv,
	deps: {
		readonly root: string;
		readonly run: typeof run;
		readonly resolveTurbo: (root: string) => string;
		// The pin and the reserved filter, reservedTurboArgs unless a test passes another.
		readonly args?: typeof reservedTurboArgs;
		// The passing gate's workspace package names, for <package>#<task> targets.
		readonly packages?: ReadonlyMap<string, string>;
	},
): Promise<number> {
	const args = [...argv];
	// pnpm passes the `--` of `pnpm test -- <flags>` through from bash and cmd, but not from PowerShell.
	if (args[0] === "run" && args[2] === "--") args.splice(2, 1);
	try {
		const reserved = await import("../../reserved-tests.ts");
		const filter = deps.args ?? reserved.reservedTurboArgs;
		const { telemetryOff } = await import("./lib/tools.ts");
		const { absolutePathOnly, gitChildEnv } = await import("./lib/bootstrap.ts");
		const filtered = filter(args, env, deps.root, deps.packages);
		const turbo = { command: deps.resolveTurbo(deps.root), args: filtered };
		// turbo hashes its inputs through git, so it gets gitChildEnv's environment, as every child of
		// a verify step does, and PATH's absolute entries outside the checkout only: it starts pnpm by
		// name, and pnpm node. The flag comes back only when it is on, for the tasks.
		const outside = (given: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
			absolutePathOnly(given, undefined, deps.root);
		const flag = reserved.reservedTestsOn(env) ? { [reserved.RESERVED_TESTS]: "1" } : {};
		const childEnv = { ...outside(gitChildEnv(env)), ...flag, ...telemetryOff };
		return await deps.run(turbo, { cwd: deps.root, env: childEnv });
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		return 2;
	}
}

export interface TurboDeps {
	readonly print: (line: string) => void;
	// checkStart on this entry and HELPERS.turbo, after the inline start check has passed.
	readonly startCheck: () => readonly StartProblem[];
	readonly gate: () => Promise<GateResult>;
	readonly launch: (
		argv: readonly string[],
		env: NodeJS.ProcessEnv,
		packages?: ReadonlyMap<string, string>,
	) => Promise<number>;
}

export async function turboMain(
	argv: readonly string[],
	env: NodeJS.ProcessEnv,
	deps: TurboDeps,
): Promise<number> {
	const { GATE_FAILED, GATE_ROOT_ENV, START_STOP_LINE, startLines } = await import(
		"./lib/bootstrap.ts"
	);
	const problems = deps.startCheck();
	if (problems.length > 0) {
		for (const line of startLines(problems)) deps.print(line);
		return 2;
	}
	const { reservedTestsOn } = await import("../../reserved-tests.ts");
	try {
		reservedTestsOn(env);
	} catch (error) {
		deps.print(error instanceof Error ? error.message : String(error));
		return 2;
	}
	let result: GateResult | null;
	try {
		result = await deps.gate();
	} catch {
		result = null;
	}
	for (const line of result?.lines ?? [GATE_FAILED, START_STOP_LINE]) deps.print(line);
	const listing = result?.ok === true ? result.listing : null;
	if (listing === null) return 2;
	return deps.launch(argv, { ...env, [GATE_ROOT_ENV]: listing.root }, result?.packages);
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
if (import.meta.main) {
	// turbo gets Ctrl+C from the console itself; stay alive until it has shut its tasks down.
	process.on("SIGINT", () => {});
	const print = (line: string): void => console.log(line);
	const early = startCheckLines(path.resolve(import.meta.dirname, "..", ".."), {
		execArgv: process.execArgv,
		options: process.env.NODE_OPTIONS,
	});
	if (early.length > 0) {
		for (const line of early) print(line);
		process.exitCode = 2;
	} else {
		const { checkStart, HELPERS, realRoot } = await import("./lib/bootstrap.ts");
		const root = realRoot(import.meta.dirname, 2);
		process.exitCode = await turboMain(process.argv.slice(2), process.env, {
			print,
			startCheck: () => checkStart(root, process.argv[1] ?? "", HELPERS.turbo),
			gate: async () => (await import("./lib/gate.ts")).runGate({ root }),
			launch: async (argv, env, packages) => {
				const [{ run }, { resolveTurbo }] = await Promise.all([
					import("./lib/spawn.ts"),
					import("./lib/tools.ts"),
				]);
				const named = packages === undefined ? {} : { packages };
				return launch(argv, env, { root, run, resolveTurbo, ...named });
			},
		});
	}
}
