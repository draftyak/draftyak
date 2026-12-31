import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { fixtureTest, openPage } from "./fixture-page.ts";

interface NativeCall {
	readonly command: string;
	readonly args: { readonly mode?: string; readonly channel?: { readonly id: number } };
}
interface NativeState {
	mode: string | null;
	hub: string;
	code: string | null;
	device: string;
}
interface NativeFixture {
	readonly calls: NativeCall[];
	readonly state: NativeState;
	settle?: (outcome: "accept" | "refuse") => void;
	announce?: () => void;
}
declare global {
	interface Window {
		firstScreenNativeForTest?: NativeFixture;
	}
}

// The policy that the desktop app sends with this page.
const CSP = [
	"default-src 'none'",
	"script-src 'self'",
	"style-src 'self'",
	"img-src 'self'",
	"connect-src ipc: https://ipc.localhost",
	"frame-src 'none'",
	"worker-src 'none'",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'none'",
	"frame-ancestors 'none'",
	"require-trusted-types-for 'script'",
	"trusted-types 'none'",
].join("; ");

const guarded = fixtureTest("/index.html", { address: "/", policy: CSP, views: true });
const test = guarded.extend<{ native: boolean; view: Page }>({
	native: [true, { option: true }],
	view: async ({ page, native }, use) => {
		await page.addInitScript((present) => {
			if (!present) return;
			// Only the commands that the native app allows this page to call.
			const state: NativeState = { mode: null, hub: "off", code: null, device: "none" };
			const fixture: NativeFixture = { calls: [], state };
			const channels = new Map<number, (message: unknown) => void>();
			window.firstScreenNativeForTest = fixture;
			Object.assign(window, {
				isTauri: true,
				__TAURI_INTERNALS__: {
					transformCallback(receive: (message: unknown) => void): number {
						channels.set(channels.size + 1, receive);
						return channels.size;
					},
					invoke(command: string, args: NativeCall["args"]): Promise<unknown> {
						fixture.calls.push({ command, args });
						if (command === "shell_state") return Promise.resolve({ ...state });
						if (command === "shell_watch") {
							const receive = channels.get(args.channel?.id ?? 0);
							let index = 0;
							fixture.announce = () => receive?.({ index: index++, message: null });
							return Promise.resolve(null);
						}
						if (!command.startsWith("shell_")) return Promise.reject("SHELL_IPC_FORBIDDEN");
						return new Promise((resolve, reject) => {
							fixture.settle = (outcome) => {
								delete fixture.settle;
								if (outcome === "refuse") return reject("SHELL_UNAVAILABLE");
								if (command === "shell_select_mode")
									Object.assign(state, {
										mode: args.mode ?? null,
										hub: args.mode === "hub" ? "starting" : "off",
									});
								resolve({ ...state });
							};
						});
					},
				},
			});
		}, native);
		await openPage(page, "/");
		await expect(page.getByRole("heading", { level: 1 })).toHaveText(
			"An inbox that feelsa little more yours.",
		);
		await use(page);
	},
});

async function answer(page: Page, outcome: "accept" | "refuse"): Promise<void> {
	await page.waitForFunction(() => window.firstScreenNativeForTest?.settle !== undefined);
	await page.evaluate((value) => window.firstScreenNativeForTest?.settle?.(value), outcome);
}
const commands = (page: Page): Promise<readonly string[] | undefined> =>
	page.evaluate(() => window.firstScreenNativeForTest?.calls.map(({ command }) => command));
/** The native app changes its state and announces that, without saying what changed. */
const change = (page: Page, changes: Partial<NativeState>): Promise<void> =>
	page.evaluate((next) => {
		const native = window.firstScreenNativeForTest;
		Object.assign(native?.state ?? {}, next);
		native?.announce?.();
	}, changes);
const fitsWidth = (page: Page): Promise<boolean> =>
	page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
// An option that works has the same background as the panel around it.
const looksSwitchedOff = (page: Page) =>
	expect.poll(() =>
		page.evaluate(() => {
			const background = (selector: string) => {
				const element = document.querySelector(selector);
				return element === null ? null : getComputedStyle(element).backgroundColor;
			};
			return background(".setup-screen__mode") !== background(".setup-screen__panel");
		}),
	);
const hub = (page: Page) => page.getByRole("radio", { name: /On this computer/ });
const connect = (page: Page) => page.getByRole("radio", { name: /Connect to my hub/ });
const save = (page: Page) => page.getByRole("button", { name: "Save choice" });

test.describe("in a browser", () => {
	test.use({ native: false });
	test("shows the choice but offers nothing to save", async ({ view }) => {
		await expect(view.getByText("Open the desktop app to save your choice.")).toBeVisible();
		await expect(hub(view)).toBeDisabled();
		await expect(connect(view)).toBeDisabled();
		await expect(save(view)).toBeDisabled();
		await looksSwitchedOff(view).toBe(true);
		expect(await fitsWidth(view)).toBe(true);
	});
});

test("goes on from a choice only after the native app confirmed it", async ({ view }) => {
	await expect(hub(view)).toBeEnabled();
	await looksSwitchedOff(view).toBe(false);
	await view.getByText("On this computer", { exact: true }).click();
	await save(view).click();
	await expect(view.getByRole("button", { name: "Saving…" })).toBeDisabled();
	await expect(hub(view)).toBeDisabled();
	await answer(view, "accept");
	const title = view.getByRole("heading", { level: 1 });
	await expect(title).toHaveText("Starting your hub");
	await expect(title).toBeFocused();
	expect(
		await view.evaluate(() =>
			window.firstScreenNativeForTest?.calls
				.filter(({ command }) => command === "shell_select_mode")
				.map(({ args }) => args),
		),
	).toEqual([{ mode: "hub" }]);
});

test("keeps a refused choice unsaved and saves it on the next try", async ({ view }) => {
	await expect(hub(view)).toBeEnabled();
	await view.getByText("Connect to my hub", { exact: true }).click();
	await save(view).click();
	await answer(view, "refuse");
	await expect(view.getByRole("alert")).toHaveText(
		/^Your choice wasn't saved[.] A part of DraftYak doesn't do its work[.].*Code: SHELL_UNAVAILABLE$/,
	);
	await view.getByRole("button", { name: "Try again" }).click();
	await answer(view, "accept");
	await expect(view.getByRole("heading", { level: 1 })).toHaveText("Connect to your hub");
	await expect(view.getByRole("alert")).toHaveCount(0);
});

test("asks the native app again for every announced change", async ({ view }) => {
	await expect(hub(view)).toBeEnabled();
	const title = view.getByRole("heading", { level: 1 });
	await change(view, { mode: "hub", hub: "opening" });
	await expect(title).toHaveText("Your hub is checking its database");
	await change(view, { hub: "failed", code: "DATA_DIR_SYNCED" });
	await expect(view.getByRole("alert")).toContainText("DATA_DIR_SYNCED");
	await view.getByRole("button", { name: "Try again" }).click();
	await answer(view, "refuse");
	await expect(view.getByText("Code: SHELL_UNAVAILABLE")).toBeVisible();
	await change(view, { hub: "ready", code: null, device: "unconfirmed" });
	await view.getByRole("button", { name: "Open the PIN window" }).click();
	await answer(view, "accept");
	await expect(view.getByText("The PIN window is open. Go on there.")).toBeVisible();
	const asked = (await commands(view)) ?? [];
	expect(asked.filter((command) => command !== "shell_state")).toEqual([
		"shell_watch",
		"shell_retry",
		"shell_open_setup",
	]);
});

test("asks by itself while the hub starts, also when nothing is announced", async ({ view }) => {
	await expect(hub(view)).toBeEnabled();
	await change(view, { mode: "hub", hub: "starting" });
	const title = view.getByRole("heading", { level: 1 });
	await expect(title).toHaveText("Starting your hub");
	await view.evaluate(() =>
		Object.assign(window.firstScreenNativeForTest?.state ?? {}, {
			hub: "ready",
			device: "unconfirmed",
		}),
	);
	await expect(title).toHaveText("Set your PIN");
});

test("works from the keyboard in a narrow window", async ({ view }) => {
	await view.setViewportSize({ width: 390, height: 844 });
	await expect(hub(view)).toBeEnabled();
	await hub(view).focus();
	await view.keyboard.press("ArrowDown");
	await expect(connect(view)).toBeChecked();
	await view.keyboard.press("Enter");
	await expect(save(view)).toBeEnabled();
	expect(await fitsWidth(view)).toBe(true);
	const asked = (await commands(view)) ?? [];
	expect(asked.filter((command) => command !== "shell_state")).toEqual(["shell_watch"]);
});

for (const [width, height] of [
	[1200, 820],
	[1008, 670],
	[1200, 641],
] as const)
	test(`shows the question with its button in ${width} by ${height} pixels`, async ({ view }) => {
		await view.setViewportSize({ width, height });
		await expect(hub(view)).toBeEnabled();
		await expect(view.getByRole("heading", { level: 1 })).toBeInViewport({ ratio: 1 });
		await expect(save(view)).toBeInViewport({ ratio: 1 });
	});

test("fits into the window that the app opens", async ({ view }) => {
	await expect(hub(view)).toBeEnabled();
	// A title bar and a dock can take some of the 820 pixels.
	for (const height of [820, 770]) {
		await view.setViewportSize({ width: 1200, height });
		expect(await view.evaluate(() => document.documentElement.scrollHeight)).toBe(height);
	}
	const panel = await view.getByRole("region", { name: "Where will your hub run?" }).boundingBox();
	const line = await view.getByText("Your hub keeps your conversations.").boundingBox();
	expect((line?.y ?? 0) - (panel?.y ?? 0) - (panel?.height ?? 0)).toBeGreaterThan(16);
});

test("meets the automated accessibility rules before and after the choice", async ({ view }) => {
	const violations = async () =>
		(await new AxeBuilder({ page: view }).analyze()).violations.map(({ id }) => id);
	await expect(hub(view)).toBeEnabled();
	expect(await violations()).toEqual([]);
	await view.getByText("On this computer", { exact: true }).click();
	await save(view).click();
	await answer(view, "accept");
	await expect(view.getByRole("heading", { level: 1 })).toHaveText("Starting your hub");
	expect(await violations()).toEqual([]);
});
