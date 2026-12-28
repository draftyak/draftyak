import { describe, expect, it } from "vitest";
import { cleanHtml } from "../src/html.ts";

const refusal = expect.objectContaining({ code: "STRUCTURE_LIMIT" });
const forms = (css: string): string[] => [
	`<div style='${css}'>Sample</div>Keep`,
	`<style>.t{${css}}</style><div class='t'>Sample</div>Keep`,
];

function expectRefusal(css: string): void {
	for (const html of forms(css)) expect(() => cleanHtml(html)).toThrowError(refusal);
}

function expectText(css: string, shown = false): void {
	for (const html of forms(css)) expect(cleanHtml(html).text).toBe(shown ? "Sample\nKeep" : "Keep");
}

const chain = (length: number, last: string): string =>
	Array.from({ length }, (_, index) =>
		index + 1 < length ? `--v${index}:var(--v${index + 1})` : `--v${index}:${last}`,
	).join(";");
const sum = (terms: number): string => `calc(0px${" + 0px".repeat(terms)})`;
const deep = (depth: number, value: string): string =>
	`${"env(x,".repeat(depth)}${value}${")".repeat(depth)}`;

describe("style values beyond the limits", () => {
	it.each([
		// 4,096 characters after substitution.
		["a long sum", `--v:${sum(700)};font-size:var(--v)`, `--v:${sum(600)};font-size:var(--v)`],
		["a long sum in a fallback", `font-size:env(x,${sum(700)})`, `font-size:env(x,${sum(600)})`],
		[
			"a long colour",
			`--v:rgb(calc(255${" + 0".repeat(1_050)}) 255 255);color:var(--v)`,
			`--v:rgb(calc(255${" + 0".repeat(900)}) 255 255);color:var(--v)`,
		],
		[
			"a value that grows",
			`--v:${sum(300)};height:calc(var(--v) + var(--v) + var(--v))`,
			`--v:${sum(300)};height:calc(var(--v) + var(--v))`,
		],
		// Eight custom properties that need each other.
		[
			"nine linked keywords",
			`${chain(9, "none")};display:var(--v0)`,
			`${chain(8, "none")};display:var(--v0)`,
		],
		[
			"nine linked numbers",
			`${chain(9, "0")};opacity:var(--v0)`,
			`${chain(8, "0")};opacity:var(--v0)`,
		],
		[
			"nine linked colours",
			`${chain(9, "#fff")};color:var(--v0)`,
			`${chain(8, "#fff")};color:var(--v0)`,
		],
		// 32 nested substitutions, of which a rule in a style sheet is one.
		["33 nested fallbacks", `display:${deep(33, "none")}`, `display:${deep(31, "none")}`],
		["33 nested colours", `color:${deep(33, "#fff")}`, `color:${deep(31, "#fff")}`],
	])("refuses %s and reads its neighbour", (_label, refused, within) => {
		expectRefusal(refused);
		expectText(within);
	});
	it("reads the end of a chain that is too long from its start", () => {
		for (const [name, shown] of [
			["--v8", true],
			["--v1", true],
		] as const)
			expectText(`${chain(9, "#333")};color:var(${name})`, shown);
		expectText(`${chain(9, "#fff")};color:var(--v8)`);
		expectRefusal(`${chain(9, "#333")};color:var(--v0)`);
		expectRefusal(`${chain(12, "#333")};color:var(--v3)`);
		expectText(`${chain(12, "#333")};color:var(--v4)`, true);
	});
	it("refuses a long attribute value only where a property uses it", () => {
		const html = (length: number, css: string): string =>
			`<div q='${sum(length)}' style='${css}'>Sample</div>Keep`;
		expect(() => cleanHtml(html(700, "font-size:attr(q type(*))"))).toThrowError(refusal);
		expect(cleanHtml(html(600, "font-size:attr(q type(*))")).text).toBe("Keep");
		expect(cleanHtml(html(700, "--q:attr(q type(*))")).text).toBe("Sample\nKeep");
	});
	it.each([
		"",
		"margin:var(--long)",
		"--short:14px;font-size:var(--short)",
		"font-family:var(--long)",
		`${chain(12, "none")};color:#333`,
		// A later declaration wins over one that uses the value.
		"display:var(--long);display:block",
		"color:var(--long);color:#333!important",
		`--f:random(1,2);color:#333`,
		"width:if(style(--a):1px;else:2px);width:100px",
		"margin:random(1px,2px)",
		"padding:--f()",
	])("reads a mail with a long custom property and %s", (css) => {
		expectText(`--long:${"x".repeat(5_000)};${css}`, true);
	});
	it("refuses only where the winning declaration needs the value", () => {
		const long = `--long:${"x".repeat(5_000)}`;
		const under = (outer: string, inner: string): string =>
			`<div style='${outer}'><p style='${inner}'>Sample</p></div>`;
		expect(cleanHtml(under(long, "color:#333")).text).toBe("Sample");
		expect(() => cleanHtml(under(long, "color:var(--long)"))).toThrowError(refusal);
		expect(() => cleanHtml(under(`${long};color:var(--long)`, "color:#333"))).toThrowError(refusal);
		// The fallback of a property that is set stays unread.
		expect(cleanHtml(under("", `--c:#333;color:var(--c,${"x".repeat(5_000)})`)).text).toBe(
			"Sample",
		);
	});
});

describe("functions that the model does not evaluate", () => {
	it.each([
		"display:if(else:none)",
		"display:if(style(--a):none;else:block)",
		"display:--f(none)",
		"visibility:if(else:hidden)",
		"content-visibility:--f()",
		"opacity:if(else:0)",
		"opacity:calc(0 * random(0,1))",
		"opacity:progress(1,0,2)",
		"opacity:calc(sibling-index() - 1)",
		"width:calc(1px * random(0,1))",
		"max-height:random(0px,1px)",
		"line-height:calc(1px * progress(1,0,2))",
		"left:calc(-1px * sibling-count())",
		"text-indent:random(--a,-9999px,0px)",
		"transform:scale(random(0,1))",
		"transform:scale(calc(sibling-index() - 1))",
		"clip-path:inset(random(0px,9px))",
		"color:if(else:#fff)",
		"color:--f()",
		"color:rgb(random(0,255) 0 0)",
		"color:rgb(0 0 0/calc(sibling-index() - 1))",
		"-webkit-text-fill-color:if(else:transparent)",
		"background:if(else:#000)",
		"background:linear-gradient(#000,--f())",
		"background-color:--f()",
		"background-size:calc(1px * sibling-index()) 1px",
		"color-scheme:if(else:dark)",
		"font-size:random(0px,1px)",
		"font:0/1 --f()",
		// The value appears only after substitution.
		"display:env(x,if(else:none))",
		"--v:--f();display:var(--v)",
		"--v:random(0,1);opacity:var(--v)",
		"--v:if(else:#fff);color:var(--v)",
		"--v:sibling-index();width:calc(1px * (var(--v) - 1))",
		// One engine alone takes these.
		"display:inherit(--v,none)",
		"display:random-item(--a,none,block)",
		"display:ident(none)",
		"opacity:inherit(--v,0)",
		"color:inherit(--v,#fff)",
		"width:calc-mix(50%,0px,1px)",
	])("refuses the winning %s", (css) => {
		expectRefusal(css);
		const property = css.replace(/^--v:[^;]*;/, "").split(":")[0] ?? "";
		const other: Record<string, string> = {
			color: "#333",
			"color-scheme": "light",
			display: "block",
			"font-size": "14px",
			font: "14px serif",
			opacity: "1",
		};
		expectText(`${css};${property}:${other[property] ?? "initial"}!important`, true);
	});
	it.each([
		// Both engines drop these as they parse them.
		"display:none;display:first-valid(block)",
		"display:none;display:toggle(block,none)",
		"display:none;display:if(else:block) {}",
		"display:none;display:potato(block)",
		"font-size:0;font-size:sibling-index()",
		"font-size:0;font-size:calc(1px * sibling-index(1))",
		"opacity:0;opacity:progress(1,0)px",
		"color:#fff;color:random(0,1)",
		"color:#fff;color:rgb(sibling-index() 0)",
	])("keeps the earlier declaration in %s", (css) => {
		expectText(css);
	});
	it("inherits where a substitution brings in a block", () => {
		const child = (color: string): string =>
			`<div style='color:#fff'><p style='--v:{};color:${color}'>Sample</p></div>`;
		expect(cleanHtml(child("var(--v) if(else:#000)")).text).toBe("");
		expect(() => cleanHtml(child("var(--w,) if(else:#000)"))).toThrowError(refusal);
	});
	it.each([
		"left:anchor(left,-9999px)",
		"width:anchor-size(width,0px)",
		"height:calc-size(auto,size * 0)",
		"mso-element:--f()",
		"mso-hide:--f()",
	])("keeps its handling of %s", (css) => {
		expectText(css, true);
	});
});
