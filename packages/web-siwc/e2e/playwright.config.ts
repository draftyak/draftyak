import existing from "../../../apps/web/e2e/playwright.config.ts";

const config: typeof existing = {
	...existing,
	testMatch: "plan.spec.ts",
	outputDir: "dist/plan-test-results",
};
export default config;
