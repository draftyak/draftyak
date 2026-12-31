import type { PluginErrorCode } from "@draftyak/protocol/errors";

export type PlanChoice = "wait" | "manage-usage" | "sign-in" | "use-api-key";

// The plugin's own table loads its SDK, so this is the browser's copy; a test compares them.
const CHOICES: Readonly<Partial<Record<PluginErrorCode, PlanChoice>>> = Object.freeze({
	AUTH_EXPIRED: "sign-in",
	AUTH_REVOKED: "sign-in",
	RATE_LIMITED: "wait",
	TRANSIENT: "wait",
	QUOTA_EXCEEDED: "manage-usage",
	PERMISSION_DENIED: "use-api-key",
	UNSUPPORTED: "use-api-key",
});

/** What a failed draft on the plan leaves to the owner; null when the failure has no choice. */
export function planChoice(reason: string): PlanChoice | null {
	return Object.hasOwn(CHOICES, reason) ? (CHOICES[reason as PluginErrorCode] ?? null) : null;
}
