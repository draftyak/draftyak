import { expect, type Locator, type Page } from "@playwright/test";
import type { AccountsFixture } from "./accounts-fixture.tsx";
import { expectAccessible, fitsWindow, fixtureTest, tabTo } from "./fixture-page.ts";

const test = fixtureTest("/accounts.html");

type Move = Parameters<AccountsFixture["move"]>[0];
type Answer = Parameters<AccountsFixture["answer"]>[0];

const button = (page: Page, name: string): Locator =>
	page.getByRole("button", { name, exact: true });
const step = (page: Page, name: string): Locator =>
	page.getByRole("heading", { level: 3, name, exact: true });
const radio = (page: Page, name: string): Locator => page.getByRole("radio", { name, exact: true });
const move = (page: Page, changes: Move): Promise<void> =>
	page.evaluate((next) => window.accounts.move(next), changes);
const answer = (page: Page, how: Answer): Promise<void> =>
	page.evaluate((next) => window.accounts.answer(next), how);
async function press(page: Page, name: string): Promise<void> {
	await tabTo(page, button(page, name));
	await page.keyboard.press("Enter");
}

/** Fills in the choices for a new mailbox and stops at the disclosure. */
async function choose(page: Page): Promise<void> {
	await button(page, "Accounts").click();
	await button(page, "Add a Gmail mailbox").click();
	await radio(page, "Read-only").check();
	await button(page, "Continue").click();
	await page.getByLabel("Days of history").fill("45");
	await page.getByLabel("Name for the account").fill("dytest-mail");
	await button(page, "Continue").click();
	await radio(page, "In testing").check();
	await button(page, "Continue").click();
	await expect(step(page, "Before you go to Google")).toBeVisible();
}

test("connects a mailbox with the keyboard alone, and the focus follows each step", async ({
	page,
}) => {
	test.setTimeout(90_000);
	await press(page, "Accounts");
	await expect(step(page, "dytest-work")).toBeVisible();
	await press(page, "Add a Gmail mailbox");
	await expect(step(page, "What the hub may do")).toBeFocused();
	await tabTo(page, radio(page, "Full access"));
	await page.keyboard.press("ArrowDown");
	await expect(radio(page, "Read-only")).toBeChecked();
	await press(page, "Continue");

	await expect(step(page, "History and name")).toBeFocused();
	const days = page.getByLabel("Days of history");
	await tabTo(page, days);
	await page.keyboard.press("End");
	await page.keyboard.press("Backspace");
	await page.keyboard.press("Backspace");
	await page.keyboard.type("5");
	await page.keyboard.press("Enter");
	await expect(days).toBeFocused();
	await expect(page.getByRole("alert")).toContainText("from 7 to 90");
	await page.keyboard.press("End");
	await page.keyboard.press("Backspace");
	await page.keyboard.type("45");
	await expect(page.getByRole("alert")).toHaveCount(0);
	await tabTo(page, page.getByLabel("Name for the account"));
	await page.keyboard.type("dytest-mail");
	await page.keyboard.press("Enter");

	await expect(step(page, "Your Google app")).toBeFocused();
	await tabTo(page, radio(page, "In testing"));
	await page.keyboard.press("Space");
	await expect(radio(page, "In testing")).toBeChecked();
	await press(page, "Continue");

	await expect(step(page, "Before you go to Google")).toBeFocused();
	expect(await page.evaluate(() => window.accounts.asked)).not.toContain("startGmailFlow");
	await press(page, "Agree and continue to Google");
	await expect(step(page, "Adding a mailbox")).toBeFocused();
	expect(await page.evaluate(() => window.accounts.starts)).toEqual([
		{ mode: "read_only", disclosureVersion: 2, historyLimitDays: 45, alias: "dytest-mail" },
	]);

	await expect(page.getByText("Choose the client file of your Google app")).toBeVisible();
	await move(page, { phase: "ready" });
	await expect(page.getByText("about to open your browser")).toBeVisible();
	await move(page, { phase: "awaiting-google" });
	await expect(page.getByText("Sign in to Google in the browser")).toBeVisible();
	await move(page, { phase: "exchanging" });
	await expect(page.getByText("The hub is checking the sign-in with Google.")).toBeVisible();
	await expect(step(page, "Adding a mailbox")).toBeFocused();

	await move(page, { phase: "review", address: "dytest-mail@example.invalid" });
	await press(page, "Review and approve the connection");
	await expect(page.getByText("The review opened in its own window.")).toBeVisible();
	await expect(button(page, "Review and approve the connection")).toBeFocused();
	expect(await page.evaluate(() => window.accounts.reviews)).toEqual([
		`account.connect ${"59".padStart(26, "0")}`,
	]);
	await move(page, { phase: "connected" });
	await expect(step(page, "The mailbox is connected")).toBeFocused();
	await expect(step(page, "dytest-mail")).toBeVisible();
	await expect(page.getByText("Google ends this sign-in after seven days")).toBeVisible();
	await press(page, "Close");
	await expect(page.getByRole("heading", { level: 2, name: "Accounts" })).toBeFocused();
});

test("shows each step to the mouse alone, also from the last account of the list", async ({
	page,
}) => {
	const shows = async (name: string): Promise<void> => {
		await expect(step(page, name)).toBeFocused();
		await expect(step(page, name)).toBeInViewport();
	};
	await page.setViewportSize({ width: 320, height: 568 });
	await button(page, "Accounts").click();
	await button(page, "Sign in again to dytest-archive").click();
	await shows("What the hub may do");
	await button(page, "Discard these choices").click();
	await button(page, "Add a Gmail mailbox").click();
	await shows("What the hub may do");
	await button(page, "Continue").click();
	await shows("History and name");
	await button(page, "Continue").click();
	await shows("Your Google app");
	await radio(page, "In testing").check();
	await button(page, "Continue").click();
	await shows("Before you go to Google");
	await button(page, "Agree and continue to Google").click();
	await shows("Adding a mailbox");
	await button(page, "Cancel the sign-in").click();
	await shows("The sign-in did not finish");
});

test("agrees to nothing with the second press of a double click", async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	await button(page, "Accounts").click();
	await button(page, "Add a Gmail mailbox").click();
	await radio(page, "Read-only").check();
	await button(page, "Continue").click();
	await button(page, "Continue").click();
	await radio(page, "In testing").check();
	await button(page, "Continue").scrollIntoViewIfNeeded();
	const place = await button(page, "Continue").boundingBox();
	if (place === null) throw new Error("DYTEST no button");
	const at = { x: place.x + place.width / 2, y: place.y + place.height / 2 };
	await page.mouse.dblclick(at.x, at.y);
	await expect(step(page, "Before you go to Google")).toBeFocused();
	const under = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.textContent, at);
	expect(under, "what the second press was on").toBe("Agree and continue to Google");
	expect(await page.evaluate(() => window.accounts.asked)).not.toContain("startGmailFlow");
	await button(page, "Agree and continue to Google").click();
	await expect(step(page, "Adding a mailbox")).toBeFocused();
});

test("cancels with the keyboard and tries again with the same choices", async ({ page }) => {
	await choose(page);
	await button(page, "Agree and continue to Google").click();
	await expect(step(page, "Adding a mailbox")).toBeVisible();
	await press(page, "Cancel the sign-in");
	await expect(step(page, "The sign-in did not finish")).toBeFocused();
	await expect(page.getByText("It was cancelled.", { exact: true })).toBeVisible();
	await press(page, "Try the sign-in again");
	await expect(step(page, "What the hub may do")).toBeFocused();
	await expect(radio(page, "Read-only")).toBeChecked();
	await press(page, "Continue");
	await expect(page.getByLabel("Days of history")).toHaveValue("45");
	await press(page, "Discard these choices");
	await expect(page.getByRole("heading", { level: 2, name: "Accounts" })).toBeFocused();
});

test("hides the steps without a sound answer and keeps what was typed", async ({ page }) => {
	await choose(page);
	const alert = page.getByRole("alert");
	for (const [how, words] of [
		["locked", "It may be locked or still starting."],
		["lost", "It may be stopped, or the connection to it is lost."],
	] as const) {
		await answer(page, how);
		await button(page, "Refresh").click();
		await expect(alert).toContainText(words);
		await expect(alert).toContainText("What you entered is kept.");
		await expect(page.locator("form")).toHaveCount(0);
		await answer(page, "well");
		await button(page, "Try again").click();
		await expect(step(page, "Before you go to Google")).toBeVisible();
	}
	await answer(page, "wrong");
	await button(page, "Agree and continue to Google").click();
	await expect(alert).toContainText("failed its checks");
	await expect(page.getByRole("heading", { level: 3 })).toHaveCount(0);
	await expect(page.locator("body")).not.toContainText("DYTEST-code");
});

const SCREENS: readonly (readonly [name: string, reach: (page: Page) => Promise<void>])[] = [
	[
		"the accounts",
		async (page) => {
			await button(page, "Accounts").click();
			await expect(step(page, "dytest-archive")).toBeVisible();
			await expect(page.getByText("Not up to date. The hub catches up by itself")).toBeVisible();
			await expect(page.getByText("2026-01-02 09:00:00 UTC", { exact: true })).toBeVisible();
		},
	],
	[
		"the choice of access",
		async (page) => {
			await button(page, "Accounts").click();
			await button(page, "Sign in again to dytest-archive").click();
		},
	],
	[
		"history and name with their problems",
		async (page) => {
			await button(page, "Accounts").click();
			await button(page, "Add a Gmail mailbox").click();
			await button(page, "Continue").click();
			await page.getByLabel("Days of history").fill("5");
			await page.getByLabel("Name for the account").fill("dytest-work");
			await button(page, "Continue").click();
			await expect(page.getByRole("alert")).toHaveCount(2);
		},
	],
	[
		"the Google app with its problem",
		async (page) => {
			await button(page, "Accounts").click();
			await button(page, "Sign in again to dytest-work").click();
			await button(page, "Continue").click();
			await button(page, "Continue").click();
			await expect(page.getByRole("alert")).toHaveCount(1);
		},
	],
	["the disclosure", choose],
	[
		"a sign-in that waits for its review",
		async (page) => {
			await choose(page);
			await button(page, "Agree and continue to Google").click();
			await expect(step(page, "Adding a mailbox")).toBeVisible();
			await move(page, { phase: "review", address: `${"m".repeat(60)}@example.invalid` });
			await expect(button(page, "Review and approve the connection")).toBeVisible();
		},
	],
	[
		"a failure whose permission may still exist",
		async (page) => {
			await choose(page);
			await button(page, "Agree and continue to Google").click();
			await expect(step(page, "Adding a mailbox")).toBeVisible();
			await move(page, { phase: "failed", reason: "scope-refused", cleanup: "unconfirmed" });
			await expect(page.getByText("You can end it yourself")).toBeVisible();
		},
	],
	[
		"a sign-in that the hub leaves unfinished",
		async (page) => {
			await page.clock.install();
			await choose(page);
			await button(page, "Agree and continue to Google").click();
			await expect(step(page, "Adding a mailbox")).toBeVisible();
			await move(page, { phase: "failed" });
			await expect(step(page, "The sign-in did not finish")).toBeVisible();
			await expect(button(page, "Close")).toHaveCount(0);
			await page.clock.fastForward(60_000);
			await expect(button(page, "Close")).toBeVisible();
		},
	],
];
for (const [name, reach] of SCREENS)
	test(`shows ${name} to everyone and in a narrow window`, async ({ page }) => {
		await reach(page);
		await expectAccessible(page);
		await page.setViewportSize({ width: 320, height: 640 });
		expect(await fitsWindow(page)).toBe(true);
	});
