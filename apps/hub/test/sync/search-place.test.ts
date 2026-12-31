import { describe, expect, it } from "vitest";
import { isBeginning, searchWords } from "../../src/sync/search.ts";
import {
	PLACE_AFTER,
	PLACE_BEFORE,
	PLACE_MATCH,
	placeFinder,
	type SearchedTexts,
} from "../../src/sync/search-place.ts";

const empty: SearchedTexts = { subject: "", addresses: "", text: "" };
function place(query: string, texts: Partial<SearchedTexts>) {
	const words = searchWords(query);
	if (words === undefined) throw new Error("DYTEST query without words");
	return placeFinder(words)({ ...empty, ...texts });
}
const inText = (query: string, text: string) => place(query, { text })?.match ?? null;

describe("the place of a word", () => {
	it("is where the index finds it: any case, any mark, whole words", () => {
		for (const [query, text, match] of [
			["parcel", "The PARCEL is here", "PARCEL"],
			["zoe", "Dear Zoë,", "Zoë"],
			["zoë", "Dear zoe,", "zoe"],
			["zoe", "Dear Zoe\u0308,", "Zoe\u0308"],
			["Việt", "in viet nam", "viet"],
			["ПОСЫЛКА", "Ваша посылка здесь", "посылка"],
			["包裹", "包裹 24", "包裹"],
			["parcel", "parcels", "parcel"],
			["anna.berg@mail.invalid", "to Anna.Berg@mail.invalid!", "Anna.Berg@mail.invalid"],
			["berg@mail", "anna.berg at mail", null],
			["berg-mail", "anna.berg (mail)", "berg (mail"],
			['"parcel', "a parcel", "parcel"],
			["parcel now", "a parcelnow", null],
			["parcel now", "parcels nowhere", "now"],
			["it", "with it", "it"],
			["it", "item", null],
			["item.", "items", null],
			["arcel", "parcel", null],
			["24", "a24 24b 24", "24"],
		] as const)
			expect(inText(query, text), `${query} in ${text}`).toBe(match);
	});

	it("comes from the text before the people, and from the people before the subject", () => {
		const texts = {
			subject: "needle one",
			addresses: "Nora Needle nora@mail.invalid\nOtto otto@mail.invalid",
			text: "Is there a needle in it?",
		};
		expect(place("needle", texts)).toEqual({
			field: "text",
			before: "Is there a ",
			match: "needle",
			after: " in it?",
		});
		expect(place("needle", { ...texts, text: "" })).toEqual({
			field: "people",
			before: "Nora ",
			match: "Needle",
			after: " nora@mail.invalid",
		});
		expect(place("otto", texts)).toEqual({
			field: "people",
			before: "",
			match: "Otto",
			after: " otto@mail.invalid",
		});
		expect(place("one", texts)).toMatchObject({ field: "subject", before: "needle " });
		expect(place("absent", texts)).toBeNull();
	});

	it("is one line, says where it was cut and keeps to its sizes", () => {
		const found = place("needle", {
			text: `${"first line\r\n\t".repeat(30)}needle\n\n${"and  more ".repeat(60)}`,
		});
		expect(found?.before).toMatch(/^…[a-z ]+ $/);
		expect(found?.after).toMatch(/^ and more [a-z ]+…$/);
		expect(`${found?.before}${found?.match}${found?.after}`).not.toMatch(/[\r\n\t]| {2}/);
		for (const text of [
			`${"\u{1F9A9}".repeat(200)} needle ${"\u{1F9A9}".repeat(200)}`,
			`x${"\u{1F9A9}".repeat(200)} needle x${"\u{1F9A9}".repeat(200)}`,
		]) {
			const { before = "", after = "" } = place("needle", { text }) ?? {};
			expect(before.isWellFormed() && after.isWellFormed()).toBe(true);
			expect(before.length).toBeLessThanOrEqual(PLACE_BEFORE);
			expect(after.length).toBeLessThanOrEqual(PLACE_AFTER);
			expect(before.startsWith("…") && after.endsWith("…")).toBe(true);
		}
		const long = place(`a${".".repeat(5)}b`, { text: `a${" -".repeat(500)} b` });
		expect(long?.match).toHaveLength(PLACE_MATCH);
		expect(long?.match.endsWith("…")).toBe(true);
	});

	it("is found in a moment, whatever a stranger wrote", () => {
		const many = 80_000;
		const start = performance.now();
		for (const [query, text] of [
			[Array(16).fill("o").join("."), `${"o ".repeat(many / 2)}`],
			[`${Array(15).fill("o").join(".")}.x`, `${"o ".repeat(many / 2)}`],
			["a.b", `a${"-".repeat(many)}`],
			["a.b", "a-".repeat(many / 2)],
			["ab", `a${"\u0301".repeat(many)}`],
			["ab", "a\u0301".repeat(many / 2)],
			[Array(16).fill("aaa").join("."), "a".repeat(many)],
		] as const)
			inText(query, text);
		expect(performance.now() - start).toBeLessThan(5_000);
	});
});

describe("the last word of a query", () => {
	it("may still be typed on from its third letter, or from its first without spaces", () => {
		for (const word of ["inv", "2026", "anna.berg", "包", "ひ", "한", "ก", "Zoë", "x@example"])
			expect(isBeginning(word), word).toBe(true);
		for (const word of ["i", "in", "anna.b", "invoice.", '"inv"', "12", "Zo", "?"])
			expect(isBeginning(word), word).toBe(false);
	});
});
