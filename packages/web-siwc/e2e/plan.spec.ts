import {
	activeElements,
	expectAccessible,
	openPage,
	pressTab,
	tabTo,
	applicationTest as test,
} from "../../../apps/web/e2e/fixture-page.ts";
import type { SiwcState } from "../../protocol-siwc/src/siwc-state.ts";
import type { PlanSetup } from "./plan-fixture.tsx";

type Page = Parameters<typeof openPage>[0];
const { expect } = test;

const INSTANCE = "00000000000000000000000011";
const READ = `GET /api/v1/ai/instances/${INSTANCE}/state`;
const CONTINUE = "Continue with ChatGPT";
const TURN_ON = "Turn on ChatGPT plan usage";
const API_KEY = "Use an OpenAI API key instead";
const DISCONNECT = "Disconnect";
const MANAGE = "Manage usage";
const APPROVE = "Confirm or cancel in the approval window. The result shows here.";
const IN_USE = "Signed in with ChatGPT. ChatGPT plan usage is on.";

const on: SiwcState = {
	signIn: "signed-in",
	planUsage: "on",
	account: "owner@example.test",
	notice: null,
	path: "hub",
};
const none: SiwcState = { ...on, signIn: "none", planUsage: "off", account: null };
const off: SiwcState = { ...on, planUsage: "off" };

interface Shown {
	readonly says: string;
	/** The part's controls, in the order that Tab reaches them. */
	readonly stops: readonly string[];
}
interface Case {
	readonly name: string;
	readonly state: SiwcState;
	readonly routing: Shown;
	readonly drafting: Shown;
}

const NOT_YET = "Not signed in with ChatGPT.";
const AGAIN = "The sign-in with ChatGPT ended. Sign in again to use your plan.";
const PLAN_OFF = "While ChatGPT plan usage is off, this provider writes no drafts.";
const CASES: readonly Case[] = [
	{
		name: "no sign-in yet",
		state: none,
		routing: { says: NOT_YET, stops: [CONTINUE] },
		drafting: { says: NOT_YET, stops: [CONTINUE] },
	},
	{
		name: "plan usage on",
		state: on,
		routing: { says: IN_USE, stops: [DISCONNECT] },
		drafting: { says: "Using ChatGPT plan", stops: [MANAGE] },
	},
	{
		name: "plan usage off",
		state: off,
		routing: { says: PLAN_OFF, stops: [TURN_ON, API_KEY, DISCONNECT] },
		drafting: { says: PLAN_OFF, stops: [TURN_ON, API_KEY] },
	},
	{
		name: "a new sign-in needed",
		state: { ...off, signIn: "reauth-required" },
		routing: { says: AGAIN, stops: [CONTINUE, DISCONNECT] },
		drafting: { says: AGAIN, stops: [CONTINUE] },
	},
	{
		name: "a revoke that OpenAI didn't confirm",
		state: { ...none, signIn: "signed-out", notice: { kind: "revoke-unconfirmed" } },
		routing: {
			says: "Remove DraftYak in ChatGPT: Settings > Security and login > Sign in with ChatGPT.",
			stops: [CONTINUE],
		},
		drafting: { says: "DraftYak is signed out of ChatGPT.", stops: [CONTINUE] },
	},
	{
		name: "an approver on another computer",
		state: { ...none, path: "hub-app" },
		routing: { says: "Sign in from the DraftYak app on the hub's computer.", stops: [] },
		drafting: { says: "Sign in from the DraftYak app on the hub's computer.", stops: [] },
	},
];

const part = (page: Page) => page.getByRole("region", { name: "ChatGPT plan" });
/** The last entry of the app's navigation: Tab reaches the screen from there. */
const lastView = (page: Page) => page.getByRole("button", { name: "AI providers", exact: true });
const calls = (page: Page) => page.evaluate(() => window.planForTest.calls);
const answer = (page: Page, state: SiwcState) =>
	page.evaluate((next) => window.planForTest.answer(next), state);

async function open(page: Page, setup: PlanSetup): Promise<void> {
	await page.addInitScript((value) => {
		Object.defineProperty(window, "planSetupForTest", { value });
	}, setup);
	await openPage(page, "/");
	await expect(page.getByRole("heading", { level: 2 })).toBeVisible();
	await expect(page.getByText(/^(?:Checking|Loading)/)).toHaveCount(0);
}

/** The controls that Tab reaches in the plan's part, from the page's control before it. */
async function stops(page: Page, screen: PlanSetup["screen"]): Promise<string[]> {
	const [before, after] =
		screen === "routing"
			? [lastView(page), page.getByRole("button", { name: "Add a provider: Messages API" })]
			: [page.getByRole("radio"), page.getByLabel("What should the reply say?")];
	await before.focus();
	const names: string[] = [];
	for (let count = 0; count < 8; count++) {
		await pressTab(page);
		if (await after.evaluate((element) => element === document.activeElement)) return names;
		names.push(await page.locator(":focus").innerText());
	}
	throw new Error("DYTEST the keyboard didn't reach the next control");
}

/** For whoever judges the words. In WebKit, Playwright's own style for a picture breaks the policy. */
async function picture(page: Page, browser: string, path: string): Promise<void> {
	if (browser === "chromium") await page.screenshot({ path, fullPage: true, caret: "initial" });
}

async function tabToButton(page: Page, name: string): Promise<void> {
	await lastView(page).focus();
	await tabTo(page, page.getByRole("button", { name, exact: true }));
}

for (const { name, state, ...shown } of CASES) {
	for (const screen of ["routing", "drafting"] as const) {
		test(`${screen}, ${name}`, async ({ page, browserName }, info) => {
			await open(page, { state, screen });
			await expect(part(page)).toContainText(shown[screen].says);
			await picture(page, browserName, info.outputPath("screen.png"));
			await expectAccessible(page);
			expect(await stops(page, screen)).toEqual(shown[screen].stops);
			expect(new Set(await calls(page))).toEqual(new Set([READ]));
		});
	}
}

test("signs in by keyboard and says so where the focus is", async ({ page }) => {
	await open(page, { state: none, screen: "routing" });
	await tabToButton(page, CONTINUE);
	await page.keyboard.press("Enter");
	await expect(part(page)).toContainText(APPROVE);
	await expectAccessible(page);
	expect((await calls(page)).filter((call) => call !== READ)).toEqual([
		`review ai.credential-connect ${INSTANCE}`,
	]);
	await expect(part(page)).toContainText(NOT_YET);
	await answer(page, on);
	await expect(page.getByText(IN_USE)).toBeFocused();
	await expect(part(page)).not.toContainText(APPROVE);
});

test("stops by keyboard, and says what OpenAI made of it", async ({ page }) => {
	await open(page, { state: on, screen: "routing" });
	await tabToButton(page, DISCONNECT);
	await page.keyboard.press("Space");
	await expect(part(page)).toContainText(APPROVE);
	expect((await calls(page)).filter((call) => call !== READ)).toEqual([
		`review ai.credential-disconnect ${INSTANCE}`,
	]);
	await answer(page, { ...none, signIn: "signed-out" });
	await expect(part(page)).toContainText("Disconnected. OpenAI confirmed the revocation.");
	await expect(page.getByText("DraftYak is signed out of ChatGPT.")).toBeFocused();
	await expectAccessible(page);
});

test("offers an API key by keyboard, and adds nothing itself", async ({ page }) => {
	await open(page, { state: off, screen: "routing" });
	await tabToButton(page, API_KEY);
	await page.keyboard.press("Enter");
	const flow = page.getByRole("dialog", { name: "Add a provider: Responses API" });
	await expect(flow.getByRole("heading")).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(flow).toHaveCount(0);
	await expect(page.getByRole("button", { name: API_KEY })).toBeFocused();
	expect(new Set(await calls(page))).toEqual(new Set([READ]));
});

test("opens the usage page by its id in the app", async ({ page }) => {
	await open(page, { state: on, screen: "drafting" });
	await page.getByRole("radio").focus();
	await pressTab(page);
	await expect(page.getByRole("button", { name: MANAGE })).toBeFocused();
	await page.keyboard.press("Enter");
	expect((await calls(page)).filter((call) => call !== READ)).toEqual(["link manage-usage"]);
});

test("leaves the next step after a failed draft to the owner", async ({ page }) => {
	await open(page, { state: on, screen: "drafting", failure: "UNSUPPORTED" });
	const after = page.getByRole("region", { name: "After the failed draft" });
	await expect(after).toContainText(
		"OpenAI bills an API key separately, on top of your ChatGPT plan.",
	);
	await after.getByRole("button", { name: API_KEY }).press("Enter");
	await expect(after).toContainText('choose "Add a provider: Responses API"');
	await expectAccessible(page);
	expect(new Set(await calls(page))).toEqual(new Set([READ]));
});

test("tells a new sign-in after a failed draft in both parts of the screen", async ({ page }) => {
	const ended: SiwcState = { ...off, signIn: "reauth-required" };
	await open(page, { state: ended, screen: "drafting", failure: "AUTH_EXPIRED" });
	const after = page.getByRole("region", { name: "After the failed draft" });
	await expect(part(page)).toContainText(AGAIN);
	await expect(after).toContainText(AGAIN);
	await after.getByRole("button", { name: CONTINUE }).press("Enter");
	await expect(after).toContainText(APPROVE);
	await expect(part(page)).not.toContainText(APPROVE);
	await expectAccessible(page);
	await answer(page, on);
	await expect(part(page)).toContainText("Using ChatGPT plan");
	await expect(after).toContainText(IN_USE);
	expect((await calls(page)).filter((call) => call !== READ)).toEqual([
		`review ai.credential-connect ${INSTANCE}`,
	]);
});

test("leaves a browser a plain link to the usage page", async ({ page }) => {
	await open(page, { state: { ...on, path: null }, screen: "drafting", browser: true });
	const link = page.getByRole("link", { name: MANAGE });
	await expect(link).toHaveAttribute("href", "https://chatgpt.com/settings/usage");
	await expect(link).toHaveAttribute("target", "_blank");
	await expect(link).toHaveAttribute("rel", "noreferrer");
	await expectAccessible(page);
	expect(await activeElements(page)).toEqual(["element a"]);
	// The guard lets no page end with a link that leads away.
	await page.evaluate(() => document.getElementById("root")?.remove());
});

test("leaves a browser controls that do nothing and say why", async ({ page }) => {
	await open(page, { state: { ...none, path: null }, screen: "routing", browser: true });
	await tabToButton(page, CONTINUE);
	await page.keyboard.press("Enter");
	await expect(part(page)).toContainText("You can do this only in the DraftYak desktop app.");
	await expectAccessible(page);
	expect(new Set(await calls(page))).toEqual(new Set([READ]));
});

test("says where the parts belong that they didn't load", async ({ page, browserName }, info) => {
	await open(page, { state: on, screen: "routing", missing: true });
	await expect(page.getByRole("alert")).toHaveText(
		"DraftYak couldn't load this provider's settings, so you can't see or change them here. Close DraftYak and open it again.",
	);
	await picture(page, browserName, info.outputPath("screen.png"));
	await expectAccessible(page);
	expect(await calls(page)).toEqual([]);
});
