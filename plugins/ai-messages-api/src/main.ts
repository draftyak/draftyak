import type { PluginInstance } from "@draftyak/sdk/context";
import { type PluginEntry, serveBootstrapped } from "@draftyak/sdk/serve";
import manifest from "../draftyak.plugin.json" with { type: "json" };
import { createMessagesPlugin, readSettings } from "./plugin.ts";

/** The plugin for one instance. Settings it can't use stop it before it serves anything. */
export function createPlugin(instance: Pick<PluginInstance, "config">): PluginEntry {
	readSettings(instance.config);
	return createMessagesPlugin(manifest);
}

export function startPlugin(
	options?: Parameters<typeof serveBootstrapped>[1],
): ReturnType<typeof serveBootstrapped> {
	return serveBootstrapped(createPlugin, options);
}

if (import.meta.main) void startPlugin();
