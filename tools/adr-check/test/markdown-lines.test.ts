import { expect, it } from "vitest";
import { decision, parseAdr } from "../src/adr.ts";

it.each([
	["a different marker", "````ts", "~~~", "`````"],
	["a shorter marker", "````", "```", "````"],
	["a marker with an info string", "~~~ts", "~~~example", "~~~ \t"],
])("keeps %s inside the ADR code block", (_name, opening, content, closing) => {
	const text = [
		"# ADR 0065: Fixture",
		"## Context",
		opening,
		content,
		"## Decision",
		"No-go",
		closing,
		"## Decision",
		"Go",
	].join("\n");
	const adr = parseAdr("docs/adr/0065-synthetic.md", text);
	const sectionNames = adr.sections.map((section) => section.name);
	expect(sectionNames).toEqual(["Context", "Decision"]);
	expect(decision(adr)).toBe("Go");
});
