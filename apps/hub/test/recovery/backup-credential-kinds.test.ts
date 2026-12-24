import { randomBytes } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { isBuiltinCredentialKind } from "../../src/credentials/registry.ts";
import { newId } from "../../src/kernel/ids.ts";
import { CONTENT_NAMESPACES, HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import { openNativeStorage } from "../../src/native-storage.ts";
import { copyBackupImageRows } from "../../src/recovery/backup-image-copy.ts";
import { openEncrypted } from "../../src/store/open.ts";
import { HubStore } from "../../src/store/store.ts";
import {
	nativeBinding,
	type SessionFixture,
	sessionFixture,
} from "../lifecycle/session-helpers.ts";

let f: SessionFixture;
const stores: HubStore[] = [];
beforeEach(() => {
	f = sessionFixture("draftyak-backup-credentials-");
});
afterEach(async () => {
	for (const store of stores.splice(0)) store.close();
	await f.remove();
});
async function storage(name: string, create: boolean): Promise<HubStore> {
	const filename = path.join(f.folder, name);
	const store = await openNativeStorage({ filename, nativeBinding, masterKey: f.key(), create });
	stores.push(store);
	return store;
}
/** The delivered schemas that the source is compared with. */
async function reference(
	name: string,
	migrations: Readonly<Record<string, string>>,
): Promise<HubStore> {
	const filename = path.join(f.folder, name);
	const store = new HubStore({
		filename,
		nativeBinding,
		masterKey: f.key(),
		create: true,
		migrations,
	});
	stores.push(store);
	for (const namespace of Object.keys(migrations)) await store.migrate(namespace);
	return store;
}
const credentials = (store: HubStore) =>
	store.read((db) => db.all<{ kind: string }>("SELECT * FROM main.credentials ORDER BY id"));

it("copies a credential into a backup image only when its kind is built in", async () => {
	const kinds = {
		"gmail-oauth": "account",
		"slack-token": "account",
		"slack-app-token": "account",
		"provider-key": "provider",
		"example-kind": "provider",
		"provider-key-2": "provider",
	};
	const source = await storage("source.db", true);
	source.write((tx) => {
		for (const [kind, ownerKind] of Object.entries(kinds))
			for (const status of ["active", "refreshing", "revoked"])
				tx.run(
					"INSERT INTO main.credentials(id,owner_kind,owner_id,kind,generation,status,value) VALUES(?,?,?,?,1,?,?)",
					[
						newId(),
						ownerKind,
						newId(),
						kind,
						status,
						status === "revoked" ? null : randomBytes(64),
					],
				);
	});
	const before = credentials(source);
	expect(before).toHaveLength(18);

	const template = await reference("template.db", HUB_NAMESPACES);
	const content = await reference("content.db", CONTENT_NAMESPACES);
	const filename = path.join(f.folder, "image.db");
	const image = openEncrypted({ filename, nativeBinding, create: true }, f.key(), "db");
	try {
		source.write((tx) =>
			template.read((canonical) =>
				content.read((synced) => copyBackupImageRows(tx, image, canonical, synced)),
			),
		);
	} finally {
		image.close();
	}
	expect(credentials(source)).toEqual(before);
	const copied = credentials(await storage("image.db", false));
	expect(copied).toEqual(before.filter(({ kind }) => isBuiltinCredentialKind(kind)));
	expect(new Set(copied.map(({ kind }) => kind))).toHaveLength(4);
});
