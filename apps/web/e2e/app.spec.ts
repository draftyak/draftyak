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
const EMPTY_REVIEW = "Choose an account to review proposals and scheduled sends.";
const view = (page: Page, name: string) =>
	page
		.getByRole("navigation", { name: "Primary views" })
		.getByRole("button", { name, exact: true });
const account = (page: Page, name: RegExp) =>
	page.getByRole("list", { name: "Accounts" }).getByRole("button", { name });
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
	await expect(page.getByText("Choose an account", { exact: true })).toBeVisible();
	await accessible(page);
	await view(page, "Inbox").focus();
	await pressTab(page);
	await expect(view(page, "Review")).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page.getByText(EMPTY_REVIEW)).toBeVisible();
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
	await expect(page.getByText(EMPTY_REVIEW)).toBeVisible();
	await page.goForward();
	await expect(page.getByLabel("Owner time zone")).toBeVisible();
	await page.reload();
	await expect(page.getByLabel("Owner time zone")).toBeVisible();
	await page.evaluate(() => {
		window.location.hash = "#/inbox";
	});
	await expect(page.getByText("Choose an account", { exact: true })).toBeVisible();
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

test("reads a conversation, edits its reply and saves it by keyboard", async ({ page }) => {
	await open(page);
	await account(page, /^first/).press("Enter");
	const row = page
		.getByRole("list", { name: "Conversations" })
		.getByRole("button", { name: /^Subject 11/ });
	await row.press("Enter");
	await expect(page.getByText("Body of message 112")).toBeVisible();
	const reply = page.getByLabel("Draft body");
	await expect(reply).toHaveValue("Reply 11");
	await accessible(page);
	await reply.fill("Reply 11 from the owner");
	await view(page, "Settings").press("Enter");
	const question = page.getByRole("dialog");
	await expect(question).toBeVisible();
	await accessible(page);
	await page.keyboard.press("Escape");
	await expect(question).toBeHidden();
	await expect(view(page, "Inbox")).toHaveAttribute("aria-current", "page");
	await expect(reply).toHaveValue("Reply 11 from the owner");
	await page.getByRole("button", { name: "Save draft" }).press("Enter");
	await expect(page.getByText("Saved as revision 2 (Owner).")).toBeVisible();
	await accessible(page);
	await view(page, "Settings").press("Enter");
	await expect(page.getByLabel("Owner time zone")).toBeVisible();
	expect((await requests(page)).filter((line) => line.startsWith("POST"))).toHaveLength(1);
});

test("asks before the browser's back button drops a reply", async ({ page }) => {
	await open(page, "/#/settings");
	await view(page, "Inbox").press("Enter");
	await account(page, /^first/).press("Enter");
	await page
		.getByRole("list", { name: "Conversations" })
		.getByRole("button", { name: /^Subject 12/ })
		.press("Enter");
	const reply = page.getByLabel("Draft body");
	await reply.fill("Not saved yet");
	const question = page.getByRole("dialog");
	await page.goBack();
	await expect(question).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(question).toBeHidden();
	await expect(page).toHaveURL(/\/#\/inbox$/u);
	await expect(reply).toHaveValue("Not saved yet");
	await page.goBack();
	await question.getByRole("button", { name: "Leave and drop my text" }).press("Enter");
	await expect(page.getByLabel("Owner time zone")).toBeVisible();
	await expect(page).toHaveURL(/\/#\/settings$/u);
});

test("reloads once for one event and keeps the chosen account", async ({ page }) => {
	await open(page, "/#/settings");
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
	await expect(account(page, /^first/)).toBeVisible();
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
