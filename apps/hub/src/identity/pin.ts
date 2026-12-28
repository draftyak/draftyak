import { argon2, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { types } from "node:util";
import { Ulid, UtcMs } from "@draftyak/protocol/scalars";
import { AuditChain } from "../audit/chain.ts";
import { newId } from "../kernel/ids.ts";
import {
	assertStoreTransaction,
	HubStore,
	type SqlReader,
	type SqlTransaction,
} from "../store/store.ts";

/** Trusted native wall clock; M2.7's eventual Clock can satisfy this structurally. */
export interface PinWallClock {
	wallMs(): number;
}
const systemWallClock: PinWallClock = Object.freeze({ wallMs: () => Date.now() });
const utcMs = (value: number): number => UtcMs.parse(value);
// Proof lifetimes and lockouts use this process's monotonic clock, never a caller-supplied one.
const monotonicMs = (): number => performance.now();

interface PinRow {
	salt: Buffer;
	hash: Buffer;
	version: number;
	failures: number;
	locked_until: number;
}
interface Authorization {
	user: string;
	scope: string;
	version: number;
	wall: number;
	mono: number;
	material: Buffer;
}
interface PreparedPin {
	user: string;
	/** The version of the PIN it takes the place of; null for a user's first PIN. */
	replaces: number | null;
	salt: Buffer;
	hash: Buffer;
	wall: number;
	mono: number;
}
interface PinLock {
	until: number;
	ends: number;
}
export interface PinInitialization {
	readonly __pinInitialization: never;
}
export interface PinReplacement {
	readonly __pinReplacement: never;
}
export interface PinProof {
	readonly __pinProof: never;
}
type PinErrorCode = "PIN_REQUIRED" | "PIN_LOCKED" | "PIN_INVALID" | "PIN_CHANGED" | "PIN_BUSY";
export class PinError extends Error {
	readonly code: PinErrorCode;
	constructor(code: PinErrorCode) {
		super(code);
		this.code = code;
	}
}
const pinFailure = (error: unknown): PinError =>
	error instanceof PinError ? error : new PinError("PIN_REQUIRED");
function readClocks(clock: PinWallClock): { wall: number; mono: number } {
	const wall = utcMs(clock.wallMs());
	const mono = monotonicMs();
	if (!Number.isFinite(mono) || mono < 0 || mono > Number.MAX_SAFE_INTEGER)
		throw new PinError("PIN_REQUIRED");
	return { wall, mono };
}
const validPin = (pin: unknown): pin is string =>
	typeof pin === "string" &&
	pin.length >= 6 &&
	pin.length <= 64 &&
	/^[0-9]+$/.exec(pin)?.[0] === pin;
/** The same rule for a PIN that is still bytes: 6 to 64 ASCII digits. */
export const validPinBytes = (pin: unknown): pin is Uint8Array =>
	types.isUint8Array(pin) &&
	pin.byteLength >= 6 &&
	pin.byteLength <= 64 &&
	pin.every((byte) => byte >= 0x30 && byte <= 0x39);
const validUser = (user: unknown): user is string =>
	typeof user === "string" && Ulid.safeParse(user).success;
const validScope = (scope: unknown): scope is string =>
	typeof scope === "string" &&
	scope.length <= 160 &&
	/^[a-z][a-z0-9.:-]*$/.exec(scope)?.[0] === scope;
const readStore = HubStore.prototype.read;
const writeStore = HubStore.prototype.write;
const appendAudit = AuditChain.prototype.append;
const PIN_ROW = `SELECT
	CASE WHEN typeof(salt)='blob' AND length(salt)=16 AND typeof(hash)='blob' AND length(hash)=32 AND
		typeof(version)='integer' AND version BETWEEN 1 AND 9007199254740991 AND
		typeof(failures)='integer' AND failures BETWEEN 0 AND 5 AND
		typeof(locked_until)='integer' AND locked_until BETWEEN 0 AND 9007199254740991
	THEN 1 ELSE 0 END AS valid,
	CASE WHEN typeof(salt)='blob' AND length(salt)=16 THEN salt ELSE NULL END AS salt,
	CASE WHEN typeof(hash)='blob' AND length(hash)=32 THEN hash ELSE NULL END AS hash,
	CASE WHEN typeof(version)='integer' THEN version ELSE 0 END AS version,
	CASE WHEN typeof(failures)='integer' THEN failures ELSE 0 END AS failures,
	CASE WHEN typeof(locked_until)='integer' THEN locked_until ELSE 0 END AS locked_until
	FROM main.approval_pins WHERE user_id=?`;
function readPin(db: SqlReader, user: string): PinRow | undefined {
	const row = db.get<PinRow & { valid: number }>(PIN_ROW, [user]);
	if (row && row.valid !== 1) {
		if (Buffer.isBuffer(row.hash)) row.hash.fill(0);
		if (Buffer.isBuffer(row.salt)) row.salt.fill(0);
		throw new PinError("PIN_CHANGED");
	}
	return row;
}
/** Which PIN is in force: each change adds one. Undefined for a user without a PIN. */
export function currentPinVersion(db: SqlReader, user: string): number | undefined {
	const row = readPin(db, user);
	row?.hash.fill(0);
	row?.salt.fill(0);
	return row?.version;
}
const materialDigest = (row: Pick<PinRow, "salt" | "hash" | "version">): Buffer =>
	createHash("sha256")
		.update("draftyak/pin-proof/v1\n")
		.update(row.salt)
		.update(row.hash)
		.update(String(row.version), "ascii")
		.digest();
const MAX_PROOFS = 128;
const PROOF_TTL = 30_000;
const LOCK_MS = 15 * 60_000;
const restoreInstallers = new WeakMap<
	object,
	(tx: SqlTransaction, prepared: PinInitialization, user: string) => void
>();

async function hashPin(pin: string | Uint8Array, salt: Uint8Array): Promise<Buffer> {
	const input = typeof pin === "string" ? Buffer.from(pin, "utf8") : Buffer.from(pin);
	try {
		return await new Promise<Buffer>((resolve, reject) => {
			argon2(
				"argon2id",
				{ message: input, nonce: salt, parallelism: 4, tagLength: 32, memory: 65_536, passes: 3 },
				(error, result) => (error ? reject(error) : resolve(result)),
			);
		});
	} finally {
		input.fill(0);
	}
}

export class PinService {
	readonly #store: HubStore;
	readonly #audit: AuditChain;
	readonly #clock: PinWallClock;
	readonly #proofs = new Map<PinProof, Authorization>();
	readonly #prepared = new Map<PinInitialization | PinReplacement, PreparedPin>();
	/** The proof each open transaction has consumed; a replacement needs one of the old PIN. */
	readonly #spent = new WeakMap<
		SqlTransaction,
		Pick<Authorization, "user" | "scope" | "version">
	>();
	readonly #used = new WeakSet<PinProof>();
	readonly #unrecorded = new Set<string>();
	readonly #locks = new Map<string, PinLock>();
	#inFlight = 0;
	#locked = false;
	constructor(store: HubStore, audit: AuditChain, clock: PinWallClock = systemWallClock) {
		// The captured native method requires the real HubStore private brand before any KDF.
		try {
			if (types.isProxy(store)) throw new PinError("PIN_REQUIRED");
			const rows = readStore.call(store, (db: SqlReader) =>
				db.all("SELECT user_id,locked_until FROM main.approval_pins WHERE locked_until>0"),
			) as { user_id: string; locked_until: number }[];
			// A lock from before this start is timed from now, not from the first PIN tried.
			for (const row of rows) this.#held(row.user_id, row.locked_until, readClocks(clock));
		} catch (error) {
			throw pinFailure(error);
		}
		this.#store = store;
		this.#audit = audit;
		this.#clock = clock;
		restoreInstallers.set(this, (tx, prepared, user) =>
			this.#installForRestore(tx, prepared, user),
		);
	}
	async initialize(user: string, pin: string): Promise<void> {
		const prepared = await this.prepareInitialization(user, pin);
		try {
			writeStore.call(this.#store, (tx: SqlTransaction) => this.install(tx, prepared, user));
		} finally {
			this.discard(prepared);
		}
	}
	async prepareInitialization(user: string, pin: string): Promise<PinInitialization> {
		if (this.#locked) throw new PinError("PIN_REQUIRED");
		if (!validUser(user)) throw new PinError("PIN_INVALID");
		if (!validPin(pin)) throw new PinError("PIN_INVALID");
		return (await this.#prepare(user, pin, null)) as PinInitialization;
	}
	/**
	 * Hashes a new PIN for the place of the one with this version; `replace` puts it there. The
	 * bytes are copied before this returns, so the caller can erase its own at once.
	 */
	async prepareReplacement(
		user: string,
		pin: Uint8Array,
		replaces: number,
	): Promise<PinReplacement> {
		if (this.#locked) throw new PinError("PIN_REQUIRED");
		if (!validUser(user)) throw new PinError("PIN_INVALID");
		if (!validPinBytes(pin)) throw new PinError("PIN_INVALID");
		if (!Number.isSafeInteger(replaces) || replaces < 1 || replaces >= Number.MAX_SAFE_INTEGER)
			throw new PinError("PIN_CHANGED");
		return (await this.#prepare(user, pin, replaces)) as PinReplacement;
	}
	async #prepare(
		user: string,
		pin: string | Uint8Array,
		replaces: number | null,
	): Promise<PinInitialization | PinReplacement> {
		this.#sweep();
		if (this.#inFlight >= 4 || this.#prepared.size >= 16) throw new PinError("PIN_BUSY");
		this.#inFlight++;
		let salt: Buffer | undefined;
		let hash: Buffer | undefined;
		try {
			salt = randomBytes(16);
			hash = await hashPin(pin, salt);
			if (this.#locked) throw new PinError("PIN_REQUIRED");
			readStore.call(this.#store, (db: SqlReader) =>
				db.get("SELECT singleton FROM main.hub_meta WHERE singleton=1"),
			);
			if (this.#prepared.size >= 16) throw new PinError("PIN_BUSY");
			const prepared = Object.freeze(Object.create(null)) as PinInitialization | PinReplacement;
			this.#prepared.set(prepared, {
				user,
				replaces,
				salt,
				hash,
				...readClocks(this.#clock),
			});
			return prepared;
		} catch (error) {
			salt?.fill(0);
			hash?.fill(0);
			throw pinFailure(error);
		} finally {
			this.#inFlight--;
		}
	}
	// A trusted native owner composes this with its authorized operation in this store's transaction.
	install(tx: SqlTransaction, prepared: PinInitialization, user: string): void {
		assertStoreTransaction(this.#store, tx);
		const record = this.#prepared.get(prepared);
		this.#prepared.delete(prepared);
		if (!record) throw new PinError("PIN_REQUIRED");
		try {
			if (this.#locked || record.user !== user || record.replaces !== null || !this.#fresh(record))
				throw new PinError("PIN_REQUIRED");
			if (tx.get("SELECT 1 FROM main.approval_pins WHERE user_id=?", [user]))
				throw new PinError("PIN_CHANGED");
			tx.run("INSERT INTO main.approval_pins(user_id,salt,hash) VALUES(?,?,?)", [
				user,
				record.salt,
				record.hash,
			]);
			appendAudit.call(this.#audit, tx, {
				id: newId(),
				at: utcMs(this.#clock.wallMs()),
				action: "pin.initialized",
				actor: { kind: "hub", id: null },
				refs: { user },
			});
		} catch (error) {
			throw pinFailure(error);
		} finally {
			record.hash.fill(0);
			record.salt.fill(0);
		}
	}
	/**
	 * Puts a prepared PIN in the place of the old one, in the transaction that consumed a proof of
	 * the old one for this very operation. The count of wrong PINs and a lockout stay as they are.
	 */
	replace(
		tx: SqlTransaction,
		prepared: PinReplacement,
		user: string,
		scope: string,
		change: { readonly device: string; readonly operation: string },
	): void {
		assertStoreTransaction(this.#store, tx);
		const record = this.#prepared.get(prepared);
		this.#prepared.delete(prepared);
		const spent = this.#spent.get(tx);
		this.#spent.delete(tx);
		if (!record) throw new PinError("PIN_REQUIRED");
		try {
			if (
				this.#locked ||
				record.user !== user ||
				record.replaces === null ||
				!this.#fresh(record) ||
				spent?.user !== user ||
				spent.scope !== scope
			)
				throw new PinError("PIN_REQUIRED");
			if (
				spent.version !== record.replaces ||
				tx.run(
					"UPDATE main.approval_pins SET salt=?,hash=?,version=version+1 WHERE user_id=? AND version=?",
					[record.salt, record.hash, user, record.replaces],
				).changes !== 1
			)
				throw new PinError("PIN_CHANGED");
			appendAudit.call(this.#audit, tx, {
				id: newId(),
				at: utcMs(this.#clock.wallMs()),
				action: "pin.changed",
				actor: { kind: "device", id: change.device },
				refs: { user, operation: change.operation },
			});
		} catch (error) {
			throw pinFailure(error);
		} finally {
			record.hash.fill(0);
			record.salt.fill(0);
		}
	}
	#installForRestore(tx: SqlTransaction, prepared: PinInitialization, user: string): void {
		// Refuse foreign, read-only and expired scopes before consuming an original preparation.
		assertStoreTransaction(this.#store, tx);
		const record = this.#prepared.get(prepared);
		this.#prepared.delete(prepared);
		if (!record) throw new PinError("PIN_REQUIRED");
		let previous: PinRow | undefined;
		try {
			if (this.#locked || record.user !== user || record.replaces !== null || !this.#fresh(record))
				throw new PinError("PIN_REQUIRED");
			previous = readPin(tx, user);
			if (!previous || previous.version >= Number.MAX_SAFE_INTEGER)
				throw new PinError("PIN_CHANGED");
			const version = previous.version + 1;
			if (
				tx.run(
					"UPDATE main.approval_pins SET salt=?,hash=?,version=?,failures=0,locked_until=0 WHERE user_id=? AND version=? AND salt=? AND hash=? AND failures=? AND locked_until=?",
					[
						record.salt,
						record.hash,
						version,
						user,
						previous.version,
						previous.salt,
						previous.hash,
						previous.failures,
						previous.locked_until,
					],
				).changes !== 1
			)
				throw new PinError("PIN_CHANGED");
			appendAudit.call(this.#audit, tx, {
				id: newId(),
				at: utcMs(this.#clock.wallMs()),
				action: "pin.restored",
				actor: { kind: "hub", id: null },
				refs: { user },
			});
			// Existing consume/verify compare version and material in their original native
			// reads. Leave ephemeral entries intact so an outer rollback cannot revoke them.
		} catch (error) {
			throw pinFailure(error);
		} finally {
			previous?.hash.fill(0);
			previous?.salt.fill(0);
			record.hash.fill(0);
			record.salt.fill(0);
		}
	}
	async verify(user: string, pin: string, scope: string): Promise<PinProof> {
		if (this.#locked) throw new PinError("PIN_REQUIRED");
		if (!validUser(user)) throw new PinError("PIN_INVALID");
		if (!validScope(scope)) throw new PinError("PIN_INVALID");
		this.#sweep();
		if (this.#inFlight >= 4 || this.#proofs.size >= MAX_PROOFS) throw new PinError("PIN_BUSY");
		this.#inFlight++;
		let initial: PinRow | undefined;
		let derived: Buffer | undefined;
		try {
			initial = readStore.call(this.#store, (db: SqlReader) => readPin(db, user)) as
				| PinRow
				| undefined;
			if (!initial) throw new PinError("PIN_REQUIRED");
			const original = initial;
			if (this.#held(user, initial.locked_until, readClocks(this.#clock)))
				throw new PinError("PIN_LOCKED");
			derived = validPin(pin) ? await hashPin(pin, initial.salt) : undefined;
			if (this.#locked) throw new PinError("PIN_REQUIRED");
			if (this.#proofs.size >= MAX_PROOFS) throw new PinError("PIN_BUSY");
			const matches = derived !== undefined && timingSafeEqual(derived, initial.hash);
			const pending = this.#unrecorded.has(user);
			let recorded = false;
			let locked: PinLock | undefined;
			let outcome: "PIN_CHANGED" | "PIN_LOCKED" | "PIN_INVALID" | null;
			try {
				outcome = writeStore.call(this.#store, (tx: SqlTransaction) => {
					const now = readClocks(this.#clock);
					const row = readPin(tx, user);
					if (!row) return "PIN_CHANGED" as const;
					try {
						if (
							row.version !== original.version ||
							!timingSafeEqual(row.hash, original.hash) ||
							!timingSafeEqual(row.salt, original.salt)
						)
							return "PIN_CHANGED" as const;
						if (this.#held(user, row.locked_until, now)) return "PIN_LOCKED" as const;
						const failures = row.locked_until > 0 ? 0 : row.failures;
						// A match runs the same update and append, so it commits only where a failure would.
						const attempt = (prior: number, failed: boolean) => {
							const count = prior + 1;
							const lock = count >= 5 ? utcMs(now.wall + LOCK_MS) : 0;
							tx.run(
								"UPDATE main.approval_pins SET failures=?,locked_until=? WHERE user_id=? AND version=?",
								failed ? [count, lock, user, row.version] : [0, 0, user, row.version],
							);
							locked = failed && count >= 5 ? { until: lock, ends: now.mono + LOCK_MS } : undefined;
							appendAudit.call(this.#audit, tx, {
								id: newId(),
								at: now.wall,
								action: !failed ? "pin.verified" : count >= 5 ? "pin.locked" : "pin.failed",
								actor: { kind: "hub", id: null },
								refs: { user },
							});
							if (!failed) return null;
							return count >= 5 ? ("PIN_LOCKED" as const) : ("PIN_INVALID" as const);
						};
						if (!pending) return attempt(failures, !matches);
						// A failure this service could not record is written first, in the same transaction.
						const first = attempt(failures, true);
						recorded = true;
						return first === "PIN_LOCKED" ? first : attempt(failures + 1, !matches);
					} finally {
						row.hash.fill(0);
						row.salt.fill(0);
					}
				}) as "PIN_CHANGED" | "PIN_LOCKED" | "PIN_INVALID" | null;
			} catch (error) {
				// An unrecorded wrong PIN stays pending until a committed write records it.
				if (!matches) this.#unrecorded.add(user);
				throw error;
			}
			if (recorded) this.#unrecorded.delete(user);
			if (locked) this.#locks.set(user, locked);
			else if (outcome !== "PIN_LOCKED") this.#locks.delete(user);
			if (outcome !== null) throw new PinError(outcome);
			const proof = Object.freeze(Object.create(null)) as PinProof;
			this.#proofs.set(proof, {
				user,
				scope,
				version: initial.version,
				...readClocks(this.#clock),
				material: materialDigest(initial),
			});
			return proof;
		} catch (error) {
			throw pinFailure(error);
		} finally {
			this.#inFlight--;
			derived?.fill(0);
			initial?.hash.fill(0);
			initial?.salt.fill(0);
		}
	}
	consume(tx: SqlTransaction, proof: PinProof, user: string, scope: string): void {
		assertStoreTransaction(this.#store, tx);
		const record = this.#proofs.get(proof);
		this.#proofs.delete(proof);
		if (!record) throw new PinError("PIN_REQUIRED");
		try {
			if (this.#locked || record.user !== user || record.scope !== scope || !this.#fresh(record))
				throw new PinError("PIN_REQUIRED");
			const row = readPin(tx, user);
			if (!row) throw new PinError("PIN_CHANGED");
			let material: Buffer | undefined;
			try {
				material = materialDigest(row);
				// The proof's own verification cleared any lock, so a lock now was set after it.
				if (
					row.version !== record.version ||
					!timingSafeEqual(material, record.material) ||
					row.locked_until !== 0
				)
					throw new PinError("PIN_CHANGED");
			} finally {
				material?.fill(0);
				row.hash.fill(0);
				row.salt.fill(0);
			}
			this.#spent.set(tx, { user, scope, version: row.version });
			this.#used.add(proof);
		} catch (error) {
			throw pinFailure(error);
		} finally {
			record.material.fill(0);
		}
	}
	/** Whether `consume` took this proof: false for one that it refused or that has expired. */
	used(proof: PinProof): boolean {
		return this.#used.has(proof);
	}
	discard(proof: PinProof | PinInitialization | PinReplacement): void {
		this.#proofs.get(proof as PinProof)?.material.fill(0);
		this.#proofs.delete(proof as PinProof);
		const prepared = this.#prepared.get(proof as PinInitialization);
		if (prepared) {
			prepared.hash.fill(0);
			prepared.salt.fill(0);
			this.#prepared.delete(proof as PinInitialization);
		}
	}
	#fresh(record: Pick<Authorization, "wall" | "mono">): boolean {
		try {
			const now = readClocks(this.#clock);
			const wall = now.wall - record.wall;
			const mono = now.mono - record.mono;
			return wall >= 0 && wall <= PROOF_TTL && mono >= 0 && mono <= PROOF_TTL;
		} catch {
			return false;
		}
	}
	// Only monotonic time ends a lock this service knows, since the wall clock can be changed. A
	// lock it did not write (found at the start, or set through another connection) is given the
	// time its stored deadline leaves when first seen, at most LOCK_MS.
	#held(user: string, until: number, now: { wall: number; mono: number }): boolean {
		let lock = this.#locks.get(user);
		if (lock?.until !== until) {
			lock = { until, ends: now.mono + Math.min(until - now.wall, LOCK_MS) };
			this.#locks.set(user, lock);
		}
		return now.mono < lock.ends;
	}
	#sweep(): void {
		for (const [proof, record] of this.#proofs)
			if (!this.#fresh(record)) {
				record.material.fill(0);
				this.#proofs.delete(proof);
			}
		for (const [proof, record] of this.#prepared) {
			if (!this.#fresh(record)) {
				record.hash.fill(0);
				record.salt.fill(0);
				this.#prepared.delete(proof);
			}
		}
	}
	lock(): void {
		this.#locked = true;
		for (const record of this.#proofs.values()) record.material.fill(0);
		this.#proofs.clear();
		for (const record of this.#prepared.values()) {
			record.hash.fill(0);
			record.salt.fill(0);
		}
		this.#prepared.clear();
	}
}

/** Original same-store restore composition only; this does not authorize a restore. */
export function installPinForRestore(
	pins: unknown,
	tx: SqlTransaction,
	prepared: PinInitialization,
	user: string,
): void {
	if (pins === null || typeof pins !== "object" || types.isProxy(pins))
		throw new PinError("PIN_REQUIRED");
	const install = restoreInstallers.get(pins);
	if (!install) throw new PinError("PIN_REQUIRED");
	install(tx, prepared, user);
}
