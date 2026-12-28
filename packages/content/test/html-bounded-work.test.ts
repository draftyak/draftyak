import { describe, expect, it } from "vitest";
import { cleanHtml } from "../src/html.ts";

const refusal = expect.objectContaining({ code: "STRUCTURE_LIMIT" });
const styled = (css: string): string => `<div style='${css}'>Sample</div>Keep`;
// The match of these layers takes far longer than their length suggests.
const layers = Array(8).fill("url(x) no-repeat").join();
const paragraphs = (count: number, css: (index: number) => string): string =>
	Array.from({ length: count }, (_, index) => `<p style='${css(index)}'>A</p>`).join("");
const shown = (html: string): number => cleanHtml(html).text.match(/A/g)?.length ?? 0;

describe("the work for long styles", () => {
	it.each([
		["white space in an address", `background-image:url(${" ".repeat(900_000)}x)`],
		["white space in no address", `background-image:url(${" ".repeat(900_000)})`],
		["comments in a gradient", `background:linear-gradient(red,${"/**/ ".repeat(80_000)}blue)`],
		["comments in a size", `background-size:10px ${"/**/ ".repeat(80_000)}10px`],
		["comments before a keyword", `background:${"/**/ ".repeat(80_000)}inherit`],
		["escaped quotes", `background:${'\\"'.repeat(400_000)}`],
		["escaped quotes in a string", `background-image:url("${'\\"'.repeat(400_000)}")`],
		["backslashes in an address without an end", `background-image:url(${"\\".repeat(900_001)}x`],
	])("grows with their length: %s", (_label, css) => {
		expect(cleanHtml(styled(css)).text).toBe("Sample\nKeep");
	});
	it("grows with the length of an old colour attribute", () => {
		const table = `<table bgcolor="a${" ".repeat(900_000)}b" style="color:#fff"><tr><td>Sample</td></tr></table>`;
		expect(cleanHtml(table).text).toBe("Sample");
	});
	it("counts brackets after a quote that nothing closes", () => {
		const sheet = (depth: number): string =>
			`<style>p{color:"\n}/*}*/${"@media all{/*}*/".repeat(depth)}</style><p>Sample</p>`;
		expect(cleanHtml(sheet(30)).text).toBe("Sample");
		expect(() => cleanHtml(sheet(33))).toThrowError(refusal);
	});
	it("bounds what the parser nests after a line break in a string", () => {
		const forms = (depth: number): string[] => [
			`<style>p{color:"\n}${"@media all{".repeat(depth)}/*"*/</style><p>Sample</p>`,
			`<p style='color:"\n;width:${"calc(".repeat(depth)}/*"*/'>Sample</p>`,
		];
		for (const html of forms(200)) expect(cleanHtml(html).text).toBe("Sample");
		for (const depth of [257, 2_000])
			for (const html of forms(depth)) expect(() => cleanHtml(html)).toThrowError(refusal);
		// A quote that nothing closes swallows the end of each rule.
		const rules = Array.from({ length: 200 }, (_, i) => `.c${i}{font-family:Arial';color:red}`);
		expect(cleanHtml(`<style>${rules.join("\n")}</style><p>Sample</p>`).text).toBe("Sample");
		// A string goes on after an escaped line break.
		const string = `"\\\n${"(".repeat(300)}"`;
		expect(cleanHtml(`<p style='color:#333;content:${string}'>Sample</p>`).text).toBe("Sample");
	});
	it("counts an inherited background for each element that reads it", () => {
		const sizes = Array(300)
			.fill(`${"1".repeat(60)}px`)
			.join();
		const html = (children: number): string =>
			`<div style="background-size:${sizes}">${"<p style=background-size:inherit>A</p>".repeat(children)}</div>`;
		expect(shown(html(20))).toBe(20);
		expect(() => cleanHtml(html(150))).toThrowError(refusal);
	});
	it("splits a background once and counts the work for each other one", () => {
		const same = paragraphs(500, () => `background:${layers}`);
		expect(shown(same)).toBe(500);
		const other = (index: number): string => `background:${layers},#${100_000 + index}`;
		expect(shown(paragraphs(50, other))).toBe(50);
		expect(() => cleanHtml(paragraphs(500, other))).toThrowError(refusal);
	});
	it("counts the text that a substitution brings in", () => {
		const html = (stops: number, count: number): string =>
			`<style>:root{--g:${Array(stops).fill("red").join()}}p{background:linear-gradient(var(--g)) 0 0/1px 1px no-repeat}</style>${paragraphs(count, () => "")}`;
		expect(shown(html(100, 1_000))).toBe(1_000);
		expect(() => cleanHtml(html(100, 6_000))).toThrowError(refusal);
		expect(() => cleanHtml(html(400, 2_500))).toThrowError(refusal);
	});
	it("counts the colours of a layer that is too thin to matter", () => {
		const html = (stops: number): string =>
			`<style>div{background:linear-gradient(${Array(stops).fill("red").join()}) 0 0/1px 1px no-repeat}p{background:inherit}</style>${"<div>".repeat(20)}${paragraphs(1_500, () => "")}`;
		expect(shown(html(20))).toBe(1_500);
		expect(() => cleanHtml(html(400))).toThrowError(refusal);
	});
	it("reads an embedded picture like a linked one", () => {
		const media = Array.from(
			{ length: 9 },
			(_, index) => `@media (max-width:${600 - index}px){p{color:#00${index}}}`,
		).join("");
		const picture = `data:image/png;base64,${"iVBORw0KGgo".repeat(60_000)}`;
		for (const image of [`url(${picture})`, `url("${picture}")`])
			for (const css of [`background-image:${image}`, `background:#fff ${image} no-repeat`])
				expect(
					cleanHtml(`<style>${media}</style><div style='color:#fff;${css}'><p>Sample</p></div>`)
						.text,
				).toBe("Sample");
	});
});
