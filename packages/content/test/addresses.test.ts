import { describe, expect, it } from "vitest";
import { addressesIn } from "../src/addresses.ts";

const plain = (text: string) => [...new Set(addressesIn(text).map((found) => found.plain))];

describe("the addresses in a text", () => {
	const ADDRESS = "kim.doe+orders@mail.example.invalid";
	it.each([
		"@",
		"Ask @.",
		"@!",
		"@?",
		"@...",
		"@\u2026",
		"'@'",
		'"@"',
		"\u2018@\u2019",
		"\u201c@\u201d",
		"`@`",
		"**@**",
		"_@_",
		"/@/",
		"|@|",
		"{@}",
		"Kim <@>",
		"(@)",
		"<mailto:@|@>",
		"a,@;b",
	])("are found in %s", (form) => {
		expect(plain(form.replaceAll("@", ADDRESS))).toEqual([ADDRESS]);
	});
	it("are told apart by what stands directly in front of them", () => {
		const whole = (text: string) => addressesIn(text).map((found) => found.whole);
		expect(whole(`*${ADDRESS}!`)).toEqual([ADDRESS, `*${ADDRESS}`]);
		expect(whole("o'mine@example.invalid?")).not.toContain("mine@example.invalid");
		expect(whole('"kim doe"@example.invalid')).toContain('"kim doe"@example.invalid');
	});
	it.each([
		"\u5bc4\u7ed9@\uff0c\u8c22\u8c22",
		"\u5bc4\u7ed9@\u8c22\u8c22",
		"\u8bf7\u8054\u7cfb@\u3002\u8c22\u8c22",
		"\u043f\u0438\u0448\u0438\u0442\u0435 \u043d\u0430@\u0441\u0435\u0439\u0447\u0430\u0441",
		"Ask @.Thanks",
		"Ask @.Thanks.Then call",
		"Ask @.2 people do",
		"The @-address",
	])("are found without the text that is written right onto them in %s", (form) => {
		expect(plain(form.replaceAll("@", ADDRESS))).toContain(ADDRESS);
	});
	it.each([
		"KIM.DOE@EXAMPLE.COM",
		"kim@Example.Com",
		"kim@my-company.example",
		"J\u00f6rg@b\u00fccher.example",
		"kim@xn--bcher-kva.xn--p1ai",
		"\u043a\u0438\u043c@\u043f\u043e\u0447\u0442\u0430.\u0440\u0444",
		"kim@1.example.org",
	])("are whole in %s", (address) => {
		expect(plain(`Ask ${address}, please`)).toEqual([address]);
	});
	it("are all found, and nothing else is one", () => {
		expect(plain("a@b.example, c@d.example")).toEqual(["a@b.example", "c@d.example"]);
		expect(plain("J\u00f6rg@b\u00fccher.example!")).toEqual(["J\u00f6rg@b\u00fccher.example"]);
		for (const text of ["", "@", "kim@", "@example.invalid", "kim@localhost", "kim @ example.org"])
			expect(plain(text), text).toEqual([]);
	});
	it("have an end, however long the text around them is", () => {
		const long = "x".repeat(300_000);
		const [found] = plain(`\ud83d\ude00${long}@example.invalid.${long}`);
		expect(found).toHaveLength(64 + 1 + 253);
		expect(plain("@".repeat(300_000))).toEqual([]);
	});
	it("keep no half of a character in front of them", () => {
		const text = `\ud83d\ude00${"x".repeat(63)}@example.invalid`;
		expect(addressesIn(text).every(({ whole }) => whole.isWellFormed())).toBe(true);
	});
});
