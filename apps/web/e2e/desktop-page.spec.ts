import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page } from "@playwright/test";
import type { ShellState } from "../src/desktop/desktop-bridge.ts";
import { id, type SendState } from "../test/app/scripted-mail.ts";
import type { ScriptedDesktop } from "./desktop-page-fixture.tsx";
import { fitsWindow, fixtureTest, openPage, pressTab, tabTo } from "./fixture-page.ts";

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
		// The text of a message is a region within a region of the same name.
		.exclude(".message-body")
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
	// In one step, because the page also comes back by itself.
	await page.getByRole("button", { name: "Try again" }).evaluate((again: HTMLElement) => {
		window.desktopForTest.setConnected(true);
		again.click();
	});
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
		[{ step: "waiting", code: "BACKUP_NAME_TAKEN" }, /needs another name[.]/],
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

test("shows the link that skips to the content only to the keyboard", async ({ page }) => {
	await open(page, READY);
	const link = page.getByRole("link", { name: "Skip to content" });
	const shown = () =>
		link.evaluate((element) => {
			const { x, y, width, height } = element.getBoundingClientRect();
			return document.elementFromPoint(x + width / 2, y + height / 2) === element;
		});
	expect(await shown()).toBe(false);
	await link.focus();
	expect(await shown()).toBe(true);
	await accessible(page);
	await page.keyboard.press("Enter");
	await expect(page.getByRole("main", { name: "Workspace" })).toBeFocused();
	expect(await shown()).toBe(false);
});

test("frames the content that the link has led to until the focus goes on", async ({ page }) => {
	await open(page, READY);
	const main = page.getByRole("main", { name: "Workspace" });
	await page.getByRole("link", { name: "Skip to content" }).press("Enter");
	await expect(main).toBeFocused();
	await expect(main).toHaveCSS("outline-style", "solid");
	await accessible(page);
	await pressTab(page);
	const next = main.locator(":focus");
	await expect(next).toHaveCount(1);
	await expect(main).toHaveCSS("outline-style", "none");
	await main.focus();
	await expect(main).toHaveCSS("outline-style", "none");
});

test("draws no frame around what only the page itself focuses", async ({ page }) => {
	await open(page, { hub: "opening" });
	await change(page, { hub: "ready", device: "unconfirmed" });
	await expect(title(page)).toBeFocused();
	await expect(title(page)).toHaveCSS("outline-style", "none");
	await pressTab(page);
	const pin = page.getByRole("button", { name: "Open the PIN window" });
	await expect(pin).toBeFocused();
	await expect(pin).toHaveCSS("outline-style", "solid");
	await change(page, { device: "confirmed" });
	const main = page.getByRole("main", { name: "Workspace" });
	await expect(main).toBeFocused();
	await expect(main).toHaveCSS("outline-style", "none");
});

test("shows each setting below its name", async ({ page }) => {
	await open(page, READY);
	await view(page, "Settings").press("Enter");
	const settings = page.getByRole("region", { name: "Settings", exact: true });
	const box = async (locator: Locator) => {
		const { x, y, height } = (await locator.boundingBox()) ?? { x: 0, y: 0, height: 0 };
		return { left: x, top: y, bottom: y + height };
	};
	for (const name of ["Owner time zone", "Working hours start", "Working hours end"]) {
		const label = await box(settings.getByText(name, { exact: true }));
		const field = await box(settings.getByLabel(name, { exact: true }));
		expect(field.left).toBeCloseTo(label.left, 0);
		expect(field.top).toBeGreaterThanOrEqual(label.bottom);
	}
	await accessible(page);
	expect(await fitsWindow(page)).toBe(true);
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
				function stopHub(): void {
					window.desktopForTest.setConnected(false);
					window.desktopForTest.change({ hub: "waiting" });
					done();
				}
				// The list reads its place once more a moment later, and is hidden by then.
				element.addEventListener("scroll", stopHub, { once: true });
				element.scrollTop = 1600;
			}),
	);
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
	await expect(page.getByRole("button", { name: /^DYTEST subject 66/ })).toBeVisible();
	expect(await list.evaluate(({ scrollTop }) => scrollTop)).toBe(1600);
	await expect(page.getByText("Live updates current.")).toBeVisible();
	expect((await operations(page)).length).toBeGreaterThan(before);
	expect(await openStreams(page)).toBe(1);
	await expect(page.locator("#root main")).toHaveCount(1);
});

for (const [asked, name] of [
	["whether to leave a reply", "Settings"],
	["whether to discard a draft", "Discard draft"],
] as const)
	test(`lets a hub that failed be started again when it is asked ${asked}`, async ({ page }) => {
		await open(page, READY);
		const reply = await writeReply(page, "DYTEST typed reply");
		const asks = page.getByRole("button", { name, exact: true });
		await asks.press("Enter");
		const question = page.getByRole("dialog");
		await expect(question).toBeVisible();
		await setConnected(page, false);
		await next(page, { hub: "failed", code: "HUB_ENDED_TOO_OFTEN" }, "Your hub didn't start");
		await expect(question).toBeHidden();
		const kept = page.getByLabel("Your unsaved text for Re: DYTEST subject 71");
		await expect(kept).toHaveValue("DYTEST typed reply");
		await pressTab(page);
		await expect(page.getByRole("button", { name: "Try again" })).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(page.getByText("DraftYak tried again.")).toBeVisible();
		await setConnected(page, true);
		await change(page, { hub: "ready", code: null });
		await expect(asks).toBeFocused();
		await expect(kept).toHaveCount(0);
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

const SEND = id(700);
const OPEN = "Open the trusted window";
const button = (scope: Page | Locator, name: string) =>
	scope.getByRole("button", { name, exact: true });
const sending = (page: Page) => page.getByRole("region", { name: "Send this reply" });
const reviews = (page: Page) => page.evaluate(() => window.desktopForTest.reviews);
const setReview = (page: Page, answer: string | null) =>
	page.evaluate((next) => window.desktopForTest.setReview(next), answer);
/** What the owner decides in the trusted window, or what the hub does with the send later. */
const put = (page: Page, state: SendState, told = true) =>
	page.evaluate(([next, says]) => window.desktopForTest.putSend(11, next, says), [
		state,
		told,
	] as const);

async function openReply(page: Page): Promise<void> {
	await open(page, READY);
	await expect(page.getByText("Live updates current.")).toBeVisible();
	const row = (list: string, name: RegExp) =>
		page.getByRole("list", { name: list }).getByRole("button", { name });
	await row("Accounts", /^first/).press("Enter");
	await row("Conversations", /^Subject 11/).press("Enter");
	await expect(page.getByLabel("Draft body")).toHaveValue("Reply 11");
}

/** The saved reply waits for its approval, and the focus is still on the button that asked. */
async function askToSend(page: Page): Promise<void> {
	await openReply(page);
	await button(page, "Ask to send now").press("Enter");
	await expect(sending(page)).toContainText("Revision 1 waits for your approval");
}

test("leads from a reply to its approval and takes it back in time, by keyboard", async ({
	page,
}) => {
	await askToSend(page);
	const panel = sending(page);
	await page.getByLabel("Draft body").focus();
	await tabTo(page, button(panel, OPEN));
	await accessible(page);
	await page.keyboard.press("Enter");
	await expect(panel).toContainText("The trusted window opened.");
	await expect(button(panel, "Show the trusted window again")).toBeFocused();
	expect(await reviews(page)).toEqual([{ kind: "send", ids: [SEND] }]);
	await put(page, "APPROVED");
	await expect(panel).toContainText("This send is approved.");
	// The hub's clock is an hour ahead of this computer's.
	await expect(panel.getByRole("timer")).toHaveText(/^(?:10|[1-9]) more seconds?$/);
	await expect(panel.getByRole("heading")).toBeFocused();
	await accessible(page);
	await tabTo(page, button(panel, "Take back"));
	await page.keyboard.press("Enter");
	await expect(panel).toContainText("Revision 1 wasn't sent, because the send was cancelled.");
	await expect(panel.getByRole("heading")).toBeFocused();
	await expect(button(panel, "Ask to send now")).toBeEnabled();
	await accessible(page);
	const asked = await operations(page);
	expect(asked.filter((name) => /^(?:cancelOutboxItem|requestDraftSend)$/.test(name))).toEqual([
		"requestDraftSend",
		"cancelOutboxItem",
	]);
});

test("says that it's too late for a send that is on its way", async ({ page }) => {
	await askToSend(page);
	const panel = sending(page);
	await put(page, "APPROVED");
	const back = button(panel, "Take back");
	await expect(back).toBeVisible();
	// The hub starts to send it before the page hears of that.
	await put(page, "SENDING", false);
	await back.press("Enter");
	await expect(panel).toContainText("This send is on its way, so it can't be taken back any more.");
	await expect(back).toHaveCount(0);
	await expect(panel.getByRole("heading")).toBeFocused();
	await accessible(page);
	await put(page, "SENT");
	await expect(panel).toContainText("This reply was sent.");
	await expect(panel.getByRole("button")).toHaveCount(0);
});

test("counts down and still offers to take a send back when its time is over", async ({ page }) => {
	await askToSend(page);
	await put(page, "APPROVED");
	const panel = sending(page);
	// Each second is on the page for just as long as the wait between two looks at it.
	await expect(panel.getByRole("timer")).toHaveText(/^[1-3] more seconds?$/, { timeout: 15_000 });
	await expect(panel.getByRole("timer")).toHaveCount(0);
	await expect(panel).toContainText("It can go out at any moment");
	await button(panel, "Take back").press("Enter");
	await expect(panel).toContainText("because the send was cancelled.");
});

test("shows what the owner refused, and what expired, where the reply is", async ({ page }) => {
	await askToSend(page);
	const panel = sending(page);
	await button(panel, OPEN).press("Enter");
	await put(page, "REJECTED");
	await expect(panel).toContainText("Revision 1 wasn't sent, because the request was rejected.");
	await expect(button(panel, OPEN)).toHaveCount(0);
	await expect(panel.getByRole("heading")).toBeFocused();
	await button(panel, "Ask to send now").press("Enter");
	await button(panel, OPEN).press("Enter");
	expect((await reviews(page)).map(({ ids }) => ids[0])).toEqual([SEND, id(701)]);
	await put(page, "EXPIRED");
	await expect(panel).toContainText("Revision 1 wasn't sent, because it wasn't approved in time.");
	await accessible(page);
});

test("opens one window for a double click and for a key that is held down", async ({ page }) => {
	await askToSend(page);
	const panel = sending(page);
	await setReview(page, null);
	await button(panel, OPEN).dblclick();
	await button(panel, OPEN).focus();
	await page.keyboard.down("Enter");
	await page.keyboard.down("Enter");
	await page.keyboard.up("Enter");
	await expect(panel).toContainText("Opening the trusted window.");
	expect(await reviews(page)).toHaveLength(1);
	await accessible(page);
	await setReview(page, "opened");
	const again = button(panel, "Show the trusted window again");
	await again.dblclick();
	expect(await reviews(page)).toHaveLength(2);
	await again.focus();
	await page.keyboard.down("Enter");
	await page.keyboard.down("Enter");
	await page.keyboard.up("Enter");
	await expect(panel).toContainText("The trusted window opened.");
	expect(await reviews(page)).toHaveLength(3);
});

test("gives its own sentence for each reason why the window didn't open", async ({ page }) => {
	await page.setViewportSize({ width: 360, height: 800 });
	await askToSend(page);
	const panel = sending(page);
	const open = button(panel, OPEN);
	const sentences = new Set<string>();
	const codes = [
		"PANEL_BUSY",
		"DEVICE_NOT_CONFIRMED",
		"DEVICE_CAPABILITY_MISSING",
		"NOT_FOUND",
		"OPERATION_MISMATCH",
		"HUB_NOT_READY",
	];
	for (const code of codes) {
		await setReview(page, code);
		await open.press("Enter");
		await expect(panel.getByRole("alert")).toContainText(`Code: ${code}`);
		await expect(open).toBeFocused();
		sentences.add((await panel.getByRole("alert").innerText()).replace(code, ""));
		expect(await fitsWindow(page)).toBe(true);
	}
	await accessible(page);
	expect(sentences.size).toBe(codes.length);
	// The window is open then, and it shows this reason itself.
	await setReview(page, "REVIEW_NOT_PERMITTED");
	await open.press("Enter");
	await expect(panel).toContainText("It says why you can't approve this send there.");
	await expect(panel.getByRole("alert")).toHaveCount(0);
});

test("approves from the review list and takes the send back there", async ({ page }) => {
	await askToSend(page);
	await view(page, "Review").press("Enter");
	const queue = page.getByRole("region", { name: "Pending approval queue" });
	await button(queue, OPEN).press("Enter");
	await expect(queue).toContainText("The trusted window opened.");
	expect(await reviews(page)).toEqual([{ kind: "send", ids: [SEND] }]);
	await expect(queue).toContainText("The trusted window shows all of it.");
	await expect(button(page, "Try again")).toHaveCount(0);
	await accessible(page);
	await put(page, "APPROVED");
	const moving = page.getByRole("region", { name: "On their way" });
	await expect(moving.getByRole("timer")).toHaveText(/ more seconds?$/);
	await expect(page.getByRole("heading", { name: "Pending approval queue" })).toBeFocused();
	await accessible(page);
	await button(moving, "Take back").press("Enter");
	await expect(page.getByRole("region", { name: "Ended proposals" })).toContainText("Cancelled");
	await expect(moving).toHaveCount(0);
});

const WITHDRAWAL = "To withdraw it, change its draft in the inbox and save it.";
async function changeDraft(page: Page): Promise<void> {
	await page.getByLabel("Draft body").fill("Reply 11, but later");
	await button(page, "Save draft").press("Enter");
	await expect(page.getByText("Saved as revision 2 (Owner).")).toBeVisible();
}

test("withdraws a waiting send in the way that the review list names", async ({ page }) => {
	await askToSend(page);
	await view(page, "Review").press("Enter");
	const queue = page.getByRole("region", { name: "Pending approval queue" });
	await button(queue, OPEN).press("Enter");
	await expect(queue).toContainText(`Without your approval it doesn't go out. ${WITHDRAWAL}`);
	await view(page, "Inbox").press("Enter");
	await changeDraft(page);
	await expect(button(sending(page), OPEN)).toHaveCount(0);
	await expect(button(sending(page), "Ask to send now")).toBeEnabled();
	await view(page, "Review").press("Enter");
	await page.evaluate(() => window.desktopForTest.sendEvent());
	await expect(page.getByRole("region", { name: "Ended proposals" })).toContainText(
		"Replaced by a newer version",
	);
	await expect(queue.getByRole("button")).toHaveCount(0);
});

/** An approved send at a chosen time, in the view that lists it. */
async function planSend(page: Page): Promise<Locator> {
	await openReply(page);
	await page.getByText("Choose a time").press("Enter");
	const time = page.getByLabel("Local date and time");
	const day = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
	await time.fill(`${day}T10:00`);
	await time.press("Enter");
	await button(page, "Ask to send at a chosen time").press("Enter");
	await button(sending(page), OPEN).press("Enter");
	await put(page, "SCHEDULED");
	await expect(sending(page)).toContainText(`This send is approved and goes out at ${day}T10:00`);
	await expect(button(sending(page), "Take back")).toBeVisible();
	await view(page, "Scheduled").press("Enter");
	return page
		.getByRole("listitem")
		.filter({ has: page.getByRole("heading", { name: "sender112@example.test" }) });
}
const report = (page: Page) => page.locator("[data-action-status]");

test("gives a planned message a new time, which counts after its approval", async ({ page }) => {
	const row = await planSend(page);
	await button(row, "Reschedule").press("Enter");
	await button(row, "Tomorrow at 09:00").press("Enter");
	await setReview(page, "PANEL_BUSY");
	await button(row, "Continue to approval").press("Enter");
	await expect(report(page)).toContainText(
		"The message to sender112@example.test is a draft again. Its new time counts only after you approve it.",
	);
	await expect(report(page).getByRole("alert")).toContainText("The trusted window is busy");
	await expect(row).toHaveCount(0);
	await accessible(page);
	await setReview(page, "opened");
	await tabTo(page, button(report(page), OPEN));
	await page.keyboard.press("Enter");
	await expect(report(page)).toContainText("The trusted window opened.");
	expect((await reviews(page)).map(({ ids }) => ids[0])).toEqual([SEND, id(701), id(701)]);
	await put(page, "SCHEDULED");
	await expect(report(page)).toHaveText(
		"The message to sender112@example.test was approved again. The list below shows its current state.Dismiss",
	);
	await expect(row).toContainText("Goes out");
	await expect(page.getByRole("heading", { name: "Scheduled messages" })).toBeFocused();
	await accessible(page);
});

test("leads back to the draft when a planned message isn't approved again", async ({ page }) => {
	await page.setViewportSize({ width: 360, height: 800 });
	const row = await planSend(page);
	await button(row, "Send now").press("Enter");
	await button(row, "Continue to approval").press("Enter");
	await expect(report(page)).toContainText(
		"The message to sender112@example.test is a draft again. It goes out only after you approve it.",
	);
	expect(await fitsWindow(page)).toBe(true);
	await put(page, "REJECTED");
	await expect(report(page)).toContainText("You refused the message to sender112@example.test");
	await accessible(page);
	await button(report(page), "Open the draft").press("Enter");
	await expect(view(page, "Inbox")).toHaveAttribute("aria-current", "page");
	await expect(page.getByRole("main", { name: "Workspace" })).toBeFocused();
	await expect(page.getByLabel("Draft body")).toHaveValue("Reply 11");
	await expect(button(sending(page), "Ask to send now")).toBeEnabled();
});

test("withdraws a planned message in the way that its report names", async ({ page }) => {
	const row = await planSend(page);
	await button(row, "Send now").press("Enter");
	await button(row, "Continue to approval").press("Enter");
	await expect(report(page)).toContainText(
		`Without your approval it doesn't go out. ${WITHDRAWAL}`,
	);
	await button(report(page), "Open the draft").press("Enter");
	await changeDraft(page);
	await view(page, "Scheduled").press("Enter");
	await expect(report(page)).toContainText(
		"The draft of the message to sender112@example.test was changed, so it won't be sent as it was.",
	);
	await expect(button(report(page), OPEN)).toHaveCount(0);
});

test("sends a planned message now and takes it back in time", async ({ page }) => {
	const row = await planSend(page);
	await button(row, "Send now").press("Enter");
	await button(row, "Continue to approval").press("Enter");
	await expect(report(page)).toContainText("The trusted window opened.");
	await put(page, "APPROVED");
	await expect(report(page)).toContainText("The message to sender112@example.test is approved.");
	await expect(report(page).getByRole("timer")).toHaveText(/^(?:10|[1-9]) more seconds?$/);
	await accessible(page);
	await button(report(page), "Take back").press("Enter");
	await expect(report(page)).toContainText("was taken back. It is back in your drafts.");
	await expect(button(report(page), "Open the draft")).toBeVisible();
});
