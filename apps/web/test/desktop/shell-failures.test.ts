import { expect, it } from "vitest";
import { failureText, forgettingHelps, setupHelps } from "../../src/desktop/shell-failures.ts";

const GENERAL = failureText(null);

it.each([
	["DATA_DIR_SYNCED", /copies to the cloud/],
	["DATA_DIR_LOCKED", /Another DraftYak/],
	["DATA_DIR_OWNERSHIP", /someone else on this computer/],
	["DATA_DIR_INVALID", /disk isn't full/],
	["DESKTOP_PROFILE_UNAVAILABLE", /disk isn't full/],
	["HUB_FOLDER_NOT_CLEARED", /no new hub was started.*restart this computer/],
	["RESTORE_RUNNING", /coming back from a backup right now/],
	["RESTORE_UNFINISHED", /no hub was started.*restart this computer/],
	["HUB_UNAVAILABLE", /part of DraftYak that runs the hub has stopped/],
	["OPEN_REFUSED", /database couldn't be opened/],
	["HUB_STORE_UNAVAILABLE", /database couldn't be opened/],
	["NATIVE_BINDING_MISSING", /Install DraftYak again/],
	[
		"APP_FILES_CHANGED",
		/being replaced.*opens again by itself, but not while a reply isn't saved.*quit DraftYak and open it again.*install DraftYak again/,
	],
	["SIDECAR_START_FAILED", /security program/],
	["LAUNCH_FLAGS", /environment variable/],
	["HUB_FOLDER_UNREADABLE", /disk isn't full/],
	["HUB_KEY_UNAVAILABLE", /password store is unlocked/],
	["HUB_MASTER_KEY_MISSING", /missing on this computer or doesn't fit/],
	["UNLOCK_REFUSED", /missing on this computer or doesn't fit/],
	["HUB_ENDED_TOO_OFTEN", /started several times/],
	["HUB_PREPARATION_TIMED_OUT", /couldn't connect itself/],
	["PAIR_PAYLOAD_INVALID", /couldn't connect itself/],
	["PAIR_WINDOW_CLOSED", /couldn't connect itself.*Try again/],
	["HUB_PAIRING_NEEDS_RESTART", /Try again: DraftYak then closes, opens again/],
	["HUB_STATE_INCOMPLETE", /database is missing.*copy of the whole folder/],
	[
		"FIRST_RUN_INTERRUPTED",
		/first start.*To start with a new hub, or bring yours back from a backup/,
	],
	["AUDIT_UNAVAILABLE", /log of what was approved.*from a backup/],
	["IDENTITY_ROTATION_UNAVAILABLE", /change of its own key.*from a backup/],
	["RECOVERY_CODE_REFUSED", /doesn't change that.*offers a new hub/],
	["HUB_MAINTENANCE", /backup or a repair/],
	["HUB_UNREACHABLE", /didn't answer/],
	["HUB_IDENTITY_MISMATCH", /isn't the one that this app knows/],
	["HUB_EARLIER_EPOCH", /older backup.*has to forget the hub/],
])("explains %s in plain words", (code, words) => {
	const text = failureText(code);
	expect(text).toMatch(words);
	expect(text).not.toContain(code);
});

it("advises a backup only with the way that makes room for it", () => {
	for (const code of [
		"HUB_MASTER_KEY_DAMAGED",
		"HUB_MASTER_KEY_MISSING",
		"STORE_CORRUPT",
		"STORE_INVALID_KEY",
		"STORE_MISSING",
		"UNLOCK_REFUSED",
		"HUB_STATE_INCOMPLETE",
		"FIRST_RUN_INTERRUPTED",
		"AUDIT_UNAVAILABLE",
		"IDENTITY_ROTATION_UNAVAILABLE",
	])
		expect(failureText(code), code).toMatch(
			/from a backup, quit DraftYak and move its folder named draftyak to another place[.].*first screen[.]/,
		);
	// The backup takes the place of the key, also when it isn't finished.
	expect(failureText("AUDIT_UNAVAILABLE")).toMatch(/moved folder can't be opened any more[.]$/);
});

it("explains every other code in general and never repeats it as if it said more", () => {
	expect(GENERAL).toMatch(/stopped before it was ready/);
	for (const code of ["START_FAILED", "UNEXPECTED_ERROR", "SOMETHING_NEW", "constructor"])
		expect(failureText(code)).toBe(GENERAL);
});

it("offers to forget the hub only where another start can't help", () => {
	for (const code of ["HUB_IDENTITY_MISMATCH", "HUB_FORGET_UNFINISHED"])
		expect(forgettingHelps(code)).toBe(true);
	for (const code of [null, "DATA_DIR_LOCKED", "HUB_UNREACHABLE", "SOMETHING_NEW"])
		expect(forgettingHelps(code)).toBe(false);
});

it("leads to the setup window only for what that window can help with", () => {
	for (const code of ["RECOVERY_CODE_REFUSED", "STORE_UNAVAILABLE", "STORE_WRITE_FAILED"])
		expect(setupHelps(code)).toBe(true);
	for (const code of [
		null,
		"HUB_IDENTITY_MISMATCH",
		"HUB_STORE_UNAVAILABLE",
		"STORE_CORRUPT",
		"SOMETHING_NEW",
	])
		expect(setupHelps(code)).toBe(false);
});
