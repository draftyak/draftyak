import "./guard.ts";
import { writeSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { runDesktopHub } from "../../src/lifecycle/desktop-hub.ts";
import { nativePluginActivations } from "../../src/lifecycle/session.ts";
import { stageShippedPlugins } from "../../src/plugins/activation/index.ts";
import { captureEgressPolicy } from "../../src/plugins/broker/network/index.ts";
import { createTestRoutes } from "../../src/plugins/broker/network/test-routes.ts";
import type { StartInput } from "./box.ts";
import { openedSession } from "./opened-session.ts";

const { ports, ca, offer } = JSON.parse(process.env.DRAFTYAK_WHOLE_HUB ?? "") as StartInput;

/**
 * Lets the owner approve the app's Gmail plugin as soon as there is an owner, and tells the test its
 * ids. The hub makes its plugins ready by itself, and two that unpack the same one get in each
 * other's way, so this waits until the hub is through.
 */
async function offerGmail(version: string): Promise<void> {
	const session = await openedSession;
	while (session.devices.currentState().ownerUserId === null) await delay(50);
	const plugins = await nativePluginActivations(session);
	await stageShippedPlugins(plugins, { versions: [] });
	const { registryId, versionId } = await plugins.stage("channel-gmail", version);
	writeSync(3, `${JSON.stringify([registryId, versionId])}\n`);
}
if (offer !== undefined)
	void offerGmail(offer).catch((error: unknown) => {
		writeSync(2, `whole-hub: no Gmail plugin to approve (${error})\n`);
	});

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
	version: "0.4.0",
	exit: (code) => process.exit(code),
	networkPolicy: captureEgressPolicy({
		deniedAddresses: [],
		deniedPorts: [],
		testRoutes: createTestRoutes({ ports, ca, signal: new AbortController().signal }),
	}),
});
