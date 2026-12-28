import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page } from "@playwright/test";
import type { ShellState } from "../src/desktop/desktop-bridge.ts";
import type { ScriptedDesktop } from "./desktop-page-fixture.tsx";
import { fitsWindow, fixtureTest, openPage, pressTab } from "./fixture-page.ts";

declare global {
	interface Window {
		readonly desktopForTest: ScriptedDesktop;
		readonly firstStateForTest?: Partial<ShellState>;
	}
}

/** The policy that the desktop app sends with its page. */
const POLICY = [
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
const test = fixtureTest("/index.html", { address: "/", policy: POLICY, views: true });

const READY: Partial<ShellState> = { hub: "ready", device: "confirmed" };
const VIEWS = ["Inbox", "Review", "Settings", "Scheduled", "This hub"];
const title = (page: Page) => page.getByRole("heading", { level: 1 });
const view = (page: Page, name: string) =>
	page
		.getByRole("navigation", { name: "Primary views" })
		.getByRole("button", { name, exact: true });
const operations = (page: Page) => page.evaluate(() => window.desktopForTest.operations);
const openStreams = (page: Page) => page.evaluate(() => window.desktopForTest.openStreams);
const setConnected = (page: Page, connected: boolean) =>
	page.evaluate((next) => window.desktopForTest.setConnected(next), connected);
const change = (page: Page, changes: Partial<ShellState>) =>
	page.evaluate((next) => window.desktopForTest.change(next), changes);

async function open(page: Page, first: Partial<ShellState>): Promise<void> {
	await page.addInitScript((state) => {
		Object.defineProperty(window, "firstStateForTest", { value: state });
	}, first);
	await openPage(page, "/");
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
	expect(await fitsWindow(page)).toBe(true);
	await accessible(page);
}

/** Opens the newest conversation and writes into the reply that is drafted there. */
async function writeReply(page: Page, text: string): Promise<Locator> {
	const list = (name: string) => page.getByRole("list", { name });
	await list("Accounts")
		.getByRole("button", { name: /^dytest/ })
		.press("Enter");
	await list("Conversations")
		.getByRole("button", { name: /^DYTEST subject 71/ })
		.press("Enter");
	const reply = page.getByLabel("Draft body");
	await reply.fill(text);
	return reply;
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
	expect(await fitsWindow(page)).toBe(true);
	await accessible(page);
	await page.getByRole("button", { name: "Try again" }).click();
	await expect(title(page)).toHaveText("Starting your hub");
});

test("offers a hub from a backup beside the first choice", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await open(page, { mode: null, hub: "off" });
	const offer = page.getByRole("button", { name: "Bring your hub back from a backup" });
	await offer.press("Enter");
	await expect(page.getByText("The window for your backup is open. Go on there.")).toBeVisible();
	await expect(offer).toBeFocused();
	expect(await page.evaluate(() => window.desktopForTest.commands)).toContain("openRestore");
	expect(await fitsWindow(page)).toBe(true);
	await accessible(page);
});

test("says above the application why the hub doesn't answer", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await open(page, READY);
	await expect(page.getByText("Live updates current.")).toBeVisible();
	const notice = page.locator(".page-notice");
	await expect(notice).toHaveText("");
	await setConnected(page, false);
	await view(page, "This hub").press("Enter");
	await expect(notice).toHaveText(
		"Your hub didn't answer. If it runs on another computer, check that it is on and in the same network. Then try again. Code: HUB_UNREACHABLE",
	);
	expect(await fitsWindow(page)).toBe(true);
	await accessible(page);
	await setConnected(page, true);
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

test("backs up from the Security screen by keyboard and says how far it is", async ({ page }) => {
	await page.setViewportSize({ width: 360, height: 800 });
	await open(page, READY);
	await view(page, "This hub").press("Enter");
	await page.getByRole("button", { name: "Security", exact: true }).press("Enter");
	await expect(
		page.getByText(/^This computer hasn't saved a backup of your hub yet/),
	).toBeVisible();
	expect(await fitsWindow(page)).toBe(true);
	await accessible(page);
	const start = page.getByRole("button", { name: "Back up now" });
	await start.press("Enter");
	for (const [changes, text] of [
		[{ step: "approving" }, /^Confirm the backup with your PIN/],
		[{ step: "making" }, /^Your hub makes the backup/],
		[{ step: "waiting", code: "BACKUP_NAME_TAKEN" }, /Choose another name[.]/],
		[{ step: "saving", code: null, percent: 40, silent: true }, /DraftYak keeps asking[.]$/],
		[{ step: "idle", percent: null, silent: false, code: "BACKUP_SAVED" }, /^The backup is saved/],
	] as const) {
		await page.evaluate((next) => window.desktopForTest.changeBackup(next), changes);
		await expect(page.getByText(text)).toBeVisible();
		await expect(start).toBeFocused();
		expect(await fitsWindow(page)).toBe(true);
		await accessible(page);
	}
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

test("goes on where the owner was once the hub here has started again", async ({ page }) => {
	await open(page, READY);
	const reply = await writeReply(page, "DYTEST reply");
	await reply.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(7, 7));
	const list = page.locator(".inbox-panel__viewport");
	await list.evaluate(
		(element) =>
			new Promise<void>((done) => {
				// The list reads its place once more, a moment after it was scrolled.
				element.addEventListener("scroll", () => setTimeout(done, 300), { once: true });
				element.scrollTop = 1600;
			}),
	);
	const row = page.getByRole("button", { name: /^DYTEST subject 66/ });
	await expect(row).toBeVisible();
	await setConnected(page, false);
	await next(page, { hub: "waiting" }, "Your hub starts again shortly");
	await expect(reply).toBeHidden();
	await next(page, { hub: "starting" }, "Starting your hub");
	await next(page, { hub: "opening" }, "Your hub is checking its database");
	expect(await openStreams(page)).toBe(0);
	const before = (await operations(page)).length;
	await setConnected(page, true);
	await change(page, { hub: "ready" });
	await expect(reply).toBeFocused();
	await expect(reply).toBeInViewport();
	await page.keyboard.type("typed ");
	await expect(reply).toHaveValue("DYTEST typed reply");
	await expect(row).toBeVisible();
	expect(await list.evaluate(({ scrollTop }) => scrollTop)).toBe(1600);
	await expect(page.getByText("Live updates current.")).toBeVisible();
	expect((await operations(page)).length).toBeGreaterThan(before);
	expect(await openStreams(page)).toBe(1);
	await expect(page.locator("#root main")).toHaveCount(1);
});

test("lets a hub that failed be started again while a reply isn't saved", async ({ page }) => {
	await open(page, READY);
	const reply = await writeReply(page, "DYTEST typed reply");
	await view(page, "Settings").press("Enter");
	const question = page.getByRole("dialog");
	await expect(question).toBeVisible();
	await setConnected(page, false);
	await next(page, { hub: "failed", code: "HUB_ENDED_TOO_OFTEN" }, "Your hub didn't start");
	await expect(question).toBeHidden();
	await pressTab(page);
	await expect(page.getByRole("button", { name: "Try again" })).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page.getByText("DraftYak tried again.")).toBeVisible();
	await setConnected(page, true);
	await change(page, { hub: "ready", code: null });
	await expect(view(page, "Settings")).toBeFocused();
	await expect(view(page, "Inbox")).toHaveAttribute("aria-current", "page");
	await expect(question).toBeHidden();
	await expect(reply).toHaveValue("DYTEST typed reply");
});

test("ends the application with this computer's access and opens a new one later", async ({
	page,
}) => {
	await open(page, READY);
	const reply = await writeReply(page, "DYTEST typed reply");
	await next(page, { device: "changed" }, "This computer doesn't belong to its hub any more");
	await expect(page.locator("#root")).not.toContainText(/dytest/i);
	await expect(reply).toHaveCount(0);
	expect(await openStreams(page)).toBe(0);
	await change(page, { device: "confirmed" });
	await expect(page.getByRole("main", { name: "Workspace" })).toBeFocused();
	await expect(page.getByText("Live updates current.")).toBeVisible();
	await expect(view(page, "Inbox")).toHaveAttribute("aria-current", "page");
	await expect(reply).toHaveCount(0);
	expect(await openStreams(page)).toBe(1);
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
			expect(await fitsWindow(page)).toBe(true);
			// WebKit's report about its own styling of a select names the select only while it is there.
			await page.evaluate(
				() => new Promise((done) => requestAnimationFrame(() => setTimeout(done))),
			);
		}
	});
