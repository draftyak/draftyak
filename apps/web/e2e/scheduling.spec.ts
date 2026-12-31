import { expect, type Locator, type Page } from "@playwright/test";
import { expectAccessible, fitsWindow, fixtureTest, pressTab, tabTo } from "./fixture-page.ts";
import type { HubForTest } from "./scheduling-fixture.tsx";

/** The owner's zone is America/Chicago. This one changes its clocks too, but on other days. */
const BROWSER_ZONE = "Europe/Berlin";
/** Six days before the clocks go forward in the owner's zone, where it's 09:00. */
const NOW = Date.UTC(2026, 2, 2, 15);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const test = fixtureTest("/scheduling.html").extend({
	page: async ({ page }, use) => {
		// The page has to open with this clock, or its scripts would keep the real one.
		await page.clock.install({ time: NOW });
		await use(page);
	},
});
test.use({ timezoneId: BROWSER_ZONE });
test.beforeEach(async ({ page }) => {
	const zone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
	expect(zone).toBe(BROWSER_ZONE);
});

const panel = (page: Page) => page.getByRole("region", { name: "Send this reply" });
const field = (page: Page) => page.getByLabel("Local date and time");
const problem = (page: Page) => panel(page).getByRole("alert");
const ask = (page: Page) => page.getByRole("button", { name: "Ask to send at a chosen time" });
const scheduled = (page: Page) => page.getByRole("region", { name: "Scheduled sends" });
const asked = (page: Page) => page.evaluate(() => [...window.scheduling.asked]);
const change = (page: Page, hub: Partial<HubForTest>) =>
	page.evaluate((value) => window.scheduling.change(value), hub);
/** WebKit's date field differs from system to system, so only Chromium's is typed into. */
const inChromium = (page: Page) => page.context().browser()?.browserType().name() === "chromium";

/** Opens the reply and its choice of a time by keyboard. The field has the focus then. */
async function openTimeChoice(page: Page): Promise<void> {
	await tabTo(page, page.getByRole("button", { name: /^DYTEST question Email/ }));
	await page.keyboard.press("Enter");
	await tabTo(page, panel(page).getByText("Choose a time"));
	await page.keyboard.press("Enter");
	await expect(field(page)).toBeVisible();
	// Where WebKit's field has parts, one of them can show the focus in its place.
	if (inChromium(page)) await tabTo(page, field(page));
	else await pressTab(page);
}

async function enterTime(page: Page, wall: string): Promise<void> {
	await expect(field(page)).toBeFocused();
	await field(page).fill(wall);
	await expect(field(page)).toHaveValue(wall);
}

async function showReview(page: Page): Promise<void> {
	await page.evaluate(() => window.scheduling.showReview());
	await expect(scheduled(page)).toContainText("Schedule data status: Ready");
}

/** The owner comes back to the window, and the page reads everything again. Nothing has changed. */
async function comeBack(page: Page): Promise<void> {
	await page.evaluate(() => {
		document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
		for (const name of ["pageshow", "focus", "online"]) window.dispatchEvent(new Event(name));
	});
	await change(page, {});
	// What the page would do a moment later happens now.
	await page.clock.runFor(MINUTE);
}

/** The time comes while the page is open, and then the computer sleeps for a day. */
async function pass(page: Page, time: number): Promise<void> {
	await page.clock.pauseAt(time - MINUTE);
	await page.clock.runFor(2 * MINUTE);
	await page.clock.resume();
	await comeBack(page);
	await page.clock.fastForward(DAY);
	await comeBack(page);
	expect(await page.evaluate(() => Date.now())).toBeGreaterThan(time + DAY);
}

async function expectFitsAndAccessible(page: Page): Promise<void> {
	for (const width of [320, 1280]) {
		await page.setViewportSize({ width, height: 900 });
		expect(await fitsWindow(page), `${width} pixels`).toBe(true);
	}
	await expectAccessible(page);
}

test("the hour that spring skips in the owner's zone is refused", async ({ page }) => {
	await openTimeChoice(page);
	// The browser's zone skips this one, the owner's doesn't.
	await enterTime(page, "2026-03-29T02:30");
	await page.keyboard.press("Enter");
	await expect(problem(page)).toHaveCount(0);
	await expect(panel(page)).toContainText("Chosen: 2026-03-29 02:30 (America/Chicago, UTC-05:00).");

	await enterTime(page, "2026-03-08T02:30");
	await page.keyboard.press("Enter");
	await expect(problem(page)).toHaveText("This local time does not exist in the owner time zone.");
	await expect(field(page)).toHaveAttribute("aria-invalid", "true");
	await expect(field(page)).toBeFocused();
	await expect(panel(page)).toContainText("No time is chosen yet.");
	await tabTo(page, ask(page));
	await page.keyboard.press("Enter");
	expect(await asked(page)).toEqual([]);
});

test("the hour that autumn repeats in the owner's zone offers both", async ({ page }) => {
	// The hub takes a time up to 30 days ahead.
	await page.clock.setSystemTime(Date.UTC(2026, 9, 20, 15));
	await openTimeChoice(page);
	// The browser's zone repeats this one, the owner's doesn't.
	await enterTime(page, "2026-10-25T02:30");
	await page.keyboard.press("Enter");
	await expect(panel(page)).toContainText("Chosen: 2026-10-25 02:30 (America/Chicago, UTC-05:00).");

	await enterTime(page, "2026-11-01T01:30");
	await page.keyboard.press("Enter");
	await expect(problem(page)).toHaveText("This local time occurs twice. Choose an occurrence.");
	await expect(panel(page)).toContainText("No time is chosen yet.");
	const choices = panel(page)
		.getByRole("group", { name: /occurrence/ })
		.getByRole("button");
	await expect(choices).toHaveText([
		"Use first occurrence (UTC-05:00)",
		"Use second occurrence (UTC-06:00)",
	]);
	await tabTo(page, choices.nth(0));
	await page.keyboard.press("Enter");
	await expect(choices).toHaveCount(0);
	await expect(panel(page)).toContainText("Chosen: 2026-11-01 01:30 (America/Chicago, UTC-05:00).");

	// The focus doesn't come back to the field by itself.
	await field(page).focus();
	await enterTime(page, "2026-11-01T01:45");
	await page.keyboard.press("Enter");
	await tabTo(page, choices.nth(1));
	await page.keyboard.press("Enter");
	await expect(choices).toHaveCount(0);
	await expect(panel(page)).toContainText("Chosen: 2026-11-01 01:45 (America/Chicago, UTC-06:00).");
	await tabTo(page, ask(page));
	await page.keyboard.press("Enter");
	expect((await asked(page)).map((request) => JSON.parse(request).schedule)).toEqual([
		expect.objectContaining({
			notBefore: Date.UTC(2026, 10, 1, 7, 45),
			localWallTime: "2026-11-01T01:45-06:00",
		}),
	]);
});

test("a send at a chosen time is asked for by keyboard, once, in the owner's zone", async ({
	page,
}) => {
	await openTimeChoice(page);
	await expect(panel(page)).toContainText("Owner time zone: America/Chicago");
	if (inChromium(page)) {
		// The computer's language decides if the day or the month comes first, so both are 03.
		await page.keyboard.type("03032026");
		await page.keyboard.press("ArrowRight");
		await page.keyboard.type("0915AM");
		await expect(field(page)).toHaveValue("2026-03-03T09:15");
	} else await enterTime(page, "2026-03-03T09:15");
	await tabTo(page, page.getByRole("button", { name: "Use this time" }));
	await page.keyboard.press("Space");
	await expect(page.getByLabel("Selected local time")).toHaveText("2026-03-03T09:15-06:00");
	const lateness = page.getByLabel("It may go out late by up to");
	await tabTo(page, lateness);
	await page.keyboard.type("4");
	await expect(lateness).toHaveValue("14400");
	const hold = page.getByLabel("Hold it if a new message arrives");
	await tabTo(page, hold);
	await page.keyboard.press("Space");
	await expect(hold).not.toBeChecked();
	await tabTo(page, ask(page));
	await page.keyboard.press("Enter");
	await page.keyboard.press("Enter");

	const waits = panel(page).getByRole("status").filter({ hasText: "Nothing has been sent." });
	await expect(waits).toContainText("Revision 1 waits for your approval");
	await expect(waits).toContainText("2026-03-03 09:15 (America/Chicago, UTC-06:00)");
	await expect(ask(page)).toBeFocused();
	// Also with the send waiting, another press asks for nothing.
	await page.keyboard.press("Enter");
	await expect(page.locator("body")).not.toContainText(BROWSER_ZONE);
	expect((await asked(page)).map((request) => JSON.parse(request))).toEqual([
		{
			draftId: String(40).padStart(26, "0"),
			expectedRev: 1,
			schedule: {
				kind: "at",
				notBefore: Date.UTC(2026, 2, 3, 15, 15),
				zone: "America/Chicago",
				localWallTime: "2026-03-03T09:15-06:00",
				latenessSec: 14_400,
				holdIfNewInbound: false,
			},
		},
	]);
});

test("the page sends nothing by itself when a chosen time comes", async ({ page }) => {
	await openTimeChoice(page);
	await enterTime(page, "2026-03-02T10:00");
	await page.keyboard.press("Enter");
	await expect(panel(page)).toContainText("Chosen: 2026-03-02 10:00");
	await pass(page, Date.UTC(2026, 2, 2, 16));
	expect(await asked(page)).toEqual([]);
	await expect(panel(page)).toContainText("Chosen: 2026-03-02 10:00");

	await enterTime(page, "2026-03-05T09:15");
	await page.keyboard.press("Enter");
	await tabTo(page, ask(page));
	await page.keyboard.press("Enter");
	const waits = panel(page).getByRole("status").filter({ hasText: "Nothing has been sent." });
	await expect(waits).toContainText("2026-03-05 09:15");
	await pass(page, Date.UTC(2026, 2, 5, 15, 15));
	await expect(waits).toContainText("2026-03-05 09:15");
	expect(await asked(page)).toHaveLength(1);
});

test("a missed window is for the hub to tell, and then a new approval is needed", async ({
	page,
}) => {
	const times = (part: Locator) =>
		part
			.locator("time")
			.evaluateAll((all) => all.map((time) => [time.textContent, time.getAttribute("datetime")]));
	// The clocks go forward in between, so the two offsets differ.
	const both = [
		["2026-03-08T01:30-06:00 (America/Chicago)", "2026-03-08T07:30:00.000Z"],
		["2026-03-08T03:30-05:00 (America/Chicago)", "2026-03-08T08:30:00.000Z"],
	];
	await showReview(page);
	const state = scheduled(page).getByRole("cell", { name: "Scheduled", exact: true });
	await expect(state).toBeVisible();
	await expect(scheduled(page)).toContainText("Owner time zone: America/Chicago");
	expect(await times(scheduled(page))).toEqual(both);
	await expect(page.locator("body")).not.toContainText(BROWSER_ZONE);
	const inspect = scheduled(page).getByRole("button");
	await tabTo(page, inspect);
	await page.keyboard.press("Enter");
	const inspected = [`inspect ${String(60).padStart(26, "0")}`];
	expect(await asked(page)).toEqual(inspected);

	await pass(page, Date.UTC(2026, 2, 8, 7, 30));
	await expect(state).toBeVisible();
	expect(await asked(page)).toEqual(inspected);

	await change(page, { missed: true });
	await expect(inspect).toHaveCount(0);
	await expect(page.getByRole("heading", { name: "Scheduled sends" })).toBeFocused();
	const proposal = page.getByRole("article");
	await expect(proposal).toContainText("Needs approval again");
	await expect(proposal).toContainText("Delivery window missed");
	await expect(proposal).toContainText("It needs a new approval before it can go out.");
	await expect(proposal).toContainText("DYTEST subject");
	expect(await times(proposal)).toEqual(both);
	await expect(page.getByText(/in the trusted window of the desktop app/)).toBeVisible();
	await expect(proposal.getByRole("button")).toHaveCount(0);
});

test("a window that is over by the page's clock is still scheduled while the hub says so", async ({
	page,
}) => {
	await page.clock.setSystemTime(Date.UTC(2026, 2, 9, 12));
	await showReview(page);
	const state = scheduled(page).getByRole("cell", { name: "Scheduled", exact: true });
	await expect(state).toBeVisible();
	await expect(page.getByText("No proposals awaiting approval")).toBeVisible();
	await expect(page.getByRole("article")).toHaveCount(0);
	await comeBack(page);
	await expect(state).toBeVisible();
	await expect(page.getByRole("article")).toHaveCount(0);
});

test("the owner reads what has to be on for a scheduled send", async ({ page }) => {
	for (const [scheduling, words] of [
		[null, "The hub's scheduling status isn't known, so these may not go out on time."],
		[
			{ mode: "sidecar", scheduler: "running", syncPaused: false },
			"Sidecar mode requires the app to remain open.",
		],
		[
			{ mode: "service", scheduler: "running", syncPaused: false },
			"Service mode still requires the hub service to be running.",
		],
	] as const) {
		await change(page, { scheduling });
		await showReview(page);
		const limits = page.getByRole("complementary", { name: "Scheduling limits" });
		await expect(limits).toBeVisible();
		await expect(limits.getByRole("listitem")).toHaveText([
			"Scheduled sends require the computer to be awake and the hub to be running.",
			"Changing a scheduled time requires fresh owner approval.",
			words,
		]);
	}
});

test("a choice between two hours fits both windows and has no WCAG A or AA violations", async ({
	page,
}) => {
	await openTimeChoice(page);
	await enterTime(page, "2026-11-01T01:30");
	await page.keyboard.press("Enter");
	await expect(panel(page).getByRole("group", { name: /occurrence/ })).toBeVisible();
	await expectFitsAndAccessible(page);
});

test("a send that was asked for fits both windows and has no WCAG A or AA violations", async ({
	page,
}) => {
	await openTimeChoice(page);
	await enterTime(page, "2026-03-05T09:15");
	await page.keyboard.press("Enter");
	await ask(page).press("Enter");
	await expect(panel(page)).toContainText("Revision 1 waits for your approval");
	await expectFitsAndAccessible(page);
});

for (const missed of [false, true])
	test(`a ${missed ? "missed" : "scheduled"} send fits both windows and has no WCAG A or AA violations`, async ({
		page,
	}) => {
		await showReview(page);
		await change(page, { missed });
		await expect(page.getByRole(missed ? "article" : "table")).toBeVisible();
		await expectFitsAndAccessible(page);
	});
