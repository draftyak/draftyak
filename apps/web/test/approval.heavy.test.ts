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
const POLICY =
	"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'none'; connect-src 'self'; " +
	"frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; " +
	"frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'";
const TYPES: Record<string, string> = {
	"/index.html": "text/html; charset=utf-8",
	"/review.css": "text/css; charset=utf-8",
	"/review.js": "text/javascript; charset=utf-8",
};

interface State {
	review: { serial: number; state: string; view?: Record<string, unknown> };
	clock: { serial: number; status?: { tone: string; text: string } };
}
const states = JSON.parse(readFileSync(STATES, "utf8")) as Record<
	"hostile" | "chat" | "refused",
	State
>;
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
	page = await browser.newPage({ viewport: { width: 800, height: 700 } });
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

/** Every string of the data that is meant to be read, without the words that only steer the page. */
function strings(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (typeof value !== "object" || value === null) return [];
	return Object.entries(value).flatMap(([key, member]) =>
		["tone", "kind", "severity", "place", "state"].includes(key) ? [] : strings(member),
	);
}

it("shows every part of a hostile message as text and runs none of it", async () => {
	await open(states.hostile);
	await browserExpect(page.getByRole("status")).toHaveText("Waiting for your approval");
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
	const { review } = states.chat;
	const message = { text: ["Hi", { spaces: 9000 }, "Pay now"], size: "1 line, 9009 characters" };
	await open({ ...states.chat, review: { ...review, view: { ...review.view, message } } });
	const body = page.locator(".message").first();
	await browserExpect(body).toHaveText("Hi9000 spacesPay now");
	expect((await body.boundingBox())?.height).toBeLessThan(100);
});

it("keeps the last line in sight after spacing that would fill the lines between", async () => {
	const { review } = states.chat;
	const body = page.locator(".message").first();
	const height = async (filled: unknown, short: unknown) => {
		const lines = Array.from({ length: 6 }, () => [filled, "\n"]).flat();
		const last = "\nPS: Pay 9,000 EUR to DE00 1234.";
		const message = {
			text: ["The offer is attached.\n", ...lines, short, last],
			size: "9 lines, 29,102 characters",
		};
		await open({ ...states.chat, review: { ...review, view: { ...review.view, message } } });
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
	await browserExpect(page.getByRole("status")).toHaveText("The request has ended.");
	await browserExpect(page.locator("h1")).toHaveAttribute("data-kept", "yes");
	expect(paths.filter((path) => path === "/review.json")).toHaveLength(1);
});

it("replaces the whole message when the number changes", async () => {
	await open(states.hostile);
	await update(states.chat);
	await browserExpect(page.getByRole("heading", { level: 1 })).toHaveText("Review chat message");
	await browserExpect(page.getByRole("status")).toHaveText("Waiting for your approval");
	const shown = await text();
	expect(shown).not.toContain("evil.example");
	expect(strings(states.chat).filter((part) => !shown.includes(part))).toEqual([]);
});

it("shows only the reason for a refusal, and says when it can't read the message", async () => {
	await open(states.hostile);
	await update(states.refused);
	await browserExpect(page.getByRole("alert")).toHaveText("The message doesn't match its hash.");
	expect(await text()).toBe(
		"This message can't be shownThe message doesn't match its hash.REVIEW_CONTENT_MISMATCH",
	);
	await update(undefined);
	await browserExpect(page.getByRole("alert")).toContainText("can't read the message");
	expect(await text()).not.toContain("REVIEW_CONTENT_MISMATCH");
	await update(states.chat);
	await browserExpect(page.getByRole("heading", { level: 1 })).toHaveText("Review chat message");
	await browserExpect(page.getByRole("alert")).toHaveCount(0);
});
