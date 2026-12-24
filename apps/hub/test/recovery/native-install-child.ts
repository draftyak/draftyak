import nodeFs, { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { text } from "node:stream/consumers";
import { RecoveryCapsuleFileWrite } from "../../src/recovery/backup-file.ts";

export type KillPoint = "reset" | "recovery file" | "rename";
export interface InstallChildInput {
	readonly artifactFile: string;
	readonly destination: string;
	readonly nativeBinding: string;
	readonly recoveryCode: string;
	readonly pin: string;
	readonly point: KillPoint;
	/** Written just before the process kills itself. */
	readonly marker: string;
}

// One restore in its own process, which kills itself after the named step: no cleanup of any kind
// runs, and the system drops its lock and open files.
const input = JSON.parse(await text(process.stdin)) as InstallChildInput;
const reach = (point: KillPoint): void => {
	if (point !== input.point) return;
	writeFileSync(input.marker, point);
	process.kill(process.pid, "SIGKILL");
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};

// The restore keeps the methods it is loaded with, so these come before it.
const { write } = RecoveryCapsuleFileWrite.prototype;
RecoveryCapsuleFileWrite.prototype.write = async function (this: RecoveryCapsuleFileWrite) {
	await write.call(this);
	reach("recovery file");
};
const { renameSync } = nodeFs;
nodeFs.renameSync = (from, to) => {
	renameSync(from, to);
	reach("rename");
};
syncBuiltinESMExports();
const { prepareNativeBackup, resetNativeBackupAuthority } = await import(
	"../../src/recovery/backup-restore.ts"
);
const { installNativeBackup } = await import("../../src/recovery/backup-install.ts");

const token = await prepareNativeBackup({
	artifactFile: input.artifactFile,
	destination: input.destination,
	recoveryCode: Buffer.from(input.recoveryCode, "hex"),
	nativeBinding: input.nativeBinding,
});
await resetNativeBackupAuthority(token, input.pin);
reach("reset");
await installNativeBackup(token);
