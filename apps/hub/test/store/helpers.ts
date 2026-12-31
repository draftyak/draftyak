import { randomBytes } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { HubStore } from "../../src/store/store.ts";

const require = createRequire(import.meta.url);
const header = (
	process.report.getReport() as unknown as { header: { glibcVersionRuntime?: string } }
).header;
const platform =
	process.platform === "linux" && !header.glibcVersionRuntime ? "linuxmusl" : process.platform;
export const nativeBinding: string = path.join(
	path.dirname(require.resolve("better-sqlite3-multiple-ciphers/package.json")),
	"prebuilds",
	`${platform}-${process.arch}.node`,
);
export const migrations: string = path.resolve(import.meta.dirname, "../../src/store/migrations");

/**
 * Writes straight into a file that a store has open, past SQLite. File times move in steps of the
 * system's clock, so it writes until the file has a new one.
 */
export function overwrite(file: string, bytes: Uint8Array, at = 0): void {
	const time = (): bigint => statSync(file, { bigint: true }).mtimeNs,
		before = time(),
		descriptor = openSync(file, "r+");
	try {
		do {
			writeSync(descriptor, bytes, 0, bytes.length, at);
		} while (time() === before);
	} finally {
		closeSync(descriptor);
	}
}

export async function fixture(masterBytes?: Uint8Array): Promise<{
	dir: string;
	filename: string;
	key: MasterKey;
	store: HubStore;
	/** The fixture's trusted folders; a reopen passes them again. */
	migrations: Readonly<Record<string, string>>;
}> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "draftyak-store-"));
	const filename = path.join(dir, "draftyak.db");
	const key = new MasterKey(masterBytes ?? randomBytes(32));
	const folders = Object.freeze({
		audit: path.join(migrations, "audit"),
		fixture: path.join(dir, "rows"),
		...Object.fromEntries(
			["demo", "unsafe", "forbidden", "rebuild", "linked"].map((name) => [
				name,
				path.join(dir, "sql"),
			]),
		),
		bom: path.join(dir, "bom"),
		shadows: path.join(dir, "shadows"),
	});
	const store = new HubStore({
		filename,
		nativeBinding,
		masterKey: key,
		create: true,
		migrations: folders,
	});
	await store.migrate("audit");
	mkdirSync(path.join(dir, "sql"));
	const rows = path.join(dir, "rows");
	mkdirSync(rows);
	writeFileSync(
		path.join(rows, "0001_rows.sql"),
		"CREATE TABLE test_rows(id TEXT PRIMARY KEY, created_at INTEGER NOT NULL) STRICT;",
	);
	await store.migrate("fixture");
	return { dir, filename, key, store, migrations: folders };
}
