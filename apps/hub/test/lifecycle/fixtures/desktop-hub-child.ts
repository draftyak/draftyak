import { fileURLToPath } from "node:url";
import { systemClock } from "../../../src/kernel/clock.ts";
import { runDesktopHub } from "../../../src/lifecycle/desktop-hub.ts";
import { createHubLifecycle, type HubLifecycle } from "../../../src/lifecycle/state.ts";

// The hub as the app starts it, except that one claim begins with it and never finishes.
const hub = createHubLifecycle({ clock: systemClock });
const lifecycle: HubLifecycle = {
	...hub,
	get state() {
		return hub.state;
	},
	async unlock(open) {
		const session = await hub.unlock(open);
		hub.beginClaim();
		return session;
	},
};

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
	entryFolder: fileURLToPath(new URL("../../../dist", import.meta.url)),
	events: process,
	version: "0.4.0",
	exit: (code) => process.exit(code),
	lifecycle,
});
