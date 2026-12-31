import {
	isExactAddress,
	LINK_ADDRESS_MAX,
	MESSAGE_LINKS_MAX,
	MessageLink,
} from "@draftyak/protocol/device-api";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { readHtml } from "../src/html.ts";
import { readText } from "../src/hygiene.ts";
import { linkTarget, MAX_LINK_ADDRESS, MAX_LINKS } from "../src/links.ts";
import { parseMail } from "../src/mail.ts";

const LONG = "a".repeat(64);

describe("the address of a link", () => {
	it.each([
		["HTTP://EXAMPLE.com:80", "http://example.com/"],
		["https://example.com:443/a?b#c", "https://example.com/a?b#c"],
		["https://example.com:8443", "https://example.com:8443/"],
		["https:example.com", "https://example.com/"],
		["https://example.com\\@other.example", "https://example.com/@other.example"],
		["https://b\u00fccher.example/\u00e4 b", "https://xn--bcher-kva.example/%C3%A4%20b"],
		["https://ex\u200bample.com/\u202ea", "https://example.com/%E2%80%AEa"],
		["https://example.com/a\u200cb", "https://example.com/a%E2%80%8Cb"],
		["https://\u0dc1\u0dca\u200d\u0dbb\u0dd3.com/", "https://xn--10cl1a0b660p.com/"],
		[
			'https://example.com/a|b?{c}=`d`^#"<>',
			"https://example.com/a%7Cb?%7Bc%7D=%60d%60%5E#%22%3C%3E",
		],
		["https://_a.example./", "https://_a.example./"],
		["http://0x7f.1/", "http://127.0.0.1/"],
		["http://[2001:0DB8::0001]:80/", "http://[2001:db8::1]/"],
	])("is written in one way: %s", (value, address) => {
		const { hostname: host } = new URL(address);
		expect(linkTarget(value)).toEqual({ host, address });
		expect(linkTarget(address)).toEqual({ host, address });
	});
	it.each([
		["a user name", "https://user@example.com/", "example.com"],
		["a password", "https://:secret@example.com/", "example.com"],
		["too many characters", `https://example.com/${"a".repeat(MAX_LINK_ADDRESS)}`, "example.com"],
		["no host of any network", "http://0.0.0.0/", "0.0.0.0"],
		["a multicast address", "http://224.0.0.1/", "224.0.0.1"],
		["an IPv4 address inside an IPv6 one", "http://[::ffff:127.0.0.1]/", "[::ffff:7f00:1]"],
		["an IPv6 multicast address", "http://[ff02::1]/", "[ff02::1]"],
		["an empty label", "http://a..example/", "a..example"],
		["a label of 64 characters", `http://${LONG}.example/`, `${LONG}.example`],
		["a sign that no name holds", "http://a!b.example/", "a!b.example"],
		["an invisible sign that no name holds", "https://ex\u202eample.com/", "example.com"],
		["an invisible sign before it", "\u200bhttps://example.com/", "example.com"],
	])("is missing for a link with %s", (_what, value, host) => {
		expect(linkTarget(value)).toEqual({ host });
	});
	it.each([
		"",
		"#top",
		"/path",
		"//example.com/",
		"https://",
		"ftp://example.com/",
		"mailto:owner@example.com",
		"javascript:alert(1)",
	])("belongs to no link in %j", (value) => {
		expect(linkTarget(value)).toBeUndefined();
	});
	it("keeps its form when it is read again, and leads to no address that no hub may have", () => {
		const sign = fc.constantFrom(...'aZ09._-:[]@/\\?#%|^`{}"<>! \u00e4\u200b\uff0e');
		const host = fc.oneof(
			fc.domain(),
			fc.ipV4Extended(),
			fc.ipV6().map((address) => `[${address}]`),
			fc.string({ unit: sign, maxLength: 20 }),
		);
		fc.assert(
			fc.property(
				fc.constantFrom("http://", "https://"),
				host,
				fc.constantFrom("", ":80", ":443", ":65535"),
				fc.string({ unit: sign, maxLength: 40 }),
				(scheme, name, port, rest) => {
					const target = linkTarget(`${scheme}${name}${port}/${rest}`);
					if (target?.address === undefined) return;
					expect(linkTarget(target.address)).toEqual(target);
					const answer = { messageId: "0".repeat(26), link: MAX_LINKS, address: target.address };
					expect(MessageLink.safeParse(answer).success, target.address).toBe(true);
					expect(target.address).toMatch(/^https?:\/\/[^@/?#"<>\\^`{|}]+\/[!#-;=?-[\]_a-z~]*$/);
					if (/^\[|^[\d.]+$/.test(target.host))
						expect(isExactAddress(`${target.host}:1`)).toBe(true);
				},
			),
			{ seed: 20_261_228, numRuns: 5_000 },
		);
	});
});

describe("the numbers of a message's links", () => {
	it("keep to the limits of the device contract", () => {
		expect([MAX_LINKS, MAX_LINK_ADDRESS]).toEqual([MESSAGE_LINKS_MAX, LINK_ADDRESS_MAX]);
	});
	it("tell two pages apart that differ in a sign that can't be seen", () => {
		const { body, linkAddresses } = readHtml(
			'<a href="https://a.example/xy">1</a><a href="https://a.example/x\u200cy">2</a>',
		);
		expect(linkAddresses).toEqual(["https://a.example/xy", "https://a.example/x%E2%80%8Cy"]);
		expect(body.links.map(({ index }) => index)).toEqual([1, 2]);
	});
	it("count the addresses in the order of the text", () => {
		const { body, linkAddresses } = readHtml(
			'<a href="https://b.example/2">https://b.example/1</a> and https://a.example, <a href="https://B.example/1">one</a>',
		);
		expect(body.text).toBe(
			"[link 1: b.example] [link 2: b.example] and [link 3: a.example], one [link 1: b.example]",
		);
		expect(body.links).toEqual([
			{ index: 1, host: "b.example" },
			{ index: 2, host: "b.example" },
			{ index: 3, host: "a.example" },
		]);
		expect(linkAddresses).toEqual([
			"https://b.example/1",
			"https://b.example/2",
			"https://a.example/",
		]);
	});
	it("end at 512, and every other link is still shown", () => {
		const addresses = Array.from(
			{ length: MAX_LINKS + 2 },
			(_, index) => `https://a.example/${index}`,
		);
		const all = [...addresses, `https://a.example/0`];
		const notes = ["[link 512: a.example]", "[link: a.example]", "[link: a.example]"];
		for (const { body, linkAddresses } of [
			readText(all.join("\n")),
			readHtml(all.map((address) => `<a href="${address}">x</a>`).join("<br>")),
		]) {
			expect(linkAddresses).toEqual(addresses.slice(0, MAX_LINKS));
			expect(body.links).toHaveLength(MAX_LINKS);
			expect(body.text.replaceAll("x ", "").split("\n").slice(-4)).toEqual([
				...notes,
				"[link 1: a.example]",
			]);
		}
	});
	it("also count what is cut off or can't be seen in the text", () => {
		const { body, linkAddresses } = readText("> https://a.example/old\nhttps://a.example/new", {
			quotedHistoryChars: 0,
		});
		expect(body.text).toBe("[link 2: a.example]");
		expect(body.links).toEqual([{ index: 2, host: "a.example" }]);
		expect(linkAddresses).toEqual(["https://a.example/old", "https://a.example/new"]);
	});
	it("aren't given to links that the sender hides", () => {
		const { linkAddresses } = readHtml(
			'<a href="https://a.example/1" style="display:none">x</a><a href="https://a.example/2"></a><a href="https://a.example/3">x</a>',
		);
		expect(linkAddresses).toEqual(["https://a.example/3"]);
	});
	it.each([
		["https://example.com/a", ")."],
		["https://example.com/a", "..."],
		["https://example.com/a", "\u201d,"],
		["https://example.com/a_(b)", ""],
		["https://example.com/a_(b)", ")"],
		["https://example.com/[a]", "]:"],
		["https://example.com/?q=a", ";"],
		["https://example.com/a*_~", ""],
		["https://example.com/a", "'"],
		["https://example.com/a", "',"],
		["https://example.com/Trader+Joe's/@1,2", "."],
		["https://example.com/Murphy's_law", ""],
		["https://example.com/Joes'+Market/'n'-1", ")"],
	])("leave the sentence around %s its punctuation %s", (address, tail) => {
		const { body, linkAddresses } = readText(`See ${address}${tail} now`);
		expect(linkAddresses).toEqual([address]);
		expect(body.text).toBe(`See [link 1: example.com]${tail} now`);
	});
	it("end a host at an apostrophe, and go on with the next address", () => {
		const { body, linkAddresses } = readText(
			"https://example.com's page, 'https://a.example'https://b.example/?x='y",
		);
		expect(linkAddresses).toEqual([
			"https://example.com/",
			"https://a.example/",
			"https://b.example/?x=%27y",
		]);
		expect(body.text).toBe(
			"[link 1: example.com]'s page, '[link 2: a.example]'[link 3: b.example]",
		);
	});
	it.each([
		"[link 1: bank.example]",
		"[link  1: bank.example]",
		"[link\t1: bank.example]",
		"[link: bank.example]",
		"[li\u200bnk: bank.example]",
		"[link data:,x 1: bank.example]",
	])("only stand in the hub's own annotations, not in %j", (text) => {
		const { body } = readText(`${text} https://example.com/`);
		expect(body.text).toMatch(/^\[source link(?: 1)?: bank\.example\] \[link 1: example\.com\]$/);
	});
	it("are never cut apart, and neither is an annotation without one", () => {
		const text = "See https://user@example.com/ now";
		expect(readText(text, { maxChars: 15 }).body.text).toBe("See");
		expect(readText(`> ${text}`, { quotedHistoryChars: 15 }).body.text).toBe("> See");
		expect(readText(text, { maxChars: 23 }).body.text).toBe("See [link: example.com]");
		const ipv6 = "See https://user@[::1]/ now";
		expect(readText(ipv6, { maxChars: 12 }).body.text).toBe("See");
		expect(readText(ipv6, { maxChars: 17 }).body.text).toBe("See [link: [::1]]");
	});
});

describe("a parsed mail", () => {
	const parse = (html: string) =>
		parseMail(
			new TextEncoder().encode(
				`From: sender@example.com\r\nContent-Type: text/html\r\n\r\n${html}`,
			),
			{ provider: "generic", ownerAddresses: ["owner@example.com"] },
		);
	it("has its addresses apart from what is shown", async () => {
		const address = "https://example.com/?token=DYTEST-secret";
		const mail = await parse(`<a href="${address}">Go</a>`);
		expect(mail.linkAddresses).toEqual([address]);
		expect(mail.body.text).toBe("Go [link 1: example.com]");
		expect(JSON.stringify(mail.body)).not.toContain("DYTEST-secret");
	});
	it("has none without a link, or when its body is refused", async () => {
		expect(await parse("Hello")).not.toHaveProperty("linkAddresses");
		const refused = await parse(`<a href="https://example.com/">Go</a>${"<div>".repeat(130)}`);
		expect(refused.bodyRefusal).toBe("STRUCTURE_LIMIT");
		expect(refused).not.toHaveProperty("linkAddresses");
	});
});
