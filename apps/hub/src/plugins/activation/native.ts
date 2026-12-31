import { mkdirSync } from "node:fs";
import path from "node:path";
import { Authorizer } from "../../authz/authorizer.ts";
import {
	assertNativePluginOwner,
	type NativePluginSessionParts,
	nativePluginInputs,
} from "../../lifecycle/native-session-context.ts";
import { nativePluginRuntimeLifetime } from "../../lifecycle/session.ts";
import { openNativePluginRegistry } from "../registry/index.ts";
import { PluginActivationError, refuseActivation } from "./errors.ts";
import type { PluginActivationLifetime } from "./lifetime.ts";
import { openNativePluginRelease } from "./release.ts";
import {
	openPluginActivations,
	type PluginActivations,
	type PluginActivationsOptions,
} from "./service.ts";
import { stageShippedPlugins } from "./shipped.ts";

export type NativePluginActivationsOptions = Pick<
	PluginActivationsOptions,
	"host" | "approvals" | "switchedOff" | "surfaceReplaced"
>;

interface Opened extends NativePluginActivationsOptions {
	readonly opening: Promise<PluginActivations>;
}
const opened = new WeakMap<object, Opened>();

async function open(
	session: unknown,
	parts: NativePluginSessionParts,
	lifetime: PluginActivationLifetime,
	{ host, approvals, switchedOff, surfaceReplaced }: NativePluginActivationsOptions,
): Promise<PluginActivations> {
	const registry = await openNativePluginRegistry(session);
	const release = await openNativePluginRelease(session);
	assertNativePluginOwner(session, parts);
	const folder = path.dirname(parts.directory);
	const dataRoot = path.join(folder, "plugin-data");
	try {
		mkdirSync(dataRoot, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	let service: PluginActivations | undefined;
	const makeReady = (): void => {
		// An opening service already tells of what is off; the call after it covers every plugin.
		if (service) void stageShippedPlugins(service, release);
	};
	service = await openPluginActivations({
		hub: parts.hub,
		store: parts.store,
		database: parts.database,
		authorizer: new Authorizer(parts.devices),
		audit: parts.audit,
		registry,
		release,
		lifetime,
		plugins: parts.plugins,
		dataRoot,
		stdioRoot: path.join(folder, "run"),
		host,
		approvals,
		switchedOff(instance) {
			makeReady();
			return switchedOff(instance);
		},
		surfaceReplaced,
		clock: parts.clock,
	});
	makeReady();
	return service;
}

/**
 * The session's only one: a second would run a plugin the first is already running. It makes the
 * release's plugins ready for review by itself, in the background.
 */
export function openNativePluginActivations(
	session: unknown,
	options: NativePluginActivationsOptions,
): Promise<PluginActivations> {
	try {
		const parts = nativePluginInputs(session);
		const lifetime = nativePluginRuntimeLifetime(session);
		const { host, approvals, switchedOff, surfaceReplaced } = options;
		const key = session as object;
		const previous = opened.get(key);
		if (previous) {
			if (
				previous.host !== host ||
				previous.approvals !== approvals ||
				previous.switchedOff !== switchedOff ||
				previous.surfaceReplaced !== surfaceReplaced
			)
				refuseActivation();
			return previous.opening;
		}
		const opening = lifetime
			.track(() =>
				open(session, parts, lifetime, { host, approvals, switchedOff, surfaceReplaced }),
			)
			.catch(() => {
				opened.delete(key);
				return refuseActivation();
			});
		opened.set(key, { host, approvals, switchedOff, surfaceReplaced, opening });
		return opening;
	} catch {
		return Promise.reject(new PluginActivationError());
	}
}
