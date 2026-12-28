// @vitest-environment node
import { relative, resolve, sep } from "node:path";
import type { UserConfig } from "vite";
import { expect, it } from "vitest";
import { suites } from "../e2e/suites.ts";

async function outputPath(vite: string): Promise<string> {
	const { default: config }: { default: UserConfig } = await import(
		new URL(vite, new URL("../e2e/", import.meta.url)).href
	);
	return resolve(config.root ?? ".", config.build?.outDir ?? "dist");
}

it("every build has a folder that no other build cleans", async () => {
	const configs = [
		"../vite.flags.config.ts",
		"../vite.desktop.config.ts",
		...suites.map(({ vite }) => vite),
	];
	const outputs = await Promise.all(configs.map(outputPath));
	for (const [at, first] of outputs.entries())
		for (const second of outputs.toSpliced(at, 1))
			expect(relative(first, second).split(sep)[0], `${first} and ${second}`).toBe("..");
});
