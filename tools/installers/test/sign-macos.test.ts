import { cpSync, rmSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	nestedNativeFiles,
	runSigningPlan,
	type SigningDeps,
	signingPlan,
} from "../src/sign-macos.ts";
import { checkStage, type Stage } from "../src/stage.ts";
import { hostTarget } from "../src/targets.ts";
import { makeStage, put, reseal, scratchFolder } from "./helpers/stage.ts";

const MAC = hostTarget("darwin", "arm64");
const machO = (magic: string): Buffer =>
	Buffer.concat([Buffer.from(magic, "hex"), Buffer.from("synthetic Mach-O fixture")]);
const scratch = scratchFolder();
const app = path.join(scratch, "DraftYak.app");
const packaged = path.join(app, "Contents", "Resources", "hub-runtime");
const nested = ["hub/plugins/channel-gmail/helper", "native/prebuilds/darwin-arm64.node"];
let stage: Stage;

beforeAll(async () => {
	const root = await makeStage(scratch, MAC);
	put(root, "node", machO("cffaedfe"));
	put(root, "hub/plugins/channel-gmail/helper", machO("cafebabe"));
	put(root, "native/prebuilds/darwin-arm64.node", machO("cffaedfe"));
	reseal(root);
	stage = checkStage(root, MAC);
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// Writes down what runs, in order. Bundling copies the stage into the app, as the bundler does.
function recorder(change: () => void = () => {}): { log: string[]; deps: SigningDeps } {
	const log: string[] = [];
	return {
		log,
		deps: {
			run: async (command, args) => {
				log.push([command, ...args].join(" "));
			},
			bundle: async () => {
				log.push("bundle");
				cpSync(stage.root, packaged, { recursive: true });
				change();
			},
		},
	};
}

const plan = () => signingPlan({ stage: stage.root, node: stage.node.path, nested, app });

describe("macOS signing", () => {
	it("finds native files by content and leaves Node out", () => {
		expect(nestedNativeFiles(stage)).toEqual(nested);
	});

	it("signs nested files, then has the app built and signed, then verifies every signature", async () => {
		const { log, deps } = recorder();
		await runSigningPlan(plan(), deps);
		const sign = "/usr/bin/codesign --force --sign - --timestamp=none";
		const verify = "/usr/bin/codesign --verify";
		expect(log).toEqual([
			...nested.map((file) => `${sign} ${path.join(stage.root, file)}`),
			"bundle",
			...nested.map((file) => `${verify} --strict ${path.join(packaged, file)}`),
			`${verify} --strict ${path.join(packaged, "node")}`,
			`${verify} --deep --strict ${app}`,
		]);
	});

	it("remembers Node before anything is signed and never signs it", () => {
		const steps = plan();
		expect(steps[0]).toEqual({ kind: "remember", file: path.join(stage.root, "node") });
		const signed = steps.flatMap((step) =>
			step.kind === "codesign" && step.args.includes("--sign") ? [step.args.at(-1)] : [],
		);
		expect(signed).toEqual(nested.map((file) => path.join(stage.root, file)));
	});

	it("refuses an app whose Node is not the stage's", async () => {
		const { log, deps } = recorder(() => put(packaged, "node", machO("cffaedff")));
		await expect(runSigningPlan(plan(), deps)).rejects.toThrow("official Node of the stage");
		expect(log.at(-1)).toBe("bundle");
	});

	it("stops at the first command that fails", async () => {
		const { log, deps } = recorder();
		const failing: SigningDeps = {
			...deps,
			run: async (command, args) => {
				await deps.run(command, args);
				throw new Error("codesign failed");
			},
		};
		await expect(runSigningPlan(plan(), failing)).rejects.toThrow("codesign failed");
		expect(log).toHaveLength(1);
	});
});
