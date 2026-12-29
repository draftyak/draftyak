// A small RFC 5322 / MIME reader written apart from src/ so parse-back checks do not share the
// renderer's implementation.

export interface ParsedHeader {
	readonly name: string;
	readonly value: string;
}

export interface ParsedPart {
	readonly headers: readonly ParsedHeader[];
	readonly mimeType: string;
	readonly params: Readonly<Record<string, string>>;
	readonly filename: string;
	readonly body: Buffer;
	readonly parts: readonly ParsedPart[];
}

export interface ParsedMailbox {
	readonly name: string;
	readonly address: string;
}

// A leading U+FEFF is part of the value, so no decoder may take it for a byte order mark.
const decode = (charset: string, bytes: Buffer): string =>
	new TextDecoder(charset, { ignoreBOM: true }).decode(bytes);

export function getHeader(
	part: { headers: readonly ParsedHeader[] },
	name: string,
): string | undefined {
	return part.headers.find((header) => header.name.toLowerCase() === name.toLowerCase())?.value;
}

function splitHead(raw: Buffer): { head: string; body: Buffer } {
	const at = raw.indexOf("\r\n\r\n");
	if (at === -1) return { head: raw.toString("latin1"), body: Buffer.alloc(0) };
	return { head: raw.subarray(0, at).toString("latin1"), body: raw.subarray(at + 4) };
}

export function parseHeaders(head: string): ParsedHeader[] {
	const unfolded = head.replace(/\r\n(?=[ \t])/g, "");
	return unfolded
		.split("\r\n")
		.filter((line) => line.includes(":"))
		.map((line) => {
			const at = line.indexOf(":");
			return { name: line.slice(0, at).trim(), value: line.slice(at + 1).trim() };
		});
}

interface Section {
	readonly text: string;
	readonly encoded: boolean;
}

// RFC 2231 4.1: only a section whose name ends in "*" is percent-encoded, the others are literal.
function rfc2231(sections: readonly Section[]): string {
	const first = sections[0]?.encoded ? /^([^']*)'[^']*'(.*)$/.exec(sections[0].text) : null;
	const bytes = sections.map(({ text, encoded }, index) => {
		const value = index === 0 && first ? (first[2] ?? "") : text;
		return encoded
			? value.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
					String.fromCharCode(Number.parseInt(hex, 16)),
				)
			: value;
	});
	// Without a named charset the bytes aren't taken for UTF-8: not every mail program would.
	return decode(first?.[1] || "us-ascii", Buffer.from(bytes.join(""), "latin1"));
}

function splitParameters(value: string): string[] {
	const items: string[] = [];
	let start = 0;
	let quoted = false;
	for (let at = 0; at < value.length; at++) {
		const character = value[at];
		if (quoted && character === "\\") {
			at++;
		} else if (character === '"') {
			quoted = !quoted;
		} else if (!quoted && character === ";") {
			items.push(value.slice(start, at));
			start = at + 1;
		}
	}
	items.push(value.slice(start));
	return items;
}

// type/subtype; name=value; name="quoted"; name*0*=charset''pct%20encoded; ...
export function parseParams(value: string): { type: string; params: Record<string, string> } {
	const [type = "", ...rest] = splitParameters(value);
	const params: Record<string, string> = {};
	const continued: Record<string, Section[]> = {};
	for (const item of rest) {
		const at = item.indexOf("=");
		if (at === -1) continue;
		const key = item.slice(0, at).trim().toLowerCase();
		const text = item
			.slice(at + 1)
			.trim()
			.replace(/^"(.*)"$/s, "$1")
			.replace(/\\(.)/g, "$1");
		const section = /^(.+?)\*(\d+)\*?$/.exec(key);
		const encoded = key.endsWith("*");
		if (section) {
			const sections = continued[section[1] ?? ""] ?? [];
			sections[Number(section[2])] = { text, encoded };
			continued[section[1] ?? ""] = sections;
		} else if (encoded) params[key.slice(0, -1)] = rfc2231([{ text, encoded }]);
		else params[key] = text;
	}
	for (const [key, sections] of Object.entries(continued)) params[key] = rfc2231(sections);
	return { type: type.trim().toLowerCase(), params };
}

function quotedPrintable(body: Buffer): Buffer {
	const text = body.toString("latin1").replace(/=\r\n/g, "");
	return Buffer.from(
		text.replace(/=([0-9A-F]{2})/gi, (_, hex: string) =>
			String.fromCharCode(Number.parseInt(hex, 16)),
		),
		"latin1",
	);
}

function decodeBody(body: Buffer, encoding: string): Buffer {
	if (encoding === "base64")
		return Buffer.from(body.toString("latin1").replace(/\s+/g, ""), "base64");
	if (encoding === "quoted-printable") return quotedPrintable(body);
	return body;
}

export function parseMessage(raw: Buffer): ParsedPart {
	const { head, body } = splitHead(raw);
	const headers = parseHeaders(head);
	const { type, params } = parseParams(getHeader({ headers }, "Content-Type") ?? "text/plain");
	const disposition = parseParams(getHeader({ headers }, "Content-Disposition") ?? "");
	const filename = disposition.params.filename ?? params.name ?? "";
	if (type.startsWith("multipart/") && params.boundary) {
		const delimiter = `--${params.boundary}`;
		const text = body.toString("latin1");
		const pieces = text.split(
			new RegExp(`(?:^|\\r\\n)${delimiter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
		);
		const parts = pieces
			.slice(1)
			.filter((piece) => !piece.startsWith("--"))
			.map((piece) => parseMessage(Buffer.from(piece.replace(/^[ \t]*\r\n/, ""), "latin1")));
		return { headers, mimeType: type, params, filename, body: Buffer.alloc(0), parts };
	}
	const encoding = (getHeader({ headers }, "Content-Transfer-Encoding") ?? "7bit").toLowerCase();
	const decoded = decodeBody(body, encoding);
	return { headers, mimeType: type, params, filename, body: decoded, parts: [] };
}

// RFC 2047 encoded words, as Gmail shows header values (its own reading, not src/mime.ts's).
export function decodeHeader(value: string): string {
	const word = /=\?([^?\s]+)\?([bq])\?([^?\s]*)\?=/gi;
	const chunks: { charset: string; bytes: Buffer }[] = [];
	let out = "";
	let last = 0;
	const flush = (): void => {
		let group: Buffer[] = [];
		let charset = "";
		for (const chunk of [...chunks, { charset: "", bytes: Buffer.alloc(0) }]) {
			if (chunk.charset !== charset && group.length > 0) {
				out += decode(charset, Buffer.concat(group));
				group = [];
			}
			charset = chunk.charset;
			group.push(chunk.bytes);
		}
		chunks.length = 0;
	};
	for (const match of value.matchAll(word)) {
		const between = value.slice(last, match.index);
		// White space between two encoded words only separates them.
		if (between !== "" && (chunks.length === 0 || !/^[ \t]+$/.test(between))) {
			flush();
			out += between;
		}
		const [, charset = "utf-8", kind = "q", text = ""] = match;
		const bytes =
			kind.toLowerCase() === "b"
				? Buffer.from(text, "base64")
				: quotedPrintable(Buffer.from(text.replace(/_/g, " "), "latin1"));
		chunks.push({ charset: charset.toLowerCase(), bytes });
		last = match.index + match[0].length;
	}
	flush();
	return out + value.slice(last);
}

// An RFC 5322 mailbox-list. A quoted name is literal (RFC 2047 5), and whatever is neither a bare
// address nor a name in front of one in angle brackets throws.
export function parseMailboxes(value: string): ParsedMailbox[] {
	const next =
		/[ \t]*(?:(?:"((?:[^"\\]|\\.)*)"|([^"<>()[\]:;@\\,.]*))[ \t]*<([^<>\s]+)>|([^<>()[\]:;\\,"@\s]+@[^<>()[\]:;\\,"@\s]+))[ \t]*(,|$)/y;
	const boxes: ParsedMailbox[] = [];
	for (let separator: string | undefined = ","; separator === ","; ) {
		const match = next.exec(value);
		if (match === null) throw new Error("not a mailbox list");
		const [, quoted, words = "", angle, bare = ""] = match;
		const name = quoted?.replace(/\\(.)/g, "$1") ?? decodeHeader(words.trim());
		boxes.push({ name, address: angle ?? bare });
		separator = match[5];
	}
	return boxes;
}
