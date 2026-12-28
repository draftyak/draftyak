import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDesktopPage, type DesktopPage } from "../../src/desktop/create-desktop-page.tsx";
import type { ShellState } from "../../src/desktop/desktop-bridge.ts";
import {
	devicePage,
	type FakeBridge,
	fakeBridge,
	reply,
	scheduling,
	settings,
	status,
} from "../desktop/desktop-fixtures.ts";
import { type FakeShell, fakeShell, shellState } from "../desktop/shell-fixture.ts";

vi.hoisted(() => {
	// jsdom has its own EventTarget, but the abort signals are Node's, and the client joins the two.
	globalThis.EventTarget = Object.getPrototypeOf(AbortSignal.prototype).constructor;
	window.scrollTo = () => {};
});

const OFFER = "Bring your hub back from a backup";
const FIRST = shellState({ mode: null, hub: "off" });
const HUB: Readonly<Record<string, unknown>> = {
	status,
	scheduling,
	pageDevices: devicePage([]),
	getOwnerSettings: settings,
	pageAccounts: { accounts: [], nextId: null },
};
let shell: FakeShell;
let bridge: FakeBridge;
let page: DesktopPage | undefined;
let root: HTMLElement;

async function settle(): Promise<void> {
	await act(async () => {
		for (let turn = 0; turn < 12; turn++) await new Promise<void>((done) => setImmediate(done));
	});
}
async function open(first: ShellState): Promise<void> {
	shell = fakeShell(first);
	page = createDesktopPage(root, { shell, bridge });
	await settle();
}
async function change(changes: Partial<ShellState>): Promise<void> {
	shell.now = shellState({ ...shell.now, ...changes });
	shell.announce();
	await settle();
}
async function press(name: string | RegExp): Promise<void> {
	fireEvent.click(screen.getByRole("button", { name }));
	await settle();
}
const asked = (): number => shell.asked.filter((call) => call === "openRestore").length;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	bridge = fakeBridge(({ operation }) => reply(HUB[operation]));
	root = document.body.appendChild(document.createElement("div"));
});
afterEach(async () => {
	const closing = page?.close();
	page = undefined;
	await act(async () => closing);
	cleanup();
	root.remove();
	vi.unstubAllGlobals();
});

describe("a hub from a backup", () => {
	it("is offered beside the choice, and the page asks for no file, no code and no PIN", async () => {
		await open(FIRST);
		const offer = screen.getByRole("region", { name: "Do you have a backup of your hub?" });
		expect(offer.textContent).toMatch(/backup file and the recovery code/);
		expect(within(offer).getByRole("button", { name: OFFER })).toBeTruthy();
		const fields = [...root.querySelectorAll("input, textarea, [contenteditable]")];
		expect(fields.map((field) => field.getAttribute("type"))).toEqual(["radio", "radio"]);
	});

	it("opens one window for a double click and says where to go on", async () => {
		await open(FIRST);
		const button = screen.getByRole("button", { name: OFFER });
		button.focus();
		const answer = shell.hold("openRestore");
		fireEvent.click(button);
		fireEvent.click(button);
		await settle();
		expect(asked()).toBe(1);
		expect(button.getAttribute("aria-disabled")).toBe("true");
		expect(screen.getByText("Opening the window for your backup.")).toBeTruthy();
		answer.resolve(shell.now);
		await settle();
		expect(screen.getByText("The window for your backup is open. Go on there.")).toBeTruthy();
		expect(document.activeElement).toBe(button);
		expect(shell.chosen).toEqual([]);
		expect(bridge.calls).toEqual([]);
	});

	it.each([
		["RESTORE_FOLDER_NOT_EMPTY", /already has the files of a hub.*Nothing was changed/],
		["RESTORE_NOT_HERE", /only to a computer without one/],
		["RESTORE_RUNNING", /coming back from a backup right now/],
		["RESTORE_UNFINISHED", /couldn't be cleared.*restart this computer/],
		["PANEL_BUSY", /other window is still busy/],
	])("says after %s what is in the way, and can be asked again", async (code, words) => {
		await open(FIRST);
		shell.refuse("openRestore", code);
		await press(OFFER);
		const alert = screen.getByRole("alert");
		expect(alert.textContent).toMatch(words);
		expect(within(alert).getByText(code)).toBeTruthy();
		await press(OFFER);
		expect(screen.queryByRole("alert")).toBeNull();
		expect(asked()).toBe(2);
	});

	it("keeps a new hub from being chosen meanwhile, and says why", async () => {
		await open(FIRST);
		await press(OFFER);
		fireEvent.click(screen.getByRole("radio", { name: /On this computer/ }));
		shell.refuse("selectMode", "RESTORE_RUNNING");
		await press(/Save choice/);
		expect(screen.getByRole("alert").textContent).toMatch(
			/^Your choice wasn't saved\. Your hub is coming back from a backup right now/,
		);
	});

	it("leads into the application once it is back", async () => {
		await open(FIRST);
		await press(OFFER);
		await change({ mode: "hub", hub: "starting" });
		expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Starting your hub");
		await change({ hub: "ready", device: "confirmed" });
		expect(screen.getByRole("main", { name: "Workspace" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: OFFER })).toBeNull();
	});

	it("is offered again where the owner may choose again, and nowhere else", async () => {
		await open(shellState({ hub: "failed", code: "HUB_MASTER_KEY_MISSING" }));
		expect(screen.queryByRole("button", { name: OFFER })).toBeNull();
		await press("Choose again where your hub runs");
		expect(screen.getByRole("button", { name: OFFER })).toBeTruthy();
		for (const running of [
			{ hub: "ready", device: "unconfirmed" },
			{ hub: "opening" },
			{ mode: "connect", hub: "off", device: "confirmed" },
		] satisfies readonly Partial<ShellState>[]) {
			await change(running);
			expect(screen.queryByRole("button", { name: OFFER })).toBeNull();
		}
	});

	it("isn't offered in a browser, which has no computer to bring it to", async () => {
		page = createDesktopPage(root, { shell: null, bridge });
		await settle();
		expect(screen.queryByRole("button", { name: OFFER })).toBeNull();
	});
});
