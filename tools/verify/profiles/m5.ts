import type { Profile } from "../lib/registry.ts";
import { step } from "../steps/m5.ts";
import { type BenchWait, gateProfile } from "./m1.ts";

export function m5Profile(wait: BenchWait = {}): Profile {
	const description =
		"pnpm verify:m5: prerequisites, the default steps, the M5 suites with strict skips, pnpm adr; it fails while a clause of docs/roadmap/m5.md has no test and lists the clauses that are postponed or wait for a person";
	return gateProfile({ name: "m5", description, suites: step }, wait);
}

export const profile: Profile = m5Profile();
