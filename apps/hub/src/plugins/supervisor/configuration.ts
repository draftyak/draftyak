import { PLUGIN_BOOTSTRAP_MAX_BYTES, PluginBootstrap } from "@draftyak/protocol/host-channel";
import { denseArray, ownData } from "../../extensions/values.ts";
import { refuse } from "./errors.ts";
import { encodeFrame } from "./frames.ts";
import { inertRecord } from "./generation.ts";

export interface InstanceOptions {
	/**
	 * What a plugin that serves with the SDK's serveBootstrapped starts from: plain JSON data within
	 * the limits of PluginBootstrap, copied once. Every process of the instance reads it before
	 * anything else, and only the plugin ever sees it. Without it, no such frame is written.
	 */
	readonly config?: Readonly<Record<string, unknown>>;
}

/** Levels below the instance itself; the SDK refuses a deeper one, but only once it has started. */
const MAX_DEPTH = 32;

/** Own plain JSON data, copied without running any of the caller's code. */
function plainCopy(raw: unknown): unknown {
	let room = PLUGIN_BOOTSTRAP_MAX_BYTES;
	const copy = (value: unknown, depth: number): unknown => {
		// Everything takes at least this much of the frame, so a copy never outgrows its limit.
		room -= typeof value === "string" ? value.length + 1 : 1;
		if (room < 0 || depth > MAX_DEPTH) return refuse("CONFIG_INVALID");
		if (value === null || typeof value !== "object") return value;
		if (Array.isArray(value))
			return denseArray(value, room, "unavailable").map((item) => copy(item, depth + 1));
		const result = Object.create(null) as Record<string, unknown>;
		for (const [name, item] of ownData(value, room, "unavailable")) {
			room -= name.length;
			result[name] = copy(item, depth + 1);
		}
		return result;
	};
	return copy(raw, 1);
}

/** The first frame every process of the instance gets, or undefined without a configuration. */
export function bootstrapFrame(instanceId: string, rawOptions: unknown): string | undefined {
	if (rawOptions === undefined) return undefined;
	const { config } = inertRecord(rawOptions, [], ["config"], "CONFIG_INVALID");
	if (config === undefined) return undefined;
	try {
		const message: PluginBootstrap = PluginBootstrap.parse({
			jsonrpc: "2.0",
			method: "host/bootstrap",
			params: { instance: { id: instanceId, config: plainCopy(config) } },
		});
		return encodeFrame(message, true);
	} catch {
		// The original error may quote the configuration.
		return refuse("CONFIG_INVALID");
	}
}
