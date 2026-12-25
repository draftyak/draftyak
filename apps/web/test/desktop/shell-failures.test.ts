import { expect, it } from "vitest";
import { failureText, forgettingHelps } from "../../src/desktop/shell-failures.ts";

const GENERAL = failureText(null);

it.each([
	["DATA_DIR_SYNCED", /copies to the cloud/],
	["DATA_DIR_LOCKED", /Another DraftYak/],
	["DATA_DIR_OWNERSHIP", /someone else on this computer/],
	["DATA_DIR_INVALID", /disk isn't full/],
	["NATIVE_BINDING_MISSING", /Install DraftYak again/],
	["SIDECAR_START_FAILED", /security program/],
	["LAUNCH_FLAGS", /environment variable/],
	["HUB_FOLDER_UNREADABLE", /disk isn't full/],
	["HUB_KEY_UNAVAILABLE", /password store is unlocked/],
	["HUB_MASTER_KEY_MISSING", /missing on this computer or doesn't fit/],
	["UNLOCK_REFUSED", /missing on this computer or doesn't fit/],
	["HUB_ENDED_TOO_OFTEN", /started several times/],
	["HUB_PREPARATION_TIMED_OUT", /couldn't connect itself/],
	["HUB_PAIRING_NEEDS_RESTART", /Quit DraftYak and open it again/],
	["PAIR_WINDOW_CLOSED", /already has an owner/],
	["HUB_STATE_INCOMPLETE", /database is missing/],
	["FIRST_RUN_INTERRUPTED", /first start/],
	["RECOVERY_CODE_REFUSED", /set up anew in an empty data folder/],
	["HUB_MAINTENANCE", /backup or a repair/],
	["HUB_UNREACHABLE", /didn't answer/],
	["HUB_IDENTITY_MISMATCH", /isn't the one that this app knows/],
	["HUB_EARLIER_EPOCH", /older backup/],
])("explains %s in plain words", (code, words) => {
	const text = failureText(code);
	expect(text).toMatch(words);
	expect(text).not.toContain(code);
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
