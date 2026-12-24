import { defineConfig, type UserConfig } from "tsdown";

// The files of the hub's own process, built after tsdown.config.ts and beside the migrations it
// copied. A shared build would split them into chunks, and each has to stay a single file.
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
		...singleFile,
		entry: { hub: "src/hub.ts" },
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
