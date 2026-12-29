import { type ChildLifecycleEvent, capture, type Invocation, run } from "../../verify/lib/spawn.ts";
import { runCli, UsageError } from "./lib.ts";

// An install takes about 50 seconds. A package server in trouble may go on for half an hour at 40
// kilobytes a second, which none of apt's own time limits ends, so each try has one here.
const tryMinutes = 4;
const tries = 3;

// For what an ended try may leave behind: packages that dpkg has unpacked but not set up.
const repair: readonly Invocation[] = [
	{ command: "sudo", args: ["dpkg", "--configure", "-a"] },
	{
		command: "sudo",
		args: ["apt-get", "install", "--fix-broken", "--yes", "--no-install-recommends"],
	},
];

export interface InstallOptions {
	readonly log?: (line: string) => void;
	readonly platform?: NodeJS.Platform;
	/** Runs a command for at most `limit` ms: its exit code, or null if it was ended. */
	readonly runWithin?: (invocation: Invocation, limit: number) => Promise<number | null>;
}

/** Runs a command that installs packages, at most three times. Its last exit code, 1 if ended. */
export function installInTries(
	command: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv,
	options: InstallOptions = {},
): Promise<number> {
	return inTries([{ command, args }], env, options);
}

// A Debian package's name, so that apt-get gets no option, file or version.
const packageName = /^[a-z0-9][a-z0-9+.-]+$/;

/** Installs Ubuntu packages, in at most three tries. The last exit code, 1 if ended. */
export async function installPackages(
	names: readonly string[],
	env: NodeJS.ProcessEnv,
	options: InstallOptions = {},
): Promise<number> {
	if (names.length === 0 || names.some((name) => !packageName.test(name))) {
		throw new UsageError("expected the names of the Ubuntu packages to install");
	}
	const install = ["apt-get", "install", "--yes", "--no-install-recommends", ...names];
	return inTries(
		[
			{ command: "sudo", args: ["apt-get", "update"] },
			{ command: "sudo", args: install },
		],
		env,
		options,
	);
}

// One try runs all commands within one limit. The next one goes on with what apt has downloaded.
async function inTries(
	commands: readonly Invocation[],
	env: NodeJS.ProcessEnv,
	options: InstallOptions,
): Promise<number> {
	const {
		log = console.log,
		platform = process.platform,
		runWithin = (command, limit) => runOrEnd(command, env, limit),
	} = options;
	const mark = (kind: string): string => (env.GITHUB_ACTIONS === "true" ? `::${kind}::` : "");
	for (let attempt = 1; ; attempt++) {
		const end = performance.now() + tryMinutes * 60_000;
		const next = (command: Invocation): Promise<number | null> =>
			runWithin(command, end - performance.now());
		// The install that follows shows whether the repair helped.
		if (attempt > 1 && platform === "linux") for (const command of repair) await next(command);
		let code: number | null = 0;
		for (const command of commands) {
			code = await next(command);
			if (code !== 0) break;
		}
		if (code === 0) return 0;
		const result =
			code === null ? `was ended after ${tryMinutes} minutes` : `failed with exit code ${code}`;
		if (attempt === tries) {
			log(
				`${mark("error")}The packages couldn't be installed in ${tries} tries; the last one ${result}. If the package server is slow or out of reach, run this job again later.`,
			);
			return code ?? 1;
		}
		log(
			`${mark("warning")}Try ${attempt} of ${tries} to install the packages ${result}. Trying again.`,
		);
	}
}

async function runOrEnd(
	invocation: Invocation,
	env: NodeJS.ProcessEnv,
	limit: number,
): Promise<number | null> {
	if (limit <= 0) return null;
	let timer: NodeJS.Timeout | undefined;
	let ending: Promise<void> | undefined;
	const onLifecycle = ({ type, pid }: ChildLifecycleEvent): void => {
		if (type !== "spawn" || pid === null) return;
		// Unhandled on purpose: if the command can't be ended, the program stops instead of waiting.
		timer = setTimeout(() => {
			ending = endTree(pid);
		}, limit);
	};
	const code = await run(invocation, { env: { ...env }, onLifecycle });
	clearTimeout(timer);
	if (ending === undefined) return code;
	await ending;
	return null;
}

/**
 * Ends a process and everything it started. A signal to it or to its process group wouldn't do: the
 * install runs as root, and dpkg in a session of its own. All are stopped before any is killed, so
 * that none starts another in between.
 */
export async function endTree(
	root: number,
	platform: NodeJS.Platform = process.platform,
	start: typeof capture = capture,
): Promise<void> {
	if (platform === "win32") {
		await start({ command: "taskkill", args: ["/PID", String(root), "/T", "/F"] });
		return;
	}
	const list = async (): Promise<number[]> => {
		const args = ["-A", "-o", "pid=", "-o", "ppid="];
		const { code, stdout } = await start({ command: "ps", args });
		if (code !== 0) throw new Error("the processes of the install can't be listed");
		const rows = stdout.split("\n").map((line) => line.trim().split(/\s+/).map(Number));
		const found = [root];
		for (const parent of found) {
			for (const [pid, ppid] of rows) if (ppid === parent && pid !== undefined) found.push(pid);
		}
		return found;
	};
	const signal = async (name: "STOP" | "KILL", pids: readonly number[]): Promise<boolean> => {
		const others = pids.filter((pid) => {
			try {
				process.kill(pid, `SIG${name}`);
				return false;
			} catch (error) {
				return (error as NodeJS.ErrnoException).code === "EPERM";
			}
		});
		if (others.length === 0) return true;
		const args = ["-n", "kill", `-${name}`, ...others.map(String)];
		return (await start({ command: "sudo", args })).code === 0;
	};
	const stopped = new Set<number>();
	let pids = await list();
	while (pids.some((pid) => !stopped.has(pid))) {
		await signal("STOP", pids);
		for (const pid of pids) stopped.add(pid);
		pids = await list();
	}
	if (!(await signal("KILL", pids))) {
		throw new Error("the install that took too long can't be ended");
	}
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) {
	await runCli("system-packages", () => installPackages(process.argv.slice(2), process.env));
}
