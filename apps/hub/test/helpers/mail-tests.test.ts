import { globSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PLUGIN_MISSING, tierFiles } from "../../../../vitest.shared.ts";
import config from "../../vitest.config.ts";

// The Hub's configuration under one value of DRAFTYAK_HUB_MAIL_TESTS.
function configured(mailTests: string, mode = "test") {
	const outer = process.env.DRAFTYAK_HUB_MAIL_TESTS ?? "";
	process.env.DRAFTYAK_HUB_MAIL_TESTS = mailTests;
	try {
		const { include = [], exclude = [] } = config({ command: "serve", mode }).test ?? {};
		return { include, exclude };
	} finally {
		process.env.DRAFTYAK_HUB_MAIL_TESTS = outer;
	}
}

// The unit test files that Vitest takes with it, by its globs.
function testFiles(mailTests: string): string[] {
	const { include, exclude } = configured(mailTests);
	// The shared plugin puts the tier's glob in the place of an include that is still its marker.
	const globs = include[0] === PLUGIN_MISSING ? [tierFiles.unit] : include;
	return globSync(globs, { cwd: path.resolve(import.meta.dirname, "../.."), exclude })
		.map((file) => file.split(path.sep).join("/"))
		.toSorted();
}

describe("the unit tests of the outbox and the sync", () => {
	it("make up every unit test file once with the others", () => {
		const all = testFiles("");
		const [others, mail] = [testFiles("false"), testFiles("only")];
		expect(mail).toEqual(expect.arrayContaining(["test/outbox/claim.test.ts"]));
		expect(others).toEqual(expect.arrayContaining(["test/helpers/mail-tests.test.ts"]));
		expect(mail).toEqual(all.filter((file) => /^test\/(?:outbox|sync)\//.test(file)));
		expect([...others, ...mail].toSorted()).toEqual(all);
	});

	it("are chosen by no other value and in no other tier", () => {
		for (const value of ["true", "False", "ONLY"])
			expect(configured(value)).toEqual(configured(""));
		for (const mode of ["heavy", "live", "device"])
			for (const value of ["false", "only"])
				expect(configured(value, mode)).toEqual(configured("", mode));
	});
});
