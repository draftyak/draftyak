import type { VectorFile } from "../../vectors.ts";
import { SNAPSHOT_IDS } from "../snapshot.ts";
import type { ApiCase } from "./cases.ts";

type ObjectValue = Record<string, unknown>;
const messageId = "01JAZ3W3B6Q8M2V0G5T9K4X7RS";
const link = { messageId, link: 3 };
const linkAnswer = { ...link, address: "https://news.example.test/a?b=c" };
const PART = 524_288;
const LARGEST = 36_700_160;
const attachment = { messageId, sha256: "a".repeat(64), offset: 0 };
const attachmentAnswer = {
	...attachment,
	data: Buffer.from("DYTEST-attachment").toString("base64url"),
};
export const messageValues: Readonly<Record<string, unknown>> = {
	MessageLinkRequest: link,
	MessageLink: linkAnswer,
	AttachmentPartRequest: attachment,
	AttachmentPart: attachmentAnswer,
};
const without = (value: ObjectValue, member: string): ObjectValue =>
	Object.fromEntries(Object.entries(value).filter(([name]) => name !== member));

const label = (length: number): string => "a".repeat(length);
// Three labels of 63 characters and one of `last`: 253 characters if that one has 61.
const longName = (last: number): string => [label(63), label(63), label(63), label(last)].join(".");
const START = "https://news.example.test/";
/** Each is what a URL parser writes for it. */
export const linkAddresses: Readonly<Record<string, string>> = {
	plain: START,
	http: "http://news.example.test/",
	port: "https://news.example.test:8443/",
	"the-other-standard-port": "https://news.example.test:80/",
	"the-largest-port": "http://news.example.test:65535/",
	"path-query-and-fragment": `${START}a/b;c=1,2/~d?e=f&g=%20h#(i)!$'*+@:`,
	"a-second-address-in-the-query": `${START}?to=https://other.example.test/`,
	brackets: `${START}?a[]=1`,
	underscore: "https://a_b.example.test/",
	"punycode-name": "https://xn--mnchen-3ya.example.test/",
	"final-dot": "https://news.example.test./",
	"name-without-a-dot": "http://localhost/",
	"longest-label": `https://${label(63)}.test/`,
	"longest-name": `https://${longName(61)}/`,
	"longest-name-with-a-final-dot": `https://${longName(61)}./`,
	"numbers-before-the-last-label": "http://192.0.2.10.0x1f.example.test/",
	"last-label-like-a-number": "http://news.0x1g/",
	ipv4: "http://192.0.2.10/",
	"ipv4-with-port": "http://192.0.2.10:8080/",
	ipv6: "https://[2001:db8::10]/",
	"ipv6-with-port": "https://[2001:db8::10]:8443/",
	longest: START + label(4096 - START.length),
	"three-dots": `${START}...`,
	"three-dots-before-a-name": `${START}a/...b`,
	"two-dots-before-a-name": `${START}a/..b`,
	"one-dot-before-a-name": `${START}.well-known/x`,
	"dots-after-a-name": `${START}a../b.`,
	"dots-between-slashes-in-the-query": `${START}a?b/../c/%2e`,
	"dots-between-slashes-in-the-fragment": `${START}a#b/../c/.`,
	"escaped-percent-before-2e": `${START}%252e/b`,
	"apostrophe-in-the-path": `${START}a'b`,
	"apostrophe-in-the-fragment": `${START}?a#'`,
};
export const refusedLinkAddresses: Readonly<Record<string, string>> = {
	empty: "",
	"without-a-scheme": "news.example.test/",
	"without-its-scheme": "//news.example.test/",
	"upper-case-scheme": "HTTPS://news.example.test/",
	"one-slash": "https:/news.example.test/",
	"no-host": "https:///a",
	"no-path": "https://news.example.test",
	"query-without-a-path": "https://news.example.test?a",
	ftp: "ftp://news.example.test/",
	file: "file:///C:/DYTEST",
	mail: "mailto:owner@example.test",
	script: "javascript:alert(1)//",
	data: "data:text/html,DYTEST",
	"another-scheme": "draftyak://pair/",
	"user-name": "https://news.example.test@other.example.test/",
	"user-name-and-password": "https://owner:DYTEST@news.example.test/",
	"empty-user-name": "https://@news.example.test/",
	"upper-case-host": "https://News.example.test/",
	"name-that-is-not-ascii": "https://m\u00fcnchen.example.test/",
	"escape-in-the-host": "https://%6eews.example.test/",
	"space-in-the-host": "https://news example.test/",
	"quote-in-the-host": 'https://news".example.test/',
	"dot-first": "https://.example.test/",
	"empty-label": "https://news..example.test/",
	"two-final-dots": "https://news.example.test../",
	"dot-alone": "https://./",
	"label-too-long": `https://${label(64)}.test/`,
	"name-too-long": `https://${longName(62)}/`,
	"standard-port": "https://news.example.test:443/",
	"standard-port-of-http": "http://news.example.test:80/",
	"port-zero": "https://news.example.test:0/",
	"port-with-a-zero": "https://news.example.test:08443/",
	"port-too-large": "https://news.example.test:65536/",
	"port-missing": "https://news.example.test:/",
	"two-ports": "https://news.example.test:1:2/",
	"ipv4-as-one-number": "http://3221225994/",
	"ipv4-as-one-hexadecimal-number": "http://0xc000020a/",
	"ipv4-of-three-numbers": "http://192.0.522/",
	"ipv4-of-five-numbers": "http://192.0.2.10.1/",
	"ipv4-with-a-zero": "http://192.0.2.010/",
	"ipv4-with-a-hexadecimal-number": "http://192.0.2.0xa/",
	"ipv4-with-a-number-too-large": "http://192.0.2.256/",
	"ipv4-with-a-final-dot": "http://192.0.2.10./",
	"ipv4-of-every-interface": "http://0.0.0.0/",
	"ipv4-multicast": "http://224.0.0.1/",
	"name-that-ends-in-a-number": "https://news.example.1/",
	"name-that-ends-in-a-hexadecimal-number": "https://news.example.0x1f/",
	"name-that-ends-in-0x": "https://news.example.0x/",
	"ipv6-in-upper-case": "https://[2001:DB8::10]/",
	"ipv6-not-shortened": "https://[2001:db8:0:0:0:0:0:10]/",
	"ipv6-with-an-ipv4": "https://[::ffff:192.0.2.10]/",
	"ipv6-with-a-zone": "https://[fe80::1%251]/",
	"ipv6-without-brackets": "https://2001:db8::10/",
	"ipv6-half-open": "https://[2001:db8::10/",
	"backslash-before-the-host": "https:\\\\news.example.test/",
	"backslash-after-the-host": "https://news.example.test\\@other.example.test/",
	"backslash-in-the-query": `${START}?a\\b`,
	"quote-in-the-path": `${START}"`,
	"less-than": `${START}<`,
	"greater-than": `${START}>`,
	caret: `${START}?^`,
	"grave-accent": `${START}?\u0060`,
	"open-brace": `${START}?{`,
	bar: `${START}?|`,
	"close-brace": `${START}?}`,
	space: `${START}a b`,
	tab: `${START}\t`,
	"line-end": `${START}\n`,
	nul: `${START}\u0000`,
	delete: `${START}\u007f`,
	"path-that-is-not-ascii": `${START}\u00fc`,
	"space-before": ` ${START}`,
	"one-character-over": START + label(4097 - START.length),
	"two-dots": `${START}a/../b`,
	"one-dot": `${START}a/./b`,
	"two-dots-first": `${START}../b`,
	"one-dot-first": `${START}./b`,
	"two-dots-at-the-end": `${START}a/..`,
	"one-dot-at-the-end": `${START}a/.`,
	"two-dots-before-the-query": `${START}a/..?b`,
	"one-dot-before-the-fragment": `${START}a/.#b`,
	"two-escaped-dots": `${START}a/%2e%2e/b`,
	"two-escaped-dots-in-either-case": `${START}a/%2E%2e/b`,
	"dot-and-escaped-dot": `${START}a/.%2E/b`,
	"escaped-dot-and-dot": `${START}a/%2e./b`,
	"one-escaped-dot": `${START}a/%2e/b`,
	"one-escaped-dot-at-the-end": `${START}%2E`,
	"apostrophe-in-the-query": `${START}?q='x'`,
	"apostrophe-after-a-second-question-mark": `${START}?a?'#b`,
};

function linkCases(): ApiCase[] {
	const cases: ApiCase[] = [];
	const route = "message-link";
	const add = (name: string, action: string, fields: ObjectValue, valid = false): void => {
		cases.push({ id: `message-link-${name}`, action, ...fields, valid });
	};
	for (const [action, value] of [
		["request", link],
		["response", linkAnswer],
	] as const) {
		const sent = (name: string, changed: unknown, valid = false): void =>
			add(`${action}-${name}`, action, { route, value: changed }, valid);
		for (const member of Object.keys(value)) sent(`without-${member}`, without(value, member));
		for (const [name, changed] of [
			["lower-case-message", { messageId: messageId.toLowerCase() }],
			["short-message", { messageId: messageId.slice(1) }],
			["two-messages", { messageId: [messageId, SNAPSHOT_IDS.login] }],
			["with-host", { host: "news.example.test" }],
			["with-account", { accountId: SNAPSHOT_IDS.account }],
			["with-pin", { pin: "123456" }],
		] as const)
			sent(name, { ...value, ...changed });
		for (const [name, number, valid] of [
			["zero", 0, false],
			["one", 1, true],
			["the-largest", 512, true],
			["above-the-largest", 513, false],
			["negative", -1, false],
			["fraction", 1.5, false],
			["text", "3", false],
			["null", null, false],
			["list", [3], false],
		] as const)
			sent(`link-${name}`, { ...value, link: number }, valid);
		const text = JSON.stringify(value);
		for (const [name, received, valid] of [
			["integral", '"link":3.0', true],
			["exponent", '"link":3e0', true],
			["fraction", '"link":3.5', false],
			["repeated", '"link":3,"link":3', false],
		] as const)
			add(
				`${action}-received-link-${name}`,
				action,
				{ route, receivedHex: Buffer.from(text.replace('"link":3', received)).toString("hex") },
				valid,
			);
	}
	for (const [name, address] of Object.entries(linkAddresses))
		add(`address-${name}`, "response", { route, value: { ...link, address } }, true);
	for (const [name, address] of Object.entries(refusedLinkAddresses))
		add(`address-${name}`, "response", { route, value: { ...link, address } });
	for (const address of [null, 1, [linkAnswer.address], { href: linkAnswer.address }])
		add(`address-as-${JSON.stringify(address)}`, "response", {
			route,
			value: { ...link, address },
		});

	const check = (name: string, answer: unknown, request: unknown = link, valid = false): void =>
		add(`for-${name}`, "message-link", { answer, request }, valid);
	check("its-request", linkAnswer, link, true);
	check("another-message", { ...linkAnswer, messageId: SNAPSHOT_IDS.login });
	check("another-link", { ...linkAnswer, link: 4 });
	check("a-request-for-another-message", linkAnswer, { ...link, messageId: SNAPSHOT_IDS.login });
	check("a-request-for-another-link", linkAnswer, { ...link, link: 4 });
	check("link-zero", { ...linkAnswer, link: 0 }, { ...link, link: 0 });
	check("a-request-with-host", linkAnswer, { ...link, host: "news.example.test" });
	check("an-answer-without-address", link);
	check("an-address-with-a-user-name", {
		...linkAnswer,
		address: refusedLinkAddresses["user-name"],
	});
	check("no-answer", null);
	check("no-request", linkAnswer, null);
	return cases;
}

function attachmentCases(): ApiCase[] {
	const cases: ApiCase[] = [];
	const route = "attachment-part";
	const add = (name: string, action: string, fields: ObjectValue, valid = false): void => {
		cases.push({ id: `attachment-part-${name}`, action, ...fields, valid });
	};
	for (const [action, value] of [
		["request", attachment],
		["response", attachmentAnswer],
	] as const) {
		const sent = (name: string, changed: unknown, valid = false): void =>
			add(`${action}-${name}`, action, { route, value: changed }, valid);
		for (const member of Object.keys(value)) sent(`without-${member}`, without(value, member));
		for (const [name, changed] of [
			["lower-case-message", { messageId: messageId.toLowerCase() }],
			["upper-case-hash", { sha256: "A".repeat(64) }],
			["short-hash", { sha256: "a".repeat(63) }],
			["two-hashes", { sha256: ["a".repeat(64), "b".repeat(64)] }],
			["with-index", { index: 0 }],
			["with-filename", { filename: "DYTEST.pdf" }],
			["with-path", { path: "C:/DYTEST" }],
			["with-length", { length: 1 }],
			["with-pin", { pin: "123456" }],
		] as const)
			sent(name, { ...value, ...changed });
		for (const [name, offset, valid] of [
			["second-part", PART, true],
			["last-part-there-can-be", LARGEST - PART, true],
			["largest-size", LARGEST, false],
			["one", 1, false],
			["one-before-a-part", PART - 1, false],
			["one-after-a-part", PART + 1, false],
			["negative", -PART, false],
			["fraction", 0.5, false],
			["text", "0", false],
			["null", null, false],
		] as const)
			sent(`offset-${name}`, { ...value, offset }, valid);
	}
	for (const [name, data, valid] of [
		["no-bytes", "", true],
		["padded", "AA==", false],
		["standard-alphabet", "+/+/", false],
		["noncanonical", "AB", false],
		["line-end", "AAAA\n", false],
		["null", null, false],
	] as const)
		add(`response-${name}`, "response", { route, value: { ...attachment, data } }, valid);
	for (const [name, dataBytes, valid] of [
		["whole-part", PART, true],
		["one-byte-over", PART + 1, false],
	] as const)
		add(`response-${name}`, "response", { route, value: attachment, dataBytes }, valid);

	// The part at `offset` with `dataBytes` zero bytes, of an attachment with `size` bytes.
	const part = (
		name: string,
		size: unknown,
		offset: number,
		dataBytes: number,
		valid = false,
		change: ObjectValue = {},
	): void => {
		const at = { ...attachment, offset };
		add(name, "attachment-part", { size, request: at, part: at, dataBytes, ...change }, valid);
	};
	const size = 2 * PART + 100;
	part("first", size, 0, PART, true);
	part("second", size, PART, PART, true);
	part("last", size, 2 * PART, 100, true);
	part("of-one-byte", 1, 0, 1, true);
	part("of-one-part", PART, 0, PART, true);
	part("of-an-empty-attachment", 0, 0, 0, true);
	part("last-of-the-largest", LARGEST, LARGEST - PART, PART, true);
	part("of-more-than-the-largest", LARGEST + 1, 0, PART);
	part("empty", size, 0, 0);
	part("one-byte-short", size, 0, PART - 1);
	part("last-one-byte-short", size, 2 * PART, 99);
	part("last-one-byte-over", size, 2 * PART, 101);
	part("at-the-end", PART, PART, 0);
	part("past-the-end", size, 3 * PART, 0);
	part("past-an-empty-attachment", 0, PART, 0);
	part("between-parts", size, 1, PART);
	for (const [name, changed] of [
		["another-offset", { offset: PART }],
		["another-message", { messageId: SNAPSHOT_IDS.login }],
		["another-attachment", { sha256: "b".repeat(64) }],
	] as const) {
		part(name, size, 0, PART, false, { part: { ...attachment, ...changed } });
		part(`${name}-asked`, size, 0, PART, false, { request: { ...attachment, ...changed } });
	}
	part("an-invalid-request", size, 0, PART, false, { request: { ...attachment, length: 1 } });
	for (const [name, wrong, dataBytes] of [
		["negative", -1, 0],
		["fraction", 0.5, 0],
		["text", "100", 100],
		["missing", null, 0],
	] as const)
		part(`size-${name}`, wrong, 0, dataBytes);
	return cases;
}

export const generate = (): VectorFile[] => [
	{
		path: "device-api/messages.json",
		content: {
			format: "draftyak.vectors.device-api.v1",
			description:
				"What the app fetches of one message: the address of a link by the number that the hub gave it, the forms that such an address has, the bytes of an attachment in parts, and which answer belongs to which request. A case with dataBytes stands for a part whose data is that many zero bytes.",
			cases: [...linkCases(), ...attachmentCases()],
		},
	},
];
