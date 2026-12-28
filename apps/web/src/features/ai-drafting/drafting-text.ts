import type { DraftOutcome } from "@draftyak/protocol/ai-provider-v1";
import type { PluginErrorCode } from "@draftyak/protocol/errors";

const AUTOMATIC_REFUSALS = {
	"facts-unavailable": "DraftYak couldn't check everything it needs to.",
	"automatic-off": "Automatic drafting is off for this account.",
	"own-mail": "The newest message is your own.",
	"not-direct": "The message wasn't sent directly to you.",
	"unknown-contact": "The sender isn't a contact DraftYak knows.",
	"dmarc-not-passed": "Your mail provider didn't confirm the sender (DMARC).",
	"bulk-mail": "It is bulk mail.",
	"automated-mail": "It was sent automatically.",
	"mailing-list": "It came through a mailing list.",
	"no-reply": "It came from a no-reply address.",
	"destination-refused":
		"Automatic drafts go only to a local model or a cloud provider that doesn't train on your data.",
	"gmail-consent-missing": "You haven't agreed to automatic drafts for this Gmail account.",
	"rate-limited": "The limit for automatic drafts was reached.",
	"on-demand-only": "This AI provider drafts only when you ask.",
} as const;

/** Why the hub left a thread out of automatic drafting. */
export type AutomaticRefusal = keyof typeof AUTOMATIC_REFUSALS;

/** The provider contract's outcomes and errors, and the hub's own refusals to use the provider. */
export type DraftFailure =
	| "PROVIDER_CALL_REFUSED"
	| "PROVIDER_POLICY_REFUSED"
	| Exclude<DraftOutcome["kind"], "draft">
	| Exclude<PluginErrorCode, "CURSOR_EXPIRED" | "SEND_REJECTED" | "SEND_UNCERTAIN">;

const DRAFT_FAILURES: Readonly<Record<DraftFailure, string>> = {
	PROVIDER_CALL_REFUSED: "This AI provider drafts only when you ask.",
	PROVIDER_POLICY_REFUSED: "This account isn't set up to use this AI provider.",
	refusal: "The AI provider refused to write this draft.",
	truncated: "The AI provider stopped before the draft was complete.",
	invalid: "The AI provider's answer couldn't be used as a draft.",
	unexpected: "The AI provider stopped for an unexpected reason.",
	AUTH_EXPIRED: "The AI provider didn't accept the credentials.",
	AUTH_REVOKED: "The AI provider didn't accept the credentials.",
	RATE_LIMITED: "The AI provider is limiting requests right now.",
	QUOTA_EXCEEDED: "Your usage limit with the AI provider is used up.",
	NOT_FOUND: "The AI provider doesn't offer this model.",
	PERMISSION_DENIED: "The request to the AI provider wasn't allowed.",
	TRANSIENT: "The AI provider had a temporary problem.",
	INVALID_INPUT: "The request wasn't valid. Check this AI provider's settings.",
	UNSUPPORTED: "The AI provider doesn't support this request.",
};

function known(texts: Readonly<Record<string, string>>, reason: string): string | undefined {
	return Object.hasOwn(texts, reason) ? texts[reason] : undefined;
}

export function automaticRefusalText(reason: string): string {
	return known(AUTOMATIC_REFUSALS, reason) ?? "This screen doesn't know the reason.";
}

export function draftFailureText(reason: string): string {
	return known(DRAFT_FAILURES, reason) ?? "The draft failed for a reason this screen doesn't know.";
}
