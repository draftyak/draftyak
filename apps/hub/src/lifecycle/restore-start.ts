import fs from "node:fs/promises";
import path from "node:path";
import type { HubCompositionEntry } from "../kernel/composition.ts";
import type { MasterKey } from "../kernel/master-key.ts";
import { eraseRestoreMaterial, type RestoreMaterial } from "../kernel/sidecar-input.ts";
import { verifyRecoveryBinding } from "../recovery/backup-bindings.ts";
import { installNativeBackup } from "../recovery/backup-install.ts";
import {
	closeNativeBackupPreparation,
	type NativeBackupPreparation,
	type NativeBackupRefusal,
	NativeBackupRestoreError,
	preparation,
	prepareNativeBackup,
	resetNativeBackupAuthority,
} from "../recovery/backup-restore.ts";
import { HubLifecycleError } from "./state.ts";

export type RestoreStartErrorCode =
	/** A wrong recovery code, or not a whole backup in a plain file on this computer: never which. */
	| "RESTORE_BACKUP_REFUSED"
	/** A later version made the backup, or it holds data of a module that this hub doesn't have. */
	| "RESTORE_BACKUP_NEWER"
	/** The data folder holds a hub or anything else that isn't an interrupted restore. */
	| "RESTORE_FOLDER_NOT_EMPTY"
	| "RESTORE_NO_SPACE"
	| "RESTORE_FAILED";

/** Fixed and content-free: no path, size, reason or cause is carried. */
export class RestoreStartError extends Error {
	override name = "RestoreStartError";
	readonly code: RestoreStartErrorCode;
	constructor(code: RestoreStartErrorCode) {
		super(code);
		this.code = code;
	}
}

const CODES: Readonly<Record<Exclude<NativeBackupRefusal, "stopped">, RestoreStartErrorCode>> = {
	backup: "RESTORE_BACKUP_REFUSED",
	later: "RESTORE_BACKUP_NEWER",
	destination: "RESTORE_FOLDER_NOT_EMPTY",
	space: "RESTORE_NO_SPACE",
	other: "RESTORE_FAILED",
};

/** A full path in its only spelling, with no share, device, pipe or alternate stream in it. */
function isLocal(name: string): boolean {
	return (
		!name.includes("\0") &&
		path.isAbsolute(name) &&
		path.resolve(name) === name &&
		(process.platform !== "win32" || /^[A-Za-z]:\\[^:]+$/.test(name))
	);
}

/**
 * The real path of the file the app named. Links are followed only above it: a link at its own name
 * leads to another file than the one looked at. A drive letter that stands for a share is refused
 * like the share itself. The restore opens nothing but a plain file.
 */
async function backupFile(encoded: Uint8Array): Promise<string> {
	const refuse = (): never => {
		throw new RestoreStartError("RESTORE_BACKUP_REFUSED");
	};
	let name = "";
	try {
		name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(encoded);
	} catch {
		refuse();
	}
	if (!isLocal(name)) refuse();
	const named = await fs.lstat(name, { bigint: true });
	const file = await fs.realpath(name);
	if (!isLocal(file)) refuse();
	const real = await fs.lstat(file, { bigint: true });
	if (real.dev !== named.dev || real.ino !== named.ino) refuse();
	return file;
}

export interface RestoreStart {
	/** The empty data folder of the new hub. */
	readonly folder: string;
	readonly nativeBinding: string;
	/** Has to be the backup's own key: the app opens the file's capsule with the recovery code. */
	readonly masterKey: MasterKey;
	/** Erased here in every case. */
	readonly restore: RestoreMaterial;
	/** Whether the hub was told to stop: asked before each piece of the file and each later step. */
	readonly stopping: () => boolean;
	/** Needed when the backup holds the tables of the hub's optional module. */
	readonly compositionEntry?: HubCompositionEntry;
}

/**
 * Turns the empty data folder into the hub of a backup file, with a new PIN and no device's rights.
 * Until the last step the folder holds an interrupted restore that no normal start opens and the
 * next restore clears; a refusal leaves it as empty as before.
 */
export async function restoreFromBackup(start: RestoreStart): Promise<void> {
	const { folder, nativeBinding, masterKey, restore } = start;
	const carryOn = (): void => {
		if (start.stopping()) throw new HubLifecycleError("HUB_STOPPING");
	};
	let prepared: NativeBackupPreparation | undefined;
	try {
		const artifactFile = await backupFile(restore.backupFile);
		const { recoveryCode } = restore;
		prepared = await prepareNativeBackup({
			artifactFile,
			destination: folder,
			recoveryCode,
			nativeBinding,
			stopping: start.stopping,
			compositionEntry: start.compositionEntry,
		});
		recoveryCode.fill(0);
		const { header } = preparation(prepared);
		// Any other key would leave a hub that nothing can open.
		if (!verifyRecoveryBinding(masterKey, header.capsule, header.binding))
			throw new RestoreStartError("RESTORE_FAILED");
		carryOn();
		// The PIN's hash takes text, which only this call ever holds.
		await resetNativeBackupAuthority(prepared, restore.pin.toString("latin1"));
		restore.pin.fill(0);
		carryOn();
		await installNativeBackup(prepared);
	} catch (error) {
		if (error instanceof NativeBackupRestoreError) {
			if (error.refusal === "stopped") throw new HubLifecycleError("HUB_STOPPING");
			throw new RestoreStartError(CODES[error.refusal]);
		}
		throw error instanceof RestoreStartError || error instanceof HubLifecycleError
			? error
			: new RestoreStartError("RESTORE_FAILED");
	} finally {
		eraseRestoreMaterial(restore);
		// What can't be cleared now is what the next restore clears first.
		if (prepared) await closeNativeBackupPreparation(prepared).catch(() => undefined);
	}
}
