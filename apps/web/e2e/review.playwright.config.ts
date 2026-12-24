import type { PlaywrightTestConfig } from "@playwright/test";
import base from "./playwright.config.ts";

const config: PlaywrightTestConfig = {
	...base,
	testMatch: "review.spec.ts",
	outputDir: "dist/review-results",
};
export default config;
