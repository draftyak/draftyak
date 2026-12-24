import { mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { expect, vi } from "vitest";
import type { HubCompositionEntry, HubCompositionLoader } from "../../src/kernel/composition.ts";
import { loadHubComposition } from "../../src/lifecycle/composition-load.ts";
import { openNativeStorage } from "../../src/native-storage.ts";
import { installNativeBackup } from "../../src/recovery/backup-install.ts";
import {
	closeNativeBackupPreparation,
	prepareNativeBackup,
	resetNativeBackupAuthority,
} from "../../src/recovery/backup-restore.ts";
import { openRecoveryFile } from "../../src/recovery/recovery-code.ts";
import type { SqlReader } from "../../src/store/store.ts";
import { AuthorityResetFixture, NEW_PIN } from "../recovery/authority-reset-fixture.ts";
import { nativeBinding, type SessionFixture } from "./session-helpers.ts";

/** Every migration of the module that a store file holds, by its file's name. */
const applied = ({ namespace }: HubCompositionEntry, db: SqlReader): string[] =>
	db
		.all<{ name: string }>(`SELECT name FROM main._migrations_${namespace} ORDER BY name`)
		.map(({ name }) => `${name}.sql`);

/** One load of a module opens its backup, the restored file and the next session. */
export async function opensEveryStore(
	f: SessionFixture,
	archives: AuthorityResetFixture[],
	loader: HubCompositionLoader,
): Promise<void> {
	const load = vi.fn(loader);
	const composition = await loadHubComposition(load);
	const { entry } = composition;
	const files = readdirSync(entry.migrations).toSorted();
	expect(files).not.toEqual([]);

	const { artifactFile, recoveryCode } = await AuthorityResetFixture.create(
		nativeBinding,
		archives,
		false,
		false,
		false,
		{ module: { entry, seed: () => {} } },
	);
	const destination = path.join(f.scratch(), "data");
	mkdirSync(destination, { mode: 0o700 });
	const token = await prepareNativeBackup({
		artifactFile,
		destination,
		recoveryCode,
		nativeBinding,
		compositionEntry: entry,
	});
	try {
		await resetNativeBackupAuthority(token, NEW_PIN);
		await installNativeBackup(token);
	} finally {
		await closeNativeBackupPreparation(token);
	}

	const masterKey = openRecoveryFile(destination, recoveryCode);
	const filename = path.join(destination, "draftyak.db");
	const storage = await openNativeStorage({
		filename,
		nativeBinding,
		masterKey,
		compositionEntry: entry,
	});
	try {
		expect(storage.read((db) => applied(entry, db))).toEqual(files);
	} finally {
		storage.close();
	}
	const session = await f.open({ folder: destination, masterKey, composition });
	expect(session.store.read((db) => applied(entry, db))).toEqual(files);
	await session.close();
	expect(load).toHaveBeenCalledTimes(1);
}
