import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { types } from "node:util";
import type { Clock } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import { flushDirectory, flushFile } from "./durable-file.ts";
import type { SqliteDatabase } from "./open.ts";

const DAY_MS = 24 * 60 * 60_000;
export const SNAPSHOT_RETENTION_MS: number = 7 * DAY_MS;
// On Windows another process that has the new copy open, such as a scanner, can hold up a flush, a
// read or a rename.
const HELD_RETRY_MS = [10, 20, 40, 80, 160, 320, 640, 1280];

export interface SnapshotOptions {
	/** An existing directory: absolute, canonical, not a link and, on POSIX, owner-only. */
	readonly directory: string;
	/**
	 * Lets the directory be missing: the first snapshot makes it, owner-only, in its parent. One
	 * that breaks the rules above is then refused by each use, not by the open.
	 */
	readonly create?: boolean;
	readonly clock: Pick<Clock, "wallMs">;
}

export type SnapshotErrorCode =
	| "options"
	| "directory"
	| "busy"
	| "copy"
	| "space"
	| "verify"
	| "flush"
	| "remove";

/** Carries a fixed code only: never a path, file name or SQLite message. */
export class SnapshotError extends Error {
	override name = "SnapshotError";
	readonly code: SnapshotErrorCode;
	constructor(code: SnapshotErrorCode) {
		super(`Database snapshot failed: ${code}`);
		this.code = code;
	}
}

// SQLITE_IOERR_SHMSIZE: the -shm file can't grow, for which SQLite's documentation names a full disk.
// On Windows the answer is SQLITE_IOERR_TRUNCATE, which has other causes too. It doesn't count, so an
// open that lacks only the room for that file fails like any other.
const DISK_FULL = new Set(["ENOSPC", "EDQUOT", "SQLITE_FULL", "SQLITE_IOERR_SHMSIZE"]);

/**
 * Whether an error, or one that it was made from, says that the disk is full. Room is all that is
 * missing then, so it must never look like a damaged store.
 */
export function isDiskFull(error: unknown): boolean {
	for (let cause = error; cause instanceof Error; cause = cause.cause) {
		if (cause instanceof SnapshotError && cause.code === "space") return true;
		if (DISK_FULL.has((cause as NodeJS.ErrnoException).code ?? "")) return true;
	}
	return false;
}

const failure = (error: unknown, code: SnapshotErrorCode): SnapshotError =>
	new SnapshotError(isDiskFull(error) ? "space" : code);

interface Identity {
	readonly dev: bigint;
	readonly ino: bigint;
}
interface FileState extends Identity {
	readonly size: bigint;
	readonly mode: bigint;
}
export interface SnapshotSettings {
	readonly directory: string;
	/** Unset only with `create`, for a directory that is not made yet or can't be used. */
	identity: Identity | undefined;
	readonly wallMs: () => unknown;
	/** Whether an unfinished copy is the next upgrade's too; not once the one it was made for is over. */
	resumable: boolean;
}

const NAMESPACE = /^[a-z][a-z0-9]*$/;
// The middle of a copy's name is its state: `partial` until the copy is proved whole, `unfinished`
// until its upgrade is through, and from then on the time of the last look at it, followed by the
// age that it had then. The first look has no age: it is the end of the upgrade.
const PARTIAL = "partial";
const UNFINISHED = "unfinished";
const NAME =
	/^pre-migration-([a-z][a-z0-9]*)-(partial|unfinished|(?:0|[1-9][0-9]{0,14})(?:-[1-9][0-9]{0,14})?)-([0-7][0-9A-HJKMNP-TV-Z]{25})\.db$/;
const nameOf = (namespace: string, state: string, id: string): string =>
	`pre-migration-${namespace}-${state}-${id}.db`;
const MAX_TIME = 0xffffffffffff;
const CHUNK = 1024 * 1024;

function privateDirectory(directory: string): Identity {
	const info = fs.lstatSync(directory, { bigint: true });
	if (
		!info.isDirectory() ||
		fs.realpathSync.native(directory) !== directory ||
		(process.platform !== "win32" &&
			(info.uid !== BigInt(process.geteuid?.() ?? -1) || (info.mode & 0o077n) !== 0n))
	)
		throw new Error();
	return Object.freeze({ dev: info.dev, ino: info.ino });
}

// True for a free name. Its parent must be an existing directory with a canonical path.
function isMissing(directory: string): boolean {
	const parent = path.dirname(directory);
	if (
		path.join(parent, path.basename(directory)) !== directory ||
		!fs.lstatSync(parent).isDirectory() ||
		fs.realpathSync.native(parent) !== parent
	)
		throw new Error();
	return !fs.lstatSync(directory, { throwIfNoEntry: false });
}

// Without an identity, directoryExists() refuses whatever has the name.
function usableDirectory(directory: string): Identity | undefined {
	if (isMissing(directory)) return undefined;
	try {
		return privateDirectory(directory);
	} catch {
		return undefined;
	}
}

/** Captures the options once; the directory must stay this one, or missing until a snapshot. */
export function snapshotSettings(options: unknown): SnapshotSettings {
	try {
		if (options === null || typeof options !== "object" || types.isProxy(options))
			throw new Error();
		const { directory, create, clock } = options as {
			directory: unknown;
			create: unknown;
			clock: unknown;
		};
		if (typeof directory !== "string" || !path.isAbsolute(directory)) throw new Error();
		if (clock === null || typeof clock !== "object" || types.isProxy(clock)) throw new Error();
		const wallMs: unknown = (clock as { wallMs?: unknown }).wallMs;
		if (typeof wallMs !== "function" || types.isProxy(wallMs)) throw new Error();
		const identity = create === true ? usableDirectory(directory) : privateDirectory(directory);
		return Object.seal({
			directory,
			identity,
			wallMs: () => Reflect.apply(wallMs, clock, []),
			resumable: true,
		});
	} catch {
		throw new SnapshotError("options");
	}
}

/** False while the directory is still to be made; an unusable or later one is refused. */
function directoryExists(settings: SnapshotSettings): boolean {
	try {
		const { directory, identity } = settings;
		if (!identity && isMissing(directory)) return false;
		const current = privateDirectory(directory);
		if (!identity || current.dev !== identity.dev || current.ino !== identity.ino)
			throw new Error();
		return true;
	} catch {
		throw new SnapshotError("directory");
	}
}

function makeDirectory(settings: SnapshotSettings): void {
	try {
		fs.mkdirSync(settings.directory, { mode: 0o700 });
		const made = privateDirectory(settings.directory);
		flushDirectory(path.dirname(settings.directory));
		settings.identity = made;
	} catch (error) {
		throw failure(error, "directory");
	}
}

function wallTime(settings: SnapshotSettings): number {
	let now: unknown;
	try {
		now = settings.wallMs();
	} catch {
		throw new SnapshotError("options");
	}
	if (typeof now !== "number" || !Number.isSafeInteger(now) || now < 0 || now > MAX_TIME)
		throw new SnapshotError("options");
	return now;
}

function regularFile(filename: string): FileState {
	const info = fs.lstatSync(filename, { bigint: true });
	if (!info.isFile() || info.nlink !== 1n) throw new Error();
	return { dev: info.dev, ino: info.ino, size: info.size, mode: info.mode };
}

function walSize(filename: string): bigint {
	try {
		const info = fs.lstatSync(`${filename}-wal`, { bigint: true });
		if (!info.isFile()) throw new Error();
		return info.size;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0n;
		throw error;
	}
}

// Chunked: a database can be larger than any one buffer.
function digest(filename: string, expected: Identity): { size: bigint; hash: string } {
	const descriptor = fs.openSync(filename, "r");
	try {
		const info = fs.fstatSync(descriptor, { bigint: true });
		if (info.dev !== expected.dev || info.ino !== expected.ino) throw new Error();
		const hash = createHash("sha256");
		const chunk = Buffer.alloc(CHUNK);
		let size = 0;
		for (;;) {
			const count = fs.readSync(descriptor, chunk, 0, CHUNK, size);
			if (count === 0) break;
			hash.update(chunk.subarray(0, count));
			size += count;
		}
		return { size: BigInt(size), hash: hash.digest("hex") };
	} finally {
		fs.closeSync(descriptor);
	}
}

// changeSnapshots() has its own code for the first three: `busy`.
const isHeld = (error: unknown): boolean =>
	process.platform === "win32" &&
	["EPERM", "EACCES", "EBUSY", "busy"].includes((error as NodeJS.ErrnoException).code ?? "");

async function whenFree<T>(step: () => T): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return step();
		} catch (error) {
			const wait = HELD_RETRY_MS[attempt];
			if (wait === undefined || !isHeld(error)) throw error;
			await delay(wait);
		}
	}
}

function removeCreated(filename: string, created: Identity): void {
	try {
		const info = fs.lstatSync(filename, { bigint: true });
		if (info.isFile() && info.dev === created.dev && info.ino === created.ino)
			fs.unlinkSync(filename);
	} catch {
		/* A missing or replaced copy is not this call's to remove. */
	}
}

function holdsUnfinished(settings: SnapshotSettings): boolean {
	try {
		return fs
			.readdirSync(settings.directory)
			.some(
				(name) =>
					NAME.exec(name)?.[2] === UNFINISHED && isOwnFile(path.join(settings.directory, name)),
			);
	} catch {
		throw new SnapshotError("directory");
	}
}

/**
 * A byte copy of the store's file, with its key and salt, after a TRUNCATE checkpoint moved every
 * -wal frame into it. It is flushed and compared with the file before migrate() writes anything.
 * An upgrade after which the hub never opened left such a copy, and a former version can open
 * nothing else by then, so the next attempt goes on with that one and makes no other.
 * The returned function removes the copy that this call made, if it is still the same file.
 */
export async function takePreMigrationSnapshot(
	db: SqliteDatabase,
	namespace: string,
	settings: SnapshotSettings,
): Promise<() => void> {
	if (!NAMESPACE.test(namespace)) throw new SnapshotError("options");
	const exists = directoryExists(settings);
	if (exists && settings.resumable && holdsUnfinished(settings)) return () => undefined;
	settings.resumable = false;
	try {
		const [result] = db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[];
		if (result?.busy !== 0) throw new Error();
	} catch (error) {
		throw failure(error, "busy");
	}
	const now = wallTime(settings);
	if (!exists) makeDirectory(settings);
	const source = db.name;
	const id = newId(now);
	const named = (state: string): string =>
		path.join(settings.directory, nameOf(namespace, state, id));
	let target = named(PARTIAL);
	let code: SnapshotErrorCode = "copy";
	let created: FileState | undefined;
	try {
		const before = regularFile(source);
		if (walSize(source) !== 0n) throw new Error();
		// On POSIX, this copy and digest() each close a descriptor of the open database, which drops
		// SQLite's own locks on it. That is safe only because `run/hub.lock` keeps every other hub out
		// and nothing in this one opens the file a second time.
		// COPYFILE_EXCL never replaces a file. On POSIX the copy takes over the source's mode, and a
		// database put back from an archive can be 0644.
		fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
		const made = regularFile(target);
		created = made;
		if (process.platform !== "win32") fs.chmodSync(target, 0o600);
		code = "flush";
		await whenFree(() => flushFile(target));
		code = "verify";
		// First the copy, whose read can take a wait, and then every look at the source in one go.
		const copied = await whenFree(() => digest(target, made));
		const copy = regularFile(target);
		const after = regularFile(source);
		const original = digest(source, before);
		if (
			after.dev !== before.dev ||
			after.ino !== before.ino ||
			after.size !== before.size ||
			walSize(source) !== 0n ||
			copy.dev !== made.dev ||
			copy.ino !== made.ino ||
			copy.size !== before.size ||
			original.size !== before.size ||
			copied.size !== before.size ||
			copied.hash !== original.hash ||
			(process.platform !== "win32" && (copy.mode & 0o777n) !== 0o600n)
		)
			throw new Error();
		code = "copy";
		await whenFree(() => fs.renameSync(target, named(UNFINISHED)));
		target = named(UNFINISHED);
		code = "flush";
		// Windows can't flush a directory; there, the new name becomes durable through its file.
		if (process.platform === "win32") await whenFree(() => flushFile(target));
		flushDirectory(settings.directory);
		settings.resumable = true;
		return () => {
			settings.resumable = false;
			removeCreated(target, made);
		};
	} catch (error) {
		if (created) removeCreated(target, created);
		throw failure(error, code);
	}
}

// Only regular files with one link and an exact snapshot name; anything else stays.
function isOwnFile(filename: string): boolean {
	const info = fs.lstatSync(filename, { bigint: true });
	return info.isFile() && info.nlink === 1n;
}

/** Gives each copy the state that `next` returns, or removes it for undefined; counts the removed. */
function changeSnapshots(
	settings: SnapshotSettings,
	next: (state: string) => string | undefined,
): number {
	if (!directoryExists(settings)) return 0;
	let names: string[];
	try {
		names = fs.readdirSync(settings.directory);
	} catch {
		throw new SnapshotError("remove");
	}
	let removed = 0;
	let renamed = 0;
	let failed: SnapshotErrorCode | undefined;
	for (const name of names) {
		const [, namespace = "", state = "", id = ""] = NAME.exec(name) ?? [];
		if (id === "" || Number(state.split("-")[0]) > MAX_TIME) continue;
		const wanted = next(state);
		if (wanted === state) continue;
		try {
			const filename = path.join(settings.directory, name);
			if (!isOwnFile(filename)) continue;
			if (wanted === undefined) {
				fs.unlinkSync(filename);
				removed++;
			} else {
				fs.renameSync(filename, path.join(settings.directory, nameOf(namespace, wanted, id)));
				renamed++;
			}
		} catch (error) {
			failed ??= isHeld(error) ? "busy" : "remove";
		}
	}
	if (removed + renamed > 0) {
		try {
			flushDirectory(settings.directory);
		} catch {
			throw new SnapshotError("flush");
		}
	}
	if (failed) throw new SnapshotError(failed);
	return removed;
}

/**
 * Lets the seven days of an upgrade's copy begin: the upgrade is through. A later start would go on
 * with a copy that still counts as unfinished, so this waits for a program that holds it open. What
 * fails all the same is left to the next look.
 */
export async function finishPreMigrationSnapshots(settings: SnapshotSettings): Promise<void> {
	settings.resumable = false;
	try {
		const now = wallTime(settings);
		await whenFree(() =>
			changeSnapshots(settings, (state) => (state === UNFINISHED ? `${now}` : state)),
		);
	} catch {
		// The upgrade stands.
	}
}

/**
 * Gives up the copies of upgrades that are through, for one that finds the disk full; false if there
 * are none. The copy of an unfinished upgrade stays.
 */
export function giveUpFinishedSnapshots(settings: SnapshotSettings): boolean {
	try {
		return changeSnapshots(settings, (state) => (state === UNFINISHED ? state : undefined)) > 0;
	} catch {
		// The others are gone all the same; whether that is room enough, the next try shows.
		return true;
	}
}

/**
 * One look at the copies; the hub takes one at each start and about once a day. It removes those
 * older than SNAPSHOT_RETENTION_MS and what a process killed while copying left. The copy of an
 * unfinished upgrade has no age yet.
 *
 * The clock can be wrong, so an age is not the time since the upgrade: each look adds the time since
 * the last one, a day at most and nothing if the clock went back. Each time that the clock is wrong
 * can then change a copy's seven days by one, and a longer break between two looks counts as one day.
 */
export function expirePreMigrationSnapshots(settings: SnapshotSettings): number {
	const now = wallTime(settings);
	return changeSnapshots(settings, (state) => {
		if (state === PARTIAL) return undefined;
		if (state === UNFINISHED) return settings.resumable ? state : `${now}`;
		const [seen = now, before = 0] = state.split("-").map(Number);
		const age = before + Math.min(Math.max(now - seen, 0), DAY_MS);
		if (age > SNAPSHOT_RETENTION_MS) return undefined;
		return age === 0 ? `${now}` : `${now}-${age}`;
	});
}

/** Removes every snapshot, for the purge paths. */
export function removePreMigrationSnapshots(settings: SnapshotSettings): number {
	return changeSnapshots(settings, () => undefined);
}
