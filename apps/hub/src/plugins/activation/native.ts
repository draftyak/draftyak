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

export type NativePluginActivationsOptions = Pick<
	PluginActivationsOptions,
	"host" | "approvals" | "switchedOff"
>;

interface Opened extends NativePluginActivationsOptions {
	readonly opening: Promise<PluginActivations>;
}
const opened = new WeakMap<object, Opened>();

async function open(
	session: unknown,
	parts: NativePluginSessionParts,
	lifetime: PluginActivationLifetime,
	{ host, approvals, switchedOff }: NativePluginActivationsOptions,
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
	return openPluginActivations({
		hub: parts.hub,
		store: parts.store,
		database: parts.database,
		authorizer: new Authorizer(parts.devices),
		audit: parts.audit,
		registry,
		release,
		lifetime,
		dataRoot,
		stdioRoot: path.join(folder, "run"),
		host,
		approvals,
		switchedOff,
		clock: parts.clock,
	});
}

/** The session's only one: a second would run a plugin the first is already running. */
export function openNativePluginActivations(
	session: unknown,
	options: NativePluginActivationsOptions,
): Promise<PluginActivations> {
	try {
		const parts = nativePluginInputs(session);
		const lifetime = nativePluginRuntimeLifetime(session);
		const { host, approvals, switchedOff } = options;
		const key = session as object;
		const previous = opened.get(key);
		if (previous) {
			if (
				previous.host !== host ||
				previous.approvals !== approvals ||
				previous.switchedOff !== switchedOff
			)
				refuseActivation();
			return previous.opening;
		}
		const opening = lifetime
			.track(() => open(session, parts, lifetime, { host, approvals, switchedOff }))
			.catch(() => {
				opened.delete(key);
				return refuseActivation();
			});
		opened.set(key, { host, approvals, switchedOff, opening });
		return opening;
	} catch {
		return Promise.reject(new PluginActivationError());
	}
}
