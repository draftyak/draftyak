import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sources } from "./sources.ts";

/** Copies the published documents into a folder of the site that holds nothing else. */
export function prepare(repository: string, generated: string): void {
	if (lstatSync(generated, { throwIfNoEntry: false })?.isSymbolicLink())
		throw new Error("the folder for generated pages is a link");
	rmSync(generated, { recursive: true, force: true });
	for (const [source, slug] of sources) {
		const document = readFileSync(path.join(repository, source), "utf8");
		// The site shows the title above each page, so the copy leaves the heading out.
		const [heading, title] = /^\s*# +(\S.*)\n/.exec(document) ?? [];
		if (!heading || !title) throw new Error(`${source}: document needs to start with its title`);
		const page = path.join(generated, `${slug}.md`);
		mkdirSync(path.dirname(page), { recursive: true });
		const frontMatter = `---\ntitle: ${JSON.stringify(title.trim())}\nslug: ${slug}\n---\n`;
		writeFileSync(page, frontMatter + document.slice(heading.length));
	}
}
