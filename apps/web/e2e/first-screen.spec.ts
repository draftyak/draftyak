import AxeBuilder from "@axe-core/playwright";
import { test as base, expect, type Page } from "@playwright/test";

interface NativeCall {
	readonly command: string;
	readonly args: { readonly mode?: string };
}
interface NativeFixture {
	readonly calls: NativeCall[];
	mode: string | null;
	settle?: (outcome: "accept" | "refuse") => void;
}
declare global {
	interface Window {
		firstScreenViolationsForTest?: string[];
		firstScreenNativeForTest?: NativeFixture;
	}
}

// The policy that the desktop app sends with this page.
const CSP = [
	"default-src 'none'",
	"script-src 'self'",
	"style-src 'self'",
	"img-src 'self'",
	"connect-src ipc: https://ipc.localhost",
	"frame-src 'none'",
	"worker-src 'none'",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'none'",
	"frame-ancestors 'none'",
	"require-trusted-types-for 'script'",
	"trusted-types 'none'",
].join("; ");

const test = base.extend<{ native: boolean; view: Page }>({
	native: [true, { option: true }],
	view: async ({ page, context, baseURL, native }, use) => {
		if (baseURL === undefined) throw new Error("DYTEST missing loopback origin");
		const origin = new URL(baseURL).origin;
		const assets: unknown = JSON.parse(process.env.DRAFTYAK_E2E_ALLOWED_PATHS ?? "null");
		if (!Array.isArray(assets) || !assets.includes("/index.html"))
			throw new Error("DYTEST invalid asset catalogue");
		const problems: string[] = [];
		page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
		page.on("console", (message) => {
			if (message.type() === "error") problems.push(`console error: ${message.text()}`);
		});
		page.on("websocket", () => problems.push("websocket"));
		page.on("popup", () => problems.push("popup"));
		await context.route("**/*", async (route) => {
			const url = new URL(route.request().url());
			if (
				route.request().method() === "GET" &&
				url.origin === origin &&
				assets.includes(url.pathname)
			)
				return route.continue();
			problems.push(`request: ${url.pathname}`);
			return route.abort("blockedbyclient");
		});
		await context.addInitScript((present) => {
			const violations: string[] = [];
			window.firstScreenViolationsForTest = violations;
			document.addEventListener("securitypolicyviolation", (event) => {
				violations.push(event.violatedDirective);
			});
			if (!present) return;
			// Only the two commands that the native app allows this page to call.
			const fixture: NativeFixture = { calls: [], mode: null };
			window.firstScreenNativeForTest = fixture;
			Object.assign(window, {
				isTauri: true,
				__TAURI_INTERNALS__: {
					invoke(command: string, args: NativeCall["args"]): Promise<unknown> {
						fixture.calls.push({ command, args });
						if (command === "shell_state") return Promise.resolve({ mode: fixture.mode });
						if (command !== "shell_select_mode") return Promise.reject(new Error("DYTEST"));
						return new Promise((resolve, reject) => {
							fixture.settle = (outcome) => {
								delete fixture.settle;
								if (outcome === "refuse") return reject(new Error("DYTEST"));
								fixture.mode = args.mode ?? null;
								resolve({ mode: fixture.mode });
							};
						});
					},
				},
			});
		}, native);
		const response = await page.goto("/");
		expect(await response?.headerValue("content-security-policy")).toBe(CSP);
		await expect(page.getByRole("heading", { level: 1 })).toHaveText(
			"An inbox that feelsa little more yours.",
		);
		await use(page);
		await page.waitForLoadState("networkidle");
		expect(await page.evaluate(() => window.firstScreenViolationsForTest)).toEqual([]);
		expect(problems).toEqual([]);
	},
});

async function answer(page: Page, outcome: "accept" | "refuse"): Promise<void> {
	await page.waitForFunction(() => window.firstScreenNativeForTest?.settle !== undefined);
	await page.evaluate((value) => window.firstScreenNativeForTest?.settle?.(value), outcome);
}
const calls = (page: Page): Promise<readonly NativeCall[] | undefined> =>
	page.evaluate(() => window.firstScreenNativeForTest?.calls);
const fitsWidth = (page: Page): Promise<boolean> =>
	page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
// An option that works has the same background as the panel around it.
const looksSwitchedOff = (page: Page) =>
	expect.poll(() =>
		page.evaluate(() => {
			const background = (selector: string) => {
				const element = document.querySelector(selector);
				return element === null ? null : getComputedStyle(element).backgroundColor;
			};
			return background(".setup-screen__mode") !== background(".setup-screen__panel");
		}),
	);
const hub = (page: Page) => page.getByRole("radio", { name: /On this computer/ });
const connect = (page: Page) => page.getByRole("radio", { name: /Connect to my hub/ });
const save = (page: Page) => page.getByRole("button", { name: "Save choice" });

test.describe("in a browser", () => {
	test.use({ native: false });
	test("shows the choice but offers nothing to save", async ({ view }) => {
		await expect(view.getByText("Open the desktop app to save your choice.")).toBeVisible();
		await expect(hub(view)).toBeDisabled();
		await expect(connect(view)).toBeDisabled();
		await expect(save(view)).toBeDisabled();
		await looksSwitchedOff(view).toBe(true);
		expect(await fitsWidth(view)).toBe(true);
	});
});

test("saves a choice only after the native app confirmed it", async ({ view }) => {
	await expect(hub(view)).toBeEnabled();
	await looksSwitchedOff(view).toBe(false);
	await view.getByText("On this computer", { exact: true }).click();
	await save(view).click();
	await expect(view.getByRole("button", { name: "Saving…" })).toBeDisabled();
	await expect(hub(view)).toBeDisabled();
	await expect(view.getByText("Saved for this session")).toHaveCount(0);
	await answer(view, "accept");
	await expect(view.getByText("Saved for this session")).toBeVisible();
	await expect(save(view)).toBeDisabled();
	await view.getByText("Connect to my hub", { exact: true }).click();
	await save(view).click();
	await answer(view, "accept");
	await expect(view.getByText("Connect to a hub")).toBeVisible();
	await expect(connect(view)).toBeChecked();
	expect(await calls(view)).toEqual([
		{ command: "shell_state", args: {} },
		{ command: "shell_select_mode", args: { mode: "hub" } },
		{ command: "shell_select_mode", args: { mode: "connect" } },
	]);
});

test("keeps a refused choice unsaved and saves it on the next try", async ({ view }) => {
	await expect(hub(view)).toBeEnabled();
	await view.getByText("On this computer", { exact: true }).click();
	await save(view).click();
	await answer(view, "refuse");
	await expect(view.getByRole("alert")).toHaveText("Your choice wasn’t saved. Try again.");
	await expect(view.getByText("Saved for this session")).toHaveCount(0);
	await view.getByRole("button", { name: "Try again" }).click();
	await answer(view, "accept");
	await expect(view.getByText("Saved for this session")).toBeVisible();
	await expect(view.getByRole("alert")).toHaveCount(0);
});

test("works from the keyboard in a narrow window", async ({ view }) => {
	await view.setViewportSize({ width: 390, height: 844 });
	await expect(hub(view)).toBeEnabled();
	await hub(view).focus();
	await view.keyboard.press("ArrowDown");
	await expect(connect(view)).toBeChecked();
	await view.keyboard.press("Enter");
	await expect(save(view)).toBeEnabled();
	expect(await fitsWidth(view)).toBe(true);
	expect((await calls(view))?.map(({ command }) => command)).toEqual(["shell_state"]);
});

test("meets the automated accessibility rules in both states", async ({ view }) => {
	const violations = async () =>
		(await new AxeBuilder({ page: view }).analyze()).violations.map(({ id }) => id);
	await expect(hub(view)).toBeEnabled();
	expect(await violations()).toEqual([]);
	await view.getByText("On this computer", { exact: true }).click();
	await save(view).click();
	await answer(view, "accept");
	await expect(view.getByText("Saved for this session")).toBeVisible();
	expect(await violations()).toEqual([]);
});
