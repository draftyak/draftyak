import type { ConfigEnv, ViteUserConfig } from "vitest/config";

// Only type imports load up front; the shared factory loads when Vitest calls this.
export default async function config(env: ConfigEnv): Promise<ViteUserConfig> {
	const { vitestConfig } = await import("../../vitest.shared.ts");
	const { reactPlugins } = await import("../../apps/web/config/react-plugins.mjs");
	const base = vitestConfig(env);
	const plugins = [...(base.plugins ?? []), ...reactPlugins()];
	return { ...base, plugins, test: { ...base.test, environment: "jsdom" } };
}
