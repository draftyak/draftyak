import { cpSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkApp, nestedNativeFiles, signNested } from "../src/sign-macos.ts";
import { checkStage, copyStage, type Stage } from "../src/stage.ts";
import { hostTarget } from "../src/targets.ts";
import { makeStage, put, reseal, scratchFolder, signStage } from "./helpers/stage.ts";

const MAC = hostTarget("darwin", "arm64");
const machO = (magic: string): Buffer =>
	Buffer.concat([Buffer.from(magic, "hex"), Buffer.from("synthetic Mach-O fixture")]);
const scratch = scratchFolder();
const nested = ["hub/plugins/channel-gmail/helper", "native/prebuilds/darwin-arm64.node"];
let stage: Stage;
let signed: Stage;
let count = 0;

beforeAll(async () => {
	const root = await makeStage(scratch, MAC);
	put(root, "node", machO("cffaedfe"));
	put(root, "hub/plugins/channel-gmail/helper", machO("cafebabe"));
	put(root, "native/prebuilds/darwin-arm64.node", machO("cffaedfe"));
	reseal(root);
	stage = checkStage(root, MAC);
	const release = copyStage(stage, path.join(scratch, "release"));
	await signStage(release.root);
	signed = checkStage(release.root, MAC, true);
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("signing a stage for macOS", () => {
	it("finds native files by content and leaves Node out", () => {
		expect(nestedNativeFiles(stage)).toEqual(nested);
	});

	it("signs the nested files of the copy, then records their new bytes", async () => {
		const copy = copyStage(stage, path.join(scratch, "copy"));
		const log: string[] = [];
		const after = await signNested(copy, async (args) => {
			log.push(args.join(" "));
			const file = args.at(-1) ?? "";
			put(path.dirname(file), path.basename(file), machO("cffaedff"));
		});
		const sign = "--force --sign - --timestamp=none";
		expect(log).toEqual(nested.map((file) => `${sign} ${path.join(copy.root, file)}`));
		const changed = after.files.filter((row, index) => row.sha256 !== stage.files[index]?.sha256);
		expect(changed.map((row) => row.path)).toEqual(nested);
		expect(checkStage(copy.root, MAC)).toEqual(after);
		expect(readFileSync(path.join(copy.root, "node"))).toEqual(machO("cffaedfe"));
	});

	it("stops at the first file that codesign refuses", async () => {
		const copy = copyStage(stage, path.join(scratch, "stopped"));
		let calls = 0;
		const failing = async () => {
			calls++;
			throw new Error("codesign failed");
		};
		await expect(signNested(copy, failing)).rejects.toThrow("codesign failed");
		expect(calls).toBe(1);
	});
});

describe("the app that the bundler made", () => {
	function bundled(change: (packaged: string) => void = () => {}) {
		const app = path.join(scratch, `case-${++count}`, "DraftYak.app");
		const packaged = path.join(app, "Contents", "Resources", "hub-runtime");
		cpSync(signed.root, packaged, { recursive: true });
		change(packaged);
		return { app, packaged };
	}

	it("has every signature verified, the app's own last", async () => {
		const { app, packaged } = bundled();
		const log: string[] = [];
		await checkApp(signed, app, async (args) => {
			log.push(args.join(" "));
		});
		expect(log).toEqual([
			...[...nested, "node"].map((file) => `--verify --strict ${path.join(packaged, file)}`),
			`--verify --deep --strict ${app}`,
		]);
	});

	it.each<[string, (packaged: string) => void, string]>([
		["another Node", (at) => put(at, "node", machO("cffaedff")), "inventory mismatch: node"],
		["an extra file", (at) => put(at, "extra", ""), "missing or unexpected files"],
		["no signature", (at) => rmSync(path.join(at, "release.signature")), "no release.signature"],
		[
			"another signature",
			(at) => put(at, "release.signature", Buffer.alloc(64)),
			"the app does not hold the signed stage",
		],
		[
			"another stage with a matching inventory",
			(at) => {
				put(at, "hub/hub.mjs", "export const other = true;\n");
				const release = ["release.manifest.json", "release.signature"].map(
					(file) => [file, readFileSync(path.join(at, file))] as const,
				);
				for (const [file] of release) rmSync(path.join(at, file));
				reseal(at);
				for (const [file, bytes] of release) put(at, file, bytes);
			},
			"the app does not hold the signed stage",
		],
	])("is refused with %s, before codesign looks at it", async (_, change, message) => {
		const { app } = bundled(change);
		const unexpected = async () => {
			throw new Error("codesign ran");
		};
		await expect(checkApp(signed, app, unexpected)).rejects.toThrow(message);
	});
});
