import { createHash, randomBytes } from "node:crypto";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeBackupDeliveryFile } from "../../src/recovery/backup-delivery-file.ts";
import { HubStore } from "../../src/store/store.ts";
import { type SessionFixture, sessionFixture } from "../lifecycle/session-helpers.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function scratch(): string {
	const folder = realpathSync.native(
		mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "draftyak-delivery-")),
	);
	cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
	return folder;
}
const BYTES = randomBytes(200_000);
const facts = (bytes: Uint8Array) => ({
	byteLength: bytes.byteLength,
	sha256: createHash("sha256").update(bytes).digest("hex"),
});
async function* source(bytes: Uint8Array, failing = false): AsyncGenerator<Uint8Array> {
	for (let at = 0; at < bytes.byteLength; at += 65_536) yield bytes.subarray(at, at + 65_536);
	if (failing) throw new Error("DYTEST source failed");
}

describe("the file of a finished backup", () => {
	it("is private, gives back exactly its bytes and is deleted at the end", async () => {
		const folder = scratch();
		const file = await writeBackupDeliveryFile(folder, source(BYTES), facts(BYTES));
		const [name, ...rest] = readdirSync(folder);
		expect([name, rest]).toEqual([expect.stringMatching(/^\.backup-delivery-[0-9a-f]{32}$/), []]);
		expect(readFileSync(path.join(folder, name ?? ""))).toEqual(BYTES);
		expect(file).toMatchObject(facts(BYTES));
		expect(await file.read(100_000, 70_000)).toEqual(BYTES.subarray(100_000, 170_000));
		await expect(file.read(199_999, 2)).rejects.toMatchObject({ code: "BACKUP_FILE_UNAVAILABLE" });
		await file.remove();
		expect(readdirSync(folder)).toEqual([]);
		await expect(file.read(0, 1)).rejects.toMatchObject({ code: "BACKUP_FILE_UNAVAILABLE" });
		await file.remove();
	});

	it.each([
		["a shorter source", source(BYTES.subarray(1)), facts(BYTES)],
		["a longer source", source(BYTES), facts(BYTES.subarray(1))],
		["other bytes", source(randomBytes(BYTES.byteLength)), facts(BYTES)],
		["a source that fails", source(BYTES, true), facts(BYTES)],
	])("is never offered after %s, and leaves nothing", async (_name, bytes, expected) => {
		const folder = scratch();
		await expect(writeBackupDeliveryFile(folder, bytes, expected)).rejects.toMatchObject({
			message: "Backup file unavailable",
		});
		expect(readdirSync(folder)).toEqual([]);
	});
});

describe("the next start of a hub", () => {
	const HEX = "0123456789abcdef".repeat(2);
	/** Plants entries in the data folder of a hub that has run before, and starts it again. */
	async function plant(
		place: (files: SessionFixture, add: Add) => void,
		start = async (files: SessionFixture): Promise<void> => (await files.open()).close(),
	): Promise<SessionFixture> {
		const files = sessionFixture("draftyak-delivery-");
		cleanups.push(() => files.remove());
		await (await files.open()).close();
		place(files, (...parts) => {
			const filename = path.join(files.folder, ...parts);
			mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
			writeFileSync(filename, "DYTEST", { mode: 0o600 });
			return filename;
		});
		await start(files);
		return files;
	}
	type Add = (...parts: string[]) => string;
	const kept = (files: SessionFixture): string[] =>
		readdirSync(files.folder)
			.filter((name) => name.startsWith(".backup-"))
			.toSorted();

	it("removes what a crash left of a backup", async () => {
		const files = await plant((_files, add) => {
			add(`.backup-delivery-${HEX}`);
			for (const name of ["template.db", "content.db", "image.db", "image.db-wal", "image.db-shm"])
				add(".backup-image-aB3xY9", name);
			mkdirSync(path.join(_files.folder, ".backup-image-000000"), { mode: 0o700 });
		});
		expect(kept(files)).toEqual([]);
	});

	it("removes it before an upgrade, which may need its room, but not for a wrong key", async () => {
		await plant(
			(_files, add) => {
				add(`.backup-delivery-${HEX}`);
				add(".backup-image-aB3xY9", "image.db");
			},
			async (files) => {
				const wrong = files.open({ masterKey: files.otherKey() });
				await expect(wrong).rejects.toMatchObject({ code: "UNLOCK_REFUSED" });
				expect(kept(files)).toHaveLength(2);
				const full = new Error("DYTEST disk full");
				vi.spyOn(HubStore.prototype, "upgrade").mockRejectedValueOnce(full);
				await expect(files.open()).rejects.toMatchObject({ code: "STORE_UNAVAILABLE" });
				expect(kept(files)).toEqual([]);
			},
		);
	});

	it("leaves everything that isn't its own work, and never follows a link", async () => {
		let outside = "";
		const files = await plant((fixture, add) => {
			outside = fixture.scratch();
			writeFileSync(path.join(outside, "image.db"), "DYTEST", { mode: 0o600 });
			writeFileSync(path.join(outside, "mail.txt"), "DYTEST", { mode: 0o600 });
			add(`.backup-delivery-${HEX.slice(1)}`);
			add(`.backup-delivery-${HEX}.txt`);
			add(`.backup-delivery-${HEX}`, "inside.txt");
			linkSync(
				path.join(outside, "mail.txt"),
				path.join(fixture.folder, `.backup-delivery-${[...HEX].toReversed().join("")}`),
			);
			symlinkSync(outside, path.join(fixture.folder, ".backup-image-aaaaaa"), "junction");
			add(".backup-image-bbbbbb", "image.db");
			add(".backup-image-bbbbbb", "notes.txt");
			add(".backup-image-cccccc", "image.db", "inside.txt");
			add(".backup-image-restore-0f8fad5b", "image.db");
		});
		expect(kept(files)).toHaveLength(8);
		expect(readdirSync(outside).toSorted()).toEqual(["image.db", "mail.txt"]);
		expect(readdirSync(path.join(files.folder, ".backup-image-bbbbbb"))).toHaveLength(2);
		expect(existsSync(path.join(files.folder, ".backup-image-restore-0f8fad5b", "image.db"))).toBe(
			true,
		);
	});

	it("still treats a waiting file without a database as a lost database", async () => {
		const files = sessionFixture("draftyak-delivery-");
		cleanups.push(() => files.remove());
		writeFileSync(path.join(files.folder, `.backup-delivery-${HEX}`), "DYTEST");
		await expect(files.open()).rejects.toMatchObject({ code: "HUB_STATE_INCOMPLETE" });
		expect(kept(files)).toHaveLength(1);
	});
});
