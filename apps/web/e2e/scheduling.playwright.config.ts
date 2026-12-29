import type { PlaywrightTestConfig } from "@playwright/test";
import base from "./playwright.config.ts";

const config: PlaywrightTestConfig = {
	...base,
	testMatch: "scheduling.spec.ts",
	outputDir: "dist/scheduling-results",
};
export default config;
