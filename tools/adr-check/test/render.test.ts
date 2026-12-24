import { expect, it } from "vitest";
import { parseAdr } from "../src/adr.ts";
import { renderReport } from "../src/render.ts";

it.each([".", ")"])("keeps plan-change entries separate with the %s ordered marker", (marker) => {
	const adr = parseAdr(
		"docs/adr/0065-synthetic.md",
		[
			"# ADR 0065: Fixture report",
			"**Status:** accepted",
			"## Decision",
			"Go.",
			"Plan changes:",
			`1${marker} Preserve snapshots`,
			`2${marker} Count only completed runs`,
			"   and keep skipped runs separate",
		].join("\n"),
	);
	expect(renderReport([adr])).toContain(
		"| Preserve snapshots; Count only completed runs and keep skipped runs separate |",
	);
});
