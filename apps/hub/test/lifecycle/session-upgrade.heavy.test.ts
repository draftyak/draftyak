import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { HubIdentity } from "../../src/identity/hub-key.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import { HubStore } from "../../src/store/store.ts";
import {
	digest,
	listing,
	nativeBinding,
	type SessionFixture,
	sessionFixture,
} from "./session-helpers.ts";

type Namespace = keyof typeof HUB_NAMESPACES;
const child = path.join(import.meta.dirname, "fixtures", "upgrade-child.ts");
const env: NodeJS.ProcessEnv = {};
for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP"])
	if (process.env[name] !== undefined) env[name] = process.env[name];

const NAMESPACES = Object.keys(HUB_NAMESPACES) as Namespace[];
const EARLIER = NAMESPACES.slice(0, NAMESPACES.indexOf("outbox"));
// Each has files after its first, which the earlier hub had not applied.
const EXTENDED: readonly Namespace[] = ["revisions", "credentials", "pluginregistry"];
const DRAFT = newId(1);
const CREDENTIAL = newId(2);
// Longer than one read of the copy's comparison.
const BODY = "DYTEST draft body ".repeat(100_000);
const MAC = "0".repeat(64);

const fixtures: SessionFixture[] = [];
function fixture(): SessionFixture {
	const created = sessionFixture("draftyak-session-upgrade-");
	fixtures.push(created);
	return created;
}
afterEach(async () => {
	for (const created of fixtures.splice(0).reverse()) await created.remove();
});

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const namespace = (copy: string): string => copy.split("-")[2] as string;

/** Opens a database file with the hub's key, outside any session. */
async function reading<T>(
	filename: string,
	work: (store: HubStore, key: MasterKey) => T | Promise<T>,
	options: { create?: boolean; migrations?: Record<string, string> } = {},
): Promise<T> {
	// The child process derives the same key.
	const key = new MasterKey(Buffer.alloc(32, 0x0b));
	const store = new HubStore({ filename, nativeBinding, masterKey: key, ...options });
	try {
		return await work(store, key);
	} finally {
		store.close();
		key.destroy();
	}
}

const content = (store: HubStore) =>
	store.read((db) => ({
		draft: db
			.all<{ rev: number; payload: string }>(
				"SELECT rev, payload FROM main.native_draft_revisions WHERE draft_id=?",
				[DRAFT],
			)
			.map(({ rev, payload }) => [rev, sha256(payload)]),
		credential: db.get("SELECT status, value, generation FROM main.credentials WHERE id=?", [
			CREDENTIAL,
		]),
		applied: Object.fromEntries(
			EXTENDED.map((name) => [name, db.all(`SELECT name FROM main._migrations_${name}`).length]),
		),
	}));
const before = {
	draft: [[1, sha256(BODY)]],
	credential: { status: "active", value: "DYTEST-plaintext-key", generation: 1 },
	applied: { revisions: 1, credentials: 1, pluginregistry: 1 },
};
const after = {
	draft: before.draft,
	credential: { status: "revoked", value: null, generation: 2 },
	applied: { revisions: 2, credentials: 3, pluginregistry: 2 },
};

it("finishes an upgrade a hard kill interrupted with one copy, which opens as the hub it was", async () => {
	const f = fixture();
	const earlier = f.scratch();
	for (const name of EXTENDED) {
		const [first] = readdirSync(HUB_NAMESPACES[name]).toSorted();
		mkdirSync(path.join(earlier, name));
		copyFileSync(
			path.join(HUB_NAMESPACES[name], first as string),
			path.join(earlier, name, first as string),
		);
	}
	const hubId = await reading(
		f.database,
		async (store, key) => {
			for (const name of EARLIER) await store.migrate(name);
			const identity = await HubIdentity.loadOrCreate(store, key);
			identity.lock();
			store.write((tx) => {
				tx.run("INSERT INTO main.native_drafts VALUES (?,'{}',1,?)", [DRAFT, MAC]);
				tx.run("INSERT INTO main.native_draft_revisions VALUES (?,1,?,'',?)", [DRAFT, BODY, MAC]);
				tx.run(
					"INSERT INTO main.credentials VALUES (?,'provider',?,'provider-key',1,'active','DYTEST-plaintext-key')",
					[CREDENTIAL, newId(3)],
				);
			});
			expect(content(store)).toEqual(before);
			return identity.hubId;
		},
		{
			create: true,
			migrations: {
				...HUB_NAMESPACES,
				...Object.fromEntries(EXTENDED.map((name) => [name, path.join(earlier, name)])),
			},
		},
	);

	const killed = spawnSync(
		process.execPath,
		["--disable-sigusr1", child, f.folder, nativeBinding],
		{ env, encoding: "utf8", maxBuffer: 65_536, windowsHide: true, shell: false, timeout: 60_000 },
	);
	expect(killed.error).toBeUndefined();
	expect(killed.stdout, killed.stderr).toBe("");
	expect(killed.signal ?? killed.status, killed.stderr).toBe(
		process.platform === "win32" ? 1 : "SIGKILL",
	);
	const snapshots = path.join(f.folder, "snapshots");
	const interrupted = listing(snapshots);
	expect(interrupted.map(namespace)).toEqual(["revisions"]);
	const [kept] = interrupted as [string];
	expect(kept).toContain("-unfinished-");
	const bytes = digest(path.join(snapshots, kept));
	expect(await reading(f.database, content)).toEqual({
		...before,
		applied: { ...before.applied, revisions: 2 },
	});

	const session = await f.open({ masterKey: new MasterKey(Buffer.alloc(32, 0x0b)) });
	expect(session.hubId).toBe(hubId);
	expect(content(session.store)).toEqual(after);
	session.store.read((db) => session.audit.verify(db));
	await session.close();
	// The run that got through goes on with the killed run's copy, which now has a time.
	const copies = listing(snapshots);
	expect(copies).toEqual([expect.stringMatching(/^pre-migration-revisions-[0-9]+-/)]);
	const [copy] = copies as [string];
	expect(copy.split("-").at(-1)).toBe(kept.split("-").at(-1));
	expect(digest(path.join(snapshots, copy))).toBe(bytes);

	// Put into another data folder, it is the hub from before the upgrade.
	const again = fixture();
	copyFileSync(path.join(snapshots, copy), again.database);
	expect(await reading(again.database, content)).toEqual(before);
	const reopened = await again.open({ masterKey: new MasterKey(Buffer.alloc(32, 0x0b)) });
	expect(reopened.hubId).toBe(hubId);
	expect(content(reopened.store)).toEqual(after);
});
