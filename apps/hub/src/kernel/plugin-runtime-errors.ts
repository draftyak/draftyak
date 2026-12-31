/**
 * `input`: a malformed request or a plugin that isn't bundled. `forbidden`: the device lacks the
 * right. `not_found`: no such staged version, or no such operation of this device. `conflict`:
 * another operation on the same plugin is open. `stale`: the time, the candidate or the record moved
 * on. `approval`: no valid approval. `files`: the unpacked files or their package aren't what was
 * approved. `release`: the running app release doesn't hold that version any more. `inactive`: the
 * plugin isn't switched on. `unsettled`: what the plugin had waiting when it was last switched off,
 * such as unsent messages, couldn't be stopped yet.
 */
export type PluginActivationErrorCode =
	| "input"
	| "forbidden"
	| "not_found"
	| "conflict"
	| "stale"
	| "approval"
	| "files"
	| "release"
	| "inactive"
	| "unsettled"
	| "unavailable";

/** Fixed and content-free: no path, id or cause is carried. */
export class PluginActivationError extends Error {
	readonly code: PluginActivationErrorCode;
	constructor(code: PluginActivationErrorCode = "unavailable") {
		super("Native plugin activation unavailable.");
		this.name = "PluginActivationError";
		this.code = code;
	}
}

export function refuseActivation(code?: PluginActivationErrorCode): never {
	throw new PluginActivationError(code);
}
