import { fileURLToPath } from "node:url";
import type { UserConfig } from "vite";
import app from "../../../apps/web/vite.config.ts";

const ENTRY = "/src/main.tsx";

/** The app's own page, policy and build checks. Only the entry differs: it shows the plan's parts. */
const config: UserConfig = {
	...app,
	plugins: [
		{
			name: "plan-screens-entry",
			transformIndexHtml: {
				order: "pre",
				handler(html) {
					if (!html.includes(ENTRY)) throw new Error("The page has no known entry");
					return html.replace(ENTRY, "../../packages/web-siwc/e2e/plan-fixture.tsx");
				},
			},
		},
		...(app.plugins ?? []),
	],
	build: {
		...app.build,
		outDir: fileURLToPath(new URL("./dist/plan", import.meta.url)),
		emptyOutDir: true,
	},
};

export default config;
