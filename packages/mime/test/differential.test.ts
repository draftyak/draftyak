import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import fc, { type Arbitrary } from "fast-check";
import PostalMime, { type Address, addressParser, decodeWords } from "postal-mime";
import { describe, expect, it } from "vitest";
import {
	type Attachment,
	type ClaimStamp,
	type ListHeader,
	MAX_ATTACHMENTS,
	MAX_LINE_BYTES,
	MAX_RECIPIENTS,
	MAX_REFERENCES,
	type Mailbox,
	MimeError,
	type MimeErrorCode,
	type MimeInput,
	type RenderedMime,
	renderMime,
} from "../src/index.ts";
import {
	decodeHeader,
	getHeader,
	type ParsedMailbox,
	type ParsedPart,
	parseHeaders,
	parseMailboxes,
	parseMessage,
	parseParams,
} from "./mime-parse.ts";

// Random mails are rendered and read back by two readers that share no code with the renderer:
// mime-parse.ts and postal-mime. The seed is fixed, so a red run can be repeated.
const RUNS = 300;
const OPTIONS = {
	seed: 20_261_224,
	numRuns: RUNS,
	// Before the test times out, so that a red run still shows its counterexample.
	interruptAfterTimeLimit: 25_000,
	markInterruptAsFailure: true,
};

interface Mail {
	readonly input: MimeInput;
	readonly stamp: ClaimStamp;
}

/** What a mail says to whoever reads it. */
interface Reading {
	readonly from: readonly ParsedMailbox[];
	readonly to: readonly ParsedMailbox[];
	readonly cc: readonly ParsedMailbox[];
	readonly bcc: readonly ParsedMailbox[];
	readonly subject: string;
	readonly messageId: string;
	readonly inReplyTo: string;
	readonly references: string;
	readonly dateMs: number;
	readonly list: Readonly<Record<string, string>>;
	readonly text: string;
	readonly files: readonly {
		readonly name: string;
		readonly type: string;
		readonly bytes: string;
	}[];
}

const LISTS: readonly ListHeader[] = [
	"archive",
	"help",
	"id",
	"owner",
	"post",
	"subscribe",
	"unsubscribe",
	"unsubscribe-post",
];
// Each domain as somebody types it and as a mail carries it.
const DOMAINS: Readonly<Record<string, string>> = {
	"example.test": "example.test",
	"Mail.EXAMPLE.test": "mail.example.test",
	"bücher.test": "xn--bcher-kva.test",
	"xn--bcher-kva.test": "xn--bcher-kva.test",
	"日本語.test": "xn--wgv71a119e.test",
};

const base64 = (bytes: string | ArrayBuffer | Uint8Array): string =>
	Buffer.from(bytes as Uint8Array).toString("base64");
const carried = (address: string): string => {
	const at = address.lastIndexOf("@") + 1;
	return address.slice(0, at) + DOMAINS[address.slice(at)];
};
const inner = (value: string): string => value.replace(/^[ \t]+/, "").replace(/[ \t]+$/, "");
const lists = (value: (name: ListHeader) => string): Record<string, string> =>
	Object.fromEntries(
		LISTS.map((name) => [name, inner(value(name))]).filter(([, text]) => text !== ""),
	);

function meaning({ input, stamp }: Mail): Reading {
	const boxes = (list: readonly Mailbox[] = []): ParsedMailbox[] =>
		list.map(({ name = "", address }) => ({ name, address: carried(address) }));
	const lines = input.text.replace(/\r\n?/g, "\n");
	const files = input.attachments ?? [];
	return {
		from: boxes([input.from]),
		to: boxes(input.to),
		cc: boxes(input.cc),
		bcc: [],
		subject: input.subject,
		messageId: stamp.messageId,
		inReplyTo: input.inReplyTo ?? "",
		references: (input.references ?? []).join(" "),
		dateMs: stamp.dateMs,
		list: lists((name) => input.list?.[name] ?? ""),
		// Where no other part follows, the last line ends like the lines before it.
		text: files.length > 0 || lines === "" ? lines : lines.replace(/(?<!\n)$/, "\n"),
		files: files.map(({ filename, contentType, content }) => ({
			name: filename,
			type: contentType.toLowerCase(),
			bytes: base64(content),
		})),
	};
}

function ownReading(raw: Buffer): Reading {
	const mail = parseMessage(raw);
	const value = (name: string): string => getHeader(mail, name) ?? "";
	const boxes = (name: string): ParsedMailbox[] =>
		getHeader(mail, name) === undefined ? [] : parseMailboxes(value(name));
	const disposition = (part: ParsedPart): ReturnType<typeof parseParams> =>
		parseParams(getHeader(part, "Content-Disposition") ?? "");
	const leaves = mail.mimeType === "multipart/mixed" ? mail.parts : [mail];
	const files = leaves.filter((part) => disposition(part).type === "attachment");
	const [text, ...further] = leaves.filter((part) => !files.includes(part));
	expect([text?.mimeType ?? "text/plain", ...further]).toEqual(["text/plain"]);
	// The Content-Type repeats the file name for old readers, which also decode encoded words in quotes.
	for (const part of files) {
		const { name = "", ...others } = part.params;
		const { filename = "", ...more } = disposition(part).params;
		expect({ ...others, ...more }).toEqual({});
		expect([filename, decodeHeader(filename)]).toContain(decodeHeader(name));
	}
	return {
		from: boxes("From"),
		to: boxes("To"),
		cc: boxes("Cc"),
		bcc: boxes("Bcc"),
		subject: decodeHeader(value("Subject")),
		messageId: value("Message-ID"),
		inReplyTo: value("In-Reply-To"),
		references: value("References"),
		dateMs: Date.parse(value("Date")),
		list: lists((name) => value(`List-${name}`)),
		// RFC 2045 5.2: text that names no charset is ASCII, whatever its bytes look like.
		text: new TextDecoder(text?.params.charset ?? "us-ascii", { fatal: true, ignoreBOM: true })
			.decode(text?.body)
			.replaceAll("\r\n", "\n"),
		files: files.map(({ filename, mimeType, body }) => ({
			name: filename,
			type: mimeType,
			bytes: base64(body),
		})),
	};
}

async function postalReading(raw: Buffer): Promise<Reading> {
	const mail = await PostalMime.parse(raw);
	// It also decodes encoded words inside message ids, where RFC 2047 5 allows none, so the ids are
	// taken from the header values.
	const value = (key: string): string =>
		mail.headers
			.filter((header) => header.key === key)
			.map((header) => header.value)
			.join("\n");
	const boxes = (list: readonly Address[] = []): ParsedMailbox[] =>
		list.map(({ name, address = "a group" }) => ({ name, address }));
	return {
		from: boxes(addressParser(value("from"))),
		to: boxes(mail.to),
		cc: boxes(mail.cc),
		bcc: boxes(mail.bcc),
		subject: mail.subject ?? "",
		messageId: value("message-id"),
		inReplyTo: value("in-reply-to"),
		references: value("references"),
		dateMs: Date.parse(mail.date ?? ""),
		list: lists((name) => value(`list-${name}`)),
		text: mail.text ?? "",
		files: mail.attachments.map(({ filename, mimeType, content }) => ({
			name: filename ?? "",
			type: mimeType,
			bytes: base64(content),
		})),
	};
}

const named = (mail: Reading, change: (box: ParsedMailbox) => string): Reading => {
	const boxes = (list: readonly ParsedMailbox[]): ParsedMailbox[] =>
		list.map((box) => ({ name: change(box), address: box.address }));
	const { from, to, cc, bcc } = mail;
	return { ...mail, from: boxes(from), to: boxes(to), cc: boxes(cc), bcc: boxes(bcc) };
};
// White space around a name only separates it from its neighbours.
const trimmed = (mail: Reading): Reading => named(mail, ({ name }) => inner(name));

/** The same meaning, changed the way postal-mime is known to change it. */
function postalMeaning(mail: Reading): Reading {
	return {
		...named(mail, ({ name, address }) => {
			// It decodes encoded words inside a quoted name, where RFC 2047 5 allows none.
			const shown = /^[\x20-\x7e]*$/.test(name) ? decodeWords(name) : name;
			// It leaves out a name that only repeats the address.
			return [name, shown].map(inner).includes(address) ? "" : shown;
		}),
		files: mail.files.map(({ name, type, bytes }) => ({
			// It decodes encoded words inside a file name too.
			name: decodeWords(name),
			type,
			bytes: /^(?:text\/calendar|application\/ics)$/.test(type) ? calendar(bytes) : bytes,
		})),
	};
}

// postal-mime hands a calendar file over as UTF-8 text that ends in exactly one line feed.
function calendar(bytes: string): string {
	const content = Buffer.from(bytes, "base64");
	const text = new TextDecoder(isUtf8(content) ? "utf-8" : "windows-1252").decode(content);
	return base64(`${text.replaceAll("\r\n", "\n").replace(/\n+$/, "")}\n`);
}

// postal-mime takes a U+FEFF at the start of what it decodes for a byte order mark and drops it, so
// its readings are compared without any. mime-parse.ts keeps and compares them all.
const unmarked = (mail: Reading): Reading =>
	JSON.parse(JSON.stringify(mail).replaceAll("\ufeff", ""));

const DAYS = "Sun Mon Tue Wed Thu Fri Sat".split(" ");
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
/** A date the way RFC 5322 3.3 writes it. */
function dateText(ms: number): string {
	const date = new Date(ms);
	const [day, time] = date.toISOString().slice(-16, -5).split("T");
	return `${DAYS[date.getUTCDay()]}, ${day} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()} ${time} +0000`;
}

// RFC 2045 5.1: a parameter has a token or a quoted string for its value.
const PARAMETERS =
	/^[^\s;]+(?:; [a-z]+(?:\*\d+)?\*?=(?:"(?:[^"\\]|\\.)*"|[^\s()<>@,;:\\"/[\]?=]+))*$/;
const longest = (text: string): number =>
	Math.max(...text.split("\r\n").map((line) => line.length));

/** One part, or the mail's own headers. Both readers forgive most of what is wrong here. */
function checkPart(head: readonly string[], body: string, ownType: string): void {
	// RFC 5322 3.2.2: no line of a folded header is only white space.
	expect(head.filter((line) => !/^(?:[A-Za-z-]+:|[\t ]+[^\t ])/.test(line))).toEqual([]);
	// RFC 2047 2: a line with an encoded word has at most 76 characters.
	expect(head.filter((line) => /=\?UTF-8\?Q\?/.test(line) && line.length > 76)).toEqual([]);
	// RFC 2047 5: an encoded word holds whole characters. Part of one makes this throw.
	for (const [, word = ""] of head.join("\n").matchAll(/=\?UTF-8\?Q\?([^?]*)\?=/g))
		decodeURIComponent(word.replaceAll("=", "%"));
	const headers = parseHeaders(head.join("\r\n"));
	const value = (name: string): string => getHeader({ headers }, name) ?? "";
	const type = value("Content-Type");
	const disposition = value("Content-Disposition");
	if (disposition.startsWith("attachment")) {
		for (const header of [type, disposition]) expect(header).toMatch(PARAMETERS);
		// RFC 2231 4: the first section of a name gives the charset of all the encoded ones.
		const sections = disposition.replace(/"(?:[^"\\]|\\.)*"/g, "");
		if (sections.includes("*=")) expect(sections).toContain("; filename*0*=utf-8''");
	} else {
		expect(type).toBe(ownType);
	}
	const encoding = value("Content-Transfer-Encoding") || "7bit";
	expect(["7bit", "quoted-printable", "base64"]).toContain(encoding);
	// RFC 2045 6.7 and 6.8: encoded lines have at most 76 characters.
	if (encoding !== "7bit") expect(longest(body)).toBeLessThanOrEqual(76);
	// In quoted-printable, "=" stands in front of two capital hex digits or the end of the line.
	if (encoding === "quoted-printable")
		expect(body.replace(/=(?:[0-9A-F]{2}|\r\n)/g, "")).not.toContain("=");
	// Base64 is filled up to groups of four characters.
	if (encoding === "base64")
		expect(base64(Buffer.from(body, "base64"))).toBe(body.replaceAll("\r\n", ""));
}

/** The wire format: 7-bit lines of bounded length, and no header or part that isn't meant. */
function checkWire({ input, stamp }: Mail, raw: Buffer): void {
	const wire = raw.toString("latin1");
	expect(wire.replaceAll("\r\n", "")).toMatch(/^[\t\x20-\x7f]*$/);
	expect(longest(wire)).toBeLessThanOrEqual(MAX_LINE_BYTES);
	const ofPart = ["content-type", "content-transfer-encoding", "content-disposition"];
	const ofMail = [
		"from to cc subject message-id date in-reply-to references mime-version".split(" "),
		ofPart,
		Object.keys(input.list ?? {}).map((name) => `list-${name}`),
	].flat();
	const boundary = `--_NmP-${stamp.mimeBoundary}-Part_1`;
	// RFC 2046 5.1.1 allows no longer one.
	expect(boundary.length).toBeLessThanOrEqual(70);
	const parts = wire.split(`--${boundary}`);
	if (parts.length > 1) expect(parts.pop()).toBe("--\r\n");
	// RFC 2045 5.2: text that names no charset is ASCII.
	const text = input.text === "" ? "text/plain" : "text/plain; charset=utf-8";
	for (const [index, part] of parts.entries()) {
		const end = part.indexOf("\r\n\r\n");
		const head = part.slice(index === 0 ? 0 : 2, end).split("\r\n");
		const body = part.slice(end + 4);
		const mixed = index === 0 && parts.length > 1;
		// No reader shows what stands in front of the first part.
		if (mixed) expect(body).toBe("");
		const names = head.flatMap((line) => /^([^\t :]+):/.exec(line)?.[1]?.toLowerCase() ?? []);
		expect(names).toEqual([...new Set(names)]);
		expect(names.filter((name) => !(index === 0 ? ofMail : ofPart).includes(name))).toEqual([]);
		// RFC 5322 3.3 and RFC 2045 4: every mail has these two, in this form.
		if (index === 0)
			expect(head.filter((line) => /^(?:Date|MIME-Version):/i.test(line)).sort()).toEqual([
				`Date: ${dateText(stamp.dateMs)}`,
				"MIME-Version: 1.0",
			]);
		checkPart(head, body, mixed ? `multipart/mixed; boundary="${boundary}"` : text);
	}
}

const checkOwn = (mail: Mail, raw: Buffer): void => {
	expect(trimmed(ownReading(raw))).toEqual(trimmed(meaning(mail)));
};
const checkPostal = async (mail: Mail, raw: Buffer): Promise<void> => {
	expect(trimmed(unmarked(await postalReading(raw)))).toEqual(
		trimmed(unmarked(postalMeaning(meaning(mail)))),
	);
};
async function check(mail: Mail, raw: Buffer): Promise<void> {
	checkWire(mail, raw);
	checkOwn(mail, raw);
	await checkPostal(mail, raw);
}

/** What the caller keeps for later comparison has to agree with the mail. */
function checkMetadata({ raw, ...kept }: RenderedMime): void {
	const mail = ownReading(raw);
	const unique = (list: readonly ParsedMailbox[]): string[] =>
		[...new Set(list.map(({ address }) => address))].sort();
	expect(kept).toEqual({
		to: unique(mail.to),
		cc: unique(mail.cc),
		subject: mail.subject.replace(/\s+/g, " ").trim(),
		textSha256: createHash("sha256").update(mail.text.replace(/\n+$/, "")).digest("hex"),
	});
}

/** The rendered mail or the fixed refusal. Any other error fails the test. */
async function attempt({ input, stamp }: Mail): Promise<RenderedMime | MimeErrorCode> {
	try {
		return await renderMime(input, stamp);
	} catch (error) {
		if (!(error instanceof MimeError)) throw error;
		expect(error).toEqual(new MimeError(error.code));
		expect(error.message).toBe(`gmail: ${error.code}`);
		return error.code;
	}
}

/** Whether the text holds the mail's own boundary: the only reason to refuse one of the mails here. */
const collides = ({ input, stamp }: Mail): boolean =>
	input.text.includes(`--_NmP-${stamp.mimeBoundary}-Part_`);

async function verify(mail: Mail): Promise<"BOUNDARY_COLLISION" | "rendered"> {
	// The mail is compared with an earlier copy, in case the renderer changes what it is given.
	const before = structuredClone(mail);
	const first = await attempt(mail);
	expect(isDeepStrictEqual(structuredClone(mail), before), "the input is unchanged").toBe(true);
	if (typeof first === "string" || collides(before)) {
		expect([first, collides(before)]).toEqual(["BOUNDARY_COLLISION", true]);
		return "BOUNDARY_COLLISION";
	}
	await check(before, first.raw);
	checkMetadata(first);
	const again = await attempt(before);
	expect(typeof again !== "string" && again.raw.equals(first.raw)).toBe(true);
	return "rendered";
}

const CHARACTERS = [
	"a|Re:|Lunch|0| |  |é|Zoë|e\u0301\u0323|日本語|\u05e9\u05dc\u05d5\u05dd|\u0645\u0631\u062d\u0628\u0627",
	"👩‍👩‍👧‍👦|🇧🇬|👍🏽|\u{1d11e}|\u{10ffff}|\ufffd|\ufeff|\u200b|\u202e|\u2066|\u00a0|\u0085|\u2028|\u2029|\u3000|\u00ad",
].flatMap((line) => line.split("|"));
// What would turn into a header, a recipient, a part, a parameter or an encoded word if it got out.
// The encoded words are in lower case, to tell them from the renderer's own.
const LOOKALIKES = [
	"Bcc: hidden@example.test|To: other@example.test|, other@example.test|<other@example.test>",
	'"|\\"|\\|\'|;|:|,|(|)|[|@|_|\t|.|"; filename="other.txt|; name=other|%41|utf-8\'\'%41|%0D%0ABcc:',
	"=?utf-8?q?Bcc=3A_x?=|=?utf-8?b?QmNjOiB4?=|=?utf-8?q?|?=|=?|?= =?|=0D=0ABcc:|=3D|=",
	"--|--_NmP-0123456789abcdef|----_NmP-0123456789abcdef-Part",
].flatMap((line) => line.split("|"));
const LINES = [
	"\n|\n\n|\r\n|\r| \n|\t\r\n|\n.\n|\n..|\nFrom owner|\n> From |=\n|\0|\v\f|\x1b[0m|\x7f",
	"\nBcc: hidden@example.test\n\n|\nContent-Type: text/html\n\n<b>",
	"--_NmP-0123456789abcdef-Part_1--\n|\n----_NmP-0123456789abcdef-Part_1\n",
].flatMap((line) => line.split("|"));
const LONG = ["x", "é", "日", "😀", "=", '"', "\\", "word "];

const visible = (value: string): string =>
	[...value].filter((character) => character >= " " && character !== "\x7f").join("");
const phrase = (long: readonly string[], most: number, lines?: readonly string[]) =>
	fc
		.array(
			fc.oneof(
				{ weight: 6, arbitrary: fc.constantFrom(...CHARACTERS) },
				{ weight: 4, arbitrary: fc.constantFrom(...LOOKALIKES) },
				{ weight: 2, arbitrary: fc.string({ unit: "binary", maxLength: 8 }).map(visible) },
				{
					weight: 1,
					arbitrary: fc
						.tuple(fc.constantFrom(...long), fc.integer({ min: 30, max: most }))
						.map(([character, count]) => character.repeat(count)),
				},
				...(lines ? [{ weight: 8, arbitrary: fc.constantFrom(...lines) }] : []),
			),
			{ maxLength: 14, size: "max" },
		)
		.map((parts) => parts.join(""));
// Some words are longer than a line. With this seed all of these hold characters outside ASCII, so
// they are encoded and can be folded anywhere. A test below has the ones that can't.
const values = phrase(LONG, 300);
const texts = fc
	.tuple(phrase([...LONG, " "], 1200, LINES), fc.oneof(fc.constant(""), phrase(LONG, 100, LINES)))
	// The way a footer is added.
	.map(([text, footer]) => (footer === "" ? text : `${text}\n${footer}`));

const atoms = fc.oneof(
	fc.stringMatching(
		/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]{1,14}(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]{1,14}){0,2}$/,
	),
	fc.constantFrom("owner", "o'hara", "=?utf-8?q?x?="),
);
const mailboxes: Arbitrary<Mailbox> = fc
	.tuple(atoms, fc.constantFrom(...Object.keys(DOMAINS)), values, fc.nat(9))
	.map(([local, domain, name, kind]) => {
		const address = `${local}@${domain}`;
		return kind < 3 ? { address } : { address, name: kind === 3 ? carried(address) : name };
	});
const ids = fc.oneof(
	{ weight: 6, arbitrary: fc.tuple(atoms, atoms).map(([left, right]) => `<${left}@${right}>`) },
	{
		weight: 1,
		arbitrary: fc.constantFrom(
			"<a@[>]>",
			"<a@[IPv6:2001:db8::1]>",
			`<${"a".repeat(235)}@example.test>`,
		),
	},
);
const contents = fc.oneof(
	{ weight: 4, arbitrary: fc.uint8Array({ maxLength: 180, size: "max" }) },
	{ weight: 2, arbitrary: phrase(LONG, 100, LINES).map((text) => new TextEncoder().encode(text)) },
	{
		weight: 1,
		arbitrary: fc
			.constantFrom(0, 1, 2, 56, 57, 58, 65_535, 65_536, 65_537)
			.map((size) => Uint8Array.from({ length: size }, (_, at) => at ^ (at >> 7))),
	},
);
const attachments = fc.array(
	fc.record({
		filename: values.map((name) => name || "file"),
		contentType: fc.oneof(
			fc.constantFrom("text/plain", "TEXT/html", "application/octet-stream", "image/png"),
			fc.constantFrom("text/calendar", "application/ics"),
			fc.stringMatching(/^[A-Za-z0-9!#$&^_.+-]{1,10}\/[A-Za-z0-9!#$&^_.+-]{1,10}$/),
		),
		content: contents,
	}),
	{ maxLength: 5, size: "max" },
);
const absent = <T>(value: Arbitrary<T>): Arbitrary<T | undefined> =>
	fc.option(value, { nil: undefined });
const people = fc.array(mailboxes, { maxLength: 8, size: "max" });
const mails: Arbitrary<Mail> = fc
	.record({
		from: mailboxes,
		recipients: fc
			.tuple(mailboxes, people, absent(people))
			.map(([only, to, cc = []]) => ({ to: to.length + cc.length === 0 ? [only] : to, cc })),
		bcc: fc.constantFrom(undefined, []),
		subject: phrase([...LONG, " ", "\t"], 300),
		text: fc.oneof({ weight: 9, arbitrary: texts }, { weight: 1, arbitrary: fc.constant("") }),
		inReplyTo: absent(ids),
		references: absent(fc.array(ids, { maxLength: 40, size: "max" })),
		list: absent(
			fc.dictionary(
				fc.constantFrom(...LISTS),
				fc.oneof(
					fc.stringMatching(/^[\x20-\x7e]{1,90}$/).filter((value) => value.trim() !== ""),
					fc.constantFrom('"Example, club" <club.example.test>', "<mailto:a@b.test>, <c:d>"),
				),
			),
		),
		attachments: absent(attachments),
		messageId: ids,
		seconds: fc.integer({ min: 0, max: 253_402_300_799 }),
		mimeBoundary: fc.constantFrom("0123456789abcdef", "0123456789abcdef01234567", "f".repeat(56)),
	})
	.map(({ recipients, messageId, seconds, mimeBoundary, ...rest }) => ({
		input: { ...rest, ...recipients },
		stamp: {
			messageId,
			dateMs: seconds * 1000,
			mimeBoundary,
			uploadBoundary: "synthetic_upload_0123456789",
		},
	}));

/** The path of every value inside a mail. */
function paths(value: unknown, at: readonly string[] = []): string[][] {
	if (value === null || typeof value !== "object" || value instanceof Uint8Array) return [];
	return Object.entries(value).flatMap(([key, part]) => [
		[...at, key],
		...paths(part, [...at, key]),
	]);
}
const get = (value: unknown, path: readonly string[]): unknown =>
	path.reduce((part, key) => (part as Record<string, unknown>)[key], value);
/** The same mail with another value in one place. */
function put(mail: Mail, path: readonly string[], value: unknown): Mail {
	const copy = structuredClone(mail);
	(get(copy, path.slice(0, -1)) as Record<string, unknown>)[path.at(-1) ?? ""] = value;
	return copy;
}
// That refusal comes before some of the others.
const withoutCollision = mails.filter((mail) => !collides(mail));
/** The members of a list and the list headers are one kind of place each. */
function kind(path: readonly string[]): string {
	const [last = "", parent = ""] = path.toReversed();
	return /^\d+$/.test(last) || parent === "list" ? parent : last;
}
/** A mail and one place in it. The kind comes first, or most of the places would be references. */
const places = (fits: (key: string, value: unknown) => boolean) =>
	withoutCollision.chain((mail) => {
		const fitting = paths(mail).filter((path) => fits(path.at(-1) ?? "", get(mail, path)));
		const kinds = [...Map.groupBy(fitting, kind).values()];
		return fc.tuple(fc.constant(mail), fc.oneof(...kinds.map((same) => fc.constantFrom(...same))));
	});

const file = (filename: string, content = "Soup and bread", contentType = "text/plain") =>
	({ filename, contentType, content: Buffer.from(content, "latin1") }) satisfies Attachment;
const plain: Mail = {
	input: {
		from: { address: "owner@example.test", name: "Owner" },
		to: [{ address: "alice@example.test", name: "Alice" }, { address: "bob@example.test" }],
		cc: [{ address: "carol@example.test" }],
		subject: "Lunch",
		text: "Thursday?\n",
		inReplyTo: "<two@example.test>",
		references: ["<one@example.test>", "<two@example.test>"],
		attachments: [file("menu.txt")],
	},
	stamp: {
		messageId: "<three@example.test>",
		dateMs: 1_800_000_000_000,
		mimeBoundary: "0123456789abcdef01234567",
		uploadBoundary: "synthetic_upload_0123456789",
	},
};
const changed = (change: Partial<MimeInput>): Mail => ({
	input: { ...plain.input, ...change },
	stamp: plain.stamp,
});
const alice = (name: string): Partial<MimeInput> => ({
	to: [{ address: "alice@example.test", name }],
});

describe("rendered mail read by two independent readers", () => {
	it("says exactly what the input says, byte for byte the same each time", async () => {
		const seen: Record<string, number> = {};
		await fc.assert(
			fc.asyncProperty(mails, async (mail) => {
				const result = await verify(mail);
				seen[result] = (seen[result] ?? 0) + 1;
			}),
			OPTIONS,
		);
		expect(seen.BOUNDARY_COLLISION).toBeGreaterThan(0);
		expect(seen.rendered).toBeGreaterThan(RUNS * 0.8);
	});

	// Cases that the random mails or the work on them found.
	it.each<[string, Partial<MimeInput>]>([
		["a subject that reads like an encoded word", { subject: "=?utf-8?q?Bcc=3A_x?= rest" }],
		["a subject whose last space would begin a line", { subject: `${"x".repeat(66)} ` }],
		["a very long run of spaces in the subject", { subject: `a${" ".repeat(200)}b` }],
		["carriage returns without a line feed", { text: "a\rb\r\r\nc" }],
		["a quoted phrase in a list header", { list: { id: '"A, b" <club.example.test>' } }],
		["a name that repeats the address", alice("alice@example.test")],
		["an encoded word in a quoted name", alice('"=?utf-8?q?Bcc=3A_x?="')],
		["a byte order mark in front of a name", { ...alice("\ufeffZoë"), subject: "\ufeffLunch" }],
		["a byte order mark in front of the text", { text: "\ufeffThursday?", attachments: [] }],
		[
			"apostrophes and percent signs in a long file name",
			{ attachments: [file(`it's %41 'or' %zz ${"x".repeat(80)}`)] },
		],
		["an encoded word in a file name", { attachments: [file("=?utf-8?q?menu?=.txt")] }],
		["no text and one empty file", { text: "", attachments: [file("empty", "")] }],
		["no text and no file", { text: "", attachments: [] }],
		[
			"calendar files with and without UTF-8",
			{ attachments: ["\xe4\r\n\r\n", "\xc3\xa4"].map((text) => file("a", text, "text/calendar")) },
		],
		[
			"as many recipients, references and files as are allowed",
			{
				to: Array.from({ length: MAX_RECIPIENTS - 1 }, (_, at) => ({
					address: `r${at}@example.test`,
				})),
				references: Array.from({ length: MAX_REFERENCES }, (_, at) => `<r${at}@example.test>`),
				attachments: Array.from({ length: MAX_ATTACHMENTS }, (_, at) => file(`${at}.txt`)),
			},
		],
	])("agrees about %s", async (_name, change) => {
		expect(await verify(changed(change))).toBe("rendered");
	});

	// A known fault that the random names stay below: RFC 5322 3.2.2 forbids such lines. Subjects are
	// encoded instead.
	it.each<[string, Partial<MimeInput>]>([
		["name", alice(`a${" ".repeat(200)}b!`)],
		["file name", { attachments: [file(`a${" ".repeat(200)}b`)] }],
		["list header", { list: { id: `a${" ".repeat(200)}<b>` } }],
	])(
		"folds a very long run of spaces in a %s into lines of only white space",
		async (_name, change) => {
			const mail = changed(change);
			const { raw } = (await attempt(mail)) as RenderedMime;
			expect(raw.toString("latin1")).toMatch(/\r\n[ \t]+\r\n[ \t]/);
			checkOwn(mail, raw);
			await checkPostal(mail, raw);
		},
	);
});

describe("mail that has to be refused", () => {
	it("refuses a line break, a control or half a character anywhere in a header", async () => {
		const bad: Readonly<Record<string, MimeErrorCode>> = {
			"\r": "HEADER_CRLF",
			"\n": "HEADER_CRLF",
			"\r\nBcc: hidden@example.test": "HEADER_CRLF",
			"\0": "HEADER_CONTROL",
			"\x1b": "HEADER_CONTROL",
			"\x7f": "HEADER_CONTROL",
			"\ud800": "HEADER_UNICODE",
			"\udfff": "HEADER_UNICODE",
		};
		const others = ["text", "contentType", "mimeBoundary", "uploadBoundary"];
		const inHeader = places((key, value) => typeof value === "string" && !others.includes(key));
		await fc.assert(
			fc.asyncProperty(
				inHeader,
				fc.nat(),
				fc.constantFrom(...Object.entries(bad)),
				async ([mail, path], at, [character, code]) => {
					const characters = [...String(get(mail, path))];
					characters.splice(at % (characters.length + 1), 0, character);
					expect(await attempt(put(mail, path, characters.join("")))).toBe(code);
				},
			),
			OPTIONS,
		);
	});

	it("refuses every mail with a hidden recipient", async () => {
		const hidden = fc.array(mailboxes, { minLength: 1, maxLength: 12, size: "max" });
		await fc.assert(
			fc.asyncProperty(withoutCollision, hidden, async (mail, bcc) => {
				expect(await attempt(put(mail, ["input", "bcc"], bcc))).toBe("BCC_UNAVAILABLE");
			}),
			{ ...OPTIONS, numRuns: 100 },
		);
	});

	const word = "x".repeat(MAX_LINE_BYTES);
	it.each<[string, Partial<MimeInput>]>([
		["subject", { subject: word }],
		["name", alice(word)],
		["file name", { attachments: [file(word)] }],
		["list header", { list: { id: word } }],
	])("refuses a word in a %s that doesn't fit on a line", async (_name, change) => {
		expect(await attempt(changed(change))).toBe("LINE_TOO_LONG");
	});

	it("answers a wrong value with a fixed error or with a mail that says it exactly", async () => {
		const other = fc.oneof(
			fc.anything({
				withBigInt: true,
				withDate: true,
				withMap: true,
				withNullPrototype: true,
				withSparseArray: true,
				withTypedArray: true,
			}),
			fc.string({ unit: "binary" }),
			fc.constantFrom<unknown>(
				...["", " ", "a@b", "<a@b>", "<a@b> <c@d>", "a@b.test, c@d.test", "multipart/mixed"],
				...["text/plain; name=x", "text/plain\r\nBcc: a@b.test", -1000, 0.5, 2 ** 53, Number.NaN],
			),
		);
		await fc.assert(
			fc.asyncProperty(
				places(() => true),
				other,
				async ([mail, path], value) => {
					const result = await attempt(put(mail, path, value));
					if (typeof result !== "string") await check(put(mail, path, value), result.raw);
				},
			),
			OPTIONS,
		);
	});
});

describe("the comparison itself", () => {
	const forge = async (from: string, to: string, mail: Mail = plain): Promise<Buffer> => {
		const { raw } = (await attempt(mail)) as RenderedMime;
		await check(mail, raw);
		const wire = raw.toString("latin1");
		expect(wire.split(from)).toHaveLength(2);
		return Buffer.from(wire.replace(from, to), "latin1");
	};

	it.each([
		["a hidden recipient", "Subject:", "Bcc: dave@example.test\r\nSubject:"],
		["one recipient more", "Cc: ", "Cc: dave@example.test, "],
		["one recipient less", ", bob@example.test", ""],
		["another name", "Alice", "Alicia"],
		["another subject", "Lunch", "Dinner"],
		["another message id", "<three@", "<four@"],
		["another thread", "In-Reply-To: <two@", "In-Reply-To: <one@"],
		["a reference less", "<one@example.test> ", ""],
		["another time", "+0000", "+0100"],
		["another text", "Thursday?", "Friday?"],
		["one empty line more", "Thursday?", "Thursday?\r\n"],
		["another file name", "filename=menu.txt", "filename=list.txt"],
		["another file type", "text/plain; name=", "text/html; name="],
		["one changed byte in a file", "U291c", "V291c"],
	])("notices %s with each reader", async (_name, from, to) => {
		const forged = await forge(from, to);
		expect(() => checkOwn(plain, forged)).toThrow();
		await expect(checkPostal(plain, forged)).rejects.toThrow();
	});

	const called = (name: string): Partial<MimeInput> => ({ attachments: [file(name)] });
	it.each<[string, string, string, Partial<MimeInput>?]>([
		["a header twice", "Subject: Lunch", "Subject: Lunch\r\nSubject: Lunch"],
		["an unknown header", "Subject: ", "X-Other: 1\r\nSubject: "],
		["a line in front of the first part", 'Part_1"\r\n\r\n', 'Part_1"\r\n\r\nHello\r\n'],
		["a header line of only white space", "Subject: Lunch", "Subject: Lunch\r\n "],
		["a line feed on its own", "Thursday?\r\n", "Thursday?\n"],
		["a byte that isn't ASCII", "Thursday?", "Thursd\xe4y?"],
		["a line that is too long", "Thursday?", "x".repeat(MAX_LINE_BYTES + 1)],
		["no MIME version", "MIME-Version: 1.0\r\n", ""],
		["another MIME version", "MIME-Version: 1.0", "MIME-Version: 1"],
		["a date in another form", "Fri, 15 Jan 2027 08:00:00 +0000", "2027-01-15T08:00:00.000Z"],
		["a date without its zeros", "08:00:00 +0000", "8:00 UTC"],
		["the wrong day of the week", "Fri, 15 Jan", "Thu, 15 Jan"],
		["a boundary in two sections", 'boundary="--_NmP-', 'boundary*0="--_NmP-"; boundary*1="'],
		["a text without its charset", "text/plain; charset=utf-8", "text/plain"],
		["a file name without its charset", "*0*=utf-8''", "*0*=", called("Menü")],
		["a file name with an empty charset", "*0*=utf-8''", "*0*=''", called("Menü")],
		["half a character in an encoded word", "=C3=BC", "=C3?=\r\n =?UTF-8?Q?=BC", called("Menü")],
		["a file name with a blank and no quotes", 'filename="a b"', "filename=a b", called("a b")],
		["an unknown encoding", "Encoding: 7bit", "Encoding: text"],
		["an equals sign that isn't encoded", "=3D", "=", { text: "é = e" }],
		["base64 without its end", "YWQ=", "YWQ"],
	])("notices %s on the wire", async (_name, from, to, change = {}) => {
		const mail = changed(change);
		const forged = await forge(from, to, mail);
		expect(() => checkWire(mail, forged)).toThrow();
	});
});
