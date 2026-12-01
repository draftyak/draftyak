import { expect, it } from "vitest";
import { HUB_MIGRATION_FILES } from "../src/hub-migrations.ts";
import { hubMigrationFixture } from "./helpers/hub-migrations-fixture.ts";

it("provides distinct structural SQL bytes for each inventoried path", () => {
	const fixture = hubMigrationFixture();
	const entries = Object.entries(fixture);
	expect(Object.keys(fixture)).toEqual(HUB_MIGRATION_FILES);
	expect(new Set(Object.values(fixture)).size).toBe(entries.length);
	for (const [file, sql] of entries) {
		expect(sql).toContain(`${file}\n`);
		expect(sql.endsWith("SELECT 1;\n")).toBe(true);
	}
});
