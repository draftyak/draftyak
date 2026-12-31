import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { CredentialVault } from "../../src/credentials/vault.ts";
import { newId } from "../../src/kernel/ids.ts";
import { CONTENT_NAMESPACES, HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import { copyBackupImageRows } from "../../src/recovery/backup-image-copy.ts";
import { openEncrypted } from "../../src/store/open.ts";
import { HubStore } from "../../src/store/store.ts";
import { hosted, instancesFixture, local } from "../ai-providers/instances-fixture.ts";
import { nativeBinding } from "../store/helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

it("keeps every AI instance and account choice in a backup image, whole and under the same rules", async () => {
	const f = await instancesFixture();
	cleanups.push(() => f.close());
	const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "draftyak-instances-image-")));
	cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
	const owner = f.user();
	f.create(owner, local({ settings: { stop: ["END"] } }));
	const second = f.create(owner, hosted({ training: "no-train" }));
	const going = f.create(owner);
	f.store.write((tx) => {
		f.instances.setState(tx, owner, second, "disabled");
		f.instances.setState(tx, owner, going, "removing");
	});
	const before = f.store.read((db) => f.instances.list(db, owner));
	expect(before.map(({ state, training }) => [state, training])).toEqual([
		["enabled", "may-train"],
		["disabled", "no-train"],
		["removing", "may-train"],
	]);

	f.store.write((tx) =>
		tx.run("INSERT INTO main.ai_account_providers VALUES(?,?,?,?,?,?,?,?)", [
			newId(),
			owner,
			second,
			"cloud-no-train",
			...["a", 1, "b", "c"].map((cell) => (typeof cell === "string" ? cell.repeat(64) : cell)),
		]),
	);
	const choices = (store: HubStore) =>
		store.read((db) => db.all("SELECT * FROM main.ai_account_providers"));
	const chosen = choices(f.store);
	expect(chosen).toHaveLength(1);

	const options = (name: string) => ({ filename: path.join(directory, name), nativeBinding });
	/** The schemas as delivered, which the source is compared with. */
	const delivered = async (name: string, migrations: Readonly<Record<string, string>>) => {
		const store = new HubStore({ ...options(name), masterKey: f.key, create: true, migrations });
		cleanups.push(() => store.close());
		for (const namespace of Object.keys(migrations)) await store.migrate(namespace);
		return store;
	};
	const template = await delivered("template.db", HUB_NAMESPACES);
	const content = await delivered("content.db", CONTENT_NAMESPACES);
	const image = openEncrypted({ ...options("image.db"), create: true }, f.key, "db");
	try {
		f.store.read((source) =>
			template.read((canonical) =>
				content.read((synced) => copyBackupImageRows(source, image, canonical, synced)),
			),
		);
	} finally {
		image.close();
	}

	const copied = new HubStore({ ...options("image.db"), masterKey: f.key });
	cleanups.push(() => copied.close());
	const vault = new CredentialVault(copied, f.audit, f.key, f.clock.clock);
	cleanups.push(() => vault.destroy());
	const instances = f.open({ store: copied, vault });
	expect(copied.read((db) => instances.list(db, owner))).toEqual(before);
	expect(choices(copied)).toEqual(chosen);
	expect(() => copied.write((tx) => tx.run("DELETE FROM main.ai_instances"))).toThrow(
		"Instance is in use",
	);
	copied.write((tx) => instances.remove(tx, owner, going));
	expect(copied.read((db) => instances.list(db, owner))).toEqual(before.slice(0, 2));
});
