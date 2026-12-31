import { statSync } from "node:fs";
import { types } from "node:util";
import Database from "better-sqlite3-multiple-ciphers";
import { auditHeadTag } from "../audit/head.ts";
import { MasterKey } from "../kernel/master-key.ts";
import {
	captureMigrationPlan,
	MigrationError,
	type MigrationPlan,
	migrate,
	namesPragmaFunction,
	REFUSED_STATEMENTS,
	statementStarts,
} from "./migrator.ts";
import {
	assertEncryptedKeyIdentity,
	consumeCreatedEncryptedFile,
	createEncryptedKeyIdentity,
	destroyEncryptedKeyIdentity,
	type OpenOptions,
	openEncrypted,
	releaseFailedOpen,
	type SqliteDatabase,
} from "./open.ts";
import { bindReadStamp, type ReadStamp, releaseReadStamp } from "./read-stamp.ts";
import { SCHEMA_REFUSED, StoreSchema } from "./schema.ts";
import {
	expirePreMigrationSnapshots,
	removePreMigrationSnapshots,
	SnapshotError,
	type SnapshotOptions,
	type SnapshotSettings,
	snapshotSettings,
	takePreMigrationSnapshot,
} from "./snapshots.ts";
import { type KeptStatement, KeptStatements } from "./statements.ts";

export type SqlValue = string | number | bigint | Uint8Array | null;
export interface SqlReader {
	get<T>(sql: string, bindings?: readonly SqlValue[]): T | undefined;
	all<T>(sql: string, bindings?: readonly SqlValue[]): T[];
}
export interface SqlTransaction extends SqlReader {
	run(
		sql: string,
		bindings?: readonly SqlValue[],
	): { changes: number; lastInsertRowid: number | bigint };
}
export interface StoreOptions extends OpenOptions {
	readonly masterKey: MasterKey;
	/**
	 * Trusted migration folders by namespace. Reopening a file needs the folder of each namespace
	 * it applied, unless that namespace is one of the hub's delivered schemas.
	 */
	readonly migrations?: Readonly<Record<string, string>>;
	/**
	 * migrate() copies the file here before a namespace's pending files run on an existing schema,
	 * and upgrade() once for all its namespaces. A run that changes nothing removes its copy again.
	 */
	readonly snapshots?: SnapshotOptions;
}
interface Upgrade {
	changed: boolean;
	/** Removes the upgrade's snapshot; unset until one is taken. */
	remove: (() => void) | undefined;
}
const promiseThen = Promise.prototype.then;
const isThenable = (value: unknown): boolean => {
	if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
	if (types.isProxy(value)) return true;
	if (types.isPromise(value)) {
		// Observe ordinary native rejection without reading a caller's own then property.
		// Modified Promise constructor/species hooks remain trusted in-process behavior.
		promiseThen.call(
			value,
			() => undefined,
			() => undefined,
		);
		return true;
	}
	let current: object | null = value;
	for (let depth = 0; current !== null && depth < 16; depth++) {
		if (types.isProxy(current) || Object.hasOwn(current, "then")) return true;
		current = Object.getPrototypeOf(current);
	}
	return current !== null;
};
const noAsync = (work: unknown): void => {
	if (typeof work !== "function" || types.isProxy(work) || types.isAsyncFunction(work))
		throw new Error("Database callbacks must be synchronous");
};
const closeDatabase = Database.prototype.close;
const derive = MasterKey.prototype.derive;
const SCHEMA_STATEMENTS = new Set(["CREATE", "DROP", "ALTER", "ANALYZE", "REINDEX"]);
const transactionOwners = new WeakMap<SqlTransaction, { store: HubStore; live: () => boolean }>();

/** Internal native composition only; structural or retired facades are not authority. */
export function assertStoreTransaction(store: HubStore, transaction: SqlTransaction): void {
	const owner = transactionOwners.get(transaction);
	if (!owner || owner.store !== store || !owner.live())
		throw new Error("Database transaction unavailable");
}

/** What a store can say about the file behind its live scope. Nothing else can issue one. */
export interface StoreProof extends ReadStamp {
	/**
	 * Counts the changes to the database file or its WAL that no write of the store made; a migration
	 * and a checkpoint count too. It goes by the files' times: one in the same clock step as the
	 * store's last write doesn't show.
	 */
	readonly foreign: number;
}
interface Scope {
	readonly prove: () => StoreProof;
	readonly refresh: () => boolean;
	readonly committed: (() => void)[];
	readonly unkept: SqlReader;
}
const scopes = new WeakMap<SqlReader, Scope>();
export const isStoreReader = (reader: SqlReader): boolean => scopes.has(reader);
/** Undefined for a reader that no store issued and for one whose scope has ended. */
export const storeProof = (reader: SqlReader): StoreProof | undefined =>
	scopes.get(reader)?.prove();
/**
 * After a foreign change, makes SQLite forget the pages that it may still have from before, and
 * returns true.
 */
export const dropStalePages = (reader: SqlReader): boolean =>
	scopes.get(reader)?.refresh() ?? false;
/** Runs the work after the scope has ended, but never if its write was undone. It must not throw. */
export const afterCommit = (reader: SqlReader, work: () => void): void => {
	scopes.get(reader)?.committed.push(work);
};
/**
 * For texts with a value inside: the same reader, but the store doesn't keep their statements. A
 * reader that no store issued comes back as it is.
 */
export const unkept = (reader: SqlReader): SqlReader => scopes.get(reader)?.unkept ?? reader;

export class HubStore {
	readonly #keyIdentity = createEncryptedKeyIdentity();
	readonly #db: SqliteDatabase;
	readonly #statements: KeptStatements;
	readonly #schema: StoreSchema;
	readonly #genesisTag: string;
	readonly #readOwner: object = Object.freeze(Object.create(null));
	readonly #migrations: ReadonlyMap<string, string>;
	readonly #files: readonly string[];
	/** Which files this connection has open, whatever their names lead to later. */
	#opened: string | undefined;
	/** The files as this connection last left them; undefined if that isn't known. */
	#left: string | undefined;
	#foreign = 0;
	/** Whether SQLite can have pages in its memory from before a foreign change. */
	#stale = false;
	#snapshots: SnapshotSettings | undefined;
	#upgrade: Upgrade | undefined;
	#revision = 0;
	#newAuditStorage = false;
	#busy = false;
	#closed = false;
	#nativeClosed = false;
	constructor(options: StoreOptions) {
		this.#migrations = new Map(Object.entries(options.migrations ?? {}));
		const snapshots = options.snapshots;
		this.#snapshots = snapshots === undefined ? undefined : snapshotSettings(snapshots);
		const masterKey = options.masterKey;
		let auditKey: Buffer | undefined, db: SqliteDatabase | undefined;
		try {
			auditKey = derive.call(masterKey, "audit");
			this.#genesisTag = auditHeadTag(auditKey, 0, "");
			const opening: OpenOptions = {
				filename: options.filename,
				nativeBinding: options.nativeBinding,
				create: options.create,
			};
			db = openEncrypted(opening, masterKey, "db", this.#keyIdentity);
			this.#files = [opening.filename, `${opening.filename}-wal`];
			this.#left = this.#onDisk();
			this.#newAuditStorage = consumeCreatedEncryptedFile(this.#keyIdentity);
			// No read, write or migration can reach the file before its schema is accepted.
			this.#schema = StoreSchema.accept(db, opening.nativeBinding, this.#migrations);
			this.#db = db;
			this.#statements = new KeptStatements(db);
		} catch (error) {
			destroyEncryptedKeyIdentity(this.#keyIdentity);
			if (db) releaseFailedOpen(db);
			throw error;
		} finally {
			auditKey?.fill(0);
		}
	}
	// A schema refusal after construction leaves only close() usable.
	#checked<T>(check: () => T): T {
		try {
			return check();
		} catch {
			this.#closed = true;
			destroyEncryptedKeyIdentity(this.#keyIdentity);
			throw new Error(SCHEMA_REFUSED);
		}
	}
	/** Undefined if the files can't be seen or aren't the ones that this connection has open. */
	#onDisk(): string | undefined {
		try {
			const files = this.#files.map((file) => statSync(file, { bigint: true })),
				opened = files.map(({ dev, ino }) => `${dev}:${ino}`).join();
			this.#opened ??= opened;
			if (opened !== this.#opened) return undefined;
			return files.map(({ size, mtimeNs, ctimeNs }) => `${size}:${mtimeNs}:${ctimeNs}`).join();
		} catch {
			return undefined;
		}
	}
	/** SQLite tells of other connections, but not of bytes that something writes past it. */
	#noticeForeign(): void {
		const now = this.#onDisk();
		if (now !== undefined && now === this.#left) return;
		this.#left = now;
		this.#foreign++;
		this.#stale = true;
	}
	#refresh(): boolean {
		const stale = this.#stale;
		if (stale) this.#db.pragma("shrink_memory");
		this.#stale = false;
		return stale;
	}
	#scope<T>(write: boolean, work: (db: SqlTransaction) => T): T {
		if (this.#closed || this.#busy || (write && this.#upgrade))
			throw new Error("Database is unavailable or already in use");
		noAsync(work);
		let active = true;
		const statement = <R>(
			sql: string,
			use: (statement: KeptStatement) => R,
			{ mutation = false, keep = true } = {},
		): R => {
			if (!active) throw new Error("Database callback has ended");
			const starts = statementStarts(sql);
			if (
				starts.length !== 1 ||
				REFUSED_STATEMENTS.has(starts[0] ?? "") ||
				SCHEMA_STATEMENTS.has(starts[0] ?? "") ||
				namesPragmaFunction(sql)
			)
				throw new Error("Transaction control is reserved to the store");
			const checked = (stmt: KeptStatement): R => {
				if (!mutation && !stmt.readonly)
					throw new Error("Read operation cannot change the database");
				return use(stmt);
			};
			return keep ? this.#statements.use(sql, checked) : checked(this.#db.prepare(sql));
		};
		const reader = (keep: boolean): SqlReader => ({
			get: <R>(sql: string, bindings: readonly SqlValue[] = []) =>
				statement(sql, (stmt) => stmt.get(...bindings) as R | undefined, { keep }),
			all: <R>(sql: string, bindings: readonly SqlValue[] = []) =>
				statement(sql, (stmt) => stmt.all(...bindings) as R[], { keep }),
		});
		const handle: SqlTransaction = {
			...reader(true),
			run: (sql, bindings = []) => {
				if (!active) throw new Error("Database callback has ended");
				if (!write || !this.#db.inTransaction)
					throw new Error("Write requires the current transaction");
				return statement(sql, (stmt) => stmt.run(...bindings), { mutation: true });
			},
		};
		Object.freeze(handle);
		if (write) this.#revision++;
		const one = <R>(sql: string): R => this.#statements.use(sql, (stmt) => stmt.get() as R);
		const stamp = (): ReadStamp => ({
			owner: this.#readOwner,
			revision: this.#revision,
			dataVersion: one<{ data_version: number }>("PRAGMA data_version").data_version,
			totalChanges: one<{ n: number }>("SELECT total_changes() AS n").n,
			schemaVersion: one<{ schema_version: number }>("PRAGMA schema_version").schema_version,
		});
		bindReadStamp(handle, stamp);
		const after: (() => void)[] = [];
		scopes.set(handle, {
			prove: () => {
				this.#noticeForeign();
				return { ...stamp(), foreign: this.#foreign };
			},
			refresh: () => this.#refresh(),
			committed: after,
			unkept: Object.freeze(reader(false)),
		});
		this.#busy = true;
		// A read sees only committed rows, however it ends.
		let begun = false,
			committed = !write;
		if (write)
			transactionOwners.set(handle, {
				store: this,
				live: () => active && !this.#closed && this.#db.inTransaction,
			});
		try {
			// SQLite switches while it compiles this text, so it is compiled for each read. exec() leaves
			// no statement behind.
			if (!write) this.#db.exec("PRAGMA query_only = ON");
			const invoke = () => {
				const result = work(handle);
				if (isThenable(result)) throw new Error("Database callbacks must be synchronous");
				return result;
			};
			if (!write) return invoke();
			const result = this.#db
				.transaction(() => {
					begun = true;
					try {
						return invoke();
					} finally {
						// The last moment at which another's change can be told from this commit.
						this.#noticeForeign();
					}
				})
				.immediate();
			committed = true;
			return result;
		} finally {
			try {
				if (!write) this.#db.exec("PRAGMA query_only = OFF");
			} finally {
				transactionOwners.delete(handle);
				releaseReadStamp(handle);
				scopes.delete(handle);
				active = false;
				this.#busy = false;
				if (begun) this.#left = this.#onDisk();
				if (committed) for (const work of after) work();
			}
		}
	}
	read<T>(work: (db: SqlReader) => T): T {
		return this.#scope(false, work);
	}
	/** Native key identity comparison; never exports its fingerprint or derived key. */
	assertMasterKey(key: MasterKey): void {
		if (this.#closed) throw new Error("Database key unavailable");
		assertEncryptedKeyIdentity(this.#keyIdentity, key);
	}
	write<T>(work: (tx: SqlTransaction) => T): T {
		return this.#scope(true, work);
	}
	/**
	 * Runs several migrate() calls as one upgrade. The first with files to apply takes the only
	 * snapshot, before any change; it is removed again if the whole upgrade changed nothing. Until
	 * the end, write() and the snapshot methods refuse.
	 */
	async upgrade(work: (store: HubStore) => Promise<void>): Promise<void> {
		if (this.#closed || this.#busy || this.#upgrade)
			throw new Error("Database is unavailable or already in use");
		const upgrade: Upgrade = { changed: false, remove: undefined };
		this.#upgrade = upgrade;
		try {
			await work(this);
		} finally {
			this.#upgrade = undefined;
			// A schema refusal closed the store: the file may have changed, so the snapshot stays.
			if (!upgrade.changed && !this.#closed) upgrade.remove?.();
		}
	}
	async migrate(namespace: string): Promise<string[]> {
		if (this.#closed || this.#busy) throw new Error("Database is unavailable or already in use");
		const dir = this.#migrations.get(namespace);
		if (dir === undefined) throw new Error("Migration namespace is not registered");
		const snapshots = this.#snapshots;
		const upgrade: Upgrade = this.#upgrade ?? { changed: false, remove: undefined };
		const snapshot =
			snapshots === undefined
				? undefined
				: () => {
						upgrade.remove ??= takePreMigrationSnapshot(this.#db, namespace, snapshots);
					};
		this.#busy = true;
		this.#revision++;
		this.#statements.clear();
		let initializing = false,
			started: MigrationPlan | undefined;
		try {
			// The migrator runs the same captured SQL that the schema checks replay.
			const plan = captureMigrationPlan(dir);
			this.#checked(() => this.#schema.beforeMigration(this.#db, namespace, plan));
			started = plan;
			return await migrate(this.#db, namespace, plan, snapshot, (name) => {
				if (namespace !== "audit" || name !== "0001_chain.sql") return;
				if (
					!this.#newAuditStorage ||
					this.#db.prepare("SELECT 1 FROM main._migrations_audit LIMIT 1").get()
				)
					throw new Error(
						"Audit storage is missing or incomplete. Restore a valid backup; remove and recreate the database only if it was never used.",
					);
				this.#newAuditStorage = false;
				initializing = true;
				if (
					this.#db
						.prepare(
							"UPDATE main.audit_meta SET audit_tag=? WHERE singleton=1 AND audit_seq=0 AND audit_head='' AND audit_tag=''",
						)
						.run(this.#genesisTag).changes !== 1
				)
					throw new Error("Audit genesis initialization failed");
			});
		} catch (error) {
			// Only the migrator's failed transaction can restore this open's creation authority.
			// A post-commit failure must never allow a later reset to mint another genesis.
			if (initializing && error instanceof MigrationError) {
				try {
					const schema = this.#db
						.prepare(
							"SELECT 1 FROM main.sqlite_schema WHERE name IN ('audit_meta','audit_events') LIMIT 1",
						)
						.get();
					const applied = this.#db.prepare("SELECT 1 FROM main._migrations_audit LIMIT 1").get();
					if (!schema && !applied && !this.#db.inTransaction) this.#newAuditStorage = true;
				} catch {
					/* An unprovable rollback consumes the authority. */
				}
			}
			throw error;
		} finally {
			try {
				const plan = started;
				if (plan && this.#checked(() => this.#schema.afterMigration(this.#db, namespace, plan)))
					upgrade.changed = true;
				// A file commits with its ledger row or not at all, so this copy repeats the unchanged
				// database. Kept, every retry of a failing upgrade would add another.
				if (!this.#upgrade && !upgrade.changed) upgrade.remove?.();
			} finally {
				this.#busy = false;
			}
		}
	}
	checkpoint(): void {
		if (this.#closed || this.#busy) throw new Error("Database is unavailable or already in use");
		const [result] = this.#db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[];
		if (result?.busy !== 0) throw new Error("Database checkpoint is busy");
	}
	/** Sets the `snapshots` option once after opening, for a caller that has to read the file first. */
	enableSnapshots(options: SnapshotOptions): void {
		if (this.#closed || this.#busy) throw new Error("Database is unavailable or already in use");
		if (this.#snapshots !== undefined) throw new SnapshotError("options");
		this.#snapshots = snapshotSettings(options);
	}
	/** Removes pre-migration snapshots older than the retention period; returns the count. */
	expireSnapshots(): number {
		return this.#snapshotFiles(expirePreMigrationSnapshots);
	}
	/** Removes every pre-migration snapshot, for purges; returns the count. */
	removeSnapshots(): number {
		return this.#snapshotFiles(removePreMigrationSnapshots);
	}
	#snapshotFiles(remove: (settings: SnapshotSettings) => number): number {
		if (this.#closed || this.#busy || this.#upgrade)
			throw new Error("Database is unavailable or already in use");
		const snapshots = this.#snapshots;
		if (snapshots === undefined) throw new SnapshotError("options");
		this.#busy = true;
		try {
			return remove(snapshots);
		} finally {
			this.#busy = false;
		}
	}
	close(): void {
		if (this.#busy) throw new Error("Database is in use");
		this.#closed = true;
		destroyEncryptedKeyIdentity(this.#keyIdentity);
		this.#statements.clear();
		if (this.#nativeClosed) return;
		try {
			if (this.#db.open !== false) closeDatabase.call(this.#db);
		} catch {
			// Native close can throw before or after effect; retain the actual object until proved closed.
		}
		if (this.#db.open !== false) throw new Error("Database cleanup unavailable");
		this.#nativeClosed = true;
	}
}
