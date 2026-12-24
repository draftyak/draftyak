import { isIP } from "node:net";
import { type MailAuth, type MailHeader, verifyMailAuth } from "./auth-results.ts";
import type { ParsedMailbox } from "./mail.ts";

/** What a delivered message says about itself. The sender wrote it, so it's never proof. */
export interface MailFacts {
	readonly listMail: boolean;
	readonly bulkOrAutomatic: boolean;
	readonly noReplySender: boolean;
	readonly addressedToOwner: boolean;
}

function deliveryBlock(headers: readonly MailHeader[]): readonly MailHeader[] | undefined {
	// Hops inside Google read "by <address>"; the first other line is the server that took the mail in.
	const start = headers.findIndex(
		({ key, value }) => key === "received" && !isIP(/^\s*by\s+(\S+)/i.exec(value)?.[1] ?? ""),
	);
	const line = headers[start]?.value.replace(/\([^()]*\)/g, " ") ?? "";
	// The sender picks the name after "from", so nothing in it may pass for the receiving server.
	if (!/^\s*from\s+\S+\s+by\s+mx\.google\.com\s(?!.*\sby\s)/is.test(line)) return undefined;
	const below = headers.slice(start + 1);
	const end = below.findIndex(({ key }) => key === "received");
	return end < 0 ? below : below.slice(0, end);
}

/**
 * Gmail's result line without its summary of what a forwarder reported. The summary is a clause of
 * its own, so a ";" follows it.
 */
const ownResults = (line: MailHeader | undefined): string =>
	line?.value.replace(/\sarc=\w+\s*\([^()]*\)(?=\s*;)/i, "") ?? "";

function readAuth(headers: readonly MailHeader[], singleFrom: string | undefined): MailAuth {
	const auth = verifyMailAuth(headers, "gmail", singleFrom);
	const own = headers.find(
		({ key, value }) => key === "authentication-results" && /^\s*mx\.google\.com\s*;/i.test(value),
	);
	// The line repeats the sender's envelope address, and brackets in there must not hide a failure.
	// An ambiguous sender keeps its own reason, because the reply check refuses on it.
	return auth.reason !== "ambiguous-from" && /[\s;]dmarc=fail\b/i.test(ownResults(own))
		? { dmarc: "fail", reason: "dmarc-fail" }
		: auth;
}

/** Reads Gmail's own result, and the facts if the message shows its delivery by Gmail. */
export function readGmailDelivery(
	headers: readonly MailHeader[],
	singleFrom: string | undefined,
	to: readonly ParsedMailbox[],
	ownerAddresses: readonly string[],
): { readonly auth: MailAuth; readonly facts?: MailFacts } {
	const block = deliveryBlock(headers);
	if (!block) return { auth: readAuth(headers, singleFrom) };
	const lines = block.filter(({ key }) => key === "authentication-results");
	// Gmail adds its line above everything the sender sent, so only the first one can be its own.
	const auth = readAuth(lines.slice(0, 1), singleFrom);
	// All text the sender chose comes before Gmail's own result, so no bracket or quote may follow it.
	const results = ownResults(lines[0]);
	const ownPass = /^dmarc=pass(?:\s*\([^()"]*\))?[^()"]*$/i.test(
		results.slice(results.search(/dmarc=/i)),
	);
	// A contradiction cancels a pass but never a failure, or a sender could add a line to hide one.
	const doubtful =
		auth.dmarc === "pass" &&
		(!ownPass || lines.some((line) => readAuth([line], singleFrom).dmarc === "fail"));
	const says = (name: RegExp, text: RegExp): boolean =>
		headers.some(({ key, value }) => name.test(key) && text.test(value));
	return {
		auth: doubtful ? { dmarc: "none", reason: "invalid-results" } : auth,
		facts: {
			listMail: says(/^list-/, /^/),
			bulkOrAutomatic:
				says(/^precedence$/, /^\s*(?:bulk|list|junk|auto[_-]reply)\b/i) ||
				says(/^auto-submitted$/, /^(?!\s*no\s*$)/i),
			noReplySender: says(
				/^(?:from|reply-to)$/,
				/(?:no|not|dont|never)[ ._-]*repl(?:y|ies)|mailer-?daemon/i,
			),
			addressedToOwner: to.some(({ address }) =>
				ownerAddresses.some((owner) => owner.toLowerCase() === address.toLowerCase()),
			),
		},
	};
}
