import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { types } from "node:util";
import type { Clock } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import { flushDirectory, flushFile } from "./durable-file.ts";
import type { SqliteDatabase } from "./open.ts";

export const SNAPSHOT_RETENTION_MS: number = 7 * 24 * 60 * 60_000;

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
}

const NAMESPACE = /^[a-z][a-z0-9]*$/;
const NAME = /^pre-migration-[a-z][a-z0-9]*-(0|[1-9][0-9]{0,14})-[0-7][0-9A-HJKMNP-TV-Z]{25}\.db$/;
// Ends the name of a copy until it is flushed and compared, which tells what a killed hub left.
const UNFINISHED = ".partial";
const MAX_TIME = 0xffffffffffff;
const CHUNK = 1024 * 1024;
const RENAME_RETRY_MS = [10, 20, 40, 80, 160, 320, 640, 1280];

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
		return Object.seal({ directory, identity, wallMs: () => Reflect.apply(wallMs, clock, []) });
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
	} catch {
		throw new SnapshotError("directory");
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

// Never over another file. On Windows a scanner that reads the new copy can hold it for a moment.
function rename(from: string, to: string): void {
	for (let attempt = 0; ; attempt++) {
		if (fs.lstatSync(to, { throwIfNoEntry: false })) throw new Error();
		try {
			fs.renameSync(from, to);
			return;
		} catch (error) {
			const wait = RENAME_RETRY_MS[attempt];
			const { code = "" } = error as NodeJS.ErrnoException;
			if (
				process.platform !== "win32" ||
				wait === undefined ||
				!["EPERM", "EACCES", "EBUSY"].includes(code)
			)
				throw error;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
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

/**
 * A byte copy of the store's file, with its key and salt, after a TRUNCATE checkpoint moved every
 * -wal frame into it. It gets its name once it is flushed and compared with the file, before
 * migrate() writes anything. The returned function removes this copy again, if it is still the same
 * file.
 */
export function takePreMigrationSnapshot(
	db: SqliteDatabase,
	namespace: string,
	settings: SnapshotSettings,
): () => void {
	if (!NAMESPACE.test(namespace)) throw new SnapshotError("options");
	const exists = directoryExists(settings);
	try {
		const [result] = db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[];
		if (result?.busy !== 0) throw new Error();
	} catch {
		throw new SnapshotError("busy");
	}
	const now = wallTime(settings);
	if (!exists) makeDirectory(settings);
	const source = db.name;
	const target = path.join(
		settings.directory,
		`pre-migration-${namespace}-${now}-${newId(now)}.db`,
	);
	const unfinished = `${target}${UNFINISHED}`;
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
		fs.copyFileSync(source, unfinished, fs.constants.COPYFILE_EXCL);
		created = regularFile(unfinished);
		if (process.platform !== "win32") fs.chmodSync(unfinished, 0o600);
		code = "flush";
		flushFile(unfinished);
		code = "verify";
		const after = regularFile(source);
		const copy = regularFile(unfinished);
		const original = digest(source, before);
		const copied = digest(unfinished, created);
		if (
			after.dev !== before.dev ||
			after.ino !== before.ino ||
			after.size !== before.size ||
			walSize(source) !== 0n ||
			copy.dev !== created.dev ||
			copy.ino !== created.ino ||
			copy.size !== before.size ||
			original.size !== before.size ||
			copied.size !== before.size ||
			copied.hash !== original.hash ||
			(process.platform !== "win32" && (copy.mode & 0o777n) !== 0o600n)
		)
			throw new Error();
		code = "copy";
		rename(unfinished, target);
		code = "flush";
		flushDirectory(settings.directory);
		const taken = created;
		return () => removeCreated(target, taken);
	} catch {
		if (created) for (const name of [unfinished, target]) removeCreated(name, created);
		throw new SnapshotError(code);
	}
}

function snapshotTime(name: string): number | undefined {
	const digits = NAME.exec(name)?.[1];
	const time = digits === undefined ? Number.NaN : Number(digits);
	return time <= MAX_TIME ? time : undefined;
}

// Only regular files with one link and an exact snapshot name; anything else stays. This hub isn't
// copying now and no other can, so every unfinished copy is one that nothing will finish.
function removeSnapshotFiles(settings: SnapshotSettings, due: (time: number) => boolean): number {
	if (!directoryExists(settings)) return 0;
	let names: string[];
	try {
		names = fs.readdirSync(settings.directory);
	} catch {
		throw new SnapshotError("remove");
	}
	let removed = 0;
	let failed = false;
	for (const name of names) {
		const unfinished = name.endsWith(UNFINISHED);
		const time = snapshotTime(unfinished ? name.slice(0, -UNFINISHED.length) : name);
		if (time === undefined || !(unfinished || due(time))) continue;
		try {
			const filename = path.join(settings.directory, name);
			const info = fs.lstatSync(filename, { bigint: true });
			if (!info.isFile() || info.nlink !== 1n) continue;
			fs.unlinkSync(filename);
			removed++;
		} catch {
			failed = true;
		}
	}
	if (removed > 0) {
		try {
			flushDirectory(settings.directory);
		} catch {
			throw new SnapshotError("flush");
		}
	}
	if (failed) throw new SnapshotError("remove");
	return removed;
}

/**
 * Removes unfinished copies, and snapshots whose time plus SNAPSHOT_RETENTION_MS is earlier than
 * the clock's time.
 */
export function expirePreMigrationSnapshots(settings: SnapshotSettings): number {
	const now = wallTime(settings);
	return removeSnapshotFiles(settings, (time) => time + SNAPSHOT_RETENTION_MS < now);
}

/** Removes every snapshot and unfinished copy, for the purge paths. */
export function removePreMigrationSnapshots(settings: SnapshotSettings): number {
	return removeSnapshotFiles(settings, () => true);
}
