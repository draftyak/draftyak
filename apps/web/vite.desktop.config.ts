import { fileURLToPath } from "node:url";
import type { UserConfig } from "vite";
import { verifyNativeAppBuild } from "./build/verify-app-build.ts";
import { reactPlugins } from "./config/react-plugins.mjs";

/** The desktop app's own page. The browser's page can't serve both: its policy refuses the app's calls. */
const config: UserConfig = {
	root: fileURLToPath(new URL("./desktop", import.meta.url)),
	base: "./",
	envDir: false,
	publicDir: false,
	plugins: [
		...reactPlugins(),
		verifyNativeAppBuild({
			nativeConfigFile: new URL("../app/src-tauri/tauri.conf.json", import.meta.url),
		}),
	],
	build: { outDir: "dist", emptyOutDir: true, modulePreload: { polyfill: false } },
};

export default config;
