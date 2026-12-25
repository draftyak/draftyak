import path from "node:path";
import type { Profile, StepContext } from "../lib/registry.ts";
import { step } from "../steps/m10.ts";
import { type BenchWait, type Check, gateProfile } from "./m1.ts";

// The release-guard suites need the bundled Node in fetch-node's cache and never download it, so an
// empty cache stops the gate here, before the long steps.
async function bundledNode(ctx: StepContext): Promise<Check> {
	const name = "bundled node";
	const script = path.join(ctx.root, "tools", "fetch-node", "fetch-node.mjs");
	const args = [script, "--offline", "--print-path"];
	const { code, stdout, stderr } = await ctx.capture(process.execPath, args);
	if (code === 0) return { name, state: "ok", detail: stdout.trim() };
	const reason = stderr.trim().split(/\r?\n/).at(-1) || `exit code ${code}`;
	// pnpm fetch-node reads the same cache and settings, so any other error would stop it as well.
	const hint = reason.includes("is not cached") ? "; pnpm fetch-node downloads it" : "";
	return { name, state: "missing", detail: `${reason}${hint}` };
}

export function m10Profile(wait: BenchWait = {}): Profile {
	const description =
		"pnpm verify:m10: prerequisites, the default steps, the M10 suites with strict skips, pnpm adr; it fails while a suite is pending and lists the checks that need a real machine";
	// The M10 step names its suites itself; that there are filters at all tells the reserved step that it
	// runs in a gate.
	const heavyFilters = (): string[] => [];
	return gateProfile(
		{ name: "m10", description, suites: step, heavyFilters, prerequisite: bundledNode },
		wait,
	);
}

export const profile: Profile = m10Profile();
