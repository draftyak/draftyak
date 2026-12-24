import { cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentName } from "../../src/conversation/AttachmentName.tsx";

function shown(name: string): Element {
	const { container } = render(createElement(AttachmentName, { name }));
	const element = container.firstElementChild;
	if (element === null) throw new Error("Expected a name");
	return element;
}
afterEach(cleanup);

describe("attachment name", () => {
	it.each([
		"DYTEST report 2030.txt",
		"DYTEST \u05d3\u05d5\u05d7.pdf",
		"DYTEST \u{1f468}\u200d\u{1f467} at 9.15\u202fAM.png",
		"DYTEST\\note.txt",
	])("shows the ordinary name %j as it was sent", (name) => {
		expect(shown(name).textContent).toBe(name);
	});

	it.each([
		["061C", "\u061c"],
		["200E", "\u200e"],
		["200F", "\u200f"],
		["202A", "\u202a"],
		["202B", "\u202b"],
		["202C", "\u202c"],
		["202D", "\u202d"],
		["202E", "\u202e"],
		["2066", "\u2066"],
		["2067", "\u2067"],
		["2068", "\u2068"],
		["2069", "\u2069"],
		["2028", "\u2028"],
		["2029", "\u2029"],
		["0000", "\0"],
		["0009", "\t"],
		["000A", "\n"],
		["0085", "\u0085"],
	])("spells out U+%s wherever it stands", (code, mark) => {
		expect(shown(`${mark}DYTEST-${mark}fdp${mark}.exe`).textContent).toBe(
			`\\u{${code}}DYTEST-\\u{${code}}fdp\\u{${code}}.exe`,
		);
	});

	it("keeps the ending last in a name that starts with right-to-left letters", () => {
		const element = shown("\u05d3\u05d5\u05d7.pdf.exe");
		expect(element.tagName).toBe("BDI");
		expect(element.getAttribute("dir")).toBe("ltr");
	});
});
