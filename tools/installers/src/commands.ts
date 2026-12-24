import path from "node:path";
import type { Invocation, RunOptions } from "../../verify/lib/spawn.ts";
import { CODESIGN, type Codesign } from "./sign-macos.ts";

export type Runner = (invocation: Invocation, options?: RunOptions) => Promise<number>;

export async function succeed(
	runner: Runner,
	label: string,
	invocation: Invocation,
	options?: RunOptions,
): Promise<void> {
	const code = await runner(invocation, options);
	if (code !== 0) throw new Error(`${label} failed with exit code ${code}`);
}

/** What a command says about a failure. The words of the system and of Node name whole local paths. */
export function reason(error: unknown): string {
	if (!(error instanceof Error)) return "failed";
	const code = "code" in error ? String(error.code) : "";
	return /^(?!ERR_PARSE_ARGS)[A-Z]/.test(code) ? `failed with ${code}` : error.message;
}

export const codesignWith =
	(runner: Runner): Codesign =>
	(args) =>
		succeed(runner, path.basename(CODESIGN), { command: CODESIGN, args });
