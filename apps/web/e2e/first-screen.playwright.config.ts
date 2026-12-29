import { defineConfig, type PlaywrightTestConfig } from "@playwright/test";
import existing from "./playwright.config.ts";

const config: PlaywrightTestConfig = defineConfig({
	...existing,
	testMatch: "first-screen.spec.ts",
	outputDir: "dist/first-screen-test-results",
});
export default config;
