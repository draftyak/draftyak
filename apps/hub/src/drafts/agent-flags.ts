import { addressesIn } from "@draftyak/content/addresses";
import { visibleText } from "@draftyak/content/hygiene";
import { normalizeAddress } from "@draftyak/content/mail-parser";
import type { DraftAuthorKind, DraftContent } from "@draftyak/protocol/entities/draft";
import type { Flag } from "@draftyak/protocol/flags";
import type { SqlTransaction } from "../store/store.ts";
import { type DraftBinding, NativeDraftRevisions } from "./revisions.ts";

const visitInTransaction = NativeDraftRevisions.prototype.visitInTransaction;
// Seven or more digits with at most three separators between them, once calendar dates are gone.
const PHONE = /\p{Nd}(?:[\p{Zs}\t()./·_\u2212\p{Pd}]{0,3}\p{Nd}){6,}/gu;
const [YEAR, MONTH, DAY] = ["(?:19|20)\\d\\d", "(?:0?[1-9]|1[0-2])", "(?:0?[1-9]|[12]\\d|3[01])"];
const DATE = new RegExp(
	`(?<!\\p{Nd})(?:${YEAR}([-./_])${MONTH}\\1${DAY}|(?:${DAY}([-./_])${MONTH}\\2|${MONTH}([-./_])${DAY}\\3)${YEAR})(?!\\p{Nd})`,
	"gu",
);

const normalized = (address: string): string => normalizeAddress(address) ?? address;

/**
 * An address counts in both its forms: the plain one stays when only the punctuation around it
 * changes, and the whole one tells it from an address of the owner's that ends the same. An
 * invisible character hides no contact and makes no other one of it.
 */
function contacts(body: string): string[] {
	const text = visibleText(body);
	const phones = text.replace(DATE, "|").match(PHONE) ?? [];
	return [
		...addressesIn(text).flatMap(({ whole, plain }) => [
			`whole ${normalized(whole)}`,
			`plain ${normalized(plain)}`,
		]),
		...phones.map((phone) => phone.replace(/\P{Nd}/gu, "")),
	];
}

/** What a revision holds that an agent can bring in, each with the flag it would get. */
function parts(content: DraftContent): Map<string, Flag> {
	const found = new Map<string, Flag>();
	if (content.channel === "email") {
		const recipients = (part: string, addresses: readonly string[]): void => {
			for (const address of addresses) {
				const detail = normalized(address);
				found.set(`${part} ${detail}`, {
					code: "RECIPIENT_ADDED_BY_AGENT",
					severity: "ack",
					detail,
				});
			}
		};
		const visible = [...content.to, ...content.cc];
		recipients("recipient", [...visible, ...content.bcc]);
		// Showing a hidden recipient to the others adds that person for them.
		recipients("visible", visible);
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
