import { fileURLToPath } from "node:url";
import type { ConfigEnv, ViteUserConfig } from "vitest/config";

// Only Node and type imports load up front; the shared factory loads when Vitest calls this.
export default async function config(env: ConfigEnv): Promise<ViteUserConfig> {
	const { heavyVitestConfig } = await import("../../vitest.shared.ts");
	const base = heavyVitestConfig(env);
	return {
		...base,
		test: {
			...base.test,
			maxWorkers: 1,
			execArgv: [
				"--require",
				fileURLToPath(new URL("../../apps/hub/test/helpers/loopback-preload.cjs", import.meta.url)),
			],
		},
	};
}
