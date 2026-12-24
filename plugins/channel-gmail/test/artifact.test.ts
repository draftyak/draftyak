import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	bindProcessPlugin,
	channelContract,
	createMockHub,
	type MockPlugin,
} from "@draftyak/plugin-testkit";
import type { AccountMode } from "@draftyak/protocol/entities/common";
import { buildPluginArgv } from "@draftyak/protocol/plugin-argv";
import { afterAll, describe, expect, it } from "vitest";
import { preparePinnedPackage } from "../../../apps/hub/src/artifacts/pin.ts";
import { validateDiscovery } from "../../../apps/hub/src/plugins/discovery/surface.ts";
import { declaration } from "../../../apps/hub/src/plugins/installer/policy.ts";
import { buildGmailArtifact } from "../scripts/artifact.ts";
import { GMAIL_PLUGIN_MANIFEST } from "../src/manifest.ts";
import { ACCOUNT, gmailContractFixture, gmailMailbox, gmailPlugin } from "./fixtures.ts";
import { readOnlyContract } from "./read-only.ts";

const { archive, lock } = await buildGmailArtifact();
const admitted = preparePinnedPackage(archive, lock);
const files = [...admitted.files.keys()];
const directory = mkdtempSync(path.join(realpathSync(os.tmpdir()), "draftyak-gmail-plugin-"));
for (const [name, bytes] of admitted.files) writeFileSync(path.join(directory, name), bytes);
afterAll(() => rmSync(directory, { recursive: true, force: true }));

/** The admitted files in their own process; the parent's copy of each handler must stay unused. */
function installed(mode: AccountMode): MockPlugin {
	const { manifest, entry } = gmailPlugin(mode);
	const handler = () => {
		throw new Error("Parent handler executed");
	};
	const parent = {
		manifest,
		entry: { ...entry, tools: entry.tools.map((tool) => ({ ...tool, handler })) },
	};
	const args = [`--account-mode=${mode}`];
	return bindProcessPlugin(parent, { directory, entry: lock.entry, files, args });
}
const full = installed("full");
const readOnly = installed("read_only");

describe("sealed Gmail artifact", () => {
	it("is admitted by the hub's installer as one module without dependencies", () => {
		expect(files.sort()).toEqual(["draftyak.plugin.json", "main.mjs", "package.json"]);
		expect(declaration(admitted, "channel-gmail")).toEqual(GMAIL_PLUGIN_MANIFEST);
		expect(admitted.metadata).toEqual({
			name: "@draftyak/channel-gmail",
			version: GMAIL_PLUGIN_MANIFEST.version,
			type: "module",
		});
	});

	it("has the same bytes in every build", async () => {
		expect((await buildGmailArtifact()).lock).toEqual(lock);
	});

	it("shows the hub one pinned surface in both modes", async () => {
		const discover = async (mode: AccountMode, plugin: MockPlugin) => {
			const { upstream } = gmailMailbox(mode);
			const account = { id: ACCOUNT, mode };
			const hub = createMockHub({ mode: "process", plugin, upstreams: [upstream], account });
			try {
				return validateDiscovery("channel", await hub.discover(), await hub.listTools());
			} finally {
				await hub.close();
			}
		};
		const pinned = await discover("full", full);
		expect(pinned).toMatchObject({ ok: true, kind: "channel" });
		expect(await discover("read_only", readOnly)).toEqual(pinned);
	});

	it.each([
		{ entryArgs: [] },
		{ entryArgs: ["--account-mode=admin"] },
		{ entryArgs: ["--account-mode=full", "--account-mode=read_only"] },
		{ entryArgs: ["--account-mode=read_only", "extra"] },
	])("serves nothing when launched with $entryArgs", ({ entryArgs }) => {
		const entry = path.join(directory, lock.entry);
		const argv = buildPluginArgv({ pluginDir: directory, entry, entryArgs });
		const { SystemRoot } = process.env;
		const run = spawnSync(process.execPath, argv, {
			cwd: directory,
			env: SystemRoot === undefined ? {} : { SystemRoot },
			encoding: "utf8",
			timeout: 20_000,
			windowsHide: true,
		});
		expect({ status: run.status, stdout: run.stdout, stderr: run.stderr }).toEqual({
			status: 1,
			stdout: "",
			stderr: "",
		});
	});
});

await channelContract({ plugin: full, fixtures: () => gmailContractFixture("full") });
readOnlyContract(readOnly, "process");
