import {
	test as base,
	expect,
	type PlaywrightTestArgs,
	type PlaywrightTestOptions,
	type PlaywrightWorkerArgs,
	type PlaywrightWorkerOptions,
	type TestType,
} from "@playwright/test";
import { settled } from "./fixture-page.ts";

declare global {
	interface Window {
		readonly policyViolationsForTest: readonly string[];
	}
}

// WebKit styles the inside of every <select> itself and reports that against the page's policy, for
// a bare element too. Chromium runs the same tests and reports only what the application does.
const WEBKIT_SELECT = {
	violation: "style-src-attr on a select",
	console:
		"Refused to apply a stylesheet because its hash, its nonce, or 'unsafe-inline' does not appear in the style-src directive of the Content Security Policy.",
};

/** Fails a test on any policy violation, outside request, dialog, popup or console error. */
export const test: TestType<
	PlaywrightTestArgs & PlaywrightTestOptions & { guarded: undefined },
	PlaywrightWorkerArgs & PlaywrightWorkerOptions
> = base.extend<{ guarded: undefined }>({
	guarded: [
		async ({ page, context, baseURL, browserName }, use) => {
			if (baseURL === undefined) throw new Error("DYTEST missing application origin");
			const origin = new URL(baseURL).origin;
			const raw: unknown = JSON.parse(process.env.DRAFTYAK_E2E_ALLOWED_PATHS ?? "null");
			if (!Array.isArray(raw) || !raw.includes("/index.html"))
				throw new Error("DYTEST invalid application asset catalogue");
			const assets = new Set<unknown>(raw);
			const problems: string[] = [];
			const ownReport = (kind: keyof typeof WEBKIT_SELECT, text: string) =>
				browserName === "webkit" && text === WEBKIT_SELECT[kind];
			page.on("pageerror", (error) => problems.push(`page error: ${error.name}`));
			page.on("console", (message) => {
				if (message.type() !== "error" && message.type() !== "warning") return;
				if (!ownReport("console", message.text())) problems.push(`console: ${message.text()}`);
			});
			page.on("websocket", () => problems.push("socket"));
			page.on("dialog", (dialog) => {
				problems.push("dialog");
				void dialog.dismiss().catch(() => {});
			});
			page.on("download", () => problems.push("download"));
			context.on("page", () => problems.push("popup"));
			await context.route("**/*", async (route) => {
				const request = route.request();
				const url = new URL(request.url());
				if (
					request.method() === "GET" &&
					url.origin === origin &&
					url.search === "" &&
					assets.has(url.pathname)
				)
					return route.continue();
				problems.push(`request: ${request.method()} ${request.resourceType()}`);
				return route.abort("blockedbyclient");
			});
			await page.addInitScript(() => {
				const violations: string[] = [];
				Object.defineProperty(window, "policyViolationsForTest", {
					get: () => [...violations],
				});
				document.addEventListener("securitypolicyviolation", ({ effectiveDirective, target }) => {
					const place = target instanceof HTMLSelectElement ? " on a select" : "";
					violations.push(effectiveDirective + place);
				});
			});
			await use(undefined);
			await settled(page);
			const violations = await page.evaluate(() => window.policyViolationsForTest);
			expect(violations.filter((directive) => !ownReport("violation", directive))).toEqual([]);
			expect(problems).toEqual([]);
			expect(await page.locator("[style],img,iframe,object,embed").count()).toBe(0);
		},
		{ auto: true },
	],
});
export { expect };
