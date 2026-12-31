import {
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	clearBackupLeftovers,
	clearRestoreLeftover,
	createBackupFolder,
	inspectRestoreDestination,
	newRestoreStageName,
	removeBackupFolder,
} from "../../src/recovery/backup-leftover.ts";

afterEach(() => {
	vi.restoreAllMocks();
});

const STAGE = ".backup-image-restore-0b7d5f9e-6f0a-4c7e-9d5b-1f2e3a4b5c6d";
const OTHER_STAGE = ".backup-image-restore-5a1c7e30-2b4d-4f6a-8c9e-0d1f2a3b4c5d";
const IMAGE = `${STAGE}/image.db`;
const LOCK = "run/hub.lock";
const RECOVERY = "mk.recovery";

/** Paths with their content; a path that ends in a slash is an empty folder. */
type Tree = Readonly<Record<string, string>>;
function destination(tree: Tree = {}): string {
	const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "draftyak-leftover-")));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const folder = path.join(root, "data");
	mkdirSync(folder, { mode: 0o700 });
	for (const [name, content] of Object.entries(tree)) put(folder, name, content);
	return folder;
}
function put(folder: string, name: string, content: string): void {
	const at = path.join(folder, name);
	mkdirSync(name.endsWith("/") ? at : path.dirname(at), { recursive: true, mode: 0o700 });
	if (!name.endsWith("/")) writeFileSync(at, content, { flag: "wx", mode: 0o600 });
}
function contents(folder: string, prefix = ""): Record<string, string> {
	const tree: Record<string, string> = {};
	for (const name of readdirSync(folder).toSorted()) {
		const at = path.join(folder, name);
		if (lstatSync(at).isDirectory()) {
			tree[`${prefix}${name}/`] = "";
			Object.assign(tree, contents(at, `${prefix}${name}/`));
		} else tree[`${prefix}${name}`] = readFileSync(at, "utf8");
	}
	return tree;
}
const refused = (folder: string): Promise<void> =>
	expect(inspectRestoreDestination(folder)).rejects.toThrow("Restore destination refused");

const capsule = "c".repeat(94);
const complete: Tree = { [LOCK]: "", [IMAGE]: "image", [RECOVERY]: capsule };

it("names each stage so that a later restore recognizes it", async () => {
	const names = [newRestoreStageName(), newRestoreStageName()];
	expect(new Set(names).size).toBe(2);
	for (const name of names) {
		const folder = destination({ [LOCK]: "", [`${name}/`]: "" });
		expect((await inspectRestoreDestination(folder)).stage?.path).toBe(path.join(folder, name));
	}
});

it.each<[string, Tree]>([
	["nothing", {}],
	["an unlocked run/", { "run/": "" }],
	["run/ with its lock file", { [LOCK]: "" }],
	["an empty stage", { [LOCK]: "", [`${STAGE}/`]: "" }],
	["a staged image", { [LOCK]: "", [IMAGE]: "image" }],
	[
		"a staged image with SQLite's own files",
		{
			[LOCK]: "",
			[IMAGE]: "image",
			[`${IMAGE}-wal`]: "wal",
			[`${IMAGE}-shm`]: "shm",
			[`${IMAGE}-journal`]: "journal",
		},
	],
	["an empty mk.recovery beside a staged image", { ...complete, [RECOVERY]: "" }],
	["a partly written mk.recovery beside a staged image", { ...complete, [RECOVERY]: "partial" }],
	["a complete mk.recovery beside a staged image", complete],
])("accepts %s and clears no more than that", async (_name, tree) => {
	const folder = destination(tree);
	const before = contents(folder);
	const leftover = await inspectRestoreDestination(folder);
	expect(contents(folder)).toEqual(before);
	await clearRestoreLeftover(folder, leftover);
	const kept = Object.entries(before).filter(([name]) => name.startsWith("run/"));
	expect(contents(folder)).toEqual(Object.fromEntries(kept));
	await clearRestoreLeftover(folder, await inspectRestoreDestination(folder));
});

it.each<[string, Tree]>([
	["a database", { ...complete, "draftyak.db": "database" }],
	["a database's write-ahead log", { [LOCK]: "", "draftyak.db-wal": "wal" }],
	["installed plugins", { [LOCK]: "", "plugins/": "" }],
	["a foreign file", { ...complete, "notes.txt": "mine" }],
	["a foreign file alone", { "notes.txt": "mine" }],
	["mk.recovery alone", { [RECOVERY]: capsule }],
	["mk.recovery without a stage", { [LOCK]: "", [RECOVERY]: capsule }],
	["mk.recovery beside an empty stage", { [LOCK]: "", [`${STAGE}/`]: "", [RECOVERY]: capsule }],
	["a stage without run/", { [IMAGE]: "image" }],
	["two stages", { ...complete, [`${OTHER_STAGE}/`]: "" }],
	["a backup's own image folder", { [LOCK]: "", ".backup-image-a1B2c3/image.db": "image" }],
	["a stage-like name", { [LOCK]: "", ".backup-image-restore-old/image.db": "image" }],
	["a longer stage name", { [LOCK]: "", [`${STAGE}.old/image.db`]: "image" }],
	["a prefixed stage name", { [LOCK]: "", [`old${STAGE}/image.db`]: "image" }],
	["a file named as a stage", { [LOCK]: "", [STAGE]: "file" }],
	["a foreign file in the stage", { ...complete, [`${STAGE}/notes.txt`]: "mine" }],
	["a stage with only a write-ahead log", { [LOCK]: "", [`${IMAGE}-wal`]: "wal" }],
	["a folder named image.db", { [LOCK]: "", [`${IMAGE}/`]: "" }],
	["a folder named mk.recovery", { [LOCK]: "", [IMAGE]: "image", [`${RECOVERY}/`]: "" }],
	["a longer mk.recovery", { ...complete, [RECOVERY]: `${capsule}c` }],
	["a file named run", { run: "file" }],
	["another file in run/", { ...complete, "run/hub.sock": "" }],
	["a lock file with content", { ...complete, [LOCK]: "1234" }],
	["a folder named hub.lock", { [`${LOCK}/`]: "" }],
])("refuses %s and changes nothing", async (_name, tree) => {
	const folder = destination(tree);
	const before = contents(folder);
	await refused(folder);
	expect(contents(folder)).toEqual(before);
});

it.each([IMAGE, `${IMAGE}-wal`, RECOVERY, LOCK])("refuses %s under a second name", async (name) => {
	const folder = destination({ ...complete, [`${IMAGE}-wal`]: "wal" });
	const second = path.join(path.dirname(folder), "second-name");
	linkSync(path.join(folder, name), second);
	const before = contents(folder);
	await refused(folder);
	expect(contents(folder)).toEqual(before);
	expect(readFileSync(second, "utf8")).toBe(before[name]);
});

it.each(["run", STAGE])("refuses a linked %s folder", async (name) => {
	const folder = destination(complete);
	const outside = path.join(path.dirname(folder), "outside");
	renameSync(path.join(folder, name), outside);
	symlinkSync(outside, path.join(folder, name), "junction");
	const before = contents(outside);
	await refused(folder);
	expect(contents(outside)).toEqual(before);
	expect(lstatSync(path.join(folder, name)).isSymbolicLink()).toBe(true);
});

it.each([IMAGE, RECOVERY, LOCK])(
	"refuses a linked %s",
	{ tags: ["requires:symlink-privilege"] },
	async (name) => {
		const folder = destination(complete);
		const outside = path.join(path.dirname(folder), "outside");
		renameSync(path.join(folder, name), outside);
		symlinkSync(outside, path.join(folder, name), "file");
		await refused(folder);
		expect(existsSync(outside)).toBe(true);
	},
);

it.each([
	[STAGE, 0o755],
	[IMAGE, 0o640],
	[RECOVERY, 0o644],
])(
	"refuses %s that others may read (mode %i)",
	{ tags: ["requires:posix"] },
	async (name, mode) => {
		const folder = destination(complete);
		chmodSync(path.join(folder, name), mode);
		await refused(folder);
	},
);

it.each([RECOVERY, IMAGE])("does not remove a replaced %s", async (name) => {
	const folder = destination(complete);
	const leftover = await inspectRestoreDestination(folder);
	const at = path.join(folder, name);
	renameSync(at, path.join(path.dirname(folder), "moved"));
	writeFileSync(at, "replacement", { mode: 0o600 });
	await expect(clearRestoreLeftover(folder, leftover)).rejects.toThrow(
		"Restore destination refused",
	);
	expect(readFileSync(at, "utf8")).toBe("replacement");
	expect(existsSync(path.join(folder, IMAGE))).toBe(true);
});

it.each(["a link", "another folder"])("does not remove a stage replaced by %s", async (kind) => {
	const folder = destination({ [LOCK]: "", [`${STAGE}/`]: "" });
	const leftover = await inspectRestoreDestination(folder);
	const stage = path.join(folder, STAGE);
	const outside = path.join(path.dirname(folder), "outside");
	renameSync(stage, outside);
	if (kind === "a link") symlinkSync(outside, stage, "junction");
	else mkdirSync(stage, { mode: 0o700 });
	await expect(clearRestoreLeftover(folder, leftover)).rejects.toThrow(
		"Restore destination refused",
	);
	expect(lstatSync(stage).isSymbolicLink()).toBe(kind === "a link");
	expect(existsSync(outside)).toBe(true);
});

it("removes mk.recovery first, and is accepted again wherever it stops", async () => {
	const tree = { ...complete, [`${IMAGE}-wal`]: "wal", [`${IMAGE}-shm`]: "shm" };
	const removed: string[] = [];
	const { unlink, rmdir } = fs;
	let left = 0;
	const observe =
		(remove: (name: string) => Promise<void>) =>
		async (name: unknown): Promise<void> => {
			if (left === 0) throw new Error("DYTEST interrupted");
			left--;
			await remove(name as string);
			removed.push(path.basename(name as string));
		};
	vi.spyOn(fs, "unlink").mockImplementation(observe(unlink));
	vi.spyOn(fs, "rmdir").mockImplementation(observe(rmdir));
	for (let steps = 0; steps < 5; steps++) {
		const folder = destination(tree);
		left = steps;
		await expect(
			clearRestoreLeftover(folder, await inspectRestoreDestination(folder)),
		).rejects.toThrow("DYTEST interrupted");
		expect(readdirSync(folder)).toContain(STAGE);
		left = 5;
		await clearRestoreLeftover(folder, await inspectRestoreDestination(folder));
		expect(contents(folder)).toEqual({ "run/": "", [LOCK]: "" });
	}
	expect(removed.slice(0, 5)).toEqual([
		RECOVERY,
		"image.db-shm",
		"image.db-wal",
		"image.db",
		STAGE,
	]);
});

const COPY = ".backup-image-a1B2c3";
const OTHERS = [".backup-image-000000", ".backup-image-zZ9y8X"];
const image: Tree = { "image.db": "image", "image.db-wal": "wal" };
const within = (folder: string, held: Tree): Tree =>
	Object.fromEntries(Object.entries(held).map(([name, content]) => [`${folder}/${name}`, content]));
/** A hub, and a restore's stage, which only the next restore may remove. */
const hub: Tree = { ...complete, "draftyak.db": "database", "snapshots/": "" };

it("removes every copy that interrupted backups left, and nothing else", () => {
	const near: Tree = {
		".backup-image-a1B2c/image.db": "too short",
		".backup-image-a1B2c34/image.db": "too long",
		".backup-image-a1B2c_/image.db": "another sign",
		"old.backup-image-a1B2c3/image.db": "a prefix",
	};
	const files = ["template.db", "content.db", "image.db"].flatMap((name) =>
		["", "-wal", "-shm", "-journal"].map((suffix) => [name + suffix, "copy"]),
	);
	const folder = destination({
		...hub,
		...near,
		...within(COPY, Object.fromEntries(files)),
		// Cut short while it was being made, and while it was being removed.
		[`${OTHERS[0]}/`]: "",
		[`${OTHERS[1]}/content.db-wal`]: "wal",
	});
	const kept = contents(destination({ ...hub, ...near }));
	for (let pass = 0; pass < 2; pass++) {
		expect(clearBackupLeftovers(folder)).toBe(true);
		expect(contents(folder)).toEqual(kept);
	}
});

it("leaves a running backup's copy alone until that backup is over", () => {
	const folder = destination({ ...hub, ...within(COPY, image) });
	const running = createBackupFolder(folder);
	put(running, "image.db", "image");
	const kept = contents(
		destination({ ...hub, ...within(path.basename(running), { "image.db": "image" }) }),
	);
	expect(clearBackupLeftovers(folder)).toBe(false);
	expect(() => removeBackupFolder(running)).toThrow();
	expect(clearBackupLeftovers(folder)).toBe(false);
	expect(contents(folder)).toEqual(kept);
	rmSync(path.join(running, "image.db"));
	removeBackupFolder(running);
	expect(clearBackupLeftovers(folder)).toBe(true);
	expect(contents(folder)).toEqual(contents(destination(hub)));
});

it("removes what a backup was making when the hub stopped", async () => {
	const folder = destination(hub);
	put(createBackupFolder(folder), "image.db", "image");
	vi.resetModules();
	const restarted = await import("../../src/recovery/backup-leftover.ts");
	expect(restarted.clearBackupLeftovers).not.toBe(clearBackupLeftovers);
	expect(restarted.clearBackupLeftovers(folder)).toBe(true);
	expect(contents(folder)).toEqual(contents(destination(hub)));
});

it.each([".DS_Store", "more/image.db"])("removes a copy beside a foreign %s", (name) => {
	const foreign: Tree = { [name]: "foreign" };
	const folder = destination({ ...hub, ...within(COPY, { ...image, ...foreign }) });
	expect(clearBackupLeftovers(folder)).toBe(true);
	expect(contents(folder)).toEqual(contents(destination({ ...hub, ...within(COPY, foreign) })));
});

it.each<[string, (folder: string) => void]>([
	[
		"whose copy has a second name",
		(folder) => linkSync(path.join(folder, COPY, "image.db"), path.join(folder, "second-name")),
	],
	["with a folder in place of a copy", (folder) => put(folder, `${COPY}/template.db/`, "")],
	[
		"that is a file",
		(folder) => {
			renameSync(path.join(folder, COPY), path.join(folder, "elsewhere"));
			put(folder, COPY, "file");
		},
	],
])("reports a backup's folder %s and removes all others", (_name, change) => {
	const folder = destination({ ...hub, ...within(COPY, image) });
	change(folder);
	const kept = contents(folder);
	for (const other of OTHERS)
		for (const [name, content] of Object.entries(within(other, image))) put(folder, name, content);
	expect(() => clearBackupLeftovers(folder)).toThrow("Restore destination refused");
	expect(contents(folder)).toEqual(kept);
});

it("reports a backup's folder that is a link, and touches nothing behind it", () => {
	const folder = destination({ ...hub, ...within(COPY, image) });
	const outside = path.join(path.dirname(folder), "outside");
	renameSync(path.join(folder, COPY), outside);
	symlinkSync(outside, path.join(folder, COPY), "junction");
	expect(() => clearBackupLeftovers(folder)).toThrow("Restore destination refused");
	expect(contents(outside)).toEqual(image);
	expect(lstatSync(path.join(folder, COPY)).isSymbolicLink()).toBe(true);
});
