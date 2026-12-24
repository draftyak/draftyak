import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { requiredPages } from "../../../apps/docs/src/required-pages.ts";
import { main } from "../src/docs-cli.ts";

const packageFolder = fileURLToPath(new URL("..", import.meta.url));
const usage = "usage: launch-docs <built-site> [--release]";
const unreadable = "docs: missing, linked, unreadable or invalid site; build it first";
const roots: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function site(pages: readonly string[], home = "Home"): Promise<string> {
	const root = await mkdtemp(path.join(os.tmpdir(), "draftyak-docs-cli-"));
	roots.push(root);
	await writeFile(path.join(root, "index.html"), home);
	for (const page of pages) {
		await mkdir(path.join(root, page), { recursive: true });
		await writeFile(path.join(root, page, "index.html"), "Page");
	}
	return root;
}

async function run(...args: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
	const out: string[] = [];
	const err: string[] = [];
	vi.spyOn(console, "log").mockImplementation((line) => {
		out.push(String(line));
	});
	vi.spyOn(console, "error").mockImplementation((line) => {
		err.push(String(line));
	});
	return { code: await main(args), out, err };
}

const summary = (pages: number, problems: number, missingUserPages: number): string =>
	JSON.stringify({
		pages,
		localLinks: problems,
		externalLinks: 0,
		assets: 0,
		problems,
		missingUserPages,
	});

test("names missing user pages and fails for them only in a release check", async () => {
	const [install = "", ...others] = requiredPages;
	const incomplete = await site(others);
	const report = { out: [summary(9, 0, 1)], err: [`missing user page: /${install}/`] };
	expect(await run(incomplete)).toEqual({ code: 0, ...report });
	expect(await run(incomplete, "--release")).toEqual({ code: 1, ...report });
	expect(await run(await site(requiredPages), "--release")).toEqual({
		code: 0,
		out: [summary(10, 0, 0)],
		err: [],
	});
});

test("fails for a broken link in both modes", async () => {
	const root = await site(requiredPages, '<a href="gone/">x</a>');
	const report = {
		code: 1,
		out: [summary(10, 1, 0)],
		err: ['index.html: "gone/": target is missing or its letter case differs'],
	};
	expect(await run(root)).toEqual(report);
	expect(await run(root, "--release")).toEqual(report);
});

test("accepts the separator where pnpm leaves it and refuses other arguments", async () => {
	const root = await site([]);
	expect((await run("--", root)).code).toBe(0);
	expect((await run(root, "--", "--release")).code).toBe(1);
	expect(await run(root, "--help")).toEqual({ code: 0, out: [usage], err: [] });
	for (const args of [[], [""], ["--release"], [root, "--relase"], [root, "--release", "more"]])
		expect(await run(...args)).toEqual({ code: 2, out: [], err: [usage] });
	expect(await run(path.join(root, "absent"))).toEqual({ code: 2, out: [], err: [unreadable] });
});

test("the package script checks the folder that the site is built into", async () => {
	const manifest = JSON.parse(await readFile(path.join(packageFolder, "package.json"), "utf8"));
	const [node, cli = "", folder = "", ...rest] = manifest.scripts.docs.split(" ");
	expect([node, ...rest]).toEqual(["node"]);
	expect(path.resolve(packageFolder, folder)).toBe(
		path.resolve(packageFolder, "../../apps/docs/dist"),
	);
	const result = spawnSync(process.execPath, [cli, await site([])], {
		cwd: packageFolder,
		encoding: "utf8",
	});
	expect(result.stdout).toBe(`${summary(1, 0, requiredPages.length)}\n`);
	expect(result.status).toBe(0);
});
