import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDesktopPage, type DesktopPage } from "../../src/desktop/create-desktop-page.tsx";
import type { DesktopOperation, ShellState } from "../../src/desktop/desktop-bridge.ts";
import {
	device,
	devicePage,
	type FakeBridge,
	fakeBridge,
	mail,
	mailbox,
	reply,
	scheduling,
	settings,
	status,
} from "./desktop-fixtures.ts";
import { type FakeShell, fakeShell, shellState } from "./shell-fixture.ts";

vi.hoisted(() => {
	// jsdom has its own EventTarget, but the abort signals are Node's, and the client joins the two.
	globalThis.EventTarget = Object.getPrototypeOf(AbortSignal.prototype).constructor;
	window.scrollTo = () => {};
	// It has no layout either, and a list shows only the rows that fit into its viewport.
	const shown = (element: Element) => element.classList.contains("inbox-panel__viewport");
	Object.defineProperties(HTMLElement.prototype, {
		clientHeight: {
			get(this: HTMLElement) {
				return shown(this) ? 640 : 0;
			},
		},
		getBoundingClientRect: {
			value(this: HTMLElement) {
				return DOMRect.fromRect(shown(this) ? { width: 800, height: 640 } : {});
			},
		},
		scrollTo: { value: () => {} },
	});
});

const READY = shellState({ hub: "ready", device: "confirmed" });
const HUB: Partial<Record<DesktopOperation, unknown>> = {
	status,
	scheduling,
	pageDevices: devicePage([device(1), device(2)]),
	getOwnerSettings: settings,
	pageAccounts: {
		accounts: [{ account: mailbox, generation: 1, signInNeeded: null }],
		nextId: null,
	},
	...mail,
};
/** The inbox's button for that account. Without the styles nothing parts the two words. */
const ACCOUNT = "dytestEmail";
let answers: Partial<Record<DesktopOperation, unknown>>;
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
async function close(): Promise<void> {
	const closing = page?.close();
	page = undefined;
	await act(async () => closing);
}
const title = (): string => screen.getByRole("heading", { level: 1 }).textContent ?? "";
const operations = (): readonly string[] => bridge.calls.map(({ call }) => call.operation);
const views = (): readonly (string | null)[] =>
	within(screen.getByRole("navigation", { name: "Primary views" }))
		.getAllByRole("button")
		.map((each) => each.textContent);
const inApplication = (): boolean => screen.queryByRole("main", { name: "Workspace" }) !== null;
const field = () => screen.queryByLabelText<HTMLTextAreaElement>("Draft body");
/** Opens the newest conversation and writes into its reply, with the cursor in the text. */
async function writeReply(text: string): Promise<void> {
	await press(ACCOUNT);
	await press(/^DYTEST subject 71/);
	field()?.focus();
	fireEvent.change(screen.getByLabelText("Draft body"), { target: { value: text } });
	await settle();
}
const notice = (): string | null | undefined => root.querySelector(".page-notice")?.textContent;
const failWith = (code: string) => () =>
	Promise.reject(Object.assign(new Error("DYTEST private"), { code }));

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	answers = { ...HUB };
	bridge = fakeBridge(({ operation }) => {
		const answer = answers[operation];
		if (answer === undefined) throw new Error("DYTEST private native failure");
		return typeof answer === "number" ? reply({ code: "NOT_FOUND" }, answer) : reply(answer);
	});
	root = document.body.appendChild(document.createElement("div"));
});
afterEach(async () => {
	await close();
	cleanup();
	root.remove();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("before the application", () => {
	it("shows only the choice in a browser and asks nobody", async () => {
		page = createDesktopPage(root, { shell: null, bridge });
		await settle();
		expect(screen.getByText("Open the desktop app to save your choice.")).toBeTruthy();
		expect(bridge.calls).toEqual([]);
	});

	it("goes on from the choice and puts the focus on the next screen", async () => {
		await open(shellState({ mode: null, hub: "off" }));
		expect(document.activeElement).toBe(document.body);
		fireEvent.click(screen.getByRole("radio", { name: /On this computer/ }));
		shell.now = shellState();
		await press(/Save choice/);
		expect(shell.chosen).toEqual(["hub"]);
		expect(title()).toBe("Starting your hub");
		expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
	});

	it.each([
		[{ hub: "off" }, "Your hub isn't running"],
		[{ hub: "starting" }, "Starting your hub"],
		[{ hub: "opening" }, "Your hub is checking its database"],
		[{ hub: "waiting" }, "Your hub starts again shortly"],
		[{ hub: "failed", code: "DATA_DIR_LOCKED" }, "Your hub didn't start"],
		[{ hub: "failed", device: "locked", code: "HUB_MASTER_KEY_MISSING" }, "Your hub didn't start"],
		[{ hub: "ready" }, "This computer isn't connected to its hub"],
		[{ hub: "ready", device: "unconfirmed" }, "Set your PIN"],
		[{ hub: "ready", device: "locked" }, "This computer's password store is locked"],
		[{ device: "locked", code: "STORE_MISSING" }, "This computer's keys can't be used"],
		[{ device: "locked", code: "HUB_FORGET_UNFINISHED" }, "Forgetting your hub isn't finished"],
		[{ hub: "ready", device: "changed" }, "This computer doesn't belong to its hub any more"],
		[
			{ mode: "connect", hub: "off", device: "changed" },
			"This computer doesn't belong to that hub any more",
		],
		[{ mode: "connect", hub: "off" }, "Connect to your hub"],
		[
			{ mode: "connect", hub: "off", device: "unconfirmed" },
			"Your hub has to confirm this computer",
		],
		[{ mode: "connect", hub: "starting", device: "confirmed" }, "Reading this computer's keys"],
		[{ mode: "connect", hub: "waiting", device: "confirmed" }, "Reconnecting to your hub"],
		[{ mode: "connect", hub: "failed", device: "confirmed" }, "Your hub can't be reached"],
	] satisfies readonly (readonly [Partial<ShellState>, string])[])(
		"shows %j with one heading and no hub data",
		async (changes, heading) => {
			await open(shellState(changes));
			expect(screen.getAllByRole("heading").map((each) => each.textContent)).toEqual([heading]);
			expect(inApplication()).toBe(false);
			expect(bridge.calls).toEqual([]);
		},
	);

	it("says that the check of the database takes long and isn't an error", async () => {
		await open(shellState({ hub: "opening" }));
		expect(screen.getByText(/several minutes/).closest('[role="status"]')).toBeTruthy();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("explains a failure, names its code and starts the hub again once", async () => {
		await open(shellState({ hub: "failed", code: "DATA_DIR_LOCKED" }));
		const alert = screen.getByRole("alert");
		expect(alert.textContent).toContain("Another DraftYak already uses this hub's data.");
		expect(within(alert).getByText("DATA_DIR_LOCKED")).toBeTruthy();
		const answer = shell.hold("retry");
		await press("Try again");
		await press("Try again");
		const again = screen.getByRole("button", { name: "Try again" });
		expect(again.getAttribute("aria-disabled")).toBe("true");
		expect(screen.getByText("Trying again.")).toBeTruthy();
		shell.now = shellState({ hub: "starting" });
		answer.resolve(shell.now);
		await settle();
		expect(shell.asked.filter((call) => call === "retry")).toHaveLength(1);
		expect(title()).toBe("Starting your hub");
		expect(document.activeElement?.textContent).toBe("Starting your hub");
	});

	it.each([
		[
			{ hub: "ready", device: "unconfirmed" },
			"Open the PIN window",
			"openSetup",
			"The PIN window is open. Go on there.",
		],
		[
			{ hub: "ready", device: "unconfirmed" },
			"Use a hub on another computer",
			"forget",
			"The window that asks you first is open. Go on there.",
		],
		[{ hub: "ready" }, "See what helps", "forget", "The window that helps is open. Go on there."],
		[
			{ mode: "connect", hub: "off" },
			"Open the connection window",
			"openPairing",
			"The connection window is open. Go on there.",
		],
		[
			{ mode: "connect", hub: "off", device: "changed" },
			"Forget the old hub",
			"forget",
			"The window that asks you first is open. Go on there.",
		],
		[
			{ mode: "connect", hub: "off", device: "unconfirmed" },
			"Forget the old hub",
			"forget",
			"The window that asks you first is open. Go on there.",
		],
		[{ hub: "ready", device: "locked" }, "Try again", "retry", "DraftYak tried again."],
	] satisfies readonly (readonly [Partial<ShellState>, string, string, string])[])(
		"with %j opens one window for a double click on %j and keeps the focus there",
		async (changes, name, command, done) => {
			await open(shellState(changes));
			const button = screen.getByRole("button", { name });
			button.focus();
			const answer = shell.hold(command as "retry");
			fireEvent.click(button);
			fireEvent.click(button);
			await settle();
			expect(shell.asked.filter((call) => call === command)).toHaveLength(1);
			answer.resolve(shell.now);
			await settle();
			expect(screen.getByText(done)).toBeTruthy();
			expect(document.activeElement).toBe(button);
		},
	);

	it("reports what the pressed one of two actions led to", async () => {
		await open(shellState({ mode: "connect", hub: "off", device: "locked" }));
		await press("Try again");
		expect(screen.getByText("DraftYak tried again.")).toBeTruthy();
		const answer = shell.hold("forget");
		await press("See what helps");
		expect(screen.getByText("Opening the window that helps.")).toBeTruthy();
		await press("Try again");
		answer.reject(new Error("DYTEST private"));
		await settle();
		expect(screen.getByText("SHELL_UNAVAILABLE")).toBeTruthy();
		expect(screen.queryByText("DraftYak tried again.")).toBeNull();
		expect(shell.asked.filter((call) => call === "retry")).toHaveLength(1);
	});

	it("moves the focus when the words of a screen change with its buttons", async () => {
		await open(shellState({ device: "locked", code: "STORE_UNAVAILABLE" }));
		screen.getByRole("button", { name: "Try again" }).focus();
		await change({ code: "HUB_FORGET_UNFINISHED" });
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
		expect(document.activeElement?.textContent).toBe("Forgetting your hub isn't finished");
	});

	it("moves the focus to the heading when only the focused button goes away", async () => {
		await open(shellState({ hub: "failed", code: "DATA_DIR_LOCKED" }));
		screen.getByRole("button", { name: "Choose again where your hub runs" }).focus();
		await change({ device: "confirmed" });
		expect(title()).toBe("Your hub didn't start");
		expect(screen.queryByRole("button", { name: /Choose again/ })).toBeNull();
		expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
	});

	it("leads from a damaged choice to the window that clears it", async () => {
		await open(shellState({ mode: null, hub: "off" }));
		fireEvent.click(screen.getByRole("radio", { name: /On this computer/ }));
		shell.refuse("selectMode", "HUB_MODE_NEWER");
		await press(/Save choice/);
		expect(screen.getByRole("alert").textContent).toMatch(/Update DraftYak.*HUB_MODE_NEWER$/);
		expect(screen.queryByRole("button", { name: "See what helps" })).toBeNull();
		shell.refuse("selectMode", "HUB_MODE_DAMAGED");
		await press(/Try again/);
		expect(screen.getByRole("alert").textContent).toMatch(/is damaged.*HUB_MODE_DAMAGED$/);
		await press("See what helps");
		expect(shell.asked.filter((call) => call === "openSetup")).toHaveLength(1);
		expect(screen.getByText("The window that helps is open. Go on there.")).toBeTruthy();
		shell.now = shellState();
		await press(/Try again/);
		expect(shell.chosen).toEqual(["hub", "hub", "hub"]);
		expect(title()).toBe("Starting your hub");
	});

	it("says why a command was refused and lets the owner try it again", async () => {
		await open(shellState({ hub: "ready", device: "unconfirmed" }));
		shell.refuse("openSetup", "PANEL_BUSY");
		await press("Open the PIN window");
		expect(screen.getByRole("alert").textContent).toBe(
			"DraftYak's other window is still busy with something else. Finish or close that there, then try again. Code: PANEL_BUSY",
		);
		await press("Open the PIN window");
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("says when the app doesn't answer and goes on by itself", async () => {
		shell = fakeShell();
		shell.hold("state").reject(new Error("DYTEST private"));
		page = createDesktopPage(root, { shell, bridge });
		await settle();
		expect(title()).toBe("DraftYak doesn't answer");
		expect(document.body.textContent).not.toContain("DYTEST");
		expect(screen.queryByRole("button")).toBeNull();
		shell.announce();
		await settle();
		expect(title()).toBe("Starting your hub");
	});

	it("lets the owner choose again while no hub runs, with no old choice marked", async () => {
		await open(shellState({ mode: "connect", hub: "off" }));
		await press("Choose again where your hub runs");
		const choices = screen.getAllByRole<HTMLInputElement>("radio");
		expect(choices.map(({ checked }) => checked)).toEqual([false, false]);
		expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
		fireEvent.click(screen.getByRole("radio", { name: /On this computer/ }));
		shell.now = shellState();
		await press(/Save choice/);
		expect(title()).toBe("Starting your hub");
		expect(screen.queryByRole("button", { name: /Choose again/ })).toBeNull();
	});

	it("ignores the late answer of an older state", async () => {
		await open(shellState({ hub: "failed", code: "DATA_DIR_LOCKED" }));
		const late = shell.hold("state");
		shell.announce();
		shell.now = shellState({ hub: "opening" });
		await press("Try again");
		expect(title()).toBe("Your hub is checking its database");
		late.resolve(shellState({ hub: "failed", code: "DATA_DIR_LOCKED" }));
		await settle();
		expect(title()).toBe("Your hub is checking its database");
	});
});

describe("the application", () => {
	it("opens for a confirmed computer with the app's two views and leaves the address alone", async () => {
		const address = window.location.href;
		await open(READY);
		expect(views()).toEqual(["Inbox", "Review", "Settings", "Scheduled", "This hub"]);
		expect(document.activeElement).toBe(document.body);
		expect(screen.getByRole("button", { name: ACCOUNT })).toBeTruthy();
		for (const [label, shown] of [
			["Settings", /Owner time zone/],
			["This hub", /dytest-desktop-1/],
			["Scheduled", /Scheduled messages/],
			["Review", /Choose an account to review proposals/],
			["Inbox", /^Choose an account$/],
		] as const) {
			await press(label);
			expect(screen.getAllByText(shown).length).toBeGreaterThan(0);
			expect(screen.getByRole("button", { name: label }).getAttribute("aria-current")).toBe("page");
		}
		expect(window.location.href).toBe(address);
	});

	it("doesn't blame an old hub in the review list", async () => {
		await open(READY);
		await press(ACCOUNT);
		await press("Review");
		expect(operations()).toContain("scheduling");
		expect(screen.getByText("No scheduled sends for this account.")).toBeTruthy();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(document.body.textContent).not.toContain("update your hub");
	});

	it("opens for a hub on another computer, where none runs here", async () => {
		await open(shellState({ mode: "connect", hub: "off", device: "unconfirmed" }));
		expect(inApplication()).toBe(false);
		await change({ device: "confirmed" });
		expect(inApplication()).toBe(true);
		expect(screen.getByRole("button", { name: ACCOUNT })).toBeTruthy();
		await change({ device: "changed" });
		expect(inApplication()).toBe(false);
		expect(document.body.textContent).not.toContain(ACCOUNT);
	});

	it("gets the focus when it takes the place of another screen", async () => {
		await open(shellState({ hub: "ready", device: "unconfirmed" }));
		await change({ device: "confirmed" });
		expect(inApplication()).toBe(true);
		expect(document.activeElement).toBe(screen.getByRole("main", { name: "Workspace" }));
		expect(screen.getAllByRole("main")).toHaveLength(1);
	});

	it("says that the scheduled messages aren't offered and never shows an empty list", async () => {
		answers.getSchedulingNotice = 404;
		answers.pageScheduledSends = 404;
		await open(READY);
		await press("Scheduled");
		expect(screen.getByRole("alert").textContent).toBe(
			"Your hub doesn't show its scheduled messages to this app yet. There may be some all the same.",
		);
		expect(document.body.textContent).not.toContain("No scheduled messages");
		await press("Ask again");
		expect(screen.getByRole("alert")).toBeTruthy();
	});

	it("rereads the shown view with one live update and stays current when it isn't served", async () => {
		answers.pageDevices = 404;
		await open(READY);
		await press("This hub");
		expect(screen.getByRole("alert").textContent).toBe(
			"This hub does not provide this information yet.",
		);
		bridge.streams[0]?.send({ type: "ready", cursor: "DYTEST-1" });
		await settle();
		expect(screen.getByText("Live updates current.")).toBeTruthy();
		answers.pageDevices = devicePage([device(5)]);
		const before = operations().length;
		bridge.streams[0]?.send({
			type: "event",
			cursor: "DYTEST-2",
			kind: "account.changed",
			ids: [mailbox.id],
		});
		await settle();
		expect([...operations().slice(before)].sort()).toEqual([
			"getOwnerSettings",
			"pageAccounts",
			"pageDevices",
			"status",
		]);
		expect(screen.getByRole("heading", { name: "dytest-desktop-5" })).toBeTruthy();
		expect(screen.getByText("Live updates current.")).toBeTruthy();
	});

	it("keeps a typed reply and its cursor while the hub here starts again", async () => {
		// Live updates mustn't connect again by themselves here.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		await open(READY);
		await writeReply("DYTEST typed");
		const typed = field();
		expect(typed?.value).toBe("DYTEST typed");
		for (const hub of ["waiting", "starting", "opening"] as const) {
			bridge.streams.at(-1)?.end();
			await change({ hub });
			expect(inApplication()).toBe(false);
			expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
		}
		const streams = bridge.streams.length;
		await change({ hub: "ready" });
		expect(inApplication()).toBe(true);
		expect(field()).toBe(typed);
		expect(typed?.value).toBe("DYTEST typed");
		expect(document.activeElement).toBe(typed);
		expect(bridge.streams).toHaveLength(streams + 1);
	});

	it("keeps it through a hub that gave up, until the owner starts that again", async () => {
		await open(READY);
		await writeReply("DYTEST typed");
		await change({ hub: "failed", code: "HUB_ENDED_TOO_OFTEN" });
		shell.now = shellState({ hub: "starting", device: "confirmed" });
		await press("Try again");
		expect(title()).toBe("Starting your hub");
		await change({ hub: "ready" });
		expect(field()?.value).toBe("DYTEST typed");
	});

	it("shows text that isn't saved while no hub starts, so that it can be copied", async () => {
		await open(READY);
		await writeReply("DYTEST typed");
		const shown = () =>
			screen.queryByLabelText<HTMLTextAreaElement>("Your unsaved text for Re: DYTEST subject 71");
		await change({ hub: "waiting" });
		expect(shown()).toBeNull();
		await change({ hub: "failed", code: "APP_FILES_CHANGED" });
		expect(shown()).toMatchObject({ value: "DYTEST typed", readOnly: true });
		await change({ hub: "ready", code: null });
		expect(shown()).toBeNull();
		expect(field()?.value).toBe("DYTEST typed");
		await change({ hub: "failed", code: "HUB_UNAVAILABLE" });
		expect(shown()?.value).toBe("DYTEST typed");
		await change({ hub: "ready", device: "changed" });
		expect(shown()).toBeNull();
		await change({ hub: "failed", device: "confirmed" });
		expect(shown()).toBeNull();
	});

	it("shows the inbox once a hub that never answered has started again", async () => {
		const { answer } = bridge;
		bridge.answer = failWith("HUB_UNREACHABLE");
		await open(READY);
		const lost = () => screen.queryByRole("heading", { name: "No connection to your hub" });
		expect(lost()).toBeTruthy();
		bridge.streams.at(-1)?.end();
		await change({ hub: "waiting" });
		bridge.answer = answer;
		await change({ hub: "ready" });
		bridge.streams.at(-1)?.send({ type: "ready", cursor: "DYTEST-1" });
		await settle();
		expect(lost()).toBeNull();
		expect(notice()).toBe("");
		expect(screen.getByRole("button", { name: ACCOUNT })).toBeTruthy();
	});

	it.each([
		{ device: "unconfirmed" },
		{ device: "none" },
		{ device: "changed" },
		{ device: "locked", code: "HUB_FORGET_UNFINISHED" },
		{ mode: "connect", hub: "off" },
		{ mode: null, hub: "off", device: "none" },
	] satisfies readonly Partial<ShellState>[])(
		"ends with everything typed once this isn't the same hub's computer: %j",
		async (changes) => {
			await open(READY);
			await writeReply("DYTEST typed");
			const [stream] = bridge.streams;
			await change({ hub: "waiting" });
			expect(stream?.signal.aborted).toBe(false);
			await change(changes);
			expect(stream?.signal.aborted).toBe(true);
			expect(field()).toBeNull();
			expect(document.body.textContent).not.toContain("DYTEST");
			await change({ ...READY });
			expect(inApplication()).toBe(true);
			expect(field()).toBeNull();
			expect(screen.getByText("Choose an account")).toBeTruthy();
		},
	);

	it("ends its requests when this computer is removed and starts anew later", async () => {
		await open(READY);
		await press("This hub");
		const held = Promise.withResolvers<never>();
		bridge.answer = () => held.promise;
		await press("Refresh");
		const old = [...bridge.calls];
		await change({ device: "changed" });
		expect(inApplication()).toBe(false);
		expect(title()).toBe("This computer doesn't belong to its hub any more");
		expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
		expect(document.body.textContent).not.toMatch(/dytest-desktop|dytestEmail/);
		expect(old.at(-1)?.signal.aborted).toBe(true);
		expect(bridge.streams.every(({ signal }) => signal.aborted)).toBe(true);
		held.reject(new Error("DYTEST late native failure"));
		await settle();
		expect(operations()).toHaveLength(old.length);
		bridge.answer = ({ operation }) => reply(answers[operation]);
		await change({ device: "confirmed" });
		expect(screen.getByRole("button", { name: "Inbox" }).getAttribute("aria-current")).toBe("page");
		expect(bridge.closes).toBe(0);
	});

	it("leaves nothing of the old hub after a switch or a reset", async () => {
		await open(READY);
		const stream = bridge.streams[0];
		answers.pageAccounts = {
			accounts: [
				{ account: { ...mailbox, alias: "other-hub" }, generation: 1, signInNeeded: null },
			],
			nextId: null,
		};
		await change({ mode: "connect" });
		expect(stream?.signal.aborted).toBe(true);
		expect(screen.queryByRole("button", { name: ACCOUNT })).toBeNull();
		expect(screen.getByRole("button", { name: "other-hubEmail" })).toBeTruthy();
		await change({ mode: null, hub: "off", device: "none" });
		expect(document.body.textContent).not.toContain("other-hub");
		expect(screen.getAllByRole<HTMLInputElement>("radio").some(({ checked }) => checked)).toBe(
			false,
		);
		expect(root.children).toHaveLength(1);
	});

	it("asks the app about the hub when a request or the event stream fails", async () => {
		await open(READY);
		expect(shell.asked).toEqual(["state"]);
		shell.now = shellState({ hub: "waiting" });
		bridge.streams[0]?.end();
		await settle();
		expect(shell.asked).toEqual(["state", "state"]);
		expect(title()).toBe("Your hub starts again shortly");
		await change({ hub: "ready", device: "confirmed" });
		answers.status = undefined;
		shell.now = shellState({ hub: "failed", code: "START_FAILED" });
		await press("This hub");
		expect(title()).toBe("Your hub didn't start");
	});

	it("says above itself why no question reaches the hub, until one does", async () => {
		await open(READY);
		expect(notice()).toBe("");
		const { answer } = bridge;
		bridge.answer = failWith("HUB_UNREACHABLE");
		await press("This hub");
		expect(notice()).toMatch(/^Your hub didn't answer.*Code: HUB_UNREACHABLE$/);
		expect(inApplication()).toBe(true);
		bridge.answer = answer;
		await press("Try again");
		expect(notice()).toBe("");
		bridge.answer = failWith("HUB_NOT_OPEN");
		await press("Refresh");
		expect(notice()).toMatch(/isn't connected to your hub.*Code: HUB_NOT_OPEN$/);
		await change({ hub: "waiting" });
		expect(notice()).toBeUndefined();
		bridge.answer = answer;
		await change({ hub: "ready" });
		expect(notice()).toBe("");
	});

	it("offers to forget a hub on another computer, only while it doesn't answer", async () => {
		await open(shellState({ mode: "connect", hub: "off", device: "confirmed" }));
		const leave = () => screen.queryByRole("button", { name: "Forget this hub" });
		expect(leave()).toBeNull();
		const { answer } = bridge;
		bridge.answer = failWith("HUB_UNREACHABLE");
		await press("This hub");
		expect(screen.getByText(/^If that hub is gone or has a new address/)).toBeTruthy();
		await press("Forget this hub");
		expect(shell.asked).toContain("forget");
		expect(screen.getByText("The window that asks you first is open. Go on there.")).toBeTruthy();
		expect(inApplication()).toBe(true);
		bridge.answer = answer;
		await press("Try again");
		expect(leave()).toBeNull();
	});

	it("never offers that on the computer with the hub", async () => {
		await open(READY);
		bridge.answer = failWith("HUB_UNREACHABLE");
		await press("This hub");
		expect(notice()).toMatch(/Code: HUB_UNREACHABLE$/);
		expect(screen.queryByRole("button", { name: "Forget this hub" })).toBeNull();
	});

	it("connects live updates again by itself once a lost hub answers", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		async function wait(ms: number): Promise<void> {
			await act(async () => {
				vi.advanceTimersByTime(ms);
			});
			await settle();
		}
		await open(shellState({ mode: "connect", hub: "off", device: "confirmed" }));
		// Each of these streams worked. The application stays open, so their number only grows.
		for (const pause of [250, 500, 1000, 2000, 4000, 8000, 8000, 0]) {
			bridge.streams.at(-1)?.send({ type: "ready", cursor: "DYTEST-1" });
			await settle();
			bridge.streams.at(-1)?.end();
			await settle();
			await wait(pause);
		}
		expect(screen.getByText("Live update connection unavailable.")).toBeTruthy();
		const { answer } = bridge;
		bridge.answer = failWith("HUB_UNREACHABLE");
		await wait(6_250);
		expect(notice()).toMatch(/Code: HUB_UNREACHABLE$/);
		expect(bridge.streams).toHaveLength(8);
		bridge.answer = answer;
		await wait(30_000);
		expect(notice()).toBe("");
		expect(bridge.streams).toHaveLength(9);
		bridge.streams.at(-1)?.send({ type: "ready", cursor: "DYTEST-2" });
		await settle();
		expect(screen.getByText("Live updates current.")).toBeTruthy();
		const asked = operations().length;
		await wait(60_000);
		expect(operations()).toHaveLength(asked);
	});

	it("shows its own notice when no request reaches the hub although it runs", async () => {
		answers = {};
		await open(READY);
		expect(screen.getByRole("heading", { name: "No connection to your hub" })).toBeTruthy();
		expect(notice()).toMatch(/^DraftYak couldn't ask your hub[.] Try again[.]/);
		expect(document.body.textContent).not.toMatch(/DYTEST|Code:/);
	});

	it("opens without a bridge and says that it can't ask the hub", async () => {
		shell = fakeShell(READY);
		page = createDesktopPage(root, { shell, bridge: null });
		await settle();
		expect(inApplication()).toBe(true);
		expect(notice()).toMatch(/couldn't ask your hub/);
	});
});

describe("closing the page", () => {
	it("ends the application, the bridge and every question once", async () => {
		await open(READY);
		const held = Promise.withResolvers<never>();
		bridge.answer = () => held.promise;
		await press("This hub");
		const asked = operations().length;
		const closing = page?.close();
		expect(page?.close()).toBe(closing);
		expect(root.childElementCount).toBe(0);
		await settle();
		// The native side may still work on the last request; the bridge waits for it.
		expect(bridge.closes).toBe(0);
		held.reject(new Error("DYTEST late"));
		await act(async () => closing);
		expect(bridge.closes).toBe(1);
		shell.announce();
		await settle();
		expect(shell.asked).toEqual(["state"]);
		expect(operations()).toHaveLength(asked);
		expect(shell.watching).toBe(0);
	});

	it("reports a bridge that couldn't be closed without its reason", async () => {
		await open(shellState());
		bridge.close = () => Promise.reject(new Error("DYTEST private"));
		const closing = page?.close();
		page = undefined;
		await expect(closing).rejects.toThrow("Desktop page cleanup failed");
	});
});
