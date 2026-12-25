import nodeFs, { writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { watchDatabase } from "../first-run-steps.ts";

// The hub as the app starts it, except that it kills itself right after the step of its start that
// the argument names: no cleanup of any kind runs, and the system drops its lock and open files.
// Without an argument it's an ordinary start.
const [step] = process.argv.slice(2);
const reach = (name: string): void => {
	if (name !== step) return;
	writeSync(2, `DYTEST ${name}\n`);
	process.kill(process.pid, "SIGKILL");
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
if (step !== undefined) {
	const folder = process.env.DRAFTYAK_DATA_DIR ?? "";
	watchDatabase(path.join(folder, "draftyak.db"), reach);
	const { mkdirSync, renameSync, unlinkSync } = nodeFs;
	nodeFs.mkdirSync = ((...args: Parameters<typeof mkdirSync>) => {
		const made = mkdirSync(...args);
		if (path.basename(String(args[0])) === "run") reach("folder");
		return made;
	}) as typeof mkdirSync;
	nodeFs.unlinkSync = (name) => {
		unlinkSync(name);
		if (path.dirname(String(name)) === folder) reach("journal gone");
	};
	nodeFs.renameSync = (from, to) => {
		renameSync(from, to);
		reach("aside");
	};
	syncBuiltinESMExports();
}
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
	exit: (code) => process.exit(code),
});
