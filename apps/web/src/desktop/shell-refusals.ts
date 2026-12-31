import { DesktopShellError } from "./desktop-bridge.ts";
import { FROM_BACKUP, knownFailure, type Reasons, wordsByCode } from "./shell-failures.ts";

/** Why the native app didn't do what the owner asked for, where no failure of the hub is behind it. */
const REASONS: Reasons = [
	[
		["PANEL_BUSY"],
		"DraftYak's other window is still busy with something else. Finish or close that there, then try again.",
	],
	[
		["APPROVAL_WINDOW_UNAVAILABLE", "HUB_FORGET_WINDOW_UNAVAILABLE"],
		"The window couldn't be opened. Try again. If it keeps happening, quit DraftYak and open it again.",
	],
	[
		["HUB_FORGET_UNAVAILABLE", "HUB_NOT_OPEN", "PAIR_UNAVAILABLE", "SETUP_HUB_NOT_READY"],
		"DraftYak isn't ready for this yet. Wait a moment, then try again.",
	],
	[["HUB_ENDING"], "DraftYak is closing and starts nothing new. Open it again to go on."],
	[["HUB_NOT_STARTED"], "DraftYak doesn't know yet where your hub runs. Choose that first."],
	[
		["SETUP_NOT_HERE"],
		"Your hub doesn't run on this computer, so there is nothing to set up here.",
	],
	[
		["HUB_NOT_PAIRED"],
		"This computer isn't connected to a hub at the moment, so that window has nothing to show.",
	],
	[
		["HUB_ALREADY_PAIRED"],
		"This computer is connected to a hub already. It connects to another one only after it has forgotten that hub.",
	],
	[["PAIR_HUB_MODE"], "A hub runs on this computer, so it doesn't connect to another one."],
	[
		["RESTORE_NOT_HERE"],
		"A hub runs on this computer already, or this computer is connected to one. A hub from a backup comes only to a computer without one.",
	],
	[
		["RESTORE_FOLDER_NOT_EMPTY"],
		`This computer already has the files of a hub, and a backup never replaces them. Nothing was changed. To go on with that hub, choose "On this computer". ${FROM_BACKUP}`,
	],
	[
		["STORE_UNAVAILABLE", "STORE_WRITE_FAILED"],
		"This computer's password store didn't answer. Unlock it, then try again.",
	],
	[
		[
			"STORE_ALREADY_EXISTS",
			"STORE_CORRUPT",
			"STORE_INVALID_INPUT",
			"STORE_INVALID_KEY",
			"STORE_MISSING",
		],
		"What DraftYak keeps in this computer's password store is damaged or incomplete. Nothing was deleted. Quit DraftYak and open it again: it then says what helps.",
	],
	[
		["HUB_MODE_FIXED"],
		"DraftYak is already at work with your earlier choice. It takes another one only while no hub runs here and none knows this computer. Wait a moment, then try again.",
	],
	[
		["HUB_MODE_UNAVAILABLE"],
		"DraftYak can't use the file that keeps where your hub runs. Check that the disk isn't full and that you may write to your own user folder, then try again.",
	],
	[
		["HUB_MODE_DAMAGED"],
		"The file that keeps where your hub runs is damaged. Your hub and your mail are as they were. Let DraftYak remove that file in a window of its own, then choose again here.",
	],
	[
		["HUB_MODE_NEWER"],
		"A newer DraftYak saved where your hub runs, and this one can't read it. Update DraftYak, then open it again.",
	],
	[
		["FORBIDDEN"],
		"Your hub doesn't let this computer do that. If it was removed from your hub, DraftYak says so in a moment.",
	],
	[["UNAVAILABLE"], "Your hub can't do this right now. Wait a moment, then try again."],
	[
		["SHELL_TIMED_OUT"],
		"DraftYak didn't answer in time. It may still be at work: wait a moment, then try again.",
	],
	[
		[
			"SHELL_FORBIDDEN",
			"SHELL_MODE_NOT_SAVED",
			"SHELL_STATE_INVALID",
			"SHELL_UNAVAILABLE",
			"WORK_UNAVAILABLE",
		],
		"A part of DraftYak doesn't do its work. Quit DraftYak and open it again. If it keeps happening, install it again.",
	],
];

const BY_CODE = wordsByCode(REASONS);

export function refusalCode(error: unknown): string {
	return error instanceof DesktopShellError ? error.code : "SHELL_UNAVAILABLE";
}

export function refusalText(code: string): string {
	return BY_CODE.get(code) ?? knownFailure(code) ?? "That didn't work. Try again.";
}
