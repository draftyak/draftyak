import type { ConfigEnv, ViteUserConfig } from "vitest/config";
import { vitestConfig } from "../../vitest.shared.ts";

// Most files start child processes, so three at a time; the walk of the whole checkout in
// workspace-policy.test.ts keeps a core beside them.
export default function config(env: ConfigEnv): ViteUserConfig {
	const base = vitestConfig(env);
	return { ...base, test: { ...base.test, maxWorkers: 3 } };
}
