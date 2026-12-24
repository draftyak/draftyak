import { crossThreadTokens } from "@draftyak/content/cross-thread-flags";
import { normalizeAddress } from "@draftyak/content/mail-parser";
import type { DraftAuthorKind, DraftContent } from "@draftyak/protocol/entities/draft";
import type { Flag } from "@draftyak/protocol/flags";
import type { SqlTransaction } from "../store/store.ts";
import { type DraftBinding, NativeDraftRevisions } from "./revisions.ts";

const visitInTransaction = NativeDraftRevisions.prototype.visitInTransaction;
// Seven or more digits with at most three separators between them, once calendar dates are gone.
const PHONE = /\p{Nd}(?:[\p{Zs}\t()./·\p{Pd}]{0,3}\p{Nd}){6,}/gu;
const DATE =
	/(?<!\p{Nd})(?:(?:19|20)\d\d([-./])\d\d?\1\d\d?|\d\d?([-./])\d\d?\2(?:19|20)\d\d)(?!\p{Nd})/gu;

function contacts(body: string): string[] {
	const addresses = [...crossThreadTokens(body)].filter((token) => token.includes("@"));
	const phones = body.replace(DATE, "|").match(PHONE) ?? [];
	return [
		...addresses.map((address) => normalizeAddress(address) ?? address),
		...phones.map((phone) => phone.replace(/\P{Nd}/gu, "")),
	];
}

/** What a revision holds that an agent can bring in, each with the flag it would get. */
function parts(content: DraftContent): Map<string, Flag> {
	const found = new Map<string, Flag>();
	if (content.channel === "email") {
		for (const address of [...content.to, ...content.cc, ...content.bcc]) {
			const detail = normalizeAddress(address) ?? address;
			found.set(`recipient ${detail}`, {
				code: "RECIPIENT_ADDED_BY_AGENT",
				severity: "ack",
				detail,
			});
		}
		for (const { filename: detail, sha256 } of content.attachments)
			found.set(`file ${sha256} ${detail}`, {
				code: "ATTACHMENT_ADDED_BY_AGENT",
				severity: "ack",
				detail,
			});
	}
	for (const contact of contacts(content.body))
		found.set(`contact ${contact}`, { code: "AGENT_INSERTED_CONTACT", severity: "ack" });
	return found;
}

/**
 * The flags for an agent's part in a draft's next revision. Each recipient, file and contact
 * belongs to the author of the revision that last brought it in, so an owner's edit around it
 * doesn't clear its flag, while removing it and adding it again does.
 */
export function agentFlags(
	tx: SqlTransaction,
	revisions: NativeDraftRevisions,
	bound: DraftBinding,
	next: { readonly author: DraftAuthorKind; readonly content: DraftContent },
): readonly Flag[] {
	let held = new Map<string, { readonly flag: Flag; readonly byAgent: boolean }>();
	const take = (author: DraftAuthorKind, content: DraftContent): void => {
		const now: typeof held = new Map();
		for (const [key, flag] of parts(content))
			now.set(key, { flag, byAgent: held.get(key)?.byAgent ?? author === "agent" });
		held = now;
	};
	visitInTransaction.call(revisions, tx, bound, ({ author, content }) =>
		take(author.kind, content),
	);
	take(next.author, next.content);
	const flags = new Map<string, Flag>([
		["AGENT_AUTHORED", { code: "AGENT_AUTHORED", severity: "ack" }],
	]);
	for (const { flag, byAgent } of held.values())
		if (byAgent) flags.set(`${flag.code} ${flag.detail ?? ""}`, flag);
	return [...flags.values()];
}
