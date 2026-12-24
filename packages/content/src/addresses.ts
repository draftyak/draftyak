import { crossThreadTokens } from "./cross-thread-flags.ts";

export interface FoundAddress {
	/** With what touches it in front, such as a quote or a star, which an address can hold too. */
	readonly whole: string;
	readonly plain: string;
}

const WHOLE = /(?:"[^"\n]*"|[^\s<>()",;:[\]@]+)$/u;
const PLAIN = /[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}._%+-]*$/u;
const DOMAIN = /^(?:[\p{L}\p{M}\p{N}-]+\.)+[\p{L}\p{M}\p{N}-]*[\p{L}\p{M}\p{N}]/u;
const MAX_LOCAL = 64;
const MAX_DOMAIN = 253;

const OTHER_SCRIPT = "(?!\\p{Script_Extensions=Latin})\\p{L}";
const LOCAL_AFTER_TEXT = new RegExp(`(?<=${OTHER_SCRIPT})[A-Za-z0-9][A-Za-z0-9._%+-]*$`, "u");
/** Each one is a domain up to where only something that was written right onto it can begin. */
const DOMAIN_BEFORE_TEXT = [
	// No top-level domain holds a hyphen, except an encoded one.
	/^(?:[^.]+\.)+(?!xn--)[^.-]+(?=-[^.]*$)/iu,
	new RegExp(`^(?:[A-Za-z0-9-]+\\.)+[A-Za-z0-9-]*[A-Za-z0-9](?=\\.?${OTHER_SCRIPT})`, "u"),
	// The next sentence, without a space after the full stop.
	/^(?:[\p{Ll}\p{M}\p{N}-]+\.)+[\p{Ll}\p{M}\p{N}-]*[\p{Ll}\p{M}\p{N}](?=(?:\.[\p{Lu}\p{N}][^.]*)+$)/u,
];

/** The address without the text that stands right before or after it. */
function withoutText(address: string): string {
	const at = address.lastIndexOf("@");
	const local = address.slice(0, at);
	const domain = DOMAIN_BEFORE_TEXT.reduce(
		(rest, end) => end.exec(rest)?.[0] ?? rest,
		address.slice(at + 1),
	);
	return `${LOCAL_AFTER_TEXT.exec(local)?.[0] ?? local}@${domain}`;
}

/** Every address in a text, whatever punctuation touches it, and with and without touching words. */
export function addressesIn(text: string): readonly FoundAddress[] {
	const found: FoundAddress[] = [...crossThreadTokens(text)]
		.filter((token) => token.includes("@"))
		.map((token) => ({ whole: token, plain: token }));
	for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
		const before = text.slice(Math.max(0, at - MAX_LOCAL), at).toWellFormed();
		const local = WHOLE.exec(before)?.[0];
		const domain = DOMAIN.exec(text.slice(at + 1, at + 1 + MAX_DOMAIN))?.[0];
		if (local === undefined || domain === undefined) continue;
		const plain = `${PLAIN.exec(local)?.[0] ?? local}@${domain}`;
		const bare = withoutText(plain);
		found.push({ whole: `${local}@${domain}`, plain });
		if (bare !== plain) found.push({ whole: bare, plain: bare });
	}
	return found;
}
