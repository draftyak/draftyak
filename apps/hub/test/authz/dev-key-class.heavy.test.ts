import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { nativeBinding } from "../store/helpers.ts";

it("gives a stored dev key no authority in the built hub", () => {
	const hub = path.resolve(import.meta.dirname, "../.."),
		directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "draftyak-dev-key-built-")));
	try {
		const child = spawnSync(
			process.execPath,
			[
				"--permission",
				"--allow-addons",
				// Linked dependencies may live outside the workspace.
				"--allow-fs-read=*",
				`--allow-fs-write=${directory}`,
				path.join(import.meta.dirname, "fixtures/compiled-dev-key-class.mjs"),
				path.join(hub, "dist/index.mjs"),
				nativeBinding,
				directory,
			],
			{
				cwd: hub,
				encoding: "utf8",
				timeout: 60_000,
				windowsHide: true,
				env: {
					NODE_ENV: "test",
					SystemRoot: "C:\\Windows",
					WINDIR: "C:\\Windows",
					TEMP: directory,
					TMP: directory,
				},
			},
		);
		expect(child.error).toBeUndefined();
		expect(child.status, child.stderr).toBe(0);
		const trusted = {
			capabilities: Array(5).fill("granted"),
			sendApproval: "granted",
			confirmed: true,
			asApprover: "granted",
			asCandidate: "granted",
			cliConfirmation: "granted",
		};
		expect(JSON.parse(child.stdout)).toEqual({
			bootstrapRoute: { dev: "BOOTSTRAP_REFUSED", unset: "granted" },
			unset: trusted,
			keyring: trusted,
			dev: {
				capabilities: Array(5).fill("CAPABILITY_MISSING"),
				sendApproval: "CAPABILITY_MISSING",
				confirmed: false,
				asApprover: "CAPABILITY_MISSING",
				asCandidate: "CANDIDATE_INVALID",
				cliConfirmation: "CANDIDATE_INVALID",
			},
			revocations: {
				unset: "granted",
				keyring: "granted",
				lastTrusted: "LAST_APPROVER",
				dev: "granted",
			},
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
