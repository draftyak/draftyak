import os from "node:os";
import { fileURLToPath } from "node:url";
import type { ConfigEnv, ViteUserConfig } from "vitest/config";

// Only Node and type imports load up front; the shared factory loads when Vitest calls this.
export default async function config(env: ConfigEnv): Promise<ViteUserConfig> {
	const { heavyVitestConfig } = await import("../../vitest.shared.ts");
	const base = heavyVitestConfig(env, {
		"ipv6-loopback": {
			description: "an IPv6 loopback interface (::1)",
			detect: () =>
				Object.values(os.networkInterfaces()).some((entries) =>
					(entries ?? []).some(
						(entry) => entry.internal && entry.family === "IPv6" && entry.address === "::1",
					),
				),
		},
	});
	return {
		...base,
		test: {
			...base.test,
			execArgv: [
				"--require",
				fileURLToPath(new URL("../hub/test/helpers/loopback-preload.cjs", import.meta.url)),
			],
		},
	};
}
