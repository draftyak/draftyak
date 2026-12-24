import type { UserConfig } from "vite";
import app from "./vite.config.ts";

const ENTRY = "/src/main.tsx";

/** The shipped page, policy and build checks. Only the entry differs: it scripts the platform. */
const config: UserConfig = {
	...app,
	plugins: [
		{
			name: "scripted-platform-entry",
			transformIndexHtml: {
				order: "pre",
				handler(html) {
					if (!html.includes(ENTRY)) throw new Error("The page has no known entry");
					return html.replace(ENTRY, "/e2e/app-fixture.tsx");
				},
			},
		},
		...(app.plugins ?? []),
	],
	build: { ...app.build, outDir: "e2e/dist/app", emptyOutDir: true },
};

export default config;
