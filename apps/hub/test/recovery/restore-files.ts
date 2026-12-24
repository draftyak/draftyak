import { createDecipheriv, createHash, hkdfSync } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import {
	BACKUP_ARTIFACT_HEADER_SIZE,
	decodeBackupArtifactHeader,
	encodeBackupArtifactHeader,
} from "../../src/recovery/backup-artifact.ts";
import { openRecoveryBytes } from "../../src/recovery/recovery-code.ts";
import { HubStore } from "../../src/store/store.ts";

/** The backup's own master key, opened from the file's header by the published layout alone. */
export function backupKey(artifactFile: string, code: Uint8Array): Buffer {
	const capsule = readFileSync(artifactFile).subarray(45, 139);
	const wrapKey = hkdfSync("sha256", code, capsule.subarray(18, 34), "draftyak/v1/recovery", 32);
	const open = createDecipheriv("aes-256-gcm", Buffer.from(wrapKey), capsule.subarray(34, 46));
	open.setAAD(capsule.subarray(0, 18));
	open.setAuthTag(capsule.subarray(78));
	return Buffer.concat([open.update(capsule.subarray(46, 78)), open.final()]);
}

/** Writes the backup as a later version would have made it: with one migration nobody here knows. */
export function laterBackup(
	artifactFile: string,
	code: Uint8Array,
	nativeBinding: string,
	target: string,
): void {
	const bytes = readFileSync(artifactFile);
	const { capsule, binding } = decodeBackupArtifactHeader(
		bytes.subarray(0, BACKUP_ARTIFACT_HEADER_SIZE),
	);
	const filename = `${target}.db`;
	writeFileSync(filename, bytes.subarray(BACKUP_ARTIFACT_HEADER_SIZE), { flag: "wx", mode: 0o600 });
	const masterKey = openRecoveryBytes(capsule, code);
	const store = new HubStore({ filename, nativeBinding, masterKey, migrations: HUB_NAMESPACES });
	try {
		store.write((tx) =>
			tx.run("INSERT INTO main._migrations_core(name,timestamp) VALUES('9999_later','2027')"),
		);
		store.checkpoint();
	} finally {
		store.close();
		masterKey.destroy();
	}
	const image = readFileSync(filename);
	rmSync(filename);
	const digest = createHash("sha256").update(image).digest("hex");
	const header = encodeBackupArtifactHeader(capsule, binding, image.length, digest);
	writeFileSync(target, Buffer.concat([header, image]), { flag: "wx", mode: 0o600 });
}
