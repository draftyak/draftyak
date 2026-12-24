// @vitest-environment node
import { relative, resolve, sep } from "node:path";
import type { UserConfig } from "vite";
import { expect, it } from "vitest";
import flags from "../vite.e2e.config.ts";
import inbox from "../vite.inbox-workspace-e2e.config.ts";
import virtualList from "../vite.virtual-list-e2e.config.ts";

function outputPath(config: UserConfig): string {
	return resolve(config.root ?? ".", config.build?.outDir ?? "dist");
}

it.each([
	["flags and inbox", flags, inbox],
	["flags and virtual list", flags, virtualList],
	["inbox and virtual list", inbox, virtualList],
] as const)("%s builds have independent cleanup directories", (_label, first, second) => {
	const firstOutput = outputPath(first);
	const secondOutput = outputPath(second);
	expect(relative(firstOutput, secondOutput).split(sep)[0]).toBe("..");
	expect(relative(secondOutput, firstOutput).split(sep)[0]).toBe("..");
});
