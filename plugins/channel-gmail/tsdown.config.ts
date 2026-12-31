import type { UserConfig } from "tsdown";

const config: UserConfig = {
	entry: [
		"src/history/initial.ts",
		"src/history/look.ts",
		"src/history/page.ts",
		"src/history/reduce.ts",
		"src/history/read.ts",
		"src/history/windows.ts",
		"src/boundary.ts",
		"src/decode.ts",
		"src/index.ts",
		"src/manifest.ts",
		"src/read.ts",
		"src/reconcile.ts",
		"src/send.ts",
		"src/sync-data.ts",
		"src/sync-history.ts",
	],
	root: "src",
	unbundle: true,
	format: "esm",
	platform: "node",
	fixedExtension: true,
	dts: { generator: "oxc" },
};
export default config;
