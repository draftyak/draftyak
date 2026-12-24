// @vitest-environment node
import { fileURLToPath } from "node:url";
import { build, mergeConfig } from "vite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import webConfig from "../../vite.flags.config.ts";

beforeEach(() => vi.stubEnv("NODE_ENV", "production"));
afterEach(() => vi.unstubAllEnvs());

it("ships the desktop screens, controller and platform through the browser verifier", async () => {
	// The original plugins stay active, so the build refuses Node code and other imports itself.
	const result = await build(
		mergeConfig(webConfig, {
			configFile: false,
			mode: "production",
			root: fileURLToPath(new URL("../..", import.meta.url)),
			envDir: false,
			logLevel: "silent",
			build: { write: false, emptyOutDir: false },
		}),
	);
	const outputs = (Array.isArray(result) ? result : [result]).flatMap((output) => {
		if (!("output" in output)) throw new Error("DYTEST expected a completed browser build");
		return output.output;
	});
	const entry = outputs.find((output) => output.type === "chunk" && output.isEntry);
	expect(entry?.type === "chunk" ? entry.exports : []).toEqual(
		expect.arrayContaining(["DesktopScreens", "createDesktopController", "createDesktopPlatform"]),
	);
	const styles = outputs.find((output) => output.fileName.endsWith(".css"));
	expect(styles?.type === "asset" ? String(styles.source) : "").toContain(".desktop-screens");
}, 60_000);
