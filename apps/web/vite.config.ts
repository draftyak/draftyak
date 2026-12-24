import { fileURLToPath } from "node:url";
import type { UserConfig } from "vite";
import { verifyAppBuild } from "./build/verify-app-build.ts";
import { reactPlugins } from "./config/react-plugins.mjs";

const config: UserConfig = {
	root: fileURLToPath(new URL(".", import.meta.url)),
	base: "./",
	envDir: false,
	publicDir: false,
	plugins: [...reactPlugins(), verifyAppBuild()],
	build: {
		outDir: "dist",
		emptyOutDir: true,
		// The polyfill fetches chunks itself, which the page's policy forbids.
		modulePreload: { polyfill: false },
	},
};

export default config;
