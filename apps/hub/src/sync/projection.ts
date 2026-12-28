import { Buffer } from "node:buffer";
import { checkedParsedMail, type ParsedMail } from "@draftyak/content";
import {
	MAX_EMAIL_LIST_ITEMS,
	MediaType,
	type UntrustedText,
} from "@draftyak/protocol/entities/common";
import { EmailMessage } from "@draftyak/protocol/entities/message";

const displayFields = EmailMessage.pick({
	direction: true,
	from: true,
	fromTruncated: true,
	replyTo: true,
	replyToTruncated: true,
	to: true,
	toTruncated: true,
	cc: true,
	ccTruncated: true,
	bcc: true,
	bccTruncated: true,
	subject: true,
	dmarc: true,
	attachments: true,
	attachmentsTruncated: true,
});

export type ParsedEmailDisplayFields = Readonly<
	Pick<
		EmailMessage,
		| "direction"
		| "from"
		| "fromTruncated"
		| "replyTo"
		| "replyToTruncated"
		| "to"
		| "toTruncated"
		| "cc"
		| "ccTruncated"
		| "bcc"
		| "bccTruncated"
		| "subject"
		| "dmarc"
		| "attachments"
		| "attachmentsTruncated"
	>
>;

const LISTS = ["from", "replyTo", "to", "cc", "bcc", "attachments"] as const;

export class NativeProjectionError extends Error {
	readonly code = "PROJECTION_UNAVAILABLE";
	constructor() {
		super("Content projection unavailable");
		this.name = "NativeProjectionError";
	}
}

export function untrustedText(value: string, maximum: number): UntrustedText {
	if (typeof value !== "string" || !value.isWellFormed()) throw new NativeProjectionError();
	let count = 0;
	let end = 0;
	for (const scalar of value) {
		if (count === maximum)
			return { untrusted: true as const, text: value.slice(0, end), truncated: true as const };
		count++;
		end += scalar.length;
	}
	return { untrusted: true as const, text: value };
}

function mailboxes(values: ParsedMail["from"]) {
	return values.slice(0, MAX_EMAIL_LIST_ITEMS).map((value) => ({
		address: { untrusted: true as const, text: value.address },
		name: value.name === undefined ? null : untrustedText(value.name, 256),
	}));
}

function contentType(value: string): string {
	const normalized = value.split(";", 1)[0]?.trim().toLowerCase();
	const parsed = MediaType.safeParse(normalized);
	return parsed.success ? parsed.data : "application/octet-stream";
}

/** Bounded display fields; canonical IDs, receipt provenance and stored state are joined separately. */
export function projectParsedEmailDisplay(mail: ParsedMail): ParsedEmailDisplayFields {
	try {
		const checked = checkedParsedMail(mail);
		const cut = (values: readonly unknown[]) =>
			values.length > MAX_EMAIL_LIST_ITEMS ? (true as const) : undefined;
		const result = displayFields.parse({
			direction: checked.direction,
			from: mailboxes(checked.from),
			...(cut(checked.from) ? { fromTruncated: true } : {}),
			replyTo: mailboxes(checked.replyTo),
			...(cut(checked.replyTo) ? { replyToTruncated: true } : {}),
			to: mailboxes(checked.to),
			...(cut(checked.to) ? { toTruncated: true } : {}),
			cc: mailboxes(checked.cc),
			...(cut(checked.cc) ? { ccTruncated: true } : {}),
			bcc: mailboxes(checked.bcc),
			...(cut(checked.bcc) ? { bccTruncated: true } : {}),
			subject: untrustedText(checked.subject, 2000),
			dmarc: checked.auth.dmarc,
			attachments: checked.attachments.slice(0, MAX_EMAIL_LIST_ITEMS).map((attachment) => ({
				// An unnamed attachment has an empty untrusted name, without an invented filename.
				filename: untrustedText(attachment.filename ?? "", 256),
				contentType: contentType(attachment.mimeType),
				size: attachment.size,
			})),
			...(cut(checked.attachments) ? { attachmentsTruncated: true } : {}),
		});
		return Object.freeze(result);
	} catch {
		throw new NativeProjectionError();
	}
}

/** Display fields that were stored as JSON. */
export function storedEmailDisplay(value: unknown): ParsedEmailDisplayFields {
	const result = displayFields.safeParse(value);
	if (!result.success) throw new NativeProjectionError();
	return Object.freeze(result.data);
}

/** The contract lets a smaller budget keep fewer items, as long as the row says so. */
export function fittedLists<T extends Pick<EmailMessage, (typeof LISTS)[number]>>(
	full: T,
	maxBytes: number,
): T {
	let row = full;
	let keep = MAX_EMAIL_LIST_ITEMS;
	while (keep > 0 && Buffer.byteLength(JSON.stringify(row), "utf8") > maxBytes) {
		keep = Math.floor(keep / 2);
		const cut = LISTS.filter((list) => full[list].length > keep).flatMap((list) => [
			[list, full[list].slice(0, keep)],
			[`${list}Truncated`, true],
		]);
		row = { ...full, ...Object.fromEntries(cut) };
	}
	return row;
}
