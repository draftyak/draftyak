import { describe, expect, it } from "vitest";
import { cleanHtml } from "../src/html.ts";

type Pair = readonly [hidden: string, shown: string];

function expectText(css: string, shown: boolean): void {
	const text = shown ? "Sample\nKeep" : "Keep";
	const inline = cleanHtml(`<div style='${css}'>Sample</div>Keep`);
	expect(inline.text).toBe(text);
	expect(inline.removals.hidden).toBe(shown ? 0 : 6);
	const sheet = `<style>.t{${css}}</style><div class='t'>Sample</div>Keep`;
	expect(cleanHtml(sheet).text).toBe(text);
}

const nested = (outer: string, inner: string): string =>
	cleanHtml(`<div style='${outer}'><p style='${inner}'>Sample</p></div>`).text;

// White text on a dark element with these backgrounds.
const onDark = (...pairs: Pair[]): Pair[] =>
	pairs.map(([hidden, shown]) => [
		`color:#fff;background-color:#333;${hidden}`,
		`color:#fff;background-color:#333;${shown}`,
	]);

// Chromium 156 and WebKit 27.2 paint each pair alike unless a comment says otherwise.
describe("background layers", () => {
	it.each([
		"#fff none",
		"none #fff",
		"#fff no-repeat",
		"no-repeat #fff",
		"#fff url()",
		'url("") #fff',
		"scroll 0 0 #fff",
		"center/cover #fff",
		"border-box #fff",
		"none,none #fff",
		"var(--c) none;--c:#fff",
		"env(x,none) env(y,#fff)",
		"#fff!important;background-color:#333",
		"#333;background-color:#fff",
		"url(a);background:#fff",
		"#fff;background:url(a) #fff #fff",
		"#fff;background:-moz-linear-gradient(#fff,#333)",
		"#fff;background:potato",
	])("finds the colour in background:%s", (value) => {
		expectText(`color:#fff;background:${value}`, false);
		expectText(`color:#333;background:${value}`, true);
	});
	it.each<Pair>([
		// A gradient whose colours are alike, and one whose colours differ.
		...onDark(
			[
				"background-image:linear-gradient(#fff,#fff)",
				"background-image:linear-gradient(#fff,#333)",
			],
			[
				"background-image:linear-gradient(#fff 10%,#fefefe)",
				"background-image:linear-gradient(#fff 10%,#ccc)",
			],
			[
				"background-image:linear-gradient(to right,#fff,50%,#fff)",
				"background-image:linear-gradient(#fff,#fff,#eee,#333)",
			],
			[
				"background-image:radial-gradient(circle at 0 0,#fff,#fff)",
				"background-image:radial-gradient(#333,#333)",
			],
			[
				"background-image:conic-gradient(from 5deg,#fff,#fff)",
				"background-image:conic-gradient(#fff,#00f)",
			],
			[
				"background-image:repeating-linear-gradient(#fff,#fff 5px)",
				"background-image:repeating-linear-gradient(#fff,#333 5px)",
			],
			[
				"background-image:-webkit-linear-gradient(top,#fff,#fff)",
				"background-image:-webkit-linear-gradient(top,#fff,#333)",
			],
			[
				"background-image:-webkit-gradient(linear,0 0,0 100%,from(#fff),to(#fff))",
				"background-image:-webkit-gradient(linear,0 0,0 100%,from(#fff),to(#333))",
			],
			[
				"background-image:linear-gradient(rgb(255 255 255/.98),#fff)",
				"background-image:linear-gradient(rgb(255 255 255/.1),#fff)",
			],
			[
				"background-image:linear-gradient(currentcolor,currentcolor)",
				"background-image:linear-gradient(transparent,transparent)",
			],
			// The upper layer covers the lower one.
			[
				"background-image:linear-gradient(#fff,#fff),linear-gradient(#000,#000)",
				"background-image:linear-gradient(#000,#000),linear-gradient(#fff,#fff)",
			],
			["background-image:none,linear-gradient(#fff,#fff)", "background-image:none,none"],
			[
				"background-image:light-dark(linear-gradient(#fff,#fff),none)",
				"background-image:light-dark(none,linear-gradient(#fff,#fff))",
			],
		),
		[
			"color:red;background:linear-gradient(in hsl,red,red)",
			"color:red;background:linear-gradient(in hsl longer hue,red,red)",
		],
		[
			"color:#808080;background:linear-gradient(rgb(0 0 0/.5),rgb(0 0 0/.5))",
			"color:#fff;background:linear-gradient(rgb(0 0 0/.5),rgb(0 0 0/.5))",
		],
		[
			"color:#fff;background:linear-gradient(#333,#333);background-image:none",
			"color:#fff;background:linear-gradient(#333,#333);background-color:#fff",
		],
		[
			"color:#fff;background-image:linear-gradient(#333,#333);background:#fff",
			"color:#fff;background:#fff;background-image:linear-gradient(#333,#333)",
		],
	])("hides text under %s and shows it under %s", (hidden, shown) => {
		expectText(hidden, false);
		expectText(shown, true);
	});
	it.each([
		"",
		"background-repeat:no-repeat",
		"background-size:10px 10px",
		"background-size:10px;background-repeat:round",
		"background-size:10px 100%;background-repeat:repeat-x",
		"background-size:100% 10px;background-repeat:no-repeat repeat",
		"background-size:cover;background-repeat:no-repeat",
		"background-size:contain;background-repeat:no-repeat",
		"background-size:100%;background-repeat:no-repeat",
		"background-size:120% calc(50% + 50%);background-repeat:no-repeat",
		"-webkit-background-size:100% 100%;background-repeat:no-repeat",
		"background-size:100% 100%,1px 1px;background-repeat:no-repeat",
		"background-position:0 0;background-repeat:no-repeat",
		"background-position:right 100%;background-repeat:no-repeat",
		"background-position:0 60px",
		"background-clip:border-box",
		"background-clip:content-box",
	])("lets a gradient with %s cover the box", (css) => {
		const layer = `background-image:linear-gradient(#fff,#fff);${css}`;
		expectText(`color:#fff;background-color:#333;${layer}`, false);
		expectText(`color:#333;background-color:#333;${layer}`, true);
	});
	it.each([
		// An underline, borders and images without a size.
		"background-size:100% 1px;background-repeat:no-repeat",
		"background-size:100% .1em;background-repeat:no-repeat",
		"background-size:4px 100%;background-repeat:repeat-y",
		"background-size:100% 10%;background-repeat:repeat-x",
		"background-size:0 100%",
		"background-size:0;background-repeat:no-repeat",
	])("looks past a gradient with %s", (css) => {
		const layer = `background-image:linear-gradient(#fff,#fff);${css}`;
		expectText(`color:#fff;background:#333;${layer}`, true);
		expectText(`color:#333;background:#333;${layer}`, false);
	});
	it("looks past a layer that is clipped to the text", () => {
		const layers = "linear-gradient(#fff,#fff) text,linear-gradient(#fff,#fff) #333";
		expectText(`color:#fff;background:${layers}`, false);
		expectText(`color:#333;background:${layers}`, true);
		for (const clip of ["background-clip:text", "-webkit-background-clip:text"]) {
			expectText(`color:#fff;background:#333;${clip}`, false);
			expectText(`color:#333;background:#333;${clip}`, true);
			expectText(`color:#333;background:linear-gradient(#333,#333);${clip},border-box`, true);
		}
	});
	it("takes the clip from the second box and paints none in the border alone", () => {
		expectText("color:#fff;background:#333 border-box padding-box", true);
		expectText("color:#333;background:#333 border-box padding-box", false);
		expectText("color:#fff;background:#333 border-box text", false);
		expectText("color:#333;background:#333 border-box text", true);
		expectText("color:#fff;background:#333;background-clip:border-area", false);
		expectText("color:#333;background:#fff;background-clip:border-area", true);
	});
	it("chooses a shorthand's colours by the scheme", () => {
		const shorthand = "background:light-dark(#fff,#333) none";
		const image = "background:light-dark(linear-gradient(#fff,#fff),linear-gradient(#333,#333))";
		for (const css of [shorthand, image]) {
			expectText(`color-scheme:dark;color:#333;${css}`, false);
			expectText(`color-scheme:dark;color:#fff;${css}`, true);
			expectText(`color-scheme:light;color:#fff;${css}`, false);
			expectText(`color-scheme:light;color:#333;${css}`, true);
		}
	});
	it("returns to the page's scheme", () => {
		const page = (scheme: string, colors: string): string =>
			cleanHtml(
				`<meta name=color-scheme content=dark><div style="color-scheme:light"><p style="color-scheme:${scheme};background:#fff;color:light-dark(${colors})">Sample</p></div>`,
			).text;
		for (const scheme of ["normal", "initial"]) {
			expect(page(scheme, "#333,#fff")).toBe("");
			expect(page(scheme, "#fff,#333")).toBe("Sample");
		}
	});
	it("reads any number of colours that lie far apart", () => {
		const shades = Array.from({ length: 14 }, (_, index) => `rgb(0 0 0/${index * 5}%)`).join();
		const glows = Array.from(
			{ length: 7 },
			(_, index) => `radial-gradient(rgb(${index * 30} 120 255/${index + 1}5%),transparent)`,
		).join();
		const overlay = `linear-gradient(${shades}),linear-gradient(#2b5876,#4e4376,#7b4397,#dc2430,#f7b733)`;
		for (const background of [overlay, `${glows},#10131a`]) {
			expectText(`color:#fff;background:${background}`, true);
			expect(nested(`background:${background}`, "color:#fff;background:#fff")).toBe("");
		}
	});
	it("follows the colours that lie farthest apart when there are too many", () => {
		const greys = Array.from({ length: 10 }, (_, index) => `hsl(0 0% ${100 - 10 * index}%)`).join();
		const shades = Array.from({ length: 8 }, (_, index) => `rgb(255 0 0/${index}%)`).join();
		const under = `linear-gradient(to right,${shades}),linear-gradient(${greys})`;
		const veiled = (share: number): string =>
			`linear-gradient(rgb(255 255 255/${share}%) 0 0),${under}`;
		// The lower half of the box is still grey enough for white text.
		expectText(`color:#fff;background:${veiled(80)}`, true);
		expectText(`color:#fff;background:${veiled(99)}`, false);
		expectText(`color:#333;background:${veiled(99)}`, true);
	});
	it("needs the text to match both sides of a gradient that covers a part", () => {
		const part = "linear-gradient(#fff,#fff) 0 0/50% 100% no-repeat";
		expectText(`color:#fff;background:${part} #333`, true);
		expectText(`color:#333;background:${part} #333`, true);
		expectText(`color:#fff;background:${part} #fcfcfc`, false);
		expectText(`color:#fff;background:${part.replace("50%", "20px")}`, false);
		expectText(`color:#fff;background:${part},url(a)`, true);
		for (const size of ["100% 5px", "100% 11%", "5px 100%"])
			expectText(`color:#333;background:${part.replace("50% 100%", size)} #333`, true);
		// A length moves the image away from an edge.
		for (const position of ["0 60px", "-60px", "right 60px top", "calc(10px + 50%)"]) {
			const moved = `linear-gradient(#fff,#fff) no-repeat ${position}`;
			expectText(`color:#fff;background:${moved} #333`, true);
			expectText(`color:#333;background:${moved} #333`, true);
			expectText(`color:#fff;background:${moved} #fcfcfc`, false);
		}
		expectText(
			"color:#fff;background:linear-gradient(#fff,#fff) no-repeat #333;background-position:0 60px",
			true,
		);
		// Copies with even spaces between them leave next to none.
		expectText("color:#333;background:linear-gradient(#fff,#fff) space 0 0/1px 100% #333", true);
	});
	it.each([
		"url(hero.jpg) center / cover no-repeat",
		"url(hero.jpg) #fff",
		'#fff url("hero.jpg")',
		"linear-gradient(rgb(0 0 0/.5),rgb(0 0 0/.5)),url(hero.jpg)",
		'image-set("hero.jpg" 1x,"hero@2.jpg" 2x)',
		"-webkit-image-set(url(hero.jpg) 1x)",
		"-webkit-cross-fade(url(a),url(b),50%)",
		"#fff;background-image:url(hero.jpg)",
		"env(x,url(hero.jpg))",
	])("keeps text of any colour on background:%s", (value) => {
		for (const color of ["#fff", "#000", "#888"])
			expectText(`color:${color};background:${value}`, true);
		expect(nested(`background:${value}`, "color:#fff;background:#fff")).toBe("");
	});
	it("keeps the background of an inline box beside the blocks inside it", () => {
		const within = (outer: string, tag: string, css: string, box = "div"): string =>
			cleanHtml(
				`<${tag} style="${outer}"><${box} style="${css}">Sample</${box}></${tag}>`,
			).text.trim();
		for (const dark of ["background:#333", "background-image:linear-gradient(#333,#333)"])
			for (const tag of ["span", "mark", "font", "a"]) {
				expect(within(dark, tag, "color:#fff")).toBe("");
				expect(within(dark, tag, "color:#333")).toBe("Sample");
				expect(within(dark, tag, "color:#fff", "b")).toBe("Sample");
				expect(within(dark, tag, "color:#333", "b")).toBe("");
				for (const display of ["block", "inline-block", "table"]) {
					expect(within(`${dark};display:${display}`, tag, "color:#fff")).toBe("Sample");
					expect(within(`${dark};display:${display}`, tag, "color:#333")).toBe("");
				}
				expect(within(dark, tag, "color:#fff;display:block", "b")).toBe("");
				expect(within(dark, tag, "color:#fff;display:inline", "div")).toBe("Sample");
				expect(within(dark, tag, "color:#fff;display:inline-block", "div")).toBe("Sample");
			}
		expect(nested("background:#333;display:inline", "color:#fff")).toBe("");
		expect(nested("background:#333;display:contents", "color:#fff")).toBe("");
		// Text beside the block lies on the inline box.
		expect(
			cleanHtml("<span style='background:#333;color:#fff'>One<div>Two</div></span>").text.trim(),
		).toBe("One");
		// The block takes what lies beneath the inline box.
		expect(
			cleanHtml(
				"<div style='background:#333'><i style='background:#fff'><p style='color:#fff'>Sample</p></i></div>",
			).text,
		).toBe("Sample");
	});
	it("reads an image that one engine alone takes both ways", () => {
		const faded = "cross-fade(url(a),url(b),50%)";
		expectText(`color:#fff;background:#fff;background:${faded}`, false);
		expectText(`color:#fff;background:#fff;background:-webkit-${faded}`, true);
	});
	it("treats the background attribute as an image", () => {
		const cell = (attributes: string, css = ""): string =>
			cleanHtml(
				`<table><tr><td ${attributes} style="${css}"><font color=white>Sample</font></table>`,
			).text.trim();
		expect(cell("background=hero.jpg")).toBe("Sample");
		expect(cell("background=hero.jpg bgcolor=white")).toBe("Sample");
		expect(cell("background=hero.jpg", "background-color:#fff")).toBe("Sample");
		expect(cell("background=hero.jpg", "background:#fff")).toBe("");
		expect(cell("background=hero.jpg", "background-image:none")).toBe("");
		expect(cell("background=' '")).toBe("");
		expect(cell("bgcolor=white")).toBe("");
		for (const [open, close] of [
			["<table background=a><tr><td>", "</table>"],
			["<table><tbody background=a><tr><td>", "</table>"],
			["<table><tr background=a><td>", "</table>"],
			["<table><tr><th background=a>", "</table>"],
			["<body background=a>", ""],
		])
			expect(cleanHtml(`${open}<font color=white>Sample</font>${close}`).text.trim()).toBe(
				"Sample",
			);
		expect(cleanHtml("<div background=a><font color=white>Sample</font></div>").text).toBe("");
	});
	it("leaves out a background that is not painted", () => {
		const style = "background:#333;color:#fff";
		expect(nested(style, "")).toBe("Sample");
		expect(nested(`display:contents;${style}`, "")).toBe("");
		expect(nested(`visibility:hidden;${style}`, "visibility:visible")).toBe("");
		expect(nested("display:contents;opacity:0", "")).toBe("Sample");
		expect(nested("visibility:hidden;opacity:0", "visibility:visible")).toBe("");
	});
	it("inherits a background and an opacity only by their keyword", () => {
		expect(nested("background:rgb(0 0 0/.5)", "background:inherit;color:#404040")).toBe("");
		expect(nested("background:rgb(0 0 0/.5)", "color:#404040")).toBe("Sample");
		expect(nested("opacity:.2", "opacity:inherit")).toBe("");
		expect(nested("opacity:.2", "opacity:unset")).toBe("Sample");
		expect(nested("color:#fff;background:currentcolor", "color:#333;background:inherit")).toBe("");
	});
	it("removes text that a transparent fill leaves to its background", () => {
		expectText(
			"background:linear-gradient(#f00,#00f);-webkit-background-clip:text;color:transparent",
			false,
		);
		expectText(
			"background:linear-gradient(#f00,#00f);background-clip:text;-webkit-text-fill-color:transparent",
			false,
		);
	});
	it("refuses more possible pixels than it follows", () => {
		const layers = (count: number): string =>
			Array.from(
				{ length: count },
				(_, index) => `linear-gradient(rgb(0 0 ${index}/.${index + 1}) 0 0) 0 0/50% 50% no-repeat`,
			).join();
		expectText(`background:${layers(5)}`, true);
		const shades = (color: (index: number) => string): string =>
			`linear-gradient(${Array.from({ length: 9 }, (_, index) => color(index)).join()})`;
		const alike = `${shades((index) => `rgb(${2 * index} 0 0/50%)`)},${shades((index) => `rgb(0 ${2 * index} 0)`)}`;
		expect(() => cleanHtml(`<p style='background:${alike}'>Sample`)).toThrowError(
			expect.objectContaining({ code: "STRUCTURE_LIMIT" }),
		);
	});
});
