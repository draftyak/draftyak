import { type PluginManifestV1, validateManifest } from "@draftyak/protocol/manifest";
import {
	defineAiProviderPlugin,
	type PluginEntry,
	type PluginInstance,
	serve,
	serveBootstrapped,
} from "@draftyak/sdk";
import manifest from "../../draftyak.plugin.json" with { type: "json" };
import { readSettings, siwcHandlers } from "./handlers.ts";

type AiProviderManifest = Extract<PluginManifestV1, { kind: "ai-provider" }>;

function deepFreeze<T>(value: T): T {
	if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const member of Object.values(value)) deepFreeze(member);
	}
	return value;
}

function validated(): Readonly<AiProviderManifest> {
	const checked = validateManifest(manifest);
	if (!checked.ok || checked.manifest.kind !== "ai-provider")
		throw new Error("plan manifest: invalid");
	return deepFreeze(checked.manifest);
}

export const planManifest: Readonly<AiProviderManifest> = validated();

/** Production entry: one handler set, no mode to select. */
export function createPlugin(): PluginEntry {
	return defineAiProviderPlugin({ manifest, ...siwcHandlers });
}

/** The plugin for one instance. Settings it can't use stop it before it serves anything. */
export function createInstance({ config }: Pick<PluginInstance, "config">): PluginEntry {
	readSettings(config);
	return createPlugin();
}

/** In-process serving, with the instance, if any, in the options. */
export function startPlugin(options?: Parameters<typeof serve>[1]): ReturnType<typeof serve> {
	return serve(createPlugin(), options);
}

// A started process takes its instance from the host's bootstrap frame and closes without one.
if (import.meta.main) void serveBootstrapped(createInstance);
