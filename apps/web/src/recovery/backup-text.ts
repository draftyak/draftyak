import { knownCallFailure } from "../desktop/call-failures.ts";
import { type Reasons, wordsByCode } from "../desktop/shell-failures.ts";
import { refusalText } from "../desktop/shell-refusals.ts";

/** What the native app can say about a backup beside its general reasons. */
const REASONS: Reasons = [
	[
		["BACKUP_SAVED"],
		"The backup is saved. Only your recovery code opens it, so keep that code in another place.",
	],
	[["BACKUP_STOPPED"], "The backup was stopped, and nothing was saved."],
	[
		["BACKUP_NO_PLACE"],
		"You chose no place, so nothing is saved yet. Your hub keeps the backup for an hour.",
	],
	[
		["BACKUP_NO_DIALOG"],
		"The window for choosing a place couldn't be shown, so nothing is saved yet. Your hub keeps the backup for an hour.",
	],
	[
		["BACKUP_NAME_TAKEN"],
		"There is a file with that name already, and DraftYak doesn't replace it, so nothing was saved. The backup needs another name.",
	],
	[
		["BACKUP_NO_SPACE"],
		"The disk is full, so nothing was saved. Make room or take another disk, then back up again.",
	],
	[
		["BACKUP_NOT_WRITABLE"],
		"DraftYak can't write a file there, so nothing was saved. The backup needs another folder.",
	],
	[
		["BACKUP_NOT_MADE"],
		"Your hub couldn't make the backup, so nothing was saved. Check that its disk isn't full, then back up again.",
	],
	[
		["BACKUP_GONE"],
		"Your hub doesn't have the backup any more, so nothing was saved. It keeps one for an hour only. Back up again.",
	],
	[
		["BACKUP_FORBIDDEN"],
		"Your hub doesn't let this computer have the backup any more, so nothing was saved.",
	],
	[
		["BACKUP_DAMAGED"],
		"What arrived isn't the backup that your hub made, so nothing was saved. Back up again.",
	],
	[
		["BACKUP_HUB_SILENT"],
		"Your hub didn't answer for an hour, so nothing was saved. Check that it is on, then back up again.",
	],
	[["BACKUP_BUSY"], "A backup is already on its way."],
	[["BACKUP_NOT_WAITING"], "That backup doesn't wait for a place any more."],
	[
		["UNAVAILABLE"],
		"Your hub can't begin a backup now. It may still be busy with another one, or it has no recovery code yet, without which nobody could open a backup.",
	],
	[
		["DEVICE_CAPABILITY_MISSING", "DEVICE_NOT_CONFIRMED"],
		"Your hub doesn't let this computer make a backup. Use a device that may change hub settings.",
	],
];
const BY_CODE = wordsByCode(REASONS);
/** What the owner did or wanted. The rest went wrong. */
const NO_PROBLEM: ReadonlySet<string> = new Set([
	"BACKUP_NO_PLACE",
	"BACKUP_SAVED",
	"BACKUP_STOPPED",
]);

export function backupText(code: string): string {
	return BY_CODE.get(code) ?? knownCallFailure(code) ?? refusalText(code);
}

export function isProblem(code: string): boolean {
	return !NO_PROBLEM.has(code);
}
