import fs from "node:fs";
import path from "node:path";
import { DATABASE_FILE_SUFFIXES, flushDirectory } from "../store/durable-file.ts";
import type { HubStore } from "../store/store.ts";

/** The one name that keeps the database of an interrupted first start, in the data folder. */
export const UNFINISHED_DATABASE = "draftyak.db.unfinished";

const JOURNAL = "-journal";
const SIDE_FILES = DATABASE_FILE_SUFFIXES.filter((suffix) => suffix !== "");
// The size of the database's pages: a rollback journal no larger than one holds none of them.
const PAGE_BYTES = 4096;
// An unused database has only a few pages, a hub's has hundreds, even if its first one is still old.
const UNUSED_BYTES = 16 * PAGE_BYTES;
// The migrator makes these two before the transaction of the very first schema, the audit's.
const ANYTHING_ELSE =
	"SELECT 1 AS found FROM main.sqlite_schema WHERE tbl_name NOT IN ('_migrations_audit','_migrations_audit_lock') LIMIT 1";

const statOf = (name: string): fs.Stats | undefined =>
	fs.lstatSync(name, { throwIfNoEntry: false });

/** Whether an open database stopped before its first schema, so it never was a hub's. */
export const neverUsed = (store: HubStore): boolean =>
	store.read((db) => db.get(ANYTHING_ELSE)) === undefined;

export interface UnfinishedFirstRun {
	readonly folder: string;
	/** The closed database: an empty file, or one that `neverUsed` accepted. */
	readonly filename: string;
	/** All other hub state that is in the folder now, the database's side files included. */
	readonly beside: readonly string[];
	/** Opens an existing database with the offered key. */
	readonly open: (filename: string) => HubStore;
}

/** Whether the name is free, or taken by a file as unused as the one that is to replace it. */
function replaceable(aside: string, open: UnfinishedFirstRun["open"]): boolean {
	const stat = statOf(aside);
	if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > UNUSED_BYTES)) return false;
	if (stat && stat.size > 0) {
		const store = open(aside);
		try {
			if (!neverUsed(store)) return false;
		} finally {
			store.close();
		}
	}
	return SIDE_FILES.every((suffix) => !statOf(`${aside}${suffix}`));
}

/**
 * Moves the database of an interrupted first start aside with a single rename, so that a crash finds
 * it either in its old place or gone. SQLite has folded the side files into a database that it closed;
 * whatever is still beside it, or any other hub state, refuses. Only an empty file can have a journal,
 * which SQLite would drop as well: it holds no page. Returns false when the file stays where it is.
 */
export function setUnfinishedAside(unfinished: UnfinishedFirstRun): boolean {
	const { folder, filename, beside, open } = unfinished;
	const aside = path.join(folder, UNFINISHED_DATABASE);
	const journal = `${filename}${JOURNAL}`;
	try {
		const database = statOf(filename);
		if (!database?.isFile() || database.nlink !== 1 || database.size > UNUSED_BYTES) return false;
		for (const name of beside) {
			if (database.size > 0 || name !== path.basename(journal)) return false;
			const stat = statOf(journal);
			if (!stat?.isFile() || stat.size > PAGE_BYTES) return false;
		}
		if (!replaceable(aside, open)) return false;
		// Each name is durably gone before the next step: a new database must never meet an old journal.
		if (beside.length > 0) {
			fs.unlinkSync(journal);
			flushDirectory(folder);
		}
		fs.renameSync(filename, aside);
		flushDirectory(folder);
		return true;
	} catch {
		return false;
	}
}
