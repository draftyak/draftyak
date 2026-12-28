import type { PlaywrightTestConfig } from "@playwright/test";
import base from "./playwright.config.ts";

const config: PlaywrightTestConfig = {
	...base,
	testMatch: "message-content.spec.ts",
	outputDir: "dist/message-content-results",
};
export default config;
