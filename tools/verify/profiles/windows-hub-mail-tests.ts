import type { Profile } from "../lib/registry.ts";
import { partitionTests } from "./windows-tests.ts";

export const profile: Profile = {
	name: "windows-hub-mail-tests",
	description: "Windows Hub unit tests of the outbox and the sync after windows-core succeeds",
	select: (steps) => partitionTests(steps, "hub-mail"),
};
