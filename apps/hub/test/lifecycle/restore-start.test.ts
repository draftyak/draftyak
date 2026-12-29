import { randomBytes } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { HubCompositionEntry } from "../../src/kernel/composition.ts";
import { admitDataFolder } from "../../src/kernel/data-directory.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import {
	RestoreStartError,
	type RestoreStartErrorCode,
	restoreFromBackup,
} from "../../src/lifecycle/restore-start.ts";
import { openHubSession } from "../../src/lifecycle/session.ts";
import { generateRecoveryCode, RECOVERY_FILE } from "../../src/recovery/recovery-code.ts";
import {
	AuthorityResetFixture,
	NEW_PIN,
	OLD_PIN,
	requiredAuthorityResetBinding,
} from "../recovery/authority-reset-fixture.ts";
import {
	backupKey,
	EARLIER,
	flipped,
	LOST_NAMESPACE,
	laterBackup,
	rehashed,
	rewrittenBackup,
} from "../recovery/restore-files.ts";

const WINDOWS = process.platform === "win32";
const nativeBinding = requiredAuthorityResetBinding();
const fixtures: AuthorityResetFixture[] = [];
// Every test starts from this one backup, each in a folder of its own.
let fixture: AuthorityResetFixture;
let key: Buffer;
let names = 0;

beforeAll(async () => {
	fixture = await AuthorityResetFixture.create(nativeBinding, fixtures);
	key = backupKey(fixture.artifactFile, fixture.recoveryCode);
});
afterEach(() => {
	vi.restoreAllMocks();
});
afterAll(async () => {
	for (const each of fixtures) await each.close();
});

const free = (name: string): string => path.join(fixture.root, `${++names}-${name}`);
const listing = (folder: string): string[] => readdirSync(folder).toSorted();
function emptyFolder(): string {
	const folder = free("data");
	mkdirSync(folder, { mode: 0o700 });
	return folder;
}

interface Attempt {
	readonly folder?: string;
	readonly file?: string | Uint8Array;
	readonly code?: Uint8Array;
	readonly pin?: string;
	readonly key?: Uint8Array;
	readonly stopping?: () => boolean;
	readonly entry?: HubCompositionEntry;
}
/** One start, which has to erase the code, the PIN and the path whatever comes of it. */
async function start(attempt: Attempt = {}): Promise<void> {
	const material = [
		Buffer.from(attempt.code ?? fixture.recoveryCode),
		Buffer.from(attempt.pin ?? NEW_PIN, "latin1"),
		Buffer.from(attempt.file ?? fixture.artifactFile),
	] as const;
	const [recoveryCode, pin, backupFile] = material;
	const masterKey = new MasterKey(attempt.key ?? key);
	try {
		await restoreFromBackup({
			folder: attempt.folder ?? emptyFolder(),
			nativeBinding,
			masterKey,
			restore: { recoveryCode, pin, backupFile },
			stopping: attempt.stopping ?? (() => false),
			compositionEntry: attempt.entry,
		});
	} finally {
		expect(material.map((bytes) => bytes.every((byte) => byte === 0))).toEqual([true, true, true]);
		// The hub opens with this key next, or erases it itself.
		expect(masterKey.derive("db")).toHaveLength(32);
		masterKey.destroy();
	}
}
/** The refused folder, which holds what it held before and at most the lock every start leaves. */
async function refused(attempt: Attempt, code: RestoreStartErrorCode): Promise<string> {
	const folder = attempt.folder ?? emptyFolder();
	const before = listing(folder);
	const error = await start({ ...attempt, folder }).then(
		() => expect.unreachable("the start was not refused"),
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(RestoreStartError);
	expect(error).toMatchObject({ name: "RestoreStartError", code, message: code });
	expect(error).not.toHaveProperty("cause");
	expect(listing(folder).filter((name) => name !== "run")).toEqual(
		before.filter((name) => name !== "run"),
	);
	return folder;
}
/** Makes a new hub, which no trace of another may be in the way of. */
async function usualStart(folder: string): Promise<void> {
	const masterKey = new MasterKey(randomBytes(32));
	await (await openHubSession({ folder, nativeBinding, masterKey })).close();
}

describe("a start from a backup file", () => {
	it("makes the folder the backup's hub, which the same key opens with the new PIN alone", async () => {
		const backup = readFileSync(fixture.artifactFile);
		const stat = lstatSync(fixture.artifactFile, { bigint: true });
		const folder = emptyFolder();
		await start({ folder });
		expect(listing(folder)).toEqual(["draftyak.db", RECOVERY_FILE, "run"]);
		admitDataFolder(folder, { nativeBinding }).release();
		fixture.imagePath = path.join(folder, "draftyak.db");
		const { state, pinAccepted } = await fixture.readCopy(NEW_PIN);
		expect(pinAccepted).toBe(true);
		expect(state).toMatchObject({ epoch: 2, bootstrap: 0 });
		expect((await fixture.readCopy(OLD_PIN)).pinAccepted).toBe(false);
		// The backup stays as it was, for as many restores as its owner likes.
		expect(readFileSync(fixture.artifactFile).equals(backup)).toBe(true);
		expect(lstatSync(fixture.artifactFile, { bigint: true }).mtimeNs).toBe(stat.mtimeNs);
	});

	it.each(EARLIER)("brings a backup from before %s up to date", async (_, change) => {
		const file = free("earlier.dyk");
		rewrittenBackup(fixture.artifactFile, fixture.recoveryCode, nativeBinding, file, change);
		const folder = emptyFolder();
		await start({ folder, file });
		// Nothing has opened the hub yet, so the start itself has run the missing migration.
		fixture.imagePath = path.join(folder, "draftyak.db");
		const { state, pinAccepted } = await fixture.readCopy(NEW_PIN);
		expect(pinAccepted).toBe(true);
		expect(state).toMatchObject({
			epoch: 2,
			bootstrap: 0,
			migrations: fixture.before?.migrations,
		});
	});

	it("takes a backup with an optional module's tables only for a hub with that module", async () => {
		const migrations = free("notes");
		mkdirSync(migrations);
		writeFileSync(
			path.join(migrations, "0001_notes.sql"),
			"CREATE TABLE notes(id INTEGER PRIMARY KEY) STRICT;",
		);
		const entry = { namespace: "notes", migrations };
		const made = { module: { entry, seed: () => {} } };
		const { artifactFile: file, recoveryCode: code } = await AuthorityResetFixture.create(
			nativeBinding,
			fixtures,
			false,
			false,
			false,
			made,
		);
		const own = { file, code, key: backupKey(file, code) };
		const folder = await refused(own, "RESTORE_BACKUP_NEWER");
		await start({ ...own, folder, entry });
		expect(listing(folder)).toEqual(["draftyak.db", RECOVERY_FILE, "run"]);
	});

	it("follows a link above the file", async () => {
		const above = free("link");
		symlinkSync(fixture.root, above, "junction");
		const file = path.join(above, path.basename(fixture.artifactFile));
		// A key that isn't the backup's is refused only after the file and the code were right.
		await refused({ file, key: randomBytes(32) }, "RESTORE_FAILED");
	});

	it.each([
		["while the file is checked", "read", 3, []],
		["while it is copied", "write", 2, ["run"]],
		["before the copy is opened", "sync", 1, ["run"]],
	] as const)("gives up %s once the hub was told to stop", async (_, call, at, left) => {
		const { open } = fs;
		let calls = (): number => 0;
		vi.spyOn(fs, "open").mockImplementation(async (...args) => {
			const handle = await open(...args);
			if ((path.basename(String(args[0])) === "image.db") === (call !== "read")) {
				const spy = vi.spyOn(handle, call as "sync");
				calls = () => spy.mock.calls.length;
			}
			return handle;
		});
		const opened = vi.spyOn(Database.prototype, "key");
		const folder = emptyFolder();
		await expect(start({ folder, stopping: () => calls() >= at })).rejects.toMatchObject({
			name: "HubLifecycleError",
			code: "HUB_STOPPING",
		});
		expect(calls()).toBe(at);
		expect(opened).not.toHaveBeenCalled();
		expect(listing(folder)).toEqual(left);
		await usualStart(folder);
	});

	it("leaves nothing after a stop although another program had the copy open for a moment", {
		tags: ["requires:windows"],
	}, async () => {
		const unlink = vi
			.spyOn(fs, "unlink")
			.mockRejectedValueOnce(Object.assign(new Error("DYTEST held"), { code: "EBUSY" }));
		const folder = emptyFolder();
		// The copy's folder is there from the first piece on.
		const stopping = (): boolean => listing(folder).length > 1;
		await expect(start({ folder, stopping })).rejects.toMatchObject({ code: "HUB_STOPPING" });
		expect(unlink).toHaveBeenCalledTimes(2);
		expect(listing(folder)).toEqual(["run"]);
		await usualStart(folder);
	});

	it.each([
		["before the reset", 1],
		["before the install", 0],
	])("gives up %s once the hub was told to stop", async (_, later) => {
		let asked = 0;
		const stoppingAt = (at: number) => (): boolean => ++asked === at;
		await start({ stopping: stoppingAt(0) });
		const at = asked - later;
		asked = 0;
		const folder = emptyFolder();
		await expect(start({ folder, stopping: stoppingAt(at) })).rejects.toMatchObject({
			name: "HubLifecycleError",
			code: "HUB_STOPPING",
		});
		expect(asked).toBe(at);
		expect(listing(folder)).toEqual(["run"]);
	});
});

describe("a refused start from a backup file", () => {
	it("doesn't tell a wrong recovery code from a file that isn't a backup", async () => {
		const other = free("notes.txt");
		writeFileSync(other, Buffer.alloc(4_096, "text"));
		const damaged = free("damaged.dyk");
		const bytes = readFileSync(fixture.artifactFile);
		bytes[9_000] = (bytes[9_000] ?? 0) ^ 1;
		writeFileSync(damaged, bytes);
		await refused({ code: generateRecoveryCode() }, "RESTORE_BACKUP_REFUSED");
		await refused({ file: other }, "RESTORE_BACKUP_REFUSED");
		await refused({ file: damaged }, "RESTORE_BACKUP_REFUSED");
	});

	it.each([
		["first", 1_000],
		["last", -100],
	])("finds a changed byte in the %s page behind a digest that fits", async (_, at) => {
		const file = free("damaged.dyk");
		writeFileSync(file, rehashed(flipped(readFileSync(fixture.artifactFile), at)));
		await usualStart(await refused({ file }, "RESTORE_BACKUP_REFUSED"));
	});

	it("refuses a backup that lost a namespace every version has had", async () => {
		const file = free("lost.dyk");
		const { artifactFile, recoveryCode } = fixture;
		rewrittenBackup(artifactFile, recoveryCode, nativeBinding, file, LOST_NAMESPACE);
		await usualStart(await refused({ file }, "RESTORE_BACKUP_REFUSED"));
	});

	it("names a backup from a later version", async () => {
		const file = free("later.dyk");
		laterBackup(fixture.artifactFile, fixture.recoveryCode, nativeBinding, file);
		await refused({ file }, "RESTORE_BACKUP_NEWER");
	});

	it("names a folder that holds a hub or anything else", async () => {
		const folder = emptyFolder();
		await start({ folder });
		await refused({ folder }, "RESTORE_FOLDER_NOT_EMPTY");
		const foreign = emptyFolder();
		writeFileSync(path.join(foreign, "notes.txt"), "DYTEST");
		await refused({ folder: foreign }, "RESTORE_FOLDER_NOT_EMPTY");
	});

	it.each([
		["created", "open"],
		["written", "write"],
	])("leaves nothing on a disk that is full as the copy is %s", async (_, syscall) => {
		const { open } = fs;
		const full = Object.assign(new Error("DYTEST full"), { code: "ENOSPC", syscall });
		vi.spyOn(fs, "open").mockImplementation(async (...args) => {
			const copy = path.basename(String(args[0])) === "image.db";
			if (copy && syscall === "open") throw full;
			const handle = await open(...args);
			if (copy) vi.spyOn(handle, "write").mockRejectedValue(full);
			return handle;
		});
		const folder = await refused({}, "RESTORE_NO_SPACE");
		vi.restoreAllMocks();
		await usualStart(folder);
	});

	it("leaves nothing on a disk that is full as the copy is opened", async () => {
		const { pragma } = Database.prototype;
		vi.spyOn(Database.prototype, "pragma").mockImplementation(function (
			this: Database.Database,
			...args
		) {
			if (args[0] === "journal_mode = WAL")
				throw Object.assign(new Error("DYTEST full"), { code: "SQLITE_FULL" });
			return Reflect.apply(pragma, this, args);
		});
		const folder = await refused({}, "RESTORE_NO_SPACE");
		vi.restoreAllMocks();
		await usualStart(folder);
	});

	it("fails without a reason of its own for everything else", async () => {
		await refused({ file: free("missing.dyk") }, "RESTORE_FAILED");
		// No hub is made that only another key could open.
		await refused({ key: randomBytes(32) }, "RESTORE_FAILED");
		// The frame lets no such PIN through; the PIN service has the last word all the same.
		await refused({ pin: "12345" }, "RESTORE_FAILED");
		const folder = emptyFolder();
		const held = admitDataFolder(folder, { nativeBinding });
		await refused({ folder }, "RESTORE_FAILED");
		held.release();
		await start({ folder });
	});
});

describe("the backup file's place", () => {
	const file = (): string => fixture.artifactFile;
	const share = WINDOWS
		? "\\\\server.invalid\\share\\backup.dyk"
		: "//server.invalid/share/backup.dyk";
	type Place = [label: string, name: () => string | Uint8Array];
	const onWindows: Place[] = [
		["a device path", () => `\\\\?\\${file()}`],
		["a pipe", () => "\\\\.\\pipe\\draftyak-test"],
		["an alternate stream", () => `${file()}:stream`],
		["a path without its drive", () => file().slice(2)],
		["forward slashes", () => file().replaceAll("\\", "/")],
	];
	it.each<Place>([
		["nothing", () => ""],
		["a relative path", () => path.basename(file())],
		["a path with a step up", () => [fixture.root, "x", "..", "backup.dyk"].join(path.sep)],
		["a doubled separator", () => [fixture.root, "", "backup.dyk"].join(path.sep)],
		["a separator at its end", () => `${file()}${path.sep}`],
		["a network share", () => share],
		["a NUL", () => `${file()}\0`],
		["bytes that aren't UTF-8", () => Buffer.concat([Buffer.from(file()), Buffer.of(0xff)])],
		["a byte order mark", () => `\ufeff${file()}`],
		...(WINDOWS ? onWindows : []),
	])("is refused for %s before anything looks at the disk", async (_, name) => {
		const looks = [
			vi.spyOn(fs, "lstat"),
			vi.spyOn(fs, "realpath"),
			vi.spyOn(fs, "open"),
			vi.spyOn(fs, "stat"),
		];
		await refused({ file: name() }, "RESTORE_BACKUP_REFUSED");
		for (const look of looks) expect(look).not.toHaveBeenCalled();
	});

	it("is refused for a folder, a device and a link, and none of them is opened", async () => {
		const link = free("link.dyk");
		let linked = true;
		try {
			symlinkSync(file(), link);
		} catch (error) {
			// Windows makes such a link only for an elevated or developer account.
			if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
			linked = false;
		}
		const junction = free("junction");
		symlinkSync(fixture.root, junction, "junction");
		const open = vi.spyOn(fs, "open");
		for (const name of [fixture.root, junction, ...(linked ? [link] : [])])
			await refused({ file: name }, "RESTORE_BACKUP_REFUSED");
		if (!WINDOWS) await refused({ file: "/dev/null" }, "RESTORE_BACKUP_REFUSED");
		expect(open).not.toHaveBeenCalled();
	});

	it("is refused when a drive letter turns out to be a share", async () => {
		vi.spyOn(fs, "realpath").mockResolvedValueOnce(share);
		const open = vi.spyOn(fs, "open");
		await refused({}, "RESTORE_BACKUP_REFUSED");
		expect(open).not.toHaveBeenCalled();
	});

	it("is refused when the name leads to another file than the one looked at", async () => {
		const other = free("other.dyk");
		writeFileSync(other, readFileSync(file()));
		vi.spyOn(fs, "realpath").mockResolvedValueOnce(other);
		const open = vi.spyOn(fs, "open");
		await refused({}, "RESTORE_BACKUP_REFUSED");
		expect(open).not.toHaveBeenCalled();
	});
});
