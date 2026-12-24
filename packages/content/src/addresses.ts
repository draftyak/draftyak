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

/** Every address in a text, whatever punctuation touches it. */
export function addressesIn(text: string): readonly FoundAddress[] {
	const found: FoundAddress[] = [...crossThreadTokens(text)]
		.filter((token) => token.includes("@"))
		.map((token) => ({ whole: token, plain: token }));
	for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
		const before = text.slice(Math.max(0, at - MAX_LOCAL), at).toWellFormed();
		const local = WHOLE.exec(before)?.[0];
		const domain = DOMAIN.exec(text.slice(at + 1, at + 1 + MAX_DOMAIN))?.[0];
		if (local === undefined || domain === undefined) continue;
		found.push({
			whole: `${local}@${domain}`,
			plain: `${PLAIN.exec(local)?.[0] ?? local}@${domain}`,
		});
	}
	return found;
}
