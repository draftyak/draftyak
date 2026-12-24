import { defineConfig, type PlaywrightTestConfig } from "@playwright/test";
import existing from "./playwright.config.ts";

const config: PlaywrightTestConfig = defineConfig({
	...existing,
	testMatch: "shipped-app.spec.ts",
	outputDir: "dist/shipped-app-test-results",
});
export default config;
