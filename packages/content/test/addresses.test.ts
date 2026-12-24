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
