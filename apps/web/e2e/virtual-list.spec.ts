import { expect, type Page } from "@playwright/test";
import { expectAccessible, fixtureTest } from "./fixture-page.ts";
import type { Mode, Stats } from "./virtual-list-fixture.tsx";

const id = (value: number): string => String(value).padStart(26, "0");
const button = (page: Page, value: number) =>
	page.getByRole("button", { name: new RegExp(`^DYTEST Conversation ${value} Email `) });
const test = fixtureTest("/virtual-list.html");
test.beforeEach(async ({ page }) => {
	await expect(page.locator("html")).toHaveAttribute("data-virtual-list-fixture-ready", "true");
});
async function mode(page: Page, value: Mode): Promise<void> {
	await page.evaluate((value) => {
		const set = window.setVirtualListModeForTest;
		if (set === undefined) throw new Error("DYTEST fixture unavailable");
		set(value);
	}, value);
}
async function stats(page: Page): Promise<Stats> {
	return page.evaluate(() => {
		const read = window.virtualListStatsForTest;
		if (read === undefined) throw new Error("DYTEST fixture unavailable");
		return read();
	});
}
/** The rows on screen in the first frame after the change, and where each of them starts. */
async function rowsAfter(page: Page, value: Mode): Promise<[string, number][]> {
	return page.evaluate(async (value) => {
		window.setVirtualListModeForTest?.(value);
		await new Promise(requestAnimationFrame);
		const viewport = document.querySelector(".inbox-panel__viewport");
		if (viewport === null) throw new Error("DYTEST missing list");
		const list = viewport.getBoundingClientRect();
		return [...viewport.querySelectorAll("li:has(button)")].flatMap((row): [string, number][] => {
			const { top, bottom } = row.getBoundingClientRect();
			const name = row.querySelector("strong")?.textContent ?? "";
			return bottom > list.top && top < list.bottom ? [[name, Math.round(top - list.top)]] : [];
		});
	}, value);
}

test("real CSS and virtualizer render a bounded changing window with canonical selection", async ({
	page,
}) => {
	const list = page.getByRole("list", { name: "Conversations", exact: true });
	const viewport = page.locator(".inbox-panel__viewport");
	const geometry = await viewport.evaluate((element) => ({
		height: element.clientHeight,
		total: element.scrollHeight,
	}));
	expect(geometry.height).toBeGreaterThan(0);
	expect(geometry.height).toBeLessThanOrEqual(640);
	expect(geometry.total).toBe(1000 * 320);
	expect(await list.getByRole("listitem").count()).toBeLessThan(20);
	await expect(button(page, 500)).toHaveCount(0);
	await viewport.evaluate((element) => {
		element.scrollTop = 499 * 320;
	});
	await expect(button(page, 500)).toBeInViewport({ ratio: 0.9 });
	await expect(button(page, 500)).toHaveAttribute("aria-current", "true");
	await expect(button(page, 500).locator("..")).toHaveAttribute("aria-posinset", "500");
	await expect(button(page, 500).locator("..")).toHaveAttribute("aria-setsize", "1000");
	await expect(button(page, 1)).toHaveCount(0);
	expect(await list.getByRole("listitem").count()).toBeLessThan(20);
	await button(page, 500).click();
	expect(await stats(page)).toEqual({ selections: 1, lastId: id(500), retries: 0 });
});

test("native End Home and arrows move focus and scroll without activation", async ({ page }) => {
	const viewport = page.locator(".inbox-panel__viewport");
	await button(page, 1).focus();
	await viewport.evaluate((element) => {
		element.scrollTop = 499 * 320;
	});
	await expect(button(page, 500)).toBeInViewport({ ratio: 0.9 });
	await expect(button(page, 1)).toBeFocused();
	const beforeEnd = await viewport.evaluate((element) => element.scrollTop);
	expect(beforeEnd).toBe(499 * 320);
	await page.keyboard.press("End");
	await expect(button(page, 1000)).toBeFocused();
	expect(await viewport.evaluate((element) => element.scrollTop)).toBeGreaterThan(beforeEnd);
	await expect(button(page, 1000)).toBeInViewport({ ratio: 0.9 });
	await page.keyboard.press("Home");
	await expect(button(page, 1)).toBeFocused();
	await expect(button(page, 1)).toBeInViewport({ ratio: 0.9 });
	expect(await viewport.evaluate((element) => element.scrollTop)).toBe(0);
	await page.keyboard.press("ArrowDown");
	await expect(button(page, 2)).toBeFocused();
	await expect(button(page, 2)).toBeInViewport({ ratio: 0.9 });
	expect((await stats(page)).selections).toBe(0);
	await page.keyboard.press("Enter");
	await expect.poll(async () => (await stats(page)).selections).toBe(1);
	await page.keyboard.press("Space");
	await expect.poll(async () => (await stats(page)).selections).toBe(2);
	expect((await stats(page)).lastId).toBe(id(2));
});

test("focus outline stays inside a selected row and clear of its border", async ({ page }) => {
	await page.locator(".inbox-panel__viewport").evaluate((element) => {
		element.scrollTop = 498 * 320;
	});
	await button(page, 499).focus();
	await page.keyboard.press("ArrowDown");
	await expect(button(page, 500)).toBeFocused();
	await expect(button(page, 500)).toHaveAttribute("aria-current", "true");
	const { border, inset } = await button(page, 500).evaluate((element) => {
		const style = getComputedStyle(element);
		return {
			border: Number.parseFloat(style.borderTopWidth),
			inset: -Number.parseFloat(style.outlineOffset) - Number.parseFloat(style.outlineWidth),
		};
	});
	expect(inset).toBeGreaterThan(border);
});

test("keyboard focus follows reordered rows and falls back locally when rows disappear", async ({
	page,
}) => {
	await button(page, 1).focus();
	await mode(page, "reverse");
	await expect(button(page, 1)).toBeFocused();
	await expect(button(page, 1).locator("..")).toHaveAttribute("aria-posinset", "1000");
	await page.keyboard.press("ArrowUp");
	await expect(button(page, 2)).toBeFocused();
	await expect(button(page, 2).locator("..")).toHaveAttribute("aria-posinset", "999");
	await expect(button(page, 2)).not.toHaveAttribute("aria-current", "true");
	await mode(page, "empty");
	await expect(page.getByText("No conversations", { exact: true })).toBeVisible();
	await expect(page.getByRole("region", { name: "Inbox", exact: true })).toBeFocused();
	expect((await stats(page)).selections).toBe(0);
});

test("the rows on screen stay in place when others go away near the end", async ({ page }) => {
	const scrollUpFromEnd = async (by: number): Promise<void> => {
		await page.locator(".inbox-panel__viewport").evaluate((element, by) => {
			element.scrollTop = element.scrollHeight - element.clientHeight - by;
		}, by);
		await expect(button(page, 1000 - Math.floor(by / 320))).toBeInViewport();
	};
	for (const [by, gone] of [
		[0, "above-gone"],
		[160, "above-gone"],
		[1000, "above-gone"],
		[1000, "last-gone"],
		[1000, "both-gone"],
	] as const) {
		await mode(page, "ready");
		await scrollUpFromEnd(by);
		const before = await rowsAfter(page, "ready");
		expect(before.length).toBeGreaterThan(1);
		expect(await rowsAfter(page, gone), `${by} pixels above the end, ${gone}`).toEqual(before);
		expect(await rowsAfter(page, "ready"), `${by} pixels above the end, back`).toEqual(before);
	}
	// Nothing that was on screen is left, so the new end takes its place without a gap.
	await scrollUpFromEnd(0);
	const end = await rowsAfter(page, "ready");
	const newEnd = await rowsAfter(page, "last-gone");
	expect(newEnd.at(-1)?.[0]).toBe("DYTEST Conversation 998");
	expect(newEnd.map(([, top]) => top)).toEqual(end.map(([, top]) => top));
});

test("loading refusal bounds and untrusted labels stay honest and inert", async ({ page }) => {
	await mode(page, "loading");
	await expect(page.getByRole("status")).toHaveText("Loading conversations");
	await expect(page.getByRole("list")).toHaveCount(0);
	for (const value of ["error", "duplicate"] as const) {
		await mode(page, value);
		await expect(page.getByRole("alert")).toHaveText("Conversations unavailable");
		await expect(page.getByRole("list")).toHaveCount(0);
	}
	await mode(page, "large");
	await expect(page.getByRole("alert")).toHaveCount(0);
	const viewport = page.locator(".inbox-panel__viewport");
	expect(await viewport.evaluate((element) => element.scrollHeight)).toBe(1500 * 320);
	await viewport.evaluate((element) => {
		element.scrollTop = 1499 * 320;
	});
	await expect(button(page, 1500)).toBeInViewport({ ratio: 0.9 });
	await expect(button(page, 1500).locator("..")).toHaveAttribute("aria-setsize", "1500");
	expect(await page.getByRole("list").getByRole("listitem").count()).toBeLessThan(20);
	await mode(page, "error");
	await page.getByRole("button", { name: "Retry conversations", exact: true }).click();
	expect((await stats(page)).retries).toBe(1);
	await mode(page, "hostile");
	await expect(page.getByRole("list").getByRole("button")).toContainText(
		'<img src="https://synthetic.invalid/DYTEST-image" onerror="globalThis.DYTEST_virtual_unsafe=true">',
	);
	await expect(page.locator("img,iframe,object,embed,[onerror]")).toHaveCount(0);
	expect(await page.evaluate(() => Reflect.get(window, "DYTEST_virtual_unsafe"))).toBeUndefined();
});

test("has no WCAG A or AA violations with rows, a filter without a match, or an error", async ({
	page,
}) => {
	await page.locator(".inbox-panel__viewport").evaluate((element) => {
		element.scrollTop = 499 * 320;
	});
	await expect(button(page, 500)).toHaveAttribute("aria-current", "true");
	await expectAccessible(page);
	await page.getByRole("searchbox").fill("DYTEST no such row");
	await expect(page.getByRole("list")).toHaveCount(0);
	await expectAccessible(page);
	await mode(page, "error");
	await expect(page.getByRole("alert")).toBeVisible();
	await expectAccessible(page);
});
