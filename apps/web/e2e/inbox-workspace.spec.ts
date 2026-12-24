import { expect } from "@playwright/test";
import { expectAccessible, fixtureTest, pressTab } from "./fixture-page.ts";

const test = fixtureTest("/inbox-workspace.html");

test.beforeEach(async ({ page }) => {
	await expect(page.getByText("DYTEST body 1-1", { exact: true })).toBeVisible();
});

test("native list focus moves without selection and activation selects exactly once", async ({
	page,
}) => {
	const list = page.getByRole("list", { name: "Conversations", exact: true });
	const buttons = list.getByRole("button");
	await buttons.nth(0).focus();
	await page.keyboard.press("ArrowDown");
	await expect(buttons.nth(1)).toBeFocused();
	await expect(buttons.nth(0)).toHaveAttribute("aria-current", "true");
	await expect(page.getByLabel("Conversation selections")).toHaveText("0");
	await page.keyboard.press("Enter");
	await expect(buttons.nth(1)).toHaveAttribute("aria-current", "true");
	await expect(page.getByLabel("Conversation selections")).toHaveText("1");
	await expect(page.getByText("DYTEST body 1-2", { exact: true })).toBeVisible();
	await expect(page.getByText("DYTEST body 1-1", { exact: true })).toHaveCount(0);
	await page.keyboard.press("Home");
	await expect(buttons.nth(0)).toBeFocused();
	await page.keyboard.press("Space");
	await expect(page.getByLabel("Conversation selections")).toHaveText("2");
	await expect(page.getByText("DYTEST body 1-1", { exact: true })).toBeVisible();
});

test("account keyboard selection disposes dirty editing and foreign rows withhold every panel", async ({
	page,
}) => {
	await page
		.getByRole("textbox", { name: "Draft body", exact: true })
		.fill("DYTEST dirty old account");
	await page.getByRole("button", { name: "dytest-mail-1 Email", exact: true }).focus();
	await pressTab(page);
	await expect(
		page.getByRole("button", { name: "dytest-mail-2 Email", exact: true }),
	).toBeFocused();
	await page.keyboard.press("Space");
	await expect(page.getByRole("textbox", { name: "Draft body", exact: true })).toHaveValue(
		"DYTEST reply 2-1",
	);
	await expect(page.getByText("DYTEST body 2-1", { exact: true })).toBeVisible();
	await expect(page.getByText("DYTEST body 1-1", { exact: true })).toHaveCount(0);
	await expect(page.getByText("DYTEST dirty old account", { exact: true })).toHaveCount(0);
	await page.getByRole("button", { name: "Supply foreign list row", exact: true }).click();
	await expect(page.getByRole("alert")).toHaveText("Inbox workspace unavailable");
	await expect(page.getByRole("list", { name: "Conversations", exact: true })).toHaveCount(0);
	await expect(page.getByRole("list", { name: "Messages", exact: true })).toHaveCount(0);
	await expect(page.getByRole("article", { name: "Selected message", exact: true })).toHaveCount(0);
	await expect(page.getByRole("textbox", { name: "Draft body", exact: true })).toHaveCount(0);
});

for (const width of [360, 1280]) {
	test(`real ${width}px layout wraps panels and keeps keyboard focus visible`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
		).toBe(true);
		const metadata = page.getByRole("article", { name: "Selected message" }).locator(":scope > dl");
		const { term, value } = await metadata.evaluate((element) => {
			const term = element.querySelector("dt")?.getBoundingClientRect();
			const value = element.querySelector("dd")?.getBoundingClientRect();
			if (term === undefined || value === undefined) {
				throw new Error("DYTEST message metadata is incomplete");
			}
			return {
				term: { left: term.left, right: term.right, top: term.top, bottom: term.bottom },
				value: { left: value.left, top: value.top },
			};
		});
		if (width === 360) {
			expect(value.left).toBe(term.left);
			expect(value.top).toBeGreaterThanOrEqual(term.bottom);
		} else {
			expect(value.left).toBeGreaterThan(term.right);
			expect(value.top).toBe(term.top);
		}
		const account = page.getByRole("button", { name: "dytest-mail-2 Email", exact: true });
		await page.getByRole("button", { name: "dytest-mail-1 Email", exact: true }).focus();
		await pressTab(page);
		await expect(account).toBeFocused();
		const geometry = await account.evaluate((element) => {
			const bounds = element.getBoundingClientRect();
			const style = getComputedStyle(element);
			return {
				left: bounds.left,
				right: bounds.right,
				width: innerWidth,
				height: bounds.height,
				outline: Number.parseFloat(style.outlineWidth),
			};
		});
		expect(geometry.left).toBeGreaterThanOrEqual(0);
		expect(geometry.right).toBeLessThanOrEqual(geometry.width);
		expect(geometry.height).toBeGreaterThanOrEqual(44);
		expect(geometry.outline).toBeGreaterThan(0);
	});
}

test("has no WCAG A or AA violations with an open message or a withheld workspace", async ({
	page,
}) => {
	await page.getByText("Message details", { exact: true }).click();
	await expect(page.getByText("DMARC", { exact: true })).toBeVisible();
	await expectAccessible(page);
	await page.getByRole("button", { name: "Supply foreign list row", exact: true }).click();
	await expect(page.getByRole("alert")).toBeVisible();
	await expectAccessible(page);
});
