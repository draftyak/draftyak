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
	finishPreMigrationSnapshots,
	giveUpFinishedSnapshots,
	isDiskFull,
	removePreMigrationSnapshots,
	SnapshotError,
	type SnapshotOptions,
	type SnapshotSettings,
	snapshotSettings,
	takePreMigrationSnapshot,
} from "./snapshots.ts";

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
	 * and upgrade() once for all its namespaces. A run that changes nothing removes its copy again,
	 * and one that goes on after a killed or failed run keeps the copy which that one made.
	 */
	readonly snapshots?: SnapshotOptions;
}
interface Upgrade {
	changed: boolean;
	/** Removes a snapshot that this upgrade took; unset until it takes one or goes on with one. */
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
	 * and a checkpoint count too. It goes by the files' times, so one that leaves them as they were
	 * doesn't show: through a memory map, or in the same clock step as the store's last write.
	 */
	readonly foreign: number;
}
interface Scope {
	readonly prove: () => StoreProof;
	readonly drop: () => void;
	readonly refresh: () => boolean;
	readonly committed: (() => void)[];
}
const scopes = new WeakMap<SqlReader, Scope>();
export const isStoreReader = (reader: SqlReader): boolean => scopes.has(reader);
/** Undefined for a reader that no store issued and for one whose scope has ended. */
export const storeProof = (reader: SqlReader): StoreProof | undefined =>
	scopes.get(reader)?.prove();
/** Makes SQLite forget every page that it has in its memory, so that it reads them from the disk. */
export const dropPages = (reader: SqlReader): void => scopes.get(reader)?.drop();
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

export class HubStore {
	readonly #keyIdentity = createEncryptedKeyIdentity();
	readonly #db: SqliteDatabase;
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
	#drop(): void {
		this.#db.pragma("shrink_memory");
		this.#stale = false;
	}
	#refresh(): boolean {
		const stale = this.#stale;
		if (stale) this.#drop();
		return stale;
	}
	#scope<T>(write: boolean, work: (db: SqlTransaction) => T): T {
		if (this.#closed || this.#busy || (write && this.#upgrade))
			throw new Error("Database is unavailable or already in use");
		noAsync(work);
		let active = true;
		const statement = (sql: string, mutation = false) => {
			if (!active) throw new Error("Database callback has ended");
			const starts = statementStarts(sql);
			if (
				starts.length !== 1 ||
				REFUSED_STATEMENTS.has(starts[0] ?? "") ||
				SCHEMA_STATEMENTS.has(starts[0] ?? "") ||
				namesPragmaFunction(sql)
			)
				throw new Error("Transaction control is reserved to the store");
			const stmt = this.#db.prepare(sql);
			if (!mutation && !stmt.readonly) throw new Error("Read operation cannot change the database");
			return stmt;
		};
		const handle: SqlTransaction = {
			get: <R>(sql: string, bindings: readonly SqlValue[] = []) =>
				statement(sql).get(...bindings) as R | undefined,
			all: <R>(sql: string, bindings: readonly SqlValue[] = []) =>
				statement(sql).all(...bindings) as R[],
			run: (sql, bindings = []) => {
				if (!active) throw new Error("Database callback has ended");
				if (!write || !this.#db.inTransaction)
					throw new Error("Write requires the current transaction");
				return statement(sql, true).run(...bindings);
			},
		};
		Object.freeze(handle);
		if (write) this.#revision++;
		const stamp = (): ReadStamp => ({
			owner: this.#readOwner,
			revision: this.#revision,
			dataVersion: this.#db.pragma("data_version", { simple: true }) as number,
			totalChanges: (this.#db.prepare("SELECT total_changes() AS n").get() as { n: number }).n,
			schemaVersion: this.#db.pragma("schema_version", { simple: true }) as number,
		});
		bindReadStamp(handle, stamp);
		const after: (() => void)[] = [];
		scopes.set(handle, {
			prove: () => {
				this.#noticeForeign();
				return { ...stamp(), foreign: this.#foreign };
			},
			drop: () => this.#drop(),
			refresh: () => this.#refresh(),
			committed: after,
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
			if (!write) this.#db.pragma("query_only = ON");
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
				if (!write) this.#db.pragma("query_only = OFF");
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
	 * snapshot, before any change; it is removed again if the whole upgrade changed nothing. It serves
	 * every later attempt too, until finishUpgrade(). If the disk is full, the snapshots of earlier
	 * upgrades make way and `work` runs once more. Until the end, write() and the snapshot methods
	 * refuse.
	 */
	async upgrade(work: (store: HubStore) => Promise<void>): Promise<void> {
		if (this.#closed || this.#busy || this.#upgrade)
			throw new Error("Database is unavailable or already in use");
		const upgrade: Upgrade = { changed: false, remove: undefined };
		this.#upgrade = upgrade;
		try {
			try {
				await work(this);
			} catch (error) {
				if (!this.#snapshots || !isDiskFull(error) || !giveUpFinishedSnapshots(this.#snapshots))
					throw error;
				await work(this);
			}
		} finally {
			this.#upgrade = undefined;
			// A schema refusal closed the store: the file may have changed, so the snapshot stays.
			if (!upgrade.changed && !this.#closed) upgrade.remove?.();
		}
	}
	/**
	 * Says that the hub has opened after its upgrade: the retention period of the snapshot begins, and
	 * a later migrate() takes one of its own. A start with nothing left to upgrade calls it too, for
	 * the snapshot of an earlier one. Until the end, the store is in use.
	 */
	async finishUpgrade(): Promise<void> {
		if (this.#closed || this.#busy || this.#upgrade)
			throw new Error("Database is unavailable or already in use");
		if (this.#snapshots === undefined) return;
		this.#busy = true;
		try {
			await finishPreMigrationSnapshots(this.#snapshots);
		} finally {
			this.#busy = false;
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
				: async () => {
						upgrade.remove ??= await takePreMigrationSnapshot(this.#db, namespace, snapshots);
					};
		this.#busy = true;
		this.#revision++;
		let initializing = false,
			through = false,
			started: MigrationPlan | undefined;
		try {
			// The migrator runs the same captured SQL that the schema checks replay.
			const plan = captureMigrationPlan(dir);
			this.#checked(() => this.#schema.beforeMigration(this.#db, namespace, plan));
			started = plan;
			const applied = await migrate(this.#db, namespace, plan, snapshot, (name) => {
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
			through = true;
			return applied;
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
				if (!this.#upgrade && through && snapshots && upgrade.remove)
					await finishPreMigrationSnapshots(snapshots);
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
	/** Gives up to `limit` unused pages of the file back to the disk; returns how many. */
	releaseFreePages(limit: number): number {
		if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid page limit");
		const unused = () => this.#db.pragma("main.freelist_count", { simple: true }) as number;
		// A write like every other, so that no later look takes it for a foreign change.
		return this.#scope(true, () => {
			const before = unused();
			this.#db.pragma(`main.incremental_vacuum(${limit})`);
			return before - unused();
		});
	}
	/** Sets the `snapshots` option once after opening, for a caller that has to read the file first. */
	enableSnapshots(options: SnapshotOptions): void {
		if (this.#closed || this.#busy || this.#upgrade)
			throw new Error("Database is unavailable or already in use");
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
