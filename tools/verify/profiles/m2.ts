import type { Profile } from "../lib/registry.ts";
import { step } from "../steps/m2.ts";
import { type BenchWait, gateProfile } from "./m1.ts";

export function m2Profile(wait: BenchWait = {}): Profile {
	const description =
		"pnpm verify:m2: what pnpm verify:m1 runs, then the M2 suites with strict skips; it fails while a clause of docs/roadmap/m2.md waits for a test and lists what is postponed, belongs to another milestone or is open on this system";
	return gateProfile({ name: "m2", description, suites: step }, wait);
}

export const profile: Profile = m2Profile();
