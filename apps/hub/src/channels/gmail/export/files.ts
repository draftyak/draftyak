import { type BigIntStats, lstatSync, renameSync, unlinkSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import path from "node:path";
import { absent, directory, folderName, regular, same } from "../../../recovery/backup-file.ts";
import { flushDirectory } from "../../../store/durable-file.ts";
import { AgeEncryption } from "./age.ts";

function refuse(): never {
	throw new Error("Export file unavailable");
}

/**
 * One new owner-only file that only ever receives ciphertext. It is called *.partial until it is
 * complete, and each step first proves that the folder and the name still lead to the file made here.
 */
export class EncryptedExportFile {
	readonly name: string;
	readonly #folder: string;
	readonly #age: AgeEncryption;
	#path: string;
	#folderInfo: BigIntStats | undefined;
	#info: BigIntStats | undefined;
	#handle: FileHandle | undefined;
	#size = 0;
	#kept = false;
	constructor(folder: string, name: string, recipientKey: Buffer) {
		this.#folder = folderName(folder);
		this.name = name;
		this.#path = path.join(this.#folder, `${name}.partial`);
		this.#age = new AgeEncryption(recipientKey);
	}
	/** Encrypted bytes written so far. */
	get size(): number {
		return this.#size;
	}
	/** Refuses unless the folder and the name still lead to exactly what was written here. */
	check(): void {
		if (!this.#folderInfo || !this.#info) refuse();
		directory(this.#folder, this.#folderInfo);
		const named = lstatSync(this.#path, { bigint: true });
		regular(named);
		if (!same(named, this.#info) || named.size !== BigInt(this.#size)) refuse();
	}
	async open(): Promise<void> {
		this.#folderInfo = directory(this.#folder);
		// A dangling link must not turn an exclusive create into a file somewhere else.
		absent(this.#path);
		absent(path.join(this.#folder, this.name));
		this.#handle = await open(this.#path, "wx", 0o600);
		this.#info = await this.#handle.stat({ bigint: true });
		await this.#append(this.#age.header);
	}
	async #append(bytes: Buffer): Promise<void> {
		if (!this.#handle) refuse();
		for (let offset = 0; offset < bytes.length; ) {
			this.check();
			const left = bytes.length - offset,
				{ bytesWritten } = await this.#handle.write(bytes, offset, left, this.#size);
			if (!Number.isSafeInteger(bytesWritten) || bytesWritten < 1 || bytesWritten > left) refuse();
			offset += bytesWritten;
			this.#size += bytesWritten;
		}
		this.check();
	}
	/** Encrypts and appends plaintext; the caller keeps and erases its own buffer. */
	async write(plaintext: Uint8Array): Promise<void> {
		for (const chunk of this.#age.update(plaintext)) await this.#append(chunk);
	}
	/** Ends the stream, brings it to the disk and closes it, still under its .partial name. */
	async finish(): Promise<void> {
		await this.#append(this.#age.final());
		await this.#handle?.sync();
		this.check();
		await this.#closeHandle();
		this.check();
	}
	/** Gives the finished file its final name, which nothing else may hold. */
	publish(): void {
		if (this.#handle) refuse();
		this.check();
		const final = path.join(this.#folder, this.name);
		absent(final);
		renameSync(this.#path, final);
		this.#path = final;
		this.check();
		flushDirectory(this.#folder);
	}
	/** From here on close() leaves the file in place. */
	keep(): void {
		this.#kept = true;
	}
	async #closeHandle(): Promise<void> {
		if (!this.#handle) return;
		// Without this identity close() couldn't tell its own file from someone else's.
		this.#info ??= await this.#handle.stat({ bigint: true });
		await this.#handle.close();
		this.#handle = undefined;
	}
	/** Closes the file and removes it unless it was kept. After a failure it can be called again. */
	async close(): Promise<void> {
		this.#age.destroy();
		await this.#closeHandle();
		if (!this.#info || this.#kept) return;
		directory(this.#folder, this.#folderInfo);
		let named: BigIntStats | undefined;
		try {
			named = lstatSync(this.#path, { bigint: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (named) {
			regular(named);
			if (!same(named, this.#info)) refuse();
			unlinkSync(this.#path);
		}
		flushDirectory(this.#folder);
		this.#info = undefined;
	}
}
