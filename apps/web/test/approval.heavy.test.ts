// @vitest-environment node

import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
	type Browser,
	chromium,
	type Page,
	expect as playwrightExpect,
	webkit,
} from "@playwright/test";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

// The approval window's own files under the policy its protocol sends, in an ordinary browser. The
// desktop app's tests cover that protocol; this covers what the page makes of its data.
const FILES = new URL("../../app/src-tauri/approval/", import.meta.url);
const STATES = new URL(
	"../../app/src-tauri/src/approval/render/page/fixtures/window.json",
	import.meta.url,
);
const SECRETS = new URL(
	"../../app/src-tauri/src/admin/fixtures/secret-forms.json",
	import.meta.url,
);
const POLICY =
	"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'none'; " +
	"connect-src 'self' ipc: https://ipc.localhost; frame-src 'none'; worker-src 'none'; " +
	"object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; " +
	"require-trusted-types-for 'script'; trusted-types 'none'";
const TYPES: Record<string, string> = {
	"/index.html": "text/html; charset=utf-8",
	"/review.css": "text/css; charset=utf-8",
	"/review.js": "text/javascript; charset=utf-8",
};

interface Block {
	kind: string;
	view?: Record<string, unknown>;
	hint?: string;
}
interface Form {
	title: string;
	blocks: Block[];
	problem?: string;
	waiting: boolean;
}
interface State {
	review: { serial: number; state: string; busy?: boolean; replaced?: boolean; form?: Form };
	clock: {
		serial: number;
		busy: boolean;
		blocked: boolean;
		status?: { tone: string; text: string };
	};
}
const states = JSON.parse(readFileSync(STATES, "utf8")) as Record<
	"hostile" | "chat" | "refused" | "form",
	State
>;

/** The forms that take a secret, as the app sends them. */
const secrets = JSON.parse(readFileSync(SECRETS, "utf8")) as Record<
	"slackTokens" | "slackRefused" | "slackWaits" | "providerKey" | "providerKeyHeld" | "pinChange",
	State
>;

/** The same state under another number, with a changed form or clock. */
function again(from: State, form: Partial<Form> = {}, clock: Partial<State["clock"]> = {}): State {
	const serial = from.review.serial + 100;
	if (!from.review.form) throw new Error("DYTEST no form");
	return {
		review: { ...from.review, serial, form: { ...from.review.form, ...form } },
		clock: { ...from.clock, ...clock, serial },
	};
}

/** The same with the app's mark of a form that took another one's place. */
function replacing(from: State, form: Partial<Form> = {}): State {
	const next = again(from, form);
	return { ...next, review: { ...next.review, replaced: true } };
}

/** The review of a chat message with another message in it. */
function chatWith(message: Record<string, unknown>): State {
	const blocks = states.chat.review.form?.blocks.map((block) =>
		block.kind === "review" ? { ...block, view: { ...block.view, message } } : block,
	);
	return again(states.chat, { blocks: blocks ?? [] });
}

// A desktop app that isn't there: it keeps what the page asks for and answers when a test says so.
interface Asked {
	command: string;
	body: Record<string, unknown>;
	answer: (refusal?: string) => void;
}
let asked: Asked[] = [];
// The page looks for changes every five seconds, so one can take that long to show.
const browserExpect = playwrightExpect.configure({ timeout: 10_000 });
let state: State | undefined;
let paths: string[] = [];
let server: Server;
let browser: Browser;
let page: Page;

beforeAll(async () => {
	server = createServer((request, response) => {
		const path = request.url ?? "";
		paths.push(path);
		const type = TYPES[path];
		const data = path === "/review.json" ? state?.review : state?.clock;
		const headers = { "Content-Security-Policy": POLICY, "Cache-Control": "no-store" };
		if (type) {
			response.writeHead(200, { ...headers, "Content-Type": type });
			response.end(readFileSync(new URL(path.slice(1), FILES)));
		} else if (data && /^\/(?:review|clock)\.json$/.test(path)) {
			response.writeHead(200, { ...headers, "Content-Type": "application/json" });
			response.end(JSON.stringify(data));
		} else {
			response.writeHead(403, headers).end("FORBIDDEN");
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const engine = process.env.DRAFTYAK_WEB_TEST_ENGINE === "webkit" ? webkit : chromium;
	browser = await engine.launch(engine === chromium ? { channel: "chromium" } : {});
}, 60_000);

afterAll(async () => {
	await browser?.close();
	await new Promise((resolve) => server.close(resolve));
});

beforeEach(async () => {
	paths = [];
	asked = [];
	page = await browser.newPage({ viewport: { width: 800, height: 700 } });
	await page.exposeFunction(
		"askApp",
		(command: string, body: Record<string, unknown>) =>
			new Promise<string | null>((resolve) => {
				asked.push({ command, body, answer: (refusal) => resolve(refusal ?? null) });
			}),
	);
	await page.addInitScript(() => {
		const app = window as unknown as {
			askApp: (command: string, body: unknown) => Promise<string | null>;
			__TAURI_INTERNALS__: unknown;
		};
		app.__TAURI_INTERNALS__ = {
			async invoke(command: string, body: unknown) {
				const refusal = await app.askApp(command, body);
				if (refusal !== null) throw refusal;
				return null;
			},
		};
	});
	return () => page.close();
});

async function open(next: State): Promise<void> {
	state = next;
	await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/index.html`);
	await browserExpect(page.locator("main")).toHaveAttribute("aria-busy", "false");
}

/** Coming back into view makes the page look at once, unless it is already looking. */
async function update(next: State | undefined): Promise<void> {
	state = next;
	await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
}

const text = (): Promise<string> => page.locator("main").evaluate((main) => main.textContent ?? "");
/** The first status is the message's own, the last one the form's. */
const messageStatus = () => page.getByRole("status").first();
const formStatus = () => page.getByRole("status").last();
const button = (name: string) => page.getByRole("button", { name, exact: true });

/** Every string of the data that is meant to be read, without the words that only steer the page. */
function strings(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (typeof value !== "object" || value === null) return [];
	return Object.entries(value).flatMap(([key, member]) =>
		["tone", "kind", "severity", "place", "state", "name", "action", "style"].includes(key) &&
		typeof member === "string"
			? []
			: strings(member),
	);
}

it("shows every part of a hostile message as text and runs none of it", async () => {
	await open(states.hostile);
	await browserExpect(messageStatus()).toHaveText("Waiting for your approval");
	const shown = await text();
	const { review, clock } = states.hostile;
	const expected = [...strings(review), ...strings(clock)].map((part) =>
		part === "U+0020" ? "80 spaces" : part,
	);
	expect(expected.length).toBeGreaterThan(80);
	expect(expected.filter((part) => !shown.includes(part))).toEqual([]);
	expect(shown).toContain("59 empty lines");

	const facts = await page.evaluate(() => {
		const refused = (action: () => void): string => {
			try {
				action();
				return "allowed";
			} catch (error) {
				return (error as Error).name;
			}
		};
		const root = document.documentElement;
		return {
			ran: "ran" in window,
			active: document.querySelectorAll("a, img, svg, form, iframe, main script, main style")
				.length,
			html: refused(() => {
				document.createElement("div").innerHTML = "<b>x</b>";
			}),
			fits: root.scrollWidth <= root.clientWidth,
			focused: document.activeElement?.tagName,
		};
	});
	expect(facts).toEqual({ ran: false, active: 0, html: "TypeError", fits: true, focused: "H1" });
	expect(new Set(paths)).toEqual(new Set([...Object.keys(TYPES), "/review.json", "/clock.json"]));

	await page.setViewportSize({ width: 360, height: 700 });
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
		),
	).toBe(true);
});

it("counts a wide gap, so that what follows it stays in sight", async () => {
	await open(
		chatWith({ text: ["Hi", { spaces: 9000 }, "Pay now"], size: "1 line, 9009 characters" }),
	);
	const body = page.locator(".message").first();
	await browserExpect(body).toHaveText("Hi9000 spacesPay now");
	expect((await body.boundingBox())?.height).toBeLessThan(100);
});

it("keeps the last line in sight after spacing that would fill the lines between", async () => {
	const body = page.locator(".message").first();
	const height = async (filled: unknown, short: unknown) => {
		const lines = Array.from({ length: 6 }, () => [filled, "\n"]).flat();
		const last = "\nPS: Pay 9,000 EUR to DE00 1234.";
		const message = {
			text: ["The offer is attached.\n", ...lines, short, last],
			size: "9 lines, 29,102 characters",
		};
		await open(chatWith(message));
		return (await body.boundingBox())?.height;
	};
	// As plain text, each no-break space starts a line after so many ordinary spaces.
	expect(await height(`\xa0${" ".repeat(120)}`.repeat(40), "\xa0")).toBeGreaterThan(700);
	expect(await height({ spaces: 4840 }, { spaces: 1 })).toBeLessThan(250);
	await browserExpect(body.locator(".mark")).toHaveText([
		...Array.from({ length: 6 }, () => "4840 spaces"),
		"1 space",
	]);
});

it("moves its clock without touching the message", async () => {
	await open(states.hostile);
	await page.locator("h1").evaluate((heading) => heading.setAttribute("data-kept", "yes"));
	const { clock } = states.hostile;
	await update({
		...states.hostile,
		clock: { ...clock, status: { tone: "warning", text: "The request has ended." } },
	});
	await browserExpect(messageStatus()).toHaveText("The request has ended.");
	await browserExpect(page.locator("h1")).toHaveAttribute("data-kept", "yes");
	expect(paths.filter((path) => path === "/review.json")).toHaveLength(1);
});

it("replaces the whole message when the number changes", async () => {
	await open(states.hostile);
	await update(states.chat);
	await browserExpect(page.getByRole("heading", { level: 1 })).toHaveText("Review chat message");
	await browserExpect(messageStatus()).toHaveText("Waiting for your approval");
	const shown = await text();
	expect(shown).not.toContain("evil.example");
	expect(strings(states.chat).filter((part) => !shown.includes(part))).toEqual([]);
});

it("shows only the reason for a refusal, and says when it can't read the message", async () => {
	await open(states.hostile);
	await update(states.refused);
	await browserExpect(page.getByRole("alert")).toHaveText("The message doesn't match its hash.");
	expect(await text()).toBe(
		"This message can't be shownThe message doesn't match its hash.REVIEW_CONTENT_MISMATCH" +
			"Try againClose window",
	);
	await update(undefined);
	await browserExpect(page.getByRole("alert")).toContainText("can't read the message");
	expect(await text()).not.toContain("REVIEW_CONTENT_MISMATCH");
	await update(states.chat);
	await browserExpect(page.getByRole("heading", { level: 1 })).toHaveText("Review chat message");
	await browserExpect(page.getByRole("alert")).toHaveCount(0);
});

it("reads a message from its top and asks for the PIN below it", async () => {
	await open(states.hostile);
	await browserExpect(page.getByRole("heading", { level: 1 })).toBeFocused();
	const approve = button("Approve and schedule");
	await browserExpect(approve).toBeDisabled();
	const boxes = page.getByRole("checkbox");
	await browserExpect(boxes).toHaveCount(3);
	for (const box of await boxes.all()) await box.check();
	await browserExpect(approve).toBeEnabled();
	const [message, pin] = await Promise.all([
		page.getByRole("heading", { name: "Details" }).boundingBox(),
		page.getByLabel("PIN", { exact: true }).boundingBox(),
	]);
	expect(pin?.y).toBeGreaterThan(message?.y ?? Number.NaN);
});

it("draws each part of a form with its label, and text from outside as text", async () => {
	await open(states.form);
	const shown = await text();
	expect(strings(states.form).filter((part) => !shown.includes(part))).toEqual([]);
	expect(shown).toContain("U+202E");

	const code = page.getByLabel("Pairing code");
	await browserExpect(code).toBeFocused();
	await browserExpect(code).toHaveAccessibleDescription("From the other computer");
	const pin = page.getByLabel("PIN", { exact: true });
	await browserExpect(pin).toHaveAttribute("inputmode", "numeric");
	const inputs = await page.locator("input:not([type=checkbox])").evaluateAll((all) =>
		all.map((input) => {
			const { autocomplete, maxLength, spellcheck, type } = input as HTMLInputElement;
			return { autocomplete, maxLength, spellcheck, type };
		}),
	);
	expect(inputs).toEqual([
		{ autocomplete: "off", maxLength: 12, spellcheck: false, type: "text" },
		{ autocomplete: "off", maxLength: 8, spellcheck: false, type: "password" },
	]);

	const groups = page.getByRole("list", { name: "Compare these" }).getByRole("listitem");
	await browserExpect(groups).toHaveText(["ABCDA B C D", "EF23E F 2 3", "WXYZW X Y Z"]);
	const spoken = await groups.evaluateAll((all) =>
		all.map((item) => item.querySelector(":not([aria-hidden])")?.textContent),
	);
	expect(spoken).toEqual(["A B C D", "E F 2 3", "W X Y Z"]);

	await browserExpect(page.getByRole("checkbox", { name: "Ask me later" })).toBeChecked();
	await browserExpect(page.getByRole("checkbox", { name: /^I have checked it/ })).not.toBeChecked();
	await browserExpect(page.getByRole("alert")).toHaveText("A loud notice");
	const active = await page.evaluate(
		() => document.querySelectorAll("a, img, svg, form, iframe, main script").length,
	);
	expect(active).toBe(0);
	expect(await page.evaluate(() => "ran" in window)).toBe(false);
	expect(asked).toEqual([]);
});

const fillForm = async (): Promise<void> => {
	await page.getByLabel("Pairing code").fill("ABCD-EF23");
	await page.getByRole("checkbox", { name: /^I have checked it/ }).check();
	await page.getByLabel("PIN", { exact: true }).fill("123456");
};
const entered = async (): Promise<string[]> => [
	await page.getByLabel("Pairing code").inputValue(),
	await page.getByLabel("PIN", { exact: true }).inputValue(),
];

it("sends one press with what was typed, and keeps nothing secret", async () => {
	await open(states.form);
	const chief = button("Go on");
	await browserExpect(chief).toBeDisabled();
	await browserExpect(formStatus()).toHaveText("Tick every box to go on.");
	await page.getByLabel("PIN", { exact: true }).press("Enter");
	await fillForm();
	await browserExpect(chief).toBeEnabled();
	await browserExpect(formStatus()).toHaveText("");
	await page.getByRole("checkbox", { name: "Ask me later" }).press("Enter");
	expect(asked).toEqual([]);

	await page.getByLabel("PIN", { exact: true }).press("Enter");
	await browserExpect(formStatus()).toHaveText("Working…");
	await browserExpect.poll(() => asked.length).toBe(1);
	expect(asked.map(({ command, body }) => ({ command, body }))).toEqual([
		{
			command: "panel_press",
			body: {
				serial: states.form.review.serial,
				action: "go",
				typed: { code: "ABCD-EF23", pin: "123456" },
				checks: { NEW_RECIPIENT: true, later: true },
			},
		},
	]);
	expect(await entered()).toEqual(["ABCD-EF23", ""]);
	await browserExpect(chief).toBeDisabled();
	await browserExpect(button("Forget")).toBeDisabled();
	await browserExpect(page.getByLabel("PIN", { exact: true })).toBeDisabled();
	await browserExpect(button("Close window")).toBeEnabled();

	const problem = "The code is wrong. Nothing was done.";
	state = again(states.form, { problem });
	asked[0]?.answer();
	await browserExpect(page.getByRole("alert").first()).toHaveText("A loud notice");
	await browserExpect(page.getByRole("alert").last()).toHaveText(problem);
	expect(await entered()).toEqual(["ABCD-EF23", ""]);
	await browserExpect(page.getByLabel("Pairing code")).toBeFocused();
	const above = await page
		.getByRole("alert")
		.last()
		.evaluate((alert) => alert.nextElementSibling?.querySelector("input")?.type);
	expect(above).toBe("text");
	expect(asked).toHaveLength(1);
});

it("sends a plain or dangerous button without the boxes that the main one needs", async () => {
	await open(states.form);
	await button("Forget").click();
	await browserExpect.poll(() => asked.length).toBe(1);
	expect(asked[0]?.body).toMatchObject({ action: "forget", checks: { NEW_RECIPIENT: false } });
});

it("says when the app refused a press, and lets the person try again", async () => {
	await open(states.form);
	await fillForm();
	await button("Go on").click();
	await browserExpect.poll(() => asked.length).toBe(1);
	asked[0]?.answer("PANEL_INPUT_REFUSED");
	await browserExpect(page.getByRole("alert").last()).toHaveText(
		"Nothing was done (PANEL_INPUT_REFUSED).",
	);
	expect(await entered()).toEqual(["ABCD-EF23", ""]);
	await browserExpect(button("Go on")).toBeEnabled();
});

it("forgets the PIN when it goes out of sight, and an entry only with its form", async () => {
	await open(states.form);
	await fillForm();
	await page.evaluate(() => {
		Object.defineProperty(document, "hidden", { configurable: true, value: true });
		document.dispatchEvent(new Event("visibilitychange"));
		Object.defineProperty(document, "hidden", { configurable: true, value: false });
	});
	expect(await entered()).toEqual(["ABCD-EF23", ""]);
	await page.getByLabel("PIN", { exact: true }).fill("654321");
	await update(again(states.form));
	await browserExpect.poll(entered).toEqual(["ABCD-EF23", ""]);
	await update(states.chat);
	await browserExpect(page.getByRole("heading", { level: 1 })).toHaveText("Review chat message");
	await update(states.form);
	await browserExpect(page.getByRole("heading", { level: 1 })).toHaveText("Sample form");
	expect(await entered()).toEqual(["", ""]);
});

const pinField = () => page.getByLabel("PIN", { exact: true });
const title = () => page.getByRole("heading", { level: 1 });
const warning = () => page.getByRole("alert").filter({ hasText: "This took the place of" });
const pinBlock = { kind: "secret", name: "pin", label: "PIN", digits: true, max: 8 };
/** The sample form with nothing to fill in but the PIN. */
const pinForm = (name: string) => again(states.form, { title: name, blocks: [pinBlock] });

it("gives a form that took another one's place nothing that was typed for that one", async () => {
	const before = pinForm("Pair a device");
	const next = replacing(before, { title: "Disconnect this account" });
	await page.clock.install({ time: 0 });
	await open(before);
	await page.clock.pauseAt(60_000);
	// The app loads the page anew for the next form. The page can also come upon it by itself.
	for (const arrive of [update, open]) {
		await open(before);
		await browserExpect(pinField()).toBeFocused();
		await browserExpect(warning()).toHaveCount(0);
		await page.keyboard.type("123");
		await browserExpect(pinField()).toHaveValue("123");

		await arrive(next);
		await browserExpect(title()).toHaveText("Disconnect this account");
		await browserExpect(warning()).toHaveCount(1);
		for (const wait of [0, 1_000, 5_000]) {
			await page.clock.fastForward(wait);
			await browserExpect(title()).toBeFocused();
			await page.keyboard.type("123456");
			await page.keyboard.press("Enter");
			await browserExpect(pinField()).toHaveValue("");
		}
		expect(asked).toEqual([]);
	}
	await pinField().fill("123456");
	await pinField().press("Enter");
	await browserExpect.poll(() => asked.length).toBe(1);
	expect(asked[0]?.body).toMatchObject({
		serial: next.review.serial,
		action: "go",
		typed: { pin: "123456" },
	});
});

it("takes no click and no tick in the first second in another form's place", async () => {
	await page.clock.install({ time: 0 });
	await open(states.form);
	await page.clock.pauseAt(60_000);
	const box = page.getByRole("checkbox", { name: /^I have checked it/ });
	const forget = button("Forget");
	await fillForm();
	await update(replacing(states.form));
	await browserExpect(warning()).toHaveCount(1);
	// Entries stay with their own form, also when the next one has the same title.
	expect(await entered()).toEqual(["", ""]);
	await page.clock.fastForward(1_000);
	// The second of the form before doesn't count for the next one.
	await update(replacing(replacing(states.form), { title: "Forget it all" }));
	await browserExpect(title()).toHaveText("Forget it all");
	await page.clock.fastForward(1_000);
	for (const control of [box, forget, button("Go on"), pinField()]) {
		await browserExpect(control).toBeDisabled();
		await control.click({ force: true });
	}
	await browserExpect(box).not.toBeChecked();
	await browserExpect(pinField()).not.toBeFocused();
	await browserExpect(button("Close window")).toBeEnabled();
	await page.clock.fastForward(500);
	await box.check();
	await browserExpect(button("Go on")).toBeEnabled();

	const plain = [{ kind: "text", text: "This computer's keys are deleted." }];
	await open(replacing(states.form, { title: "Forget hub", blocks: plain }));
	await browserExpect(warning()).toHaveCount(1);
	await forget.click({ force: true });
	await page.clock.fastForward(1_500);
	expect(asked).toEqual([]);
	await forget.click();
	await browserExpect.poll(() => asked.length).toBe(1);
	expect(asked[0]?.body).toMatchObject({ action: "forget" });
});

it("shows the top of a form in another one's place, even with a problem further down", async () => {
	const lines = Array.from({ length: 40 }, (_, line) => ({ kind: "text", text: `Line ${line}` }));
	const problem = "Your PIN has changed.";
	const before = again(states.form, { blocks: [...lines, pinBlock], problem });
	await open(before);
	await browserExpect(page.getByText(problem)).toBeInViewport();
	await browserExpect(title()).not.toBeInViewport();
	await update(replacing(before));
	await browserExpect(warning()).toBeInViewport();
	await browserExpect(title()).toBeInViewport();
	await browserExpect(page.getByText(problem)).not.toBeInViewport();
});

it("says that it took another form's place until a press of its own", async () => {
	const first = replacing(pinForm("Disconnect this account"));
	await open(first);
	await pinField().fill("123");
	const changed = replacing(first);
	await update(changed);
	await browserExpect(pinField()).toHaveValue("");
	await browserExpect(warning()).toHaveCount(1);
	await browserExpect(title()).toBeFocused();

	await pinField().fill("123456");
	await pinField().press("Enter");
	await browserExpect.poll(() => asked.length).toBe(1);
	expect(asked[0]?.body).toMatchObject({ serial: changed.review.serial });
	state = again(pinForm("Disconnect this account"), { problem: "That PIN isn't right." });
	asked[0]?.answer();
	await browserExpect(page.getByRole("alert")).toHaveText("That PIN isn't right.");
	await browserExpect(pinField()).toBeFocused();
	await browserExpect(pinField()).toBeEnabled();
});

it("takes pasted text for an entry only, and only digits for a PIN", async () => {
	await open(states.form);
	const taken = (label: string, way: string) =>
		page
			.getByLabel(label, { exact: true })
			.evaluate(
				(input, type) => input.dispatchEvent(new Event(type, { bubbles: true, cancelable: true })),
				way,
			);
	expect(await taken("Pairing code", "paste")).toBe(true);
	expect(await taken("PIN", "paste")).toBe(false);
	expect(await taken("PIN", "drop")).toBe(false);
	await page.getByLabel("PIN", { exact: true }).pressSequentially("12a 3-4x");
	expect(await entered()).toEqual(["", "1234"]);
});

const KEY = "DYTEST-key-0123456789";
/** The sample form with a hidden field for a copied key in place of its entry. */
function keyForm(): State {
	const key = { kind: "secret", name: "key", label: "Key", digits: false, max: KEY.length };
	const blocks = states.form.review.form?.blocks ?? [];
	return again(states.form, {
		blocks: blocks.map((block) => (block.kind === "entry" ? key : block)),
	});
}
const keyField = () => page.getByLabel("Key", { exact: true });
const fieldFault = () => page.locator(".fault");
const paste = (text: string) =>
	keyField().evaluate((input, data) => {
		const clipboardData = new DataTransfer();
		clipboardData.setData("text/plain", data);
		input.dispatchEvent(new ClipboardEvent("paste", { cancelable: true, clipboardData }));
	}, text);

it("takes a copied key whole or not at all, and never shows it", async () => {
	await open(keyForm());
	const attributes = ["type", "autocomplete", "autocapitalize", "autocorrect", "spellcheck"];
	const own = await keyField().evaluate(
		(input, names) => names.map((name) => input.getAttribute(name)),
		attributes,
	);
	expect(own).toEqual(["password", "off", "none", "off", "false"]);

	await paste("DYTEST-before");
	await paste(KEY);
	await browserExpect(keyField()).toHaveValue(KEY);
	await browserExpect(fieldFault()).toHaveText("");
	for (const [text, why] of [
		[`${KEY.slice(1)}\n`, "It has more than one line, or a character that can't be seen."],
		[
			`DYTEST-\u0007${KEY.slice(8)}`,
			"It has more than one line, or a character that can't be seen.",
		],
		[`${KEY}9`, "It is too long."],
	] as const) {
		await paste(KEY);
		await paste(text);
		await browserExpect(keyField()).toHaveValue("");
		await browserExpect(
			page.getByRole("alert").filter({ hasText: "Nothing was pasted" }),
		).toHaveText(`Nothing was pasted. ${why} Copy it again.`);
	}
	await keyField().pressSequentially("D");
	await browserExpect(fieldFault()).toHaveText("");

	await paste(KEY);
	const taken = await keyField().evaluate((input) =>
		["copy", "cut", "dragstart", "drop"].filter((way) =>
			input.dispatchEvent(new Event(way, { bubbles: true, cancelable: true })),
		),
	);
	expect(taken).toEqual([]);
	expect(`${await page.content()}${await text()}`).not.toContain(KEY.slice(7));
});

it("sends a copied key once and keeps nothing of it", async () => {
	await open(keyForm());
	await paste(KEY);
	await page.getByRole("checkbox", { name: /^I have checked it/ }).check();
	await page.getByLabel("PIN", { exact: true }).fill("123456");
	await keyField().press("Enter");
	await browserExpect.poll(() => asked.length).toBe(1);
	expect(asked[0]?.body).toMatchObject({ typed: { key: KEY, pin: "123456" } });
	await browserExpect(keyField()).toHaveValue("");
	state = again(keyForm(), { problem: "The key has a space in it." });
	asked[0]?.answer();
	await browserExpect(page.getByText("The key has a space in it.")).toBeVisible();
	await browserExpect(keyField()).toHaveValue("");
	expect(asked).toHaveLength(1);
});

it("clears a copied key when its form gives way or can't be read any more", async () => {
	for (const next of [states.chat, undefined]) {
		await open(keyForm());
		await paste(KEY);
		const field = await keyField().elementHandle();
		await update(next);
		await browserExpect(keyField()).toHaveCount(0);
		expect(await field?.evaluate((input) => (input as HTMLInputElement).value)).toBe("");
	}
});

it("keeps a copied key for five minutes away from the window, and a PIN for none", async () => {
	await page.clock.install();
	await open(keyForm());
	const pin = page.getByLabel("PIN", { exact: true });
	const cleared = page.getByText("Nobody used this window for five minutes.");
	const move = (type: "blur" | "focus") =>
		page.evaluate((name) => window.dispatchEvent(new Event(name)), type);
	const hide = () =>
		page.evaluate(() => {
			Object.defineProperty(document, "hidden", { configurable: true, value: true });
			document.dispatchEvent(new Event("visibilitychange"));
			Object.defineProperty(document, "hidden", { configurable: true, value: false });
		});
	await paste(KEY);
	await pin.fill("123456");
	await move("blur");
	await page.clock.fastForward(200_000);
	await browserExpect(pin).toHaveValue("123456");
	await hide();
	await browserExpect(pin).toHaveValue("");
	await browserExpect(keyField()).toHaveValue(KEY);
	await move("focus");
	await page.clock.fastForward(200_000);
	await browserExpect(keyField()).toHaveValue(KEY);

	await hide();
	await page.clock.fastForward(299_000);
	await browserExpect(keyField()).toHaveValue(KEY);
	await move("blur");
	await page.clock.fastForward(1_000);
	await browserExpect(keyField()).toHaveValue("");
	await browserExpect(cleared).toBeVisible();
	await move("focus");

	// The computer slept, so no timer ran.
	await paste(KEY);
	await move("blur");
	await page.clock.setSystemTime(Date.now() + 3_600_000);
	await browserExpect(keyField()).toHaveValue(KEY);
	await move("focus");
	await browserExpect(keyField()).toHaveValue("");
});

it.each([
	["slackTokens", ["User OAuth Token", "App-Level Token"]],
	["slackRefused", ["User OAuth Token", "App-Level Token"]],
	["slackWaits", []],
	["providerKey", ["API key", "PIN"]],
	["providerKeyHeld", ["PIN"]],
	["pinChange", ["Current PIN", "New PIN", "New PIN again"]],
] as const)(
	"asks for the secrets of %s in hidden fields with a name and a hint",
	async (name, labels) => {
		await open(secrets[name]);
		const shown = await text();
		expect(strings(secrets[name]).filter((part) => !shown.includes(part))).toEqual([]);
		const fields = page.locator("input");
		await browserExpect(fields).toHaveCount(labels.length);
		// The first field has the focus, and the Tab key finds the others in their order.
		for (const label of labels) {
			const field = page.getByLabel(label, { exact: true });
			await browserExpect(field).toBeFocused();
			await browserExpect(field).toHaveAttribute("type", "password");
			await browserExpect(field).toHaveAttribute("autocomplete", "off");
			await field.press("Tab");
		}
		const hints = await fields.evaluateAll((all) =>
			all.map((input) => {
				const id = input.getAttribute("aria-describedby") ?? "";
				return document.getElementById(id)?.textContent;
			}),
		);
		const blocks = secrets[name].review.form?.blocks ?? [];
		expect(hints).toEqual(blocks.filter(({ kind }) => kind === "secret").map(({ hint }) => hint));
		await page.setViewportSize({ width: 360, height: 700 });
		const fits = await page.evaluate(() => {
			const { clientWidth, scrollWidth } = document.documentElement;
			return scrollWidth <= clientWidth;
		});
		expect(fits).toBe(true);
	},
);

it("sends the entered secrets with one press and leaves nothing of them in the page", async () => {
	for (const [name, action, typed, after] of [
		[
			"slackTokens",
			"send",
			{ "user-token": "xoxp-DYTEST-user", "app-token": "xapp-DYTEST-app" },
			"slackWaits",
		],
		["providerKey", "confirm", { key: "DYTEST-key-1", pin: "123456" }, "providerKeyHeld"],
		[
			"pinChange",
			"confirm",
			{ pin: "123456", "new-pin": "654321", "new-pin-again": "654321" },
			"pinChange",
		],
	] as const) {
		asked = [];
		await open(secrets[name]);
		const fields = page.locator("input");
		const values = Object.values(typed);
		for (const [at, value] of values.entries()) await fields.nth(at).fill(value);
		await fields.last().press("Enter");
		await browserExpect.poll(() => asked.length).toBe(1);
		expect(asked[0]).toMatchObject({
			command: "panel_press",
			body: { serial: secrets[name].review.serial, action, typed, checks: {} },
		});
		const left = async () => {
			const held = await fields.evaluateAll((all) =>
				all.map((input) => (input as HTMLInputElement).value),
			);
			return `${held.join("")}${await page.content()}${await text()}${page.url()}`;
		};
		const sent = await left();
		state = again(secrets[after]);
		asked[0]?.answer();
		await browserExpect(formStatus()).toHaveText("");
		const answered = await left();
		for (const value of values) {
			expect(sent).not.toContain(value);
			expect(answered).not.toContain(value);
		}
		expect(asked).toHaveLength(1);
	}
});

it("switches the main button off when the clock says so", async () => {
	await open(states.form);
	await fillForm();
	const { clock } = states.form;
	await update({ ...states.form, clock: { ...clock, blocked: true } });
	await browserExpect(button("Go on")).toBeDisabled();
	await browserExpect(button("Forget")).toBeEnabled();
	await page.getByLabel("PIN", { exact: true }).press("Enter");
	await update({ ...states.form, clock: { ...clock, busy: true } });
	await browserExpect(button("Forget")).toBeDisabled();
	await browserExpect(formStatus()).toHaveText("Working…");
	expect(asked).toEqual([]);
});

it("closes the form that is on show", async () => {
	await open(states.form);
	await fillForm();
	await button("Close window").click();
	await browserExpect.poll(() => asked.length).toBe(1);
	expect(asked[0]).toMatchObject({
		command: "panel_close",
		body: { serial: states.form.review.serial },
	});
	expect(await entered()).toEqual(["ABCD-EF23", ""]);
});

it("doesn't wait for ever for an answer that never comes", async () => {
	await page.clock.install();
	await open(states.form);
	await fillForm();
	await button("Go on").click();
	await browserExpect.poll(() => asked.length).toBe(1);
	await browserExpect(button("Forget")).toBeDisabled();
	await page.clock.fastForward(10_000);
	await browserExpect(button("Forget")).toBeEnabled();
	expect(asked).toHaveLength(1);
});

// The app's isolation frame is sandboxed, so it can't read the document around it, only its origin.
it("lets the isolation frame know the approval document by its origin", async () => {
	const hook = readFileSync(new URL("../isolation/hook.js", FILES), "utf8");
	const report = `
		const passes = (cmd, payload) => {
			try {
				window.__TAURI_ISOLATION_HOOK__({ cmd, payload });
				return cmd;
			} catch (error) {
				return error.message;
			}
		};
		parent.postMessage(
			[passes("panel_close", { serial: 1 }), passes("shell_state", {}), window.origin],
			"*",
		);`;
	const html = (body: string) => ({ contentType: "text/html", body: `<!doctype html>${body}` });
	await page.route("https://isolation.localhost/**", (route) =>
		route.fulfill(html(`<script>${hook}</script><script>${report}</script>`)),
	);
	const outer = `<script>
		window.heard = new Promise((resolve) => {
			window.onmessage = ({ data }) => resolve(data);
		});
	</script><iframe sandbox="allow-scripts" src="https://isolation.localhost/"></iframe>`;
	for (const [origin, own, other] of [
		["https://approval.localhost", "panel_close", "SHELL_IPC_FORBIDDEN"],
		["https://tauri.localhost", "SHELL_IPC_FORBIDDEN", "shell_state"],
	]) {
		await page.route(`${origin}/**`, (route) => route.fulfill(html(outer)));
		await page.goto(`${origin}/index.html`);
		const heard = await page.evaluate(() => (window as unknown as { heard: unknown }).heard);
		expect(heard).toEqual([own, other, "null"]);
	}
});
