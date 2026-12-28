import { knownFailure, type Reasons, wordsByCode } from "./shell-failures.ts";

/** Why a question of the open application got no answer from the hub, where the start has other words. */
const REASONS: Reasons = [
	[
		["HUB_NOT_OPEN", "HUB_NOT_READY", "HUB_TRUST_CHANGED"],
		"DraftYak isn't connected to your hub at the moment. It connects again by itself as soon as it can.",
	],
	[
		["HUB_TOO_MANY_CALLS"],
		"DraftYak asked your hub for too much at once. Wait a moment, then try again.",
	],
	[
		["HUB_ANSWER_INVALID"],
		"DraftYak couldn't read your hub's answer. If your hub runs on another computer, update DraftYak on both, then try again.",
	],
	[
		[
			"STORE_ALREADY_EXISTS",
			"STORE_CORRUPT",
			"STORE_INVALID_INPUT",
			"STORE_INVALID_KEY",
			"STORE_MISSING",
			"STORE_UNAVAILABLE",
			"STORE_WRITE_FAILED",
		],
		"DraftYak can't use the keys that show your hub which computer this is. If this computer's password store is locked, unlock it, then try again.",
	],
];
const BY_CODE = wordsByCode(REASONS);
/** The hub itself answered with these. */
const ANSWERS: ReadonlySet<string> = new Set([
	"FORBIDDEN",
	"HUB_EVENTS_REFUSED",
	"INVALID_REQUEST",
	"NOT_FOUND",
	"UNAVAILABLE",
]);
/** The app itself didn't pass these questions on, or ended them. */
const NOT_ASKED: ReadonlySet<string> = new Set([
	"HUB_OPERATION_FORBIDDEN",
	"HUB_REQUEST_INVALID",
	"NATIVE_CALL_ENDED",
]);

/** A fixed code as native calls end with, or null for anything else. */
export function asNativeCode(value: unknown): string | null {
	return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : null;
}

/** The fixed code that a native call was refused with, or null when it has none. */
export function nativeCode(error: unknown): string | null {
	return error instanceof Error && "code" in error ? asNativeCode(error.code) : null;
}

/** What a call that ended with this code says about the way to the hub. */
export function wayToHub(code: string | null): "open" | "lost" | "unknown" {
	if (code === null) return "lost";
	if (ANSWERS.has(code)) return "open";
	return NOT_ASKED.has(code) ? "unknown" : "lost";
}

export function knownCallFailure(code: string | null): string | undefined {
	return (code === null ? undefined : BY_CODE.get(code)) ?? knownFailure(code);
}

export function callFailureText(code: string | null): string {
	return (
		knownCallFailure(code) ??
		"DraftYak couldn't ask your hub. Try again. If it keeps happening, quit DraftYak and open it again."
	);
}
