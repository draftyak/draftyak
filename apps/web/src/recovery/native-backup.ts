import { isTauri } from "@tauri-apps/api/core";
import { asNativeCode } from "../desktop/call-failures.ts";
import { DesktopShellError } from "../desktop/desktop-bridge.ts";
import { callNative, watchNative } from "../desktop/native-call.ts";
import type { BackupPort, BackupState, BackupStep } from "./backup-port.ts";

const STEPS: readonly unknown[] = [
	"idle",
	"approving",
	"making",
	"choosing",
	"waiting",
	"saving",
] satisfies readonly BackupStep[];
/** The last moment that a date can stand for. */
const LAST_MS = 8.64e15;

function isWithin(value: unknown, limit: number): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= limit;
}

/** Nothing else is taken, so that a path or a text of the system could never be shown. */
function backupState(answer: unknown): BackupState {
	if (
		answer !== null &&
		typeof answer === "object" &&
		!Array.isArray(answer) &&
		Object.keys(answer).length === 5
	) {
		const { step, percent, silent, code, last } = answer as Readonly<Record<string, unknown>>;
		const known = asNativeCode(code);
		if (
			STEPS.includes(step) &&
			(percent === null || isWithin(percent, 100)) &&
			typeof silent === "boolean" &&
			known === code &&
			(last === null || isWithin(last, LAST_MS))
		)
			return Object.freeze({ step: step as BackupStep, percent, silent, code: known, last });
	}
	throw new DesktopShellError("SHELL_STATE_INVALID");
}

const ask = async (command: string): Promise<BackupState> => backupState(await callNative(command));

const backup: BackupPort = Object.freeze({
	state: () => ask("backup_state"),
	start: () => ask("backup_start"),
	choose: () => ask("backup_choose"),
	stop: () => ask("backup_stop"),
	watch: (changed: () => void) => watchNative("backup_watch", changed),
});

/** The native app's backups, or null in a browser. */
export function nativeBackup(): BackupPort | null {
	return isTauri() ? backup : null;
}
