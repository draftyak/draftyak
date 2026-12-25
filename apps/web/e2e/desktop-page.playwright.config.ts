import { defineConfig, type PlaywrightTestConfig } from "@playwright/test";
import existing from "./playwright.config.ts";

const config: PlaywrightTestConfig = defineConfig({
	...existing,
	testMatch: "desktop-page.spec.ts",
	outputDir: "dist/desktop-page-test-results",
});
export default config;
