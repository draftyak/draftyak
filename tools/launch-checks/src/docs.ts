import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { type DefaultTreeAdapterMap, parse } from "parse5";

export interface SiteCheck {
	/** Names of the HTML files, relative to the site's folder. */
	readonly pages: readonly string[];
	readonly localLinks: number;
	/** Links to other sites. They are never opened. */
	readonly externalLinks: number;
	/** Scripts, styles, fonts, images and everything else that a page loads by itself. */
	readonly assets: number;
	readonly problems: readonly string[];
}

interface Page {
	readonly ids: Set<string>;
	readonly links: string[];
	readonly assets: string[];
	base: boolean;
}

const maxFileBytes = 10 * 1024 * 1024;
const loadingAttributes = new Set(["src", "poster", "background"]);
const srcsetAttributes = new Set(["srcset", "imagesrcset"]);
// A <link> with only these relations names another page. A browser may load any other one.
const pageRelations = new Set(["alternate", "canonical"]);

function cssAssets(css: string): string[] {
	const references = /(?:url\(\s*|@import\s*(?=["']))(?:"([^"]*)"|'([^']*)'|([^\s"')]*))/gi;
	return [...css.matchAll(references)].map(
		([, double, single, bare]) => double ?? single ?? bare ?? "",
	);
}

function srcsetAssets(srcset: string): string[] {
	return srcset
		.split(/\s+/)
		.filter((part) => !/^[\d.]+[wxh],?$/.test(part))
		.map((part) => part.replace(/^,+|,+$/g, ""))
		.filter(Boolean);
}

function readPage(html: string): Page {
	const page: Page = { ids: new Set(), links: [], assets: [], base: false };
	function visit(node: DefaultTreeAdapterMap["node"], rendered: boolean): void {
		if ("tagName" in node) {
			const { tagName, attrs } = node;
			const relations = attrs.find(({ name }) => name === "rel")?.value.toLowerCase() ?? "";
			const namesPage =
				tagName === "a" ||
				tagName === "area" ||
				(tagName === "link" && relations.split(/\s+/).every((name) => pageRelations.has(name)));
			for (const { name, value } of attrs) {
				if (rendered && (name === "id" || (tagName === "a" && name === "name")))
					page.ids.add(value);
				if (name === "href" && tagName === "base") page.base = true;
				else if (name === "href") (namesPage ? page.links : page.assets).push(value);
				else if (loadingAttributes.has(name) || (tagName === "object" && name === "data"))
					page.assets.push(value);
				else if (srcsetAttributes.has(name)) page.assets.push(...srcsetAssets(value));
				else if (name === "style") page.assets.push(...cssAssets(value));
			}
			if (tagName === "style")
				for (const child of node.childNodes)
					if ("value" in child) page.assets.push(...cssAssets(child.value));
		}
		if ("content" in node) visit(node.content, false);
		if ("childNodes" in node) for (const child of node.childNodes) visit(child, rendered);
	}
	// With scripting on, the parser would hand over everything in <noscript> as one text.
	visit(parse(html, { scriptingEnabled: false }), true);
	return page;
}

function hasControl(value: string, includeSpace = false): boolean {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code < 32 || code === 127 || (includeSpace && code === 32)) return true;
	}
	return false;
}

function isExternal(href: string): boolean {
	if (hasControl(href, true) || href.includes("\\")) throw new Error("invalid URL character");
	if (href.startsWith("//")) throw new Error("network-path URL is ambiguous");
	if (!/^[a-z][a-z0-9+.-]*:/i.test(href)) return false;
	if (/^https?:/i.test(href) && !/^https?:\/\/[^/]/i.test(href))
		throw new Error("HTTP URL requires an explicit authority");
	let url: URL;
	try {
		url = new URL(href);
	} catch {
		throw new Error("invalid external URL");
	}
	if (!["https:", "http:", "mailto:"].includes(url.protocol))
		throw new Error("unsupported URL scheme");
	if (url.username || url.password) throw new Error("URL credentials are refused");
	if (url.protocol === "mailto:" && !url.pathname) throw new Error("empty mail address");
	return true;
}

function localTarget(file: string, href: string): { target: string; fragment: string } {
	const hash = href.indexOf("#");
	const beforeHash = hash < 0 ? href : href.slice(0, hash);
	const query = beforeHash.indexOf("?");
	const rawPath = query < 0 ? beforeHash : beforeHash.slice(0, query);
	if (/%2f|%5c/i.test(rawPath)) throw new Error("encoded path separator is refused");
	let decoded: string;
	let fragment: string;
	try {
		decoded = decodeURIComponent(rawPath);
		fragment = decodeURIComponent(hash < 0 ? "" : href.slice(hash + 1));
	} catch {
		throw new Error("malformed percent encoding");
	}
	if (hasControl(decoded) || hasControl(fragment)) throw new Error("invalid decoded URL character");
	if (!decoded) return { target: file, fragment };
	const segments = decoded.startsWith("/") ? [] : file.split("/").slice(0, -1);
	for (const segment of decoded.split("/")) {
		if (!segment || segment === ".") continue;
		if (segment !== "..") segments.push(segment);
		else if (segments.pop() === undefined) throw new Error("path leaves the site");
	}
	return { target: segments.join("/") + (decoded.endsWith("/") ? "/" : ""), fragment };
}

/** Lists every file without following a link, so nothing outside the folder is ever read. */
async function inventory(root: string, name = ""): Promise<string[]> {
	const info = await lstat(path.join(root, name));
	if (info.isFile()) return [name];
	if (!info.isDirectory()) throw new Error("the site contains a link or a special file");
	const files: string[] = [];
	for (const child of (await readdir(path.join(root, name))).sort())
		files.push(...(await inventory(root, name ? `${name}/${child}` : child)));
	return files;
}

/** Checks a built site offline: its links, fragments and everything its pages and styles load. */
export async function checkSite(folder: string): Promise<SiteCheck> {
	const root = path.resolve(folder);
	const files = new Set(await inventory(root));
	const pages = new Map<string, Page>();
	const styles = new Map<string, string[]>();
	for (const file of files) {
		if (!/\.(?:html|css)$/.test(file)) continue;
		const name = path.join(root, file);
		if ((await lstat(name)).size > maxFileBytes) throw new Error("a file is too large");
		const text = await readFile(name, "utf8");
		if (file.endsWith(".html")) pages.set(file, readPage(text));
		else styles.set(file, cssAssets(text));
	}
	if (pages.size === 0) throw new Error("the site has no HTML pages");

	const problems: string[] = [];
	let localLinks = 0;
	let externalLinks = 0;
	let assets = 0;
	function resolve(target: string): string {
		if (files.has(target)) return target;
		const index = `${target.replace(/\/$/, "")}/index.html`.replace(/^\//, "");
		if (!files.has(index)) throw new Error("target is missing or its letter case differs");
		return index;
	}
	function checkLink(file: string, href: string): void {
		if (isExternal(href)) {
			externalLinks++;
			return;
		}
		localLinks++;
		const { target, fragment } = localTarget(file, href);
		const page = pages.get(resolve(target));
		if (fragment && !page?.ids.has(fragment))
			throw new Error("fragment is missing from the rendered page");
	}
	function checkAsset(file: string, href: string): void {
		assets++;
		// An image or a font in the address itself needs no request and can't make one.
		if (/^data:(?:image|font)\//i.test(href)) return;
		if (isExternal(href)) throw new Error("external asset is refused");
		resolve(localTarget(file, href).target);
	}
	function check(file: string, hrefs: readonly string[], rule: typeof checkLink): void {
		for (const href of hrefs) {
			try {
				rule(file, href);
			} catch (error) {
				problems.push(`${file}: ${JSON.stringify(href)}: ${(error as Error).message}`);
			}
		}
	}
	for (const [file, page] of pages) {
		if (page.base) problems.push(`${file}: a base URL is refused`);
		check(file, page.links, checkLink);
		check(file, page.assets, checkAsset);
	}
	for (const [file, hrefs] of styles) check(file, hrefs, checkAsset);
	return { pages: [...pages.keys()], localLinks, externalLinks, assets, problems };
}
