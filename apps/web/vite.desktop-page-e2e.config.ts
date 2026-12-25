import type { UserConfig } from "vite";
import shipped from "./vite.first-screen-e2e.config.ts";

const ENTRY = "../src/desktop/main.tsx";

/** The desktop app's page, policy and build checks. Only the entry differs: it scripts both ports. */
const config: UserConfig = {
	...shipped,
	plugins: [
		{
			name: "scripted-native-entry",
			transformIndexHtml: {
				order: "pre",
				handler(html) {
					if (!html.includes(ENTRY)) throw new Error("The page has no known entry");
					return html.replace(ENTRY, "../e2e/desktop-page-fixture.tsx");
				},
			},
		},
		...(shipped.plugins ?? []),
	],
	build: { ...shipped.build, outDir: "../e2e/dist/desktop-page", emptyOutDir: true },
};

export default config;
