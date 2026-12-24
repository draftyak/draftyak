import { createHash } from "node:crypto";
import nodeFs, {
	appendFileSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { admitDataFolder } from "../../src/kernel/data-directory.ts";
import type { MasterKey } from "../../src/kernel/master-key.ts";
import { HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import { RecoveryCapsuleFileWrite } from "../../src/recovery/backup-file.ts";
import type { NativeBackupPreparation } from "../../src/recovery/backup-restore.ts";
import { openRecoveryFile, RECOVERY_FILE } from "../../src/recovery/recovery-code.ts";
import { HubStore } from "../../src/store/store.ts";
import {
	AuthorityResetFixture,
	NEW_PIN,
	OLD_PIN,
	requiredAuthorityResetBinding,
} from "./authority-reset-fixture.ts";

const observed = vi.hoisted(() => ({ keys: [] as MasterKey[] }));
// Only the restore opens captured capsule bytes, so these are the keys it owns.
vi.mock("../../src/recovery/recovery-code.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../src/recovery/recovery-code.ts")>();
	return {
		...original,
		openRecoveryBytes(...args: Parameters<typeof original.openRecoveryBytes>) {
			const key = original.openRecoveryBytes(...args);
			observed.keys.push(key);
			return key;
		},
	};
});

type Api = Pick<
	typeof import("../../src/recovery/backup-restore.ts"),
	"closeNativeBackupPreparation" | "prepareNativeBackup" | "resetNativeBackupAuthority"
> &
	Pick<typeof import("../../src/recovery/backup-install.ts"), "installNativeBackup">;
type Moment = "storeClosed" | "recoveryWritten" | "checked";

const nativeBinding = requiredAuthorityResetBinding();
const DATABASE = "draftyak.db";
const INSTALLED = [DATABASE, RECOVERY_FILE, "run"];
const fixtures: AuthorityResetFixture[] = [];
const tokens: NativeBackupPreparation[] = [];
const images: FileHandle[] = [];
const hooks: Partial<Record<Moment, () => void>> = {};
const once = (moment: Moment): void => {
	const hook = hooks[moment];
	delete hooks[moment];
	hook?.();
};
// The looks at the staged image's name since mk.recovery was written. The second one ends the check
// that comes right before the commit.
let looks: number | undefined;
let api: Api;
// Every test restores this one backup into its own folder.
let fixture: AuthorityResetFixture;
let folders = 0;

beforeAll(async () => {
	// The modules keep the original methods they were loaded with, so these come first.
	const close = HubStore.prototype.close;
	vi.spyOn(HubStore.prototype, "close").mockImplementation(function (this: HubStore) {
		close.call(this);
		once("storeClosed");
	});
	const write = RecoveryCapsuleFileWrite.prototype.write;
	vi.spyOn(RecoveryCapsuleFileWrite.prototype, "write").mockImplementation(async function (
		this: RecoveryCapsuleFileWrite,
	) {
		await write.call(this);
		looks = 0;
		once("recoveryWritten");
	});
	const { lstat, open } = fs;
	vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof lstat>) => {
		const stat = await lstat(...args);
		if (looks !== undefined && path.basename(String(args[0])) === "image.db" && ++looks === 2)
			once("checked");
		return stat;
	}) as typeof lstat);
	vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof open>) => {
		const handle = await open(...args);
		if (path.basename(String(args[0])) === "image.db") images.push(handle);
		return handle;
	});
	const restore = await import("../../src/recovery/backup-restore.ts");
	const install = await import("../../src/recovery/backup-install.ts");
	api = { ...restore, ...install };
	fixture = await AuthorityResetFixture.create(nativeBinding, fixtures);
});
afterEach(async () => {
	looks = undefined;
	for (const moment of Object.keys(hooks) as Moment[]) delete hooks[moment];
	for (const token of tokens.splice(0)) await api.closeNativeBackupPreparation(token);
	expect(images.splice(0).every((image) => image.fd === -1)).toBe(true);
});
afterAll(async () => {
	for (const each of fixtures) await each.close();
});

function emptyFolder(): string {
	const folder = path.join(fixture.root, `data-${++folders}`);
	mkdirSync(folder, { mode: 0o700 });
	return folder;
}
async function prepare(
	destination: string,
	recoveryCode: Buffer = fixture.recoveryCode,
): Promise<NativeBackupPreparation> {
	const { artifactFile } = fixture;
	const token = await api.prepareNativeBackup({
		artifactFile,
		destination,
		recoveryCode,
		nativeBinding,
	});
	tokens.push(token);
	return token;
}
interface Staged {
	readonly destination: string;
	readonly token: NativeBackupPreparation;
	readonly image: FileHandle;
	readonly stage: string;
	readonly filename: string;
	/** A free name on the same disk, outside the data folder. */
	readonly outside: string;
}
/** A genuine prepared and reset image, ready to install. */
async function staged(): Promise<Staged> {
	const destination = emptyFolder();
	const token = await prepare(destination);
	await api.resetNativeBackupAuthority(token, NEW_PIN);
	const image = images.at(-1),
		name = readdirSync(destination).find((entry) => entry.startsWith(".backup-image-restore-"));
	if (!image || !name) throw new Error("Staged image not observed");
	const stage = path.join(destination, name);
	const filename = path.join(stage, "image.db");
	return { destination, token, image, stage, filename, outside: `${destination}-outside` };
}
async function refused(operation: Promise<unknown>): Promise<void> {
	const error = await operation.then(
		() => expect.unreachable("operation was not refused"),
		(reason: unknown) => reason,
	);
	expect(error).toMatchObject({
		name: "NativeBackupRestoreError",
		code: "BACKUP_RESTORE_UNAVAILABLE",
		message: "Backup restore unavailable",
	});
	expect(error).not.toHaveProperty("cause");
}
const listing = (folder: string): string[] => readdirSync(folder).toSorted();
const digest = (file: string): string =>
	createHash("sha256").update(readFileSync(file)).digest("hex");
/** What the recovery code alone opens in an installed folder. */
function openInstalled(folder: string): unknown {
	const masterKey = openRecoveryFile(folder, fixture.recoveryCode);
	const filename = path.join(folder, DATABASE);
	const store = new HubStore({ filename, nativeBinding, masterKey, migrations: HUB_NAMESPACES });
	try {
		return store.read((db) =>
			db.get("SELECT epoch,bootstrap_done FROM main.device_authority WHERE singleton=1"),
		);
	} finally {
		store.close();
		masterKey.destroy();
	}
}
/** The folder as a killed process would leave it now, with its modes. */
function copyTree(from: string, to: string): string {
	mkdirSync(to, { mode: lstatSync(from).mode & 0o777 });
	for (const name of readdirSync(from)) {
		const [source, target] = [path.join(from, name), path.join(to, name)];
		const stat = lstatSync(source);
		if (stat.isDirectory()) copyTree(source, target);
		else writeFileSync(target, readFileSync(source), { flag: "wx", mode: stat.mode & 0o777 });
	}
	return to;
}
function tree(folder: string): string[] {
	return readdirSync(folder, { recursive: true, withFileTypes: true })
		.map((entry) => {
			const at = path.join(entry.parentPath, entry.name);
			return `${path.relative(folder, at)} ${entry.isDirectory() ? "folder" : digest(at)}`;
		})
		.toSorted();
}
function held(folder: string): boolean {
	try {
		admitDataFolder(folder, { nativeBinding }).release();
		return false;
	} catch {
		return true;
	}
}
const EXPECTED = { epoch: 2, bootstrap_done: 0 };

describe("installing a reset backup image", () => {
	it("puts the image it reset into place, with the backup's own recovery file", async () => {
		const { destination, token, image, filename } = await staged();
		const key = observed.keys.at(-1);
		const before = lstatSync(filename, { bigint: true }),
			content = digest(filename);
		expect(await api.installNativeBackup(token)).toEqual({ released: true });

		expect(listing(destination)).toEqual(INSTALLED);
		expect(listing(path.join(destination, "run"))).toEqual(["hub.lock"]);
		const database = path.join(destination, DATABASE),
			recovery = path.join(destination, RECOVERY_FILE),
			after = lstatSync(database, { bigint: true });
		for (const field of ["dev", "ino", "size", "mode", "nlink", "mtimeNs"] as const)
			expect(after[field], field).toBe(before[field]);
		expect(digest(database)).toBe(content);
		const capsule = readFileSync(fixture.artifactFile).subarray(45, 139);
		expect(readFileSync(recovery).equals(capsule)).toBe(true);
		if (process.platform !== "win32")
			for (const file of [database, recovery]) expect(lstatSync(file).mode & 0o777).toBe(0o600);

		expect(image.fd).toBe(-1);
		expect(() => key?.derive("db")).toThrow("Hub is locked");
		expect(held(destination)).toBe(false);
		expect(openInstalled(destination)).toEqual(EXPECTED);
		fixture.imagePath = database;
		expect((await fixture.readCopy(NEW_PIN)).pinAccepted).toBe(true);
		expect((await fixture.readCopy(OLD_PIN)).pinAccepted).toBe(false);
		await api.closeNativeBackupPreparation(token);
		expect(listing(destination)).toEqual(INSTALLED);
	});

	it("flushes each new name before the step that relies on it", {
		tags: ["requires:posix"],
	}, async () => {
		const { destination, token, stage } = await staged();
		const { openSync } = nodeFs;
		const flushed: [unknown, string[]][] = [];
		const opening = vi.spyOn(nodeFs, "openSync").mockImplementation((name, flags, mode) => {
			if (name === destination || name === stage) flushed.push([name, listing(destination)]);
			return openSync(name, flags, mode);
		});
		try {
			await api.installNativeBackup(token);
		} finally {
			opening.mockRestore();
		}
		const staging = path.basename(stage);
		expect(flushed).toEqual([
			[stage, [staging, "run"]],
			[destination, [staging, "run"]],
			[destination, [staging, RECOVERY_FILE, "run"]],
			[destination, [staging, ...INSTALLED]],
			[destination, INSTALLED],
		]);
	});

	it("takes only a completed reset, and only once", async () => {
		const destination = emptyFolder();
		for (const raw of [undefined, null, {}, Object.freeze({})])
			await refused(api.installNativeBackup(raw));
		const token = await prepare(destination);
		await refused(api.installNativeBackup(new Proxy(token, {})));
		await refused(api.installNativeBackup(token));
		const resetting = api.resetNativeBackupAuthority(token, NEW_PIN);
		await refused(api.installNativeBackup(token));
		await resetting;
		const installing = api.installNativeBackup(token);
		await refused(api.installNativeBackup(token));
		await installing;
		await refused(api.installNativeBackup(token));
		await refused(api.resetNativeBackupAuthority(token, NEW_PIN));
		expect(listing(destination)).toEqual(INSTALLED);
		expect(openInstalled(destination)).toEqual(EXPECTED);
	});

	it("refuses an image whose reset failed", async () => {
		const destination = emptyFolder();
		const token = await prepare(destination);
		await refused(api.resetNativeBackupAuthority(token, "not-a-pin"));
		await refused(api.installNativeBackup(token));
		await api.closeNativeBackupPreparation(token);
		expect(listing(destination)).toEqual(["run"]);
	});

	it.each<[string, Moment]>([
		[DATABASE, "storeClosed"],
		[RECOVERY_FILE, "storeClosed"],
		[DATABASE, "recoveryWritten"],
		[`${DATABASE}-wal`, "recoveryWritten"],
		["notes.txt", "recoveryWritten"],
	])("refuses beside a foreign %s that appears once %s", async (name, moment) => {
		const { destination, token, stage } = await staged();
		const foreign = path.join(destination, name);
		const written = moment === "recoveryWritten" ? [RECOVERY_FILE] : [];
		hooks[moment] = () => writeFileSync(foreign, "foreign", { flag: "wx", mode: 0o600 });
		await refused(api.installNativeBackup(token));
		expect(listing(destination)).toEqual(
			[path.basename(stage), name, ...written, "run"].toSorted(),
		);
		await api.closeNativeBackupPreparation(token);
		expect(listing(destination)).toEqual([name, "run"].toSorted());
		expect(readFileSync(foreign, "utf8")).toBe("foreign");
	});

	it.each<[string, Moment]>([
		["-wal", "storeClosed"],
		["-shm", "storeClosed"],
		["-journal", "storeClosed"],
		["-wal", "recoveryWritten"],
		["-shm", "recoveryWritten"],
		["-journal", "recoveryWritten"],
	])("refuses an image with a %s file beside it once %s", async (suffix, moment) => {
		const { destination, token, stage, filename } = await staged();
		const sidecar = `${filename}${suffix}`;
		const written = moment === "recoveryWritten" ? [RECOVERY_FILE] : [];
		hooks[moment] = () => writeFileSync(sidecar, "left", { flag: "wx", mode: 0o600 });
		await refused(api.installNativeBackup(token));
		await refused(api.closeNativeBackupPreparation(token));
		expect(listing(destination)).toEqual([path.basename(stage), ...written, "run"]);
		expect(listing(stage)).toEqual(["image.db", path.basename(sidecar)]);
		expect(readFileSync(sidecar, "utf8")).toBe("left");
		rmSync(sidecar);
		await api.closeNativeBackupPreparation(token);
		expect(listing(destination)).toEqual(["run"]);
	});

	it.each<Moment>(["storeClosed", "recoveryWritten", "checked"])(
		"refuses an image that changes in place once %s",
		async (moment) => {
			const { destination, token, filename } = await staged();
			hooks[moment] = () => appendFileSync(filename, "changed");
			await refused(api.installNativeBackup(token));
			expect(hooks).toEqual({});
			if (moment === "checked") expect(looks).toBe(2);
			await api.closeNativeBackupPreparation(token);
			expect(listing(destination)).toEqual(["run"]);
		},
	);

	it.each<Moment>(["storeClosed", "recoveryWritten", "checked"])(
		"refuses an image that is replaced once %s, and removes neither",
		async (moment) => {
			const { destination, token, filename, outside } = await staged();
			hooks[moment] = () => {
				renameSync(filename, outside);
				writeFileSync(filename, readFileSync(outside), { flag: "wx", mode: 0o600 });
			};
			await refused(api.installNativeBackup(token));
			await refused(api.closeNativeBackupPreparation(token));
			expect(existsSync(path.join(destination, DATABASE))).toBe(false);
			expect(digest(filename)).toBe(digest(outside));
			rmSync(filename);
			renameSync(outside, filename);
			await api.closeNativeBackupPreparation(token);
			expect(listing(destination)).toEqual(["run"]);
		},
	);

	it.each<Moment>(["recoveryWritten", "checked"])(
		"refuses an image that gets a second name once %s",
		async (moment) => {
			const { destination, token, filename, outside } = await staged();
			hooks[moment] = () => linkSync(filename, outside);
			await refused(api.installNativeBackup(token));
			await refused(api.closeNativeBackupPreparation(token));
			expect(existsSync(path.join(destination, DATABASE))).toBe(false);
			rmSync(outside);
			await api.closeNativeBackupPreparation(token);
			expect(listing(destination)).toEqual(["run"]);
		},
	);

	it.each<Moment>(["storeClosed", "recoveryWritten"])(
		"refuses when a step reports a failure, once %s, and still cleans up",
		async (moment) => {
			const { destination, token } = await staged();
			hooks[moment] = () => {
				throw new Error("DYTEST step refused");
			};
			await refused(api.installNativeBackup(token));
			expect(existsSync(path.join(destination, DATABASE))).toBe(false);
			await api.closeNativeBackupPreparation(token);
			expect(listing(destination)).toEqual(["run"]);
		},
	);

	it.each(["changed", "cut short"])(
		"refuses a recovery file that is %s before the commit",
		async (kind) => {
			const { destination, token } = await staged();
			const recovery = path.join(destination, RECOVERY_FILE);
			hooks.recoveryWritten = () => {
				if (kind === "cut short") truncateSync(recovery, 40);
				else {
					const bytes = readFileSync(recovery);
					bytes[60] = (bytes[60] ?? 0) ^ 1;
					writeFileSync(recovery, bytes, { flag: "r+" });
				}
			};
			await refused(api.installNativeBackup(token));
			await api.closeNativeBackupPreparation(token);
			expect(listing(destination)).toEqual(["run"]);
		},
	);

	it("waits on Windows while another program has the recovery file open", {
		tags: ["requires:windows"],
	}, async () => {
		const { destination, token } = await staged();
		hooks.recoveryWritten = () => {
			const reader = nodeFs.openSync(path.join(destination, RECOVERY_FILE), "r");
			setTimeout(() => nodeFs.closeSync(reader), 50);
		};
		await api.installNativeBackup(token);
		expect(listing(destination)).toEqual(INSTALLED);
		expect(openInstalled(destination)).toEqual(EXPECTED);
	});

	it.each<[string, Moment]>([
		["replaced", "recoveryWritten"],
		["linked", "recoveryWritten"],
		["replaced", "checked"],
		["linked", "checked"],
	])(
		"refuses a stage that is %s once %s and leaves it alone",
		{ tags: ["requires:posix"] },
		async (kind, moment) => {
			const { destination, token, stage, outside } = await staged();
			hooks[moment] = () => {
				renameSync(stage, outside);
				if (kind === "linked") symlinkSync(outside, stage);
				else copyTree(outside, stage);
			};
			await refused(api.installNativeBackup(token));
			await refused(api.closeNativeBackupPreparation(token));
			expect(existsSync(path.join(destination, DATABASE))).toBe(false);
			expect(listing(outside)).toEqual(["image.db"]);
			rmSync(stage, { recursive: true });
			renameSync(outside, stage);
			await api.closeNativeBackupPreparation(token);
			expect(listing(destination)).toEqual(["run"]);
		},
	);

	it("holds its stage in place on Windows until the image has moved", {
		tags: ["requires:windows"],
	}, async () => {
		const { destination, token, stage, outside } = await staged();
		let denied: unknown;
		hooks.recoveryWritten = () => {
			try {
				renameSync(stage, outside);
			} catch (error) {
				denied = error;
			}
		};
		await api.installNativeBackup(token);
		expect(denied).toBeInstanceOf(Error);
		expect(listing(destination)).toEqual(INSTALLED);
	});

	it.each<[string, Moment]>([
		["copied", "recoveryWritten"],
		["moved", "recoveryWritten"],
		["moved", "checked"],
	])(
		"refuses once its data folder is another, with everything %s into it, from %s",
		{ tags: ["requires:posix"] },
		async (kind, moment) => {
			const { destination, token, outside } = await staged();
			const moveAll = (from: string, to: string): void => {
				for (const name of readdirSync(from))
					renameSync(path.join(from, name), path.join(to, name));
			};
			hooks[moment] = () => {
				renameSync(destination, outside);
				if (kind === "copied") copyTree(outside, destination);
				else {
					mkdirSync(destination, { mode: 0o700 });
					moveAll(outside, destination);
				}
			};
			await refused(api.installNativeBackup(token));
			await refused(api.closeNativeBackupPreparation(token));
			for (const folder of [destination, outside])
				expect(existsSync(path.join(folder, DATABASE))).toBe(false);
			if (kind === "moved") moveAll(destination, outside);
			rmSync(destination, { recursive: true });
			renameSync(outside, destination);
			await api.closeNativeBackupPreparation(token);
			expect(listing(destination)).toEqual(["run"]);
		},
	);

	it.each<Moment>(["recoveryWritten", "checked"])(
		"refuses once the folder's lock file is replaced after %s",
		{ tags: ["requires:posix"] },
		async (moment) => {
			const { destination, token, outside } = await staged();
			const lock = path.join(destination, "run", "hub.lock");
			hooks[moment] = () => {
				renameSync(lock, outside);
				writeFileSync(lock, "", { mode: 0o600 });
			};
			await refused(api.installNativeBackup(token));
			await refused(api.closeNativeBackupPreparation(token));
			expect(existsSync(path.join(destination, DATABASE))).toBe(false);
			renameSync(outside, lock);
			await api.closeNativeBackupPreparation(token);
			expect(listing(destination)).toEqual(["run"]);
		},
	);
});

describe("closing during an install", () => {
	it.each<Moment>(["storeClosed", "recoveryWritten"])(
		"ends an install that has not committed, once %s, and frees the folder for another",
		async (moment) => {
			const { destination, token, image } = await staged();
			const key = observed.keys.at(-1);
			let closing: Promise<void> | undefined;
			hooks[moment] = () => {
				closing = api.closeNativeBackupPreparation(token);
			};
			await refused(api.installNativeBackup(token));
			expect(closing).toBeDefined();
			await closing;
			expect(listing(destination)).toEqual(["run"]);
			expect(image.fd).toBe(-1);
			expect(() => key?.derive("db")).toThrow("Hub is locked");
			const next = await prepare(destination);
			await api.resetNativeBackupAuthority(next, NEW_PIN);
			await api.installNativeBackup(next);
			expect(openInstalled(destination)).toEqual(EXPECTED);
		},
	);

	it("joins the release once the database is in place", async () => {
		const { destination, token, image } = await staged();
		const { sync } = image;
		let closing: Promise<void> | undefined;
		vi.spyOn(image, "sync").mockImplementationOnce(() => {
			expect(existsSync(path.join(destination, DATABASE))).toBe(true);
			closing = api.closeNativeBackupPreparation(token);
			return sync.call(image);
		});
		await api.installNativeBackup(token);
		expect(closing).toBeDefined();
		await closing;
		expect(listing(destination)).toEqual(INSTALLED);
		expect(openInstalled(destination)).toEqual(EXPECTED);
	});

	it.each(["image flush", "stage removal", "lock release"])(
		"reports the installed hub and keeps its lock when the %s fails, until a retry",
		async (step) => {
			const { destination, token, image, stage } = await staged();
			const foreign = path.join(destination, "run", "foreign");
			const failing = step === "image flush" ? vi.spyOn(image, "sync") : vi.spyOn(fs, "rmdir");
			// The lock is given back only from a run folder that holds nothing else.
			if (step === "lock release") hooks.recoveryWritten = () => writeFileSync(foreign, "");
			else failing.mockRejectedValue(new Error("DYTEST release refused"));
			try {
				expect(await api.installNativeBackup(token)).toEqual({ released: false });
				await refused(api.closeNativeBackupPreparation(token));
				const left = step === "lock release" ? [] : [path.basename(stage)];
				expect(listing(destination)).toEqual([...left, ...INSTALLED].toSorted());
				expect(held(destination)).toBe(true);
			} finally {
				failing.mockRestore();
				rmSync(foreign, { force: true });
			}
			// Another restore finishes the release first, then finds the installed hub.
			if (step === "stage removal") await refused(prepare(destination));
			else await api.closeNativeBackupPreparation(token);
			expect(listing(destination)).toEqual(INSTALLED);
			expect(held(destination)).toBe(false);
			expect(openInstalled(destination)).toEqual(EXPECTED);
		},
	);
});

describe("the rename that commits an install", () => {
	const actual = nodeFs.renameSync;
	const failure = (code: string): Error => Object.assign(new Error("DYTEST rename"), { code });
	/** Answers each rename of the staged image; undefined performs it. */
	function answering(
		answer: (call: number, perform: () => void) => Error | undefined,
	): () => number {
		let calls = 0;
		vi.spyOn(nodeFs, "renameSync").mockImplementation((from, to) => {
			let performed = false;
			const perform = (): void => {
				if (!performed) actual(from, to);
				performed = true;
			};
			const error = answer(++calls, perform);
			if (error) throw error;
			perform();
		});
		syncBuiltinESMExports();
		return () => calls;
	}
	afterEach(() => {
		vi.mocked(nodeFs.renameSync).mockRestore();
		syncBuiltinESMExports();
	});

	it("counts by its effect, not by its report", async () => {
		const { destination, token } = await staged();
		const calls = answering((_call, perform) => {
			perform();
			return failure("EIO");
		});
		await api.installNativeBackup(token);
		expect(calls()).toBe(1);
		expect(listing(destination)).toEqual(INSTALLED);
		expect(openInstalled(destination)).toEqual(EXPECTED);
	});

	it("is tried again only where Windows can refuse it for a moment", async () => {
		const { destination, token } = await staged();
		const calls = answering((call) => (call < 3 ? failure("EBUSY") : undefined));
		if (process.platform === "win32") {
			await api.installNativeBackup(token);
			expect(calls()).toBe(3);
			expect(listing(destination)).toEqual(INSTALLED);
			return;
		}
		await refused(api.installNativeBackup(token));
		expect(calls()).toBe(1);
		await api.closeNativeBackupPreparation(token);
		expect(listing(destination)).toEqual(["run"]);
	});

	it("never overwrites a database that appears before a later try", async () => {
		const { destination, token } = await staged();
		const database = path.join(destination, DATABASE);
		const calls = answering(() => {
			writeFileSync(database, "foreign", { flag: "wx", mode: 0o600 });
			return failure("EPERM");
		});
		await refused(api.installNativeBackup(token));
		expect(calls()).toBe(1);
		await api.closeNativeBackupPreparation(token);
		expect(listing(destination)).toEqual([DATABASE, "run"]);
		expect(readFileSync(database, "utf8")).toBe("foreign");
	});

	it("leaves a clean folder when it never succeeds", async () => {
		const { destination, token } = await staged();
		const calls = answering(() => failure("EACCES"));
		await refused(api.installNativeBackup(token));
		expect(calls()).toBe(process.platform === "win32" ? 9 : 1);
		await refused(api.installNativeBackup(token));
		await api.closeNativeBackupPreparation(token);
		expect(listing(destination)).toEqual(["run"]);
	});
});

describe("a restore over an interrupted one", () => {
	it("completes from every point at which the first could stop", async () => {
		const destination = emptyFolder();
		const stopped: [string, string][] = [];
		const stop = (point: string): string => {
			const folder = copyTree(destination, `${destination}-stopped-${stopped.length}`);
			stopped.push([point, folder]);
			return folder;
		};
		const token = await prepare(destination);
		const stage = readdirSync(stop("validated")).find((name) => name.startsWith(".backup-"));
		if (!stage) throw new Error("Stage not observed");
		truncateSync(path.join(stop("copying the image"), stage, "image.db"), 4096);
		const emptied = path.join(stop("creating the stage"), stage);
		for (const name of readdirSync(emptied)) rmSync(path.join(emptied, name));
		await api.resetNativeBackupAuthority(token, NEW_PIN);
		stop("reset");
		hooks.storeClosed = () => {
			stop("store closed");
		};
		hooks.recoveryWritten = () => {
			truncateSync(path.join(stop("creating mk.recovery"), RECOVERY_FILE), 0);
			truncateSync(path.join(stop("writing mk.recovery"), RECOVERY_FILE), 40);
			stop("mk.recovery written");
		};
		const image = images.at(-1),
			sync = image?.sync;
		if (!image || !sync) throw new Error("Image handle not observed");
		let committed = "";
		vi.spyOn(image, "sync").mockImplementationOnce(() => {
			committed = copyTree(destination, `${destination}-committed`);
			return sync.call(image);
		});
		await api.installNativeBackup(token);

		expect(stopped).toHaveLength(8);
		for (const [point, folder] of stopped) {
			const next = await prepare(folder);
			await api.resetNativeBackupAuthority(next, NEW_PIN);
			await api.installNativeBackup(next);
			expect(listing(folder), point).toEqual(INSTALLED);
			expect(openInstalled(folder), point).toEqual(EXPECTED);
		}
		// Once the database has its name, the folder is a hub that no restore touches.
		expect(listing(committed)).toEqual([stage, ...INSTALLED].toSorted());
		const before = tree(committed);
		await refused(prepare(committed));
		expect(tree(committed)).toEqual(before);
		expect(openInstalled(committed)).toEqual(EXPECTED);
	}, 180_000);

	it("changes nothing until the new backup is proved and the folder is free", async () => {
		const { destination, token } = await staged();
		const folder = `${destination}-interrupted`;
		hooks.recoveryWritten = () => {
			copyTree(destination, folder);
		};
		await api.installNativeBackup(token);
		const before = tree(folder);
		expect(listing(folder)).toContain(RECOVERY_FILE);

		const wrong = Buffer.from(fixture.recoveryCode);
		wrong[0] = (wrong[0] ?? 0) ^ 1;
		await refused(prepare(folder, wrong));
		expect(tree(folder)).toEqual(before);

		const holder = admitDataFolder(folder, { nativeBinding });
		try {
			await refused(prepare(folder));
			expect(tree(folder)).toEqual(before);
		} finally {
			holder.release();
		}
		const next = await prepare(folder);
		expect(existsSync(path.join(folder, RECOVERY_FILE))).toBe(false);
		await api.closeNativeBackupPreparation(next);
		expect(listing(folder)).toEqual(["run"]);
	});

	it("refuses a folder with anything else in it, untouched", async () => {
		const { destination, token, stage } = await staged();
		const folder = `${destination}-mixed`;
		hooks.recoveryWritten = () => {
			copyTree(destination, folder);
		};
		await api.installNativeBackup(token);
		writeFileSync(path.join(folder, "notes.txt"), "mine");
		// An installed hub is never a leftover, with or without an empty stage.
		for (const [target, beside] of [
			[folder, undefined],
			[destination, undefined],
			[destination, stage],
		] as const) {
			if (beside) mkdirSync(beside, { mode: 0o700 });
			const before = tree(target);
			await refused(prepare(target));
			expect(tree(target)).toEqual(before);
		}
	});
});
