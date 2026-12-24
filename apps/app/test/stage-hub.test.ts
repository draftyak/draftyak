import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type StageOptions, stageHub } from "../scripts/stage-hub.ts";

vi.mock("node:fs", async (original) => {
	const real = await original<typeof fs>();
	return { ...real, rmSync: vi.fn(real.rmSync) };
});

const fixtures = path.resolve(import.meta.dirname, "../../../tools/fetch-node/test/fixtures");
const ARCHIVES = { win32: "node-v0.0.0-win-x64.zip", linux: "node-v0.0.0-linux-x64.tar.gz" };

let folder: string;
let hub: string;
let cache: string;

beforeEach(() => {
	const root = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), "draftyak-stage-hub-"));
	[folder, hub, cache] = ["debug", "dist", "cache"].map((name) => path.join(root, name)) as [
		string,
		string,
		string,
	];
	fs.mkdirSync(folder);
	for (const [name, text] of Object.entries({
		"hub.mjs": "the hub",
		"store/migrations/core/0001_core.sql": "CREATE TABLE t (id);",
		"native/linux-x64.node": "a database module",
		"native/win32-x64.node": "another database module",
	})) {
		const file = path.join(hub, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	}
	const release = path.join(cache, "node", "0.0.0");
	fs.mkdirSync(release, { recursive: true });
	for (const name of ["SHASUMS256.txt", "SHASUMS256.txt.sig", ...Object.values(ARCHIVES)]) {
		fs.copyFileSync(path.join(fixtures, "v0.0.0", name), path.join(release, name));
	}
});
afterEach(() => {
	vi.resetAllMocks();
	fs.rmSync(path.dirname(folder), { recursive: true, force: true });
});

const stage = (platform: StageOptions["platform"] = "win32"): Promise<string> =>
	stageHub({
		folder,
		hub,
		version: "0.0.0",
		platform,
		arch: "x64",
		source: {
			cacheDir: cache,
			keysDir: path.join(fixtures, "keys"),
			download: () => Promise.reject(new Error("a download was tried")),
		},
	});
const files = (): string[] =>
	fs
		.readdirSync(folder, { recursive: true, encoding: "utf8" })
		.map((file) => file.replaceAll("\\", "/"))
		.filter((file) => fs.statSync(path.join(folder, file)).isFile())
		.sort();
const read = (file: string): string =>
	fs.readFileSync(path.join(folder, "hub-runtime", file), "utf8");

describe("the hub beside the debug app", () => {
	it.each([
		["win32", "node.exe"],
		["linux", "node"],
	] as const)("has the installers' folder and file names on %s", async (platform, node) => {
		expect(await stage(platform)).toBe(path.join(folder, "hub-runtime"));
		expect(files()).toEqual(
			[
				"LICENSE.node",
				"hub/hub.mjs",
				"hub/native/linux-x64.node",
				"hub/native/win32-x64.node",
				"hub/store/migrations/core/0001_core.sql",
				node,
			].map((file) => `hub-runtime/${file}`),
		);
		expect(read(node)).toMatch(/^fixture node/);
		expect(read("LICENSE.node")).toMatch(/^fixture licence/);
		expect(read("hub/hub.mjs")).toBe("the hub");
	});

	it("is replaced as a whole", async () => {
		await stage();
		fs.writeFileSync(path.join(folder, "hub-runtime", "hub", "old.mjs"), "from an earlier build");
		fs.writeFileSync(path.join(hub, "hub.mjs"), "a newer hub");
		await stage();
		expect(read("hub/hub.mjs")).toBe("a newer hub");
		expect(files()).not.toContain("hub-runtime/hub/old.mjs");
	});

	it("is the new one even when the earlier one can't be deleted", async () => {
		fs.mkdirSync(path.join(folder, "hub-runtime"));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		vi.mocked(fs.rmSync).mockImplementationOnce(() => {
			throw new Error("a file is in use");
		});
		expect(await stage()).toBe(path.join(folder, "hub-runtime"));
		expect(read("hub/hub.mjs")).toBe("the hub");
		expect(warn).toHaveBeenCalledExactlyOnceWith(
			expect.stringMatching(/hub-runtime\..+\.tmp\.old/),
			expect.objectContaining({ message: "a file is in use" }),
		);
	});

	it.each<[string, RegExp, () => void]>([
		[
			"a changed byte in Node's archive",
			/SHA-256 mismatch/,
			() => {
				const archive = path.join(cache, "node", "0.0.0", ARCHIVES.win32);
				const bytes = fs.readFileSync(archive);
				bytes[100] = (bytes[100] ?? 0) ^ 1;
				fs.writeFileSync(archive, bytes);
			},
		],
		[
			"a checksum list that Node's releasers did not sign",
			/signature check failed/,
			() => fs.appendFileSync(path.join(cache, "node", "0.0.0", "SHASUMS256.txt"), "\n"),
		],
		[
			"a Node that was never fetched",
			/is not cached/,
			() => fs.rmSync(path.join(cache, "node", "0.0.0", ARCHIVES.win32)),
		],
		["no hub entry", /has no hub\.mjs/, () => fs.rmSync(path.join(hub, "hub.mjs"))],
		[
			"an empty hub entry",
			/has no hub\.mjs/,
			() => fs.writeFileSync(path.join(hub, "hub.mjs"), ""),
		],
		[
			"no database module for this system",
			/has no native.win32-x64\.node/,
			() => fs.rmSync(path.join(hub, "native", "win32-x64.node")),
		],
		["no hub build", /ENOENT/, () => fs.renameSync(hub, `${hub}-moved`)],
		[
			"a link in the hub build",
			/is not a plain file/,
			() => {
				const store = path.join(hub, "store");
				fs.renameSync(store, `${hub}-store`);
				fs.symlinkSync(`${hub}-store`, store, "junction");
			},
		],
		[
			"a hub build that is a link",
			/is not a plain folder/,
			() => {
				fs.renameSync(hub, `${hub}-moved`);
				fs.symlinkSync(`${hub}-moved`, hub, "junction");
			},
		],
	])("is left as it was by %s", async (_, reason, spoil) => {
		fs.mkdirSync(path.join(folder, "hub-runtime"));
		fs.writeFileSync(path.join(folder, "hub-runtime", "earlier"), "");
		spoil();
		await expect(stage()).rejects.toThrow(reason);
		expect(fs.readdirSync(folder)).toEqual(["hub-runtime"]);
		expect(files()).toEqual(["hub-runtime/earlier"]);
	});
});
