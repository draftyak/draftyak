import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseMail } from "@draftyak/content";
import type { EmailAccount } from "@draftyak/protocol/entities/account";
import { sha256Hex } from "@draftyak/protocol/hash";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	NativeAccounts,
	restrictNativeAccountsForRestoreInTransaction,
} from "../../src/accounts/records.ts";
import { AuditChain } from "../../src/audit/chain.ts";
import { NativeContacts, NativeContactsError } from "../../src/contacts/service.ts";
import { EventLog } from "../../src/events/log.ts";
import { DeviceRegistry } from "../../src/identity/devices.ts";
import { HubIdentity } from "../../src/identity/hub-key.ts";
import { PinService } from "../../src/identity/pin.ts";
import { WorkDatabase } from "../../src/jobs/database.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { CONTENT_NAMESPACES, HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import { openNativeStorage } from "../../src/native-storage.ts";
import { copyBackupImageRows } from "../../src/recovery/backup-image-copy.ts";
import { openEncrypted } from "../../src/store/open.ts";
import { HubStore } from "../../src/store/store.ts";
import type { MetadataAccountRef } from "../../src/sync/apply.ts";
import { nativeBinding } from "../store/helpers.ts";

const NOW = 1_800_000_000_000;
const OWNER = "dytest-owner@example.invalid";
const BEN = "dytest-ben@example.invalid";
const CLEO = "dytest-cleo@example.invalid";
const clock = { wallMs: () => NOW, monotonicMs: () => 0 };

let dir: string, key: MasterKey;
const closers: (() => void)[] = [];
beforeEach(() => {
	dir = mkdtempSync(path.join(os.tmpdir(), "draftyak-contacts-image-"));
	const bytes = randomBytes(32);
	key = new MasterKey(bytes);
	bytes.fill(0);
});
afterEach(() => {
	for (const close of closers.splice(0).reverse()) close();
	key.destroy();
	rmSync(dir, { recursive: true, force: true });
});

const options = (name: string) => ({
	filename: path.join(dir, name),
	nativeBinding,
	masterKey: key,
});
function retain(store: HubStore): HubStore {
	closers.push(() => store.close());
	return store;
}
/** A new database with exactly these delivered schemas. */
async function delivered(
	name: string,
	migrations: Readonly<Record<string, string>>,
): Promise<HubStore> {
	const store = retain(new HubStore({ ...options(name), create: true, migrations }));
	for (const namespace of Object.keys(migrations)) await store.migrate(namespace);
	return store;
}
async function hub(store: HubStore) {
	const material = key.derive("audit");
	const audit = new AuditChain(material);
	material.fill(0);
	const identity = await HubIdentity.loadOrCreate(store, key);
	const pins = new PinService(store, audit);
	const registry = new DeviceRegistry(store, audit, pins, { identity });
	closers.push(() => {
		registry.lock();
		pins.lock();
		identity.lock();
		audit.destroy();
	});
	const database = new WorkDatabase(store);
	const accounts = new NativeAccounts(
		database,
		new EventLog(database, clock.wallMs),
		audit,
		clock.wallMs,
	);
	const contacts = new NativeContacts(database, accounts, registry, clock);
	return {
		database,
		accounts,
		known: (accountId: string, address: string) =>
			database.write((scope) => contacts.isKnown(scope, accountId, address)),
		async record(ref: MetadataAccountRef, to: string) {
			const raw = Buffer.from(
				`From: ${OWNER}\r\nTo: ${to}\r\nSubject: DYTEST subject\r\n\r\nDYTEST body\r\n`,
			);
			const mail = await parseMail(raw, {
				provider: "generic",
				ownerAddresses: [OWNER],
				sentEvidence: { kind: "provider-sent", messageSha256: sha256Hex(raw) },
			});
			return database.write((scope) => contacts.recordSentMail(scope, ref, mail));
		},
	};
}
const rows = (store: HubStore) =>
	store.read((db) => db.all("SELECT * FROM main.known_contacts ORDER BY account_id,address_norm"));

it("carries the list through a backup and takes no proof from before the restore", async () => {
	const source = retain(await openNativeStorage({ ...options("source.db"), create: true }));
	const before = await hub(source);
	const account: EmailAccount = {
		channel: "email",
		id: newId(),
		userId: newId(),
		alias: "dytest-mailbox",
		mode: "full",
		status: "active",
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: NOW,
		pluginInstanceId: newId(),
		address: OWNER,
	};
	source.write((tx) => {
		tx.run("INSERT INTO main.users(id,created_at) VALUES(?,?)", [account.userId, NOW]);
		tx.run("UPDATE main.device_authority SET owner_user_id=?,bootstrap_done=1 WHERE singleton=1", [
			account.userId,
		]);
	});
	before.database.write((scope) => before.accounts.create(scope, account));
	const ref: MetadataAccountRef = {
		accountId: account.id,
		generation: 1,
		pluginInstanceId: account.pluginInstanceId,
		ownerEpoch: 0,
		mode: "full",
	};
	expect(await before.record(ref, BEN)).toBe(1);
	const stored = rows(source);
	expect(stored).toHaveLength(1);

	const template = await delivered("template.db", HUB_NAMESPACES);
	const content = await delivered("content.db", CONTENT_NAMESPACES);
	const image = openEncrypted({ ...options("image.db"), create: true }, key, "db");
	try {
		source.read((reader) =>
			template.read((canonical) =>
				content.read((synced) => copyBackupImageRows(reader, image, canonical, synced)),
			),
		);
	} finally {
		image.close();
	}
	expect(rows(source)).toEqual(stored);
	const restored = retain(new HubStore(options("image.db")));
	expect(rows(restored)).toEqual(stored);

	const after = await hub(restored);
	restored.write((tx) => {
		expect(restrictNativeAccountsForRestoreInTransaction(after.accounts, tx)).toBe(1);
		tx.run("UPDATE main.device_authority SET epoch=epoch+1,bootstrap_done=0 WHERE singleton=1");
	});
	expect(() => after.known(account.id, BEN)).toThrow(NativeContactsError);
	restored.write((tx) =>
		tx.run("UPDATE main.device_authority SET bootstrap_done=1 WHERE singleton=1"),
	);
	expect(after.known(account.id, BEN)).toBe(true);
	expect(after.known(account.id, CLEO)).toBe(false);
	const current = { ...ref, generation: 2, mode: "read_only", ownerEpoch: 1 } as const;
	for (const stale of [ref, { ...ref, ownerEpoch: 1 }, { ...current, ownerEpoch: 0 }])
		await expect(after.record(stale, CLEO)).rejects.toThrow(NativeContactsError);
	expect(rows(restored)).toEqual(stored);
	expect(await after.record(current, CLEO)).toBe(1);
	expect(after.known(account.id, CLEO)).toBe(true);
});

it("gives a hub from before the list an empty one and keeps its data", async () => {
	const { contacts: _, ...migrations } = { ...HUB_NAMESPACES, ...CONTENT_NAMESPACES };
	const earlier = await delivered("earlier.db", migrations);
	const user = { id: newId(), created_at: NOW };
	earlier.write((tx) =>
		tx.run("INSERT INTO main.users(id,created_at) VALUES(?,?)", [user.id, user.created_at]),
	);
	expect(() => rows(earlier)).toThrow("no such table");
	earlier.close();
	const upgraded = retain(await openNativeStorage(options("earlier.db")));
	expect(rows(upgraded)).toEqual([]);
	expect(upgraded.read((db) => db.all("SELECT id,created_at FROM main.users"))).toEqual([user]);
});
