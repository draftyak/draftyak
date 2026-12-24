import path from "node:path";
import { reservedTestsOn, reservedTurboArgs } from "../../../reserved-tests.ts";
import { absolutePathOnly, gitChildEnv } from "./bootstrap.ts";
import type { Profile, StepContext } from "./registry.ts";
import {
	type ChildLifecycleEvent,
	capture,
	type Invocation,
	type RunOptions,
	run,
} from "./spawn.ts";
import { resolveBiome, resolvePnpm, resolveTurbo } from "./tools.ts";

const root = path.resolve(import.meta.dirname, "..", "..", "..");

function lazy<T>(resolve: () => T): () => T {
	let value: T | undefined;
	return () => {
		value ??= resolve();
		return value;
	};
}

export type DirectInvocationTool = "run" | "capture" | "node" | "pnpm" | "turbo" | "biome";
export type DirectInvocationKind = DirectInvocationTool | "test/verify" | "test/remaining";

export function directInvocationKind(
	tool: DirectInvocationTool,
	step: string,
	args: readonly string[],
): DirectInvocationKind {
	if (
		tool === "turbo" &&
		step === "test" &&
		args.length === 3 &&
		args[0] === "run" &&
		args[1] === "test"
	) {
		if (args[2] === "--filter=@draftyak/verify") return "test/verify";
		if (args[2] === "--filter=!@draftyak/verify") return "test/remaining";
	}
	return tool;
}

function technicalName(value: string): string {
	return /^[a-z][a-z0-9-]{0,63}$/.test(value) ? value : "other";
}

/** Metadata from this direct child only; child output and command details are not inputs. */
export function childLifecycleLine(
	profile: string,
	step: string,
	kind: DirectInvocationKind,
	event: ChildLifecycleEvent,
): string {
	return (
		"verify: child " +
		JSON.stringify({
			version: 1,
			profile: technicalName(profile),
			step: technicalName(step),
			kind,
			event: event.type,
			invocationId: event.invocationId,
			pid: event.pid,
			code: event.type === "exit" || event.type === "close" ? event.code : null,
			signal: event.type === "exit" || event.type === "close" ? event.signal : null,
			errorCode: event.type === "error" ? event.errorCode : null,
		})
	);
}

// Every child of a verify step starts here, from the repository root, with gitChildEnv's
// environment: no spelling of DRAFTYAK_RESERVED_TESTS and none of git's repository variables, then
// the call's own env, and PATH's absolute entries outside the checkout only (absolutePathOnly): pnpm
// puts the root's node_modules/.bin first on a script's PATH, where a dependency's bin could take the
// name of node, git or pnpm. ctx.env is that base too, so a step that forwards it passes no flag on,
// and pnpm is looked up on its PATH; only a call that sets the flag itself passes it, and
// ctx.reservedTests says whether the parent opted in. Each turbo run takes only the launcher's
// pinned arguments, no <package>#<task> target among them, and leaves the reserved packages out
// unless that child's env has the flag on. `start` and `take` run and capture the children and
// `env` is the parent's; tests pass their own, and their own `turboArgs`. Each child's lifecycle
// events print one line under the step `activeStep` names as it starts. verify.ts loads this file
// only after its input gate has passed.
export function context(
	profile: Profile,
	start: typeof run = run,
	env: NodeJS.ProcessEnv = process.env,
	turboArgs: typeof reservedTurboArgs = reservedTurboArgs,
	take: typeof capture = capture,
	activeStep: () => string = () => "none",
): StepContext {
	const outside = (given: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
		absolutePathOnly(given, undefined, root);
	const base = outside(gitChildEnv(env));
	const at = (
		tool: DirectInvocationTool,
		args: readonly string[],
		options?: RunOptions,
	): RunOptions => {
		const step = activeStep();
		const kind = directInvocationKind(tool, step, args);
		const observer = options?.onLifecycle;
		return {
			cwd: root,
			...options,
			env: outside({ ...base, ...options?.env }),
			onLifecycle: (event) => {
				try {
					console.log(childLifecycleLine(profile.name, step, kind, event));
				} finally {
					observer?.(event);
				}
			},
		};
	};
	const pnpm = lazy(() => resolvePnpm(base));
	const turbo = lazy(() => resolveTurbo(root));
	const biome = lazy(() => resolveBiome(root));
	const withArgs = (tool: Invocation, args: readonly string[]): Invocation => ({
		command: tool.command,
		args: [...tool.args, ...args],
	});
	const heavyFilters = profile.heavyFilters?.(root);
	return {
		root,
		profile: profile.name,
		env: base,
		reservedTests: reservedTestsOn(env),
		...(heavyFilters === undefined ? {} : { heavyFilters }),
		run: (command, args, options) => start({ command, args }, at("run", args, options)),
		capture: (command, args, options) => take({ command, args }, at("capture", args, options)),
		node: (args, options) => start({ command: process.execPath, args }, at("node", args, options)),
		pnpm: (args, options) => start(withArgs(pnpm(), args), at("pnpm", args, options)),
		turbo: async (args, options) => {
			const child = at("turbo", args, options);
			const filtered = turboArgs(args, child.env ?? {}, root);
			return start({ command: turbo(), args: filtered }, child);
		},
		biome: (args, options) => start({ command: biome(), args }, at("biome", args, options)),
	};
}
