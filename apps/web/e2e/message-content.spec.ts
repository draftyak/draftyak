import type { ContentErrorCode } from "@draftyak/content/limits";
import type { ParsedMail } from "@draftyak/content/mail";
import { expect, type Locator, type Page } from "@playwright/test";
import {
	activeElements,
	expectAccessible,
	fitsWindow,
	fixtureTest,
	pressTab,
} from "./fixture-page.ts";
import type { ShownMessage } from "./message-content-fixture.tsx";

type Body = ParsedMail["body"];
type Attachment = ParsedMail["attachments"][number];

/** Each of these would do something on a page that took it for more than text. */
const HOSTILE = [
	'<img src="https://outside.invalid/pixel" onerror="alert(1)">',
	"<script>alert(2)</script>",
	`"'><iframe srcdoc="<script>parent.alert(3)</script>"></iframe>`,
	'<a href="javascript:alert(4)" target="_blank">Your bank</a>',
	"<style>*{display:none}</style><link rel=stylesheet href=//outside.invalid/x.css>",
	'<svg onload="alert(5)"><form action="//outside.invalid"><button>Approve</button></form></svg>',
	"javascript:alert(6)//https://outside.invalid/?secret=DYTEST",
	"{{constructor.constructor('alert(7)')()}} #{alert(8)} <%= alert(9) %>",
	"<!-- <template><b>DYTEST</b></template> --> &lt;b&gt; &#x3c;b&#x3e; %3Cb%3E",
	"../../../../etc/passwd ..\\..\\Windows\\win.ini file:///C:/ __proto__ constructor",
	"left\u202Eright\u202C \u2066isolated\u2069 zero\u200Bwidth \u0007bell \u001B[31mred",
	"e\u0301\u0302\u0303\u0304\u0305 \u{1F468}\u200D\u{1F469}\u200D\u{1F467} \u05E9\u05DC\u05D5\u05DD",
];

const DISGUISING = ["202E", "202C", "2066", "2069", "0007", "001B"];
/** A file's name spells out the marks of the list above that could disguise it. */
const shownName = (name: string): string =>
	DISGUISING.reduce(
		(shown, code) =>
			shown.replaceAll(String.fromCodePoint(Number.parseInt(code, 16)), `\\u{${code}}`),
		name,
	);

const REFUSALS = Object.keys({
	INPUT_LIMIT: true,
	OUTPUT_LIMIT: true,
	STRUCTURE_LIMIT: true,
	INVALID_INPUT: true,
	TIMEOUT: true,
	STARTUP_TIMEOUT: true,
	ABORTED: true,
	BUSY: true,
	WORKER_FAILED: true,
} satisfies Record<ContentErrorCode, true>) as ContentErrorCode[];

const NOTHING_REMOVED = { hidden: 0, invisible: 0, quoted: 0, truncated: 0, uris: 0 };

const test = fixtureTest("/message-content.html");

const attachment = (filename: string, size = 12): Attachment => ({
	filename,
	mimeType: "application/octet-stream",
	size,
	sha256: "a".repeat(64),
});

async function show(
	page: Page,
	body: Partial<Body>,
	rest: Partial<Omit<ShownMessage, "content">> & { bodyRefusal?: ContentErrorCode } = {},
): Promise<void> {
	const { bodyRefusal, ...around } = rest;
	const message: ShownMessage = {
		heading: "DYTEST message",
		attachments: [],
		...around,
		content: {
			body: {
				text: "DYTEST body",
				removals: NOTHING_REMOVED,
				links: [],
				suspectedInstructions: false,
				...body,
			},
			...(bodyRefusal === undefined ? {} : { bodyRefusal }),
		},
	};
	await page.evaluate((value) => window.messageContent.show(value), message);
}

const asked = (page: Page) => page.evaluate(() => [...window.messageContent.asked]);
const bodyText = (page: Page) => page.locator("pre");
const files = (page: Page) => page.getByRole("region", { name: "Message attachments" });
const downloads = (page: Page) => files(page).getByRole("button");
const removed = (page: Page) => page.locator("details", { hasText: "Removed content" });
const links = (page: Page) => page.locator("details", { hasText: "Link annotations" });

/** Opens a closed part of the message the way an owner without a mouse does. */
async function openByKeyboard(page: Page, details: Locator, key: "Enter" | "Space") {
	await expect(details).toHaveJSProperty("open", false);
	await details.locator("summary").focus();
	await page.keyboard.press(key);
	await expect(details).toHaveJSProperty("open", true);
}

test("hostile text stays text in the body and in every name around it", async ({ page }) => {
	const text = HOSTILE.join("\n");
	const heading = HOSTILE.join(" ");
	const short = [...heading].slice(0, 256).join("");
	await show(
		page,
		{ text, links: HOSTILE.map((host, index) => ({ index: index + 1, host })) },
		{
			heading,
			attachments: HOSTILE.map((value) => ({ ...attachment(value), mimeType: value })),
		},
	);
	expect(await bodyText(page).textContent()).toBe(text);
	await expect(page.getByRole("heading", { level: 2 })).toBeVisible();
	expect(
		await page.locator("h2, dd bdi").filter({ hasText: "alert(1)" }).allTextContents(),
	).toEqual([heading, `${short} <sender@example.invalid>`, heading, short]);
	expect(
		await links(page).getByRole("listitem", { includeHidden: true }).allTextContents(),
	).toEqual(HOSTILE.map((host, index) => `[${index + 1}] ${host}`));
	expect(await files(page).locator("bdi").allTextContents()).toEqual(HOSTILE.map(shownName));
	expect(await activeElements(page)).toEqual([]);
	await bodyText(page).click();
	await page.getByRole("heading", { level: 2 }).click();
	expect(await asked(page)).toEqual([]);
});

test("every refusal gives its own reason and shows nothing of the body", async ({ page }) => {
	const reasons = new Set<string>();
	for (const bodyRefusal of [...REFUSALS, "<b>DYTEST unknown</b>" as ContentErrorCode]) {
		await show(
			page,
			{
				text: "DYTEST secret",
				links: [{ index: 1, host: "secret.invalid" }],
				removals: { ...NOTHING_REMOVED, hidden: 1 },
				suspectedInstructions: true,
			},
			{ bodyRefusal, attachments: [attachment("kept.txt")] },
		);
		const reason = page.getByRole("alert");
		await expect(reason).toBeVisible();
		reasons.add(await reason.innerText());
		await expect(page.getByText(/secret|unknown|Removed|Link/)).toHaveCount(0);
		await expect(downloads(page)).toBeEnabled();
	}
	expect(reasons.size).toBe(REFUSALS.length + 1);
});

test("every kind of removal is counted, and opens by keyboard", async ({ page }) => {
	const all = { hidden: 11, invisible: 22, quoted: 33, truncated: 44, uris: 55 };
	const names = new Set<string>();
	for (const [kind, count] of Object.entries(all)) {
		await show(page, { removals: { ...NOTHING_REMOVED, [kind]: count } });
		await expect(removed(page).locator("dd")).toHaveText([String(count)]);
		names.add((await removed(page).locator("dt").textContent()) ?? "");
	}
	expect(names.size).toBe(Object.keys(all).length);
	await show(page, { removals: all });
	await expect(removed(page).getByText("33", { exact: true })).toBeHidden();
	await openByKeyboard(page, removed(page), "Enter");
	await expect(removed(page).getByRole("definition")).toHaveText(["11", "22", "33", "44", "55"]);
	await show(page, {});
	await expect(removed(page)).toHaveCount(0);
});

test("the most link annotations a message can have open by keyboard", async ({ page }) => {
	const hosts = Array.from({ length: 512 }, (_, at) => `${"long-name-".repeat(24)}${at}.invalid`);
	await show(page, { links: hosts.map((host, index) => ({ index: index + 1, host })) });
	await openByKeyboard(page, links(page), "Space");
	const rows = links(page).getByRole("listitem");
	await expect(rows).toHaveCount(512);
	await expect(rows.last()).toHaveText(`[512] ${hosts[511]}`);
	await page.setViewportSize({ width: 320, height: 900 });
	expect(await fitsWindow(page)).toBe(true);
	expect(await activeElements(page)).toEqual([]);
});

test("each line reads in its own direction, and a name can't turn the text beside it", async ({
	page,
}) => {
	const lines = [
		"\u05E9\u05DC\u05D5\u05DD \u05E2\u05D5\u05DC\u05DD",
		"Ticket 42 is open",
		"\u0645\u0631\u062D\u0628\u0627",
	];
	await show(
		page,
		{ text: lines.join("\n") },
		{
			attachments: [attachment("\u202Efdp.exe"), attachment("\u05EA\u05DE\u05D5\u05E0\u05D4.png")],
		},
	);
	const gaps = await bodyText(page).evaluate((element, starts) => {
		const box = element.getBoundingClientRect();
		const text = element.firstChild as Text;
		return starts.map(([start, end]) => {
			const range = document.createRange();
			range.setStart(text, start as number);
			range.setEnd(text, end as number);
			const line = range.getBoundingClientRect();
			return { left: line.left - box.left, right: box.right - line.right };
		});
	}, lineEnds(lines));
	expect(gaps.map(({ left, right }) => (left < right ? "left" : "right"))).toEqual([
		"right",
		"left",
		"right",
	]);
	for (const { left, right } of gaps) expect(Math.min(left, right)).toBeLessThan(2);
	for (const row of await files(page).getByRole("listitem").all()) {
		const [name, facts, button] = await Promise.all(
			["bdi", "span", "button"].map((part) => row.locator(part).boundingBox()),
		);
		expect(name?.x).toBeLessThan(facts?.x ?? 0);
		expect(facts?.x).toBeLessThan(button?.x ?? 0);
	}
});

function lineEnds(lines: readonly string[]): number[][] {
	let start = 0;
	return lines.map((line) => {
		const range = [start, start + line.length];
		start += line.length + 1;
		return range;
	});
}

for (const width of [320, 1280])
	test(`the longest texts wrap in a window ${width} pixels wide`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const text = "x".repeat(40_000);
		const filename = "n".repeat(2_048);
		await show(page, { text }, { heading: "h".repeat(2_000), attachments: [attachment(filename)] });
		await page.getByText("Message details", { exact: true }).click();
		expect(await bodyText(page).textContent()).toBe(text);
		await expect(files(page).getByText(filename, { exact: true })).toBeVisible();
		expect(await fitsWindow(page)).toBe(true);
		const lines = await bodyText(page).evaluate((element) => ({
			hidden: element.scrollWidth - element.clientWidth,
			height: element.clientHeight,
		}));
		expect(lines.hidden).toBeLessThanOrEqual(0);
		expect(lines.height).toBeGreaterThan(1_000);
	});

test("a hundred hostile file names each ask for their own file", async ({ page }) => {
	const rows = Array.from({ length: 100 }, (_, at) =>
		at % 10 === 9
			? attachment("same.txt", 7)
			: attachment(`${HOSTILE[at % HOSTILE.length]} ${at}`, 200 - at),
	);
	const names = () => files(page).locator("bdi").allTextContents();
	await show(page, {}, { attachments: rows });
	await expect(downloads(page)).toHaveCount(100);
	expect(await names()).toEqual(rows.map(({ filename }) => shownName(filename ?? "")));
	expect(await activeElements(page)).toEqual([]);

	const sort = files(page).getByRole("combobox");
	await sort.focus();
	await pressTab(page);
	await expect(downloads(page).first()).toBeFocused();
	await page.keyboard.press("Enter");
	expect(await asked(page)).toEqual(["download 0"]);
	await expect(files(page).getByRole("status")).toBeVisible();
	await expect(downloads(page).nth(1)).toBeDisabled();
	await page.evaluate(() => window.messageContent.answerDownload(false));
	await expect(files(page).getByRole("alert")).toBeVisible();
	await expect(downloads(page).first()).toBeFocused();

	await sort.selectOption("size");
	const bySize = rows.toSorted((left, right) => left.size - right.size);
	expect(await names()).toEqual(bySize.map(({ filename }) => shownName(filename ?? "")));
	await downloads(page).nth(1).focus();
	await page.keyboard.press("Space");
	expect(await asked(page)).toEqual(["download 0", "download 19"]);
	await page.evaluate(() => window.messageContent.answerDownload(true));
	await expect(files(page).getByRole("status")).toHaveCount(0);
	await expect(files(page).getByRole("alert")).toHaveCount(0);
	await expect(downloads(page).nth(1)).toBeFocused();
});

function showEverything(page: Page): Promise<void> {
	return show(
		page,
		{
			text: "DYTEST body\n\nwith [link 1: one.invalid]",
			links: [{ index: 1, host: "one.invalid" }],
			removals: { hidden: 1, invisible: 2, quoted: 3, truncated: 4, uris: 5 },
			suspectedInstructions: true,
		},
		{ attachments: [attachment("one.txt"), attachment("two.txt", 1)] },
	);
}

test("Tab visits every control in reading order and shows where it is", async ({ page }) => {
	await showEverything(page);
	await page.getByRole("button", { name: "Back to inbox" }).focus();
	const visited: string[] = [];
	for (let step = 0; step < 8; step++) {
		const { name, outline } = await page.evaluate(() => {
			const focused = document.activeElement as HTMLElement;
			const { outlineStyle, outlineWidth } = getComputedStyle(focused);
			return {
				name: focused.localName === "select" ? "select" : focused.innerText.replace(/\s+/g, " "),
				outline: outlineStyle === "none" ? 0 : Number.parseFloat(outlineWidth),
			};
		});
		expect(outline, `focus is visible on ${name}`).toBeGreaterThan(0);
		visited.push(name);
		await pressTab(page);
	}
	expect(visited).toEqual([
		"Back to inbox",
		expect.stringContaining("DYTEST message"),
		"Message details",
		expect.stringContaining("Removed content"),
		expect.stringContaining("Link annotations"),
		"select",
		"Download attachment 1",
		"Download attachment 2",
	]);
});

test("has no WCAG A or AA violations with everything open", async ({ page }) => {
	await showEverything(page);
	for (const part of await page.locator("details").all()) await openByKeyboard(page, part, "Enter");
	await expect(page.getByText("DMARC", { exact: true })).toBeVisible();
	await expect(page.getByText("[1] one.invalid", { exact: true })).toBeVisible();
	await expectAccessible(page);
});

test("has no WCAG A or AA violations with a refused body", async ({ page }) => {
	await show(page, {}, { bodyRefusal: "TIMEOUT" });
	await expect(page.getByRole("alert")).toBeVisible();
	await expectAccessible(page);
});
