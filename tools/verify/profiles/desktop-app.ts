import { type Profile, stepsFor } from "../lib/registry.ts";

export const profile: Profile = {
	name: "desktop-app",
	description:
		"CI's Windows and macOS jobs when crates/ or the desktop app changes: the tests of the app and its crates, with the built hub and in real windows too, and the app's debug build; needs cargo and a desktop",
	select: (steps) => stepsFor("desktop-app", steps),
};
