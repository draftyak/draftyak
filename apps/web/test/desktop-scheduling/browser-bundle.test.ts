// @vitest-environment node
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build, mergeConfig } from "vite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import webConfig from "../../vite.flags.config.ts";

const ENTRY = fileURLToPath(
	new URL("../../src/desktop-scheduling/DesktopScheduledView.tsx", import.meta.url),
);

beforeEach(() => vi.stubEnv("NODE_ENV", "production"));
afterEach(() => vi.unstubAllEnvs());

// The production build refuses Node-only modules, which the shared schedule contracts can pull in.
it("builds the scheduled messages view for the browser", async () => {
	const result = await build(
		mergeConfig(webConfig, {
			configFile: false,
			mode: "production",
			root: fileURLToPath(new URL("../..", import.meta.url)),
			envDir: false,
			logLevel: "silent",
			build: {
				write: false,
				emptyOutDir: false,
				lib: { entry: ENTRY, formats: ["es"], fileName: "desktop-scheduled-view" },
			},
		}),
	);
	const chunks = [result].flat().flatMap((output) => {
		if (!("output" in output)) throw new Error("DYTEST expected a completed browser build");
		return output.output.filter((entry) => entry.type === "chunk");
	});
	const entry = chunks.find(
		({ isEntry, facadeModuleId }) =>
			isEntry && facadeModuleId !== null && relative(ENTRY, facadeModuleId) === "",
	);
	expect(entry?.exports).toEqual(["DesktopScheduledView"]);
	expect([...new Set(chunks.flatMap(({ imports }) => imports))].sort()).toEqual([
		"react",
		"react/compiler-runtime",
		"react/jsx-runtime",
	]);
	for (const { dynamicImports } of chunks) expect(dynamicImports).toEqual([]);
}, 60_000);
