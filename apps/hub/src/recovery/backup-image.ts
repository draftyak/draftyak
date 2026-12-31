import { createHash } from "node:crypto";
import {
	type BigIntStats,
	chmodSync,
	lstatSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmdirSync,
	unlinkSync,
} from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import path from "node:path";
import { types } from "node:util";
import Database from "better-sqlite3-multiple-ciphers";
import { AuditChain } from "../audit/chain.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import {
	assertNativeBackupExecutionCurrent,
	assertNativeBackupExecutionSigner,
} from "../identity/backup-operations.ts";
import { entryMigrations, type HubCompositionEntry } from "../kernel/composition.ts";
import { MasterKey } from "../kernel/master-key.ts";
import { CONTENT_NAMESPACES, HUB_NAMESPACES } from "../kernel/namespaces.ts";
import { assertNativeBackupImagesOwner, nativeBackupImages } from "../lifecycle/session.ts";
import { DATABASE_FILE_SUFFIXES, flushDirectory } from "../store/durable-file.ts";
import { captureMigrationPlan, migrate } from "../store/migrator.ts";
import { assertSettings, type SqliteDatabase } from "../store/open.ts";
import { HubStore, type SqlReader } from "../store/store.ts";
import {
	BACKUP_ARTIFACT_HEADER_SIZE,
	decodeBackupArtifactHeader,
	encodeBackupArtifactHeader,
} from "./backup-artifact.ts";
import { verifyRecoveryBinding } from "./backup-bindings.ts";
import { captureBackupImageBinding } from "./backup-image-binding.ts";
import { copyBackupImageRows } from "./backup-image-copy.ts";
export const NATIVE_BACKUP_IMAGE_CHUNK_BYTES = 65_536;
export class NativeBackupImageError extends Error {
	readonly code = "BACKUP_IMAGE_UNAVAILABLE";
	constructor() {
		super("Backup image unavailable");
		this.name = "NativeBackupImageError";
	}
}
export interface NativeBackupImage {
	readonly byteLength: number;
	readonly sha256: string;
	/** Owned mutable DATA copy from the image's source transaction, never key or grant proof. */
	readonly recoveryBinding: Buffer | null;
	digestArtifact(header: unknown, peer: unknown): Promise<NativeBackupArtifactDigest>;
	bytes(peer: unknown): AsyncIterable<Uint8Array>;
	close(): Promise<void>;
}
export interface NativeBackupArtifactDigest {
	readonly byteLength: number;
	readonly sha256: string;
}
export interface NativeBackupImages {
	create(execution: unknown, peer: unknown): Promise<NativeBackupImage>;
	close(): Promise<void>;
}
export interface NativeBackupImagesHandle {
	get(): NativeBackupImages;
	beginClose(): void;
	close(): Promise<void>;
}
const original = Object.freeze({
	write: HubStore.prototype.write,
	assertKey: HubStore.prototype.assertMasterKey,
	derive: MasterKey.prototype.derive,
	verify: AuditChain.prototype.verifyWhole,
	close: Database.prototype.close,
});
type ReferenceName = "template.db" | "content.db";
const bases = ["template.db", "content.db", "image.db"];
const names = new Set(
	bases.flatMap((name) => DATABASE_FILE_SUFFIXES.map((suffix) => name + suffix)),
);
function unavailable(): never {
	throw new NativeBackupImageError();
}
function same(a: BigIntStats, b: BigIntStats): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.ino > 0n;
}
function privateFile(stat: BigIntStats): void {
	if (
		!stat.isFile() ||
		stat.isSymbolicLink() ||
		stat.ino <= 0n ||
		stat.nlink !== 1n ||
		(process.platform !== "win32" &&
			((stat.mode & 0o777n) !== 0o600n || stat.uid !== BigInt(process.geteuid?.() ?? -1)))
	)
		unavailable();
}
function reader(db: SqliteDatabase): SqlReader {
	return {
		get: <T>(sql: string, bindings: readonly import("../store/store.ts").SqlValue[] = []) =>
			db.prepare(sql).get(...bindings) as T | undefined,
		all: <T>(sql: string, bindings: readonly import("../store/store.ts").SqlValue[] = []) =>
			db.prepare(sql).all(...bindings) as T[],
	};
}
// The name mkdtemp gives; a restore's own folder is longer and never matches.
const ABANDONED = /^\.backup-image-[0-9A-Za-z]{6}$/;
/** At a hub's start only: removes the images a crash left, and nothing that isn't fully its own. */
export function removeAbandonedBackupImages(folder: string): void {
	for (const name of readdirSync(folder)) {
		if (!ABANDONED.test(name)) continue;
		const directory = path.join(folder, name);
		try {
			const stat = lstatSync(directory);
			if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
			const files = readdirSync(directory);
			for (const file of files) {
				if (!names.has(file)) unavailable();
				privateFile(lstatSync(path.join(directory, file), { bigint: true }));
			}
			for (const file of files) unlinkSync(path.join(directory, file));
			rmdirSync(directory);
		} catch {
			/* It stays for the next start, or for the person who put something else in it. */
		}
	}
}
/** A new private destination only; its connection is retained before any configuration can fail. */
class ImageFiles {
	directory = "";
	born?: BigIntStats;
	readonly files = new Map<string, BigIntStats>();
	readonly reservations = new Map<string, FileHandle>();
	readonly databases = new Set<SqliteDatabase>();
	held?: FileHandle;
	closing?: Promise<void>;
	closed = false;
	directoryRemoved = false;
	readonly folder: string;
	readonly assertHeld: () => void;
	readonly assertActive: () => void;
	constructor(folder: string, assertHeld: () => void, assertActive: () => void) {
		this.folder = folder;
		this.assertHeld = assertHeld;
		this.assertActive = assertActive;
	}
	initialize(): void {
		this.assertActive();
		this.directory = mkdtempSync(path.join(this.folder, ".backup-image-"));
		this.born = lstatSync(this.directory, { bigint: true });
		if (process.platform !== "win32") chmodSync(this.directory, 0o700);
		this.check();
		flushDirectory(this.folder);
	}
	check(): void {
		this.assertHeld();
		const stat = lstatSync(this.directory, { bigint: true });
		if (
			!this.born ||
			!stat.isDirectory() ||
			stat.isSymbolicLink() ||
			!same(stat, this.born) ||
			path.dirname(this.directory) !== this.folder ||
			realpathSync.native(this.directory) !== this.directory ||
			(process.platform !== "win32" &&
				((stat.mode & 0o777n) !== 0o700n || stat.uid !== BigInt(process.geteuid?.() ?? -1)))
		)
			unavailable();
	}
	capture(): void {
		this.check();
		for (const name of readdirSync(this.directory)) {
			if (!names.has(name)) unavailable();
			const stat = lstatSync(path.join(this.directory, name), { bigint: true });
			privateFile(stat);
			const previous = this.files.get(name);
			if (previous && !same(previous, stat)) unavailable();
			this.files.set(name, stat);
		}
	}
	/** The only key is the original Session capture, never a caller or a restored copy. */
	async create(
		name: ReferenceName | "image.db",
		key: MasterKey,
		nativeBinding: string,
	): Promise<SqliteDatabase> {
		this.assertActive();
		this.check();
		const filename = path.join(this.directory, name);
		const reservation = await open(filename, "wx+", 0o600);
		this.reservations.set(name, reservation);
		const identity = await reservation.stat({ bigint: true });
		// Bind ownership from the retained descriptor before a closing fence can refuse work.
		this.files.set(name, identity);
		privateFile(identity);
		const stat = lstatSync(filename, { bigint: true });
		if (!same(stat, identity)) unavailable();
		this.assertActive();
		if (name === "image.db") this.held = reservation;
		const bytes = original.derive.call(key, "db");
		try {
			const db = new Database(filename, { nativeBinding, fileMustExist: true });
			this.databases.add(db);
			db.pragma("cipher = 'chacha20'");
			db.key(bytes);
			db.prepare("SELECT count(*) FROM sqlite_schema").get();
			db.exec(
				"PRAGMA fullfsync = ON; PRAGMA checkpoint_fullfsync = ON; PRAGMA temp_store = MEMORY; PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON; PRAGMA secure_delete = ON; PRAGMA trusted_schema = OFF;",
			);
			assertSettings(db);
			this.capture();
			this.assertActive();
			return db;
		} finally {
			bytes.fill(0);
		}
	}
	/** A new database with exactly these delivered schemas, to compare the source with. */
	async createReference(
		name: ReferenceName,
		namespaces: Readonly<Record<string, string>>,
		key: MasterKey,
		nativeBinding: string,
	): Promise<SqliteDatabase> {
		const db = await this.create(name, key, nativeBinding);
		this.assertActive();
		for (const [namespace, directory] of Object.entries(namespaces)) {
			await migrate(db, namespace, captureMigrationPlan(directory));
			this.capture();
			this.assertActive();
		}
		return db;
	}
	closeDatabase(db: SqliteDatabase): void {
		try {
			if (db.open !== false) original.close.call(db);
		} catch {
			/* State below decides after-effect errors. */
		}
		if (db.open !== false) unavailable();
		this.databases.delete(db);
	}
	async checkHeld(): Promise<void> {
		this.capture();
		const stat = await this.held?.stat({ bigint: true });
		const named = this.files.get("image.db");
		if (!stat || !named || !same(stat, named)) unavailable();
		privateFile(stat);
		if (!same(lstatSync(path.join(this.directory, "image.db"), { bigint: true }), stat))
			unavailable();
	}
	close(): Promise<void> {
		if (this.closed) return Promise.resolve();
		if (this.closing) return this.closing;
		const task = (async () => {
			for (const db of [...this.databases]) this.closeDatabase(db);
			for (const [name, file] of this.reservations) {
				// A retained invalid descriptor has no observed successful close.
				if (file.fd === -1) unavailable();
				if (!this.files.has(name)) {
					const owned = await file.stat({ bigint: true });
					if (!owned.isFile() || owned.ino <= 0n) unavailable();
					this.files.set(name, owned);
				}
				await file.close();
				if (file.fd !== -1) unavailable();
				this.reservations.delete(name);
				if (this.held === file) this.held = undefined;
			}
			if (this.directoryRemoved) {
				this.assertHeld();
				flushDirectory(this.folder);
			}
			if (!this.directory || this.directoryRemoved) {
				this.closed = true;
				return;
			}
			this.capture();
			for (const [name, expected] of this.files) {
				const filename = path.join(this.directory, name);
				let stat: BigIntStats;
				try {
					stat = lstatSync(filename, { bigint: true });
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") {
						this.files.delete(name);
						continue;
					}
					throw error;
				}
				privateFile(stat);
				if (!same(stat, expected)) unavailable();
				unlinkSync(filename);
				this.files.delete(name);
			}
			this.check();
			flushDirectory(this.directory);
			rmdirSync(this.directory);
			this.directoryRemoved = true;
			flushDirectory(this.folder);
			this.closed = true;
		})();
		this.closing = task;
		void task.catch(() => {
			if (this.closing === task) this.closing = undefined;
		});
		return task;
	}
}
type Stream = () => Promise<void>;
export function openNativeBackupImages(session: unknown): NativeBackupImages {
	try {
		return nativeBackupImages(session);
	} catch {
		return unavailable();
	}
}
/** Inert captures. The original Session must cache this exact handle before get can succeed. */
export function createNativeBackupImagesHandle(
	session: unknown,
	store: HubStore,
	masterKey: MasterKey,
	audit: AuditChain,
	folder: string,
	nativeBinding: string,
	entry?: HubCompositionEntry,
): NativeBackupImagesHandle {
	let phase: "open" | "closing" | "closed" = "open";
	let handle: NativeBackupImagesHandle;
	let closing: Promise<void> | undefined;
	const pending = new Set<Promise<unknown>>();
	const resources = new Set<ImageFiles>();
	const snapshotBindings = new Set<Buffer>();
	const discardSnapshotBinding = (binding: Buffer | null): void => {
		if (binding) {
			binding.fill(0);
			snapshotBindings.delete(binding);
		}
	};
	const streams = new Set<Stream>();
	const used = new WeakSet<object>();
	const held = (): void => {
		assertNativeBackupImagesOwner(session, handle, "held");
	};
	const active = (): void => {
		try {
			if (phase !== "open") unavailable();
			assertNativeBackupImagesOwner(session, handle, "open");
			original.assertKey.call(store, masterKey);
		} catch {
			unavailable();
		}
	};
	const signer = (execution: unknown, peer: unknown): void => {
		active();
		if (!peer || typeof peer !== "object" || types.isProxy(peer)) unavailable();
		assertNativeBackupExecutionCurrent(execution, session);
		assertNativeBackupExecutionSigner(execution, session, peer as NativeDevicePeer);
		active();
	};
	const closeFiles = async (files: ImageFiles): Promise<void> => {
		await files.close();
		resources.delete(files);
	};
	const materialize = async (execution: unknown, peer: unknown): Promise<NativeBackupImage> => {
		let files: ImageFiles | undefined;
		let recoveryBinding: Buffer | null = null;
		let published = false;
		try {
			signer(execution, peer);
			if (
				!execution ||
				typeof execution !== "object" ||
				types.isProxy(execution) ||
				used.has(execution)
			)
				unavailable();
			used.add(execution);
			files = new ImageFiles(folder, held, () => signer(execution, peer));
			resources.add(files);
			files.initialize();
			const template = await files.createReference(
				"template.db",
				{ ...HUB_NAMESPACES, ...entryMigrations(entry) },
				masterKey,
				nativeBinding,
			);
			const content = await files.createReference(
				"content.db",
				CONTENT_NAMESPACES,
				masterKey,
				nativeBinding,
			);
			const destination = await files.create("image.db", masterKey, nativeBinding);
			signer(execution, peer);
			original.write.call(store, (source) => {
				original.verify.call(audit, source);
				recoveryBinding = captureBackupImageBinding(source);
				if (recoveryBinding) snapshotBindings.add(recoveryBinding);
				copyBackupImageRows(
					source,
					destination,
					reader(template),
					reader(content),
					entry?.namespace,
				);
			});
			signer(execution, peer);
			original.verify.call(audit, reader(destination));
			assertSettings(destination);
			if (
				(destination.pragma("quick_check", { simple: true }) as string) !== "ok" ||
				(destination.pragma("foreign_key_check") as unknown[]).length !== 0
			)
				unavailable();
			for (const db of [template, content, destination]) {
				const result = db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[];
				if (result[0]?.busy !== 0) unavailable();
				files.closeDatabase(db);
			}
			files.capture();
			await files.checkHeld();
			signer(execution, peer);
			const imageFile = files.held;
			if (!imageFile) unavailable();
			const owned = files;
			await imageFile.sync();
			await files.checkHeld();
			flushDirectory(files.directory);
			const info = await imageFile.stat({ bigint: true });
			const byteLength = Number(info.size);
			if (!Number.isSafeInteger(byteLength) || byteLength <= 0) unavailable();
			const hash = createHash("sha256");
			let stopped = false;
			const check = (currentPeer: unknown): void => {
				if (stopped) unavailable();
				signer(execution, currentPeer);
				if (stopped) unavailable();
			};
			const readChunk = async (
				buffer: Buffer,
				offset: number,
				currentPeer: unknown,
			): Promise<number> => {
				check(currentPeer);
				await owned.checkHeld();
				check(currentPeer);
				const length = Math.min(buffer.length, byteLength - offset);
				const { bytesRead } = await imageFile.read(buffer, 0, length, offset);
				await owned.checkHeld();
				check(currentPeer);
				if (bytesRead <= 0) unavailable();
				return bytesRead;
			};
			const buffer = Buffer.alloc(NATIVE_BACKUP_IMAGE_CHUNK_BYTES);
			try {
				for (let offset = 0; offset < byteLength; ) {
					const bytesRead = await readChunk(buffer, offset, peer);
					hash.update(buffer.subarray(0, bytesRead));
					offset += bytesRead;
				}
			} finally {
				buffer.fill(0);
			}
			const sha256 = hash.digest("hex");
			if ((await imageFile.stat({ bigint: true })).size !== info.size) unavailable();
			signer(execution, peer);
			let started = false;
			const ownedStreams = new Set<Stream>();
			const scans = new Set<Promise<unknown>>();
			let scanStarted = false;
			const closeImage = (): Promise<void> => {
				stopped = true;
				discardSnapshotBinding(recoveryBinding);
				return Promise.allSettled([...ownedStreams].map((stop) => stop()))
					.then(async (results) => {
						await Promise.allSettled([...scans]);
						if (results.some((result) => result.status === "rejected")) unavailable();
						return closeFiles(owned);
					})
					.catch(unavailable);
			};
			const image: NativeBackupImage = Object.freeze({
				byteLength,
				sha256,
				recoveryBinding: recoveryBinding === null ? null : Buffer.from(recoveryBinding),
				digestArtifact(...arguments_: unknown[]): Promise<NativeBackupArtifactDigest> {
					const settled = Promise.withResolvers<NativeBackupArtifactDigest>();
					pending.add(settled.promise);
					scans.add(settled.promise);
					let prefix: Buffer | undefined;
					try {
						if (arguments_.length !== 2 || scanStarted || started) unavailable();
						scanStarted = true;
						const finalPeer = arguments_[1];
						check(finalPeer);
						const decoded = decodeBackupArtifactHeader(arguments_[0]);
						try {
							if (
								decoded.byteLength !== byteLength ||
								decoded.sha256 !== sha256 ||
								!recoveryBinding ||
								!decoded.binding.equals(recoveryBinding) ||
								!verifyRecoveryBinding(masterKey, decoded.capsule, decoded.binding)
							)
								unavailable();
							prefix = encodeBackupArtifactHeader(
								decoded.capsule,
								decoded.binding,
								decoded.byteLength,
								decoded.sha256,
							);
						} finally {
							decoded.capsule.fill(0);
							decoded.binding.fill(0);
						}
						check(finalPeer);
						const wholeLength = byteLength + BACKUP_ARTIFACT_HEADER_SIZE;
						if (!Number.isSafeInteger(wholeLength) || !prefix) unavailable();
						const ownedPrefix = prefix;
						void (async () => {
							let buffer: Buffer | undefined;
							try {
								buffer = Buffer.alloc(NATIVE_BACKUP_IMAGE_CHUNK_BYTES);
								const whole = createHash("sha256").update(ownedPrefix);
								const body = createHash("sha256");
								for (let offset = 0; offset < byteLength; ) {
									const count = await readChunk(buffer, offset, finalPeer);
									check(finalPeer);
									const chunk = buffer.subarray(0, count);
									whole.update(chunk);
									body.update(chunk);
									offset += count;
								}
								const size = (await imageFile.stat({ bigint: true })).size;
								check(finalPeer);
								if (size !== info.size || body.digest("hex") !== sha256) unavailable();
								settled.resolve(
									Object.freeze({ byteLength: wholeLength, sha256: whole.digest("hex") }),
								);
							} catch {
								settled.reject(new NativeBackupImageError());
							} finally {
								buffer?.fill(0);
								ownedPrefix.fill(0);
								scans.delete(settled.promise);
								pending.delete(settled.promise);
							}
						})();
					} catch {
						prefix?.fill(0);
						scans.delete(settled.promise);
						pending.delete(settled.promise);
						settled.reject(new NativeBackupImageError());
					}
					return settled.promise;
				},
				bytes(finalPeer: unknown): AsyncIterable<Uint8Array> {
					try {
						if (stopped || started || scans.size > 0) unavailable();
						signer(execution, finalPeer);
						started = true;
						const deliveries = new Set<Promise<void>>();
						let finished = false;
						const forget = (): void => {
							if (finished && deliveries.size === 0) {
								streams.delete(stream);
								ownedStreams.delete(stream);
							}
						};
						const iterator = (async function* () {
							const buffer = Buffer.alloc(NATIVE_BACKUP_IMAGE_CHUNK_BYTES);
							const digest = createHash("sha256");
							try {
								for (let offset = 0; offset < byteLength; ) {
									const bytesRead = await readChunk(buffer, offset, finalPeer);
									check(finalPeer);
									digest.update(buffer.subarray(0, bytesRead));
									offset += bytesRead;
									yield Buffer.from(buffer.subarray(0, bytesRead));
								}
								const finalSize = (await imageFile.stat({ bigint: true })).size;
								check(finalPeer);
								if (digest.digest("hex") !== sha256 || finalSize !== info.size) unavailable();
							} catch {
								throw new NativeBackupImageError();
							} finally {
								buffer.fill(0);
								finished = true;
								forget();
							}
						})();
						const stream: Stream = async () => {
							stopped = true;
							try {
								await iterator.return();
								finished = true;
							} finally {
								await Promise.allSettled([...deliveries]);
								forget();
							}
						};
						streams.add(stream);
						ownedStreams.add(stream);
						const delivery: AsyncIterator<Uint8Array, void> = Object.freeze({
							async next(): Promise<IteratorResult<Uint8Array, void>> {
								const joined = Promise.withResolvers<void>();
								deliveries.add(joined.promise);
								try {
									check(finalPeer);
									const result = await iterator.next();
									check(finalPeer);
									return result;
								} catch {
									await iterator.return().catch(() => {});
									throw new NativeBackupImageError();
								} finally {
									joined.resolve();
									deliveries.delete(joined.promise);
									forget();
								}
							},
							async return(): Promise<IteratorResult<Uint8Array, void>> {
								await stream();
								return { done: true, value: undefined };
							},
						});
						return { [Symbol.asyncIterator]: () => delivery };
					} catch {
						return unavailable();
					}
				},
				close: closeImage,
			});
			published = true;
			return image;
		} catch {
			if (files) await closeFiles(files).catch(() => unavailable());
			throw new NativeBackupImageError();
		} finally {
			if (!published) discardSnapshotBinding(recoveryBinding);
		}
	};
	const beginClose = (): void => {
		if (phase === "open") phase = "closing";
		for (const binding of snapshotBindings) binding.fill(0);
		snapshotBindings.clear();
	};
	const close = (): Promise<void> => {
		beginClose();
		if (phase === "closed") return Promise.resolve();
		if (closing) return closing;
		const task = (async () => {
			await Promise.allSettled([...pending]);
			const results = await Promise.allSettled([...streams].map((stop) => stop()));
			results.push(...(await Promise.allSettled([...resources].map(closeFiles))));
			if (results.some((result) => result.status === "rejected")) unavailable();
			phase = "closed";
		})();
		closing = task;
		void task.catch(() => {
			if (closing === task) closing = undefined;
		});
		return task;
	};
	const facade: NativeBackupImages = Object.freeze({
		async create(execution: unknown, peer: unknown): Promise<NativeBackupImage> {
			active();
			const task = Promise.resolve().then(() => materialize(execution, peer));
			pending.add(task);
			void task.finally(() => pending.delete(task)).catch(() => {});
			return task;
		},
		close,
	});
	handle = Object.freeze({
		get() {
			active();
			return facade;
		},
		beginClose,
		close,
	});
	return handle;
}
