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

const DRAFT_FAILURES = {
	KEY_REFUSED: "The AI provider didn't accept its key or its sign-in.",
	REQUEST_REFUSED: "The AI provider didn't accept the request. It may not offer the chosen model.",
	RATE_LIMITED: "The AI provider is limiting requests right now.",
	QUOTA_EXCEEDED: "Your usage limit with the AI provider is used up.",
	TIMED_OUT: "The AI provider took too long or wrote too much, so your hub stopped it.",
	UNAVAILABLE: "The AI provider couldn't be reached or had a problem.",
	ROUTE_REFUSED: "This account's messages weren't allowed to go to the AI provider.",
	DRAFT_CHANGED:
		"The reply, its conversation or its account changed while the suggestion was being written, so the suggestion was dropped.",
	INVALID_OUTPUT: "The AI provider's answer couldn't be used as a reply.",
	REFUSED: "The AI provider refused to write this reply.",
	TRUNCATED: "The AI provider stopped before the reply was complete.",
	UNEXPECTED: "The AI provider stopped for an unexpected reason.",
	INTERRUPTED: "Your hub stopped or restarted while the suggestion was being written.",
	CANCELLED: "The suggestion was stopped.",
} as const;

/** Why a run ended without a suggestion, in the hub's words. */
export type DraftFailure = keyof typeof DRAFT_FAILURES;

/** What the owner can look after when the model runs on the hub's own computer. */
const OWN_SERVER_FAILURES = {
	REQUEST_REFUSED:
		"The model server on your hub's computer didn't accept the request. It may not have the chosen model.",
	TIMED_OUT:
		"The model on your hub's computer took too long to start or to go on, or wrote too much, so your hub stopped it. Load the model in its own program first, then ask again.",
	UNAVAILABLE:
		"The model server on your hub's computer couldn't be reached, was still starting or had a problem. Check that it is running, then ask again.",
} as const satisfies Partial<Record<DraftFailure, string>>;

const ASK_REFUSALS = {
	conflict:
		"The reply has a newer revision, so nothing was started. Look at it before you ask again.",
	locked:
		"A send of this reply waits for your approval, is approved or is on its way, so nothing was started.",
	// The hub writes one at a time for an account. A run for this very reply comes with the answer.
	busy: "Your hub is still busy with another suggestion for this account, so nothing was started for this reply. Ask again in a few minutes.",
	syncing:
		"Your hub is fetching this account's mail, so nothing was started. Ask again in a few minutes.",
	incomplete:
		"This conversation is too long for a suggestion, or your hub doesn't have all of it yet, so nothing was started.",
	unreadable:
		"Your hub can't read a message of this conversation, so it can't suggest a reply here. Nothing was started.",
	// The owner can change these on another page or device, so they're told as past.
	NOT_CHOSEN: "When you asked, no AI provider was chosen for this account.",
	NOT_ALLOWED: "When you asked, this account wasn't allowed to use its AI provider.",
	DISABLED: "When you asked, this account's AI provider was turned off.",
	MODEL_MISSING: "When you asked, no model was chosen for this account's AI provider.",
	KEY_MISSING: "When you asked, this account's AI provider had no key.",
	PLUGIN_OFF:
		"The plugin of this account's AI provider wasn't turned on when you asked. Turn it on once under Plugins in the DraftYak desktop app, then ask again.",
	CONSENT_MISSING:
		"When you asked, you hadn't agreed that this account's messages may go to its AI provider.",
	ACCOUNT_INACTIVE: "When you asked, this account was paused, disconnected or signed out.",
	CHOICE_CHANGED:
		"The choice of this account's AI provider has changed, so nothing was started. Look above who gets the messages now before you ask again.",
	DRAFT_FULL:
		"This reply already has as many suggestions or revisions as your hub keeps for one reply, so nothing was started.",
	UNAVAILABLE: "Your hub can't suggest replies at the moment. Ask again later.",
	NOT_FOUND: "This reply or its account is no longer there, so nothing was started.",
	FORBIDDEN: "This device isn't allowed to ask for suggestions.",
	INVALID_REQUEST: "Your hub refused this request, so nothing was started.",
	CLIENT_INVALID_REQUEST: "This request can't be made, so nothing was started.",
	LOST: "Your hub didn't answer, so it isn't clear whether it started a suggestion. You can ask again: it never writes two at once for the same reply.",
	RUN_GONE: "Your hub doesn't know this suggestion any more, so it isn't clear how it ended.",
} as const;

/** Why no suggestion was started, or why this page can't follow one. */
export type AskRefusal = keyof typeof ASK_REFUSALS;

const NO_PROVIDER = {
	"not-chosen": "No AI provider is chosen for this account",
	provider:
		"The AI provider that you chose for this account isn't in use any more, or its address leads somewhere else now",
	"not-allowed": "This account's messages may not go to its AI provider",
	account: "This account is paused, disconnected or signed out",
} as const;

const PLACES: Readonly<Record<string, string>> = {
	local: "on the computer that your hub runs on",
	"local-network": "on your local network",
	"cloud-no-train": "on the internet",
	cloud: "on the internet",
	"cloud-consumer-plan": "on the internet",
};

function known(texts: Readonly<Record<string, string>>, reason: string): string | undefined {
	return Object.hasOwn(texts, reason) ? texts[reason] : undefined;
}

export function automaticRefusalText(reason: string): string {
	return known(AUTOMATIC_REFUSALS, reason) ?? "This screen doesn't know the reason.";
}

export function draftFailureText(reason: string, destination: string | null = null): string {
	return (
		(destination === "local" ? known(OWN_SERVER_FAILURES, reason) : undefined) ??
		known(DRAFT_FAILURES, reason) ??
		"The suggestion failed for a reason this page doesn't know."
	);
}

export function askRefusalText(reason: string): string {
	return known(ASK_REFUSALS, reason) ?? "Nothing was started, for a reason this page doesn't know.";
}

/** Null if the hub gives no reason. One that this page doesn't know is told like "unavailable". */
export function noProviderText(refusal: string | null): string | null {
	if (refusal === null) return null;
	const why = known(NO_PROVIDER, refusal);
	return why === undefined
		? "Your hub can't tell now which AI provider this account has."
		: `${why}, so your hub can't suggest a reply now.`;
}

/** Null is a run that ended before anything was sent. */
export function placeText(destination: string | null): string {
	if (destination === null) return "nothing was sent to it";
	return known(PLACES, destination) ?? "in a place this page doesn't know";
}
