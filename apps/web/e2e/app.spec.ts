import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import type { ScriptedHub } from "./app-fixture.tsx";
import { openPage, pressTab, applicationTest as test } from "./fixture-page.ts";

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
const conversation = (page: Page, name: RegExp) =>
	page.getByRole("list", { name: "Conversations" }).getByRole("button", { name });
const requests = (page: Page) => page.evaluate(() => window.hubForTest.requests);

async function open(page: Page, path = "/"): Promise<void> {
	await openPage(page, path);
	await expect(page.getByRole("heading", { name: "DraftYak", exact: true })).toBeVisible();
}

async function accessible(page: Page): Promise<void> {
	const result = await new AxeBuilder({ page })
		.setLegacyMode(true)
		.withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
		.analyze();
	expect(result.violations.map(({ id }) => id)).toEqual([]);
}

test("moves through the views by keyboard", async ({ page }) => {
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
	await openPage(page);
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

test("suggests a reply by keyboard and leaves unsaved text to the owner", async ({ page }) => {
	await open(page);
	await account(page, /^first/).press("Enter");
	await conversation(page, /^Subject 11/).press("Enter");
	const reply = page.getByLabel("Draft body");
	const panel = page.getByRole("region", { name: "Suggest a reply" });
	const ask = panel.getByRole("button", { name: "Suggest a reply" });
	const stop = panel.getByRole("button", { name: "Stop the suggestion" });
	await panel.getByLabel("What should the reply say? (optional)").fill("Say yes");
	await pressTab(page);
	await expect(ask).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(stop).toBeVisible();
	await accessible(page);
	await pressTab(page);
	await expect(stop).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(panel.getByText("The suggestion was stopped.")).toBeVisible();
	await expect(panel.getByRole("heading", { name: "Suggest a reply" })).toBeFocused();
	await expect(reply).toHaveValue("Reply 11");
	await ask.press("Enter");
	await expect(stop).toBeVisible();
	await reply.fill("Not saved yet");
	await page.evaluate(() => window.hubForTest.finishRun("A suggested reply"));
	await expect(panel.getByText(/Your own text is still in the editor\./)).toBeVisible();
	await expect(reply).toHaveValue("Not saved yet");
	await accessible(page);
	await page.getByRole("button", { name: "Drop my text and use revision 2" }).press("Enter");
	await expect(reply).toHaveValue("A suggested reply");
	await expect(panel.getByText("DYTEST check the date")).toBeVisible();
	await accessible(page);
	const asked = (await requests(page)).filter((line) => line.startsWith("POST"));
	expect(asked.map((line) => line.replace(/\d{26}/u, "<run>"))).toEqual([
		"POST /api/v1/draft-runs",
		"POST /api/v1/draft-runs/<run>/stop",
		"POST /api/v1/draft-runs",
	]);
});

const WRITING = "The suggestion is being written. This can take a few minutes.";
const SUGGESTED = "This text is a suggestion. Nobody has changed it yet.";

/** Opens the reply of conversation 11, whose text is "Reply 11". */
async function openSuggestReply(page: Page) {
	await open(page);
	await account(page, /^first/).press("Enter");
	await conversation(page, /^Subject 11/).press("Enter");
	const panel = page.getByRole("region", { name: "Suggest a reply" });
	return {
		reply: page.getByLabel("Draft body"),
		panel,
		ask: panel.getByRole("button", { name: "Suggest a reply" }),
		status: panel.getByRole("status"),
	};
}
const posts = async (page: Page) =>
	(await requests(page)).filter((line) => line.startsWith("POST"));

test("marks a suggestion until it's changed, and suggests again on top of that", async ({
	page,
}) => {
	const { reply, panel, ask, status } = await openSuggestReply(page);
	await expect(panel.getByText(/gets the messages of this conversation/)).toBeVisible();
	await ask.press("Enter");
	await expect(status).toHaveText(WRITING);
	await expect(panel.getByRole("definition").filter({ hasText: "DYTEST provider" })).toBeVisible();
	await page.evaluate(() => window.hubForTest.finishRun("A suggested reply"));
	await expect(reply).toHaveValue("A suggested reply");
	await expect(reply).toHaveAccessibleDescription(SUGGESTED);
	await expect(status).toHaveText(
		"The suggestion is in the editor now, as revision 2. Check it before you use it.",
	);
	await expect(ask).toBeFocused();
	await accessible(page);
	await reply.press("End");
	await page.keyboard.type(", and thanks");
	await expect(reply).toHaveValue("A suggested reply, and thanks");
	await expect(reply).not.toHaveAccessibleDescription(SUGGESTED);
	await page.getByRole("button", { name: "Save draft" }).press("Enter");
	await expect(page.getByText("Saved as revision 3 (Owner).")).toBeVisible();
	await expect(status).toHaveText("The suggestion is revision 2. The reply has changed since.");
	await ask.press("Enter");
	await expect(status).toHaveText(WRITING);
	await page.evaluate(() => window.hubForTest.finishRun("Another suggested reply"));
	await expect(reply).toHaveValue("Another suggested reply");
	await expect(reply).toHaveAccessibleDescription(SUGGESTED);
	const [first, saved, second, ...more] = await posts(page);
	expect([first, second]).toEqual(["POST /api/v1/draft-runs", "POST /api/v1/draft-runs"]);
	expect(saved).toMatch(/\/revisions$/u);
	expect(more).toEqual([]);
});

test("says why no suggestion came, and leaves the reply and the focus alone", async ({ page }) => {
	const { reply, panel, ask, status } = await openSuggestReply(page);
	const problem = panel.getByRole("alert");
	const refused = (outcome: string, refusal: string | null = null) =>
		[200, { outcome, refusal, run: null }] as const;
	for (const [[code, answer], text] of [
		[refused("refused", "NOT_CHOSEN"), /no AI provider was chosen for this account\.$/u],
		[refused("refused", "NOT_ALLOWED"), /wasn't allowed to use its AI provider\.$/u],
		[refused("refused", "KEY_MISSING"), /had no key\.$/u],
		[
			refused("refused", "CHOICE_CHANGED"),
			/^The choice of this account's AI provider has changed/u,
		],
		[refused("refused", "DRAFT_FULL"), /^This reply already has as many suggestions/u],
		[refused("busy"), /^Your hub is still busy with another suggestion/u],
		[refused("syncing"), /^Your hub is fetching this account's mail/u],
		[refused("incomplete"), /^This conversation is too long/u],
		[refused("unreadable"), /^Your hub can't read a message/u],
		[refused("conflict"), /^The reply has a newer revision/u],
		[refused("locked"), /^A send of this reply waits for your approval, is approved or is on/u],
		[[503, { code: "UNAVAILABLE" }], /^Your hub can't suggest replies at the moment/u],
		[[404, { code: "NOT_FOUND" }], /^This reply or its account is no longer there/u],
		[[403, { code: "FORBIDDEN" }], /^This device isn't allowed/u],
	] as const) {
		await page.evaluate(([next, value]) => window.hubForTest.refuseRun(next, value), [
			code,
			answer,
		] as const);
		await ask.press("Enter");
		await expect(problem).toHaveText(text);
		await expect(status).toHaveText("");
		await expect(reply).toHaveValue("Reply 11");
		await expect(ask).toBeFocused();
	}
	await accessible(page);
	for (const [reason, text] of [
		[
			"UNAVAILABLE",
			"The model server on your hub's computer couldn't be reached, was still starting or had a problem. Check that it is running, then ask again.",
		],
		[
			"TIMED_OUT",
			"The model on your hub's computer took too long to start or to go on, or wrote too much, so your hub stopped it. Load the model in its own program first, then ask again.",
		],
		["REFUSED", "The AI provider refused to write this reply."],
	] as const) {
		await ask.press("Enter");
		await expect(status).toHaveText(WRITING);
		await page.evaluate((why) => window.hubForTest.failRun(why), reason);
		await expect(problem).toHaveText(`${text} No other AI provider was tried.`);
		await expect(status).toHaveText("");
		await expect(reply).toHaveValue("Reply 11");
	}
	await accessible(page);
	expect(await posts(page)).toHaveLength(17);
});

test("says who gets the messages after the owner chose that on the other page", async ({
	page,
}) => {
	await page.addInitScript(() => {
		Object.defineProperty(window, "routingForTest", { value: true });
	});
	const { panel, ask, status } = await openSuggestReply(page);
	const missing = panel.getByText(/^No AI provider is chosen for this account/u);
	await expect(missing).toBeVisible();
	await panel.getByRole("button", { name: "Go to your AI providers" }).press("Enter");
	await page.getByRole("button", { name: "Add a provider: Chat Completions API" }).press("Enter");
	await page.getByLabel(/^Name/).fill("Desk server");
	await page.getByLabel(/^Model/).fill("model-1");
	await tellAboutTraining(page);
	await page.getByRole("combobox", { name: "Server" }).selectOption("http://127.0.0.1:11434");
	await page.getByRole("button", { name: "Add it", exact: true }).press("Enter");
	await page.getByRole("button", { name: "Draft with Desk server for first" }).press("Enter");
	await expect(page.getByText("Desk server drafts for this account.")).toBeVisible();
	await view(page, "Inbox").press("Enter");
	const named = panel.getByText(
		/^Desk server, which runs on the computer that your hub runs on, gets the messages/u,
	);
	await expect(named).toBeVisible();
	await expect(missing).toBeHidden();
	await accessible(page);
	await ask.press("Enter");
	await expect(status).toHaveText(WRITING);
	await expect(named).toBeVisible();
});

test("asks once for a double click or a held key and tells a screen reader each step", async ({
	page,
}) => {
	const { reply, panel, ask, status } = await openSuggestReply(page);
	const heard = await status.evaluateHandle((region) => {
		const texts: string[] = [];
		new MutationObserver(() => texts.push(region.textContent ?? "")).observe(region, {
			characterData: true,
			childList: true,
			subtree: true,
		});
		return texts;
	});
	await ask.dblclick();
	await expect(status).toHaveText(WRITING);
	expect(await posts(page)).toHaveLength(1);
	await panel.getByRole("button", { name: "Stop the suggestion" }).press("Enter");
	await expect(status).toHaveText("The suggestion was stopped.");
	await ask.focus();
	for (let press = 0; press < 3; press++) await page.keyboard.down("Enter");
	await page.keyboard.up("Enter");
	await expect(status).toHaveText(WRITING);
	expect(await posts(page)).toHaveLength(3);
	await page.evaluate(() => window.hubForTest.finishRun("A suggested reply"));
	await expect(reply).toHaveValue("A suggested reply");
	await expect(status).toHaveText(/^The suggestion is in the editor now/u);
	const texts = (await heard.jsonValue()).filter((text) => !text.includes("is being loaded"));
	expect(texts).toEqual([
		"Asking your hub for a suggestion.",
		WRITING,
		"Stopping the suggestion.",
		"The suggestion was stopped.",
		"Asking your hub for a suggestion.",
		WRITING,
		"The suggestion is in the editor now, as revision 2. Check it before you use it.",
	]);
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

test("keeps an unsaved reply in reach when its account goes away", async ({ page }) => {
	await open(page);
	await expect(page.getByText("Live updates current.")).toBeVisible();
	await account(page, /^first/).press("Enter");
	await conversation(page, /^Subject 11/).press("Enter");
	await page.getByLabel("Draft body").fill("Not saved yet");
	await page.evaluate(() => window.hubForTest.loseAccount(1));
	const text = page.getByLabel("Your unsaved text for Re: Subject 11");
	await expect(text).toBeFocused();
	await expect(text).toHaveValue("Not saved yet");
	await expect(page.getByRole("alert")).toContainText("The account of this reply is gone");
	await accessible(page);
	await view(page, "Settings").press("Enter");
	await expect(page.getByLabel("Owner time zone")).toBeVisible();
	await expect(text).toHaveValue("Not saved yet");
	await accessible(page);
	await text.focus();
	await pressTab(page);
	await expect(page.getByRole("button", { name: "Drop this text" })).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page.getByRole("button", { name: "Keep my text" })).toBeFocused();
	await expect(text).toHaveValue("Not saved yet");
	await accessible(page);
	await pressTab(page);
	await page.keyboard.press("Enter");
	await expect(text).toBeHidden();
	await expect(page.locator(".application")).toBeFocused();
});

test("hands the keyboard from an open question to the text that it was about", async ({ page }) => {
	await open(page);
	await expect(page.getByText("Live updates current.")).toBeVisible();
	await account(page, /^first/).press("Enter");
	await conversation(page, /^Subject 11/).press("Enter");
	await page.getByLabel("Draft body").fill("Not saved yet");
	// This button goes away with the account, so the closed question can't give the keyboard back.
	await conversation(page, /^Subject 12/).press("Enter");
	await expect(page.getByRole("dialog")).toBeVisible();
	await page.evaluate(() => window.hubForTest.loseAccount(1));
	await expect(page.getByRole("dialog")).toBeHidden();
	await expect(page.getByLabel("Your unsaved text for Re: Subject 11")).toBeFocused();
});

test("comes back to the place in the list where the inbox was left", async ({ page }) => {
	await open(page);
	await account(page, /^first/).press("Enter");
	await expect(conversation(page, /^Subject 12/)).toBeVisible();
	const list = page.locator(".inbox-panel__viewport");
	await list.evaluate((element) => {
		element.scrollTop = 120;
		return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
	});
	await view(page, "Settings").press("Enter");
	await expect(page.getByLabel("Owner time zone")).toBeVisible();
	await view(page, "Inbox").press("Enter");
	await expect(conversation(page, /^Subject 12/)).toBeVisible();
	expect(await list.evaluate((element) => element.scrollTop)).toBe(120);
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
	test(`fills a ${width} pixel wide window and fits it`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const fits = () =>
			page.evaluate(() => {
				const edge = (selector: string) =>
					Math.round(document.querySelector(selector)?.getBoundingClientRect().right ?? Number.NaN);
				return (
					document.documentElement.scrollWidth <= window.innerWidth &&
					edge(".application__view") === edge(".application")
				);
			});
		await open(page, "/#/settings");
		await expect(page.getByLabel("Owner time zone")).toBeVisible();
		expect(await fits()).toBe(true);
		await view(page, "AI providers").press("Enter");
		await page.getByRole("button", { name: "Add a provider: Chat Completions API" }).press("Enter");
		await expect(page.getByRole("dialog")).toBeVisible();
		expect(await fits()).toBe(true);
	});

const inPanel = (page: Page) => page.getByRole("dialog");
const tellAboutTraining = (page: Page) => page.getByRole("radio", { name: /^No\./ }).press("Space");

test("adds, allows, changes and removes a provider by keyboard", async ({ page }) => {
	await open(page);
	await view(page, "AI providers").press("Enter");
	await expect(page.getByText("No AI provider is set up.")).toBeVisible();
	await expect(page).toHaveURL(/\/#\/providers$/u);
	await accessible(page);

	await page.getByRole("button", { name: "Add a provider: Messages API" }).press("Enter");
	await expect(page.getByRole("heading", { name: "Add a provider: Messages API" })).toBeFocused();
	await expect(inPanel(page).locator("input[type=password], textarea")).toHaveCount(0);
	await accessible(page);
	const submit = page.getByRole("button", { name: "Add it and open the approval window" });
	await submit.press("Enter");
	// The browser itself points at the first empty field.
	await expect(page.getByLabel(/^Name/)).toBeFocused();
	await page.getByLabel(/^Name/).fill("Desk cloud");
	await page.getByLabel(/^Model/).fill("model-1");
	await tellAboutTraining(page);
	await submit.press("Enter");
	await expect(
		page.getByText(/^Desk cloud was added, and the approval window for its key was opened\./),
	).toBeVisible();
	expect(await page.evaluate(() => window.hubForTest.reviews)).toEqual(["tool.secret-set"]);
	await accessible(page);

	await page.getByRole("button", { name: "Allow Desk cloud for first" }).press("Enter");
	await expect(inPanel(page)).toBeVisible();
	await accessible(page);
	await inPanel(page).getByRole("checkbox").press("Space");
	await page.getByRole("button", { name: "Continue in the approval window" }).press("Enter");
	await expect(page.getByText(/^The approval window was opened\./)).toBeVisible();
	await page.evaluate(() => window.hubForTest.confirmReview());
	const stop = page.getByRole("button", { name: "Stop allowing Desk cloud for first" });
	await expect(stop).toBeFocused();
	await page.getByRole("button", { name: "Draft with Desk cloud for first" }).press("Enter");
	await expect(page.getByText("Desk cloud drafts for this account.")).toBeVisible();
	await accessible(page);

	await page.getByRole("button", { name: "Change Desk cloud" }).press("Enter");
	await page.getByLabel(/^Model/).fill("model-2");
	await page.getByRole("button", { name: "Save" }).press("Enter");
	await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
	await expect(page.getByText("model-2", { exact: true })).toBeVisible();

	await page.getByRole("button", { name: "Remove Desk cloud" }).press("Enter");
	await accessible(page);
	await page.getByRole("button", { name: "Remove Desk cloud now" }).press("Enter");
	const removed = page.getByText(/^Desk cloud was removed\./);
	await expect(removed).toBeFocused();
	await expect(page.getByText("No AI provider is set up.")).toBeVisible();
	await accessible(page);
});

test("moves neither the focus nor the page when a provider changes elsewhere", async ({ page }) => {
	await open(page, "/#/providers");
	await page.getByRole("button", { name: "Add a provider: Messages API" }).press("Enter");
	await page.getByLabel(/^Name/).fill("Desk cloud");
	await page.getByLabel(/^Model/).fill("model-1");
	await tellAboutTraining(page);
	await page.getByRole("button", { name: "Add it and open the approval window" }).press("Enter");
	await page.getByRole("button", { name: "Allow Desk cloud for second" }).press("Enter");
	const box = inPanel(page).getByRole("checkbox");
	const top = () => page.evaluate(() => Math.round(window.scrollY));
	const changeTo = async (model: string): Promise<void> => {
		await page.evaluate((next) => window.hubForTest.changeModel("Desk cloud", next), model);
		await expect(page.getByText(model, { exact: true })).toBeVisible();
		await expect(inPanel(page).getByRole("alert")).toContainText("changed since you opened this");
		await expect(box).not.toBeChecked();
	};
	await box.press("Space");
	const elsewhere = view(page, "AI providers");
	await elsewhere.focus();
	// WebKit scrolls to it a moment later.
	await expect(elsewhere).toBeInViewport();
	const before = await top();
	await changeTo("model-2");
	await expect(elsewhere).toBeFocused();
	expect(await top()).toBe(before);
	await box.press("Space");
	await changeTo("model-3");
	await expect(inPanel(page).getByRole("heading")).toBeFocused();
	await accessible(page);
});

test("adds a server of the owner's own and refuses an unencrypted one elsewhere", async ({
	page,
}) => {
	await open(page, "/#/providers");
	await page.getByRole("button", { name: "Add a provider: Chat Completions API" }).press("Enter");
	await page.getByLabel(/^Name/).fill("Desk server");
	await page.getByLabel(/^Model/).fill("model-1");
	await tellAboutTraining(page);
	await page.getByRole("combobox", { name: "Server" }).selectOption("other");
	await page.getByRole("textbox", { name: "Address" }).fill("http://192.168.0.2:11434");
	await page.getByRole("button", { name: "Add it", exact: true }).press("Enter");
	await expect(page.getByRole("alert")).toContainText("unencrypted connection");
	await expect(page.getByRole("textbox", { name: "Address" })).toBeFocused();
	await accessible(page);
	await page.getByRole("combobox", { name: "Server" }).selectOption("http://127.0.0.1:11434");
	await page.getByRole("button", { name: "Add it", exact: true }).press("Enter");
	await expect(page.getByText("Desk server was added.", { exact: true })).toBeVisible();
	await expect(
		page.getByText(/^Allowed by default, because it runs on this computer/).first(),
	).toBeVisible();
	expect(await page.evaluate(() => window.hubForTest.reviews)).toEqual([]);
});

test("offers a browser no step that needs the desktop app", async ({ page }) => {
	await page.addInitScript(() => {
		Object.defineProperty(window, "browserForTest", { value: true });
	});
	await open(page, "/#/providers");
	await expect(page.getByText(/^This page is open without the approval window/)).toBeVisible();
	await expect(page.getByRole("button", { name: /^Add a provider/ })).toHaveText([
		"Add a provider: Chat Completions API",
	]);
	await accessible(page);
});
