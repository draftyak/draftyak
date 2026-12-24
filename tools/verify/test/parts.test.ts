import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as shared from "./parts.ts";
import { ownRepo } from "./temp-repo.ts";

const FOLDERS = ["tools/verify/test", "tools/ci-checks/src"];
const CASES = ".test.cases.ts";

// The names of the cases, below their blocks, in the order they are registered.
function names(entries: readonly shared.Entry[], above = ""): string[] {
	return entries.flatMap((entry) => {
		const name = above + entry.name;
		if (entry.kind === "block") return names(shared.entriesOf(entry.body), `${name} > `);
		return entry.kind === "case" ? [name] : [];
	});
}

describe("a test file that runs in parts", () => {
	it("has files numbered from 1 for its parts, each of which loads its cases and runs its own part", () => {
		const found: string[] = [];
		for (const folder of FOLDERS) {
			const dir = path.join(ownRepo, ...folder.split("/"));
			const files = readdirSync(dir);
			const helper = path.posix.relative(folder, "tools/verify/test/parts.ts");
			const numbered = files.filter((file) => /\.\d+\.test\.ts$/.test(file));
			for (const cases of files.filter((file) => file.endsWith(CASES))) {
				const name = cases.slice(0, -CASES.length);
				const own = numbered.filter((file) => file.replace(/\.\d+\.test\.ts$/, "") === name);
				expect([cases, own.length > 1]).toEqual([cases, true]);
				for (const file of own) {
					expect(() => shared.partOf(file, files)).not.toThrow();
					expect([file, readFileSync(path.join(dir, file), "utf8")]).toEqual([
						file,
						[
							`import { runPart } from "${helper.startsWith(".") ? helper : `./${helper}`}";`,
							`import "./${cases}";`,
							"",
							"runPart(import.meta.filename);",
							"",
						].join("\n"),
					]);
				}
				found.push(...own);
			}
			expect(numbered.filter((file) => !found.includes(file))).toEqual([]);
			// A whole test file beside its cases would run them twice.
			const whole = files.filter((file) => files.includes(file.replace(/\.ts$/, ".cases.ts")));
			expect(whole).toEqual([]);
		}
		expect(found.length).toBeGreaterThan(0);
	});

	it("refuses a missing number, one twice, one of another file and a name without one", () => {
		const files = ["a.1.test.ts", "a.2.test.ts", "a.test.cases.ts", "b.1.test.ts", "b.3.test.ts"];
		expect(shared.partOf("a.2.test.ts", files)).toEqual({ part: 2, parts: 2 });
		for (const [file, beside] of [
			["b.1.test.ts", files],
			["b.3.test.ts", files],
			["a.3.test.ts", files],
			["a.0.test.ts", [...files, "a.0.test.ts"]],
			["a.1.test.ts", [...files, "a.01.test.ts"]],
			["a.test.ts", [...files, "a.test.ts"]],
			["a.1.heavy.test.ts", [...files, "a.1.heavy.test.ts"]],
		] as const) {
			expect(() => shared.partOf(file, beside), file).toThrow("isn't one of parts numbered from 1");
		}
	});

	it("gives each case to one part, in order, with a table's rows as cases and no empty block", () => {
		const entries = shared.entriesOf(() => {
			shared.afterEach(() => {});
			shared.describe("a", () => {
				shared.it("one", () => {});
				shared.it.each(["x", "y", "z"])("row %# is %s, %$ of 100%%", () => {});
				shared.describe("inner", () => {
					shared.beforeEach(() => {});
					shared.it.skipIf(true)("two", () => {});
				});
			});
			shared.describe("b", () => {
				shared.it.for([[1], [2]])("pair %#", () => {});
				shared.it("three", { timeout: 5 }, () => {});
			});
		});
		const all = names(entries);
		expect(all).toEqual([
			"a > one",
			"a > row 0 is %s, 1 of 100%%",
			"a > row 1 is %s, 2 of 100%%",
			"a > row 2 is %s, 3 of 100%%",
			"a > inner > two",
			"b > pair 0",
			"b > pair 1",
			"b > three",
		]);
		for (const parts of [1, 2, 3, 5, 8]) {
			const shares = Array.from({ length: parts }, (_, part) => {
				let place = 0;
				return shared.shareOf(entries, () => place++ % parts === part);
			});
			expect(shares.map((share) => names(share))).toEqual(
				shares.map((_, part) => all.filter((_name, place) => place % parts === part)),
			);
			for (const share of shares) expect(share[0]?.kind).toBe("hook");
		}
	});

	it("keeps a block that holds no case in every part, where Vitest fails it", () => {
		const entries = shared.entriesOf(() => {
			shared.describe("full", () => shared.it("one", () => {}));
			shared.describe("empty", () => shared.beforeEach(() => {}));
			shared.describe("outer", () => shared.describe("empty inside", () => {}));
		});
		const blocks = (list: readonly shared.Entry[]): string[] =>
			list.flatMap((entry) =>
				entry.kind === "block" ? [entry.name, ...blocks(shared.entriesOf(entry.body))] : [],
			);
		for (const part of [0, 1, 2]) {
			let place = 0;
			const share = shared.shareOf(entries, () => place++ % 3 === part);
			const full = part === 0 ? ["full"] : [];
			expect([part, blocks(share)]).toEqual([part, [...full, "empty", "outer", "empty inside"]]);
		}
	});

	it("refuses a table whose rows it can't register one by one", () => {
		const mixed = (): void => shared.it.each(["a", ["b"]])("row %s", () => {});
		expect(() => shared.entriesOf(mixed)).toThrow("rows that are arrays and rows that aren't");
		const template = (): void => shared.it.each`row\n${"a"}`("$row", () => {});
		expect(() => shared.entriesOf(template)).toThrow("takes its rows as an array here");
	});
});
