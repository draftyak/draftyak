import { serveBootstrapped } from "@draftyak/sdk/serve";
import { createPlugin } from "./plugin.ts";

export function startPlugin(
	options?: Parameters<typeof serveBootstrapped>[1],
): ReturnType<typeof serveBootstrapped> {
	return serveBootstrapped(createPlugin, options);
}

if (import.meta.main) void startPlugin();
