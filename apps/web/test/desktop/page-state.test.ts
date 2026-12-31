import { describe, expect, it } from "vitest";
import type {
	ShellDevice,
	ShellHub,
	ShellMode,
	ShellState,
} from "../../src/desktop/desktop-bridge.ts";
import {
	FIRST_PAGE,
	isSettled,
	mayChooseAgain,
	nextPage,
	type PageEvent,
	type PageScreen,
	type PageState,
	screenOf,
} from "../../src/desktop/page-state.ts";
import { statusText } from "../../src/desktop/page-text.ts";

const HUBS: readonly ShellHub[] = ["off", "starting", "opening", "ready", "waiting", "failed"];
const DEVICES: readonly ShellDevice[] = ["none", "unconfirmed", "confirmed", "locked", "changed"];
const shell = (
	mode: ShellMode | null,
	hub: ShellHub = "off",
	device: ShellDevice = "none",
	code: string | null = null,
): ShellState => ({ mode, hub, code, device });
const read = (state: ShellState, call = 1, page: PageState = FIRST_PAGE): PageState =>
	nextPage(page, { type: "answered", call, shell: state });
const play = (...events: readonly PageEvent[]): PageState => events.reduce(nextPage, FIRST_PAGE);

/** Rows are what the hub does, columns what this computer is to it, in the order above. */
const SCREENS: Readonly<Record<ShellMode, Readonly<Record<ShellHub, readonly PageScreen[]>>>> = {
	hub: {
		off: ["off", "off", "off", "locked", "changed"],
		starting: ["starting", "starting", "starting", "locked", "changed"],
		opening: ["opening", "opening", "opening", "locked", "changed"],
		ready: ["apart", "setup", "application", "locked", "changed"],
		waiting: ["waiting", "waiting", "waiting", "locked", "changed"],
		failed: ["failed", "failed", "failed", "locked", "failed"],
	},
	connect: {
		off: ["pairing", "pairing", "application", "locked", "changed"],
		starting: ["starting", "starting", "starting", "locked", "changed"],
		opening: ["opening", "opening", "opening", "locked", "changed"],
		ready: ["pairing", "pairing", "application", "locked", "changed"],
		waiting: ["waiting", "waiting", "waiting", "locked", "changed"],
		failed: ["failed", "failed", "failed", "locked", "changed"],
	},
};
const states = (["hub", "connect"] as const).flatMap((mode) =>
	HUBS.flatMap((hub) =>
		DEVICES.map((device, column) => ({
			state: shell(mode, hub, device),
			screen: SCREENS[mode][hub][column] as PageScreen,
		})),
	),
);

describe("what the page shows", () => {
	it("waits for the first answer and says when none comes", () => {
		expect(screenOf(FIRST_PAGE)).toBe("reading");
		const page = play({ type: "unanswered", call: 1 });
		expect(screenOf(page)).toBe("unreadable");
		expect(isSettled(page)).toBe(false);
		expect(screenOf(read(shell("hub", "starting"), 2, page))).toBe("starting");
	});

	it("asks where the hub runs before anything else", () => {
		for (const hub of HUBS)
			for (const device of DEVICES) expect(screenOf(read(shell(null, hub, device)))).toBe("choose");
	});

	it.each(states)("shows $screen for $state.mode, $state.hub, $state.device", (each) => {
		expect(screenOf(read(each.state))).toBe(each.screen);
	});

	it.each(["hub", "connect"] as const)(
		"tells a failed hub from keys that can't be used in the mode %s",
		(mode) => {
			const shown = (hub: ShellHub, device: ShellDevice, code: string | null) =>
				screenOf(read(shell(mode, hub, device, code)));
			for (const code of [
				"DATA_DIR_LOCKED",
				"HUB_MASTER_KEY_MISSING",
				"HUB_STORE_UNAVAILABLE",
				"RECOVERY_CODE_REFUSED",
			]) {
				expect(shown("failed", "locked", code)).toBe("failed");
			}
			for (const code of [null, "STORE_UNAVAILABLE", "STORE_CORRUPT", "HUB_FORGET_UNFINISHED"])
				expect(shown("failed", "locked", code)).toBe("locked");
			expect(shown("waiting", "locked", "DATA_DIR_LOCKED")).toBe("locked");
		},
	);

	it("tells a removed computer that the hub here failed, whatever the reason", () => {
		for (const code of ["DATA_DIR_LOCKED", "HUB_ENDED_TOO_OFTEN", "STORE_UNAVAILABLE"]) {
			expect(screenOf(read(shell("hub", "failed", "changed", code)))).toBe("failed");
			expect(screenOf(read(shell("connect", "failed", "changed", code)))).toBe("changed");
		}
	});

	it("goes from every state straight to every other one", () => {
		for (const from of states)
			for (const to of states) {
				const page = read(to.state, 2, read(from.state));
				expect(screenOf(page)).toBe(to.screen);
				expect(page.shell).toEqual(to.state);
			}
	});

	it("rests only where nothing changes by itself", () => {
		const settled = new Set(
			states.filter(({ state }) => isSettled(read(state))).map(({ screen }) => screen),
		);
		expect([...settled].sort()).toEqual(["apart", "application", "failed"]);
		expect(isSettled(read(shell(null)))).toBe(true);
		const ready = read(shell("hub", "ready", "confirmed"));
		expect(isSettled(nextPage(ready, { type: "unanswered", call: 2 }))).toBe(false);
	});

	it("has words for every screen that brings none of its own", () => {
		for (const { state, screen } of states) {
			const text = statusText(read(state));
			if (screen === "application") expect(text).toBeNull();
			else {
				expect(text?.title).toMatch(/\S/);
				expect(text?.paragraphs.length).toBeGreaterThan(0);
			}
		}
		expect(statusText(read(shell(null)))).toBeNull();
		expect(statusText(FIRST_PAGE)?.title).toBe("Opening DraftYak");
	});

	it("calls the check of the database neither an error nor finished", () => {
		const text = statusText(read(shell("hub", "opening")));
		expect(text?.problem).toBeUndefined();
		expect(text?.actions).toBeUndefined();
		expect(text?.paragraphs.join(" ")).toMatch(/several minutes.*Nothing is wrong/);
	});

	it.each([
		[shell("hub", "failed", "none", "DATA_DIR_LOCKED"), /didn't start/, ["retry"]],
		[shell("hub", "failed", "confirmed", "HUB_IDENTITY_MISMATCH"), /start/, ["retry", "forget"]],
		[shell("hub", "failed", "changed", "HUB_ENDED_TOO_OFTEN"), /didn't start/, ["retry"]],
		[shell("hub", "failed", "none", "RECOVERY_CODE_REFUSED"), /start/, ["openSetup", "retry"]],
		[shell("hub", "failed", "none", "STORE_UNAVAILABLE"), /start/, ["retry", "openSetup"]],
		[shell("hub", "failed", "none", "HUB_STORE_UNAVAILABLE"), /start/, ["retry"]],
		[shell("hub", "failed", "none", "STORE_WRITE_FAILED"), /start/, ["retry", "openSetup"]],
		[shell("connect", "failed", "none", "STORE_UNAVAILABLE"), /can't be reached/, ["retry"]],
		[shell("connect", "off", "locked", "STORE_UNAVAILABLE"), /is locked/, ["retry", "forget"]],
		[shell("connect", "off", "locked", "STORE_CORRUPT"), /keys can't be used/, ["forget"]],
		[shell("hub", "ready", "locked", "HUB_FORGET_UNFINISHED"), /isn't finished/, ["forget"]],
		[shell("hub", "ready", "changed"), /doesn't belong to its hub/, ["forget"]],
		[shell("connect", "off", "changed"), /doesn't belong to that hub/, ["forget"]],
		[shell("hub", "ready", "none"), /isn't connected to its hub/, ["forget"]],
		[shell("hub", "ready", "unconfirmed"), /Set your PIN/, ["openSetup", "forget"]],
		[shell("connect", "off", "none"), /Connect to your hub/, ["openPairing"]],
		[shell("connect", "off", "unconfirmed"), /has to confirm/, ["openPairing", "forget"]],
		[shell("hub", "off", "confirmed"), /isn't running/, ["retry"]],
	])("offers for %j what helps there", (state, title, commands) => {
		const text = statusText(read(state));
		expect(text?.title).toMatch(title);
		expect(text?.actions?.map(({ command }) => command)).toEqual(commands);
	});
});

describe("answers and commands", () => {
	it("drops the late answer of an older state", () => {
		const page = play(
			{ type: "answered", call: 1, shell: shell("hub", "failed") },
			{ type: "started", call: 3, command: "retry" },
			{ type: "answered", call: 3, shell: shell("hub", "starting") },
		);
		expect(read(shell("hub", "failed"), 2, page)).toBe(page);
		expect(nextPage(page, { type: "unanswered", call: 2 })).toBe(page);
	});

	it("keeps the newer state when a command is answered after it", () => {
		const page = play(
			{ type: "answered", call: 1, shell: shell("hub", "ready", "none") },
			{ type: "started", call: 2, command: "openSetup" },
			{ type: "answered", call: 3, shell: shell("hub", "ready", "confirmed") },
			{ type: "answered", call: 2, shell: shell("hub", "ready", "none") },
		);
		expect(screenOf(page)).toBe("application");
		expect(page).toMatchObject({ asOf: 3, running: null });
	});

	it("runs one command at a time", () => {
		const page = play(
			{ type: "answered", call: 1, shell: shell("hub", "failed") },
			{ type: "started", call: 2, command: "retry" },
		);
		expect(nextPage(page, { type: "started", call: 3, command: "retry" })).toBe(page);
		expect(nextPage(page, { type: "refused", call: 9, code: "SHELL_UNAVAILABLE" })).toBe(page);
	});

	it("keeps the code of a refusal until the next try or the next screen", () => {
		const refused = play(
			{ type: "answered", call: 1, shell: shell("hub", "failed") },
			{ type: "started", call: 2, command: "retry" },
			{ type: "refused", call: 2, code: "SHELL_UNAVAILABLE" },
		);
		expect(refused).toMatchObject({
			running: null,
			outcome: { command: "retry", refusal: "SHELL_UNAVAILABLE" },
		});
		expect(read(shell("hub", "failed"), 3, refused).outcome).toEqual(refused.outcome);
		expect(read(shell("hub", "starting"), 3, refused).outcome).toBeNull();
		expect(nextPage(refused, { type: "started", call: 3, command: "retry" }).outcome).toBeNull();
	});

	it("says that a window is open only on the screen that opened it", () => {
		const opened = play(
			{ type: "answered", call: 1, shell: shell("hub", "ready", "unconfirmed") },
			{ type: "started", call: 2, command: "openSetup" },
			{ type: "answered", call: 2, shell: shell("hub", "ready", "unconfirmed") },
		);
		expect(opened.outcome).toEqual({ command: "openSetup", refusal: null });
		expect(read(shell("hub", "ready", "unconfirmed"), 3, opened).outcome).toEqual(opened.outcome);
		expect(read(shell("hub", "ready", "confirmed"), 3, opened).outcome).toBeNull();
	});

	it("keeps the same state object when an answer says nothing new", () => {
		const page = read(shell("hub", "opening"));
		expect(read(shell("hub", "opening"), 2, page).shell).toBe(page.shell);
	});

	it("offers another choice only while no hub runs and none knows this computer", () => {
		expect(
			states.filter(({ state }) => mayChooseAgain(read(state))).map(({ state }) => state),
		).toEqual([shell("hub"), shell("hub", "failed"), shell("connect"), shell("connect", "failed")]);
		expect(mayChooseAgain(FIRST_PAGE)).toBe(false);
		expect(mayChooseAgain(read(shell(null)))).toBe(false);
		const running = read(shell("connect"));
		const choosing = nextPage(running, { type: "choose-again" });
		expect(screenOf(choosing)).toBe("choose");
		expect(mayChooseAgain(choosing)).toBe(false);
		expect(screenOf(read(shell("connect"), 2, choosing))).toBe("choose");
		expect(screenOf(read(shell("hub", "ready", "confirmed"), 2, choosing))).toBe("application");
		expect(screenOf(read(shell("hub", "starting"), 2, choosing))).toBe("starting");
		expect(screenOf(read(shell("hub"), 2, choosing))).toBe("off");
		const chosen = nextPage(
			nextPage(choosing, { type: "started", call: 2, command: "selectMode" }),
			{ type: "answered", call: 2, shell: shell("connect") },
		);
		expect(screenOf(chosen)).toBe("pairing");
		const busy = nextPage(running, { type: "started", call: 2, command: "openPairing" });
		expect(nextPage(busy, { type: "choose-again" })).toBe(busy);
	});
});
