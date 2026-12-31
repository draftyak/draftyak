import { createHash, randomBytes } from "node:crypto";
import { type BigIntStats, lstatSync, readdirSync, unlinkSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import path from "node:path";
import { flushDirectory } from "../store/durable-file.ts";

const PREFIX = ".backup-delivery-";
const NAME = /^\.backup-delivery-[0-9a-f]{32}$/;
const CHUNK_BYTES = 65_536;

/** Carries no path, name or cause. */
export class BackupDeliveryFileError extends Error {
	override name = "BackupDeliveryFileError";
	readonly code = "BACKUP_FILE_UNAVAILABLE";
	constructor() {
		super("Backup file unavailable");
	}
}
/** One finished, encrypted backup in the data folder, waiting for the device that signed it. */
export interface BackupDeliveryFile {
	readonly byteLength: number;
	readonly sha256: string;
	/** Refuses once the file on the disk isn't the one that was checked. */
	read(offset: number, length: number): Promise<Buffer>;
	/** Closes and deletes the file. One that can't be deleted now goes at the next start. */
	remove(): Promise<void>;
}

const same = (a: BigIntStats, b: BigIntStats): boolean =>
	a.dev === b.dev && a.ino === b.ino && a.ino !== 0n;
const own = (stat: BigIntStats): boolean =>
	stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n;

async function readFully(file: FileHandle, target: Buffer, position: number): Promise<void> {
	for (let at = 0; at < target.byteLength; ) {
		const { bytesRead } = await file.read(target, at, target.byteLength - at, position + at);
		if (bytesRead < 1) throw new BackupDeliveryFileError();
		at += bytesRead;
	}
}

/**
 * Writes `source` to a new private file and reads it back: only bytes that are on the disk with
 * the expected length and SHA-256 are ever offered. A failure or a stop leaves no file behind.
 */
export async function writeBackupDeliveryFile(
	folder: string,
	source: AsyncIterable<Uint8Array>,
	expected: { readonly byteLength: number; readonly sha256: string },
	stop?: AbortSignal,
): Promise<BackupDeliveryFile> {
	const { byteLength, sha256 } = expected;
	const filename = path.join(folder, `${PREFIX}${randomBytes(16).toString("hex")}`);
	let held: FileHandle | undefined;
	let born: BigIntStats | undefined;
	const remove = async (): Promise<void> => {
		const file = held;
		held = undefined;
		await file?.close().catch(() => {});
		try {
			if (!born || !same(lstatSync(filename, { bigint: true }), born)) return;
			unlinkSync(filename);
			flushDirectory(folder);
		} catch {
			/* The next start removes it. */
		}
	};
	try {
		held = await open(filename, "wx", 0o600);
		born = await held.stat({ bigint: true });
		let written = 0;
		for await (const chunk of source) {
			if (written + chunk.byteLength > byteLength) throw new BackupDeliveryFileError();
			for (let at = 0; at < chunk.byteLength; ) {
				const { bytesWritten } = await held.write(chunk, at, chunk.byteLength - at, written + at);
				if (bytesWritten < 1) throw new BackupDeliveryFileError();
				at += bytesWritten;
			}
			written += chunk.byteLength;
		}
		await held.sync();
		await held.close();
		held = undefined;
		flushDirectory(folder);
		const file = await open(filename, "r");
		held = file;
		const checked = await file.stat({ bigint: true });
		const assertUnchanged = async (): Promise<void> => {
			for (const stat of [await file.stat({ bigint: true }), lstatSync(filename, { bigint: true })])
				if (
					!own(stat) ||
					!same(stat, checked) ||
					stat.size !== checked.size ||
					stat.mtimeNs !== checked.mtimeNs
				)
					throw new BackupDeliveryFileError();
		};
		if (!same(checked, born) || checked.size !== BigInt(byteLength) || written !== byteLength)
			throw new BackupDeliveryFileError();
		const digest = createHash("sha256");
		for (let at = 0; at < byteLength; at += CHUNK_BYTES) {
			stop?.throwIfAborted();
			const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, byteLength - at));
			await readFully(file, chunk, at);
			digest.update(chunk);
		}
		await assertUnchanged();
		if (digest.digest("hex") !== sha256) throw new BackupDeliveryFileError();
		return Object.freeze({
			byteLength,
			sha256,
			async read(offset: number, length: number): Promise<Buffer> {
				try {
					await assertUnchanged();
					const part = Buffer.alloc(length);
					await readFully(file, part, offset);
					await assertUnchanged();
					return part;
				} catch {
					throw new BackupDeliveryFileError();
				}
			},
			remove,
		});
	} catch {
		await remove();
		throw new BackupDeliveryFileError();
	}
}

/** At a hub's start only: removes the files a crash left. A link or a folder of that name stays. */
export function removeAbandonedBackupDeliveries(folder: string): void {
	for (const name of readdirSync(folder)) {
		if (!NAME.test(name)) continue;
		const filename = path.join(folder, name);
		try {
			if (own(lstatSync(filename, { bigint: true }))) unlinkSync(filename);
		} catch {
			/* The next start tries again. */
		}
	}
}
