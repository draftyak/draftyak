import { afterEach, expect, it } from "vitest";
import { moduleRefusals } from "./module-check.ts";
import type { TempRepo } from "./temp-repo.ts";

// A workspace package's runner config named .cjs, which Node reads as CommonJS and Vite bundles: in
// import syntax it may keep the shared factory.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

const KEPT =
	'import { vitestConfig } from "../vitest.shared.ts";\nexport default function config(env) {\n\tconst base = vitestConfig(env);\n\treturn { ...base, test: { ...base.test, passWithNoTests: true } };\n}\n';

it("refuses a package's runner config named .cjs in import syntax too, by either name, and passes one of another extension or outside a package", async () => {
	const configs = {
		a: "vitest.config.cjs",
		b: "vite.config.cjs",
		c: "vitest.config.mjs",
		d: "vite.config.mts",
	};
	const files: Record<string, string> = {
		"pnpm-workspace.yaml": "packages:\n  - a\n  - b\n  - c\n  - d\n",
		"vitest.shared.ts": "export const vitestConfig = () => ({ test: { fsModuleCache: false } });\n",
		"vitest.config.cjs": "module.exports = { test: { passWithNoTests: true } };\n",
	};
	for (const [name, config] of Object.entries(configs)) {
		files[`${name}/package.json`] = `{ "name": "${name}", "private": true }\n`;
		files[`${name}/${config}`] = KEPT;
	}
	expect(await moduleRefusals(repos, files)).toEqual([
		"a/vitest.config.cjs: unsupported",
		"b/vite.config.cjs: unsupported",
	]);
}, 60_000);
