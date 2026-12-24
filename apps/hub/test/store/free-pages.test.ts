import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fixture } from "./helpers.ts";

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
	f = await fixture();
});
afterEach(() => {
	f.store.close();
	f.key.destroy();
	rmSync(f.dir, { recursive: true, force: true });
});
it("gives unused pages back a few at a time, and none that are in use", () => {
	expect(f.store.releaseFreePages(5)).toBe(0);
	f.store.write((tx) => {
		for (let row = 0; row < 500; row++)
			tx.run("INSERT INTO test_rows VALUES(?,?)", [`${row}`.padEnd(1_000, "x"), row]);
	});
	expect(f.store.releaseFreePages(5)).toBe(0);
	f.store.write((tx) => {
		tx.run("DELETE FROM test_rows WHERE created_at>=100");
	});
	expect(f.store.releaseFreePages(5)).toBe(5);
	const rest = f.store.releaseFreePages(1_000);
	expect(rest).toBeGreaterThan(30);
	expect(f.store.releaseFreePages(1_000)).toBe(0);
	expect(
		f.store.read((db) => db.get("SELECT count(*) AS n,sum(length(id)) AS size FROM test_rows")),
	).toEqual({ n: 100, size: 100_000 });
});
it.each([0, -1, 1.5, Number.NaN])("refuses a limit of %s", (limit) => {
	expect(() => f.store.releaseFreePages(limit)).toThrow("Invalid page limit");
});
it("refuses inside another scope and once the store is closed", () => {
	const refused = "Database is unavailable or already in use";
	f.store.read(() => {
		expect(() => f.store.releaseFreePages(1)).toThrow(refused);
	});
	f.store.write(() => {
		expect(() => f.store.releaseFreePages(1)).toThrow(refused);
	});
	f.store.close();
	expect(() => f.store.releaseFreePages(1)).toThrow(refused);
});
