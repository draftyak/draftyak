import { describe, expect, it } from "vitest";
import { cleanHtml } from "../src/html.ts";

type Pair = readonly [hidden: string, shown: string];

const refusal = expect.objectContaining({ code: "STRUCTURE_LIMIT" });

function expectText(css: string, shown: boolean): void {
	const text = shown ? "Sample\nKeep" : "Keep";
	const inline = cleanHtml(`<div style='${css}'>Sample</div>Keep`);
	expect(inline.text).toBe(text);
	expect(inline.removals.hidden).toBe(shown ? 0 : 6);
	const sheet = `<style>.t{${css}}</style><div class='t'>Sample</div>Keep`;
	expect(cleanHtml(sheet).text).toBe(text);
}

function expectRefusal(css: string): void {
	expect(() => cleanHtml(`<div style='${css}'>Sample</div>`)).toThrowError(refusal);
	const sheet = `<style>.t{${css}}</style><div class='t'>Sample</div>`;
	expect(() => cleanHtml(sheet)).toThrowError(refusal);
}

// Two colours for text on white, of which the first cannot be told from it.
const onWhite = (...pairs: Pair[]): Pair[] =>
	pairs.map(([hidden, shown]) => [`color:${hidden}`, `color:${shown}`]);

// Chromium 156 and WebKit 27.2 paint each pair alike unless a comment says otherwise.
describe("text colours", () => {
	it.each<Pair>([
		...onWhite(
			["#f1f1f1", "#e5e5e5"],
			["#f1f1f1ff", "#e5e5e5ff"],
			["rgb(241,241,241)", "rgb(229,229,229)"],
			["rgb(95% 95% 95%)", "rgb(89% 89% 89%)"],
			["rgb(300 280 255)", "rgb(300 280 -20)"],
			["rgb(calc(200 + 50) max(250,1) 250)", "rgb(calc(200 - 50) min(250,1) 250)"],
			["hsl(none none 95%)", "hsl(none none 89%)"],
			["hsl(0,0%,95%)", "hsl(0,0%,89%)"],
			["hsl(.5turn 100% 99%)", "hsl(.5turn 100% 90%)"],
			["hwb(0 95% 5%)", "hwb(0 89% 11%)"],
			["lab(95 0 0)", "lab(90 0 0)"],
			["lch(95 0 none)", "lch(95 40 90)"],
			["oklab(.96 0 0)", "oklab(.92 0 0)"],
			["oklch(96% 0 0)", "oklch(92% 0 0)"],
			["color(srgb .95 .95 .95)", "color(srgb .89 .89 .89)"],
			["color(display-p3 .95 .95 .95)", "color(display-p3 .89 .89 .89)"],
			["color(xyz .9 .95 1.03)", "color(xyz .7 .74 .8)"],
			["color-mix(in srgb,#fff 95%,#000)", "color-mix(in srgb,#fff 88%,#000)"],
			["color-mix(in oklch,white,white)", "color-mix(in oklch,white,blue)"],
			["light-dark(#fff,#000)", "light-dark(#000,#fff)"],
			["rgb(from #fff r g b)", "rgb(from #fff calc(r - 60) g b)"],
			["oklch(from #fff l c h)", "oklch(from #fff calc(l * .8) c h)"],
			["contrast-color(#000)", "contrast-color(#fff)"],
			["window", "windowtext"],
			["Canvas", "CanvasText"],
			["infobackground", "infotext"],
			["#fff!important;color:#000", "#000!important;color:#fff"],
			["inherit;background:#000", "inherit;background:#fff"],
		),
		["color:#0000f0;background:#00f", "color:#0000c0;background:#00f"],
		["color:#111;background:#000", "color:#333;background:#000"],
		[
			"color:white;background:oklch(98.5% .002 247.839)",
			"color:white;background:oklch(60% .2 250)",
		],
		[
			"color:#123;background:currentcolor",
			"color:#123;background:currentcolor;color:#fff;background:#123",
		],
		[
			"color:#246;background:color-mix(in srgb,currentcolor 97%,#000)",
			"color:#246;background:color-mix(in srgb,currentcolor 40%,#fff)",
		],
		["color:#000;-webkit-text-fill-color:#fff", "color:#fff;-webkit-text-fill-color:#000"],
		[
			"color:#fff;-webkit-text-fill-color:currentcolor",
			"color:#000;-webkit-text-fill-color:currentcolor",
		],
		["color:buttonface;background:buttonface", "color:buttonface;background:buttonborder"],
	])("hides text under %s and shows it under %s", (hidden, shown) => {
		expectText(hidden, false);
		expectText(shown, true);
	});
	it.each([
		["color:canvastext;background:#fff", "color:canvas;background:#fff"],
		["color:light-dark(#000,#fff);background:#fff", "color:light-dark(#000,#fff);background:#000"],
		["color:linktext;background:#9e9eff", "color:linktext;background:#00e"],
		["color:captiontext;background:white", "color:captiontext;background:black"],
	])("reads %s and %s in a dark colour scheme", (hidden, shown) => {
		for (const scheme of ["dark", "only dark", "DARK foo"]) {
			expectText(`color-scheme:${scheme};${hidden}`, false);
			expectText(`color-scheme:${scheme};${shown}`, true);
		}
		for (const scheme of ["light dark", "normal", "light"])
			expectText(`color-scheme:${scheme};${hidden}`, true);
	});
	it.each([
		// The first declaration stays where both engines drop the second.
		"color:rgb(0,0 0)",
		"color:rgb(0 0)",
		"color:hsl(0 0% 0%,1)",
		"color:hsl(0% 0% 0%)",
		"color:hsl(calc(0deg + 0%) 0% 0%)",
		"color:lab(0,0,0)",
		"color:color(srgb-hdr 0 0 0)",
		"color:color-mix(in foo,#000,#000)",
		"color:color-mix(in srgb longer hue,#000,#000)",
		"color:color-mix(in srgb,#000 -1%,#000)",
		"color:light-dark(#000)",
		"color:rgb(from #000 r g)",
		"color:rgb(from potato r g b)",
		"color:contrast-color(#fff #fff)",
		"color:alpha(#fff / 1)",
		"color:#0000g",
		"color:#00000",
		"color:url(#000)",
		"color:device-cmyk(0 0 0 1)",
		"-webkit-text-fill-color:rgb(0,0 0)",
		// One engine alone takes these.
		"color:color-mix(in srgb,#000)",
		"color:color-mix(in srgb,#000,#000,#000)",
	])("keeps an earlier colour that %s does not replace", (css) => {
		const [property = ""] = css.split(":");
		expectText(`${property}:#fff;${css}`, false);
		expectText(`${property}:#fff;${property}:#000`, true);
	});
	it("reads a colour that one engine alone takes both ways", () => {
		// WebKit mixes a single colour, and Chromium drops the declaration.
		expectText("color:#000;color:color-mix(in srgb,#fff)", false);
		const child = (color: string): string =>
			cleanHtml(`<div style='color:#fff'><p style='--c:${color};color:var(--c)'>Sample</p></div>`)
				.text;
		expect(child("color-mix(in srgb,#000)")).toBe("");
		expect(child("color-mix(in srgb,#000,#000)")).toBe("Sample");
	});
	it.each([
		["color:color-mix(in srgb,rgb(none 0 0),red)", "color:color-mix(in srgb,rgb(0 0 0),red)"],
		["color:rgb(from graytext r g b)", "color:rgb(from windowtext r g b)"],
		["color:color-mix(in srgb,buttonface,red)", "color:color-mix(in srgb,canvastext,red)"],
		["color:contrast-color(buttonface)", "color:contrast-color(canvas)"],
		["background:contrast-color(buttonface)", "background:contrast-color(canvastext)"],
		["color:lch(from #888 50 40 h)", "color:lch(from #888 l c h)"],
		["color:rgb(calc(1em / 1px) 0 0)", "color:rgb(calc(1in / 1px) 0 0)"],
	])("refuses %s, which it cannot compute, and reads %s", (refused, shown) => {
		expectRefusal(refused);
		expectText(shown, true);
	});
	it("follows the scheme of the page", () => {
		const page = (content: string, css: string): string =>
			cleanHtml(`<meta name='color-scheme' content='${content}'><div style='${css}'>Sample</div>`)
				.text;
		expect(page("dark", "background:#fff")).toBe("");
		expect(page("light dark", "background:#fff")).toBe("Sample");
		expect(page("dark", "background:#000")).toBe("Sample");
		expect(page("dark", "color:light-dark(#000,#fff);background:#fff")).toBe("");
		// A scheme that both engines ignore, before one that they take.
		expect(
			cleanHtml(
				"<meta name=color-scheme content='dark,light'><meta name=Color-Scheme content=dark><p style='background:#fff'>Sample",
			).text,
		).toBe("");
		expect(
			cleanHtml("<style>:root{color-scheme:dark}</style><p style='background:#fff'>Sample").text,
		).toBe("");
		expect(
			cleanHtml("<style>body{color-scheme:dark}</style><p style='background:#fff'>Sample").text,
		).toBe("Sample");
	});
	it("fixes a colour where it is declared", () => {
		const nested = (outer: string, inner: string): string =>
			cleanHtml(`<div style='${outer}'><p style='${inner}'>Sample</p></div>`).text;
		expect(nested("color:light-dark(#000,#fff)", "color-scheme:dark;background:#fff")).toBe(
			"Sample",
		);
		expect(
			nested("color-scheme:dark;color:light-dark(#000,#fff)", "color-scheme:light;background:#fff"),
		).toBe("");
		expect(nested("color:color-mix(in srgb,currentcolor,#fff 90%);background:#fff", "")).toBe(
			"Sample",
		);
		expect(nested("color:#fff;-webkit-text-fill-color:currentcolor", "color:#000")).toBe("Sample");
		const fill = "-webkit-text-fill-color";
		expect(
			nested(
				`color-scheme:dark;${fill}:light-dark(#000,#fff)`,
				"color-scheme:light;background:#fff",
			),
		).toBe("");
		expect(nested(`${fill}:#000`, `${fill}:initial;color:#fff`)).toBe("");
		expect(nested(`${fill}:#000`, `${fill}:unset;color:#fff`)).toBe("Sample");
		expect(
			nested(
				"color:#000;-webkit-text-fill-color:color-mix(in srgb,currentcolor,#000)",
				"color:#fff",
			),
		).toBe("Sample");
	});
	it("gives a link and a mark their own colours", () => {
		expect(
			cleanHtml("<div style='color:#fff'><a href='https://a.example'>Sample</a></div>").text,
		).toBe("Sample [link 1: a.example]");
		expect(
			cleanHtml("<div style='background:#00e'><a href='https://a.example'>Sample</a></div>").text,
		).toBe("");
		expect(
			cleanHtml(
				"<div style='background:#9e9eff;color-scheme:dark'><a href='https://a.example'>Sample</a></div>",
			).text,
		).toBe("");
		expect(cleanHtml("<div style='color:#fff'><mark>Sample</mark></div>").text).toBe("Sample");
		expect(cleanHtml("<mark style='color:#ff0'>Sample</mark>").text).toBe("");
	});
});

describe("transparency", () => {
	it.each([
		["color:rgb(0 0 0/.05)", "color:rgb(0 0 0/.2)"],
		["color:rgba(0,0,0,.05)", "color:rgba(0,0,0,.2)"],
		["color:#0000000c", "color:#00000033"],
		[
			"color:color-mix(in srgb,#000 5%,transparent)",
			"color:color-mix(in srgb,#000 20%,transparent)",
		],
		["color:alpha(from #000/5%)", "color:alpha(from #000/20%)"],
		["color:rgb(from #000 r g b/.05)", "color:rgb(from #000 r g b/.2)"],
		["opacity:.05", "opacity:.2"],
		["opacity:5%", "opacity:20%"],
		["opacity:calc(.1/2)", "opacity:calc(.1*2)"],
		["color:rgb(0 0 0/.25);opacity:.2", "color:rgb(0 0 0/.5);opacity:.4"],
		["color:#fff;background:rgb(0 0 0/.04)", "color:#fff;background:rgb(0 0 0/.4)"],
		["color:#888;background:rgb(0 0 0/.47)", "color:#888;background:rgb(0 0 0/.1)"],
		["color:rgb(255 0 0/.05);background:url(a)", "color:rgb(255 0 0/.2);background:url(a)"],
		["-webkit-text-fill-color:rgb(0 0 0/.05)", "-webkit-text-fill-color:rgb(0 0 0/.2)"],
		// The group fades the text and its background together.
		["background:#888;opacity:.1", "background:#888;opacity:.5"],
	])("hides text under %s and shows it under %s", (hidden, shown) => {
		expectText(hidden, false);
		expectText(shown, true);
	});
	it.each([
		["opacity:.2", "opacity:.2", "opacity:.5"],
		["opacity:.1", "color:rgb(0 0 0/.4)", "color:#000"],
		["background:rgb(0 0 0/.5)", "color:#808080", "color:#fff"],
		[
			"background:rgb(0 0 0/.5)",
			"background:rgb(0 0 0/.5);color:#404040",
			"background:rgb(0 0 0/.5);color:#808080",
		],
		["background:#000;opacity:.5", "color:#000;background:rgb(0 0 0/.9)", "color:#fff"],
		[
			"background:url(a)",
			"background:#fff;color:#fff",
			"background:rgb(255 255 255/.9);color:#fff",
		],
		["opacity:.05", "opacity:1", ""],
	])("under a parent with %s hides text with %s", (parent, hidden, shown) => {
		const nested = (css: string): string =>
			cleanHtml(`<div style='${parent}'><p style='${css}'>Sample</p></div>`).text;
		expect(nested(hidden)).toBe("");
		if (shown) expect(nested(shown)).toBe("Sample");
	});
	it("counts an opacity that it cannot compute as 1", () => {
		expectText("opacity:var(--missing)", true);
		expectText("opacity:calc(1em / 1px)", true);
		expectText("opacity:calc(0 * 1em / 1px)", false);
	});
});
