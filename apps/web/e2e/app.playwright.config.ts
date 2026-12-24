import { defineConfig, type PlaywrightTestConfig } from "@playwright/test";
import existing from "./playwright.config.ts";

const config: PlaywrightTestConfig = defineConfig({
	...existing,
	testMatch: "app.spec.ts",
	outputDir: "dist/app-test-results",
});
export default config;
