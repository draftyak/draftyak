import { describe, expect, it } from "vitest";
import { NamedRows } from "../../src/audit/named-rows.ts";
import { newId } from "../../src/kernel/ids.ts";

describe("rows by the ids they name", () => {
	it("finds every row of an id, however many there are", () => {
		const names = new NamedRows(),
			ids = Array.from({ length: 40 }, () => newId()),
			expected = new Map<string, number[]>(ids.map((id) => [id, []]));
		for (let row = 1; row <= 3000; row++) {
			const id = ids[(row * row) % ids.length] as string;
			names.add(row, id, "a.b");
			expected.get(id)?.push(row);
		}
		expect(names.size).toBe(3000);
		for (const [id, rows] of expected) expect(names.find(id, names.size)).toEqual(rows);
		expect(names.find(newId(), names.size)).toEqual([]);
	});
	it("keeps places beyond 32 bits", () => {
		const names = new NamedRows();
		names.add(Number.MAX_SAFE_INTEGER, "a", "a.b");
		expect(names.find("a", 1)).toEqual([Number.MAX_SAFE_INTEGER]);
	});
	it("leaves out the rows with other actions if it is asked for certain ones", () => {
		const names = new NamedRows(),
			actions = ["item.added", "item.changed", "item.ended"];
		for (let row = 1; row <= 900; row++)
			names.add(row, row % 2 ? "a" : "b", actions[row % 3] as string);
		const every = (match: (row: number) => boolean): number[] =>
			Array.from({ length: 900 }, (_, index) => index + 1).filter((row) => row % 2 && match(row));
		expect(names.find("a", 900, ["item.changed"])).toEqual(every((row) => row % 3 === 1));
		expect(names.find("a", 900, ["item.ended", "item.added"])).toEqual(
			every((row) => row % 3 !== 1),
		);
		expect(names.find("a", 900, actions)).toEqual(names.find("a", 900));
		expect(names.find("a", 6, ["item.changed"])).toEqual([1]);
		expect(names.find("a", 900, ["item.other"])).toEqual([]);
		expect(names.find("a", 900, [])).toEqual([]);
	});
	it("looks no further than it is told to", () => {
		const names = new NamedRows();
		for (const row of [1, 2, 3]) names.add(row, "a", "a.b");
		expect(names.find("a", 2)).toEqual([1, 2]);
		expect(names.find("a", 9)).toEqual([1, 2, 3]);
		expect(names.find("a", 0)).toEqual([]);
	});
	it("forgets the last names and takes others in their place", () => {
		const names = new NamedRows();
		for (const row of [1, 2, 3]) names.add(row, "a", "a.b");
		names.keep(5);
		expect(names.size).toBe(3);
		names.keep(1);
		expect(names.find("a", 3)).toEqual([1]);
		names.add(2, "b", "b.c");
		expect(names.find("a", 3)).toEqual([1]);
		expect(names.find("b", 3)).toEqual([2]);
		expect(names.find("b", 3, ["b.c"])).toEqual([2]);
		expect(names.find("b", 3, ["a.b"])).toEqual([]);
	});
	it("gives a row too many rather than one too few when two ids share a hash", () => {
		const names = new NamedRows();
		// These two have the same 32-bit FNV-1a hash.
		names.add(1, "costarring", "a.b");
		names.add(2, "liquid", "a.b");
		expect(names.find("costarring", 2)).toEqual([1, 2]);
		expect(names.find("liquid", 2)).toEqual([1, 2]);
		names.add(3, "a", "costarring");
		names.add(4, "a", "liquid");
		expect(names.find("a", 4, ["liquid"])).toEqual([3, 4]);
	});
});
