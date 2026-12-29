import { createDecipheriv, createHash, hkdfSync } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { CONTENT_NAMESPACES } from "../../src/kernel/namespaces.ts";
import {
	BACKUP_ARTIFACT_HEADER_SIZE,
	decodeBackupArtifactHeader,
	encodeBackupArtifactHeader,
} from "../../src/recovery/backup-artifact.ts";
import { openRecoveryBytes } from "../../src/recovery/recovery-code.ts";
import { captureMigrationPlan, migrationTables } from "../../src/store/migrator.ts";
import { openEncrypted } from "../../src/store/open.ts";

/** The backup's own master key, opened from the file's header by the published layout alone. */
export function backupKey(artifactFile: string, code: Uint8Array): Buffer {
	const capsule = readFileSync(artifactFile).subarray(45, 139);
	const wrapKey = hkdfSync("sha256", code, capsule.subarray(18, 34), "draftyak/v1/recovery", 32);
	const open = createDecipheriv("aes-256-gcm", Buffer.from(wrapKey), capsule.subarray(34, 46));
	open.setAAD(capsule.subarray(0, 18));
	open.setAuthTag(capsule.subarray(78));
	return Buffer.concat([open.update(capsule.subarray(46, 78)), open.final()]);
}

/** The backup with one byte changed, counted from its end if `at` is negative. */
export function flipped(bytes: Buffer, at: number): Buffer {
	const index = at < 0 ? bytes.length + at : at;
	bytes.writeUInt8(bytes.readUInt8(index) ^ 1, index);
	return bytes;
}

/** The header's digest computed again: it is no secret, so it fits whatever the body holds now. */
export function rehashed(bytes: Buffer): Buffer {
	const body = bytes.subarray(BACKUP_ARTIFACT_HEADER_SIZE);
	createHash("sha256").update(body).digest().copy(bytes, 13);
	return bytes;
}

/** What makes today's database that of an earlier version, whose list of migrations was shorter. */
export const EARLIER: readonly (readonly [lacks: string, change: string])[] = [
	[
		"the last step of a namespace",
		"DROP TABLE native_slack_send_receipts; DELETE FROM _migrations_tickets WHERE name='0003_slack_receipts';",
	],
	[
		"the scheduling notice",
		"DROP TABLE scheduling_notices; DELETE FROM _migrations_ownersettings WHERE name='0002_scheduling_notice';",
	],
];

/** What no version leaves out: a namespace that every release has had. */
export const LOST_NAMESPACE =
	"DROP TABLE scheduling_notices; DROP TABLE owner_settings; DROP TABLE _migrations_ownersettings; DROP TABLE _migrations_ownersettings_lock;";

/** What makes today's database that of a later version, which backs up the synced content as well. */
export const WITH_CONTENT: string = [
	// As the migrator runs them: in one transaction, with foreign keys off.
	"PRAGMA foreign_keys = OFF; BEGIN;",
	...Object.entries(CONTENT_NAMESPACES).flatMap(([namespace, folder]) => {
		const { table, lock } = migrationTables(namespace);
		const plan = captureMigrationPlan(folder);
		return [
			...plan.map(({ sql }) => sql),
			`CREATE TABLE "${table}" ("name" varchar(255) not null primary key, "timestamp" varchar(255) not null);`,
			`CREATE TABLE "${lock}" ("id" varchar(255) not null primary key, "is_locked" integer default 0 not null);`,
			...plan.map(({ name }) => `INSERT INTO "${table}" VALUES('${name}','2027');`),
		];
	}),
	"COMMIT;",
].join("\n");

/** Writes the backup as a later version would have made it: with one migration nobody here knows. */
export function laterBackup(
	artifactFile: string,
	code: Uint8Array,
	nativeBinding: string,
	target: string,
): void {
	const change = "INSERT INTO _migrations_core(name,timestamp) VALUES('9999_later','2027')";
	rewrittenBackup(artifactFile, code, nativeBinding, target, change);
}

/** Writes the backup with this SQL run in its database, whole in every other way. */
export function rewrittenBackup(
	artifactFile: string,
	code: Uint8Array,
	nativeBinding: string,
	target: string,
	change: string,
): void {
	const bytes = readFileSync(artifactFile);
	const { capsule, binding } = decodeBackupArtifactHeader(
		bytes.subarray(0, BACKUP_ARTIFACT_HEADER_SIZE),
	);
	const filename = `${target}.db`;
	writeFileSync(filename, bytes.subarray(BACKUP_ARTIFACT_HEADER_SIZE), { flag: "wx", mode: 0o600 });
	const masterKey = openRecoveryBytes(capsule, code);
	const db = openEncrypted({ filename, nativeBinding }, masterKey);
	try {
		db.exec(change);
		db.pragma("wal_checkpoint(TRUNCATE)");
	} finally {
		db.close();
		masterKey.destroy();
	}
	const image = readFileSync(filename);
	rmSync(filename);
	const digest = createHash("sha256").update(image).digest("hex");
	const header = encodeBackupArtifactHeader(capsule, binding, image.length, digest);
	writeFileSync(target, Buffer.concat([header, image]), { flag: "wx", mode: 0o600 });
}
