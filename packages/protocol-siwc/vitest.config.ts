import type { ConfigEnv, ViteUserConfig } from "vitest/config";

// Only type imports load up front; the shared factory loads when Vitest calls this.
export default async function config(env: ConfigEnv): Promise<ViteUserConfig> {
	const { vitestConfig } = await import("../../vitest.shared.ts");
	return vitestConfig(env);
}
