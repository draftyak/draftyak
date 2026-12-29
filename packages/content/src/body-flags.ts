import { types } from "node:util";
import type { DraftContent } from "@draftyak/protocol/entities/draft";
import { ChatDraftContent } from "@draftyak/protocol/entities/draft/chat";
import { EmailDraftContent } from "@draftyak/protocol/entities/draft/email";
import { type Flag, Flags } from "@draftyak/protocol/flags";
import { linkMarker } from "./hygiene.ts";
import { ContentError } from "./limits.ts";

export type BodyLinkAndInvisibleFlags =
	| { status: "classified"; flags: readonly Flag[] }
	| { status: "refused"; code: "INVALID_INPUT" | "STRUCTURE_LIMIT" };
export type SubjectInvisibleFlags =
	| { status: "classified"; flags: readonly Flag[] }
	| { status: "refused"; code: "INVALID_INPUT" };

// Match incoming hygiene's invisible class without changing the stored draft body.
const INVISIBLE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: Detect the controls that require a warning.
	/[\p{Default_Ignorable_Code_Point}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;
// Consume outer dangerous URI tokens too, so their nested HTTP text is not a separate link.
const URI =
	/\b(?:https?:(?=[^\s<>"'])|(?<![@./-])www\.(?=[\w\u0080-\uffff])|(?:javascript|vbscript):(?=[^\s<>"'])|file:(?=\/)|data:(?=(?:[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+|,)))[^\s<>"']*/gi;
// Inside a word, only a scheme with a slash starts an address: names hold the rest. Underscores
// before a word are markup. The address ends where the next one starts, which may be the real one.
const INSIDE =
	/(?:(?<=\w)https?:(?=[/\\])|(?<=(?<!\w)_+)(?:https?:|www\.(?=[\w\u0080-\uffff])))(?:(?!https?:[/\\])[^\s<>"'])+/gi;

// Punctuation and markup after an address, which its host never ends with.
const TAIL = "),.;!?]}*_~`\u2026\u2019\u201d\u00bb\u203a";

function object(value: unknown): object {
	if (!value || typeof value !== "object" || types.isProxy(value) || Array.isArray(value))
		throw new ContentError("INVALID_INPUT");
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== null && prototype !== Object.prototype) throw new ContentError("INVALID_INPUT");
	return value;
}

function field(value: object, key: "channel" | "subject" | "body"): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (!descriptor || !("value" in descriptor)) throw new ContentError("INVALID_INPUT");
	return descriptor.value;
}

/**
 * Classify only link and invisible-character DATA; other flags remain with the caller. A domain
 * without a scheme or www. before it isn't taken for a link.
 */
export function classifyBodyLinkAndInvisibleFlags(
	draft: Pick<DraftContent, "channel" | "body">,
): BodyLinkAndInvisibleFlags {
	try {
		const input = object(draft);
		const channel = field(input, "channel");
		const body = field(input, "body");
		if (channel !== "email" && channel !== "chat")
			return { status: "refused", code: "INVALID_INPUT" };
		// Bound UTF-16 work before scalar counting and NFC validation in the shared schema.
		const maximum = channel === "email" ? 100_000 : 40_000;
		if (typeof body !== "string" || body.length > maximum * 2)
			return { status: "refused", code: "INVALID_INPUT" };
		const schema = channel === "email" ? EmailDraftContent.shape.body : ChatDraftContent.shape.body;
		if (!schema.safeParse(body).success) return { status: "refused", code: "INVALID_INPUT" };

		const scan = body.replace(INVISIBLE, "");
		const flags: Flag[] = [];
		if (scan.length !== body.length) flags.push({ code: "INVISIBLE_CHARS", severity: "ack" });
		const links: { index: number; host: string }[] = [];
		/** False when the text has an address there, but no host can be read from it. */
		const read = (text: string): boolean => {
			const value = text.replace(/^www\./i, "https://www.");
			// Walk once instead of repeatedly searching a long near-matching suffix.
			let tailStart = value.length;
			while (tailStart > 0 && TAIL.includes(value.charAt(tailStart - 1))) tailStart--;
			let tail = value.slice(tailStart);
			// A bare IPv6 authority's first trailing bracket belongs to the hostname.
			const authority = value.slice(0, value.length - tail.length + 1);
			if (tail.startsWith("]") && /^https?:\/\/(?:[^/?#]*@)?\[[^\]@]+\]$/i.test(authority))
				tail = tail.slice(1);
			const address = value.slice(0, value.length - tail.length);
			const known = linkMarker(address, links) !== "";
			const last = links[links.length - 1];
			// Canonical hostnames are ASCII, so this is also the shared scalar-detail limit.
			if (last && last.host.length > 1000) throw new ContentError("STRUCTURE_LIMIT");
			return known || !/^https?:\/*[^/]/i.test(address);
		};
		let unreadable = false;
		for (const [run] of [...scan.matchAll(URI), ...scan.matchAll(INSIDE)]) {
			if (!/^(?:https?:|www\.)/i.test(run)) continue;
			// A bar ends the address of a labelled chat link and of a table cell.
			const parts = run.match(/\b(?:https?:|www\.)[^|^]+/gi) ?? [run];
			for (const part of parts) if (!read(part)) unreadable = true;
			// A path or a user name can hold a bar too, so the whole run counts as well.
			if (parts[0] !== run) read(run);
		}
		for (const link of links)
			flags.push({ code: "EXTERNAL_LINK", severity: "ack", detail: link.host });
		if (unreadable) flags.push({ code: "EXTERNAL_LINK", severity: "ack" });
		return { status: "classified", flags: Flags.parse(flags) };
	} catch (error) {
		return {
			status: "refused",
			code:
				error instanceof ContentError && error.code === "STRUCTURE_LIMIT"
					? "STRUCTURE_LIMIT"
					: "INVALID_INPUT",
		};
	}
}

/** An e-mail's subject gets the body's warning about invisible characters, and no other. */
export function classifySubjectInvisibleFlags(
	draft: Pick<EmailDraftContent, "channel" | "subject">,
): SubjectInvisibleFlags {
	try {
		const input = object(draft);
		const subject = field(input, "subject");
		if (
			field(input, "channel") !== "email" ||
			typeof subject !== "string" ||
			!EmailDraftContent.shape.subject.safeParse(subject).success
		)
			return { status: "refused", code: "INVALID_INPUT" };
		const flags: Flag[] =
			subject.search(INVISIBLE) === -1 ? [] : [{ code: "INVISIBLE_CHARS", severity: "ack" }];
		return { status: "classified", flags: Flags.parse(flags) };
	} catch {
		return { status: "refused", code: "INVALID_INPUT" };
	}
}
