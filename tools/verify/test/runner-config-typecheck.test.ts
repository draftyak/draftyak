import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reservedWord } from "../../../reserved-tests.ts";
import { listCheckout, listedSet, packageDirs } from "../lib/listing.ts";
import { references } from "../lib/references.ts";
import { Checkout, fold } from "../lib/safe-fs.ts";
import { workspacePackages } from "../reserved-tripwire.ts";
import { gitEnvOf, readerSpy, scrub, type TempRepo, tempRepo } from "./temp-repo.ts";

// A runner config's test.typecheck, by which Vitest runs tsc: read in package configs that keep the
// shared factory, on synthetic repositories.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

async function refused(files: Readonly<Record<string, string>>): Promise<string[]> {
	const repo = tempRepo();
	repos.push(repo);
	for (const [file, text] of Object.entries(files)) repo.write(file, text);
	repo.commit();
	const { listing } = await listCheckout(repo.dir, { env: gitEnvOf(repo) });
	if (listing === null) throw new Error("no listing");
	const spy = readerSpy(repo.dir, (rel) => reservedWord.test(rel) || path.isAbsolute(rel));
	const checkout = new Checkout(repo.dir, spy.fs);
	const listed = listedSet(listing);
	const isListed = (rel: string): boolean => listed.has(fold(rel));
	const indexed = new Set(listing.entries.map((entry) => fold(entry.path)));
	const paths = [...listing.entries.map((entry) => entry.path), ...listing.untracked].filter(
		(rel) => checkout.kindOf(rel) === "file",
	);
	const text = (rel: string): string | null => {
		const got = isListed(rel) ? checkout.readText(rel) : "unreadable";
		return got === "unreadable" ? null : got;
	};
	const found = references("refs-modules", {
		checkout,
		listed: isListed,
		tracked: (rel) => indexed.has(fold(rel)),
		files: paths,
		text,
		allowedRoots: [],
		packages: workspacePackages(packageDirs(checkout, listing).dirs, text),
	});
	expect(spy.refused).toEqual([]);
	return found.refused.map(({ rel, kind }) => scrub(`${rel}: ${kind}`)).toSorted();
}

// Packages, each with a runner config that keeps the shared factory, which turns the module cache
// off, and sets test.typecheck to `settings`; `before` is written above the config.
function packages(
	rows: Readonly<Record<string, readonly [settings: string, before?: string]>>,
): Record<string, string> {
	const names = Object.keys(rows);
	return {
		"pnpm-workspace.yaml": `packages:\n${names.map((name) => `  - ${name}\n`).join("")}`,
		"vitest.shared.ts": "export const vitestConfig = () => ({ test: { fsModuleCache: false } });\n",
		...Object.fromEntries(
			Object.entries(rows).flatMap(([name, [settings, before = ""]]) => [
				[`${name}/package.json`, `{ "name": "${name}", "private": true }\n`],
				[
					`${name}/vitest.config.ts`,
					`import { vitestConfig } from "../vitest.shared.ts";\n${before}export default function config(env) {\n\tconst base = vitestConfig(env);\n\treturn { ...base, test: { ...base.test, typecheck: ${settings} } };\n}\n`,
				],
			]),
		),
	};
}

const unsupported = (...names: string[]): string[] =>
	names.map((name) => `${name}/vitest.config.ts: unsupported`).toSorted();

describe("a runner config's typecheck settings", () => {
	it("refuses typecheck's tsconfig, build, only on its own and enabled with no tsconfig, and holds its other keys", async () => {
		const files = packages({
			a: ['{ tsconfig: "./cfg.json" }'],
			b: ["{ build: true }"],
			c: ["{ only: true }"],
			d: ["{ enabled: true }"],
			e: ['{ include: ["test/**/*.test-d.ts"], exclude: [], ignoreSourceErrors: true }'],
		});
		expect(await refused(files)).toEqual(unsupported("a", "b", "c", "d"));
	});

	it("refuses those keys by a string, a computed string, a shorthand and an accessor, and a typecheck whose object it can't read: a name, a class's instance, a spread or a prototype", async () => {
		const files = packages({
			a: ['{ "tsconfig": "./cfg.json" }'],
			b: ['{ ["build"]: true }'],
			c: ["{ only }", "const only = true;\n"],
			d: ["{ get enabled() {\n\t\treturn true;\n\t} }"],
			e: ["settings", "const settings = { include: [] };\n"],
			f: ["new Settings()", "class Settings {\n\tignoreSourceErrors = true;\n}\n"],
			g: ["{ ...settings }", "const settings = { include: [] };\n"],
			h: ["{ __proto__: { enabled: true } }"],
			i: ["{}"],
		});
		expect(await refused(files)).toEqual(unsupported("a", "b", "c", "d", "e", "f", "g", "h"));
	});

	it("refuses a member set by one of those names, or a prototype set, in any module a config loads, whose object may be typecheck's", async () => {
		const tuned = (body: string): string =>
			`export function tune(settings: Record<string, unknown>): void {\n\t${body}\n}\n`;
		const files = {
			...packages({
				a: ["{}", 'import "./tune.ts";\n'],
				b: ["{}", 'import "./tune.ts";\n'],
				c: ["{}", 'import "./tune.ts";\n'],
				d: ["{}", 'import "./tune.ts";\n'],
				e: ["{}", 'import "./tune.ts";\n'],
			}),
			"a/tune.ts": tuned('settings.tsconfig = "./cfg.json";'),
			"b/tune.ts": tuned('settings["enabled"] = true;'),
			"c/tune.ts": tuned("Object.setPrototypeOf(settings, { only: true });"),
			"d/tune.ts": tuned("settings.__proto__ = { build: true };"),
			"e/tune.ts": tuned(
				'if (settings.typecheck) settings.typecheck.exclude = ["x"];\n\tsettings.coverage = { enabled: false };',
			),
		};
		// A member set of __proto__ refuses the module too, as any module's.
		expect(await refused(files)).toEqual(
			[...unsupported("a", "b", "c", "d"), "d/tune.ts: unsupported"].toSorted(),
		);
	});
});
