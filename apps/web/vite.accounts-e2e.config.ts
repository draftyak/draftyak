import { fileURLToPath } from "node:url";
import type { UserConfig } from "vite";
import inbox from "./vite.inbox-workspace-e2e.config.ts";

const config: UserConfig = {
	...inbox,
	build: {
		...inbox.build,
		outDir: "dist/accounts",
		rolldownOptions: {
			input: fileURLToPath(new URL("./e2e/accounts.html", import.meta.url)),
		},
	},
};
export default config;
