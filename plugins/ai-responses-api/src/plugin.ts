import {
	defineAiProviderPlugin,
	type PluginEntry,
	PluginError,
	type PluginInstance,
	serveBootstrapped,
} from "@draftyak/sdk";
import manifest from "../draftyak.plugin.json" with { type: "json" };
import { MODES, readSettings } from "./modes.ts";

/** The plugin for one instance. Settings it can't use stop it before it serves anything. */
export function createPlugin({ config }: Pick<PluginInstance, "config">): PluginEntry {
	const { mode = "api-key" } = config;
	const handlers = typeof mode === "string" && Object.hasOwn(MODES, mode) ? MODES[mode] : undefined;
	if (!handlers) throw new PluginError("UNSUPPORTED");
	try {
		readSettings(config);
	} catch {
		throw new PluginError("INVALID_INPUT");
	}
	return defineAiProviderPlugin({ manifest, ...handlers });
}

export function startPlugin(
	options?: Parameters<typeof serveBootstrapped>[1],
): ReturnType<typeof serveBootstrapped> {
	return serveBootstrapped(createPlugin, options);
}

if (import.meta.main) void startPlugin();
