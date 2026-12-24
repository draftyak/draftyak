import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bundle, NATIVE_REQUIRED, parseSpec } from "../src/bundle.ts";
import { main } from "../src/cli.ts";
import { HUB_MIGRATION_FILES } from "../src/hub-migrations.ts";
import * as inventory from "../src/inventory.ts";
import { assertPilotPlugins, PILOT_PLUGIN_IDS } from "../src/pilot-plugins.ts";

const base = path.resolve(import.meta.dirname, "../.cache/pilot-bundle-input");
const output = path.join(base, "new-output");
const pilotIds = [
	"channel-gmail",
	"channel-slack",
	"ai-messages-api",
	"ai-responses-api",
	"ai-chat-completions",
];
const metadata = ["draftyak.plugin.json", "package.json"];
// Whole messages: a refusal never repeats a staged name.
const unexpected = new Error("hub plugins/ may hold only the five pilot plugins");
const incomplete = new Error(
	"each pilot plugin needs a nonempty draftyak.plugin.json and package.json",
);

const plugin = (id: string) => metadata.map((name) => `plugins/${id}/${name}`);
const pilot = pilotIds.flatMap(plugin);
const without = (id: string) => pilot.filter((file) => !file.startsWith(`plugins/${id}/`));
const record = (file: string, bytes = 1) => ({ path: file, bytes, sha256: "a".repeat(64) });

function spec(plugins: readonly string[], emptyDirectories: readonly string[] = []) {
	return {
		schemaVersion: 1 as const,
		version: "0.1.0",
		target: { platform: "linux", arch: "x64" } as const,
		hub: {
			root: path.join(base, "hub"),
			files: ["hub.mjs", "spa/index.html", ...HUB_MIGRATION_FILES, ...plugins].map((file) =>
				record(file),
			),
			emptyDirectories,
		},
		native: {
			archive: path.join(base, "native.tgz"),
			files: NATIVE_REQUIRED.map((file) => record(file)),
		},
		node: { root: path.join(base, "node") },
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
});

it("matches the ids the hub's install policy admits", () => {
	const policy = path.resolve(
		import.meta.dirname,
		"../../../apps/hub/src/plugins/installer/policy.ts",
	);
	const list = /\bBUNDLED_PLUGIN_IDS = \[([^\]]*)\]/.exec(fs.readFileSync(policy, "utf8"))?.[1];
	expect([...(list ?? "").matchAll(/"([^"]*)"/g)].map((match) => match[1])).toEqual(pilotIds);
	expect(PILOT_PLUGIN_IDS).toEqual(pilotIds);
});

describe("release bundle plugins", () => {
	it("admits the five pilot plugins beside the hub's own SQL", () => {
		const module = "plugins/channel-gmail/dist/index.mjs";
		const { hub } = parseSpec(spec([...pilot, module], ["plugins/channel-slack/assets"]), base);
		const sql = HUB_MIGRATION_FILES.filter((file) => file.startsWith("plugins/"));
		expect(sql).not.toEqual([]);
		expect(
			hub.files.map((file) => file.path).filter((file) => file.startsWith("plugins/")),
		).toEqual([...pilot, module, ...sql].sort());
		expect(hub.emptyDirectories).toEqual(["plugins/channel-slack/assets"]);
	});

	it.each(pilotIds)("refuses a bundle without %s", (id) => {
		expect(() => parseSpec(spec(without(id)), base)).toThrow(incomplete);
	});

	it.each(pilot)("refuses a missing or empty %s", (file) => {
		const rest = pilot.filter((entry) => entry !== file);
		const module = path.posix.join(path.posix.dirname(file), "index.mjs");
		expect(() => parseSpec(spec([...rest, module]), base)).toThrow(incomplete);
		const value = spec(rest);
		const files = [...value.hub.files, record(file, 0)];
		expect(() => parseSpec({ ...value, hub: { ...value.hub, files } }, base)).toThrow(incomplete);
	});

	it.each([
		["the example channel, which sends through a json-template", "channel-hello"],
		["a tool", "tool-hello"],
		["another tool", "tool-calendar-ics"],
		["a Python channel", "channel-hello-py"],
		["a longer pilot name", "channel-gmail-next"],
		["a shorter pilot name", "channel"],
	])("refuses %s (%s)", (_, id) => {
		expect(() => parseSpec(spec([...pilot, ...plugin(id)]), base)).toThrow(unexpected);
		expect(() => parseSpec(spec(pilot, [`plugins/${id}`]), base)).toThrow(unexpected);
	});

	it.each([
		"plugins/index.mjs",
		"plugins/draftyak.plugin.json",
		"plugins/registry/index.mjs",
		"plugins/registry/migrations/0001_registry.json",
	])("refuses %s outside the five folders", (file) => {
		expect(() => parseSpec(spec([...pilot, file]), base)).toThrow(unexpected);
	});

	it("refuses a file in place of a pilot plugin's folder", () => {
		const files = [...without("channel-gmail"), "plugins/channel-gmail"];
		expect(() => parseSpec(spec(files), base)).toThrow(unexpected);
	});

	it.each(pilotIds)("refuses a case variant of %s", (id) => {
		const variant = id.replace(/^[a-z]/, (letter) => letter.toUpperCase());
		expect(() => parseSpec(spec([...without(id), ...plugin(variant)]), base)).toThrow(unexpected);
		const manifest = `plugins/${id}/DraftYak.plugin.json`;
		const files = pilot.map((file) =>
			file === `plugins/${id}/draftyak.plugin.json` ? manifest : file,
		);
		expect(() => parseSpec(spec(files), base)).toThrow(incomplete);
	});

	it.each(["Plugins", "PLUGINS", "plugin\u017f"])(
		"refuses a second plugin folder spelled %s",
		(folder) => {
			const files = [...pilot, `${folder}/channel-gmail/index.mjs`].map((file) => record(file));
			expect(() => assertPilotPlugins(files)).toThrow(unexpected);
			expect(() => assertPilotPlugins(files.slice(0, -1), [folder])).toThrow(unexpected);
			expect(() => assertPilotPlugins(files.slice(0, -1))).not.toThrow();
		},
	);

	it("leaves the desktop snapshot profile to its own checks", () => {
		const { hub, ...value } = spec(["plugins/channel-hello/index.mjs"]);
		const files = hub.files
			.filter((file) => file.path !== "spa/index.html")
			.concat(["web/index.html", "native/linux-x64.node"].map((file) => record(file)));
		const snapshot = { ...value, profile: "desktop-snapshot", hub: { ...hub, files } };
		expect(parseSpec(snapshot, base).profile).toBe("desktop-snapshot");
	});

	it("refuses before any lookup, and the CLI prints only the fixed reason", async () => {
		const value = spec([...pilot, ...plugin("channel-private-name")]);
		const read = vi
			.spyOn(inventory, "regularBytes")
			.mockReturnValue(Buffer.from(JSON.stringify(value)));
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const denied = (): never => {
			throw new Error("Unexpected filesystem lookup or creation");
		};
		const lookups = [
			vi.spyOn(fs, "lstatSync").mockImplementation(denied),
			vi.spyOn(fs, "mkdtempSync").mockImplementation(denied),
		];
		syncBuiltinESMExports();
		await expect(bundle(value, output)).rejects.toThrow(unexpected);
		expect(read).not.toHaveBeenCalled();
		const specFile = path.join(base, "spec.json");
		expect(await main(["--spec", specFile, "--out", output])).toBe(1);
		expect(read).toHaveBeenCalledExactlyOnceWith(specFile);
		expect(errors).toHaveBeenCalledExactlyOnceWith(`bundle-hub: ${unexpected.message}`);
		for (const lookup of lookups) expect(lookup).not.toHaveBeenCalled();
	});
});
