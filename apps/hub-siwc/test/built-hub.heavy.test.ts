import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadComposition } from "../../hub/src/kernel/compositions.ts";
import { MasterKey } from "../../hub/src/kernel/master-key.ts";
import { loadHubComposition } from "../../hub/src/lifecycle/composition-load.ts";
import {
	refusal,
	type SessionFixture,
	sessionFixture,
} from "../../hub/test/lifecycle/session-helpers.ts";

// The hub's build, which the turbo.json here runs before this tier.
const ENTRY = path.resolve(import.meta.dirname, "../../hub/dist/hub.mjs");

let f: SessionFixture;
beforeEach(() => {
	f = sessionFixture("draftyak-built-hub-");
});
afterEach(() => f.remove());

function frame(value: unknown): Buffer {
	const body = Buffer.from(JSON.stringify(value), "utf8");
	const header = Buffer.alloc(4);
	header.writeUInt32BE(body.length);
	return Buffer.concat([header, body]);
}

/** Runs the built hub as the app does until it is ready, then stops it: the ID it announced. */
async function runBuiltHub(masterKey: Uint8Array): Promise<string> {
	const env: NodeJS.ProcessEnv = { DRAFTYAK_DATA_DIR: f.folder };
	for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP"])
		if (process.env[name] !== undefined) env[name] = process.env[name];
	const child = spawn(process.execPath, ["--disable-sigusr1", ENTRY], {
		env,
		stdio: ["pipe", "pipe", "pipe"],
		timeout: 60_000,
		windowsHide: true,
	});
	const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
	let stdout = Buffer.alloc(0);
	let stderr = "";
	let ready: { readonly ready: unknown; readonly hid: string } | undefined;
	child.stdin.on("error", () => {});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	child.stdout.on("data", (chunk: Buffer) => {
		stdout = Buffer.concat([stdout, chunk]);
		if (ready !== undefined || stdout.length < 4 || stdout.length < 4 + stdout.readUInt32BE(0))
			return;
		ready = JSON.parse(stdout.toString("utf8", 4)) as NonNullable<typeof ready>;
		child.stdin.write(frame({ shutdown: true }));
	});
	child.stdin.write(
		frame({
			masterKey: Buffer.from(masterKey).toString("hex"),
			bootstrapSecret: randomBytes(16).toString("hex"),
		}),
	);
	expect({ code: await closed, stderr }).toEqual({ code: 0, stderr: "" });
	expect(ready).toMatchObject({ ready: true, hid: expect.stringMatching(/^[0-9a-f]{64}$/) });
	return ready?.hid ?? "";
}

it("composes the connected module in the built hub, whose store opens only with that", async () => {
	const key = randomBytes(32);
	const hid = await runBuiltHub(key);
	expect((await refusal(f.open({ masterKey: new MasterKey(key) }))).code).toBe("STORE_UNAVAILABLE");
	const composition = await loadHubComposition(loadComposition);
	const session = await f.open({ masterKey: new MasterKey(key), composition });
	expect(session.hid).toBe(hid);
});
