import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runner } from "../src/commands.ts";
import { main, type PrepareOptions, prepareStage } from "../src/prepare.ts";
import { checkStage } from "../src/stage.ts";
import { hostTarget, INSTALLER_TARGETS, type InstallerTarget } from "../src/targets.ts";
import {
	hostHasInstaller,
	makeStage,
	put,
	readJson,
	reseal,
	scratchFolder,
	signStage,
	testKey,
} from "./helpers/stage.ts";

const LINUX = hostTarget("linux", "x64");
const MAC = hostTarget("darwin", "arm64");
const NATIVE = "native/prebuilds/darwin-arm64.node";
const scratch = scratchFolder();
const stages = new Map<InstallerTarget, string>();
let count = 0;
let folder = "";

beforeAll(async () => {
	for (const target of INSTALLER_TARGETS) stages.set(target, await makeStage(scratch, target));
	const mac = stages.get(MAC) ?? "";
	put(mac, NATIVE, Buffer.from("cffaedfe00", "hex"));
	reseal(mac);
}, 120_000);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => {
	folder = path.join(scratch, `case-${++count}`);
	mkdirSync(folder);
});
afterEach(() => vi.restoreAllMocks());

const options = (change: Partial<PrepareOptions> = {}): PrepareOptions => ({
	stage: stages.get(change.target ?? LINUX) ?? "",
	out: path.join(folder, "out"),
	target: LINUX,
	...change,
});

/** Stands in for codesign: a signature changes the bytes of a program. */
const codesign =
	(code = 0): Runner =>
	async ({ command, args }) => {
		expect(command).toBe("/usr/bin/codesign");
		const file = args.at(-1) ?? "";
		put(path.dirname(file), path.basename(file), Buffer.from("cffaedfe01", "hex"));
		return code;
	};

interface HubFiles {
	readRelease(): Promise<{ manifest: Buffer; signature: Buffer }>;
	verify(release: unknown): Promise<void>;
	archive(name: string): Promise<Buffer>;
	close(): Promise<void>;
}

/** Makes the hub's own checks of an installed release, in the order of native-app-admission.ts. */
async function admit(root: string): Promise<{ readonly version: string }> {
	const load = (file: string) =>
		import(pathToFileURL(path.resolve(import.meta.dirname, "../../../apps/hub/src", file)).href);
	const { createNativeAppFiles } = await load("installer/native-app-files.ts");
	const { verifyNativeAppRelease } = await load("installer/native-app-release.ts");
	const { preparePinnedPackage } = await load("artifacts/index.ts");
	const { declaration } = await load("plugins/installer/policy.ts");
	const files: HubFiles = createNativeAppFiles(root);
	try {
		const { manifest, signature } = await files.readRelease();
		const release = verifyNativeAppRelease(manifest, signature, testKey.publicKey);
		await files.verify(release);
		for (const { id, archive, package: listed } of release.bundles)
			declaration(preparePinnedPackage(await files.archive(archive), listed), id);
		await files.verify(release);
		return release;
	} finally {
		await files.close();
	}
}

describe("installers:prepare", () => {
	it.each(INSTALLER_TARGETS)(
		"makes a $platform stage that passes the hub's own checks once it is signed",
		async (target) => {
			const { stage, out } = options({ target });
			const before = readFileSync(path.join(stage, "inventory.json"));
			const made = await prepareStage({ stage, out, target }, codesign());
			expect(readdirSync(folder)).toEqual(["out"]);
			expect(made).toEqual(checkStage(out, target));
			expect(readFileSync(path.join(stage, "inventory.json"))).toEqual(before);
			await signStage(out);
			expect(await admit(out)).toMatchObject({
				version: "0.1.0",
				platform: target.platform === "win" ? "win32" : target.platform,
				executable: target.node,
				entry: "hub/hub.mjs",
			});
		},
		120_000,
	);

	it("signs the programs of a macOS stage before anything lists their bytes", async () => {
		const { stage, out } = options({ target: MAC });
		await prepareStage({ stage, out, target: MAC }, codesign());
		const rows = (root: string) => readJson(root, "inventory.json").files as { path: string }[];
		const other = rows(out).filter((row, index) => {
			const from = rows(stage)[index];
			return JSON.stringify(row) !== JSON.stringify(from);
		});
		expect(other.map((row) => row.path)).toEqual([NATIVE]);
		expect(readFileSync(path.join(out, NATIVE)).toString("hex")).toBe("cffaedfe01");
		expect(readFileSync(path.join(stage, NATIVE)).toString("hex")).toBe("cffaedfe00");
	});

	it("leaves nothing behind when codesign fails", async () => {
		const input = options({ target: MAC });
		await expect(prepareStage(input, codesign(3))).rejects.toThrow(
			"codesign failed with exit code 3",
		);
		expect(readdirSync(folder)).toEqual([]);
		checkStage(input.stage, MAC);
	});

	it("takes only an unsigned stage, and writes only to a new folder outside it", async () => {
		const stage = path.join(folder, "stage");
		cpSync(options().stage, stage, { recursive: true });
		const refuse = async (change: Partial<PrepareOptions>, message: string) =>
			expect(prepareStage(options(change), codesign())).rejects.toThrow(message);
		await refuse({ stage, out: path.join(stage, "out") }, "must not be inside the stage");
		await refuse({ out: stage }, "must be a new folder");
		await refuse({ stage: path.join(folder, "missing") }, "--stage must be an existing folder");
		put(stage, "release.signature", Buffer.alloc(64));
		await refuse({ stage }, "the stage is signed already");
		expect(readdirSync(folder)).toEqual(["stage"]);
	});

	it("refuses folders behind a link", async () => {
		const elsewhere = path.join(folder, "elsewhere");
		mkdirSync(elsewhere);
		const link = path.join(folder, "link");
		symlinkSync(elsewhere, link, "junction");
		cpSync(options().stage, path.join(elsewhere, "stage"), { recursive: true });
		for (const change of [{ stage: path.join(link, "stage") }, { out: path.join(link, "out") }])
			await expect(prepareStage(options(change), codesign())).rejects.toThrow("contains a link");
		expect(readdirSync(elsewhere)).toEqual(["stage"]);
	});

	it("explains itself, and asks for both folders", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await main(["--", "--help"])).toBe(0);
		expect(log.mock.lastCall?.[0]).toMatch(/^usage: .*installers:prepare --stage <folder>/);
		expect(await main(["--stage", options().stage])).toBe(1);
		expect(error.mock.lastCall).toEqual(["installers: --stage and --out are required"]);
		expect(await main(["--key", "x"])).toBe(1);
		expect(error.mock.lastCall?.[0]).toMatch(/^installers: Unknown option '--key'/);
		expect(existsSync(options().out)).toBe(false);
	});

	it.runIf(hostHasInstaller)("names no local path when the system refuses", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { stage } = options({ target: hostTarget() });
		// No system has names this long, so the last step fails, and its error names both paths.
		const out = path.join(folder, "x".repeat(300));
		expect(await main(["--stage", stage, "--out", out], codesign())).toBe(1);
		expect(error.mock.lastCall?.[0]).toMatch(/^installers: failed with E[A-Z]+$/);
		expect(readdirSync(folder)).toEqual([]);
	});

	it.runIf(process.platform === "win32" && process.arch === "x64")(
		"prepares this system's stage from the command line",
		async () => {
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			const { stage, out } = options({ target: hostTarget() });
			expect(await main(["--stage", stage, "--out", out], codesign())).toBe(0);
			expect(log.mock.lastCall?.[0]).toMatch(
				/^installers: \d+ files of version 0\.1\.0 are ready for the release manifest$/,
			);
			checkStage(out, hostTarget());
		},
	);
});
