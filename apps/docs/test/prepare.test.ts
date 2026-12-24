import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { prepare } from "../src/prepare.ts";
import { sources } from "../src/sources.ts";

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const folders: string[] = [];

afterEach(() => {
	for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(): string {
	const name = mkdtempSync(path.join(os.tmpdir(), "draftyak-docs-prepare-"));
	folders.push(name);
	return name;
}

/** A repository with every published document, each with the same text. */
function documents(text = "# A title\n\nBody\n"): string {
	const root = folder();
	for (const source of sources.keys()) {
		mkdirSync(path.dirname(path.join(root, source)), { recursive: true });
		writeFileSync(path.join(root, source), text);
	}
	return root;
}

const generatedPages = [...sources.values()].map((slug) => `${slug}.md`).sort();
const listPages = (generated: string): string[] =>
	readdirSync(generated, { recursive: true, encoding: "utf8" })
		.filter((name) => name.endsWith(".md"))
		.map((name) => name.replaceAll(path.sep, "/"))
		.sort();

test("publishes every policy and compliance document unchanged below its title", () => {
	const generated = path.join(folder(), "generated");
	prepare(repository, generated);
	expect(listPages(generated)).toEqual(generatedPages);
	for (const [source, slug] of sources) {
		const document = readFileSync(path.join(repository, source), "utf8");
		const [, , title, , body] =
			/^(---\ntitle: (".*")\nslug: (.*)\n---\n)([\s\S]*)$/.exec(
				readFileSync(path.join(generated, `${slug}.md`), "utf8"),
			) ?? [];
		expect(`# ${JSON.parse(title ?? '""')}\n${body}`).toBe(document.trimStart());
	}
	const tracked = execFileSync("git", ["ls-files", "docs/compliance"], {
		cwd: repository,
		encoding: "utf8",
	});
	expect(tracked.split("\n").filter(Boolean)).toEqual(
		[...sources.keys()].filter((source) => source.startsWith("docs/compliance/")).sort(),
	);
});

test("takes only the first heading out of the copy", () => {
	const generated = path.join(folder(), "generated");
	prepare(documents('\n# The "title"  \n\n# Second\n\nBody\n'), generated);
	expect(readFileSync(path.join(generated, "compliance/slack.md"), "utf8")).toBe(
		'---\ntitle: "The \\"title\\""\nslug: compliance/slack\n---\n\n# Second\n\nBody\n',
	);
});

test.each(["Text\n\n# Title\n", "## Title\n", "#Title\n", "", "# \n\nText\n"])(
	"refuses a document that starts with %j",
	(text) => {
		expect(() => prepare(documents(text), path.join(folder(), "generated"))).toThrow(
			"PRIVACY.md: document needs to start with its title",
		);
	},
);

test("removes pages of an earlier build and refuses a missing document", () => {
	const generated = path.join(folder(), "generated");
	mkdirSync(path.join(generated, "compliance"), { recursive: true });
	writeFileSync(path.join(generated, "compliance/removed.md"), "old");
	const root = documents();
	prepare(root, generated);
	expect(listPages(generated)).toEqual(generatedPages);
	rmSync(path.join(root, "SECURITY.md"));
	expect(() => prepare(root, generated)).toThrow("SECURITY.md");
	expect(existsSync(path.join(generated, "security.md"))).toBe(false);
});

test("refuses a linked folder and leaves its target alone", () => {
	const target = folder();
	writeFileSync(path.join(target, "keep.md"), "kept");
	const generated = path.join(folder(), "generated");
	symlinkSync(target, generated, process.platform === "win32" ? "junction" : "dir");
	expect(() => prepare(documents(), generated)).toThrow("is a link");
	expect(readdirSync(target)).toEqual(["keep.md"]);
});
