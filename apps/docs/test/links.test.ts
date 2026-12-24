import { expect, test } from "vitest";
import { repositoryBranch, repositoryUrl, rewriteRepositoryLink } from "../src/links.ts";

const slack = "docs/compliance/slack.md";
const home = "apps/docs/src/content/docs/index.md";
const tracked = new Set([
	"LICENSE",
	"PRIVACY.md",
	"STEWARDSHIP.md",
	slack,
	"docs/adr/0001-node.md",
	"docs/a name/100%.md",
]);

test.each([
	["PRIVACY.md", "STEWARDSHIP.md", "/privacy/"],
	["../../STEWARDSHIP.md#accountability", slack, "/stewardship/#accountability"],
	["openai.md?plain=1", slack, "/compliance/openai/?plain=1"],
	["./docs/compliance/../compliance/slack.md", "PRIVACY.md", "/compliance/slack/"],
	["../../../../../PRIVACY.md", home, "/privacy/"],
	["guide/gmail.md#scopes", home, "/guide/gmail/#scopes"],
	["../index.md", "apps/docs/src/content/docs/guide/gmail.md", "/"],
	["guide/index.md", home, "/guide/"],
])("leads %s in %s to the page that shows it", (href, source, address) => {
	expect(rewriteRepositoryLink(href, source, tracked)).toBe(address);
});

test.each([
	["LICENSE", "PRIVACY.md", "blob", "LICENSE"],
	["../adr/0001-node.md#status", slack, "blob", "docs/adr/0001-node.md#status"],
	["docs/a%20name/100%25.md", "PRIVACY.md", "blob", "docs/a%20name/100%25.md"],
	["docs/adr", "PRIVACY.md", "tree", "docs/adr"],
	["docs/adr/", "PRIVACY.md", "tree", "docs/adr"],
	["../../../../../", home, "tree", ""],
])("leads %s in %s to the repository", (href, source, kind, target) => {
	expect(rewriteRepositoryLink(href, source, tracked)).toBe(
		`${repositoryUrl}/${kind}/${repositoryBranch}/${target}`,
	);
});

test.each([
	["../../absent.md", "target is missing"],
	["../../license", "letter case differs"],
	["../../docs/ad", "target is missing"],
	["../../../outside", "leaves the repository"],
	["%2e%2e/%2e%2e/%2e%2e/outside", "leaves the repository"],
	["../../..", "leaves the repository"],
	["/PRIVACY.md", "needs a relative path"],
	["//example.invalid/x", "needs a relative path"],
	["..\\outside", "needs a relative path"],
	["bad%XX", "malformed percent encoding"],
])("refuses %s and names the document", (href, problem) => {
	expect(() => rewriteRepositoryLink(href, slack, tracked)).toThrow(
		`${slack}: ${JSON.stringify(href)}: `,
	);
	expect(() => rewriteRepositoryLink(href, slack, tracked)).toThrow(problem);
});

test.each([
	"",
	"#policy",
	"?plain=1",
	"https://example.invalid/policy",
	"mailto:a@example.invalid",
])("leaves %j to the check of the built site", (href) => {
	expect(rewriteRepositoryLink(href, slack, tracked)).toBe(href);
});
