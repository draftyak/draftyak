import { defineConfig, type UserConfig } from "tsdown";

// The hub's own process, built after tsdown.config.ts and beside the migrations it copied. A shared
// build would split both into chunks, and each has to stay a single file.
const config: UserConfig = defineConfig({
	entry: { hub: "src/hub.ts" },
	format: "esm",
	platform: "node",
	outputOptions: { codeSplitting: false },
	dts: false,
	clean: false,
	copy: [
		{
			from: `node_modules/better-sqlite3-multiple-ciphers/prebuilds/${process.platform}-${process.arch}.node`,
			to: "dist/native",
		},
	],
});
export default config;
