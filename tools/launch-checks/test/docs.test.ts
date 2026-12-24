import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { checkSite } from "../src/docs.ts";

const roots: string[] = [];

async function site(files: Record<string, string>): Promise<string> {
	const root = await mkdtemp(path.join(os.tmpdir(), "draftyak-docs-"));
	roots.push(root);
	for (const [name, content] of Object.entries(files)) {
		await mkdir(path.dirname(path.join(root, name)), { recursive: true });
		await writeFile(path.join(root, name), content);
	}
	return root;
}

afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test("resolves folder routes, parent paths, queries and decoded fragments", async () => {
	const root = await site({
		"index.html":
			'<h1 id="home">Home</h1><a href="guide/#caf%C3%A9">one</a><a href="/guide?theme=dark#caf%C3%A9">two</a><a href="asset.txt">asset</a>',
		"guide/index.html":
			'<h2 id="café">Title</h2><a href="../#home">home</a><a href="/">root</a><a href="#caf%C3%A9">same</a><a name="old"></a><a href="#old">old</a>',
		"asset.txt": "data",
	});
	expect(await checkSite(root)).toEqual({
		pages: ["guide/index.html", "index.html"],
		localLinks: 7,
		externalLinks: 0,
		assets: 0,
		problems: [],
	});
});

test("reads markup the way a browser does and never opens another site", async () => {
	const root = await site({
		"index.html":
			'<link rel="canonical" href="https://offline.example/"><a href="?one=1&amp;two=2#ok">local</a><p id="ok"></p><a href="https://offline.example/unavailable">external</a><a href="mailto:help@example.invalid">mail</a><code>&lt;a href="missing"&gt;</code><!-- <a href="missing"> -->',
	});
	expect(await checkSite(root)).toEqual({
		pages: ["index.html"],
		localLinks: 1,
		externalLinks: 3,
		assets: 0,
		problems: [],
	});
});

test.each([
	["missing/", "target is missing"],
	["Guide/", "letter case differs"],
	["guide/#absent", "fragment is missing"],
	["guide/#in-template", "fragment is missing"],
	["#absent", "fragment is missing"],
	["asset.txt#unknown", "fragment is missing"],
	["../outside.html", "path leaves the site"],
	["/%2e%2e/outside.html", "path leaves the site"],
	["bad%XX", "malformed percent encoding"],
	["guide/%2Findex.html", "encoded path separator"],
	["guide/%00", "invalid decoded URL character"],
	["C:/private.html", "unsupported URL scheme"],
	["C%3A/private.html", "target is missing"],
	["//example.invalid/path", "network-path URL"],
	["javascript:alert(1)", "unsupported URL scheme"],
	["data:text/html,x", "unsupported URL scheme"],
	["https://name:secret@example.invalid", "URL credentials"],
	["https:missing", "explicit authority"],
	["https:/missing", "explicit authority"],
	["http:missing", "explicit authority"],
	["http:/missing", "explicit authority"],
	["mailto:", "empty mail address"],
	["bad\\path", "invalid URL character"],
	["two words", "invalid URL character"],
])("refuses the link %s", async (href, message) => {
	const root = await site({
		"index.html": `<a href="${href}">link</a>`,
		"guide/index.html": '<h2 id="present">Title</h2><template><p id="in-template"></p></template>',
		"asset.txt": "data",
	});
	expect((await checkSite(root)).problems).toEqual([
		expect.stringContaining(`index.html: ${JSON.stringify(href)}: `),
	]);
	expect((await checkSite(root)).problems[0]).toContain(message);
});

const loads: [string, (url: string) => string][] = [
	["script", (url) => `<script src="${url}"></script>`],
	["stylesheet", (url) => `<link rel="stylesheet" href="${url}">`],
	["alternate stylesheet", (url) => `<link rel="alternate stylesheet" href="${url}">`],
	["icon", (url) => `<link rel="shortcut icon" href="${url}">`],
	["font preload", (url) => `<link rel="preload" as="font" href="${url}">`],
	["link without a relation", (url) => `<link href="${url}">`],
	["image", (url) => `<img alt="" src="${url}">`],
	["image set", (url) => `<img alt="" srcset="/a.png 1x, ${url} 1.5x">`],
	["image set without descriptors", (url) => `<img alt="" srcset="${url}, /a.png">`],
	["video poster", (url) => `<video poster="${url}"></video>`],
	["object", (url) => `<object data="${url}"></object>`],
	["frame", (url) => `<iframe src="${url}"></iframe>`],
	["vector image", (url) => `<svg><image href="${url}"/></svg>`],
	["old vector image", (url) => `<svg><use xlink:href="${url}"/></svg>`],
	["style element", (url) => `<style>@font-face { src: url("${url}"); }</style>`],
	["style attribute", (url) => `<p style="background: url( '${url}' )">x</p>`],
	["markup for browsers without scripts", (url) => `<noscript><img src="${url}"></noscript>`],
	["template", (url) => `<template><img src="${url}"></template>`],
];

test.each(loads)("refuses an external or missing %s and accepts a local one", async (_, markup) => {
	const problems = async (url: string) =>
		(await checkSite(await site({ "index.html": markup(url), "a.png": "", "b.png": "" }))).problems;
	expect(await problems("/b.png")).toEqual([]);
	expect(await problems("/B.png")).toEqual([
		'index.html: "/B.png": target is missing or its letter case differs',
	]);
	expect(await problems("https://cdn.example/b.png")).toEqual([
		'index.html: "https://cdn.example/b.png": external asset is refused',
	]);
	expect(await problems("//cdn.example/b.png")).toEqual([
		'index.html: "//cdn.example/b.png": network-path URL is ambiguous',
	]);
	expect(await problems("data:image/png;base64,AAAA")).toEqual([]);
	expect(await problems("data:text/plain,x")).toEqual([
		'index.html: "data:text/plain,x": unsupported URL scheme',
	]);
});

test("follows style files from their own folder", async () => {
	const root = await site({
		"index.html": '<link rel="stylesheet" href="/css/site.css">',
		"css/site.css":
			'@import "more.css";\n@import url(more.css);\n@font-face { src: url(../a.woff2) format("woff2"); }\np { mask: url("data:image/svg+xml,%3Csvg xmlns=\'x\'%3E"), url(#shape); }',
		"css/more.css":
			"@import'https://cdn.example/a.css';@import url( gone.css );p{background:URL(//cdn.example/a.png)}",
		"a.woff2": "",
	});
	const report = await checkSite(root);
	expect(report.assets).toBe(9);
	expect(report.problems).toEqual([
		'css/more.css: "https://cdn.example/a.css": external asset is refused',
		'css/more.css: "gone.css": target is missing or its letter case differs',
		'css/more.css: "//cdn.example/a.png": network-path URL is ambiguous',
	]);
});

test("refuses a base URL even when its links exist", async () => {
	const root = await site({
		"index.html": '<base href="https://outside.example/"><a href="#ok">x</a><h1 id="ok">Ok</h1>',
	});
	expect((await checkSite(root)).problems).toEqual(["index.html: a base URL is refused"]);
});

test("refuses a site without pages and an oversized page", async () => {
	await expect(checkSite(await site({ "asset.css": "body {}" }))).rejects.toThrow("no HTML pages");
	const root = await site({ "index.html": "" });
	await truncate(path.join(root, "index.html"), 10 * 1024 * 1024 + 1);
	await expect(checkSite(root)).rejects.toThrow("too large");
});

test("refuses a linked folder inside the site and a linked site", async () => {
	const root = await site({
		"site/index.html": '<a href="alias/">x</a>',
		"outside/index.html": "target",
	});
	const type = process.platform === "win32" ? "junction" : "dir";
	await symlink(path.join(root, "site"), path.join(root, "linked"), type);
	await expect(checkSite(path.join(root, "linked"))).rejects.toThrow("contains a link");
	await symlink(path.join(root, "outside"), path.join(root, "site/alias"), type);
	await expect(checkSite(path.join(root, "site"))).rejects.toThrow("contains a link");
});
