import {
	createHash,
	createPrivateKey,
	createPublicKey,
	generateKeyPair,
	hkdfSync,
	type KeyObject,
	randomBytes,
} from "node:crypto";
import { types } from "node:util";
import { canonicalize } from "@draftyak/protocol/jcs";
import { UtcMs } from "@draftyak/protocol/scalars";
import { type Clock, systemClock } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import { unwrapKey, wrapKey } from "../kernel/key-wrapping.ts";
import { MasterKey } from "../kernel/master-key.ts";
import {
	assertStoreTransaction,
	HubStore,
	type SqlReader,
	type SqlTransaction,
} from "../store/store.ts";

export interface PublicJwk {
	readonly kty: "RSA";
	readonly n: string;
	readonly e: string;
	/** Base64url SHA-256 of the public key's SPKI bytes. */
	readonly kid: string;
	readonly alg: "RS256";
	readonly use: "sig";
}
export interface SigningJwk extends PublicJwk {
	readonly d: string;
	readonly p: string;
	readonly q: string;
	readonly dp: string;
	readonly dq: string;
	readonly qi: string;
}
export interface JwkSet<T> {
	keys: T[];
}
/** The one refusal, whatever the reason: it names no row, path or key and keeps no cause. */
export class IssuerKeysError extends Error {
	readonly code = "ISSUER_KEYS_UNAVAILABLE";
	constructor() {
		super("Issuer keys unavailable");
		this.name = "IssuerKeysError";
	}
}
const unavailable = (): IssuerKeysError => new IssuerKeysError();
const assertStoreKey = HubStore.prototype.assertMasterKey;
const readStore = HubStore.prototype.read;
const writeStore = HubStore.prototype.write;
const deriveKey = MasterKey.prototype.derive;

interface SigningRow {
	readonly kid: string;
	readonly wrapped: Uint8Array;
	readonly public_jwk: string;
	readonly created_at: number;
}
interface CookieRow {
	readonly slot: number;
	readonly kid: string;
	readonly wrapped: Uint8Array;
	readonly created_at: number;
}
interface SavedKeys {
	readonly signing: SigningRow;
	readonly cookies: readonly CookieRow[];
}
const STORED = `SELECT
	(SELECT count(*) FROM main.oauth_issuer_keys WHERE state IS NOT 'retired') AS signing,
	(SELECT count(*) FROM main.oauth_cookie_keys) AS cookies`;
// Bound the bytes before they leave SQLite. A row left out here no longer matches its count.
const SIGNING = `SELECT kid,wrapped,public_jwk,created_at FROM main.oauth_issuer_keys
	WHERE state='active' AND retired_at IS NULL AND length(CAST(kid AS BLOB))=43 AND
	length(wrapped) BETWEEN 30 AND 4096 AND length(CAST(public_jwk AS BLOB)) BETWEEN 2 AND 1024`;
const COOKIES = `SELECT slot,kid,wrapped,created_at FROM main.oauth_cookie_keys
	WHERE slot IN (0,1) AND length(CAST(kid AS BLOB))=26 AND length(wrapped)=61 ORDER BY slot`;

/** Undefined when nothing is stored. The two tables change together, so one alone is damage. */
function readSaved(db: SqlReader): SavedKeys | undefined {
	const stored = db.get<{ signing: number; cookies: number }>(STORED);
	if (stored?.signing === 0 && stored.cookies === 0) return undefined;
	const signing = db.get<SigningRow>(SIGNING);
	const cookies = db.all<CookieRow>(COOKIES);
	if (
		stored?.signing !== 1 ||
		!signing ||
		cookies.length < 1 ||
		cookies.length !== stored.cookies ||
		cookies.some((row, slot) => row.slot !== slot)
	)
		throw unavailable();
	return { signing, cookies };
}

// Binds a wrapped key to its use, its format and the row that holds it.
const context = (use: "signing" | "cookie", row: Record<string, string | number>): Buffer =>
	Buffer.from(`draftyak/v1/issuer-key/${use}\n${canonicalize({ format: 1, ...row })}`);
const signingContext = (kid: string, createdAt: number): Buffer =>
	context("signing", { kid, createdAt });
const cookieContext = (slot: number, kid: string, createdAt: number): Buffer =>
	context("cookie", { slot, kid, createdAt });

interface SigningKey {
	readonly privateKey: KeyObject;
	readonly jwk: PublicJwk;
}
interface OpenedKeys extends SigningKey {
	/** The first signs. Erased when the callback that receives them returns. */
	readonly cookies: readonly Buffer[];
	readonly saved: SavedKeys;
}
function signingKey(pkcs8: Buffer): SigningKey {
	const privateKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
	const publicKey = createPublicKey(privateKey);
	const { n, e } = publicKey.export({ format: "jwk" });
	if (
		publicKey.asymmetricKeyType !== "rsa" ||
		publicKey.asymmetricKeyDetails?.modulusLength !== 2048 ||
		publicKey.asymmetricKeyDetails.publicExponent !== 65_537n ||
		!n ||
		!e
	)
		throw unavailable();
	const kid = createHash("sha256")
		.update(publicKey.export({ format: "der", type: "spki" }))
		.digest("base64url");
	return { privateKey, jwk: { kty: "RSA", n, e, kid, alg: "RS256", use: "sig" } };
}
function openSigningKey(row: SigningRow, key: Buffer): SigningKey {
	const pkcs8 = unwrapKey(row.wrapped, key, signingContext(row.kid, row.created_at));
	try {
		const opened = signingKey(pkcs8);
		if (opened.jwk.kid !== row.kid || canonicalize(opened.jwk) !== row.public_jwk)
			throw unavailable();
		return opened;
	} finally {
		pkcs8.fill(0);
	}
}
const openCookieKey = (row: CookieRow, key: Buffer): Buffer =>
	unwrapKey(row.wrapped, key, cookieContext(row.slot, row.kid, row.created_at));
/** The caller erases the returned PKCS#8 bytes. */
const generateSigningKey = (): Promise<Buffer> =>
	new Promise((resolve, reject) => {
		generateKeyPair(
			"rsa",
			{
				modulusLength: 2048,
				publicKeyEncoding: { format: "der", type: "spki" },
				privateKeyEncoding: { format: "der", type: "pkcs8" },
			},
			(error, _spki, pkcs8) => (error ? reject(error) : resolve(pkcs8)),
		);
	});
function insertSigningKey(tx: SqlTransaction, key: Buffer, pkcs8: Buffer, at: number): void {
	const { jwk } = signingKey(pkcs8);
	tx.run(
		"INSERT INTO main.oauth_issuer_keys(kid,state,wrapped,public_jwk,created_at) VALUES(?,'active',?,?,?)",
		[jwk.kid, wrapKey(pkcs8, key, signingContext(jwk.kid, at)), canonicalize(jwk), at],
	);
}
function insertCookieKey(
	tx: SqlTransaction,
	key: Buffer,
	slot: 0 | 1,
	{ kid, bytes, at }: { kid: string; bytes: Buffer; at: number },
): void {
	tx.run("INSERT INTO main.oauth_cookie_keys(slot,kid,wrapped,created_at) VALUES(?,?,?,?)", [
		slot,
		kid,
		wrapKey(bytes, key, cookieContext(slot, kid, at)),
		at,
	]);
}
function insertNewCookieKey(tx: SqlTransaction, key: Buffer, at: number): void {
	const bytes = randomBytes(32);
	try {
		insertCookieKey(tx, key, 0, { kid: newId(at), bytes, at });
	} finally {
		bytes.fill(0);
	}
}
/** The row stays as a record of the key; its wrapped private half does not. */
const retireSigningKey = (tx: SqlTransaction, at: number): number =>
	tx.run(
		"UPDATE main.oauth_issuer_keys SET state='retired',wrapped=NULL,retired_at=max(created_at,?) WHERE state='active'",
		[at],
	).changes;

// Shared by every IssuerKeys over one store, so a change made through one is seen by the others.
const changes = new WeakMap<HubStore, { count: number }>();

/**
 * The authorization server's signing key and cookie keys. They are stored wrapped, and each call
 * unwraps and checks them again: nothing here keeps a plain key between calls.
 */
export class IssuerKeys {
	readonly #store: HubStore;
	readonly #clock: Pick<Clock, "wallMs">;
	readonly #changes: { count: number };
	#masterKey: MasterKey | undefined;
	private constructor(store: HubStore, masterKey: MasterKey, clock: Pick<Clock, "wallMs">) {
		if (types.isProxy(store) || types.isProxy(masterKey)) throw unavailable();
		assertStoreKey.call(store, masterKey);
		this.#store = store;
		this.#clock = clock;
		this.#masterKey = masterKey;
		this.#changes = changes.get(store) ?? { count: 0 };
		changes.set(store, this.#changes);
	}
	/** Creates the keys on first use. Of two racing callers one stores its keys and both use them. */
	static async loadOrCreate(
		store: HubStore,
		masterKey: MasterKey,
		clock: Pick<Clock, "wallMs"> = systemClock,
	): Promise<IssuerKeys> {
		let pkcs8: Buffer | undefined;
		try {
			const keys = new IssuerKeys(store, masterKey, clock);
			if (readStore.call(store, readSaved) === undefined) {
				const created = await generateSigningKey();
				pkcs8 = created;
				keys.#write((tx, key) => {
					if (readSaved(tx) !== undefined) return;
					const at = keys.#now();
					insertSigningKey(tx, key, created, at);
					insertNewCookieKey(tx, key, at);
				});
			}
			keys.#read(() => undefined);
			return keys;
		} catch {
			throw unavailable();
		} finally {
			pkcs8?.fill(0);
		}
	}
	// Derived for each use and erased after it, so destroying the master key ends every use too.
	#wrappingKey<T>(use: (key: Buffer) => T): T {
		if (!this.#masterKey) throw unavailable();
		const oauth = deriveKey.call(this.#masterKey, "oauth");
		let key: Buffer | undefined;
		try {
			key = Buffer.from(
				hkdfSync("sha256", oauth, Buffer.alloc(0), "draftyak/v1/oauth/issuer-keys", 32),
			);
			return use(key);
		} finally {
			oauth.fill(0);
			key?.fill(0);
		}
	}
	#write(work: (tx: SqlTransaction, key: Buffer) => void): void {
		this.#wrappingKey((key) => writeStore.call(this.#store, (tx: SqlTransaction) => work(tx, key)));
	}
	#read<T>(use: (keys: OpenedKeys) => T): T {
		try {
			return this.#wrappingKey(
				(key) => readStore.call(this.#store, (db: SqlReader) => this.#open(db, key, use)) as T,
			);
		} catch {
			throw unavailable();
		}
	}
	#open<T>(db: SqlReader, key: Buffer, use: (keys: OpenedKeys) => T): T {
		const saved = readSaved(db);
		if (!saved) throw unavailable();
		const signing = openSigningKey(saved.signing, key);
		const cookies: Buffer[] = [];
		try {
			for (const row of saved.cookies) cookies.push(openCookieKey(row, key));
			return use({ ...signing, cookies, saved });
		} finally {
			for (const bytes of cookies) bytes.fill(0);
		}
	}
	#now(): number {
		return UtcMs.parse(this.#clock.wallMs());
	}
	/**
	 * Changes when the keys are rotated or retired, or these are locked. A provider keeps the value
	 * it was built with and closes once it differs.
	 */
	get generation(): number {
		return this.#changes.count + (this.#masterKey ? 0 : 1);
	}
	/** Holds the private key: hand it to the provider and nothing else. */
	signingJwks(): JwkSet<SigningJwk> {
		return this.#read(({ privateKey, jwk }) => {
			const { d, p, q, dp, dq, qi } = privateKey.export({ format: "jwk" });
			if (!d || !p || !q || !dp || !dq || !qi) throw unavailable();
			return { keys: [{ ...jwk, d, p, q, dp, dq, qi }] };
		});
	}
	/** The active key only: a retired one is not published again. */
	publicJwks(): JwkSet<PublicJwk> {
		return this.#read(({ jwk }) => ({ keys: [jwk] }));
	}
	/**
	 * The first key signs; a second only verifies. The caller owns these copies. A provider keeps
	 * using this memory, so erase them only after it has closed.
	 */
	cookieKeys(): Buffer[] {
		return this.#read(({ cookies }) =>
			cookies.map((bytes) => {
				// alloc, unlike from, never puts them in memory shared with other buffers.
				const copy = Buffer.alloc(bytes.length);
				copy.set(bytes);
				return copy;
			}),
		);
	}
	/** Replaces both keys. The old cookie key moves to second place and goes at the next rotation. */
	async rotate(): Promise<void> {
		let pkcs8: Buffer | undefined;
		try {
			this.#read(() => undefined);
			const created = await generateSigningKey();
			pkcs8 = created;
			this.#write((tx, key) =>
				this.#open(tx, key, ({ cookies, saved }) => {
					const at = this.#now();
					const [bytes] = cookies;
					const [signer] = saved.cookies;
					if (!bytes || !signer || retireSigningKey(tx, at) !== 1) throw unavailable();
					insertSigningKey(tx, key, created, at);
					tx.run("DELETE FROM main.oauth_cookie_keys");
					insertCookieKey(tx, key, 1, { kid: signer.kid, bytes, at: signer.created_at });
					insertNewCookieKey(tx, key, at);
				}),
			);
			this.#changes.count++;
		} catch {
			throw unavailable();
		} finally {
			pkcs8?.fill(0);
		}
	}
	/**
	 * Retires the signing key, deletes the cookie keys and returns how many keys that was. The next
	 * loadOrCreate makes new ones. If the caller rolls back, the stored keys stay in use and only
	 * providers built before this call close.
	 */
	retireForRestoreInTransaction(tx: SqlTransaction): number {
		try {
			this.#wrappingKey(() => undefined);
			assertStoreTransaction(this.#store, tx);
			this.#changes.count++;
			const signing = retireSigningKey(tx, this.#now());
			const cookies = tx.run("DELETE FROM main.oauth_cookie_keys").changes;
			if (readSaved(tx) !== undefined) throw unavailable();
			return signing + cookies;
		} catch {
			throw unavailable();
		}
	}
	/** Every later call refuses. No plain key is kept here, so dropping the master key is enough. */
	lock(): void {
		this.#masterKey = undefined;
	}
	toJSON(): string {
		return "[REDACTED]";
	}
}
