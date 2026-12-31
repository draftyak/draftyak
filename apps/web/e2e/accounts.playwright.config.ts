import type { PlaywrightTestConfig } from "@playwright/test";
import base from "./playwright.config.ts";

const config: PlaywrightTestConfig = {
	...base,
	testMatch: "accounts.spec.ts",
	outputDir: "dist/accounts-results",
};
export default config;
