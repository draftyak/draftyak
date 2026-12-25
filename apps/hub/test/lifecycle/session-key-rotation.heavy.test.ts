import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { type HubSession, nativeHubKeyRotation } from "../../src/lifecycle/session.ts";
import { nativeBinding, type SessionFixture, sessionFixture } from "./session-helpers.ts";

const child = path.join(import.meta.dirname, "fixtures", "key-rotation-child.ts");
const env: NodeJS.ProcessEnv = {};
for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP"])
	if (process.env[name] !== undefined) env[name] = process.env[name];

let f: SessionFixture;
beforeEach(() => {
	f = sessionFixture("draftyak-session-rotation-kill-");
});
afterEach(() => f.remove());

// The child process derives the same key.
const open = (): Promise<HubSession> =>
	f.open({ masterKey: new MasterKey(Buffer.alloc(32, 0x0b)) });
/** Another process opens the hub, replaces its key and dies right after its last named write. */
function killAfter(last: string): void {
	const killed = spawnSync(
		process.execPath,
		["--disable-sigusr1", child, f.folder, nativeBinding, last],
		{ env, encoding: "utf8", maxBuffer: 65_536, windowsHide: true, shell: false, timeout: 60_000 },
	);
	expect(killed.error).toBeUndefined();
	expect(killed.stdout, killed.stderr).toBe("");
	expect(killed.signal ?? killed.status, killed.stderr).toBe(
		process.platform === "win32" ? 1 : "SIGKILL",
	);
}
const state = (session: HubSession) => ({
	hid: session.hid,
	certificate: session.identity.certificate,
	statementKey: session.identity.statementKey,
	...session.store.read((db) => {
		session.audit.verify(db);
		return {
			chain: nativeHubKeyRotation(session).chain(db),
			audit: db.all("SELECT seq,action FROM main.audit_events ORDER BY seq"),
		};
	}),
});

it.each([
	["audit entry", "audit"],
	["signed row", "chain"],
	["new identity", "identity"],
])("takes back a rotation that a kill interrupted right after its %s", async (_name, last) => {
	const first = await open();
	const before = state(first);
	expect(before.chain).toEqual([]);
	await first.close();
	killAfter(last);
	for (let start = 0; start < 2; start++) {
		const session = await open();
		expect(state(session)).toEqual(before);
		await session.close();
	}
	const session = await open();
	const rotation = nativeHubKeyRotation(session);
	const prepared = await rotation.prepareSuccessor(session.identity);
	expect(
		session.store.write((tx) =>
			rotation.commit(tx, prepared, { epoch: 0, actor: { kind: "cli", id: null } }),
		).seq,
	).toBe(1);
});

it("keeps a rotation that was committed right before a kill, and only its new identity", async () => {
	const first = await open();
	const before = state(first);
	await first.close();
	killAfter("commit");
	const session = await open();
	const after = state(session);
	expect(after.chain).toHaveLength(1);
	const successor = Buffer.from(after.chain[0]?.newKey ?? "", "base64url");
	expect(after.hid).toBe(createHash("sha256").update(successor).digest("hex"));
	expect(after.hid).not.toBe(before.hid);
	expect(after.certificate).not.toBe(before.certificate);
	expect(after.statementKey).toBe(before.statementKey);
	await session.close();
	expect(state(await open())).toEqual(after);
});
