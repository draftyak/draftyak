import { expect, type Page } from "@playwright/test";
import {
	activeElements,
	expectAccessible,
	fitsWindow,
	fixtureTest,
	pressTab,
	tabTo,
} from "./fixture-page.ts";
import type { ShownReview } from "./review-fixture.tsx";

/** One line, as a subject or a file name must be. */
const HOSTILE =
	`<img src="https://outside.invalid/x" onerror="alert(1)"><script>alert(2)</script>"'>` +
	'<a href="javascript:alert(3)">Approve</a><button onclick="alert(4)">Approve</button> \u202Eleft';

const test = fixtureTest("/review.html");

const show = (page: Page, review: ShownReview) =>
	page.evaluate((value) => window.review.show(value), review);
const asked = (page: Page) => page.evaluate(() => [...window.review.asked]);
const draftBody = (page: Page) => page.getByRole("textbox", { name: "Draft body" });
const requestEdit = (page: Page) => page.locator("form").getByRole("button");
const otherReply = (page: Page) => page.getByRole("button", { name: "Open the other draft" });
const revision = (page: Page, rev: number) =>
	page.getByRole("button", { name: `Revision ${rev}`, exact: true });

/** Approving happens in the desktop app's own window, so nothing on this page may offer it. */
async function expectNoApproval(page: Page): Promise<void> {
	await expect(page.getByRole("heading", { level: 2 }).first()).toBeVisible();
	for (const role of ["button", "link", "checkbox", "switch", "menuitem", "tab"] as const)
		await expect(page.getByRole(role, { name: /approv|\bpin\b|^send\b/i })).toHaveCount(0);
	await expect(page.locator("[type=password],[inputmode=numeric]")).toHaveCount(0);
}

/** Opens the conversation and its reply by keyboard. */
async function openReply(page: Page): Promise<void> {
	await show(page, { screen: "reply" });
	await tabTo(page, page.getByRole("button", { name: /^DYTEST question Email/ }));
	await page.keyboard.press("Enter");
	await expect(draftBody(page)).toHaveValue("DYTEST older reply");
}

/** The newer reply is on screen, and what is typed next goes into it. */
async function expectNewerReply(page: Page): Promise<void> {
	await expect(draftBody(page)).toHaveValue("DYTEST newer reply");
	await expect(draftBody(page)).toBeFocused();
	await expect(draftBody(page)).toBeInViewport();
	await page.keyboard.press("ControlOrMeta+A");
	await page.keyboard.type("Mine now.");
	await expect(draftBody(page)).toHaveValue("Mine now.");
}

test("another reply opens by keyboard, with the cursor in its text", async ({ page }) => {
	await openReply(page);
	await expect(otherReply(page)).toHaveCount(0);
	await page.evaluate(() => window.review.beginReply());
	await tabTo(page, otherReply(page));
	await page.keyboard.press("Enter");
	await expect(otherReply(page)).toHaveCount(0);
	await expectNewerReply(page);
});

test("a reply with unsaved text is left only after a question", async ({ page }) => {
	await openReply(page);
	await tabTo(page, draftBody(page));
	await page.keyboard.type("Mine. ");
	await page.evaluate(() => window.review.beginReply());
	await expect(otherReply(page)).toBeVisible();
	await expect(draftBody(page)).toBeFocused();

	const question = page.getByRole("dialog");
	const [stay, leave] = [/^stay/i, /^leave/i].map((name) => question.getByRole("button", { name }));
	if (stay === undefined || leave === undefined) throw new Error("DYTEST missing choice");
	for (const answer of ["Enter", "Escape"]) {
		await tabTo(page, otherReply(page));
		await page.keyboard.press("Enter");
		await expect(stay).toBeFocused();
		await page.keyboard.press(answer);
		await expect(question).toHaveCount(0);
		await expect(otherReply(page)).toBeFocused();
		await expect(draftBody(page)).toHaveValue(/Mine\. /);
	}
	await page.keyboard.press("Enter");
	await tabTo(page, leave);
	await page.keyboard.press("Enter");
	await expect(question).toHaveCount(0);
	await expectNewerReply(page);
});

test("a press asks again before the page hears that Escape closed the question", async ({
	page,
}) => {
	await openReply(page);
	await draftBody(page).fill("Mine.");
	await page.evaluate(() => window.review.beginReply());
	await otherReply(page).press("Enter");
	const question = page.getByRole("dialog");
	const stay = question.getByRole("button", { name: /^stay/i });
	await expect(stay).toBeFocused();
	const seen = await page.evaluateHandle(() => {
		const closed: boolean[] = [];
		const press = ({ target }: Event): void => {
			closed.push(target instanceof HTMLDialogElement && !target.open);
			for (const button of document.querySelectorAll("button"))
				if (button.textContent === "Open the other draft") button.click();
		};
		// This comes before the dialog's own listeners.
		document.addEventListener("close", press, { capture: true, once: true });
		return closed;
	});
	await page.keyboard.press("Escape");
	await expect.poll(() => seen.jsonValue()).toEqual([true]);
	await expect(stay).toBeFocused();
	await expect(draftBody(page)).toHaveValue("Mine.");
	await page.keyboard.press("Escape");
	await expect(question).toHaveCount(0);
	await expect(otherReply(page)).toBeFocused();
});

test("a send is asked for once, and still nothing on the page approves it", async ({ page }) => {
	await openReply(page);
	const ask = page.getByRole("button", { name: "Ask to send now" });
	await tabTo(page, ask);
	await page.keyboard.press("Enter");
	await page.keyboard.press("Enter");
	await expect(page.getByRole("status").filter({ hasText: "Revision 1 waits" })).toBeVisible();
	await expect(ask).toBeFocused();
	await page.keyboard.press("Enter");
	await expectNoApproval(page);
	expect((await asked(page)).map((request) => JSON.parse(request))).toEqual([
		{ draftId: String(40).padStart(26, "0"), expectedRev: 1, schedule: { kind: "now" } },
	]);
});

test("an older revision opens by keyboard with its text, its flags and what changed", async ({
	page,
}) => {
	await show(page, { screen: "composer" });
	await expect(revision(page, 3)).toHaveAttribute("aria-pressed", "true");
	await expect(page.locator("ins,del")).toHaveCount(0);
	await expect(page.locator("[data-flag-code=AGENT_AUTHORED]")).toHaveCount(0);

	await tabTo(page, revision(page, 1));
	await page.keyboard.press("Enter");
	await expect(revision(page, 1)).toHaveAttribute("aria-pressed", "true");
	await expect(revision(page, 1)).toBeFocused();
	await expect(page.getByText("this is the first version.").first()).toBeVisible();
	await expect(page.locator("del")).toHaveText("first");
	await expect(page.locator("del")).toHaveCSS("text-decoration-line", "line-through");
	await expect(page.locator("ins")).toHaveText("third");
	await expect(page.locator("ins")).toHaveCSS("text-decoration-line", "underline");
	await expect(page.locator("[data-flag-code=AGENT_AUTHORED]")).toBeVisible();
	await expect(page.locator("[data-flag-code=NEW_RECIPIENT]")).toBeVisible();
	await expect(draftBody(page)).toHaveValue(/this is the third version/);
});

test("the history is filtered by keyboard, and clearing leads back to the field", async ({
	page,
}) => {
	await show(page, { screen: "composer" });
	const filter = page.getByRole("searchbox");
	await tabTo(page, filter);
	await page.keyboard.type("agent");
	await expect(page.getByRole("button", { name: /^Revision \d$/ })).toHaveText(["Revision 2"]);
	await expect(page.locator(".draft-history").getByRole("status")).toBeVisible();
	await pressTab(page);
	await page.keyboard.press("Space");
	await expect(filter).toBeFocused();
	await expect(filter).toHaveValue("");
	await expect(page.getByRole("button", { name: /^Revision \d$/ })).toHaveCount(3);
});

test("an edit is asked for once, on the revision it was written for", async ({ page }) => {
	await show(page, { screen: "composer" });
	await tabTo(page, draftBody(page));
	await expect(requestEdit(page)).toBeDisabled();
	await page.keyboard.press("ControlOrMeta+A");
	await page.keyboard.type("Hello,\nthis is mine.");
	await tabTo(page, requestEdit(page));
	await page.keyboard.press("Enter");
	await page.keyboard.press("Enter");
	const intents = (await asked(page)).map((intent) => JSON.parse(intent));
	expect(intents).toHaveLength(1);
	expect(intents[0]).toMatchObject({
		expectedRev: 3,
		content: {
			to: ["recipient@example.invalid"],
			subject: "DYTEST reply",
			body: "Hello,\nthis is mine.",
		},
	});
});

test("a draft that an approved send holds can't be edited", async ({ page }) => {
	await show(page, { screen: "composer", held: true });
	await tabTo(page, draftBody(page));
	await page.keyboard.type("DYTEST");
	await expect(draftBody(page)).toHaveValue(/^Hello,/);
	await expect(requestEdit(page)).toBeDisabled();
	await expectNoApproval(page);
	expect(await asked(page)).toEqual([]);
});

test("hostile draft text stays text in every revision, flag and comparison", async ({ page }) => {
	await show(page, { screen: "composer", text: HOSTILE });
	await expect(draftBody(page)).toHaveValue(`3 ${HOSTILE}`);
	for (const rev of [1, 2]) {
		await revision(page, rev).click();
		await expect(page.locator("del")).toHaveText(`${HOSTILE} ${rev}`);
		await expect(page.locator("ins")).toHaveText(`3 ${HOSTILE}`);
		expect(await activeElements(page)).toEqual([]);
	}
	await expect(page.locator("dd", { hasText: "onerror" })).toHaveCount(2);
	// The three flags of the latest revision show their detail with hidden characters spelled out.
	await expect(page.locator("li bdi", { hasText: "alert(4)" })).toHaveCount(3);
	await expect(page.locator("li bdi").first()).toContainText("\\u{202E}left");
	await expectNoApproval(page);
	expect(await asked(page)).toEqual([]);
});

test("proposals and scheduled sends can be read and inspected, never approved", async ({
	page,
}) => {
	await show(page, { screen: "workspace" });
	const proposals = page.getByRole("article");
	await expect(proposals).toHaveCount(3);
	for (const part of ["subject", "body", "footer"])
		await expect(proposals.nth(0).getByText(`DYTEST ${part}`, { exact: true })).toBeVisible();
	await expect(proposals.nth(0).getByText(/DYTEST one/)).toBeVisible();
	await expect(proposals.nth(0).locator("[data-flag-code=EXTERNAL_LINK]")).toBeVisible();
	await expect(proposals.nth(1).getByText(/DYTEST channel/)).toBeVisible();
	await expect(proposals.nth(1)).toContainText("It may already have gone out.");
	await expect(proposals.nth(2).getByText(/DYTEST/)).toHaveCount(0);
	await expect(page.getByRole("table")).toContainText("may already have been sent");
	await expectNoApproval(page);

	const inspect = page.getByRole("table").getByRole("button");
	await tabTo(page, inspect.nth(0));
	await page.keyboard.press("Enter");
	await tabTo(page, inspect.nth(1));
	await page.keyboard.press("Space");
	expect(await asked(page)).toEqual(
		// The restored one had the earlier time.
		[12, 11].map((value) => `inspect ${String(value).padStart(26, "0")}`),
	);
});

test("hostile proposal text stays text", async ({ page }) => {
	await show(page, { screen: "workspace", text: HOSTILE });
	const proposals = page.getByRole("article");
	expect(await proposals.nth(0).locator("pre").allTextContents()).toEqual([
		`${HOSTILE} body`,
		`${HOSTILE} footer`,
	]);
	await expect(proposals.nth(0).locator("dd", { hasText: "onerror" })).toHaveText(
		`${HOSTILE} subject`,
	);
	// A file's name spells out a mark that could disguise it.
	await expect(proposals.nth(0).getByRole("listitem").first()).toContainText(
		`${HOSTILE.replace("\u202E", "\\u{202E}")} one`,
	);
	await expect(proposals.nth(1)).toContainText(`${HOSTILE} channel`);
	expect(await activeElements(page)).toEqual([]);
	await expectNoApproval(page);
});

test("the reply fits a narrow and a wide window and has no WCAG A or AA violations", async ({
	page,
}) => {
	await openReply(page);
	await page.evaluate(() => window.review.beginReply());
	await expect(otherReply(page)).toBeVisible();
	await page.getByText("Choose a time").press("Enter");
	for (const width of [320, 1280]) {
		await page.setViewportSize({ width, height: 900 });
		expect(await fitsWindow(page), `${width} pixels`).toBe(true);
	}
	await expectAccessible(page);
	await draftBody(page).fill("Mine.");
	await otherReply(page).press("Enter");
	await expect(page.getByRole("dialog")).toBeVisible();
	await expectAccessible(page);
});

test("a field is high enough to press in every browser, and a check box keeps its shape", async ({
	page,
}) => {
	await openReply(page);
	await page.getByText("Choose a time").press("Enter");
	const size = async (label: string) => {
		const box = await page.getByLabel(label).boundingBox();
		if (box === null) throw new Error(`DYTEST missing ${label}`);
		return box;
	};
	for (const label of ["Filter loaded conversations", "Filter revisions", "Local date and time"])
		expect((await size(label)).height, label).toBeGreaterThanOrEqual(44);
	const { height, width } = await size("Hold it if a new message arrives");
	expect(height).toBe(width);
});

test("a queue that didn't load says so and is loaded again by keyboard", async ({ page }) => {
	await show(page, { screen: "workspace", queue: "loading" });
	await expect(page.getByRole("status")).toBeVisible();
	await expect(page.getByRole("article")).toHaveCount(0);
	await show(page, { screen: "workspace", queue: "error" });
	await expect(page.getByRole("alert")).toBeVisible();
	await tabTo(page, page.getByRole("button", { name: /retry/i }));
	await page.keyboard.press("Enter");
	expect(await asked(page)).toEqual(["retry"]);
});

/** Lets the hub answer these questions of the view once it has asked them all. */
async function answer(page: Page, questions: readonly string[], ok = true): Promise<void> {
	await expect
		.poll(() => page.evaluate(() => [...window.review.open].toSorted()))
		.toEqual(questions);
	await page.evaluate((value) => window.review.answer(value), ok);
}

test("the review says what it waits for, and keeps rows and keyboard while it reads again", async ({
	page,
}) => {
	const both = ["proposals", "scheduling"];
	const checking = page.getByText("Checking for changes.");
	const loading = page.getByRole("status");
	await show(page, { screen: "view" });
	await expect(loading).toHaveText(["Loading approval queue.", "Loading scheduled sends."]);
	await expect(page.getByText(/^(?:No|None)\b/)).toHaveCount(0);
	await expectAccessible(page);
	await answer(page, both);
	const proposal = page.getByRole("article");
	await expect(proposal).toContainText("Loading the details.");
	await expect(loading).toHaveCount(0);
	await answer(page, [`review ${String(1).padStart(26, "0")}`]);
	await expect(proposal).toContainText("DYTEST body");

	const inspect = page.getByRole("table").getByRole("button");
	await tabTo(page, inspect);
	await page.evaluate(() => window.review.refresh());
	await expect(checking).toBeVisible();
	await expect(proposal).toContainText("DYTEST body");
	await expect(inspect).toBeFocused();
	await answer(page, both, false);
	await expect(checking).toHaveCount(0);
	const alerts = page.getByRole("alert");
	await expect(alerts).toHaveText([
		"These proposals couldn't be updated and may be out of date.",
		"The scheduling status couldn't be updated and may be out of date.",
	]);
	await expect(proposal).toContainText("DYTEST body");
	await expect(inspect).toBeFocused();
	await expectNoApproval(page);
	await expectAccessible(page);

	const again = page.getByRole("button", { name: "Try again" });
	await tabTo(page, again);
	await page.keyboard.press("Enter");
	await page.keyboard.press("Enter");
	await expect(checking).toBeVisible();
	await expect(again).toBeFocused();
	await answer(page, both);
	await expect(again).toHaveCount(0);
	await expect(alerts).toHaveCount(0);
	await expect(proposal).toContainText("DYTEST body");
	await expect(page.getByRole("heading", { level: 1, name: "Review workspace" })).toBeFocused();
	expect(await page.evaluate(() => [...window.review.open])).toEqual([]);
});

for (const screen of ["composer", "workspace"] as const) {
	test(`the ${screen} fits a narrow and a wide window, also with endless words`, async ({
		page,
	}) => {
		for (const width of [320, 1280]) {
			await page.setViewportSize({ width, height: 900 });
			for (const text of [undefined, "w".repeat(900)]) {
				await show(page, { screen, ...(text === undefined ? {} : { text }) });
				if (screen === "composer") await revision(page, 1).click();
				expect(await fitsWindow(page), `${width} pixels`).toBe(true);
				const cut = await page
					.locator("#root pre, #root textarea")
					.evaluateAll((all) => all.filter((one) => one.scrollWidth > one.clientWidth).length);
				expect(cut, `${width} pixels`).toBe(0);
			}
		}
	});

	test(`the ${screen} has no WCAG A or AA violations`, async ({ page }) => {
		await show(page, { screen });
		if (screen === "composer") await revision(page, 1).click();
		await expectNoApproval(page);
		await expectAccessible(page);
	});
}
