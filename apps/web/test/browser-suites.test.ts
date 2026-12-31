// @vitest-environment node
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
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
		readonly file: string;
		readonly tests: readonly { readonly projectName: string; readonly expectedStatus: string }[];
	}[];
}
interface ListedTest {
	readonly file: string;
	readonly browser: string;
	readonly expected: string;
}
const flat = ({ suites = [], specs = [] }: Listed): ListedTest[] => [
	...suites.flatMap(flat),
	...specs.flatMap(({ file, tests }) =>
		tests.map(({ projectName, expectedStatus }) => ({
			file,
			browser: projectName,
			expected: expectedStatus,
		})),
	),
];
const lists = new Map<string, Promise<ListedTest[]>>();
function listed(config: string): Promise<ListedTest[]> {
	const known = lists.get(config) ?? listTests(config).then((text) => flat(JSON.parse(text)));
	lists.set(config, known);
	return known;
}

it("every suite has a name and configs of its own", () => {
	for (const field of ["name", "vite", "playwright"] as const)
		expect(new Set(suites.map((suite) => suite[field])).size, field).toBe(suites.length);
	for (const { name } of suites) expect(name).toMatch(/^[a-z][a-z-]*$/);
});

it.each(suites)("$name builds a page that starts its own script", async ({ vite, entry }) => {
	const { default: config }: { default: UserConfig } = await import(new URL(vite, folder).href);
	const root = config.root ?? fileURLToPath(new URL("../", folder));
	const page = await readFile(join(root, entry), "utf8");
	const [, script = ""] = /<script type="module" src="(\.{0,2}\/[\w./-]+)">/.exec(page) ?? [];
	expect(await readFile(join(root, script), "utf8")).not.toBe("");
});

it.each(suites)("$name has tests in both browsers", async ({ playwright }) => {
	const tests = await listed(playwright);
	const passing = tests.filter(({ expected }) => expected === "passed");
	expect(new Set(passing.map(({ browser }) => browser))).toEqual(new Set(["chromium", "webkit"]));
});

it("every test file of the folder runs in some suite, in both browsers", async () => {
	const files = (await readdir(folder)).filter((name) =>
		/\.(?:spec|test)\.[cm]?[jt]sx?$/.test(name),
	);
	expect(files).toContain("fixture-page.spec.ts");
	const run = new Set<string>();
	for (const { playwright } of suites)
		for (const { file, browser, expected } of await listed(playwright))
			if (expected !== "skipped") run.add(`${file} in ${browser}`);
	const all = files.flatMap((file) => [`${file} in chromium`, `${file} in webkit`]);
	expect([...run].toSorted()).toEqual(all.toSorted());
});

it("every test file runs under the guard that all pages share", async () => {
	for (const name of await readdir(folder)) {
		if (!/\.(?:spec|test)\.[cm]?[jt]sx?$/.test(name)) continue;
		const text = await readFile(new URL(name, folder), "utf8");
		const bare = /import \{([^}]*)\} from "@playwright\/test"/.exec(text)?.[1] ?? "";
		expect(bare.split(","), name).not.toContainEqual(expect.stringMatching(/^\s*test\b/));
		expect(text, name).toMatch(
			/\b(?:fixtureTest|applicationTest)\b[^;]* from "\.\/fixture-page\.ts"/,
		);
	}
});

it("only the guard's own tests reach the list of what a page did", async () => {
	const users: string[] = [];
	for (const name of await readdir(folder))
		if (/\.tsx?$/.test(name)) {
			const text = await readFile(new URL(name, folder), "utf8");
			if (text.includes("problemsForGuardTests")) users.push(name);
		}
	expect(users.toSorted()).toEqual(["fixture-page.spec.ts", "fixture-page.ts"]);
});

it("a suite without tests fails", async () => {
	const { playwright } = suites[0] ?? {};
	await expect(listTests(playwright ?? "", "--grep=DYTEST no such test")).rejects.toMatchObject({
		code: 1,
	});
});
