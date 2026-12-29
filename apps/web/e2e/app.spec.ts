import AxeBuilder from "@axe-core/playwright";
import type { SendRefusal } from "@draftyak/protocol/inbox-api";
import { expect, type Page } from "@playwright/test";
import type { ScriptedHub } from "./app-fixture.tsx";
import { openPage, pressTab, tabTo, applicationTest as test } from "./fixture-page.ts";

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

async function openReply(page: Page): Promise<void> {
	await open(page);
	await account(page, /^first/).press("Enter");
	await conversation(page, /^Subject 11/).press("Enter");
	await expect(page.getByLabel("Draft body")).toHaveValue("Reply 11");
}

async function discardByKey(page: Page): Promise<void> {
	await page.getByRole("button", { name: "Discard draft" }).press("Enter");
	await page.getByRole("button", { name: "Discard the draft" }).press("Enter");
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

test("reads a conversation, saves its reply and asks for a send by keyboard", async ({ page }) => {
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
	await page.getByRole("button", { name: "Ask to send now" }).press("Enter");
	await expect(page.getByText(/^Nothing has been sent\. Revision 2 waits/)).toBeVisible();
	await accessible(page);
	await view(page, "Settings").press("Enter");
	await expect(page.getByLabel("Owner time zone")).toBeVisible();
	expect((await requests(page)).filter((line) => line.startsWith("POST"))).toHaveLength(2);
});

test("asks for a new sign-in after a restore until there is one", async ({ page }) => {
	const line = page.getByText(/^Sign in again: this hub was restored from a backup\./);
	await page.setViewportSize({ width: 360, height: 640 });
	await open(page);
	await expect(page.getByText("Live updates current.")).toBeVisible();
	await page.evaluate(() => window.hubForTest.setRestored(true));
	await account(page, /^first/).press("Enter");
	await expect(line).toBeVisible();
	await accessible(page);
	await view(page, "Settings").press("Enter");
	await expect(line).toHaveCount(2);
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
		true,
	);
	await accessible(page);
	await page.evaluate(() => window.hubForTest.setRestored(false));
	await expect(line).toHaveCount(0);
});

test("asks for a send at a chosen time in the owner's time zone", async ({ page }) => {
	await openReply(page);
	await page.getByText("Choose a time").press("Enter");
	const time = page.getByLabel("Local date and time");
	// A hub takes a time up to 30 days ahead.
	const day = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
	await time.fill(`${day}T10:00`);
	await time.press("Enter");
	const chosen = `${day} 10:00 (UTC, UTC+00:00)`;
	await expect(page.getByText(`Chosen: ${chosen}.`)).toBeVisible();
	await accessible(page);
	await page.getByRole("button", { name: "Ask to send at a chosen time" }).press("Enter");
	await expect(
		page.getByText(
			`Nothing has been sent. Revision 1 waits for your approval in the trusted window of the desktop app. It's planned for ${chosen}. If you change the reply and save it, this request is withdrawn.`,
		),
	).toBeVisible();
	await accessible(page);
	expect((await requests(page)).filter((line) => line.startsWith("POST"))).toHaveLength(1);
});

test("says where a send is approved, and takes an approved one back", async ({ page }) => {
	await openReply(page);
	await page.getByRole("button", { name: "Ask to send now" }).press("Enter");
	const panel = page.getByRole("region", { name: "Send this reply" });
	const inBrowser = page.getByRole("button", { name: /trusted window/ });
	await expect(panel).toContainText(
		"This page can't open that window. Approve this send in the DraftYak app, on a computer that your hub has confirmed.",
	);
	await expect(inBrowser).toHaveCount(0);
	await accessible(page);
	await view(page, "Review").press("Enter");
	await expect(
		page.getByText(
			"You approve a proposal in the trusted window of the desktop app, on a computer that your hub has confirmed. This page can't approve or send anything.",
		),
	).toBeVisible();
	await expect(inBrowser).toHaveCount(0);
	await page.evaluate(() => {
		window.hubForTest.putSend(11, "APPROVED");
		window.hubForTest.sendEvent();
	});
	await expect(page.getByRole("timer")).toHaveText(/^(?:10|[1-9]) more seconds?$/);
	await accessible(page);
	await page.getByRole("button", { name: "Take back" }).press("Enter");
	await expect(page.getByText("This send was taken back, so it doesn't go out.")).toBeVisible();
	await page.evaluate(() => window.hubForTest.sendEvent());
	await expect(page.getByRole("region", { name: "Ended proposals" })).toContainText("Cancelled");
	expect((await requests(page)).filter((line) => line.startsWith("POST"))).toHaveLength(2);
});

/** Why the hub can refuse to prepare a send. A draft that is locked already has one. */
const NO_SEND = Object.keys({
	FLAGS_CHANGED: true,
	MAIL_MISSING: true,
	MAIL_PROCESSING: true,
	ACCOUNT_READ_ONLY: true,
	ACCOUNT_INACTIVE: true,
	RECIPIENT_MISSING: true,
	BCC_UNSUPPORTED: true,
	ATTACHMENTS_UNAVAILABLE: true,
	CONTENT_UNSUPPORTED: true,
	SCHEDULE_TIME_INVALID: true,
	LOCAL_TIME_MISMATCH: true,
	SCHEDULE_LIMIT: true,
	SCHEDULING_UNAVAILABLE: true,
	UNAVAILABLE: true,
} satisfies Record<Exclude<SendRefusal, "DRAFT_LOCKED">, true>) as SendRefusal[];

test("gives its own reason for each refusal of a send", async ({ page }) => {
	await openReply(page);
	const ask = page.getByRole("button", { name: "Ask to send now" });
	const reason = page.getByRole("region", { name: "Send this reply" }).getByRole("alert");
	const reasons = [""];
	for (const how of [...NO_SEND, "FORBIDDEN" as const]) {
		await page.evaluate((next) => window.hubForTest.spoilNext(next), how);
		await ask.press("Enter");
		await expect(reason).not.toHaveText(reasons.at(-1) ?? "");
		reasons.push(await reason.innerText());
	}
	expect(new Set(reasons).size).toBe(NO_SEND.length + 2);
	await expect(ask).toBeFocused();
	await accessible(page);
	await page.evaluate(() => {
		window.hubForTest.putSend(11, "APPROVED");
		window.hubForTest.spoilNext("DRAFT_LOCKED");
	});
	await ask.press("Enter");
	await expect(reason).toHaveText(/^This reply already has a send/);
	await expect(ask).toHaveAttribute("aria-disabled", "true");
	await accessible(page);
	expect((await requests(page)).filter((line) => line.startsWith("POST"))).toHaveLength(
		NO_SEND.length + 2,
	);
});

test("discards a reply with its unsaved text by keyboard alone", async ({ page }) => {
	await openReply(page);
	const reply = page.getByLabel("Draft body");
	await reply.fill("Not saved yet");
	const discard = page.getByRole("button", { name: "Discard draft" });
	await tabTo(page, discard);
	await page.keyboard.press("Enter");
	const question = page.getByRole("dialog", { name: "Discard this draft?" });
	await expect(question).toBeVisible();
	await expect(question).toContainText("The text that you haven't saved is lost as well.");
	await expect(question.getByRole("button", { name: "Keep the draft" })).toBeFocused();
	await accessible(page);
	await page.keyboard.press("Escape");
	await expect(question).toBeHidden();
	await expect(discard).toBeFocused();
	await expect(reply).toHaveValue("Not saved yet");
	await page.keyboard.press("Space");
	await tabTo(page, question.getByRole("button", { name: "Discard the draft" }));
	await page.keyboard.press("Enter");
	const part = page.getByRole("region", { name: "Discard this draft" });
	await expect(part).toBeFocused();
	await expect(part).toHaveText("The draft was discarded.");
	await expect(question).toBeHidden();
	await expect(discard).toBeHidden();
	await expect(reply).toHaveValue("Reply 11");
	await expect(reply).not.toBeEditable();
	await expect(page.getByRole("button", { name: "Ask to send now" })).toBeHidden();
	await accessible(page);
	expect((await requests(page)).filter((line) => line.startsWith("POST"))).toHaveLength(1);
	await conversation(page, /^Subject 12/).press("Enter");
	await expect(reply).toHaveValue("Reply 12");
	await conversation(page, /^Subject 11/).press("Enter");
	await expect(page.getByText("No reply draft")).toBeVisible();
});

const REFUSALS: readonly (readonly [string, () => void, string, boolean])[] = [
	[
		"a newer revision came first",
		() => window.hubForTest.writeDraft(11, "Reply 11 from an agent"),
		"The draft wasn't discarded, because revision 2 (Agent) came first. Look at it before you discard it.",
		true,
	],
	[
		"the draft was sent first",
		() => window.hubForTest.putSend(11, "SENT"),
		"The draft wasn't discarded, because it was sent first.",
		false,
	],
	[
		"a request for a send waits for approval",
		() => window.hubForTest.putSend(11, "PENDING_APPROVAL"),
		"A request to send this draft waits for your approval, so it can't be discarded now. To withdraw the request, change the text and save it. Then you can discard the draft.",
		true,
	],
	[
		"an approved send holds the draft",
		() => window.hubForTest.putSend(11, "APPROVED"),
		"An approved send holds this draft, so it can't be discarded now.",
		true,
	],
	[
		"the hub refuses it",
		() => window.hubForTest.spoilNext("FORBIDDEN"),
		"The hub refused to discard the draft, so nothing was changed.",
		true,
	],
];
for (const [name, change, words, stays] of REFUSALS)
	test(`says why a draft wasn't discarded when ${name}`, async ({ page }) => {
		await openReply(page);
		await page.evaluate(change);
		await discardByKey(page);
		const part = page.getByRole("region", { name: "Discard this draft" });
		await expect(part.getByText(words)).toBeVisible();
		const discard = page.getByRole("button", { name: "Discard draft" });
		await expect(stays ? discard : part).toBeFocused();
		await expect(page.getByRole("dialog")).toBeHidden();
		await accessible(page);
		expect((await requests(page)).filter((line) => line.startsWith("POST"))).toHaveLength(1);
	});

test("finds out whether a draft was discarded when no answer comes", async ({ page }) => {
	await openReply(page);
	const part = page.getByRole("region", { name: "Discard this draft" });
	await page.evaluate(() => window.hubForTest.setReachable(false));
	await discardByKey(page);
	await expect(part.getByRole("alert")).toHaveText(
		"The hub can't be reached, so it isn't clear whether the draft was discarded.",
	);
	await accessible(page);
	await page.evaluate(() => window.hubForTest.setReachable(true));
	await part.getByRole("button", { name: "Check again" }).press("Enter");
	await expect(part.getByRole("alert")).toHaveText(
		"The draft wasn't discarded. You can try again.",
	);
	await page.evaluate(() => window.hubForTest.spoilNext("answer lost"));
	await discardByKey(page);
	await expect(part).toHaveText("The draft was discarded.");
	await expect(part).toBeFocused();
	expect((await requests(page)).filter((line) => line.startsWith("POST"))).toHaveLength(2);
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
	test(`fits a ${width} pixel wide window`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await open(page, "/#/settings");
		await expect(page.getByLabel("Owner time zone")).toBeVisible();
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
		).toBe(true);
	});
