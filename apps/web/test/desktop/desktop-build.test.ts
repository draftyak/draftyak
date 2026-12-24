// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type InlineConfig, mergeConfig } from "vite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import desktopConfig from "../../vite.desktop.config.ts";

const NATIVE_CONFIG = fileURLToPath(
	new URL("../../../app/src-tauri/tauri.conf.json", import.meta.url),
);
// The page's own build reads the desktop app's file. A test names the file it reads instead.
const replaced = vi.hoisted(() => new Map<unknown, string>());
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: (file: string) => actual.lstat(replaced.get(file) ?? file),
		open: (file: string, flags: string) => actual.open(replaced.get(file) ?? file, flags),
	};
});
let directory: string;

beforeEach(async () => {
	vi.stubEnv("NODE_ENV", "production");
	directory = await mkdtemp(join(tmpdir(), "draftyak-app-build-"));
});
afterEach(async () => {
	replaced.clear();
	vi.unstubAllEnvs();
	await rm(directory, { recursive: true, force: true });
});

function config(): InlineConfig {
	return mergeConfig(desktopConfig, {
		configFile: false,
		mode: "production",
		logLevel: "silent",
		build: { write: false, emptyOutDir: false },
	});
}

it("builds the page for the desktop app under its content policy", async () => {
	const result = await build(config());
	const outputs = [result].flat().flatMap((output) => {
		if (!("output" in output)) throw new Error("DYTEST expected a completed browser build");
		return output.output;
	});
	const entry = outputs.find((output) => output.type === "chunk" && output.isEntry);
	expect(entry?.type === "chunk" ? entry.code : "").toContain("shell_select_mode");
	const page = outputs.find((output) => output.fileName === "index.html");
	const html = page?.type === "asset" ? String(page.source) : "";
	expect(html).toContain(`src="./${entry?.fileName}"`);
	expect(html).not.toMatch(/https?:/);
}, 60_000);

it("refuses the build once the desktop app declares a wider content policy", async () => {
	const native = JSON.parse(await readFile(NATIVE_CONFIG, "utf8"));
	native.app.security.csp["script-src"].push("'unsafe-eval'");
	const changed = join(directory, "tauri.conf.json");
	await writeFile(changed, JSON.stringify(native));
	replaced.set(NATIVE_CONFIG, changed);
	await expect(build(config()).then(() => undefined)).rejects.toThrow(
		"Invalid application build output",
	);
}, 60_000);
