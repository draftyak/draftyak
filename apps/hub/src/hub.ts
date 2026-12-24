import manifest from "../package.json" with { type: "json" };
import { loadComposition } from "./kernel/compositions.ts";
import { runDesktopHub } from "./lifecycle/desktop-hub.ts";

await runDesktopHub({
	stdin: process.stdin,
	stdout: process.stdout,
	stderr: process.stderr,
	argv: process.argv.slice(2),
	execArgv: process.execArgv,
	ipc: process.channel !== undefined,
	unicodeVersion: process.versions.unicode,
	temporal: Reflect.get(globalThis, "Temporal"),
	env: process.env,
	entryFolder: import.meta.dirname,
	events: process,
	version: manifest.version,
	exit: (code) => process.exit(code),
	load: loadComposition,
});
