import {
	cpSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkStage, copyStage, recordSigned } from "../src/stage.ts";
import { hostTarget, INSTALLER_TARGETS, type InstallerTarget } from "../src/targets.ts";
import {
	type Json,
	makeStage,
	put,
	readJson,
	reseal,
	scratchFolder,
	signStage,
} from "./helpers/stage.ts";

const LINUX = hostTarget("linux", "x64");
const MAC = hostTarget("darwin", "arm64");
const scratch = scratchFolder();
const made = new Map<InstallerTarget, string>();
const signed = path.join(scratch, "signed");
let count = 0;
const next = (name: string): string => path.join(scratch, `${name}-${++count}`);

beforeAll(async () => {
	for (const target of INSTALLER_TARGETS) made.set(target, await makeStage(scratch, target));
	cpSync(made.get(LINUX) ?? "", signed, { recursive: true });
	await signStage(signed);
}, 120_000);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function copyOf(folder: string): string {
	const root = next("stage");
	cpSync(folder, root, { recursive: true });
	return root;
}
const fresh = (target: InstallerTarget = LINUX): string => copyOf(made.get(target) ?? "");

const remove = (root: string, file: string): void => rmSync(path.join(root, file));
const move = (root: string, from: string, to: string): void =>
	renameSync(path.join(root, from), path.join(root, to));
const edit = (file: string, change: (value: Json) => Json) => (root: string) =>
	put(root, file, JSON.stringify(change(readJson(root, file))));

describe("a stage", () => {
	it.each(INSTALLER_TARGETS)("from bundle-hub is accepted for $platform-$arch", (target) => {
		const stage = checkStage(fresh(target), target);
		expect(stage).toMatchObject({ version: "0.1.0", target, node: { path: target.node } });
		expect(stage.files.map((row) => row.path)).toEqual(
			expect.arrayContaining(["LICENSE.node", "bundle.json", "cli/main.mjs", "hub/hub.mjs"]),
		);
	});

	it.each<[string, (root: string) => void, string]>([
		[
			"a changed byte",
			(root) => put(root, "hub/hub.mjs", "export const hub = 'fixture-onlY';\n"),
			"inventory mismatch: hub/hub.mjs",
		],
		["an extra file", (root) => put(root, "hub/extra.mjs", ""), "missing or unexpected files"],
		["a missing file", (root) => remove(root, "cli/package.json"), "missing or unexpected files"],
		["an extra empty folder", (root) => mkdirSync(path.join(root, "hub/empty")), "not inventoried"],
		[
			"a file with a second name",
			(root) => linkSync(path.join(root, "hub/hub.mjs"), next("name")),
			"hard-link alias refused",
		],
		[
			"a linked folder",
			(root) => {
				const elsewhere = next("elsewhere");
				renameSync(path.join(root, "hub/plugins"), elsewhere);
				symlinkSync(elsewhere, path.join(root, "hub/plugins"), "junction");
			},
			"payload link refused",
		],
		["no inventory", (root) => remove(root, "inventory.json"), "not a bundle-hub stage"],
		[
			"an inventory of another version",
			edit("inventory.json", (value) => ({ ...value, schemaVersion: 2 })),
			"unsupported schemaVersion",
		],
		[
			"an unknown inventory field",
			edit("inventory.json", (value) => ({ ...value, note: "" })),
			"stage inventory: unexpected field",
		],
		[
			"an inventory field given twice",
			(root) => {
				const text = readFileSync(path.join(root, "inventory.json"), "utf8");
				put(root, "inventory.json", text.replace("{", '{"schemaVersion": 1,'));
			},
			"duplicate JSON key",
		],
		[
			"an inventory over 8 MiB",
			(root) => {
				const text = readFileSync(path.join(root, "inventory.json"), "utf8");
				put(root, "inventory.json", text.padEnd(8 * 1024 * 1024 + 1));
			},
			"Bounded file operation refused",
		],
		[
			"an inventoried empty folder, which the bundler would drop",
			(root) => {
				mkdirSync(path.join(root, "hub/empty"));
				reseal(root, ["hub/empty"]);
			},
			"empty folders",
		],
	])("with %s is refused", (_, change, message) => {
		const root = fresh();
		change(root);
		expect(() => checkStage(root, LINUX)).toThrow(message);
	});

	it.each<[string, (root: string) => void, string]>([
		[
			"for development",
			edit("bundle.json", (value) => ({ ...value, profile: "desktop-snapshot" })),
			"never installed",
		],
		[
			"for another platform",
			edit("bundle.json", (value) => ({ ...value, target: { platform: "darwin", arch: "x64" } })),
			"another system",
		],
		[
			"for another processor",
			edit("bundle.json", (value) => ({ ...value, target: { platform: "linux", arch: "arm64" } })),
			"another system",
		],
		[
			"without cli/",
			(root) => {
				edit("bundle.json", ({ cli: _, ...value }) => value)(root);
				rmSync(path.join(root, "cli"), { recursive: true });
				remove(root, "draftyak.mjs");
			},
			"no complete cli/ payload",
		],
		["without the CLI's code", (root) => remove(root, "cli/main.mjs"), "no complete cli/ payload"],
		["without the launcher", (root) => remove(root, "draftyak.mjs"), "no complete cli/ payload"],
		[
			"with the CLI's code outside cli/",
			edit("bundle.json", (value) => ({
				...value,
				cli: { entry: "draftyak.mjs", main: "hub/hub.mjs" },
			})),
			"no complete cli/ payload",
		],
		[
			"with another launcher",
			edit("bundle.json", (value) => ({
				...value,
				cli: { entry: "hub/hub.mjs", main: "cli/main.mjs" },
			})),
			"no complete cli/ payload",
		],
		["without the hub entry", (root) => remove(root, "hub/hub.mjs"), "no hub entry"],
		[
			"with another hub entry",
			edit("bundle.json", (value) => ({ ...value, hub: { entry: "cli/main.mjs" } })),
			"no hub entry",
		],
		["with an empty hub entry", (root) => put(root, "hub/hub.mjs", ""), "no hub entry"],
		[
			"with another system's native module",
			(root) =>
				move(root, "native/prebuilds/linux-x64.node", "native/prebuilds/linuxmusl-x64.node"),
			"no native module for this system",
		],
		["with another system's Node", (root) => move(root, "node", "node.exe"), "no Node"],
		[
			"with another file as its Node",
			edit("bundle.json", (value) => ({
				...value,
				node: { ...(value.node as Json), binary: "hub/hub.mjs" },
			})),
			"no Node",
		],
		["without Node's license", (root) => remove(root, "LICENSE.node"), "no Node"],
		["without bundle.json", (root) => remove(root, "bundle.json"), "no bundle.json"],
		[
			"with an unknown bundle.json field",
			edit("bundle.json", (value) => ({ ...value, python: {} })),
			"bundle.json: unexpected field",
		],
		[
			"of another layout version",
			edit("bundle.json", (value) => ({ ...value, schemaVersion: 2 })),
			"bundle.json: unsupported schemaVersion",
		],
	])("%s is refused even with a matching inventory", (_, change, message) => {
		const root = fresh();
		change(root);
		reseal(root);
		expect(() => checkStage(root, LINUX)).toThrow(message);
	});
});

describe("a stage and its signature", () => {
	it("has both release files beside the inventory, which does not describe them", () => {
		const before = checkStage(fresh(), LINUX);
		expect(before.release).toEqual([]);
		const stage = checkStage(signed, LINUX, true);
		expect(stage).toEqual({ ...before, root: signed, release: stage.release });
		expect(stage.release.map((row) => row.path)).toEqual([
			"release.manifest.json",
			"release.signature",
		]);
	});

	it.each(["release.manifest.json", "release.signature"])(
		"says who has to act while %s is missing",
		(file) => {
			const root = copyOf(signed);
			remove(root, file);
			expect(() => checkStage(root, LINUX, true)).toThrow(
				`the stage has no ${file}: the owner has to sign it first, as tools/installers/README.md explains`,
			);
			expect(() => checkStage(root, LINUX)).toThrow("signed already");
		},
	);

	it("stay together: a changed or extra file is refused after signing too", () => {
		const root = copyOf(signed);
		put(root, "hub/extra.mjs", "");
		expect(() => checkStage(root, LINUX, true)).toThrow("missing or unexpected files");
		remove(root, "hub/extra.mjs");
		put(root, "hub/hub.mjs", "changed");
		expect(() => checkStage(root, LINUX, true)).toThrow("inventory mismatch: hub/hub.mjs");
	});
});

describe("the private copy", () => {
	it.each(INSTALLER_TARGETS)("has the $platform stage's bytes in plain files", (target) => {
		const stage = checkStage(fresh(target), target);
		const copy = copyStage(stage, next("copy"));
		expect(copy).toEqual({ ...stage, root: copy.root });
		for (const file of ["inventory.json", ...copy.files.map((row) => row.path)]) {
			const [from, to] = [path.join(stage.root, file), path.join(copy.root, file)];
			const stat = lstatSync(to, { bigint: true });
			expect(readFileSync(to).equals(readFileSync(from)), file).toBe(true);
			expect([stat.isFile(), stat.nlink], file).toEqual([true, 1n]);
			expect(stat.ino, file).not.toBe(lstatSync(from, { bigint: true }).ino);
			if (process.platform === "win32") continue;
			const executable = file === target.node || file === "draftyak.mjs";
			expect(stat.mode & 0o777n, file).toBe(executable ? 0o755n : 0o644n);
		}
	});

	it("keeps the release files of a signed stage", () => {
		const stage = checkStage(signed, LINUX, true);
		const copy = copyStage(stage, next("copy"));
		expect(copy).toEqual({ ...stage, root: copy.root });
		for (const { path: file } of stage.release)
			expect(readFileSync(path.join(copy.root, file))).toEqual(
				readFileSync(path.join(signed, file)),
			);
	});

	it("is removed again when the stage changes after its check", () => {
		const stage = checkStage(fresh(), LINUX);
		put(stage.root, "hub/spa/index.html", "changed");
		const destination = next("copy");
		expect(() => copyStage(stage, destination)).toThrow("inventory mismatch: hub/spa/index.html");
		expect(existsSync(destination)).toBe(false);
	});

	it("never goes into a folder that exists", () => {
		const destination = next("copy");
		put(destination, "kept.txt", "kept");
		expect(() => copyStage(checkStage(fresh(), LINUX), destination)).toThrow("EEXIST");
		expect(readdirSync(destination)).toEqual(["kept.txt"]);
	});

	it("records the files that were signed in it, and no other change", () => {
		const signed = "native/prebuilds/darwin-arm64.node";
		const copy = copyStage(checkStage(fresh(MAC), MAC), next("copy"));
		put(copy.root, signed, "synthetic native fixture, signed");
		expect(() => checkStage(copy.root, MAC)).toThrow(`inventory mismatch: ${signed}`);
		const after = recordSigned(copy, [signed]);
		const changed = after.files.filter((row, index) => row.sha256 !== copy.files[index]?.sha256);
		expect(changed.map((row) => row.path)).toEqual([signed]);
		put(copy.root, "node", "another Node");
		expect(() => recordSigned(copy, [signed])).toThrow("inventory mismatch: node");
	});
});
