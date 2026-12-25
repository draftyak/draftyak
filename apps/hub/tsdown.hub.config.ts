import { defineConfig, type UserConfig } from "tsdown";

// The files of the hub's own process, built after tsdown.config.ts and beside the migrations it
// copied. A shared build would split them into chunks, and each has to stay a single file. The
// desktop app installs them without the workspace, so each holds every package it uses.
const singleFile: UserConfig = {
	format: "esm",
	platform: "node",
	outputOptions: { codeSplitting: false },
	dts: false,
	clean: false,
};

/** For a file that runs without node_modules: an import that needs a package stops the build. */
export const selfContained: UserConfig = {
	...singleFile,
	// css-tree's default build reads its grammar from node_modules at run time; this one contains it.
	alias: { "css-tree": "css-tree/dist/csstree.esm" },
	deps: { alwaysBundle: [/.*/], onlyImport: [] },
};

const config: UserConfig[] = defineConfig([
	{
		...selfContained,
		entry: { hub: "src/hub.ts" },
		// The hub's tsconfig.json maps the database package to its type file, which isn't code.
		tsconfig: "../../tsconfig.base.json",
		// Without these, ws looks for two optional packages in the folders above the installed hub.
		define: {
			"process.env.WS_NO_BUFFER_UTIL": '"1"',
			"process.env.WS_NO_UTF_8_VALIDATE": '"1"',
		},
		copy: [
			{
				from: `node_modules/better-sqlite3-multiple-ciphers/prebuilds/${process.platform}-${process.arch}.node`,
				to: "dist/native",
			},
		],
	},
	{
		...selfContained,
		// The mail parser starts this file from the folder of the bundle that contains the parser.
		entry: { "worker-entry": "@draftyak/content/worker-entry" },
	},
]);
export default config;
