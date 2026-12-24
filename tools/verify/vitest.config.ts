import type { ConfigEnv, ViteUserConfig } from "vitest/config";
import { vitestConfig } from "../../vitest.shared.ts";

// The gate's slow tests, nine tenths of this package's time: the files that run in parts and two more.
// CI's changes job sets DRAFTYAK_GATE_TESTS to false for a pull request that changes nothing they
// read; any other value, or none, runs them.
const slow = ["test/*.[0-9]*.test.ts", "test/imports.test.ts", "test/source-route.test.ts"];

// Most files start child processes, so three at a time; the walk of the whole checkout in
// workspace-policy.test.ts keeps a core beside them.
export default function config(env: ConfigEnv): ViteUserConfig {
	const base = vitestConfig(env);
	const left = process.env.DRAFTYAK_GATE_TESTS === "false" ? slow : [];
	return {
		...base,
		test: { ...base.test, maxWorkers: 3, exclude: [...(base.test?.exclude ?? []), ...left] },
	};
}
