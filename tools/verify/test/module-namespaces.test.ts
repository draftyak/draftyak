import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { allRefused, importsCopy, moduleRefusals } from "./module-check.ts";
import type { TempRepo } from "./temp-repo.ts";

// A namespace declared by the module keyword, exported from another, binds its name there again,
// as one the namespace keyword declares does.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// Node writes the variable the inner namespace's toString names.
const inside = (name: string): string =>
	`const K = "SAFE_NAME";\nnamespace N {\n\texport module ${name} {\n\t\texport const toString = () => "NODE_OPTIONS";\n\t}\n\tprocess.env[K] = "--require ./gen/x.cjs";\n}\n`;

const FILES = { "p/test/a.test.ts": inside("K"), "p/src/b.ts": inside("K") };

describe("a namespace declared by the module keyword", () => {
	it("binds a key's name again, and leaves a key of another name alone", async () => {
		expect(await moduleRefusals(repos, FILES)).toEqual(allRefused(FILES));
		expect(await moduleRefusals(repos, { "q/test/a.test.ts": inside("J") })).toEqual([]);
	});

	it("binds nothing in a copy that reads the namespace keyword alone", async () => {
		const copy = importsCopy(
			copies,
			'const space = isName(before, "namespace") || isName(before, "module");',
			'const space = isName(before, "namespace");',
		);
		expect(await moduleRefusals(repos, FILES, copy)).toEqual([]);
	});
});
