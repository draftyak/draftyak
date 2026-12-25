import { type Profile, stepsFor } from "../lib/registry.ts";

export const profile: Profile = {
	name: "desktop-app",
	description:
		"CI's Windows and macOS jobs when crates/ or the desktop app changes: the tests of the app and its crates, and the app's debug build; needs cargo",
	select: (steps) => stepsFor("desktop-app", steps),
};
