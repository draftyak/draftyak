import { hkdfSync, randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { openEncrypted, type SqliteDatabase } from "../../src/store/open.ts";
import { HubStore } from "../../src/store/store.ts";
import { migrations, nativeBinding } from "../store/helpers.ts";

export interface KeysFixture {
	readonly dir: string;
	readonly filename: string;
	readonly bytes: Buffer;
	readonly key: MasterKey;
	store: HubStore;
}
export const openStore = (
	{ dir, filename }: Pick<KeysFixture, "dir" | "filename">,
	masterKey: MasterKey,
	create = false,
): HubStore =>
	new HubStore({
		filename,
		nativeBinding,
		masterKey,
		create,
		migrations: {
			audit: path.join(migrations, "audit"),
			oauthkeys: path.resolve(import.meta.dirname, "../../src/oauth-as/key-migrations"),
			shadow: path.join(dir, "shadow"),
		},
	});

/** A hub database with empty key tables, or a copy of a fixture whose store is closed. */
export async function fixture(from?: KeysFixture): Promise<KeysFixture> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "draftyak-issuer-keys-"));
	const filename = path.join(dir, "draftyak.db");
	const bytes = from ? Buffer.from(from.bytes) : randomBytes(32);
	const key = new MasterKey(bytes);
	mkdirSync(path.join(dir, "shadow"));
	if (from) copyFileSync(from.filename, filename);
	const store = openStore({ dir, filename }, key, !from);
	if (!from) {
		await store.migrate("audit");
		await store.migrate("oauthkeys");
	}
	return { dir, filename, bytes, key, store };
}
export function remove(f: KeysFixture): void {
	f.store.close();
	f.key.destroy();
	f.bytes.fill(0);
	rmSync(f.dir, { recursive: true, force: true });
}
/** What a restart does to the store. */
export function reopen(f: KeysFixture): void {
	f.store.close();
	f.store = openStore(f, f.key);
}

/**
 * Edits the database over a second connection, the way someone holding its key could: past every
 * constraint and trigger, which are back in place afterwards.
 */
export function tamper(f: KeysFixture, change: (db: SqliteDatabase) => void): void {
	const db = openEncrypted({ filename: f.filename, nativeBinding }, f.key);
	try {
		const triggers = db
			.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND name GLOB 'oauth_*'")
			.all() as { name: string; sql: string }[];
		db.pragma("ignore_check_constraints = ON");
		for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`);
		change(db);
		for (const { sql } of triggers) db.exec(sql);
	} finally {
		db.close();
	}
}

export interface SigningRow {
	kid: string;
	state: string;
	wrapped: Buffer | null;
	public_jwk: string;
	created_at: number;
	retired_at: number | null;
}
export interface CookieRow {
	slot: number;
	kid: string;
	wrapped: Buffer;
	created_at: number;
}
/** Both tables as they are, signing keys in the order they were made. */
export const stored = (store: HubStore): { signing: SigningRow[]; cookies: CookieRow[] } =>
	store.read((db) => ({
		signing: db.all<SigningRow>("SELECT * FROM main.oauth_issuer_keys ORDER BY rowid"),
		cookies: db.all<CookieRow>("SELECT * FROM main.oauth_cookie_keys ORDER BY slot"),
	}));

/** The key the stored keys are wrapped with, worked out here instead of asked for. */
export function wrappingKey(key: MasterKey): Buffer {
	const oauth = key.derive("oauth");
	try {
		return Buffer.from(
			hkdfSync("sha256", oauth, Buffer.alloc(0), "draftyak/v1/oauth/issuer-keys", 32),
		);
	} finally {
		oauth.fill(0);
	}
}
