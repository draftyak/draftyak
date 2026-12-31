import { expect } from "@playwright/test";
import { openPage, applicationTest as test } from "./fixture-page.ts";

test("the shipped page says calmly that it has no hub", async ({ page }) => {
	await openPage(page, "/");
	const alert = page.getByRole("alert");
	const message = "The hub can't be reached. Check that it is running, then try again.";
	await expect(alert).toHaveText(message);
	const again = page.getByRole("button", { name: "Try again", exact: true });
	await again.press("Enter");
	await expect(alert).toHaveText(message);
	await expect(again).toBeFocused();
	const settings = page.getByRole("button", { name: "Settings", exact: true });
	await settings.press("Enter");
	await expect(settings).toHaveAttribute("aria-current", "page");
	await expect(page).toHaveURL(/\/#\/settings$/u);
	await expect(alert).toHaveText(message);
	await page.goBack();
	await expect(page).toHaveURL(/\/#\/inbox$/u);
	const inbox = page.getByRole("button", { name: "Inbox", exact: true });
	await expect(inbox).toHaveAttribute("aria-current", "page");
	await expect(alert).toHaveText(message);
	await expect(page.locator("body")).not.toContainText("HUB_UNAVAILABLE");
});
