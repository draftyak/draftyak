import type { DesktopShell, ShellState } from "./desktop-bridge.ts";

export type ShellCommand = Exclude<keyof DesktopShell, "state" | "watch">;

/** What the page shows. The application is one of them; every other is a screen before it. */
export type PageScreen =
	| "reading"
	| "unreadable"
	| "choose"
	| "off"
	| "starting"
	| "opening"
	| "waiting"
	| "failed"
	| "setup"
	| "apart"
	| "pairing"
	| "locked"
	| "changed"
	| "application";

/** Calls to the native app are numbered as they start: a later one answers with a newer state. */
export interface PageState {
	readonly shell: ShellState | null;
	/** The call that `shell` came from. An answer to an earlier one changes nothing any more. */
	readonly asOf: number;
	/** The last question got no answer. What was known before it still stands. */
	readonly unanswered: boolean;
	/** The owner wants to choose again where the hub runs. */
	readonly choosing: boolean;
	readonly running: { readonly call: number; readonly command: ShellCommand } | null;
	/** How the last command of the shown screen ended; a refusal has its code. */
	readonly outcome: { readonly command: ShellCommand; readonly refusal: string | null } | null;
}

export type PageEvent =
	| { readonly type: "started"; readonly call: number; readonly command: ShellCommand }
	| { readonly type: "answered"; readonly call: number; readonly shell: ShellState }
	| { readonly type: "refused"; readonly call: number; readonly code: string }
	| { readonly type: "unanswered"; readonly call: number }
	| { readonly type: "choose-again" };

export const FIRST_PAGE: PageState = Object.freeze({
	shell: null,
	asOf: 0,
	unanswered: false,
	choosing: false,
	running: null,
	outcome: null,
});

/** One code covers both a failed hub and locked keys, and then it is the hub's. */
function isAboutHub(code: string | null): boolean {
	return code !== null && code !== "HUB_FORGET_UNFINISHED" && !code.startsWith("STORE_");
}

export function screenOf({ shell, unanswered, choosing }: PageState): PageScreen {
	if (shell === null) return unanswered ? "unreadable" : "reading";
	const { mode, hub, code, device } = shell;
	if (mode === null || choosing) return "choose";
	// A hub here that failed still needs its owner, also once it has removed this computer.
	if (device === "changed" && !(mode === "hub" && hub === "failed")) return device;
	if (device === "locked" && !(hub === "failed" && isAboutHub(code))) return device;
	// With the hub on another computer none runs here, so "off" is no reason to wait.
	if (hub !== "ready" && !(hub === "off" && mode === "connect")) return hub;
	if (device === "confirmed") return "application";
	if (mode === "connect") return "pairing";
	// A hub without an owner takes its own computer in before it says that it is ready.
	return device === "none" ? "apart" : "setup";
}

/** Nothing changes in these by itself, so the native app is asked when it says so and else rarely. */
export function isSettled(page: PageState): boolean {
	return !page.unanswered && ["choose", "failed", "apart", "application"].includes(screenOf(page));
}

/** The native app takes another choice only while it runs no hub and none knows this computer. */
function isOpenToChoice({ mode, hub, device }: ShellState): boolean {
	return mode !== null && device === "none" && (hub === "off" || hub === "failed");
}

export function mayChooseAgain({ shell, choosing }: PageState): boolean {
	return !choosing && shell !== null && isOpenToChoice(shell);
}

function sameShell(one: ShellState | null, other: ShellState): boolean {
	return (
		one !== null &&
		one.mode === other.mode &&
		one.hub === other.hub &&
		one.code === other.code &&
		one.device === other.device
	);
}

function answered(page: PageState, call: number, shell: ShellState): PageState {
	const command = page.running?.call === call ? page.running.command : null;
	const own: PageState =
		command === null ? page : { ...page, running: null, outcome: { command, refusal: null } };
	if (call < page.asOf) return own;
	const next: PageState = {
		...own,
		shell: sameShell(page.shell, shell) ? page.shell : shell,
		asOf: call,
		unanswered: false,
		// Another mode is the answer to a choice that seemed to have failed.
		choosing:
			page.choosing &&
			command !== "selectMode" &&
			page.shell?.mode === shell.mode &&
			isOpenToChoice(shell),
	};
	return screenOf(next) === screenOf(page) ? next : { ...next, outcome: null };
}

/** The page after one event. An event that changes nothing returns the same page. */
export function nextPage(page: PageState, event: PageEvent): PageState {
	switch (event.type) {
		case "started":
			return page.running === null
				? { ...page, running: { call: event.call, command: event.command }, outcome: null }
				: page;
		case "answered":
			return answered(page, event.call, event.shell);
		case "refused":
			return page.running?.call === event.call
				? {
						...page,
						running: null,
						outcome: { command: page.running.command, refusal: event.code },
					}
				: page;
		case "unanswered":
			return event.call < page.asOf || page.unanswered ? page : { ...page, unanswered: true };
		case "choose-again":
			return page.running === null && mayChooseAgain(page)
				? { ...page, choosing: true, outcome: null }
				: page;
	}
}
