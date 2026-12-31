import { randomUUID } from "node:crypto";
import {
	type BigIntStats,
	lstatSync,
	mkdtempSync,
	readdirSync,
	rmdirSync,
	unlinkSync,
} from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DATABASE_FILE_SUFFIXES, flushDirectory } from "../store/durable-file.ts";
import { RECOVERY_FILE, RECOVERY_FILE_SIZE } from "./recovery-code.ts";

const STAGE_NAME = /^\.backup-image-restore-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** A new stage folder's name; a later restore recognizes an abandoned one by it. */
export const newRestoreStageName = (): string => `.backup-image-restore-${randomUUID()}`;

export const STAGED_IMAGE = "image.db";
// In the order of removal: a stage that still holds anything then holds the image.
const STAGED_FILES = DATABASE_FILE_SUFFIXES.map((suffix) => `${STAGED_IMAGE}${suffix}`).reverse();

const BACKUP_FOLDER = ".backup-image-";
// mkdtemp adds six letters or digits.
const BACKUP_FOLDER_NAME = /^\.backup-image-[0-9A-Za-z]{6}$/;
/** Everything a backup puts into its own folder. */
export const BACKUP_FILES: ReadonlySet<string> = new Set(
	["template.db", "content.db", "image.db"].flatMap((name) =>
		DATABASE_FILE_SUFFIXES.map((suffix) => name + suffix),
	),
);

interface Entry {
	readonly path: string;
	readonly stat: BigIntStats;
}
/** What an interrupted restore left, each entry with the identity it was inspected under. */
export interface RestoreLeftover {
	readonly recovery: Entry | undefined;
	readonly image: readonly Entry[];
	readonly stage: Entry | undefined;
}

// The callers replace every error with a fixed one of their own.
function refuse(): never {
	throw new Error("Restore destination refused");
}
function ownerOnly(stat: BigIntStats, mode: bigint): boolean {
	return (
		process.platform === "win32" ||
		((stat.mode & 0o777n) === mode && stat.uid === BigInt(process.geteuid?.() ?? -1))
	);
}
async function realFolder(name: string): Promise<Entry> {
	const stat = await fs.lstat(name, { bigint: true });
	if (!stat.isDirectory() || stat.ino <= 0n || (await fs.realpath(name)) !== name) refuse();
	return { path: name, stat };
}
async function unsharedFile(name: string): Promise<Entry> {
	const stat = await fs.lstat(name, { bigint: true });
	if (!stat.isFile() || stat.nlink !== 1n || stat.ino <= 0n) refuse();
	return { path: name, stat };
}
async function restoreFile(name: string): Promise<Entry> {
	const entry = await unsharedFile(name);
	if (!ownerOnly(entry.stat, 0o600n)) refuse();
	return entry;
}

/**
 * Refuses a destination that holds anything besides what a restore can leave: `run/` with its empty
 * lock file, one stage with its image, and `mk.recovery` while that image is still staged. Without
 * the image, `mk.recovery` may be all that remains of a real hub. Changes nothing.
 */
export async function inspectRestoreDestination(destination: string): Promise<RestoreLeftover> {
	const names = new Set(await fs.readdir(destination));
	const image: Entry[] = [];
	let stage: Entry | undefined;
	let recovery: Entry | undefined;
	if (names.size === 0) return { recovery, image, stage };
	if (!names.delete("run")) refuse();
	const run = await realFolder(path.join(destination, "run"));
	for (const name of await fs.readdir(run.path)) {
		if (name !== "hub.lock") refuse();
		if ((await unsharedFile(path.join(run.path, name))).stat.size !== 0n) refuse();
	}
	const hasRecovery = names.delete(RECOVERY_FILE);
	const [stageName, ...others] = names;
	if (others.length > 0) refuse();
	if (stageName !== undefined) {
		if (!STAGE_NAME.test(stageName)) refuse();
		stage = await realFolder(path.join(destination, stageName));
		if (!ownerOnly(stage.stat, 0o700n)) refuse();
		const held = await fs.readdir(stage.path);
		if (held.some((name) => !STAGED_FILES.includes(name))) refuse();
		if (held.length > 0 && !held.includes(STAGED_IMAGE)) refuse();
		for (const name of STAGED_FILES)
			if (held.includes(name)) image.push(await restoreFile(path.join(stage.path, name)));
	}
	if (hasRecovery) {
		if (image.length === 0) refuse();
		recovery = await restoreFile(path.join(destination, RECOVERY_FILE));
		if (recovery.stat.size > BigInt(RECOVERY_FILE_SIZE)) refuse();
	}
	return { recovery, image, stage };
}

function assertSame(entry: Entry, current: BigIntStats): void {
	if (entry.stat.dev !== current.dev || entry.stat.ino !== current.ino) refuse();
}
async function removeFile(entry: Entry): Promise<void> {
	assertSame(entry, await fs.lstat(entry.path, { bigint: true }));
	await fs.unlink(entry.path);
}

/**
 * Removes exactly the inspected entries. The caller holds the folder's lock, so no running restore
 * owns them. An interruption at any point leaves a destination that is accepted again.
 */
export async function clearRestoreLeftover(
	destination: string,
	{ recovery, image, stage }: RestoreLeftover,
): Promise<void> {
	if (recovery) {
		await removeFile(recovery);
		flushDirectory(destination);
	}
	for (const file of image) await removeFile(file);
	if (stage) {
		assertSame(stage, (await realFolder(stage.path)).stat);
		await fs.rmdir(stage.path);
		flushDirectory(destination);
	}
}

/** The names of the folders that backups in this process still use. */
const running = new Set<string>();
/** Makes a backup's own folder, which is in use until `removeBackupFolder` took it away. */
export function createBackupFolder(folder: string): string {
	const directory = mkdtempSync(path.join(folder, BACKUP_FOLDER));
	running.add(path.basename(directory));
	return directory;
}
export function removeBackupFolder(directory: string): void {
	rmdirSync(directory);
	running.delete(path.basename(directory));
}
function removeAbandoned(directory: string): void {
	if (!lstatSync(directory).isDirectory()) refuse();
	const copies = readdirSync(directory)
		.filter((name) => BACKUP_FILES.has(name))
		.map((name) => path.join(directory, name));
	for (const copy of copies) {
		const stat = lstatSync(copy);
		// Under a second name the copy would live on.
		if (!stat.isFile() || stat.nlink !== 1) refuse();
	}
	for (const copy of copies) unlinkSync(copy);
	flushDirectory(directory);
	try {
		rmdirSync(directory);
	} catch {
		/* Something else is in it, but no copy any more. */
	}
}
/**
 * Removes the copies of the database that interrupted backups left in the hub's folder. The caller
 * holds the folder's lock. Returns false while a running backup has its own copy there, which stays.
 * Throws for a copy that can't be removed, once all others are gone.
 */
export function clearBackupLeftovers(folder: string): boolean {
	const names = readdirSync(folder).filter((name) => BACKUP_FOLDER_NAME.test(name)),
		abandoned = names.filter((name) => !running.has(name));
	let refused = false;
	for (const name of abandoned)
		try {
			removeAbandoned(path.join(folder, name));
		} catch {
			refused = true;
		}
	if (abandoned.length > 0) flushDirectory(folder);
	if (refused) refuse();
	return abandoned.length === names.length;
}
