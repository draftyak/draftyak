import nodeFs, { writeSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PinService } from "../../../src/identity/pin.ts";
import { RecoveryCapsuleFileWrite } from "../../../src/recovery/backup-file.ts";
import { HubStore } from "../../../src/store/store.ts";

// The hub as the app starts it, except that it kills itself right after the step of the restore that
// its argument names: no cleanup of any kind runs, and the system drops its lock and open files.
const reach = (step: string): void => {
	if (step !== process.argv[2]) return;
	writeSync(2, `DYTEST ${step}\n`);
	process.kill(process.pid, "SIGKILL");
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};

// The restore keeps the methods it is loaded with, so these come before it.
const { open } = fs;
fs.open = async (...args) => {
	const file = await open(...args);
	if (path.basename(String(args[0])) === "image.db") {
		const write = file.write.bind(file) as (...values: unknown[]) => Promise<unknown>;
		file.write = (async (...values: unknown[]) => {
			const written = await write(...values);
			reach("copying");
			return written;
		}) as typeof file.write;
	}
	return file;
};
const { prepareInitialization } = PinService.prototype;
PinService.prototype.prepareInitialization = function (...args) {
	reach("prepared");
	return prepareInitialization.apply(this, args);
};
const { close } = HubStore.prototype;
HubStore.prototype.close = function () {
	close.call(this);
	reach("reset");
};
const { write } = RecoveryCapsuleFileWrite.prototype;
RecoveryCapsuleFileWrite.prototype.write = async function () {
	await write.call(this);
	reach("recovery-file");
};
const { renameSync } = nodeFs;
nodeFs.renameSync = (from, to) => {
	renameSync(from, to);
	reach("installed");
};
syncBuiltinESMExports();
const { runDesktopHub } = await import("../../../src/lifecycle/desktop-hub.ts");

await runDesktopHub({
	stdin: process.stdin,
	stdout: process.stdout,
	stderr: process.stderr,
	argv: [],
	execArgv: process.execArgv,
	ipc: process.channel !== undefined,
	unicodeVersion: process.versions.unicode,
	temporal: Reflect.get(globalThis, "Temporal"),
	env: process.env,
	entryFolder: fileURLToPath(new URL("../../../dist", import.meta.url)),
	events: process,
	version: "0.4.0",
	exit: (code) => process.exit(code),
});
