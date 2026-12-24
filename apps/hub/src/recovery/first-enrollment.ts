import { lstatSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { MasterKey } from "../kernel/master-key.ts";
import { type HubSession, nativeBackupFolder } from "../lifecycle/session.ts";
import { readRecoveryCapsuleFile } from "./backup-file.ts";
import { openNativeBackupRecovery } from "./backup-recovery.ts";
import {
	openRecoveryBytes,
	RECOVERY_FILE,
	RECOVERY_FILE_SIZE,
	RecoveryError,
} from "./recovery-code.ts";

const READ_RETRY_MS = [10, 20, 40, 80, 160, 320, 640, 1280];

/** Whether another program, such as a scanner, has the file open: Windows then refuses the read. */
function held(folder: string): boolean {
	if (process.platform !== "win32") return false;
	const file = lstatSync(path.join(folder, RECOVERY_FILE), { throwIfNoEntry: false });
	if (file?.size !== RECOVERY_FILE_SIZE) return false;
	try {
		readRecoveryCapsuleFile(folder).fill(0);
		return false;
	} catch {
		return true;
	}
}

/** Refuses a code that doesn't open this capsule over the hub's own key. */
function assertOpens(session: HubSession, capsule: Buffer, code: Uint8Array): void {
	let key: MasterKey | undefined;
	try {
		key = openRecoveryBytes(capsule, code);
		session.store.assertMasterKey(key);
	} catch {
		throw new RecoveryError("open");
	} finally {
		key?.destroy();
		capsule.fill(0);
	}
}

/**
 * Binds the recovery code of the first start, once and only while the hub has no owner. A crash at
 * any point can be repeated with the same code; another code is refused and changes nothing. A hub
 * that has an owner has to open without it too, so there the refusal is only the answer `false`.
 * Only a RecoveryError is about the code: the hub has a recovery file that it doesn't open. After
 * any other failure the same code can be sent again. The caller owns and erases the code.
 */
export async function enrollFirstRecoveryCode(
	session: HubSession,
	code: Uint8Array,
): Promise<boolean> {
	const hasOwner = session.devices.currentState().bootstrapDone;
	try {
		const folder = nativeBackupFolder(session);
		for (const wait of READ_RETRY_MS) {
			if (!held(folder)) break;
			await delay(wait);
		}
		const recovery = openNativeBackupRecovery(session);
		if (recovery.enrolled()) {
			assertOpens(session, await recovery.readCapsule(), code);
			return true;
		}
		if (hasOwner) return false;
		recovery.clearUnfinished();
		try {
			await recovery.enroll(code);
		} catch {
			// The file is there without its row: the earlier start stopped between the two.
			assertOpens(session, readRecoveryCapsuleFile(folder), code);
			await recovery.adopt(code);
		}
		return true;
	} catch (error) {
		if (hasOwner) return false;
		throw error;
	}
}
