import { AccountMode } from "@draftyak/protocol/entities/common";
import { PLUGIN_BOOTSTRAP_MAX_BYTES, PluginBootstrap } from "@draftyak/protocol/host-channel";
import { denseArray, ownData } from "../../extensions/values.ts";
import { refuse } from "./errors.ts";
import { encodeFrame } from "./frames.ts";
import { inertRecord, type PluginKind } from "./generation.ts";

export interface InstanceOptions {
	/**
	 * What a plugin that serves with the SDK's serveBootstrapped starts from: plain JSON data within
	 * the limits of PluginBootstrap, copied once. Every process of the instance reads it before
	 * anything else, and only the plugin ever sees it. Without it, no such frame is written.
	 */
	readonly config?: Readonly<Record<string, unknown>>;
	/**
	 * The mode in the record of the account a channel instance serves; its plugin gets it as the
	 * only argument after its entry. Without it, there is no argument.
	 */
	readonly accountMode?: AccountMode;
}

/** What every process of an instance starts from, checked and copied once. */
export interface InstanceSettings {
	/** The configuration as the first frame on stdin. */
	readonly bootstrap: string | undefined;
	readonly accountMode: AccountMode | undefined;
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

export function instanceSettings(
	instanceId: string,
	kind: PluginKind,
	rawOptions: unknown = {},
): InstanceSettings {
	const options = inertRecord(rawOptions, [], ["config", "accountMode"], "CONFIG_INVALID");
	return Object.freeze({
		bootstrap: bootstrapFrame(instanceId, options.config),
		accountMode: modeOf(kind, options.accountMode),
	});
}

function modeOf(kind: PluginKind, mode: unknown): AccountMode | undefined {
	if (mode === undefined) return undefined;
	const parsed = AccountMode.safeParse(mode);
	return kind === "channel" && parsed.success ? parsed.data : refuse("CONFIG_INVALID");
}

function bootstrapFrame(instanceId: string, config: unknown): string | undefined {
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
