import {
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { admitDataFolder, type DataFolder } from "../../src/kernel/data-directory.ts";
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
import {
	EARLIER,
	flipped,
	LOST_NAMESPACE,
	laterBackup,
	rehashed,
	rewrittenBackup,
	WITH_CONTENT,
} from "./restore-files.ts";

const WINDOWS = process.platform === "win32";
const nativeBinding = requiredAuthorityResetBinding();
const addon = createRequire(import.meta.url)(nativeBinding) as {
	Database: { prototype: { readonly name: string; close(): unknown } };
};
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
	const [code, message] =
		refusal === "later"
			? ["BACKUP_RESTORE_UNKNOWN_DATA", "Backup holds data this hub does not know"]
			: ["BACKUP_RESTORE_UNAVAILABLE", "Backup restore unavailable"];
	expect(error).toMatchObject({ code, message, refusal });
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

	const rewritten = (change: string) => (): string => {
		const file = free("rewritten.dyk");
		rewrittenBackup(fixture.artifactFile, fixture.recoveryCode, nativeBinding, file, change);
		return file;
	};
	it.each<[string, NativeBackupRefusal, () => string]>([
		["a changed first page", "backup", () => changed((bytes) => rehashed(flipped(bytes, 1_000)))],
		["a changed last page", "backup", () => changed((bytes) => rehashed(flipped(bytes, -100)))],
		["no database", "backup", () => changed((bytes) => rehashed(bytes.fill("text", 208)))],
		["a table no version makes", "backup", rewritten("CREATE TABLE extra(x);")],
		[
			"a gap in its migrations",
			"backup",
			rewritten("DELETE FROM _migrations_revisions WHERE name='0001_native_revisions';"),
		],
		["the synced content", "later", rewritten(WITH_CONTENT)],
		[
			"one more step of the synced content",
			"later",
			rewritten(`${WITH_CONTENT} INSERT INTO _migrations_content VALUES('9999_later','2027');`),
		],
		["a whole namespace less", "backup", rewritten(LOST_NAMESPACE)],
	])("is right for a body with %s, and nothing stays staged", async (_, refusal, file) => {
		const folder = emptyFolder();
		await refused(prepare(folder, file()), refusal);
		expect(listing(folder)).toEqual(["run"]);
		await closeNativeBackupPreparation(await prepare(folder));
	});

	it.each(EARLIER)("is none for a body from before %s", async (_, change) => {
		const file = rewritten(change)();
		const backup = readFileSync(file);
		const folder = emptyFolder();
		const prepared = await prepare(folder, file);
		try {
			await resetNativeBackupAuthority(prepared, NEW_PIN);
			await installNativeBackup(prepared);
		} finally {
			await closeNativeBackupPreparation(prepared);
		}
		fixture.imagePath = path.join(folder, "draftyak.db");
		const { state, pinAccepted } = await fixture.readCopy(NEW_PIN);
		expect(pinAccepted).toBe(true);
		expect(state.migrations).toEqual(fixture.before?.migrations);
		expect(readFileSync(file).equals(backup)).toBe(true);
	});

	it("is other, and the copy stays, while the store can't close its connection to it", async () => {
		// Such a restore blocks every later one in its process, so this one gets modules of its own.
		vi.resetModules();
		let held: DataFolder | undefined;
		vi.doMock("../../src/kernel/data-directory.ts", async (importOriginal) => {
			const original = await importOriginal<typeof import("../../src/kernel/data-directory.ts")>();
			return {
				...original,
				admitDataFolder(...args: Parameters<typeof admitDataFolder>) {
					held = original.admitDataFolder(...args);
					return held;
				},
			};
		});
		const own = await import("../../src/recovery/backup-restore.ts");
		vi.doUnmock("../../src/kernel/data-directory.ts");
		const { close } = addon.Database.prototype;
		let connection: object | undefined;
		const closing = vi.spyOn(addon.Database.prototype, "close").mockImplementation(function (
			this: typeof addon.Database.prototype,
		) {
			// The folder's lock is held through a connection as well.
			if (path.basename(this.name) !== "image.db") return close.call(this);
			connection = this;
			throw new Error("DYTEST close");
		});
		const unlink = vi.spyOn(fs, "unlink");
		const folder = emptyFolder();
		const artifactFile = changed((bytes) => rehashed(flipped(bytes, 1_000)));
		const { recoveryCode } = fixture;
		try {
			await refused(
				own.prepareNativeBackup({ artifactFile, destination: folder, recoveryCode, nativeBinding }),
				"other",
			);
			expect(unlink).not.toHaveBeenCalled();
			expect(readdirSync(folder, { recursive: true, encoding: "utf8" })).toContainEqual(
				expect.stringMatching(/image\.db$/),
			);
		} finally {
			unlink.mockRestore();
			closing.mockRestore();
			if (connection) Reflect.apply(close, connection, []);
			held?.release();
		}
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

/** While `work` runs, creating or writing any file of this name ends as on a full disk. */
async function withoutSpace(
	name: string,
	code: string,
	work: () => Promise<void>,
	syscall: "open" | "write" = "write",
): Promise<void> {
	const { open } = fs;
	const full = Object.assign(new Error("DYTEST full"), { code, syscall });
	const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
		const named = path.basename(String(args[0])) === name;
		if (named && syscall === "open") throw full;
		const handle = await open(...args);
		if (named) vi.spyOn(handle, "write").mockRejectedValue(full);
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

/** While `work` runs, the store's use of this pragma ends with this code. */
async function withFailing(pragma: string, code: string, work: () => Promise<void>): Promise<void> {
	const original = Database.prototype.pragma;
	const spy = vi.spyOn(Database.prototype, "pragma").mockImplementation(function (
		this: Database.Database,
		...args
	) {
		if (String(args[0]).startsWith(pragma))
			throw Object.assign(new Error("DYTEST store"), { code });
		return Reflect.apply(original, this, args);
	});
	try {
		await work();
		expect(spy).toHaveBeenCalled();
	} finally {
		spy.mockRestore();
	}
}

describe("the reason of a full disk", () => {
	it.each([
		["open", "ENOSPC"],
		["write", "ENOSPC"],
		["write", "EDQUOT"],
	] as const)("is space when the copy's %s ends with %s", async (call, code) => {
		const folder = emptyFolder();
		await withoutSpace("image.db", code, () => refused(prepare(folder), "space"), call);
		expect(listing(folder)).toEqual(["run"]);
		admitDataFolder(folder, { nativeBinding }).release();
	});

	it.each<[string, string, NativeBackupRefusal]>([
		["the database is full", "SQLITE_FULL", "space"],
		["the database fails otherwise", "SQLITE_IOERR", "other"],
	])("is right when %s as the copy is opened or reset", async (_, code, refusal) => {
		const folder = emptyFolder();
		await withFailing("journal_mode = WAL", code, () => refused(prepare(folder), refusal));
		expect(listing(folder)).toEqual(["run"]);
		const token = await prepare(folder);
		try {
			await withFailing("wal_checkpoint", code, () =>
				refused(resetNativeBackupAuthority(token, NEW_PIN), refusal),
			);
		} finally {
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
});

describe("the cleanup of a refused restore", () => {
	const REMOVALS = [
		["the copy", "unlink"],
		["the copy's folder", "rmdir"],
	] as const;
	const held = (code: string): Error => Object.assign(new Error("DYTEST held"), { code });
	/** The reason stays that of the copy, whatever becomes of the cleanup. */
	const refusedCopy = (folder: string): Promise<void> =>
		withoutSpace("image.db", "ENOSPC", () => refused(prepare(folder), "space"));
	async function nextRestore(folder: string): Promise<void> {
		await closeNativeBackupPreparation(await prepare(folder));
		expect(listing(folder)).toEqual(["run"]);
	}

	it.each(
		REMOVALS.flatMap(([what, call]) =>
			["EPERM", "EACCES", "EBUSY"].map((code) => [what, code, call] as const),
		),
	)("tries again on Windows to remove %s after %s", async (_, code, call) => {
		const folder = emptyFolder();
		const removing = vi.spyOn(fs, call as "unlink").mockRejectedValueOnce(held(code));
		try {
			await refusedCopy(folder);
			expect(removing).toHaveBeenCalledTimes(WINDOWS ? 2 : 1);
		} finally {
			removing.mockRestore();
		}
		expect(listing(folder)).toHaveLength(WINDOWS ? 1 : 2);
		await nextRestore(folder);
	});

	it.each(
		REMOVALS.flatMap(([what, call]) => [
			[what, "EBUSY", call, WINDOWS ? 9 : 1] as const,
			[what, "EIO", call, 1] as const,
		]),
	)("leaves %s to the next restore when every try ends with %s", async (_, code, call, tries) => {
		const folder = emptyFolder();
		const removing = vi.spyOn(fs, call as "unlink").mockRejectedValue(held(code));
		try {
			await refusedCopy(folder);
			expect(removing).toHaveBeenCalledTimes(tries);
		} finally {
			removing.mockRestore();
		}
		expect(listing(folder)).toHaveLength(2);
		await nextRestore(folder);
	});

	it.each(REMOVALS)(
		"never removes what takes the place of %s between two tries",
		async (_, call) => {
			const folder = emptyFolder();
			const aside = free("aside");
			let name = "";
			const removing = vi.spyOn(fs, call as "unlink").mockImplementationOnce(async (removed) => {
				name = String(removed);
				renameSync(name, aside);
				if (call === "rmdir") mkdirSync(name, { mode: 0o700 });
				else writeFileSync(name, "DYTEST", { flag: "wx", mode: 0o600 });
				throw held("EBUSY");
			});
			try {
				await refusedCopy(folder);
				expect(removing).toHaveBeenCalledTimes(1);
			} finally {
				removing.mockRestore();
			}
			rmSync(name, { recursive: true });
			renameSync(aside, name);
			await nextRestore(folder);
		},
	);

	it("waits on Windows while another program has the copy open", {
		tags: ["requires:windows"],
	}, async () => {
		const folder = emptyFolder();
		const token = await prepare(folder);
		const [stage = ""] = listing(folder);
		// SQLite, like most programs, opens a file so that nobody can remove it meanwhile.
		const reader = new Database(path.join(folder, stage, "image.db"), { nativeBinding });
		const { unlink } = fs;
		const removing = vi.spyOn(fs, "unlink").mockImplementation(async (name) => {
			try {
				await unlink(name);
			} catch (error) {
				reader.close();
				throw error;
			}
		});
		try {
			await closeNativeBackupPreparation(token);
			expect(removing).toHaveBeenCalledTimes(2);
		} finally {
			removing.mockRestore();
			reader.close();
		}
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
