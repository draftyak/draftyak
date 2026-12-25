import { copyFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditChain } from "../../src/audit/chain.ts";
import { HubIdentity } from "../../src/identity/hub-key.ts";
import { newId } from "../../src/kernel/ids.ts";
import { migrateHubStore, openHubStore } from "../../src/kernel/namespaces.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import type { EgressPolicy } from "../../src/plugins/broker/network/index.ts";
import { createTestRoutes } from "../../src/plugins/broker/network/test-routes.ts";
import { HubStore } from "../../src/store/store.ts";
import { createTlsFixture } from "../plugins/broker/tls-fixture.ts";
import {
	expectErased,
	listing,
	nativeBinding,
	refusal,
	type SessionFixture,
	sessionFixture,
} from "./session-helpers.ts";

const MARK = "hub.made_for_tests";
const limited: EgressPolicy = { deniedAddresses: ["192.0.2.1"], deniedPorts: [] };
const NOTHING: EgressPolicy = { deniedAddresses: [], deniedPorts: [] };
let ca: string;
let f: SessionFixture;
beforeAll(async () => {
	({ ca } = await createTlsFixture());
});
beforeEach(() => {
	f = sessionFixture();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await f.remove();
});

function testNetwork(signal: AbortSignal = new AbortController().signal): EgressPolicy {
	return { ...NOTHING, testRoutes: createTestRoutes({ ports: { "mail.example": 1 }, ca, signal }) };
}

/** Every entry of the audit log, after its chain was checked. */
const actions = (session: HubSession): string[] =>
	session.store
		.read((db) => session.audit.exportVerifiedJsonl(db))
		.jsonl.split("\n")
		.filter((line) => line !== "")
		.map((line) => (JSON.parse(line) as { action: string }).action);

/** What the closed folder holds: its files, and the schema and the audit log of its database. */
function contents(): unknown {
	const store = new HubStore({ filename: f.database, nativeBinding, masterKey: f.key() });
	try {
		return store.read((db) => [
			listing(f.folder),
			db.all("SELECT type, name, sql FROM main.sqlite_schema ORDER BY type, name"),
			db.all("SELECT * FROM main.audit_events ORDER BY seq"),
		]);
	} finally {
		store.close();
	}
}

/** A store as an interrupted first run leaves it: all tables, no identity yet. */
async function interrupted(entry?: string): Promise<void> {
	const key = f.key();
	const store = openHubStore({ filename: f.database, nativeBinding, masterKey: key, create: true });
	const audit = new AuditChain(key.derive("audit"));
	try {
		await migrateHubStore(store);
		if (entry !== undefined)
			store.write((tx) =>
				audit.append(tx, {
					id: newId(1),
					at: 1,
					action: entry,
					actor: { kind: "hub", id: null },
					refs: {},
				}),
			);
	} finally {
		audit.destroy();
		store.close();
	}
}

describe("a data folder", () => {
	it.each([
		["a test hub", "TEST_DATA_FOLDER", testNetwork, () => undefined],
		["a test hub", "TEST_DATA_FOLDER", testNetwork, () => limited],
		["a normal hub", "REAL_DATA_FOLDER", () => undefined, testNetwork],
		["a normal hub", "REAL_DATA_FOLDER", () => limited, testNetwork],
	])(
		"of %s is refused with %s by the other kind, and stays as it was",
		async (_, code, own, other) => {
			const started = (network: EgressPolicy | undefined) =>
				network === undefined ? {} : { networkPolicy: network };
			const made = await f.open(started(own()));
			await made.close();
			const before = contents();
			const migrate = vi.spyOn(HubStore.prototype, "upgrade");
			const key = f.key();
			expect((await refusal(f.open({ masterKey: key, ...started(other()) }))).code).toBe(code);
			expectErased(key);
			expect(migrate).not.toHaveBeenCalled();
			expect(contents()).toEqual(before);
			const again = await f.open(started(own()));
			expect(again.hid).toBe(made.hid);
		},
	);

	it("of a test hub is marked once, before anything else is in it", async () => {
		const first = await f.open({ networkPolicy: testNetwork() });
		expect(actions(first)).toEqual([MARK]);
		await first.close();
		const second = await f.open({ networkPolicy: testNetwork() });
		expect(actions(second)).toEqual([MARK]);
	});

	it("of a normal hub has no mark", async () => {
		const session = await f.open({ networkPolicy: limited });
		expect(actions(session)).toEqual([]);
	});

	it("of a test hub stays one in a copy", async () => {
		await (await f.open({ networkPolicy: testNetwork() })).close();
		const copy = sessionFixture();
		try {
			copyFileSync(f.database, copy.database);
			const masterKey = f.key();
			expect((await refusal(copy.open({ masterKey }))).code).toBe("TEST_DATA_FOLDER");
			await copy.open({ masterKey: f.key(), networkPolicy: testNetwork() });
		} finally {
			await copy.remove();
		}
	});
});

describe("an interrupted first run", () => {
	it("belongs to nobody, so a test hub may finish it", async () => {
		await interrupted();
		const session = await f.open({ networkPolicy: testNetwork() });
		expect(actions(session)).toEqual([MARK]);
	});

	it("belongs to a normal hub that wrote to its audit log", async () => {
		await interrupted("pin.initialized");
		const error = await refusal(f.open({ networkPolicy: testNetwork() }));
		expect(error.code).toBe("REAL_DATA_FOLDER");
	});

	it("belongs to a test hub from its mark on", async () => {
		vi.spyOn(HubIdentity, "loadOrCreate").mockRejectedValueOnce(new Error("DYTEST stopped"));
		const stopped = await refusal(f.open({ networkPolicy: testNetwork() }));
		expect(stopped.code).toBe("IDENTITY_UNAVAILABLE");
		expect((await refusal(f.open())).code).toBe("TEST_DATA_FOLDER");
		const session = await f.open({ networkPolicy: testNetwork() });
		expect(actions(session)).toEqual([MARK]);
	});
});

describe("a policy that got lost or was made up", () => {
	const ended = (): EgressPolicy => {
		const end = new AbortController();
		const network = testNetwork(end.signal);
		end.abort();
		return network;
	};
	it.each<[string, () => unknown]>([
		["undefined", () => undefined],
		["null", () => null],
		["no fields", () => ({})],
		["routes that nobody made", () => ({ ...NOTHING, testRoutes: {} })],
		["a copy of the routes", () => ({ ...NOTHING, testRoutes: { ...testNetwork().testRoutes } })],
		["routes that have ended", ended],
		["a proxy", () => new Proxy(testNetwork(), {})],
	])("never opens the hub with the usual one: %s", async (_, network) => {
		const key = f.key();
		const opening = f.open({ masterKey: key, networkPolicy: network() as EgressPolicy });
		expect((await refusal(opening)).code).toBe("SESSION_OPTIONS");
		expectErased(key);
		expect(listing(f.folder)).toEqual([]);
	});
});
