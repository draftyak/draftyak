import { expect, it } from "vitest";
import { DesktopShellError } from "../../src/desktop/desktop-bridge.ts";
import { refusalCode, refusalText } from "../../src/desktop/shell-refusals.ts";

const GENERAL = refusalText("SOMETHING_NEW");
/** What the native app can answer to each of the page's own commands instead of its state. */
const REFUSALS = {
	every: ["SHELL_FORBIDDEN", "SHELL_STATE_INVALID", "SHELL_TIMED_OUT", "SHELL_UNAVAILABLE"],
	retry: ["HUB_ENDING", "HUB_NOT_STARTED", "HUB_UNAVAILABLE"],
	selectMode: [
		"HUB_ENDING",
		"HUB_MODE_DAMAGED",
		"HUB_MODE_FIXED",
		"HUB_MODE_NEWER",
		"HUB_MODE_UNAVAILABLE",
		"HUB_UNAVAILABLE",
		"RESTORE_RUNNING",
		"SHELL_MODE_NOT_SAVED",
		"WORK_UNAVAILABLE",
	],
	openSetup: [
		"APPROVAL_WINDOW_UNAVAILABLE",
		"FORBIDDEN",
		"HUB_ADDRESS_UNKNOWN",
		"HUB_ANSWER_INVALID",
		"HUB_EARLIER_EPOCH",
		"HUB_FORGET_UNFINISHED",
		"HUB_IDENTITY_MISMATCH",
		"HUB_NOT_PAIRED",
		"HUB_OTHER_DEVICE",
		"HUB_TIMED_OUT",
		"HUB_TRUST_CHANGED",
		"HUB_UNANSWERED",
		"HUB_UNREACHABLE",
		"PANEL_BUSY",
		"SETUP_HUB_NOT_READY",
		"SETUP_NOT_HERE",
		"STORE_CORRUPT",
		"STORE_MISSING",
		"STORE_UNAVAILABLE",
		"UNAVAILABLE",
		"WORK_UNAVAILABLE",
	],
	openRestore: [
		"APPROVAL_WINDOW_UNAVAILABLE",
		"DESKTOP_PROFILE_UNAVAILABLE",
		"HUB_FOLDER_UNREADABLE",
		"PANEL_BUSY",
		"RESTORE_FOLDER_NOT_EMPTY",
		"RESTORE_NOT_HERE",
		"RESTORE_RUNNING",
		"RESTORE_UNFINISHED",
		"STORE_UNAVAILABLE",
		"STORE_WRITE_FAILED",
		"WORK_UNAVAILABLE",
	],
	openPairing: [
		"APPROVAL_WINDOW_UNAVAILABLE",
		"HUB_ALREADY_PAIRED",
		"HUB_FORGET_UNFINISHED",
		"PAIR_HUB_MODE",
		"PAIR_UNAVAILABLE",
		"PANEL_BUSY",
		"STORE_CORRUPT",
		"STORE_INVALID_KEY",
		"STORE_MISSING",
	],
	forget: [
		"HUB_FORGET_UNAVAILABLE",
		"HUB_FORGET_WINDOW_UNAVAILABLE",
		"HUB_NOT_PAIRED",
		"PANEL_BUSY",
	],
} as const;

it.each(Object.entries(REFUSALS))("has words for every refusal of %s", (_command, codes) => {
	for (const code of codes) {
		const text = refusalText(code);
		expect(text, code).not.toBe(GENERAL);
		expect(text, code).toMatch(/^[A-Z].*[.]$/);
		expect(text, code).not.toContain(code);
	}
});

it("says what helps where another try can't", () => {
	expect(refusalText("HUB_MODE_DAMAGED")).toMatch(/window of its own, then choose again here/);
	expect(refusalText("HUB_MODE_NEWER")).toMatch(/Update DraftYak/);
	expect(refusalText("HUB_ENDING")).toMatch(/Open it again/);
	expect(refusalText("PANEL_BUSY")).toMatch(/other window.*Finish or close that there/);
	expect(refusalText("RESTORE_FOLDER_NOT_EMPTY")).toMatch(
		/never replaces them.*go on with that hub, choose "On this computer".*move its folder named draftyak.*first screen.*can't be opened any more/,
	);
});

it("explains any other code in general", () => {
	expect(GENERAL).toBe("That didn't work. Try again.");
	expect(refusalText("constructor")).toBe(GENERAL);
});

it("takes the code only from an error of the native app", () => {
	expect(refusalCode(new DesktopShellError("PANEL_BUSY"))).toBe("PANEL_BUSY");
	for (const error of [
		Object.assign(new Error("DYTEST"), { code: "PANEL_BUSY" }),
		"PANEL_BUSY",
		null,
	])
		expect(refusalCode(error)).toBe("SHELL_UNAVAILABLE");
});
