import type { ShellMode } from "./desktop-bridge.ts";
import { type PageScreen, type PageState, type ShellCommand, screenOf } from "./page-state.ts";
import { failureText, forgettingHelps, setupHelps } from "./shell-failures.ts";

export type StatusCommand = Exclude<ShellCommand, "selectMode">;

export interface StatusAction {
	readonly command: StatusCommand;
	readonly label: string;
	/** What is said while the command runs, and once the native app has done it. */
	readonly running: string;
	readonly done: string;
}

export interface StatusText {
	readonly title: string;
	readonly paragraphs: readonly string[];
	/** Something needs the owner; without it the screen only reports progress. */
	readonly problem?: true;
	/** What the owner can do here, the likeliest help first. */
	readonly actions?: readonly StatusAction[];
}

type StatusScreen = Exclude<PageScreen, "choose" | "application" | "failed" | "locked">;
type Text = StatusText | Readonly<Record<ShellMode, StatusText>>;

const retry = (label: string): StatusAction => ({
	command: "retry",
	label,
	running: "Trying again.",
	done: "DraftYak tried again.",
});
const openWindow = (command: StatusCommand, label: string, name: string): StatusAction => ({
	command,
	label,
	running: `Opening the ${name}.`,
	done: `The ${name} is open. Go on there.`,
});
const TRY_AGAIN = retry("Try again");
const PAIRING = openWindow("openPairing", "Open the connection window", "connection window");
const FORGET = openWindow("forget", "Forget the old hub", "window that asks you first");
const seeHelp = (command: StatusCommand): StatusAction =>
	openWindow(command, "See what helps", "window that helps");
/** For a damaged file with the last choice, which only a window of the app itself removes. */
export const CHOICE_HELP: readonly StatusAction[] = [seeHelp("openSetup")];
/** For a hub on another computer that doesn't answer: nobody here can tell whether it is gone. */
export const LEAVE_HUB: readonly StatusAction[] = [
	openWindow("forget", "Forget this hub", "window that asks you first"),
];
export const RESTORE: StatusAction = openWindow(
	"openRestore",
	"Bring your hub back from a backup",
	"window for your backup",
);
const UNLOCK_STORE = "If this computer asks for its password store, unlock it there first.";
const OWN_WINDOW =
	"It opens in a window of its own that only the DraftYak app can show. This page never sees what you enter there.";

const TEXTS: Readonly<Record<StatusScreen, Text>> = {
	reading: { title: "Opening DraftYak", paragraphs: ["One moment."] },
	unreadable: {
		title: "DraftYak doesn't answer",
		paragraphs: [
			"This window got no answer from the app that it belongs to. It keeps asking. If this stays, quit DraftYak and open it again.",
		],
		problem: true,
	},
	off: {
		title: "Your hub isn't running",
		paragraphs: [
			"Your hub runs on this computer. Without it you can't read or send anything here.",
			"If it doesn't start, quit DraftYak and open it again.",
		],
		problem: true,
		actions: [retry("Start the hub")],
	},
	starting: {
		hub: {
			title: "Starting your hub",
			paragraphs: [`This usually takes a few seconds. ${UNLOCK_STORE}`],
		},
		connect: {
			title: "Reading this computer's keys",
			paragraphs: [
				`They show your hub which computer this is. This usually takes a few seconds. ${UNLOCK_STORE}`,
			],
		},
	},
	opening: {
		title: "Your hub is checking its database",
		paragraphs: [
			"It makes sure that nothing in it is damaged before it opens. With a full inbox this can take several minutes.",
			"Nothing is wrong, and there is nothing for you to do.",
		],
	},
	waiting: {
		hub: {
			title: "Your hub starts again shortly",
			paragraphs: ["It stopped, and DraftYak starts it again by itself after a short wait."],
		},
		connect: {
			title: "Reconnecting to your hub",
			paragraphs: [
				"The connection ended, and DraftYak tries it again by itself after a short wait. The computer with your hub has to be on.",
			],
		},
	},
	setup: {
		title: "Set your PIN",
		paragraphs: [
			"Your hub is running. What is left is your PIN: nothing goes out before you approve it, and you approve with the PIN. Until it is set, you see nothing here.",
			OWN_WINDOW,
		],
		actions: [
			openWindow("openSetup", "Open the PIN window", "PIN window"),
			openWindow("forget", "Use a hub on another computer", "window that asks you first"),
		],
	},
	apart: {
		title: "This computer isn't connected to its hub",
		paragraphs: [
			"Your hub runs here for your other devices, but this computer isn't one of them. So this window shows nothing from it.",
			"Go on with another device that your hub trusts. A window of its own says what else you can do here.",
		],
		problem: true,
		actions: [seeHelp("forget")],
	},
	pairing: {
		title: "Connect to your hub",
		paragraphs: [
			"Your hub runs on another computer. Connect this one to it, so that you can read your messages and approve replies here.",
			OWN_WINDOW,
		],
		actions: [PAIRING],
	},
	changed: {
		hub: {
			title: "This computer doesn't belong to its hub any more",
			paragraphs: [
				"Either it was removed from your hub, or the hub's data here was replaced. The hub goes on for your other devices, but this window shows nothing from it.",
				"Go on with another device that your hub trusts. A window of its own says what else you can do here. Nothing is forgotten before you agree there.",
			],
			problem: true,
			actions: [seeHelp("forget")],
		},
		connect: {
			title: "This computer doesn't belong to that hub any more",
			paragraphs: [
				"Either it was removed from your hub, or another hub answers than the one this app knows. DraftYak shows nothing from there and sends it nothing.",
				"If you removed it or set your hub up again yourself, let this app forget the old hub. If you didn't, leave this as it is and look at the computer with your hub first.",
				"Forgetting asks you in a window of its own. Nothing is forgotten before you agree there.",
			],
			problem: true,
			actions: [FORGET],
		},
	},
};
const UNCONFIRMED: StatusText = {
	title: "Your hub has to confirm this computer",
	paragraphs: [
		"Your hub knows this computer but doesn't trust it yet. Confirm it on a device that your hub already trusts. The connection window shows what to compare.",
		OWN_WINDOW,
		"If your hub came back from a backup, it can't confirm a computer that was connected before. Let this app forget the old hub, then connect again.",
	],
	actions: [PAIRING, FORGET],
};
const LOCKED: StatusText = {
	title: "This computer's password store is locked",
	paragraphs: [
		"DraftYak keeps its keys there and can't read them now. Unlock it, for example by signing in to this computer again, then try again. Nothing is lost.",
	],
	problem: true,
	actions: [TRY_AGAIN, seeHelp("forget")],
};
const KEYS_UNUSABLE: StatusText = {
	title: "This computer's keys can't be used",
	paragraphs: [
		"They show your hub which computer this is, and they are damaged or incomplete. Trying again doesn't change that.",
		"A window of its own says what helps. Nothing is deleted before you agree there.",
	],
	problem: true,
	actions: [seeHelp("forget")],
};
const LOCKED_BY_CODE: ReadonlyMap<string, StatusText> = new Map([
	["STORE_CORRUPT", KEYS_UNUSABLE],
	["STORE_INVALID_KEY", KEYS_UNUSABLE],
	["STORE_MISSING", KEYS_UNUSABLE],
	[
		"HUB_FORGET_UNFINISHED",
		{
			title: "Forgetting your hub isn't finished",
			paragraphs: [
				"This app began to forget its hub, and one step of that failed. Until it is done, nothing works here.",
			],
			problem: true,
			actions: [openWindow("forget", "Finish forgetting", "window that finishes it")],
		},
	],
]);

/** What helps after a failed start. The setup window only knows a hub on this computer. */
function helpAfter(mode: ShellMode, code: string | null): readonly StatusAction[] {
	if (forgettingHelps(code)) return [TRY_AGAIN, FORGET];
	if (mode !== "hub" || !setupHelps(code)) return [TRY_AGAIN];
	const help = seeHelp("openSetup");
	return code === "RECOVERY_CODE_REFUSED" ? [help, TRY_AGAIN] : [TRY_AGAIN, help];
}

/** The words of one screen before the application, or null for the two that bring their own. */
export function statusText(page: PageState): StatusText | null {
	const screen = screenOf(page);
	const mode = page.shell?.mode ?? "hub";
	const code = page.shell?.code ?? null;
	if (screen === "choose" || screen === "application") return null;
	if (screen === "failed")
		return {
			title: mode === "hub" ? "Your hub didn't start" : "Your hub can't be reached",
			paragraphs: [failureText(code)],
			problem: true,
			actions: helpAfter(mode, code),
		};
	if (screen === "locked") return LOCKED_BY_CODE.get(code ?? "") ?? LOCKED;
	if (screen === "pairing" && page.shell?.device === "unconfirmed") return UNCONFIRMED;
	const text = TEXTS[screen];
	return "title" in text ? text : text[mode];
}
