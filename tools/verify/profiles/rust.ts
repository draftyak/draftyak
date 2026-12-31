import { type Profile, stepsFor } from "../lib/registry.ts";

export const profile: Profile = {
	name: "rust",
	description:
		"CI's full job when crates/ or the desktop app changes: cargo fmt, cargo-deny, clippy and tests for the crates/ workspace, and the desktop app's checks; needs cargo, cargo-deny and a display",
	select: (steps) => stepsFor("rust", steps),
};
