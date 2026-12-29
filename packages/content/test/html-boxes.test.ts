import { describe, expect, it } from "vitest";
import { cleanHtml } from "../src/html.ts";

const text = (html: string): string => cleanHtml(html).text.trim();

// White or dark text in an inner box, inside an outer box on a white page. The
// outer box is dark, and the inner one has no background of its own.
function sample(outer: string, inner: string, color: string, tags = ["span", "span"]): string {
	const [first, second] = tags;
	return `<${first} style="background:#333;color:${color};${outer}"><${second} style="${inner}">Sample</${second}></${first}>`;
}

// The expected texts are those that Chromium 156 and WebKit 27.2 show, except
// where the place of a box or the matching rules are uncertain.
describe("the background behind a box", () => {
	it.each([
		"display:inline",
		"display:inline flow",
		"display:initial",
		"display:unset",
		"display:contents",
		"display:inline-block",
		"display:inline-block;height:20px",
		"display:inline flow-root",
		"display:flow-root inline",
		"display:inline-flex",
		"display:-webkit-inline-flex",
		"display:-webkit-inline-box",
		"display:inline-grid",
		"display:inline-table",
		// An inline box puts an inline table around these.
		"display:table-cell",
		"display:table-row",
		"display:table-row-group",
		"display:block;position:relative;display:inline-block",
		"display:var(--none)",
		"display:block;display:var(--none,potato)",
	])("is that of an inline box around it with %s", (inner) => {
		for (const outer of ["", "display:inline", "position:relative", "float:none"]) {
			expect(text(sample(outer, inner, "#fff"))).toBe("Sample");
			expect(text(sample(outer, inner, "#333"))).toBe("");
		}
		const inline = /:inline(?: flow)?$|initial|unset|contents|var/.test(inner);
		expect(text(sample("", inner, "#fff").replace("Sample", "<p>Sample</p>"))).toBe(
			inline ? "" : "Sample",
		);
	});
	it.each([
		"display:block",
		"display:flow",
		"display:flow-root",
		"display:flex",
		"display:grid",
		"display:table",
		"display:list-item",
		"display:-webkit-box",
		"display:-webkit-flex",
		"float:left",
		"float:right",
		"float:inline-start",
		"float:left;display:inline-block",
		"float:left;display:table-cell",
		"float:var(--side);--side:right",
	])("is that of the block around an inline box with %s", (inner) => {
		for (const outer of ["", "display:inline", "position:relative", "float:none"]) {
			expect(text(sample(outer, inner, "#fff"))).toBe("");
			expect(text(sample(outer, inner, "#333"))).toBe("Sample");
		}
	});
	it.each([
		"float:left",
		"float:right",
		"float:inline-end",
		"position:absolute",
		"position:absolute;top:5px;left:5px",
		"position:fixed",
		"position:fixed;top:0;left:0",
		"display:inline;float:left",
		"display:inline;position:absolute",
		"display:block",
		"display:inline-block",
		"display:table-cell",
		"display:-webkit-inline-box",
	])("is its own background with %s, also behind the blocks inside", (outer) => {
		for (const inner of ["display:block", "display:flex", "display:inline", "float:left"]) {
			if (inner === "float:left" && !/float|absolute|fixed|inline|cell/.test(outer)) continue;
			expect(text(sample(outer, inner, "#fff", ["a", "b"]))).toBe("Sample");
			expect(text(sample(outer, inner, "#333", ["a", "b"]))).toBe("");
		}
		expect(text(sample(outer, "", "#fff", ["font", "h1"]))).toBe("Sample");
		expect(text(sample(outer, "", "#333", ["font", "h1"]))).toBe("");
	});
	it.each(["flex", "inline-flex", "-webkit-flex", "grid", "inline-grid"])(
		"is that of an item in a box with display:%s",
		(display) => {
			const item = (color: string, css = "", around = "Sample"): string =>
				`<div style="display:${display}">${around.replace("Sample", `<a style="${css};background:#333;color:${color}"><div>Sample</div></a>`)}</div>`;
			for (const css of ["", "display:inline", "float:left", "display:table-cell"]) {
				expect(text(item("#fff", css))).toBe("Sample");
				expect(text(item("#333", css))).toBe("");
			}
			const through = '<b style="display:contents">Sample</b>';
			expect(text(item("#fff", "", through))).toBe("Sample");
			expect(text(item("#333", "", through))).toBe("");
			// Only the outermost boxes are items.
			const within = "<span>Sample</span>";
			expect(text(item("#fff", "", within))).toBe("");
			expect(text(item("#333", "", within))).toBe("Sample");
		},
	);
	it("leaves the boxes in an old flex box inline", () => {
		const box = (color: string): string =>
			`<div style="display:-webkit-box"><a style="background:#333;color:${color}"><div>Sample</div></a></div>`;
		expect(text(box("#fff"))).toBe("");
		expect(text(box("#333"))).toBe("Sample");
	});
	it("follows an inherited display", () => {
		const inherited = (display: string, color: string): string =>
			`<div style="display:${display}"><a style="display:inherit;background:#333;color:${color}"><div>Sample</div></a></div>`;
		for (const display of ["block", "inline-block", "table-cell", "flex"]) {
			expect(text(inherited(display, "#fff"))).toBe("Sample");
			expect(text(inherited(display, "#333"))).toBe("");
		}
		expect(text(inherited("inline", "#fff"))).toBe("");
		expect(text(inherited("inline", "#333"))).toBe("Sample");
	});
	it("may be either one where the style rules leave a box open", () => {
		const styled = (rules: string, color: string, box = "span"): string =>
			`<style>.x{background:#333}${rules}</style><${box}><a class="x" style="color:${color}"><p>Sample</p></a></${box}>`;
		for (const rule of [
			".y{float:left}",
			"a{position:absolute}",
			"@media(max-width:600px){.y{float:left}}",
			"a:not(.y){display:inline-block}",
			"a:not(.y){float:left}",
			"a:not(.y){position:fixed;color:red}",
			"div:not(.y){display:flex}",
		])
			expect(text(styled(rule, "#fff", "div")), rule).toBe("Sample");
		for (const rule of ["", "a:not(.y){color:red}", "a:not(.y){margin:0}", ".y{margin:0}"])
			expect(text(styled(rule, "#fff")), rule).toBe("");
		// A rule that may not match takes no box and no background away.
		const box = '<p class="x" style="color:#fff">Sample</p>';
		expect(text(`<style>.x{background:#333}.x:not(.y){display:contents}</style>${box}`)).toBe(
			"Sample",
		);
		expect(text(`<style>.x{background:#333;display:contents}</style>${box}`)).toBe("");
		// A rule that sets the background as well is followed.
		expect(text(styled(".x{float:left}", "#333").replace("}.x{", ";"))).toBe("");
		expect(text(styled(".y{float:left}", "#333"))).toBe("Sample");
	});
	it("takes nothing from the limits for a rule that only places boxes", () => {
		const rules = (count: number, css: string): string => `.y{${css}}`.repeat(count);
		const html = (style: string): string => `<style>${style}</style><p class="y">Sample</p>`;
		const many = rules(128, "color:#333") + rules(500, "float:left") + rules(500, "position:fixed");
		expect(text(html(many))).toBe("Sample");
		expect(() => text(html(rules(129, "float:left;color:#333")))).toThrow();
		expect(text(html(".y:lang(en){float:left}".repeat(50)))).toBe("Sample");
		const placed = rules(10, "color:#333;float:left;position:relative");
		const repeated = rules(1, `color:#333;${"float:left;".repeat(30)}`);
		const lines = '<p class="y">A'.repeat(2_000);
		expect(text(html(placed) + lines)).toMatch(/^Sample(?:\s+A){2000}$/);
		expect(() => text(html(repeated) + lines)).toThrow();
	});
	it.each([
		"position:absolute",
		"position:absolute;top:0;left:0",
		"position:fixed",
		"position:fixed;top:0;left:0",
		"position:absolute;display:inline-block",
		"position:var(--place);--place:absolute",
	])("may be either one with %s", (inner) => {
		// Such a box can lie beside the inline box or on it.
		for (const color of ["#fff", "#333"]) expect(text(sample("", inner, color))).toBe("Sample");
		expect(text(sample("background:#fcfcfc", inner, "#fff"))).toBe("");
		expect(text(sample("background:url(a)", inner, "#fff"))).toBe("Sample");
		const block = '<div style="background:#333;color:#333">Beside it <b>Sample</b></div>';
		if (!/top/.test(inner)) expect(text(block.replace("<b>", `<b style="${inner}">`))).toBe("");
	});
	it("puts the parts of an inline table on the box around them", () => {
		const table = (css: string): string => `<table style="${css}"><tr><td>Sample</td></tr></table>`;
		expect(text(table("display:inline;background:#333;color:#fff"))).toBe("Sample");
		expect(text(table("display:inline;background:#333;color:#333"))).toBe("");
		for (const [css, shown] of [
			["", "#333"],
			["display:inline-table", "#fff"],
			["display:inline", "#fff"],
		] as const)
			for (const color of ["#fff", "#333"])
				expect(text(`<a style="background:#333;color:${color}">${table(css)}</a>`)).toBe(
					color === shown ? "Sample" : "",
				);
	});
	// Both backgrounds count for a caption, which lies beside that of its table.
	it.each([
		["", "Sample"],
		["display:inline-table", "Sample"],
		["display:table;float:left", "Sample"],
		["display:block", ""],
		["display:flex", ""],
	])("reads the caption of a table with %j", (css, dark) => {
		const table = (color: string): string =>
			`<table style="background:#333;color:${color};${css}"><caption>Sample</caption><tr><td>Cell</td></tr></table>`;
		expect(text(table("#333"))).toBe(dark);
		expect(text(table("#fff"))).toBe("Sample\n\nCell");
		expect(text(`<div style="background:#333;overflow:auto">${table("#333")}</div>`)).toBe("");
	});
	it("reads the caption of a table of any elements", () => {
		const table = (caption: string): string =>
			`<div style="display:table;background:#333;color:#333">${caption}<p>Cell</p></div>`;
		const caption = '<div style="display:table-caption">Sample</div>';
		expect(text(table(caption))).toBe("Sample");
		expect(text(table(`<b style="display:contents">${caption}</b>`))).toBe("Sample");
		const own = '<div style="display:table-caption;background:#333">Sample</div>';
		expect(text(table(own))).toBe("");
		expect(text(table(own.replace("Sample", '<b style="display:inherit">Sample</b>')))).toBe("");
	});
	it("knows a box that is inline-block by default", () => {
		expect(text(sample("", "", "#fff", ["marquee", "div"]))).toBe("Sample");
		expect(text(sample("", "", "#333", ["marquee", "div"]))).toBe("");
	});
	it("drops a display that no engine takes", () => {
		for (const value of ["run-in", "-ms-flexbox", "-ms-grid", "-moz-box", "-moz-inline-stack"]) {
			expect(text(`<p style="display:none;display:${value}">Sample</p>`)).toBe("");
			expect(text(sample(`display:inline-block;display:${value}`, "display:block", "#fff"))).toBe(
				"Sample",
			);
		}
	});
	it("keeps the box of a button in a line of text", () => {
		const button = (css: string): string =>
			`<div>Hello <a href="https://a.example/" style="background-color:#0a66c2;color:#fff;${css}"><span style="display:inline-block;padding:8px"><div>Sample</div></span></a></div>`;
		for (const css of ["", "float:right", "display:inline-block"])
			expect(text(button(css))).toBe("Hello\nSample\n[link 1: a.example]");
	});
});
