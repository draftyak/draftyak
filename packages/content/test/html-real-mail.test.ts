import { expect, it } from "vitest";
import { cleanHtml } from "../src/html.ts";

// Bodies as common mail programs and senders write them, with the text that a
// reader sees.
const mails: readonly (readonly [name: string, html: string, text: string])[] = [
	[
		"a Word reply with windowtext",
		`<html xmlns:o="urn:schemas-microsoft-com:office:office"><head><meta name=Generator content="Microsoft Word 15 (filtered medium)"><!--[if !mso]><style>v\\:* {behavior:url(#default#VML);}</style><![endif]--><style><!--
@font-face {font-family:Calibri; panose-1:2 15 5 2 2 2 4 3 2 4;}
p.MsoNormal, li.MsoNormal, div.MsoNormal {margin:0in; font-size:11.0pt; font-family:"Calibri",sans-serif; mso-ligatures:standardcontextual; mso-fareast-language:EN-US;}
a:link, span.MsoHyperlink {mso-style-priority:99; color:#0563C1; text-decoration:underline;}
span.EmailStyle17 {mso-style-type:personal-compose; font-family:"Calibri",sans-serif; color:windowtext;}
.MsoChpDefault {mso-style-type:export-only; font-size:10.0pt;}
@page WordSection1 {size:8.5in 11.0in; margin:1.0in 1.0in 1.0in 1.0in;}
--></style></head><body lang=EN-US link="#0563C1" vlink="#954F72" style='word-wrap:break-word'><div class=WordSection1><p class=MsoNormal><span class=EmailStyle17>Hi Dana,<o:p></o:p></span></p><p class=MsoNormal><span style='color:windowtext;background:white;mso-highlight:white'>the quote is attached.</span></p><p class=MsoNormal><span style='mso-ligatures:none;color:black;mso-themecolor:text1'>Kind regards</span></p><div style='border:none;border-top:solid #E1E1E1 1.0pt;padding:3.0pt 0in 0in 0in'><p class=MsoNormal><b><span style='mso-ligatures:none'>From:</span></b><span style='mso-ligatures:none'> Dana</span></p></div></div></body></html>`,
		"Hi Dana,\n\nthe quote is attached.\n\nKind regards\n\nFrom: Dana",
	],
	[
		"a Gmail reply with a quote",
		`<div dir="ltr"><div>Tuesday works.</div><div><span style="background-color:rgb(255,255,255);color:rgb(34,34,34);font-family:Arial,Helvetica,sans-serif;font-size:small">See you then</span><br clear="all"></div></div><br><div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">On Mon, Dec 21, 2026 at 9:14 AM Ada &lt;<a href="mailto:ada@example.com">ada@example.com</a>&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><div style="color:rgb(80,0,80)">Is Tuesday fine?</div></blockquote></div>`,
		"Tuesday works.\n\nSee you then\n\n> On Mon, Dec 21, 2026 at 9:14 AM Ada <ada@example.com > wrote:\n\n> Is Tuesday fine?",
	],
	[
		"a newsletter with a gradient hero and a preheader",
		`<body style="margin:0;background-color:#f4f4f7"><div style="display:none;font-size:1px;color:#f4f4f7;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all">Our winter issue is here</div><table width="100%" role="presentation"><tr><td align="center" style="background:#6d28d9;background-image:linear-gradient(135deg,#6d28d9 0%,#db2777 100%);padding:40px"><h1 style="margin:0;color:#ffffff">Winter issue</h1><p style="color:rgba(255,255,255,.85)">Five stories to read</p></td></tr><tr><td style="background:#ffffff"><p style="color:#51545e">The first story</p><p style="color:#b0adc5;font-size:12px">You get this mail because you signed up.</p></td></tr></table></body>`,
		"Winter issue\n\nFive stories to read\n\nThe first story\n\nYou get this mail because you signed up.",
	],
	[
		"white text on a dark table",
		`<table bgcolor="#1a1a2e" width="600" cellpadding="0"><tbody><tr><td style="padding:20px"><font color="#ffffff" face="Arial"><b>Your order has shipped</b></font></td></tr><tr><td bgcolor="#16213e"><span style="color:white">Arrives on Friday</span></td></tr><tr><td bgcolor="white"><font color="#1a1a2e">Track it</font></td></tr></tbody></table>`,
		"Your order has shipped\n\nArrives on Friday\n\nTrack it",
	],
	[
		"a hero with a background attribute",
		`<table width="100%"><tr><td background="https://cdn.example/hero.jpg" valign="middle" style="background-size:cover;background-position:center;height:300px"><!--[if gte mso 9]><v:rect fill="true" stroke="false"><v:fill type="tile" src="https://cdn.example/hero.jpg" color="#222222"/><v:textbox inset="0,0,0,0"><![endif]--><div style="color:#ffffff;font-size:32px">Two days left</div><!--[if gte mso 9]></v:textbox></v:rect><![endif]--></td></tr></table>`,
		"Two days left",
	],
	[
		"MJML output",
		`<style type="text/css">#outlook a{padding:0}body{margin:0;padding:0;-webkit-text-size-adjust:100%}table,td{border-collapse:collapse;mso-table-lspace:0pt}p{display:block;margin:13px 0}</style><!--[if lte mso 11]><style type="text/css">.mj-outlook-group-fix{width:100%!important}</style><![endif]--><style type="text/css">@media only screen and (min-width:480px){.mj-column-per-100{width:100%!important;max-width:100%}}</style><div style="background-color:#e7e7e7"><div style="background:#1f2937;background-color:#1f2937;margin:0px auto;max-width:600px"><table align="center" border="0" role="presentation" style="background:#1f2937;background-color:#1f2937;width:100%"><tbody><tr><td style="direction:ltr;font-size:0px;padding:20px 0;text-align:center"><div class="mj-column-per-100 mj-outlook-group-fix" style="font-size:0px;text-align:left;direction:ltr;display:inline-block;vertical-align:top;width:100%"><table role="presentation" width="100%"><tbody><tr><td align="left" style="font-size:0px;padding:10px 25px;word-break:break-word"><div style="font-family:Ubuntu,Helvetica,Arial,sans-serif;font-size:20px;line-height:1;text-align:left;color:#ffffff">Welcome aboard</div></td></tr><tr><td align="center" style="font-size:0px;padding:10px 25px"><table role="presentation" style="border-collapse:separate;line-height:100%"><tbody><tr><td align="center" bgcolor="#f45e43" role="presentation" style="border:none;border-radius:3px;cursor:auto;mso-padding-alt:10px 25px;background:#f45e43" valign="middle"><a href="https://shop.example/start" style="display:inline-block;background:#f45e43;color:white;font-size:13px;line-height:120%;text-transform:none;mso-padding-alt:0px;border-radius:3px" target="_blank">Start here</a></td></tr></tbody></table></td></tr></tbody></table></div></td></tr></tbody></table></div></div>`,
		"Welcome aboard\n\nStart here [link 1: shop.example]",
	],
	[
		"Tailwind classes with opacity variables",
		`<style>*,::before,::after{--tw-ring-color:rgb(59 130 246 / 0.5)}.bg-gray-900{--tw-bg-opacity:1;background-color:rgb(17 24 39 / var(--tw-bg-opacity, 1))}.text-white{--tw-text-opacity:1;color:rgb(255 255 255 / var(--tw-text-opacity, 1))}.text-white\\/80{color:rgb(255 255 255 / 0.8)}.bg-white\\/10{background-color:rgb(255 255 255 / 0.1)}.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)}</style><div class="bg-gray-900"><h2 class="text-white">Build finished</h2><p class="text-white/80">All 214 checks passed.</p><p class="bg-white/10 text-white">main at 6f915f8</p><span class="sr-only">skip to the end</span></div>`,
		"Build finished\n\nAll 214 checks passed.\n\nmain at 6f915f8",
	],
	[
		"Tailwind colours in oklch()",
		`<style>:root{--color-gray-50:oklch(98.5% .002 247.839);--color-gray-900:oklch(21% .034 264.665);--color-blue-600:oklch(54.6% .245 262.881);--color-white:#fff}.card{background-color:var(--color-gray-50);color:var(--color-gray-900)}.muted{color:color-mix(in oklab,var(--color-gray-900) 60%,transparent)}.button{background-color:var(--color-blue-600);color:var(--color-white)}.hero{background-image:linear-gradient(to right in oklab,var(--color-blue-600) 0%,var(--color-gray-900) 100%);color:var(--color-gray-50)}</style><div class="card"><div class="hero">Release 4.1</div><p>Everything new</p><p class="muted">Published today</p><p><a class="button" href="https://blog.example/4-1">Read more</a></p></div>`,
		"Release 4.1\n\nEverything new\n\nPublished today\n\nRead more [link 1: blog.example]",
	],
	[
		"a mail for light and dark mode",
		`<html><head><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><style>:root{color-scheme:light dark;supported-color-schemes:light dark}.body{background-color:#ffffff}.text{color:#1f2328}.only-dark{display:none}@media (prefers-color-scheme:dark){.body{background-color:#0d1117!important}.text{color:#f0f6fc!important}.only-light{display:none!important}.only-dark{display:block!important}}[data-ogsc] .text{color:#f0f6fc!important}</style></head><body class="body"><p class="text">Your statement is ready</p><p class="text only-light">Light logo</p><p style="color:CanvasText">Sent by Example Bank</p></body></html>`,
		"Your statement is ready\n\nLight logo\n\nSent by Example Bank",
	],
	[
		"a mail for dark mode alone",
		`<html style="color-scheme:dark"><body><p>Night build passed</p><p style="color:#8b949e">2 warnings</p><div style="background:#fff;color:#000">Open the log</div></body></html>`,
		"Night build passed\n\n2 warnings\n\nOpen the log",
	],
	[
		"an Apple Mail note",
		`<html><head><meta http-equiv="content-type" content="text/html; charset=utf-8"></head><body style="overflow-wrap: break-word; -webkit-nbsp-mode: space; line-break: after-white-space;"><div style="caret-color: rgb(0, 0, 0); color: rgb(0, 0, 0); font-variant-caps: normal; -webkit-text-stroke-width: 0px;">Lunch at one?</div><div><span style="color: rgba(0, 0, 0, 0.847);">Bring the plans</span></div><div><span style="background-color: rgb(255, 251, 0);">Room 4</span></div></body></html>`,
		"Lunch at one?\n\nBring the plans\n\nRoom 4",
	],
	[
		"links with a drawn underline and a highlight",
		`<style>a{color:inherit;text-decoration:none;background-image:linear-gradient(currentColor,currentColor);background-size:100% 1px;background-repeat:no-repeat;background-position:0 100%}mark{background:linear-gradient(transparent 60%,#ffe08a 60%)}</style><p style="color:#222">Read <a href="https://docs.example/a">the guide</a> and <mark>the notes</mark>.</p>`,
		"Read the guide [link 1: docs.example] and the notes.",
	],
	[
		"a receipt with pale small print",
		`<div style="background-color:#fafafa"><table><tr><td style="color:#111827">Total</td><td style="color:#111827">$24.00</td></tr></table><p style="color:#9ca3af">Paid with a card</p><p style="color:#c8c8c8">Example Inc, 1 Main Street</p><p style="color:#fafafa">order-id-9f2c</p><img src="https://a.example/open.gif" width="1" height="1" style="opacity:0"></div>`,
		"Total\n\n$24.00\n\nPaid with a card\n\nExample Inc, 1 Main Street",
	],
];

it.each(mails)("reads %s", (_name, html, text) => {
	expect(
		cleanHtml(html)
			.text.replace(/\n{3,}/g, "\n\n")
			.trim(),
	).toBe(text);
});
