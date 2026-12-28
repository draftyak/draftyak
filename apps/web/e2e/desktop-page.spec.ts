import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import type { ShellState } from "../src/desktop/desktop-bridge.ts";
import { expect, test } from "./app-guard.ts";
import type { ScriptedDesktop } from "./desktop-page-fixture.tsx";

declare global {
	interface Window {
		readonly desktopForTest: ScriptedDesktop;
		readonly firstStateForTest?: Partial<ShellState>;
	}
}

const READY: Partial<ShellState> = { hub: "ready", device: "confirmed" };
const VIEWS = ["Inbox", "Review", "Settings", "Scheduled", "This hub"];
const title = (page: Page) => page.getByRole("heading", { level: 1 });
const view = (page: Page, name: string) =>
	page
		.getByRole("navigation", { name: "Primary views" })
		.getByRole("button", { name, exact: true });
const operations = (page: Page) => page.evaluate(() => window.desktopForTest.operations);
const change = (page: Page, changes: Partial<ShellState>) =>
	page.evaluate((next) => window.desktopForTest.change(next), changes);
const fitsWidth = (page: Page): Promise<boolean> =>
	page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
/** Moves to the next control. On macOS, WebKit only stops at buttons while Option is held. */
const pressTab = (page: Page) => {
	const webkit = page.context().browser()?.browserType().name() === "webkit";
	return page.keyboard.press(webkit && process.platform === "darwin" ? "Alt+Tab" : "Tab");
};

async function open(page: Page, first: Partial<ShellState>): Promise<void> {
	await page.addInitScript((state) => {
		Object.defineProperty(window, "firstStateForTest", { value: state });
	}, first);
	const response = await page.goto("/");
	expect(await response?.headerValue("content-security-policy")).toContain(
		"connect-src ipc: https://ipc.localhost;",
	);
	await expect(title(page)).toBeVisible();
}

async function accessible(page: Page): Promise<void> {
	const result = await new AxeBuilder({ page })
		.setLegacyMode(true)
		.withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"])
		.analyze();
	expect(result.violations.map(({ id }) => id)).toEqual([]);
}

async function next(page: Page, changes: Partial<ShellState>, heading: string): Promise<void> {
	await change(page, changes);
	await expect(title(page)).toHaveText(heading);
	await expect(title(page)).toBeFocused();
	expect(await fitsWidth(page)).toBe(true);
	await accessible(page);
}

test("leads from the first choice to the inbox by keyboard", async ({ page }) => {
	await open(page, { mode: null, hub: "off" });
	await accessible(page);
	await page.getByRole("radio", { name: /On this computer/ }).focus();
	await page.keyboard.press("Space");
	await pressTab(page);
	await expect(page.getByRole("button", { name: "Save choice" })).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(title(page)).toHaveText("Starting your hub");
	await expect(title(page)).toBeFocused();
	await accessible(page);
	await next(page, { hub: "opening" }, "Your hub is checking its database");
	await expect(page.getByRole("alert")).toHaveCount(0);
	await next(page, { hub: "ready", device: "unconfirmed" }, "Set your PIN");
	await pressTab(page);
	const pin = page.getByRole("button", { name: "Open the PIN window" });
	await expect(pin).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page.getByText("The PIN window is open. Go on there.")).toBeVisible();
	await expect(pin).toBeFocused();
	expect(await page.evaluate(() => window.desktopForTest.commands)).toContain("openSetup");
	await accessible(page);
	await change(page, { device: "confirmed" });
	await expect(page.getByRole("main", { name: "Workspace" })).toBeFocused();
	await expect(page.getByText("Live updates current.")).toBeVisible();
	await accessible(page);
	await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:[0-9]+\/$/u);
});

test("shows every other state in words, on one screen each", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await open(page, {});
	const steps: readonly (readonly [Partial<ShellState>, string])[] = [
		[{ hub: "off" }, "Your hub isn't running"],
		[{ hub: "waiting", code: "START_FAILED" }, "Your hub starts again shortly"],
		[{ hub: "failed", code: "DATA_DIR_LOCKED" }, "Your hub didn't start"],
		[{ device: "locked", code: "HUB_MASTER_KEY_MISSING" }, "Your hub didn't start"],
		[{ hub: "ready", code: null, device: "none" }, "This computer isn't connected to its hub"],
		[{ device: "unconfirmed" }, "Set your PIN"],
		[{ device: "locked", code: "STORE_UNAVAILABLE" }, "This computer's password store is locked"],
		[{ code: "STORE_CORRUPT" }, "This computer's keys can't be used"],
		[{ code: "HUB_FORGET_UNFINISHED" }, "Forgetting your hub isn't finished"],
		[{ device: "changed", code: null }, "This computer doesn't belong to its hub any more"],
		[{ mode: "connect", hub: "off" }, "This computer doesn't belong to that hub any more"],
		[{ device: "none" }, "Connect to your hub"],
		[{ device: "unconfirmed" }, "Your hub has to confirm this computer"],
		[{ hub: "starting", device: "confirmed" }, "Reading this computer's keys"],
		[{ hub: "waiting" }, "Reconnecting to your hub"],
		[{ hub: "failed", code: "HUB_UNREACHABLE" }, "Your hub can't be reached"],
		[
			{ mode: null, hub: "off", code: null, device: "none" },
			"An inbox that feelsa little more yours.",
		],
	];
	for (const [changes, heading] of steps) await next(page, changes, heading);
	expect(await operations(page)).toEqual([]);
});

test("explains a failure with its code and a refused command with its own", async ({ page }) => {
	await open(page, { hub: "failed", code: "DATA_DIR_LOCKED" });
	await expect(page.getByRole("alert")).toContainText(
		"Another DraftYak already uses this hub's data.",
	);
	await expect(page.getByRole("alert")).toContainText("DATA_DIR_LOCKED");
	await page.evaluate(() => window.desktopForTest.refuse("retry", "HUB_ENDING"));
	const again = page.getByRole("button", { name: "Try again" });
	await again.press("Enter");
	await expect(
		page.getByText(
			"DraftYak is closing and starts nothing new. Open it again to go on. Code: HUB_ENDING",
		),
	).toBeVisible();
	await expect(again).toBeFocused();
	await accessible(page);
});

test("keeps the focus on the page when the focused button goes away", async ({ page }) => {
	await open(page, { hub: "failed", code: "DATA_DIR_LOCKED" });
	const again = page.getByRole("button", { name: "Choose again where your hub runs" });
	await again.focus();
	await change(page, { device: "confirmed" });
	await expect(again).toHaveCount(0);
	await expect(title(page)).toHaveText("Your hub didn't start");
	await expect(title(page)).toBeFocused();
});

test("leads from a damaged choice to the window that clears it", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await open(page, { mode: null, hub: "off" });
	await page.getByText("On this computer", { exact: true }).click();
	await page.evaluate(() => window.desktopForTest.refuse("selectMode", "HUB_MODE_DAMAGED"));
	await page.getByRole("button", { name: "Save choice" }).click();
	await expect(page.getByRole("alert")).toContainText("HUB_MODE_DAMAGED");
	const help = page.getByRole("button", { name: "See what helps" });
	await help.press("Enter");
	await expect(page.getByText("The window that helps is open. Go on there.")).toBeVisible();
	await expect(help).toBeFocused();
	expect(await fitsWidth(page)).toBe(true);
	await accessible(page);
	await page.getByRole("button", { name: "Try again" }).click();
	await expect(title(page)).toHaveText("Starting your hub");
});

test("says above the application why the hub doesn't answer", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await open(page, READY);
	await expect(page.getByText("Live updates current.")).toBeVisible();
	const notice = page.locator(".page-notice");
	await expect(notice).toHaveText("");
	await page.evaluate(() => window.desktopForTest.setConnected(false));
	await view(page, "This hub").press("Enter");
	await expect(notice).toHaveText(
		"Your hub didn't answer. If it runs on another computer, check that it is on and in the same network. Then try again. Code: HUB_UNREACHABLE",
	);
	expect(await fitsWidth(page)).toBe(true);
	await accessible(page);
	await page.evaluate(() => window.desktopForTest.setConnected(true));
	await page.getByRole("button", { name: "Try again" }).press("Enter");
	await expect(page.getByRole("heading", { name: "dytest-desktop-1" })).toBeVisible();
	await expect(notice).toHaveText("");
});

test("reaches every view and every screen of the hub by keyboard", async ({ page }) => {
	await open(page, READY);
	await expect(page.getByText("Live updates current.")).toBeVisible();
	await view(page, "Inbox").focus();
	for (const name of VIEWS) {
		await expect(view(page, name)).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(view(page, name)).toHaveAttribute("aria-current", "page");
		await accessible(page);
		if (name !== "This hub") await pressTab(page);
	}
	const screens = page.getByRole("navigation", { name: "Desktop screens" });
	for (const [name, ready] of [
		["Devices", "Page 1. Devices on this page: 2."],
		["Plugins", "Plugins the hub reports: 1."],
		["Security", "The hub reported its security status."],
		["Audit log", "Page 1. Events on this page: 1."],
		["Time zone", "The hub reported its time zone."],
	] as const) {
		await screens.getByRole("button", { name, exact: true }).press("Enter");
		await expect(page.getByText(ready)).toBeVisible();
		await accessible(page);
	}
	await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:[0-9]+\/$/u);
});

test("names what the hub doesn't offer instead of an empty list", async ({ page }) => {
	await open(page, READY);
	await view(page, "Scheduled").press("Enter");
	await expect(page.getByRole("heading", { name: "dytest-1@example.invalid" })).toBeVisible();
	await view(page, "Inbox").press("Enter");
	await page.evaluate(() => window.desktopForTest.stopServing("pageScheduledSends"));
	await view(page, "Scheduled").press("Enter");
	await expect(page.getByRole("alert")).toHaveText(
		"Your hub doesn't show its scheduled messages to this app yet. There may be some all the same.",
	);
	await expect(page.getByText("No scheduled messages.")).toHaveCount(0);
	await accessible(page);
	await page.evaluate(() => window.desktopForTest.stopServing("pageDevices"));
	await view(page, "This hub").press("Enter");
	await expect(page.getByRole("alert")).toHaveText(
		"This hub does not provide this information yet.",
	);
	await accessible(page);
});

test("rereads the shown view for a live update", async ({ page }) => {
	await open(page, READY);
	await view(page, "This hub").press("Enter");
	await expect(page.getByRole("heading", { name: "dytest-desktop-1" })).toBeVisible();
	await expect(page.getByText("Live updates current.")).toBeVisible();
	const before = (await operations(page)).length;
	await page.evaluate(() => window.desktopForTest.sendEvent());
	await expect.poll(async () => (await operations(page)).length).toBe(before + 4);
	expect((await operations(page)).slice(before).sort()).toEqual([
		"getOwnerSettings",
		"pageAccounts",
		"pageDevices",
		"status",
	]);
});

test("closes the application with its hub and opens a new one for the next", async ({ page }) => {
	await open(page, READY);
	await view(page, "This hub").press("Enter");
	await expect(page.getByRole("heading", { name: "dytest-desktop-1" })).toBeVisible();
	await page.evaluate(() => window.desktopForTest.setConnected(false));
	await next(page, { hub: "waiting" }, "Your hub starts again shortly");
	await expect(page.getByText(/dytest-/)).toHaveCount(0);
	expect(await page.evaluate(() => window.desktopForTest.openStreams)).toBe(0);
	const before = (await operations(page)).length;
	await page.evaluate(() => window.desktopForTest.setConnected(true));
	await change(page, { hub: "ready" });
	await expect(page.getByRole("main", { name: "Workspace" })).toBeFocused();
	await expect(page.getByText("Live updates current.")).toBeVisible();
	await expect(view(page, "Inbox")).toHaveAttribute("aria-current", "page");
	expect((await operations(page)).length).toBeGreaterThan(before);
	expect(await page.evaluate(() => window.desktopForTest.openStreams)).toBe(1);
	await next(
		page,
		{ mode: null, hub: "off", device: "none" },
		"An inbox that feelsa little more yours.",
	);
	await expect(page.locator("#root main")).toHaveCount(1);
});

test("opens the application for a hub on another computer", async ({ page }) => {
	await open(page, { mode: "connect", hub: "off", device: "unconfirmed" });
	await expect(title(page)).toHaveText("Your hub has to confirm this computer");
	await change(page, { device: "confirmed" });
	await expect(page.getByRole("main", { name: "Workspace" })).toBeFocused();
	await expect(page.getByText("Live updates current.")).toBeVisible();
});

test("ends without another request", async ({ page }) => {
	await open(page, READY);
	await expect(page.getByText("Live updates current.")).toBeVisible();
	const before = await operations(page);
	await page.evaluate(() => window.desktopForTest.close());
	await expect(page.locator("#root")).toBeEmpty();
	expect(await page.evaluate(() => window.desktopForTest.closes)).toBe(1);
	expect(await operations(page)).toEqual(before);
});

for (const width of [360, 1280])
	test(`fits every view into a ${width} pixel wide window`, async ({ page }) => {
		await page.setViewportSize({ width, height: 800 });
		await open(page, READY);
		await expect(page.getByText("Live updates current.")).toBeVisible();
		for (const name of VIEWS) {
			await view(page, name).press("Enter");
			await expect(view(page, name)).toHaveAttribute("aria-current", "page");
			expect(await fitsWidth(page)).toBe(true);
			// WebKit's report about its own styling of a select names the select only while it is there.
			await page.evaluate(
				() => new Promise((done) => requestAnimationFrame(() => setTimeout(done))),
			);
		}
	});
