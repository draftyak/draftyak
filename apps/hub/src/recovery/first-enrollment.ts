import type { MasterKey } from "../kernel/master-key.ts";
import type { HubSession } from "../lifecycle/session.ts";
import { openNativeBackupRecovery } from "./backup-recovery.ts";
import { openRecoveryBytes, RecoveryError } from "./recovery-code.ts";

/** Whether this code opens the capsule the hub already has, over the hub's own key. */
async function opensOwnCapsule(session: HubSession, code: Uint8Array): Promise<void> {
	const capsule = await openNativeBackupRecovery(session).readCapsule();
	let key: MasterKey | undefined;
	try {
		key = openRecoveryBytes(capsule, code);
		session.store.assertMasterKey(key);
	} finally {
		key?.destroy();
		capsule.fill(0);
	}
}

/**
 * Binds the recovery code of the first start, once and only while the hub has no owner. A crash at
 * any point can be repeated with the same code; another code is refused and changes nothing. A hub
 * that has an owner has to open without it too, so there the refusal is only the answer `false`.
 * The caller owns and erases the code.
 */
export async function enrollFirstRecoveryCode(
	session: HubSession,
	code: Uint8Array,
): Promise<boolean> {
	let hasOwner = false;
	try {
		hasOwner = session.devices.currentState().bootstrapDone;
		const recovery = openNativeBackupRecovery(session);
		if (recovery.enrolled()) {
			await opensOwnCapsule(session, code);
			return true;
		}
		if (hasOwner) return false;
		recovery.clearUnfinished();
		try {
			await recovery.enroll(code);
		} catch {
			// The file is there without its row: the earlier start stopped between the two.
			await recovery.adopt(code);
		}
		return true;
	} catch {
		if (hasOwner) return false;
		throw new RecoveryError("write");
	}
}
