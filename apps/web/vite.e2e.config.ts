import { fileURLToPath } from "node:url";
import type { UserConfig } from "vite";
import { reactPlugins } from "./config/react-plugins.mjs";

/** Every fixture page may load its own script and style files, and nothing else. */
const FIXTURE_POLICY = [
	"default-src 'none'",
	"script-src 'self'",
	"style-src 'self'",
	"connect-src 'none'",
	"img-src 'none'",
	"frame-src 'none'",
	"object-src 'none'",
	"form-action 'none'",
	"base-uri 'none'",
	"frame-ancestors 'none'",
	"require-trusted-types-for 'script'",
	"trusted-types 'none'",
].join("; ");

/** Builds one page of e2e/ into a folder of its own, so that no build clears another one. */
export function fixtureConfig(page: string, folder: string = page): UserConfig {
	return {
		root: fileURLToPath(new URL("./e2e", import.meta.url)),
		envDir: false,
		publicDir: false,
		plugins: reactPlugins(),
		build: {
			outDir: `dist/${folder}`,
			emptyOutDir: true,
			rolldownOptions: {
				input: fileURLToPath(new URL(`./e2e/${page}.html`, import.meta.url)),
			},
		},
		preview: { headers: { "Content-Security-Policy": FIXTURE_POLICY } },
	};
}

const config: UserConfig = fixtureConfig("index", "flags");

export default config;
