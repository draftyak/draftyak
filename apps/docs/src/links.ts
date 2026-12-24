import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sources } from "./sources.ts";

interface HtmlNode {
	readonly type: string;
	readonly tagName?: string;
	readonly properties?: Record<string, unknown>;
	readonly children?: readonly HtmlNode[];
}

export const repositoryUrl = "https://github.com/draftyak/draftyak";
/** Links to files that the site doesn't publish lead to this branch. */
export const repositoryBranch = "m11";

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const pages = "apps/docs/src/content/docs/";

/** Turns a relative link between repository files into an address on the site or in the repository. */
export function rewriteRepositoryLink(
	href: string,
	source: string,
	tracked: ReadonlySet<string>,
): string {
	// Other sites and the page's own headings; the check of the built site covers both.
	if (/^(?:$|[?#]|[a-z][a-z0-9+.-]*:)/i.test(href)) return href;
	const refuse = (problem: string): Error =>
		new Error(`${source}: ${JSON.stringify(href)}: ${problem}`);
	if (href.startsWith("/") || href.includes("\\")) throw refuse("link needs a relative path");
	const file = /^[^?#]*/.exec(href)?.[0] ?? "";
	const suffix = href.slice(file.length);
	let target: string;
	try {
		target = path.posix.join(path.posix.dirname(source), decodeURIComponent(file));
	} catch {
		throw refuse("malformed percent encoding");
	}
	target = target.replace(/\/$/, "");
	if (target === ".." || target.startsWith("../")) throw refuse("link leaves the repository");
	const published = sources.get(target);
	if (published) return `/${published}/${suffix}`;
	if (target.startsWith(pages) && target.endsWith(".md")) {
		const route = target.slice(pages.length, -".md".length).replace(/(?:^|\/)index$/, "");
		return `/${route && `${route}/`}${suffix}`;
	}
	const isFile = tracked.has(target);
	if (!isFile && target !== "." && ![...tracked].some((name) => name.startsWith(`${target}/`)))
		throw refuse("target is missing or its letter case differs");
	const address = target === "." ? "" : target.split("/").map(encodeURIComponent).join("/");
	return `${repositoryUrl}/${isFile ? "blob" : "tree"}/${repositoryBranch}/${address}${suffix}`;
}

/** The repository file that a page of the site shows. */
function pageSource(filename: string): string {
	const file = path.relative(repository, filename).split(path.sep).join("/");
	const generated = `${pages}generated/`;
	if (!file.startsWith(generated)) return file;
	for (const [source, slug] of sources) if (file === `${generated}${slug}.md`) return source;
	throw new Error(`${file}: page has no source document`);
}

/** Rewrites every rendered link, including reference links and raw HTML. */
export function rehypeRepositoryLinks(): (tree: HtmlNode, file: { history: string[] }) => void {
	const tracked = new Set(
		execFileSync("git", ["ls-files", "-z"], { cwd: repository, encoding: "utf8" })
			.split("\0")
			.filter(Boolean),
	);
	return (tree, { history: [filename] }) => {
		if (!filename) throw new Error("the Markdown processor named no source file");
		const source = pageSource(filename);
		function visit({ tagName, properties, children }: HtmlNode): void {
			if (tagName === "a" && typeof properties?.href === "string")
				properties.href = rewriteRepositoryLink(properties.href, source, tracked);
			for (const child of children ?? []) visit(child);
		}
		visit(tree);
	};
}
