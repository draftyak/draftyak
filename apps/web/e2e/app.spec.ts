import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import type { ScriptedHub } from "./app-fixture.tsx";
import { expect, test } from "./app-guard.ts";

declare global {
	interface Window {
		readonly hubForTest: ScriptedHub;
		readonly hubOffForTest?: boolean;
	}
}

const UNREACHABLE = "The hub can't be reached. Check that it is running, then try again.";
const view = (page: Page, name: string) =>
	page
		.getByRole("navigation", { name: "Primary views" })
		.getByRole("button", { name, exact: true });
const requests = (page: Page) => page.evaluate(() => window.hubForTest.requests);
/** Moves to the next control. On macOS, WebKit only stops at buttons while Option is held. */
const pressTab = (page: Page) => {
	const webkit = page.context().browser()?.browserType().name() === "webkit";
	return page.keyboard.press(webkit && process.platform === "darwin" ? "Alt+Tab" : "Tab");
};

async function open(page: Page, path = "/"): Promise<void> {
	const response = await page.goto(path);
	expect(response?.status()).toBe(200);
	// The page brings its own policy, so nothing here may add one.
	expect(response?.headers()["content-security-policy"]).toBeUndefined();
	await expect(page.getByRole("heading", { name: "DraftYak", exact: true })).toBeVisible();
}

async function accessible(page: Page): Promise<void> {
	const result = await new AxeBuilder({ page })
		.setLegacyMode(true)
		.withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
		.analyze();
	expect(result.violations.map(({ id }) => id)).toEqual([]);
}

test("moves through the three views by keyboard", async ({ page }) => {
	await open(page);
	await expect(page.getByText("The inbox isn't available yet.")).toBeVisible();
	await accessible(page);
	await view(page, "Inbox").focus();
	await pressTab(page);
	await expect(view(page, "Review")).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page.getByText("Reviewing replies isn't available yet.")).toBeVisible();
	await expect(view(page, "Review")).toHaveAttribute("aria-current", "page");
	await expect(view(page, "Review")).toBeFocused();
	await expect(page).toHaveURL(/\/#\/review$/u);
	await pressTab(page);
	await expect(view(page, "Settings")).toBeFocused();
	await page.keyboard.press("Space");
	await expect(page.getByRole("group", { name: "Working days" })).toBeVisible();
	await expect(page).toHaveURL(/\/#\/settings$/u);
	await accessible(page);
});

test("keeps the view in the page address", async ({ page }) => {
	await open(page, "/#/review");
	await expect(view(page, "Review")).toHaveAttribute("aria-current", "page");
	await view(page, "Settings").press("Enter");
	await expect(page.getByLabel("Owner time zone")).toBeVisible();
	await page.goBack();
	await expect(page.getByText("Reviewing replies isn't available yet.")).toBeVisible();
	await page.goForward();
	await expect(page.getByLabel("Owner time zone")).toBeVisible();
	await page.reload();
	await expect(page.getByLabel("Owner time zone")).toBeVisible();
	await page.evaluate(() => {
		window.location.hash = "#/inbox";
	});
	await expect(page.getByText("The inbox isn't available yet.")).toBeVisible();
	await expect(view(page, "Inbox")).toHaveAttribute("aria-current", "page");
});

test("saves the settings once by keyboard and says so where the focus is", async ({ page }) => {
	await open(page, "/#/settings");
	await expect(page.getByText("Live updates current.")).toBeVisible();
	const start = page.getByLabel("Working hours start");
	await start.fill("08:30");
	await start.press("Enter");
	const saved = page.getByText("Settings saved.");
	await expect(saved).toBeFocused();
	await expect(start).toHaveValue("08:30");
	expect((await requests(page)).filter((line) => line.startsWith("PUT"))).toEqual([
		"PUT /api/v1/settings",
	]);
});

test("reloads once for one event and keeps the chosen account", async ({ page }) => {
	await open(page);
	await expect(page.getByText("Live updates current.")).toBeVisible();
	const chosen = page.getByText("Chosen account: second");
	await page.getByRole("button", { name: "second Email", exact: true }).press("Enter");
	await expect(chosen).toBeVisible();
	const before = (await requests(page)).length;
	await page.evaluate(() => window.hubForTest.sendEvent());
	await expect.poll(async () => (await requests(page)).length).toBe(before + 2);
	await expect(page.getByText("Live updates current.")).toBeVisible();
	expect((await requests(page)).slice(before).sort()).toEqual([
		"GET /api/v1/accounts",
		"GET /api/v1/settings",
	]);
	expect(await page.evaluate(() => window.hubForTest.streams)).toBe(1);
	await expect(chosen).toBeVisible();
});

test("offers one way back when the hub is off", async ({ page }) => {
	await page.addInitScript(() => {
		Object.defineProperty(window, "hubOffForTest", { value: true });
	});
	await open(page);
	await expect(page.getByRole("alert")).toHaveText(UNREACHABLE);
	await accessible(page);
	const again = page.getByRole("button", { name: "Try again", exact: true });
	await again.press("Enter");
	await expect(page.getByRole("alert")).toHaveText(UNREACHABLE);
	await expect(again).toBeFocused();
	await expect(page.locator("body")).not.toContainText("DYTEST");
	await page.evaluate(() => window.hubForTest.setReachable(true));
	await again.press("Space");
	await expect(page.getByText("Live updates current.")).toBeVisible();
	await expect(page.getByRole("button", { name: "first Email", exact: true })).toBeVisible();
});

test("ends without another request", async ({ page }) => {
	await open(page);
	await expect(page.getByText("Live updates current.")).toBeVisible();
	const before = await requests(page);
	await page.evaluate(() => window.hubForTest.close());
	expect(await page.evaluate(() => window.hubForTest.closed)).toBe(true);
	await expect(page.locator("#root")).toBeEmpty();
	expect(await requests(page)).toEqual(before);
});

for (const width of [360, 1280])
	test(`fits a ${width} pixel wide window`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await open(page, "/#/settings");
		await expect(page.getByLabel("Owner time zone")).toBeVisible();
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
		).toBe(true);
	});
