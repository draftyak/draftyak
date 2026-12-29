import type { ConfigEnv, ViteUserConfig } from "vitest/config";
import { vitestConfig } from "../../vitest.shared.ts";

// The gate's slow tests, nine tenths of this package's time: the files that run in parts and two more.
// CI's changes job sets DRAFTYAK_GATE_TESTS to false for a pull request that changes nothing they
// read. On Windows two jobs share the unit tests: false in one leaves the slow ones out, and only in
// the other runs nothing else. Any other value, or none, runs them all.
const slow = ["test/*.[0-9]*.test.ts", "test/imports.test.ts", "test/source-route.test.ts"];

// Most files start child processes, so three at a time; the walk of the whole checkout in
// workspace-policy.test.ts keeps a core beside them. The slow ones alone, without it, take four.
export default function config(env: ConfigEnv): ViteUserConfig {
	const base = vitestConfig(env);
	const left = process.env.DRAFTYAK_GATE_TESTS === "false" ? slow : [];
	const only = process.env.DRAFTYAK_GATE_TESTS === "only" && env.mode === "test";
	return {
		...base,
		test: {
			...base.test,
			maxWorkers: only ? 4 : 3,
			// The same globs, written out: the reserved gate takes no name for an include.
			...(only
				? {
						include: ["test/*.[0-9]*.test.ts", "test/imports.test.ts", "test/source-route.test.ts"],
					}
				: {}),
			exclude: [...(base.test?.exclude ?? []), ...left],
		},
	};
}
