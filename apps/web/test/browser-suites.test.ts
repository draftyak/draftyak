// @vitest-environment node
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { UserConfig } from "vite";
import { expect, it } from "vitest";
import { suites } from "../e2e/suites.ts";

const folder = new URL("../e2e/", import.meta.url);

/** Playwright's own list of tests, as JSON. No browser starts. */
async function listTests(config: string, ...more: string[]): Promise<string> {
	const { stdout } = await promisify(execFile)(
		process.execPath,
		[
			fileURLToPath(import.meta.resolve("@playwright/test/cli")),
			"test",
			"--config",
			fileURLToPath(new URL(config, folder)),
			"--list",
			"--reporter=json",
			...more,
		],
		{
			env: { ...process.env, DRAFTYAK_E2E_BASE_URL: "http://127.0.0.1:1" },
			maxBuffer: 16 * 1_048_576,
		},
	);
	return stdout;
}

interface Listed {
	readonly suites?: readonly Listed[];
	readonly specs?: readonly {
		readonly tests: readonly { readonly projectName: string; readonly expectedStatus: string }[];
	}[];
}
/** The browser of every test that has to run and pass. */
const browsers = ({ suites = [], specs = [] }: Listed): string[] => [
	...suites.flatMap(browsers),
	...specs
		.flatMap(({ tests }) => tests)
		.filter(({ expectedStatus }) => expectedStatus === "passed")
		.map(({ projectName }) => projectName),
];

it("every suite has a name and configs of its own", () => {
	for (const field of ["name", "vite", "playwright"] as const)
		expect(new Set(suites.map((suite) => suite[field])).size, field).toBe(suites.length);
	for (const { name } of suites) expect(name).toMatch(/^[a-z][a-z-]*$/);
});

it.each(suites)("$name builds a page that starts its own script", async ({ vite, entry }) => {
	const { default: config }: { default: UserConfig } = await import(new URL(vite, folder).href);
	const root = config.root ?? fileURLToPath(new URL("../", folder));
	const page = await readFile(join(root, entry), "utf8");
	const [, script = ""] = /<script type="module" src="(\.?\/[\w./-]+)">/.exec(page) ?? [];
	expect(await readFile(join(root, script), "utf8")).not.toBe("");
});

it.each(suites)("$name has tests in both browsers", async ({ playwright }) => {
	const found = browsers(JSON.parse(await listTests(playwright)));
	expect(new Set(found)).toEqual(new Set(["chromium", "webkit"]));
});

it("a suite without tests fails", async () => {
	const { playwright } = suites[0] ?? {};
	await expect(listTests(playwright ?? "", "--grep=DYTEST no such test")).rejects.toMatchObject({
		code: 1,
	});
});
