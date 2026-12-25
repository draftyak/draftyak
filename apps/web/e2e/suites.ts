export interface Suite {
	/** Selects the suite on the command line. */
	readonly name: string;
	/** Builds and serves the page. Both configs are relative to this folder. */
	readonly vite: string;
	readonly playwright: string;
	readonly entry: `/${string}.html`;
}

/** Every browser suite, in the order it runs. */
export const suites: readonly Suite[] = [
	{
		name: "flags",
		vite: "../vite.e2e.config.ts",
		playwright: "./playwright.config.ts",
		entry: "/index.html",
	},
	{
		name: "virtual-list",
		vite: "../vite.virtual-list-e2e.config.ts",
		playwright: "./virtual-list.playwright.config.ts",
		entry: "/virtual-list.html",
	},
	{
		name: "inbox",
		vite: "../vite.inbox-workspace-e2e.config.ts",
		playwright: "./inbox-workspace.playwright.config.ts",
		entry: "/inbox-workspace.html",
	},
	{
		name: "message-content",
		vite: "../vite.message-content-e2e.config.ts",
		playwright: "./message-content.playwright.config.ts",
		entry: "/message-content.html",
	},
	{
		name: "review",
		vite: "../vite.review-e2e.config.ts",
		playwright: "./review.playwright.config.ts",
		entry: "/review.html",
	},
	{
		name: "scheduling",
		vite: "./vite.scheduling-e2e.config.ts",
		playwright: "./scheduling.playwright.config.ts",
		entry: "/scheduling.html",
	},
	{
		name: "app",
		vite: "../vite.app-e2e.config.ts",
		playwright: "./app.playwright.config.ts",
		entry: "/index.html",
	},
	// The page that ships, exactly as the build writes it.
	{
		name: "shipped-app",
		vite: "../vite.config.ts",
		playwright: "./shipped-app.playwright.config.ts",
		entry: "/index.html",
	},
	{
		name: "first-screen",
		vite: "../vite.first-screen-e2e.config.ts",
		playwright: "./first-screen.playwright.config.ts",
		entry: "/index.html",
	},
	{
		name: "desktop-page",
		vite: "../vite.desktop-page-e2e.config.ts",
		playwright: "./desktop-page.playwright.config.ts",
		entry: "/index.html",
	},
];
