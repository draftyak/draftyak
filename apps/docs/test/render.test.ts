import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkSite } from "@draftyak/launch-checks/docs";
import { expect, onTestFinished, test } from "vitest";
import { repositoryUrl } from "../src/links.ts";
import { markdown } from "../src/markdown.ts";

/** Renders Markdown with the site's own settings, as the given page. */
async function render(page: string, ...lines: string[]): Promise<string> {
	const renderer = await markdown.createRenderer({ syntaxHighlight: false });
	const fileURL = new URL(`../src/content/docs/${page}`, import.meta.url);
	return (await renderer.render(lines.join("\n"), { fileURL })).code;
}

test("rewrites plain, reference and raw HTML links and leaves examples and quotes alone", async () => {
	const code = await render(
		"generated/accessibility.md",
		"## Repeat",
		"## Repeat",
		'[second](#repeat-1) and "straight" quotes -- as written',
		"[inline](STEWARDSHIP.md#promises)",
		"[reference][policy]",
		"",
		"[policy]: PRIVACY.md",
		"",
		'<a href="SECURITY.md">raw</a>',
		'<a href="LICENSE">licence</a>',
		"",
		"```html",
		'<a href="missing.md">Example</a>',
		"```",
	);
	expect([...code.matchAll(/<a href="([^"]*)"/g)].map(([, href]) => href)).toEqual([
		"#repeat-1",
		"/stewardship/#promises",
		"/privacy/",
		"/security/",
		`${repositoryUrl}/blob/m11/LICENSE`,
	]);
	expect(code).toContain('and "straight" quotes -- as written');
	expect(code).toContain('&#x3C;a href="missing.md">Example');

	const site = mkdtempSync(path.join(os.tmpdir(), "draftyak-docs-render-"));
	onTestFinished(() => rmSync(site, { recursive: true, force: true }));
	const files = {
		"": code,
		privacy: "",
		security: "",
		stewardship: '<h2 id="promises">Promises</h2>',
	};
	for (const [folder, html] of Object.entries(files)) {
		mkdirSync(path.join(site, folder), { recursive: true });
		writeFileSync(path.join(site, folder, "index.html"), html);
	}
	expect(await checkSite(site)).toMatchObject({ localLinks: 4, externalLinks: 1, problems: [] });
});

test("reads links in a written page from its own place in the repository", async () => {
	expect(await render("index.md", "[Privacy](../../../../../PRIVACY.md)")).toContain(
		'href="/privacy/"',
	);
});

test("stops the build for a missing target and for a copy without a document", async () => {
	await expect(render("generated/compliance/slack.md", "[x](../../absent.md)")).rejects.toThrow(
		'docs/compliance/slack.md: "../../absent.md": target is missing or its letter case differs',
	);
	await expect(render("generated/unknown.md", "Text")).rejects.toThrow(
		"apps/docs/src/content/docs/generated/unknown.md: page has no source document",
	);
});
