import { describe, expect, it } from "vitest";
import { cleanHtml } from "../src/html.ts";

type Case = readonly [attributes: string, css: string];

const rows = (attributes: string, ...styles: string[]): Case[] =>
	styles.map((css) => [attributes, css]);

function expectText({ attributes, css }: { attributes: string; css: string }, text: string): void {
	const inline = cleanHtml(`<div ${attributes} style='${css}'>Sample</div>Keep`);
	expect(inline.text).toBe(text);
	expect(inline.removals.hidden).toBe(text === "Keep" ? 6 : 0);
	const sheet = `<style>.t{${css}}</style><div class='t' ${attributes}>Sample</div>Keep`;
	expect(cleanHtml(sheet).text).toBe(text);
}

// Chromium 156 and WebKit 27.2 agree on each case unless a comment says otherwise.
describe("substituted values that hide text", () => {
	it.each([
		...rows(
			"",
			"display:env(x,none)",
			"visibility:env(x,hidden)",
			"opacity:env(x,0)",
			"font-size:env(x,0px)",
			"font:env(x,0px) serif",
			"color:env(x,transparent)",
			"color:env(x,#fff);background:#fff",
			"height:env(x,0);overflow:hidden",
			"max-height:env(x,0px);overflow:hidden",
			"line-height:env(x,0);overflow:hidden",
			"content-visibility:env(x,hidden)",
			"transform:env(x,scale(0))",
			"clip-path:env(x,inset(50%))",
			"clip-path:env(x,url(#c))",
			"position:absolute;left:env(x,-9999px)",
			"text-indent:env(x,-9999px)",
			"--x:env(x,none);display:var(--x)",
			"font-size:attr(q px,0px)",
			"display:attr(q type(*),none)",
			"display:var(--q,none)",
			"font-size:var(--q,0px)",
		),
		// Nested and reached fallbacks.
		...rows(
			"",
			"display:env(x,env(y,none))",
			"display:env(x,var(--m,none))",
			"display:var(--m,env(x,none))",
			"display:env(x,attr(q type(*),none))",
			"--g:env(x);display:var(--g,none)",
			"--g:attr(q type(*));display:var(--g,none)",
			"--g:env(x);--h:var(--g,env(x));display:var(--h,none)",
			"display:ENV(/**/x/**/,/**/none/**/)",
			"display:env(--x,none)",
			"display:none env(x,)",
			"display:none attr(q type(*),)",
			"font:0px attr(q)",
			"font-size:0;font:14px revert-rule",
			"font-size:0;font:14px a,revert-rule",
			"font-size:0;font:env(x,14px) {a}",
		),
		// A plain window has zero insets; other browsers read the fallback.
		...rows(
			"",
			"font-size:env(safe-area-inset-top,16px)",
			"font-size:env(safe-area-inset-top,0px)",
			"height:env(safe-area-inset-top);overflow:hidden",
			"font-size:env(titlebar-area-width,0px)",
			"font-size:env(viewport-segment-width 0 0,0px)",
			"font-size:env(viewport-segment-width 0 0,16px)",
			"opacity:calc(1 - env(preferred-text-scale,0))",
			"display:env(keyboard-inset-top,none)",
			"--t:env(safe-area-max-inset-bottom,20px);height:var(--t)",
			String.raw`font-size:env(safe\2d area-inset-top,16px)`,
		),
		...rows("q='none'", "display:attr(q type(*))", "display:attr(Q type(*),block)"),
		...rows("q='none'", "display:attr(q type(<custom-ident>),block)"),
		...rows("q='none'", "display:attr(q type(none | block),block)", "display:attr(q type(none+))"),
		...rows("q='none'", "--x:attr(q type(*));display:var(--x)", "display:attr(q px,none)"),
		...rows(
			"q='0'",
			"font-size:attr(q px,16px)",
			"font:attr(q em) serif",
			"opacity:attr(q number)",
		),
		...rows("q='0'", "font-size:attr(q type(<length>),16px)", "opacity:attr(q %,1)"),
		...rows("q='calc(1px - 1px)'", "font-size:attr(q type(<length>),16px)"),
		...rows("q='white'", "color:attr(q type(<color>),black)"),
		...rows("q='5px'", "font-size:attr(q px,0px)"),
		...rows("q='calc(5)'", "font-size:attr(q px,0px)"),
		...rows("q='5'", "font-size:attr(q foo,0px)"),
		...rows("q='BLOCK'", "display:attr(q type(block),none)"),
		...rows("q='none'", "display:attr(q string,none)"),
		...rows(String.raw`q='n\6fne'`, "display:attr(q type(none | block),block)"),
		...rows("q='var(--d)'", "--d:none;display:attr(q type(*))"),
		...rows("q='env(x,none)'", "display:attr(q type(*))"),
		...rows("q='attr(r type(*))' r='none'", "display:attr(q type(*))"),
		...rows("q='attr(q type(*),inline)'", "display:attr(q type(*),none)"),
		...rows("q='var(--d)'", "--d:attr(q type(*));display:var(--d,none)"),
		...rows("", "--p:attr(q raw-string);display:var(--p,none)"),
		...rows("q='a;b'", "font-size:attr(q type(<length>),0px)"),
		...rows("", "transform:env(x,scale(0)) rotate(5deg)", "transform:rotate(5deg) scaleX(0)"),
		...rows("q='calc(0)'", "clip-path:attr(q type(<length> | none),inset(50%))"),
		// One of the two engines hides these.
		...rows("q='none'", "display:attr(q type(<transform-list>),block)"),
		...rows("q='x'", "opacity:attr(q em,attr(q,0))", "opacity:attr(q em,attr(Q em,0))"),
		...rows("q='block'", "display:attr(n|q type(*),none)"),
		...rows("q='x'", "color:attr(n|q em,attr(q,transparent))", "color:attr(q em,attr(n|q,#fff))"),
		...rows("", "--p:attr(q type(*),20px);max-height:attr(q px,var(--p,0px))"),
		...rows("q=' 0 '", "font-size:attr(q px,16px)"),
		...rows("q='0 5'", "font-size:attr(q px,16px)"),
		...rows("q='none;x'", "display:attr(q type(*),none)"),
		...rows("q='initial'", "display:attr(q type(*),none)"),
		...rows(
			"q='none'",
			"display:attr(|q type(*))",
			"display:none;display:attr(q type(<bogus>),block)",
		),
	])("removes the text under %s %s", (attributes, css) => {
		expectText({ attributes, css }, "Keep");
	});
	it.each([
		["30 nested environment fallbacks", `${"env(x,".repeat(30)}none${")".repeat(30)}`],
		["30 nested custom property fallbacks", `${"var(--q,".repeat(30)}none${")".repeat(30)}`],
		["a long environment name", `env(${"x".repeat(5_000)},none)`],
		["a long custom property name", `var(--${"x".repeat(5_000)},none)`],
	])("removes the text behind %s", (_, value) => {
		expect(cleanHtml(`<div style='display:${value}'>Sample</div>Keep`).text).toBe("Keep");
	});
	it.each([
		["color:#fff", "color:env(x)"],
		["color:#fff", "color:attr(q type(<color>))"],
		["visibility:hidden", "visibility:env(x)"],
		["font-size:0", "font-size:env(x)"],
		["font-size:0", "font:env(x) serif"],
		["font-size:0", "font-size:attr(q px)"],
		["font-size:0", "font:attr(q px,attr(q type(*),16px serif))"],
		["visibility:hidden", "visibility:attr(q type(<custom-ident>),attr(q type(*),visible))"],
	])("inherits from a parent with %s what %s leaves invalid", (parent, css) => {
		const result = cleanHtml(`<div style='${parent}'><b style='${css}'>Sample</b></div>Keep`);
		expect(result.text).toBe("Keep");
	});
});

describe("substituted values that show text", () => {
	it.each([
		...rows(
			"",
			"display:env(x,block)",
			"display:env(x)",
			"transform:env(x,scale(1)) rotate(5deg)",
			"transform:scale(2) scale3d(1,1,0)",
			"transform:env(x,none) scale(0)",
			"display:none;display:env(x)",
			"font-size:env(x,16px)",
			"font-size:0;font-size:env(x,16px)",
			"line-height:env(x,0);font:14px serif",
			"font-size:16px;font:0px revert-rule",
			"font-size:env(safe-area-inset-top 0,16px)",
			"line-height:0;font:env(x,14px) serif",
			"color:env(x,#333)",
			"color:env(x,#fff);background:env(y,#000)",
			"--g:env(x);display:var(--g,block)",
			"display:attr(q type(*),block)",
			"font-size:attr(q px,16px)",
			"font-size:env(SAFE-AREA-INSET-TOP,16px)",
			"font-size:env(safe-area-inset-foo,16px)",
		),
		// A known name with a harmless value either way.
		...rows(
			"",
			"height:calc(40px + env(safe-area-inset-bottom,0px))",
			"height:calc(40px + env(safe-area-inset-bottom))",
			"width:calc(100% - env(safe-area-inset-left) - env(safe-area-inset-right))",
			"max-width:max(320px,env(viewport-segment-width 0 0,600px))",
			"font-size:calc(env(safe-area-inset-top,20px) + 3px)",
			"color:env(safe-area-inset-top,#333)",
			"opacity:env(safe-area-inset-top,1)",
			"opacity:env(preferred-text-scale,1)",
			"--t:env(safe-area-inset-top,20px);height:calc(16px + var(--t))",
		),
		...rows("q='16'", "font-size:attr(q px,0px)", "height:attr(q em,0px)"),
		...rows("q='1'", "opacity:attr(q number,0)", "opacity:attr(q type(<number>),0)"),
		...rows(
			"q='block'",
			"display:attr(q type(*),none)",
			"display:attr(q type(<custom-ident>),none)",
		),
		...rows("q='block'", "display:attr(q type(inline | block),none)"),
		...rows("q='#333'", "color:attr(q type(<color>),transparent)"),
		...rows("q='100px'", "width:attr(q type(<length>),0px)", "width:attr(q type(*),0px)"),
		...rows("q='none'", "display:attr(q)", "display:attr(q raw-string,none)"),
		...rows("q='NONE'", "display:attr(q type(none),block)"),
		...rows("q=''", "display:attr(q type(*),none)"),
		...rows("q='0'", "opacity:attr(q type(<length>),1)", "opacity:attr(q type(<length>))"),
		...rows("q='block'", "clip-path:attr(q type(*))", "clip-path:attr(q)"),
		...rows("", "clip-path:env(x,)", "clip:env(x,)", "clip-path:env(x,none)"),
	])("keeps the text under %s %s", (attributes, css) => {
		expectText({ attributes, css }, "Sample\nKeep");
	});
	it("reads an environment value alike in every nested element", () => {
		const open = "<div style='--t:env(safe-area-inset-top,1px)'>".repeat(20);
		const result = cleanHtml(`${open}<b style='height:calc(20px - var(--t))'>Sample</b>`);
		expect(result.text.trim()).toBe("Sample");
	});
	it("reads an attribute where a custom property is declared", () => {
		const child = "<b q='none' style='display:var(--d)'>Sample</b>";
		const result = cleanHtml(`<div q='inline' style='--d:attr(q type(*))'>${child}</div>`);
		expect(result.text).toBe("Sample");
	});
});
