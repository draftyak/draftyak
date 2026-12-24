import { spikeVitestConfig } from "@draftyak/spike-kit/vitest";
import type { ConfigEnv, ViteUserConfig } from "vitest/config";

export default function config(env: ConfigEnv): ViteUserConfig {
	const base = spikeVitestConfig(env);
	// ekm.heavy and sidecar.heavy each run cargo builds; one file at a time keeps them from competing.
	if (env.mode !== "heavy") return { ...base, test: { ...base.test, fileParallelism: false } };
	// The heavy tier removes what stage-sidecar writes before its first file and after its last.
	return {
		...base,
		test: { ...base.test, fileParallelism: false, globalSetup: ["./test/unstage.ts"] },
	};
}
