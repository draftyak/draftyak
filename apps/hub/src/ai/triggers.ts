import type { MailHeader, ParsedMail } from "@draftyak/content";
import { EmailAddress } from "@draftyak/protocol/entities/common";
import { Contact } from "@draftyak/protocol/entities/contact";
import type { RoutingDestination } from "@draftyak/protocol/entities/routing";
import { fields, id, integer } from "../jobs/values.ts";

/** Automatic drafts one account may start in any rolling hour. */
export const AUTOMATIC_DRAFT_CAP = 10;
export const AUTOMATIC_DRAFT_CAP_WINDOW_MS = 3_600_000;

/** What the hub parsed from one raw message, without its body. */
export interface AutomaticDraftMail
	extends Pick<ParsedMail, "direction" | "auth" | "from" | "replyTo" | "to"> {
	/** The message's whole header block. */
	readonly headers: readonly MailHeader[];
}

export interface AutomaticDraftFacts {
	readonly accountId: string;
	readonly ownerAddress: string;
	readonly optedIn: boolean;
	/** Consent to draft from Gmail content automatically; the routing consent doesn't cover it. */
	readonly gmailConsent: boolean;
	readonly destination: RoutingDestination;
	/** The stored thread, oldest message first. */
	readonly thread: readonly AutomaticDraftMail[];
	/** The account's row for the newest message's sender. */
	readonly contact: Contact | null;
	/** When the account's automatic drafts started, read from storage. */
	readonly recentDraftsAt: readonly number[];
	readonly now: number;
}

export type AutomaticDraftRefusal =
	| "facts-unavailable"
	| "automatic-off"
	| "gmail-consent-missing"
	| "destination-refused"
	| "own-mail"
	| "mailing-list"
	| "bulk-mail"
	| "automated-mail"
	| "no-reply"
	| "not-direct"
	| "dmarc-not-passed"
	| "unknown-contact"
	| "rate-limited";

export type AutomaticDraftDecision =
	| { readonly allowed: true }
	| { readonly allowed: false; readonly reason: AutomaticDraftRefusal };

const FACTS: readonly (keyof AutomaticDraftFacts)[] = [
	"accountId",
	"ownerAddress",
	"optedIn",
	"gmailConsent",
	"destination",
	"thread",
	"contact",
	"recentDraftsAt",
	"now",
];
const MAIL: readonly (keyof AutomaticDraftMail)[] = [
	"direction",
	"auth",
	"from",
	"replyTo",
	"to",
	"headers",
];
const AUTOMATIC_DESTINATIONS: ReadonlySet<RoutingDestination> = new Set([
	"local",
	"cloud-no-train",
]);
const NO_REPLY = /(?:no|not|dont|never)repl(?:y|ies)|mailerdaemon/;
const ALLOWED: AutomaticDraftDecision = Object.freeze({ allowed: true });
const refuse = (reason: AutomaticDraftRefusal): AutomaticDraftDecision =>
	Object.freeze({ allowed: false, reason });

const noReply = (address: string): boolean =>
	NO_REPLY.test(
		address
			.slice(0, address.lastIndexOf("@"))
			.toLowerCase()
			.replace(/[^a-z]/g, ""),
	);

// Header text comes from the sender, so it can only refuse a draft here, never allow one.
function massMail(mail: AutomaticDraftMail): AutomaticDraftRefusal | undefined {
	const headers = [...mail.headers].map(({ key, value }) =>
		`${key}: ${value.trim()}`.toLowerCase(),
	);
	const some = (pattern: RegExp): boolean => headers.some((header) => pattern.test(header));
	// Every message has a From header; a block without one was cut and proves nothing.
	if (!some(/^from:/)) return "facts-unavailable";
	if (some(/^list-/)) return "mailing-list";
	if (some(/^precedence:/)) return "bulk-mail";
	if (some(/^auto-submitted:(?! no$)/)) return "automated-mail";
	// The parser drops an address it can't read, so a Reply-To can be there without one.
	if (some(/^reply-to:/) && mail.replyTo.length === 0) return "no-reply";
	return [...mail.from, ...mail.replyTo].some(({ address }) => noReply(address))
		? "no-reply"
		: undefined;
}

/** Decides from these facts alone; read them in the transaction that records the new draft. */
export function decideAutomaticDraft(facts: AutomaticDraftFacts): AutomaticDraftDecision {
	try {
		const given = fields(facts, FACTS) as unknown as AutomaticDraftFacts;
		if (given.optedIn !== true) return refuse("automatic-off");
		if (given.gmailConsent !== true) return refuse("gmail-consent-missing");
		if (!AUTOMATIC_DESTINATIONS.has(given.destination)) return refuse("destination-refused");
		const accountId = id(given.accountId);
		const owner = EmailAddress.parse(given.ownerAddress);
		const thread = given.thread.map((mail) => fields(mail, MAIL) as unknown as AutomaticDraftMail);
		const newest = thread.at(-1);
		if (newest === undefined) return refuse("facts-unavailable");
		const { dmarc, reason, verifiedSender: sender } = newest.auth;
		if (newest.direction !== "inbound" || sender === owner) return refuse("own-mail");
		for (const mail of thread) {
			const refusal = mail.direction === "outbound" ? undefined : massMail(mail);
			if (refusal !== undefined) return refuse(refusal);
		}
		if (!newest.to.some(({ address }) => address === owner)) return refuse("not-direct");
		if (dmarc !== "pass" || reason !== "verified" || newest.from[0]?.address !== sender)
			return refuse("dmarc-not-passed");
		const contact = given.contact === null ? null : Contact.parse(given.contact);
		if (!contact?.known || contact.accountId !== accountId || contact.addressNorm.text !== sender)
			return refuse("unknown-contact");
		const since = integer(given.now) - AUTOMATIC_DRAFT_CAP_WINDOW_MS;
		const recent = [...given.recentDraftsAt].filter((at) => integer(at) > since);
		return recent.length < AUTOMATIC_DRAFT_CAP ? ALLOWED : refuse("rate-limited");
	} catch {
		return refuse("facts-unavailable");
	}
}
