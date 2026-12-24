import {
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { admitDataFolder } from "../../src/kernel/data-directory.ts";
import { installNativeBackup } from "../../src/recovery/backup-install.ts";
import {
	closeNativeBackupPreparation,
	type NativeBackupPreparation,
	type NativeBackupRefusal,
	prepareNativeBackup,
	resetNativeBackupAuthority,
} from "../../src/recovery/backup-restore.ts";
import { generateRecoveryCode, RECOVERY_FILE } from "../../src/recovery/recovery-code.ts";
import {
	AuthorityResetFixture,
	NEW_PIN,
	requiredAuthorityResetBinding,
} from "./authority-reset-fixture.ts";
import { laterBackup } from "./restore-files.ts";

const nativeBinding = requiredAuthorityResetBinding();
const fixtures: AuthorityResetFixture[] = [];
let fixture: AuthorityResetFixture;
let names = 0;

beforeAll(async () => {
	fixture = await AuthorityResetFixture.create(nativeBinding, fixtures);
});
afterAll(async () => {
	for (const each of fixtures) await each.close();
});

const free = (name: string): string => path.join(fixture.root, `${++names}-${name}`);
function emptyFolder(): string {
	const folder = free("data");
	mkdirSync(folder, { mode: 0o700 });
	return folder;
}
/** A copy of the backup, changed by the test. */
function changed(change: (bytes: Buffer) => Buffer | undefined): string {
	const bytes = readFileSync(fixture.artifactFile);
	const file = free("backup.dyk");
	writeFileSync(file, change(bytes) ?? bytes, { flag: "wx", mode: 0o600 });
	return file;
}
function prepare(
	destination: string,
	artifactFile: string = fixture.artifactFile,
	recoveryCode: Buffer = fixture.recoveryCode,
): Promise<NativeBackupPreparation> {
	return prepareNativeBackup({ artifactFile, destination, recoveryCode, nativeBinding });
}
async function refused(operation: Promise<unknown>, refusal: NativeBackupRefusal): Promise<void> {
	const error = await operation.then(
		() => expect.unreachable("operation was not refused"),
		(reason: unknown) => reason,
	);
	expect(error).toMatchObject({
		code: "BACKUP_RESTORE_UNAVAILABLE",
		message: "Backup restore unavailable",
		refusal,
	});
	expect(error).not.toHaveProperty("cause");
}
const listing = (folder: string): string[] => readdirSync(folder).toSorted();

describe("the reason of a refused backup file", () => {
	const at = (index: number, change: (byte: number) => number) => (bytes: Buffer) => {
		bytes[index] = change(bytes[index] ?? 0);
		return bytes;
	};
	it.each<[string, NativeBackupRefusal, () => string]>([
		["a cut header", "backup", () => changed((bytes) => bytes.subarray(0, 100))],
		["a header alone", "backup", () => changed((bytes) => bytes.subarray(0, 208))],
		["a cut body", "backup", () => changed((bytes) => bytes.subarray(0, bytes.length - 1))],
		["a longer body", "backup", () => changed((bytes) => Buffer.concat([bytes, Buffer.alloc(1)]))],
		["a changed body", "backup", () => changed(at(5_000, (byte) => byte ^ 1))],
		["a changed recovery capsule", "backup", () => changed(at(100, (byte) => byte ^ 1))],
		["a changed binding", "backup", () => changed(at(200, (byte) => byte ^ 1))],
		["another file", "backup", () => changed((bytes) => Buffer.alloc(bytes.length, "text"))],
		[
			"another file whose fifth byte is higher",
			"backup",
			() => changed((bytes) => Buffer.concat([Buffer.from("text!"), bytes.subarray(5)])),
		],
		["an earlier format than the first", "backup", () => changed(at(4, () => 0))],
		["a folder", "backup", () => emptyFolder()],
		["a later format", "later", () => changed(at(4, () => 2))],
		["a file that isn't there", "other", () => free("missing.dyk")],
	])("is right for %s, and the folder stays empty", async (_, refusal, file) => {
		const folder = emptyFolder();
		await refused(prepare(folder, file()), refusal);
		expect(listing(folder)).toEqual([]);
	});

	it("is the same for a wrong recovery code as for a file that isn't a backup", async () => {
		const folder = emptyFolder();
		await refused(prepare(folder, fixture.artifactFile, generateRecoveryCode()), "backup");
		expect(listing(folder)).toEqual([]);
	});

	it.each([
		["a hard link", linkSync],
		["a symbolic link", symlinkSync],
	])("is that %s isn't a backup file", async (_, link) => {
		const target = changed(() => undefined);
		const file = free("link.dyk");
		try {
			link(target, file);
		} catch (error) {
			// Windows makes symbolic links only for an elevated or developer account.
			if ((error as NodeJS.ErrnoException).code === "EPERM") return;
			throw error;
		}
		await refused(prepare(emptyFolder(), file), "backup");
	});

	it("is a later version once the image was migrated further, and nothing stays staged", async () => {
		const file = free("later.dyk");
		laterBackup(fixture.artifactFile, fixture.recoveryCode, nativeBinding, file);
		const folder = emptyFolder();
		await refused(prepare(folder, file), "later");
		expect(listing(folder)).toEqual(["run"]);
		admitDataFolder(folder, { nativeBinding }).release();
	});
});

describe("the reason of a refused folder", () => {
	it.each(["draftyak.db", RECOVERY_FILE, "notes.txt"])("is its %s", async (name) => {
		const folder = emptyFolder();
		writeFileSync(path.join(folder, name), "DYTEST", { flag: "wx", mode: 0o600 });
		await refused(prepare(folder), "destination");
		// The folder comes first, so the answer says nothing about the file or the code.
		await refused(prepare(folder, free("missing.dyk"), generateRecoveryCode()), "destination");
		expect(listing(folder)).toEqual([name]);
	});

	it("isn't its contents when another hub holds the lock", async () => {
		const folder = emptyFolder();
		const held = admitDataFolder(folder, { nativeBinding });
		await refused(prepare(folder), "other");
		held.release();
		await closeNativeBackupPreparation(await prepare(folder));
	});
});

/** While `work` runs, writing any file of this name ends as on a full disk. */
async function withoutSpace(name: string, code: string, work: () => Promise<void>): Promise<void> {
	const { open } = fs;
	const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
		const handle = await open(...args);
		if (path.basename(String(args[0])) === name)
			vi.spyOn(handle, "write").mockRejectedValue(
				Object.assign(new Error("DYTEST full"), { code, syscall: "write" }),
			);
		return handle;
	});
	syncBuiltinESMExports();
	try {
		await work();
	} finally {
		spy.mockRestore();
		syncBuiltinESMExports();
	}
}

describe("the reason of a full disk", () => {
	it.each(["ENOSPC", "EDQUOT"])("is space when the copy ends with %s", async (code) => {
		const folder = emptyFolder();
		await withoutSpace("image.db", code, () => refused(prepare(folder), "space"));
		expect(listing(folder)).toEqual(["run"]);
	});

	it.each<[string, string, NativeBackupRefusal]>([
		["the database is full", "SQLITE_FULL", "space"],
		["the database fails otherwise", "SQLITE_IOERR", "other"],
	])("is right when %s during the reset", async (_, code, refusal) => {
		const folder = emptyFolder();
		const token = await prepare(folder);
		const { pragma } = Database.prototype;
		const spy = vi.spyOn(Database.prototype, "pragma").mockImplementation(function (
			this: Database.Database,
			...args
		) {
			if (String(args[0]).startsWith("wal_checkpoint"))
				throw Object.assign(new Error("DYTEST store"), { code });
			return Reflect.apply(pragma, this, args);
		});
		try {
			await refused(resetNativeBackupAuthority(token, NEW_PIN), refusal);
			expect(spy).toHaveBeenCalled();
		} finally {
			spy.mockRestore();
			await closeNativeBackupPreparation(token);
		}
		expect(listing(folder)).toEqual(["run"]);
	});

	it.each<[string, NativeBackupRefusal]>([
		["ENOSPC", "space"],
		["EIO", "other"],
	])("is right when the recovery file ends with %s", async (code, refusal) => {
		const folder = emptyFolder();
		const token = await prepare(folder);
		await resetNativeBackupAuthority(token, NEW_PIN);
		await withoutSpace(RECOVERY_FILE, code, () => refused(installNativeBackup(token), refusal));
		await closeNativeBackupPreparation(token);
		expect(listing(folder)).toEqual(["run"]);
	});

	it("stays when the cleanup fails too, and the next restore finishes that", async () => {
		const folder = emptyFolder();
		const rmdir = vi
			.spyOn(fs, "rmdir")
			.mockRejectedValueOnce(Object.assign(new Error("DYTEST busy"), { code: "EBUSY" }));
		try {
			await withoutSpace("image.db", "ENOSPC", () => refused(prepare(folder), "space"));
		} finally {
			rmdir.mockRestore();
		}
		expect(listing(folder)).toHaveLength(2);
		await closeNativeBackupPreparation(await prepare(folder));
		expect(listing(folder)).toEqual(["run"]);
	});
});

it("leaves the backup file as it was", async () => {
	const before = readFileSync(fixture.artifactFile);
	const cut = changed(() => undefined);
	truncateSync(cut, 4_000);
	await refused(prepare(emptyFolder(), cut), "backup");
	const token = await prepare(emptyFolder());
	await closeNativeBackupPreparation(token);
	expect(readFileSync(fixture.artifactFile).equals(before)).toBe(true);
	expect(readFileSync(cut)).toHaveLength(4_000);
});
