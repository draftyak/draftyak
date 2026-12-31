import { cpSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NATIVE_NAME, NATIVE_VERSION } from "../../bundle-hub/src/bundle.ts";
import { tar } from "../../fetch-node/test/archives.ts";
import { main } from "../src/cli.ts";
import * as release from "../src/guard.ts";
import { hash, inventory, json, object, read } from "../src/integrity.ts";
import { readStage } from "../src/sbom/fixed-parts.ts";
import * as schedule from "../src/schedule.ts";
import { isHostNodeTarget, type NodeTestDeps } from "../src/trusted-node.ts";
import {
	buildDesktopStage,
	type DesktopStage,
	type DesktopTarget,
	desktopTargets,
	nodeVersion,
	noticeFiles,
	pluginIds,
	put,
	releaseManifest,
	signAgain,
	stageInventory,
	version,
} from "./helpers/desktop-stage.ts";

const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-desktop-scope-")));
const built = new Map<DesktopTarget, DesktopStage>();
beforeAll(async () => {
	for (const target of desktopTargets) {
		const root = path.join(base, target.platform);
		mkdirSync(root);
		built.set(target, await buildDesktopStage(root, target));
	}
});
afterEach(() => {
	vi.restoreAllMocks();
});
afterAll(() => rmSync(base, { recursive: true, force: true }));
let counter = 0;

const unfinished = [
	"native-features",
	"dev-key-refusal",
	"schedule-equivalence",
	"test-power-hooks",
	"dependency-coverage",
	"runtime-provenance",
];
const versioned = [
	"apps/cli/package.json",
	"apps/hub/package.json",
	"apps/app/package.json",
	"apps/app/src-tauri/tauri.conf.json",
];
const [windows, , linux] = desktopTargets;

function fixture(target: DesktopTarget = windows) {
	const original = built.get(target);
	if (!original) throw new Error("missing desktop stage");
	const folder = path.join(base, `case-${counter++}`);
	const stage = path.join(folder, "stage");
	const repo = path.join(folder, "repo");
	mkdirSync(folder);
	cpSync(original.stage, stage, { recursive: true });
	for (const file of versioned) put(repo, file, JSON.stringify({ version }));
	put(repo, "tools/fetch-node/versions.json", JSON.stringify({ bundled: nodeVersion }));
	return { stage, repo, target, node: original.node, source: original.source };
}
type Fixture = ReturnType<typeof fixture>;

function input(f: Fixture) {
	const node = read(f.stage, f.node);
	return {
		schemaVersion: 1,
		version,
		artifacts: inventory(f.stage),
		npm: [],
		nodes: [
			{
				path: f.node,
				sha256: hash(node),
				bytes: node.length,
				version: nodeVersion,
				source: f.source,
			},
		],
		notices: { path: noticeFiles[0], sbom: noticeFiles[1] },
	};
}

const inspect = (
	f: Fixture,
	value: unknown = input(f),
	scope: release.Scope = "desktop",
): release.Result => release.guard(value, { root: f.stage, repo: f.repo, scope });

/** The findings a mutation adds to the ones every static desktop inspection reports. */
const added = (report: release.Result) =>
	report.findings.filter(({ check }) => !["bundled-node-runtime", ...unfinished].includes(check));

/** Describe and sign a changed stage again, so that a case breaks only its own rule. */
function resign({ stage }: Fixture, signing?: Parameters<typeof signAgain>[1]): void {
	const files = new Map(inventory(stage).map(({ path: file }) => [file, read(stage, file)]));
	signAgain(files, signing);
	for (const file of [stageInventory, releaseManifest])
		put(stage, file, files.get(file) ?? Buffer.alloc(0));
}

function rewrite(f: Fixture, change: (bundle: Record<string, unknown>) => void): void {
	const bundle = object(json(f.stage, "bundle.json"));
	change(bundle);
	put(f.stage, "bundle.json", JSON.stringify(bundle));
	resign(f);
}

describe("desktop scope", () => {
	it.each(desktopTargets)(
		"leaves only the unfinished inspectors for a complete $platform-$arch release",
		(target) => {
			const report = inspect(fixture(target));
			expect(report.scope).toBe("desktop");
			expect(report.findings.map(({ check }) => check)).toEqual([
				"bundled-node-runtime",
				...unfinished,
			]);
			for (const check of [
				"installer",
				"staged-bundle",
				"pilot-surfaces",
				"release-profile",
				"sbom-notices",
				"version:apps/app",
				"version:tauri",
			])
				expect(report.checks).toContain(check);
		},
	);

	it("refuses npm artifacts, listed or not", () => {
		const f = fixture();
		const metadata = JSON.stringify({ name: "@draftyak/sdk", version });
		put(f.repo, "packages/sdk/package.json", metadata);
		put(f.stage, "sdk.tgz", gzipSync(tar([{ name: "package/package.json", data: metadata }])));
		resign(f);
		const refused = {
			check: "pilot-surfaces:archives",
			reason: "only the signed plugin archives are staged: sdk.tgz",
		};
		expect(added(inspect(f))).toEqual([refused]);
		const listed = inspect(f, {
			...input(f),
			npm: [{ path: "sdk.tgz", workspace: "packages/sdk" }],
		});
		expect(listed.checks).toContain("npm:sdk.tgz");
		expect(added(listed)).toEqual([
			{ check: "publish-set", reason: "a desktop release has no npm artifacts" },
			refused,
		]);
	});

	it.each([
		["no installer", (f: Fixture) => rmSync(path.join(f.stage, f.target.installer)), "none"],
		[
			"two installers",
			(f: Fixture) => put(f.stage, "other/Setup.EXE", "inert"),
			`${windows.installer}, other/Setup.EXE`,
		],
		[
			"an installer for another system beside the right one",
			(f: Fixture) => put(f.stage, "DraftYak.deb", "inert"),
			`DraftYak.deb, ${windows.installer}`,
		],
	])("requires exactly one installer: %s", (_name, change, found) => {
		const f = fixture();
		change(f);
		expect(added(inspect(f))).toEqual([
			{ check: "installer", reason: `expected exactly one installer: ${found}` },
		]);
	});

	it.each(desktopTargets)("refuses another installer type for $platform-$arch", (target) => {
		const f = fixture(target);
		const file = target.platform === "linux" ? "DraftYak.dmg" : "DraftYak.deb";
		renameSync(path.join(f.stage, target.installer), path.join(f.stage, file));
		expect(added(inspect(f))).toEqual([
			{
				check: "installer",
				reason: `installer does not match one supported Node target: ${file}`,
			},
		]);
	});

	it.each([
		["an empty file", windows.installer, ""],
		["a program inside hub/", "hub/setup.exe", "inert"],
		["a program inside cli/", "cli/setup.exe", "inert"],
		["a program inside native/", "native/setup.exe", "inert"],
		["a program inside CLI/", "CLI/setup.exe", "inert"],
	])("does not accept %s as the installer", (_name, file, content) => {
		const f = fixture();
		// Without the staged cli/, no other folder differs from CLI/ only in case.
		for (const name of [f.target.installer, "cli"])
			rmSync(path.join(f.stage, name), { recursive: true });
		put(f.stage, file, content);
		resign(f, { beside: [file, ...noticeFiles] });
		expect(added(inspect(f))).toEqual([
			{ check: "installer", reason: `empty or staged file is not an installer: ${file}` },
		]);
	});

	it("requires a Node record", () => {
		const f = fixture(linux);
		const { nodes: _nodes, ...value } = input(f);
		expect(added(inspect(f, value))).toEqual([
			{
				check: "bundled-node-coverage",
				reason: "Node executable has no exact target/source record: node",
			},
			{
				check: "installer",
				reason: `installer does not match one supported Node target: ${linux.installer}`,
			},
			{ check: "staged-bundle", reason: "staged bundle target differs from the Node record" },
			{ check: "node", reason: "required release input missing: node" },
		]);
	});

	it("refuses a second Node record, because one manifest covers one target", () => {
		const f = fixture(linux);
		put(f.stage, "other/node", read(f.stage, f.node));
		resign(f);
		const value = input(f);
		const nodes = [...value.nodes, ...value.nodes.map((node) => ({ ...node, path: "other/node" }))];
		expect(added(inspect(f, { ...value, nodes }))).toEqual([
			{ check: "node", reason: "a desktop release has exactly one Node record" },
			{
				check: "installer",
				reason: `installer does not match one supported Node target: ${linux.installer}`,
			},
		]);
	});

	it.each([
		["another pilot target", { platform: "linux" }, "platform"],
		["a target the pilot does not ship", { arch: "arm64" }, "arch"],
	])("refuses a Node record for %s", (_name, change, field) => {
		const f = fixture();
		const value = input(f);
		const nodes = value.nodes.map((node) => ({ ...node, source: { ...node.source, ...change } }));
		expect(added(inspect(f, { ...value, nodes }))).toEqual([
			{
				check: "installer",
				reason: `installer does not match one supported Node target: ${windows.installer}`,
			},
			{ check: "staged-bundle", reason: "staged bundle target differs from the Node record" },
			{
				check: "pilot-surfaces:release",
				reason: `signed ${field} differs from the judged release: ${releaseManifest}`,
			},
		]);
	});

	it.each([
		["version", { version: "0.2.0" }],
		["platform", { platform: "darwin" }],
		["arch", { arch: "arm64" }],
	])("compares the signed %s with the release it judges", (field, change) => {
		const f = fixture();
		resign(f, { change });
		expect(added(inspect(f))).toEqual([
			{
				check: "pilot-surfaces:release",
				reason: `signed ${field} differs from the judged release: ${releaseManifest}`,
			},
		]);
	});

	it("refuses a staged file that the signed release does not list", () => {
		const f = fixture();
		put(f.stage, "hub/extra.mjs", "export {};\n");
		expect(added(inspect(f))).toEqual([
			{
				check: "pilot-surfaces:release",
				reason: "file is not in the signed release: hub/extra.mjs",
			},
		]);
	});

	it("requires notices", () => {
		const f = fixture();
		const { notices: _notices, ...value } = input(f);
		expect(added(inspect(f, value))).toEqual([
			...noticeFiles.map((file) => ({
				check: "pilot-surfaces:release",
				reason: `file is not in the signed release: ${file}`,
			})),
			{ check: "notices", reason: "required release input missing: notices" },
		]);
	});

	it("stages what the notices generator reads", () => {
		const { platform, arch } = linux;
		expect(readStage(fixture(linux).stage)).toMatchObject({
			version,
			target: { platform, arch },
			node: { version: nodeVersion, license: { text: "synthetic Node license" } },
			native: { name: NATIVE_NAME, version: NATIVE_VERSION },
		});
	});

	it("refuses a development snapshot", () => {
		const f = fixture();
		rewrite(f, (bundle) => {
			bundle.profile = "desktop-snapshot";
		});
		expect(added(inspect(f))).toEqual([
			{
				check: "release-profile",
				reason: "development desktop snapshot is not a full release: bundle.json",
			},
		]);
	});

	it("binds the staged bundle to the release version and target", () => {
		const other = fixture();
		rewrite(other, (bundle) => {
			bundle.version = "0.2.0";
		});
		expect(added(inspect(other))).toEqual([
			{ check: "staged-bundle", reason: "staged bundle version differs" },
		]);
		const moved = fixture();
		rewrite(moved, (bundle) => {
			bundle.target = { platform: "linux", arch: "x64" };
		});
		expect(added(inspect(moved)).map(({ check }) => check)).toEqual([
			"staged-bundle",
			"pilot-surfaces:native",
			"pilot-surfaces:native",
			"pilot-surfaces:native",
		]);
		const absent = fixture();
		rmSync(path.join(absent.stage, "bundle.json"));
		expect(added(inspect(absent))).toContainEqual({
			check: "staged-bundle",
			reason: "input is not inventoried: bundle.json",
		});
	});

	it("names a listed file that is gone, not its place on this machine", () => {
		const f = fixture();
		const value = input(f);
		rmSync(path.join(f.stage, "bundle.json"));
		expect(added(inspect(f, value))).toEqual([
			{ check: "artifact-integrity", reason: "missing file: bundle.json" },
			{ check: "bundled-node-coverage", reason: "staged artifact integrity failed" },
			{ check: "staged-bundle", reason: "missing file: bundle.json" },
			{ check: "pilot-surfaces:native", reason: "no pilot target can be read: bundle.json" },
			{ check: "release-profile", reason: "missing file: bundle.json" },
		]);
	});

	it.each(versioned)("requires the shared version in %s", (file) => {
		const f = fixture();
		const [check, differs] = file.endsWith("tauri.conf.json")
			? ["version:tauri", "Tauri app version differs"]
			: [`version:${path.posix.dirname(file)}`, "release component version differs"];
		put(f.repo, file, JSON.stringify({ version: "0.2.0" }));
		expect(added(inspect(f))).toEqual([{ check, reason: differs }]);
		rmSync(path.join(f.repo, file));
		expect(added(inspect(f))).toEqual([
			{ check, reason: `required release input missing: ${file}` },
		]);
	});

	it("names the Python file it refuses", () => {
		const f = fixture();
		const wheel = "hub/example-1.0.0-py3-none-any.whl";
		put(f.stage, wheel, "inert");
		expect(inspect(f).findings).toEqual([
			{
				check: "manifest",
				reason: `Python runtime inputs require an available reviewed runtime producer: ${wheel}`,
			},
		]);
	});

	it("reports a postponed surface instead of crediting the check", () => {
		const f = fixture();
		put(f.stage, "hub/plugins/channel-hello/index.mjs", "export {};\n");
		resign(f);
		const report = inspect(f);
		expect(report.checks).not.toContain("pilot-surfaces");
		expect(added(report)).toEqual([
			{
				check: "pilot-surfaces:plugins",
				reason: "only the five bundled plugins are staged: hub/plugins/channel-hello",
			},
		]);
	});

	it("leaves the full and artifact scopes as they were", () => {
		const f = fixture();
		put(f.stage, "draftyak.mcpb", "inert");
		put(f.stage, "second.exe", "inert");
		const archives = pluginIds.map(() => "publish-set");
		const full = inspect(f, input(f), "full");
		expect(full.findings.map(({ check }) => check)).toEqual([
			...archives,
			"bundled-node-runtime",
			...Object.keys(release.npmPackages).map(() => "publish-set"),
			"native-features",
			"dev-key-refusal",
			"docker",
			"schedule-equivalence",
			"test-power-hooks",
			"dependency-coverage",
			"runtime-provenance",
		]);
		const artifacts = inspect(f, input(f), "artifacts");
		expect(artifacts.findings.map(({ check }) => check)).toEqual([
			...archives,
			"bundled-node-runtime",
		]);
		for (const { checks } of [full, artifacts])
			for (const check of ["installer", "staged-bundle", "pilot-surfaces"])
				expect(checks).not.toContain(check);
	});
});

describe("desktop Node authentication and schedule comparison", () => {
	const deps = () => ({
		signature: vi.fn(async (_sums: Buffer, signature: Buffer) => {
			if (signature.toString() !== "synthetic signature") throw new Error("untrusted signature");
			return "synthetic signer";
		}),
		probe: vi.fn<NonNullable<NodeTestDeps["probe"]>>(() => ({
			status: 0,
			stdout: JSON.stringify({ version: nodeVersion, temporal: "object", disabled: true }),
			stderr: "",
		})),
	});
	const options = (f: Fixture): release.GuardOptions => ({
		root: f.stage,
		repo: f.repo,
		scope: "desktop",
	});
	const host = desktopTargets.find(isHostNodeTarget);
	const other = desktopTargets.find((target) => !isHostNodeTarget(target)) ?? windows;

	it.runIf(host)("runs both on the matching host and still cannot pass", async () => {
		const f = fixture(host);
		const node = { path: f.node, version: nodeVersion };
		const inspector = vi
			.spyOn(schedule, "inspectScheduleEquivalence")
			.mockResolvedValue({ warnings: [] } as unknown as schedule.ScheduleReport);
		const seams = deps();
		const report = await release.guardRelease(input(f), options(f), seams);
		expect(seams.signature).toHaveBeenCalledTimes(2);
		expect(seams.probe).toHaveBeenCalledOnce();
		expect(inspector).toHaveBeenCalledExactlyOnceWith({
			repo: f.repo,
			root: f.stage,
			node: expect.objectContaining(node),
			nodeSource: f.source,
		});
		for (const check of [
			"bundled-node-authentication",
			"bundled-node-runtime",
			"schedule-equivalence",
		])
			expect(report.checks).toContain(check);
		expect(report.findings.map(({ check }) => check)).toEqual(
			unfinished.filter((check) => check !== "schedule-equivalence"),
		);
	});

	it("keeps the schedule comparison open for a target of another host", async () => {
		const f = fixture(other);
		const inspector = vi.spyOn(schedule, "inspectScheduleEquivalence");
		const seams = deps();
		const report = await release.guardRelease(input(f), options(f), seams);
		expect(seams.probe).not.toHaveBeenCalled();
		expect(inspector).not.toHaveBeenCalled();
		expect(report.checks).toContain(`bundled-node-authentication:${f.node}`);
		expect(report.findings).toContainEqual({
			check: `schedule-equivalence:${f.node}`,
			reason: "schedule comparison not executed: Node target does not match this host",
		});
		expect(report.findings.map(({ check }) => check)).toContain("schedule-equivalence");
	});

	it.each(desktopTargets)("refuses one changed Node byte for $platform-$arch", async (target) => {
		const f = fixture(target);
		const changed = read(f.stage, f.node);
		changed.writeUInt8(changed.readUInt8(0) ^ 0xff, 0);
		put(f.stage, f.node, changed);
		const inspector = vi.spyOn(schedule, "inspectScheduleEquivalence");
		const seams = deps();
		const report = await release.guardRelease(input(f), options(f), seams);
		expect(report.findings).toContainEqual({
			check: `bundled-node-authentication:${f.node}`,
			reason: "staged Node differs from independently authenticated official bytes",
		});
		expect(seams.probe).not.toHaveBeenCalled();
		expect(inspector).not.toHaveBeenCalled();
	});
});

describe("desktop scope on the command line", () => {
	const args = (scope: string) => {
		const folder = path.join(base, `case-${counter++}`);
		put(folder, "stage/payload.bin", "inert");
		put(folder, "release.json", "{}");
		return [
			...["--manifest", path.join(folder, "release.json")],
			...["--root", path.join(folder, "stage")],
			...["--repo", folder, "--scope", scope],
		];
	};

	it.each([
		["desktop", 0, " (a pass is not approval to publish)"],
		["desktop", 1, " (a pass is not approval to publish)"],
		["artifacts", 0, " (not release readiness)"],
		["full", 0, ""],
	] as const)("states the limit of scope %s with %i findings", async (scope, count, limit) => {
		const findings = count ? [{ check: "installer", reason: "missing" }] : [];
		const guard = vi
			.spyOn(release, "guardRelease")
			.mockResolvedValue({ scope, findings, checks: ["manifest"] });
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		expect(await main(args(scope))).toBe(count);
		expect(guard).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({ scope }));
		expect(log).toHaveBeenLastCalledWith(
			`release-guard: ${count} findings; 1 checks passed; scope ${scope}${limit}`,
		);
	});

	it.each(["mobile", "Desktop", "constructor", ""])("refuses scope %j", async (scope) => {
		const guard = vi.spyOn(release, "guardRelease");
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await main(args(scope))).toBe(2);
		expect(error).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining("[--scope full|desktop|artifacts]"),
		);
		expect(guard).not.toHaveBeenCalled();
	});
});
