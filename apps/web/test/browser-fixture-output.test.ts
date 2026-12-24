// @vitest-environment node
import { relative, resolve, sep } from "node:path";
import type { UserConfig } from "vite";
import { expect, it } from "vitest";
import scriptedApp from "../vite.app-e2e.config.ts";
import app from "../vite.config.ts";
import desktop from "../vite.desktop.config.ts";
import flags from "../vite.e2e.config.ts";
import firstScreen from "../vite.first-screen-e2e.config.ts";
import library from "../vite.flags.config.ts";
import inbox from "../vite.inbox-workspace-e2e.config.ts";
import virtualList from "../vite.virtual-list-e2e.config.ts";

function outputPath(config: UserConfig): string {
	return resolve(config.root ?? ".", config.build?.outDir ?? "dist");
}

const builds = {
	"the application": app,
	"the scripted application": scriptedApp,
	"the flags library": library,
	"the desktop app": desktop,
	"first screen": firstScreen,
	flags,
	inbox,
	"virtual list": virtualList,
};
const pairs = Object.entries(builds).flatMap(([first, one], index) =>
	Object.entries(builds)
		.slice(index + 1)
		.map(([second, other]) => [`${first} and ${second}`, one, other] as const),
);

it.each(pairs)("%s builds have independent cleanup directories", (_label, first, second) => {
	const firstOutput = outputPath(first);
	const secondOutput = outputPath(second);
	expect(relative(firstOutput, secondOutput).split(sep)[0]).toBe("..");
	expect(relative(secondOutput, firstOutput).split(sep)[0]).toBe("..");
});
