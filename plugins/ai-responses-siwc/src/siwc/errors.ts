import type { PluginErrorCode as Code } from "@draftyak/protocol/errors";
import { PluginError } from "@draftyak/sdk/errors";
import { SiwcFailure, siwcPluginError } from "./failure.ts";

/** The plan's documented errors, the same from a status as from inside a stream. */
export const PLAN_ERRORS: Readonly<Record<string, Code>> = Object.freeze({
	subscription_sharing_usage_limit_exceeded: "QUOTA_EXCEEDED",
	subscription_sharing_usage_unavailable: "TRANSIENT",
	subscription_sharing_user_unavailable: "TRANSIENT",
	subscription_sharing_user_not_eligible: "PERMISSION_DENIED",
	subscription_sharing_unsupported_capability: "UNSUPPORTED",
	subscription_sharing_route_not_supported: "UNSUPPORTED",
	subscription_sharing_invalid_user: "AUTH_REVOKED",
	chatpass_v2_scope_not_authorized: "PERMISSION_DENIED",
	chatpass_v2_invalid_authorization_context: "PERMISSION_DENIED",
});

export type PlanChoice = "wait" | "manage-usage" | "sign-in" | "use-api-key";

const CHOICES: Readonly<Partial<Record<Code, PlanChoice>>> = Object.freeze({
	AUTH_EXPIRED: "sign-in",
	AUTH_REVOKED: "sign-in",
	RATE_LIMITED: "wait",
	TRANSIENT: "wait",
	QUOTA_EXCEEDED: "manage-usage",
	PERMISSION_DENIED: "use-api-key",
	UNSUPPORTED: "use-api-key",
});

/**
 * What a failed plan call leaves to the owner, read from its code, the one fact a tool error
 * carries. An API key bills the owner another way, so it is offered and never switched to.
 */
export function planChoice(code: Code): PlanChoice | null {
	return (Object.hasOwn(CHOICES, code) ? CHOICES[code] : undefined) ?? null;
}

/** The tool boundary: a fixed code and at most a retry hint, never a detail. */
export function planError(error: unknown): PluginError {
	if (error instanceof SiwcFailure && (error.source === "http" || error.source === "event")) {
		const { apiCode, retryAfterMs } = error.facts;
		const code =
			apiCode !== undefined && Object.hasOwn(PLAN_ERRORS, apiCode)
				? PLAN_ERRORS[apiCode]
				: undefined;
		if (code !== undefined)
			return new PluginError(code, retryAfterMs === undefined ? {} : { retryAfterMs });
	}
	return siwcPluginError(error);
}
