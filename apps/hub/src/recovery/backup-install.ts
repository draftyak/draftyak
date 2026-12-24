import { type BigIntStats, lstatSync, readdirSync, realpathSync, renameSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MasterKey } from "../kernel/master-key.ts";
import { flushDirectory } from "../store/durable-file.ts";
import { RecoveryCapsuleFileWrite, readRecoveryCapsuleFile } from "./backup-file.ts";
import { STAGED_IMAGE } from "./backup-leftover.ts";
import {
	assertUnchangedImage,
	closeNativeBackupPreparation,
	closeOwnedStore,
	matchesPreparedImage,
	NativeBackupRestoreError,
	type PreparedRestore,
	preparation,
	refusalOf,
	refuse,
	same,
} from "./backup-restore.ts";
import { RECOVERY_FILE } from "./recovery-code.ts";

// The name a hub session opens in its data folder.
const DATABASE = "draftyak.db";
// On Windows another process that has a file open, such as a scanner, can hold up both the
// exclusive read of mk.recovery and the rename of the image.
const COMMIT_RETRY_MS = [10, 20, 40, 80, 160, 320, 640, 1280];
const destroyMasterKey = MasterKey.prototype.destroy;
const writeCapsule = RecoveryCapsuleFileWrite.prototype.write;

function assertInstalling(item: PreparedRestore): void {
	if (item.state !== "INSTALLING" || !item.owner.active || item.owner.closing) refuse();
}
async function assertResetImage(item: PreparedRestore): Promise<void> {
	assertInstalling(item);
	await assertUnchangedImage(item);
	assertInstalling(item);
}
function assertFolder(name: string, expected: BigIntStats): void {
	const stat = lstatSync(name, { bigint: true });
	if (!stat.isDirectory() || !same(expected, stat) || realpathSync.native(name) !== name) refuse();
}
/** An exact listing also rules out a database, its sidecar files and anything foreign. */
function assertHolds(folder: string, ...expected: readonly string[]): void {
	const names = readdirSync(folder);
	if (names.length !== expected.length || expected.some((name) => !names.includes(name))) refuse();
}

/**
 * The one commit point, with no await from its first check to the rename. Until then the folder
 * holds an interrupted restore, which another preparation clears; afterwards it holds a hub.
 * Returns false when Windows refused the read of mk.recovery or the rename for now.
 */
function commit(item: PreparedRestore): boolean {
	assertInstalling(item);
	const { owner } = item;
	const { destination, folder, image, root, stage, stagePath } = owner;
	if (!folder || !image?.identity || !root || !stage || !stagePath) refuse();
	folder.assertHeld();
	assertFolder(destination, root);
	assertFolder(stagePath, stage);
	assertHolds(destination, "run", path.basename(stagePath), RECOVERY_FILE);
	assertHolds(stagePath, STAGED_IMAGE);
	let recovery: Buffer;
	try {
		recovery = readRecoveryCapsuleFile(destination);
	} catch {
		if (process.platform === "win32") return false;
		refuse();
	}
	if (!recovery.equals(item.header.capsule)) refuse();
	if (!matchesPreparedImage(item.image, lstatSync(image.path, { bigint: true }))) refuse();
	const database = path.join(destination, DATABASE);
	let failure: unknown;
	try {
		renameSync(image.path, database);
	} catch (error) {
		failure = error;
	}
	// Only the name tells: a rename that reports a failure may still have happened.
	const named = lstatSync(database, { bigint: true, throwIfNoEntry: false });
	if (named && same(image.identity, named)) {
		owner.installed = true;
		return true;
	}
	const code = (failure as NodeJS.ErrnoException | undefined)?.code ?? "";
	if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code)) refuse();
	return false;
}

async function install(item: PreparedRestore): Promise<void> {
	await assertResetImage(item);
	const { owner } = item;
	if (!closeOwnedStore(owner) || !owner.key || !owner.stagePath) refuse();
	// The store was the key's last use.
	destroyMasterKey.call(owner.key);
	owner.key = undefined;
	// SQLite removes its own files at a clean close; whatever is still there was not checked.
	assertHolds(owner.stagePath, STAGED_IMAGE);
	assertHolds(owner.destination, "run", path.basename(owner.stagePath));
	await assertResetImage(item);
	// A power loss must not keep mk.recovery and lose the staged image it belongs to.
	flushDirectory(owner.stagePath);
	flushDirectory(owner.destination);
	owner.capsule = new RecoveryCapsuleFileWrite(owner.destination, item.header.capsule);
	await writeCapsule.call(owner.capsule);
	for (const wait of [...COMMIT_RETRY_MS, undefined]) {
		await assertResetImage(item);
		if (commit(item)) return;
		if (wait !== undefined) await delay(wait);
	}
	refuse();
}

/** A restore whose database is in place. */
export interface NativeBackupInstallation {
	/**
	 * False when a later step failed: making the database's new name durable, removing the stage or
	 * giving the folder back. The folder can then still be locked; closeNativeBackupPreparation()
	 * repeats what is left.
	 */
	readonly released: boolean;
}

/**
 * Makes the reset image its folder's hub database, with the backup's own recovery file beside it.
 * No key is returned: the recovery code opens that file. Resolves exactly when the database is in
 * place, whatever fails after that.
 */
export async function installNativeBackup(raw: unknown): Promise<NativeBackupInstallation> {
	let item: PreparedRestore | undefined;
	let operation: Promise<void> | undefined;
	try {
		item = preparation(raw);
		if (item.state !== "AUTHORITY_RESET") refuse();
		item.state = "INSTALLING";
		const current = item;
		// Reserve the whole job before its first step, so a concurrent close joins it.
		operation = Promise.resolve().then(() => install(current));
		item.operation = operation;
		await operation;
	} catch (error) {
		if (item?.state === "INSTALLING" && operation && item.operation === operation)
			item.state = "FAILED";
		throw new NativeBackupRestoreError(refusalOf(error, "other"));
	}
	try {
		await closeNativeBackupPreparation(raw);
		return { released: true };
	} catch {
		return { released: false };
	}
}
