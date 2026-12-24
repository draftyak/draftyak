import { readFileSync } from "node:fs";
import type { UserConfig } from "vite";
import desktop from "./vite.desktop.config.ts";

interface NativeConfig {
	readonly app: {
		readonly security: { readonly csp: Readonly<Record<string, readonly string[]>> };
	};
}

// The page runs here under the content policy that the desktop app declares for it.
const native = JSON.parse(
	readFileSync(new URL("../app/src-tauri/tauri.conf.json", import.meta.url), "utf8"),
) as NativeConfig;

const config: UserConfig = {
	...desktop,
	build: { ...desktop.build, outDir: "../e2e/dist/first-screen", emptyOutDir: true },
	preview: {
		headers: {
			"Content-Security-Policy": Object.entries(native.app.security.csp)
				.map(([directive, sources]) => [directive, ...sources].join(" "))
				.join("; "),
		},
	},
};

export default config;
