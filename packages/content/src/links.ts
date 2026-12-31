/** The most addresses of one message that get a number. */
export const MAX_LINKS = 512;
/** The most characters of an address that a link can be opened with. */
export const MAX_LINK_ADDRESS = 4_096;

// Preserve ordinary tabs/newlines, but remove formatting, direction and invisible payloads.
export const INVISIBLE: RegExp =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: Removing controls is the security boundary.
	/[\p{Default_Ignorable_Code_Point}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;

export interface LinkTarget {
	/** The host in its ASCII form, which every view shows. */
	readonly host: string;
	/** Where the link leads, in the one form that the app opens. A link without it is only shown. */
	readonly address?: string;
}

const ADDRESS = /^https?:\/\/([a-z0-9._-]+|\[[0-9a-f:]+\])(?::[1-9]\d*)?\/[!-~]*$/;
/** Signs that could end an argument. The URL standard leaves some of them in a query or a fragment. */
const UNSAFE = /["<>\\^`{|}]/g;
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
/** No 0.0.0.0/8, multicast or reserved address. */
const IPV4 = new RegExp(`^(?:22[0-3]|2[01]\\d|1\\d\\d|[1-9]\\d?)(?:\\.${OCTET}){3}$`);
/** A URL parser reads a name whose last label is a number as an IPv4 address. */
const ENDS_IN_NUMBER = /(?:^|\.)(?:\d+|0x[0-9a-f]*)$/;
/** Multicast, and the reserved ::/8 with its other ways to write an IPv4 address. */
const RESERVED_IPV6 = /^\[(?:[0-9a-f]{0,2}:|ff[0-9a-f]{2}:)/;

/** Whether an app may contact a host: an IP address or a DNS name, each in its one spelling. */
function reachable(host: string): boolean {
	if (host.startsWith("[")) return host === "[::1]" || !RESERVED_IPV6.test(host);
	const name = host.endsWith(".") ? host.slice(0, -1) : host;
	if (ENDS_IN_NUMBER.test(name)) return IPV4.test(host);
	return name.length <= 253 && name.split(".").every(({ length }) => length > 0 && length <= 63);
}

/** Undefined for anything but an http or https link: such a link isn't even shown. */
export function linkTarget(value: string): LinkTarget | undefined {
	const exact = URL.parse(value);
	// An address that is only one without its invisible signs opens nowhere, but its host is shown.
	const url = exact ?? URL.parse(value.replace(INVISIBLE, "").trim());
	if (url === null) return undefined;
	const { hostname: host, href, password, protocol, username } = url;
	if ((protocol !== "http:" && protocol !== "https:") || !/^[!-~]+$/.test(host)) return undefined;
	const address = href.replace(UNSAFE, encodeURIComponent);
	// A name before the host exists to deceive, or is a password: such a link is never opened.
	const opens =
		exact !== null &&
		!username &&
		!password &&
		address.length <= MAX_LINK_ADDRESS &&
		ADDRESS.test(address) &&
		reachable(host);
	return opens ? { host, address } : { host };
}

/**
 * The numbers of one message's links: one for each different address, from 1, in the order in which
 * they are asked for. Every view of the message has to use these numbers and none of its own.
 */
export class LinkNumbers {
	/** The address of number 1 comes first. */
	readonly addresses: string[] = [];
	readonly #known = new Map<string, number>();

	/** Undefined for a link that can't be opened, and for an address after the last number. */
	of({ address }: LinkTarget): number | undefined {
		if (address === undefined) return undefined;
		const known = this.#known.get(address);
		if (known !== undefined || this.addresses.length >= MAX_LINKS) return known;
		const number = this.addresses.push(address);
		this.#known.set(address, number);
		return number;
	}
}

/** The note that stands in a message's text for a link. One without a number can't be opened. */
export function linkNote(host: string, number?: number): string {
	return number === undefined ? `[link: ${host}]` : `[link ${number}: ${host}]`;
}
/** A note without a number, from its start. */
export const UNNUMBERED_NOTE: RegExp = /^\[link: (?:\[[0-9a-f:]+\]|[^\s[\]]+)\]/;

const PUNCTUATION =
	"),.:;!?]}\u2018\u2019\u201c\u201d\u00bb\u203a\u2026\u3001\u3002\uff01\uff09\uff0c\uff1a\uff1b\uff1f";
const OPENING: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

function count(text: string, sign: string): number {
	let found = 0;
	for (let at = text.indexOf(sign); at >= 0; at = text.indexOf(sign, at + 1)) found++;
	return found;
}

/**
 * How much of a word in running text is its address. The punctuation after it belongs to the
 * sentence, except for a bracket that closes one inside the address.
 */
export function addressEnd(word: string): number {
	const surplus = new Map<string, number>();
	let end = word.length;
	for (; end > 0 && PUNCTUATION.includes(word.charAt(end - 1)); end--) {
		const sign = word.charAt(end - 1);
		const opening = OPENING[sign];
		if (opening === undefined) continue;
		const closed = surplus.get(sign) ?? count(word, sign) - count(word, opening);
		if (closed <= 0) break;
		surplus.set(sign, closed - 1);
	}
	return end;
}
