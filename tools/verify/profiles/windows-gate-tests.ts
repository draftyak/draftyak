import type { Profile } from "../lib/registry.ts";
import { partitionTests } from "./windows-tests.ts";

export const profile: Profile = {
	name: "windows-gate-tests",
	description: "Windows runs of the gate's slow unit tests after windows-core succeeds",
	select: (steps) => partitionTests(steps, "gate"),
};
