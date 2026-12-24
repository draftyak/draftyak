import { createCipheriv, createHash, hkdfSync } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { MasterKey } from "../../src/kernel/master-key.ts";
import {
	BACKUP_ARTIFACT_HEADER_SIZE,
	decodeBackupArtifactHeader,
} from "../../src/recovery/backup-artifact.ts";
import { createRecoveryBinding } from "../../src/recovery/backup-bindings.ts";
import {
	formatRecoveryCode,
	openRecoveryBytes,
	openRecoveryFile,
	parseRecoveryCode,
	RECOVERY_FILE,
} from "../../src/recovery/recovery-code.ts";

/** The published vector, for readers in other languages. */
interface CapsuleVector {
	readonly format: string;
	readonly testOnly: boolean;
	readonly recoveryCode: string;
	readonly codeHex: string;
	readonly info: string;
	readonly capsuleHeaderHex: string;
	readonly saltHex: string;
	readonly nonceHex: string;
	readonly wrapKeyHex: string;
	readonly masterKeyHex: string;
	readonly capsuleHex: string;
	readonly bindingHex: string;
	readonly imageBytes: number;
	readonly imageSha256: string;
	readonly backupHeaderHex: string;
}
const vector = JSON.parse(
	readFileSync(new URL("./fixtures/recovery-capsule-v1.json", import.meta.url), "utf8"),
) as CapsuleVector;
const bytes = (hex: string): Buffer => Buffer.from(hex, "hex");
const madeUp = (name: string, size: number): string =>
	createHash("sha256")
		.update(`DYTEST recovery-capsule ${name}`)
		.digest("hex")
		.slice(0, 2 * size);

it("follows from its made-up inputs by the stated layout alone", () => {
	expect(vector.format).toBe("draftyak.vectors.recovery-capsule.v1");
	expect(vector.testOnly).toBe(true);
	expect(vector.codeHex).toBe(madeUp("code", 20));
	expect(vector.saltHex).toBe(madeUp("salt", 16));
	expect(vector.nonceHex).toBe(madeUp("nonce", 12));
	expect(vector.masterKeyHex).toBe(madeUp("master key", 32));
	expect(vector.imageSha256).toBe(madeUp("image", 32));

	const header = Buffer.concat([Buffer.from("draftyak-recovery"), Buffer.of(1)]);
	const [salt, nonce] = [bytes(vector.saltHex), bytes(vector.nonceHex)];
	const wrapKey = Buffer.from(
		hkdfSync("sha256", bytes(vector.codeHex), salt, "draftyak/v1/recovery", 32),
	);
	const cipher = createCipheriv("aes-256-gcm", wrapKey, nonce);
	cipher.setAAD(header);
	const sealed = Buffer.concat([cipher.update(bytes(vector.masterKeyHex)), cipher.final()]);
	const capsule = Buffer.concat([header, salt, nonce, sealed, cipher.getAuthTag()]);
	expect(vector.info).toBe("draftyak/v1/recovery");
	expect(vector.capsuleHeaderHex).toBe(header.toString("hex"));
	expect(vector.wrapKeyHex).toBe(wrapKey.toString("hex"));
	expect(vector.capsuleHex).toBe(capsule.toString("hex"));
	expect(bytes(vector.backupHeaderHex)).toHaveLength(208);
	expect(bytes(vector.backupHeaderHex).subarray(45, 139).equals(capsule)).toBe(true);
});

it("opens with the hub's own readers, from a backup's header and from mk.recovery", () => {
	const code = parseRecoveryCode(vector.recoveryCode);
	expect(code.toString("hex")).toBe(vector.codeHex);
	expect(formatRecoveryCode(code)).toBe(vector.recoveryCode);

	const encoded = bytes(vector.backupHeaderHex);
	expect(encoded).toHaveLength(BACKUP_ARTIFACT_HEADER_SIZE);
	const header = decodeBackupArtifactHeader(encoded);
	expect(header.capsule.toString("hex")).toBe(vector.capsuleHex);
	expect(header.binding.toString("hex")).toBe(vector.bindingHex);
	expect(header.byteLength).toBe(vector.imageBytes);
	expect(header.sha256).toBe(vector.imageSha256);

	const folder = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "draftyak-vector-")));
	onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
	writeFileSync(path.join(folder, RECOVERY_FILE), header.capsule, { flag: "wx", mode: 0o600 });
	const master = new MasterKey(bytes(vector.masterKeyHex));
	for (const opened of [openRecoveryBytes(header.capsule, code), openRecoveryFile(folder, code)]) {
		expect(opened.derive("db").equals(master.derive("db"))).toBe(true);
		expect(createRecoveryBinding(opened, header.capsule).toString("hex")).toBe(vector.bindingHex);
		opened.destroy();
	}
	master.destroy();
});
