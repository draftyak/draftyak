import { randomBytes } from "node:crypto";
import { AuditEvent } from "@draftyak/protocol/entities/audit";
import { CONFIRMATION_PRESETS } from "@draftyak/protocol/entities/device";
import Database from "better-sqlite3-multiple-ciphers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { DevicePage, DeviceRecord, MailboxPage } from "../../src/api/list-reads.ts";
import { nativeHttpResponseBytes } from "../../src/api/native-http.ts";
import { createNativeApiRouter, type NativeApiRouter } from "../../src/api/router.ts";
import type { AuditPage } from "../../src/audit/chain.ts";
import { CAPABILITY_BITS } from "../../src/authz/decide.ts";
import type { NativeDevicePeer } from "../../src/authz/native-peer.ts";
import { revokePinScope } from "../../src/authz/scopes.ts";
import { insertCandidate } from "../../src/identity/devices-rows.ts";
import { systemClock } from "../../src/kernel/clock.ts";
import { newId } from "../../src/kernel/ids.ts";
import { mailboxSetup } from "../channels-gmail/mailbox-setup.ts";
import { type SchedulingFixture, schedulingFixture } from "../m4-scheduling/scheduling-fixture.ts";
import { native } from "../outbox/propose-fixture.ts";
import { nativeBinding } from "../store/helpers.ts";

const DEVICES = "/api/v1/devices";
const AUDIT = "/api/v1/audit";
const MAILBOXES = "/api/v1/mailboxes";
const LISTS = [
	[DEVICES, "afterId", "beforeId"],
	[AUDIT, "beforeId", "afterId"],
	[MAILBOXES, "afterId", "beforeId"],
] as const;
const decoder = new TextDecoder();

let f: SchedulingFixture;
let api: NativeApiRouter;
let phone: native.TestDevice;
let revoked: native.TestDevice;
beforeAll(async () => {
	f = await schedulingFixture();
	api = createNativeApiRouter(f.session);
	phone = await f.pairPhone();
	revoked = await f.pairPhone();
	await revoke(revoked);
}, 120_000);
afterEach(() => {
	vi.restoreAllMocks();
});
afterAll(() => f?.close());

const hub = (): native.NativeFixture => f.expiry.base.native;
const desktop = (): native.TestDevice => f.expiry.base.device;
const owner = (): string => native.owner(hub());
const refusal = (status: number, code: string) => ({ status, body: { code } });
async function revoke(device: native.TestDevice): Promise<void> {
	const id = native.idOf(device);
	const { pins, registry, store } = hub();
	const proof = await pins.verify(owner(), native.PIN, revokePinScope(id));
	store.write((tx) =>
		registry.revoke(tx, id, { kind: "device", id: native.idOf(desktop()), proof }),
	);
}

function call(peer: NativeDevicePeer, method: string, path: string, sent?: Uint8Array) {
	const { status, body } = api.dispatch(peer, method, path, sent);
	return { status, body: JSON.parse(decoder.decode(body)) as unknown };
}
const get = (path: string) => call(desktop().peer, "GET", path);
/** Every page of a list, each asked for with the position the one before it gave. */
function pages<Page extends { readonly nextId: string | null }>(path: string, name: string) {
	const found: Page[] = [];
	let query = "";
	for (;;) {
		const { status, body } = get(`${path}${query}`);
		expect(status).toBe(200);
		const page = body as Page;
		found.push(page);
		if (page.nextId === null) return found;
		query = `?${name}=${page.nextId}`;
	}
}
const devicePages = () => pages<DevicePage>(DEVICES, "afterId");
const devices = (): DeviceRecord[] => devicePages().flatMap((page) => page.devices);

type Keys = Pick<native.TestDevice, "transportSpkiSha256" | "signingKey">;
const keys = (): Keys => ({
	transportSpkiSha256: randomBytes(32).toString("hex"),
	signingKey: `MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE${randomBytes(64).toString("base64url")}`,
});
/** The row a claim leaves until somebody confirms the device; nobody owns a first-run claim. */
function claim(userId: string | null, of: Keys = keys(), name = "DYTEST waiting"): string {
	const id = newId();
	const { store, registry } = hub();
	const { epoch } = registry.currentState();
	store.write((tx) =>
		insertCandidate(store, tx, {
			id,
			userId,
			name,
			spkiSha256: of.transportSpkiSha256,
			approvalKey: of.signingKey,
			window: userId === null ? "sidecar" : "pairing",
			epoch,
			at: Date.now(),
		}),
	);
	return id;
}

/** A confirmed device whose row says that it has test keys, which no pairing writes. */
function storeTestKeys(of: Keys): string {
	const id = newId();
	const { store, registry } = hub();
	const { epoch } = registry.currentState();
	store.write((tx) =>
		tx.run(
			"INSERT INTO main.devices(id,user_id,role,name,spki_sha256,approval_key,key_class,claim_window,paired_epoch,paired_at,capabilities,confirmed_epoch,confirmed_via,confirmed_preset,confirmed_at) VALUES(?,?,'device','DYTEST test keys',?,?,'dev','pairing',?,1,31,?,'recovery','desktop',1)",
			[id, owner(), of.transportSpkiSha256, of.signingKey, epoch, epoch],
		),
	);
	return id;
}

/** Another connection to the same database, as a second process has. */
function elsewhere(work: (db: Database.Database) => void): void {
	const { key, filename } = hub();
	const dbKey = key.derive("db");
	const db = new Database(filename, { nativeBinding });
	try {
		db.pragma("cipher='chacha20'");
		db.key(dbKey);
		work(db);
	} finally {
		dbKey.fill(0);
		db.close();
	}
}
/** Lets another connection commit just before the hub reads a page. */
function commitBefore(statement: string): () => number {
	const prepare = Database.prototype.prepare;
	let commits = 0;
	vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
		this: Database.Database,
		sql,
	) {
		if (commits === 0 && sql.includes(statement)) {
			commits++;
			elsewhere((db) => db.exec(`INSERT INTO users(id,created_at) VALUES('${newId()}',1)`));
		}
		return (prepare<unknown[]>).call(this, sql);
	});
	return () => commits;
}

describe("the device list", () => {
	it("shows what each of the owner's devices may do now and the keys that identify it", () => {
		const unconfirmed = keys();
		const earliest = Date.now();
		const waiting = claim(owner(), unconfirmed);
		const { epoch } = hub().registry.currentState();
		const shown = devices();
		const record = (id: string, of: Keys) => ({
			id,
			name: "DYTEST non-approver",
			keyClass: null,
			capabilities: [] as readonly string[],
			confirmedEpoch: epoch,
			revoked: false,
			pairedAt: shown.find((one) => one.id === id)?.pairedAt,
			spkiSha256: of.transportSpkiSha256,
			approvalKey: of.signingKey,
		});
		const of = (device: native.TestDevice) => record(native.idOf(device), device);
		expect(shown).toHaveLength(5);
		expect(shown).toEqual(
			expect.arrayContaining([
				{ ...of(desktop()), name: "DYTEST desktop", capabilities: CONFIRMATION_PRESETS.desktop },
				{ ...of(f.cli), capabilities: CONFIRMATION_PRESETS.cli },
				{ ...of(phone), capabilities: CONFIRMATION_PRESETS.mobile },
				{ ...of(revoked), revoked: true },
				{ ...record(waiting, unconfirmed), name: "DYTEST waiting", confirmedEpoch: null },
			]),
		);
		expect(devicePages().map((page) => page.epoch)).toEqual([epoch]);
		const pairedAt = shown.find((one) => one.id === waiting)?.pairedAt;
		expect(pairedAt).toBeGreaterThanOrEqual(earliest);
		expect(pairedAt).toBeLessThanOrEqual(Date.now());
	});

	it("shows that a device with test keys may do nothing, whatever it was confirmed for", () => {
		const of = keys();
		const id = storeTestKeys(of);
		expect(devices().find((one) => one.id === id)).toEqual({
			id,
			name: "DYTEST test keys",
			keyClass: "dev",
			capabilities: [],
			confirmedEpoch: hub().registry.currentState().epoch,
			revoked: false,
			pairedAt: 1,
			spkiSha256: of.transportSpkiSha256,
			approvalKey: of.signingKey,
		});
	});

	it("goes on after the last device shown, with at most 50 on a page", () => {
		const sizes = () => devicePages().map((page) => page.devices.length);
		for (let missing = 50 - devices().length; missing > 0; missing--) claim(owner());
		expect(sizes()).toEqual([50]);
		claim(owner());
		expect(sizes()).toEqual([50, 1]);
		for (let count = 0; count < 60; count++) claim(owner());
		expect(sizes()).toEqual([50, 50, 11]);
		const ids = devices().map(({ id }) => id);
		expect(ids).toEqual([...new Set(ids)].toSorted());
		expect(get(`${DEVICES}?afterId=${"0".repeat(26)}`)).toEqual(get(DEVICES));
		expect(get(`${DEVICES}?afterId=7${"Z".repeat(25)}`)).toEqual({
			status: 200,
			body: { epoch: hub().registry.currentState().epoch, devices: [], nextId: null },
		});
	});

	it("leaves out another owner's devices and claims that nobody owns", () => {
		const before = devices();
		const other = newId();
		hub().store.write((tx) =>
			tx.run("INSERT INTO main.users(id,created_at) VALUES(?,?)", [other, Date.now()]),
		);
		claim(other);
		claim(null);
		expect(devices()).toEqual(before);
	});

	it("fits a page of the longest names", () => {
		const last = devices().at(-1)?.id;
		for (let count = 0; count < 50; count++) claim(owner(), keys(), "\u{1f4e8}".repeat(64));
		const path = `${DEVICES}?afterId=${last}`;
		const { status, body } = api.dispatch(desktop().peer, "GET", path, undefined);
		expect(status).toBe(200);
		expect(JSON.parse(decoder.decode(body))).toMatchObject({ nextId: null });
		expect(body.byteLength).toBeGreaterThan(50 * 256);
		expect(
			nativeHttpResponseBytes({ method: "GET", path, body: undefined }, { status, body }),
		).toHaveLength(body.byteLength);
	});

	it("refuses a page while another connection writes", () => {
		const before = get(DEVICES);
		const commits = commitBefore("ORDER BY d.id LIMIT ?");
		expect(get(DEVICES)).toEqual(refusal(503, "UNAVAILABLE"));
		expect(commits()).toBe(1);
		expect(get(DEVICES)).toEqual(before);
	});

	it("refuses the page a damaged device is on instead of leaving the device out", () => {
		const last = devices().at(-1)?.id;
		const damaged = keys();
		claim(owner(), { ...damaged, signingKey: `${damaged.signingKey.slice(0, -1)}B` });
		expect(get(`${DEVICES}?afterId=${last}`)).toEqual(refusal(503, "UNAVAILABLE"));
		expect(get(DEVICES).status).toBe(200);
	});

	it("comes only from a live handle of the registry's own store", () => {
		const { registry, store } = hub();
		const copied = () =>
			store.read((db) => registry.page({ get: db.get.bind(db), all: db.all.bind(db) }, null));
		expect(copied).toThrow("UNAVAILABLE");
	});
});

describe("the audit list", () => {
	const event = (action = "device.claimed"): AuditEvent => ({
		id: newId(),
		at: Date.now(),
		action,
		actor: { kind: "device", id: native.idOf(desktop()) },
		refs: { device: newId() },
	});
	const record = (events: readonly AuditEvent[]): void =>
		hub().store.write((tx) => {
			for (const one of events) hub().audit.append(tx, one);
		});
	const stored = (): string[] =>
		hub()
			.store.read((db) =>
				db.all<{ id: string }>("SELECT id FROM main.audit_events ORDER BY seq DESC"),
			)
			.map(({ id }) => id);

	it("shows every event once, newest first, and records nothing itself", () => {
		const newest = event("device.revoked");
		record([...Array.from({ length: 120 }, () => event()), newest]);
		const before = stored();
		const shown = pages<AuditPage>(AUDIT, "beforeId");
		const events = shown.flatMap((page) => page.events);
		expect(events[0]).toEqual(newest);
		expect(events.map(({ id }) => id)).toEqual(before);
		expect(events.map((one) => AuditEvent.parse(one))).toEqual(events);
		expect(shown.slice(0, -1).every((page) => page.events.length === 50)).toBe(true);
		expect(stored()).toEqual(before);
	});

	it("refuses a position that is no event", () => {
		expect(get(`${AUDIT}?beforeId=${newId()}`)).toEqual(refusal(400, "INVALID_REQUEST"));
	});

	it("fits a page of the largest events", () => {
		const refs = Object.fromEntries(
			Array.from({ length: 32 }, (_, index) => [`r${String(index).padStart(31, "0")}`, newId()]),
		);
		record(
			Array.from({ length: 50 }, () => ({
				...event("a".repeat(64)),
				at: Number.MAX_SAFE_INTEGER,
				actor: { kind: "browser", id: newId() },
				refs,
			})),
		);
		const { status, body } = api.dispatch(desktop().peer, "GET", AUDIT, undefined);
		expect(status).toBe(200);
		expect(body.byteLength).toBeGreaterThan(50 * 32 * 60);
		expect(
			nativeHttpResponseBytes({ method: "GET", path: AUDIT, body: undefined }, { status, body }),
		).toHaveLength(body.byteLength);
	});

	it("refuses a page while another connection writes", () => {
		const before = get(AUDIT);
		const commits = commitBefore("main.audit_events.seq>?");
		expect(get(AUDIT)).toEqual(refusal(503, "UNAVAILABLE"));
		expect(commits()).toBe(1);
		expect(get(AUDIT)).toEqual(before);
	});

	it("refuses a page of a changed log instead of showing it", () => {
		const before = get(AUDIT);
		const shift = (sql: string) =>
			elsewhere((db) => {
				db.exec("DROP TRIGGER IF EXISTS audit_no_update");
				db.exec(`UPDATE audit_events SET ${sql} WHERE id='${stored()[0]}'`);
			});
		shift("at=at-1");
		expect(get(AUDIT)).toEqual(refusal(503, "UNAVAILABLE"));
		shift("at=at+1");
		expect(get(AUDIT)).toEqual(before);
	});
});

describe("the mailbox list", () => {
	const all = () => pages<MailboxPage>(MAILBOXES, "afterId").flatMap((page) => page.mailboxes);

	it("says how current each Gmail mailbox is, and why one has stopped", () => {
		const { key, store } = hub();
		const setup = mailboxSetup(f.session, key, systemClock);
		const plugin = setup.install("channel-gmail");
		const connect = (alias: string, pluginInstanceId = plugin) =>
			setup.connect({ alias, pluginInstanceId });
		const [current, stopped, renewed, unread] = [
			connect("dytest-current"),
			connect("dytest-stopped"),
			connect("dytest-renewed"),
			connect("dytest-unread"),
		];
		connect("dytest-other", setup.install("channel-slack"));
		const shown = (
			accountId: string,
			generation: number,
			syncedAt: number | null = null,
			stopCode: string | null = null,
		) => ({ accountId, generation, syncedAt, stopCode });
		const four = [current, stopped, renewed, unread].map(({ id }) => id).toSorted();
		expect(all()).toEqual(four.map((id) => shown(id, 1)));

		store.write((tx) => {
			for (const [id, syncedAt, stopCode] of [
				[current.id, 1_700_000_000_000, null],
				[stopped.id, 1_600_000_000_000, "AUTH_REVOKED"],
				[renewed.id, 1_500_000_000_000, "AUTH_REVOKED"],
			] as const)
				tx.run(
					"INSERT INTO main.gmail_sync_state(account_id,user_id,generation,history_id,synced_at,stop_code) VALUES(?,?,1,'100',?,?)",
					[id, owner(), syncedAt, stopCode],
				);
		});
		// What stopped an earlier connection says nothing about this one.
		setup.change(renewed, {}, true);
		expect(new Map(all().map((one) => [one.accountId, one]))).toEqual(
			new Map(
				[
					shown(current.id, 1, 1_700_000_000_000),
					shown(stopped.id, 1, 1_600_000_000_000, "AUTH_REVOKED"),
					shown(renewed.id, 2),
					shown(unread.id, 1),
				].map((one) => [one.accountId, one]),
			),
		);

		for (let more = 4; more < 51; more++) connect(`dytest-more-${more}`);
		const sizes = pages<MailboxPage>(MAILBOXES, "afterId").map((page) => page.mailboxes.length);
		expect(sizes).toEqual([50, 1]);
		expect(new Set(all().map(({ accountId }) => accountId)).size).toBe(51);
		setup.close();
	});

	it("is there for every device that may read", () => {
		for (const { peer } of [f.cli, phone])
			expect(call(peer, "GET", MAILBOXES)).toEqual(get(MAILBOXES));
	});
});

describe.each(LISTS)("%s", (path, name, other) => {
	it("answers only a device that has the right for it", async () => {
		const unknown = await native.device(hub());
		const waiting = await native.device(hub());
		claim(owner(), waiting);
		const readers = path === MAILBOXES ? [] : [f.cli, phone];
		const refused = [...readers, revoked, waiting, unknown];
		for (const query of ["", `?${name}=${newId()}`])
			for (const { peer } of refused)
				expect(call(peer, "GET", `${path}${query}`)).toEqual(refusal(403, "FORBIDDEN"));
	});

	it("takes one position and nothing else", () => {
		const page = get(path).body as Partial<DevicePage & AuditPage & MailboxPage>;
		const id = (page.devices ?? page.events)?.[0]?.id ?? page.mailboxes?.[0]?.accountId;
		if (!id) throw new Error("DYTEST empty list");
		expect(get(`${path}?${name}=${id}`).status).toBe(200);
		for (const query of [
			"",
			name,
			`${name}=`,
			`${name}=null`,
			`${name}=${id.toLowerCase()}`,
			`${name}=${id}0`,
			`${name}=%30${id.slice(1)}`,
			`${name}=${id}#`,
			`${name}=${id}&`,
			`${name}=${id}&${name}=${id}`,
			`${name}=${id}&limit=1`,
			`limit=1&${name}=${id}`,
			`${other}=${id}`,
		])
			expect(get(`${path}?${query}`), query).toEqual(refusal(400, "INVALID_REQUEST"));
	});

	it("can only be read", () => {
		for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "get"])
			expect(call(desktop().peer, method, path), method).toEqual(refusal(400, "INVALID_REQUEST"));
		for (const sent of [new Uint8Array(), Buffer.from("{}")])
			expect(call(desktop().peer, "GET", path, sent)).toEqual(refusal(400, "INVALID_REQUEST"));
		for (const below of ["/", `/${newId()}`])
			expect(get(`${path}${below}`)).toEqual(refusal(404, "NOT_FOUND"));
	});
});

it("gives a desktop no further page once it may not administer the hub", async () => {
	const { audit, store } = hub();
	store.write((tx) => {
		for (let count = 0; count < 51; count++)
			audit.append(tx, {
				id: newId(),
				at: Date.now(),
				action: "device.claimed",
				actor: { kind: "hub", id: null },
				refs: { device: newId() },
			});
	});
	const second = await f.pairDesktop();
	const ask = (path: string) => call(second.peer, "GET", path);
	const { nextId } = ask(AUDIT).body as AuditPage;
	const paths = [
		AUDIT,
		`${AUDIT}?beforeId=${nextId}`,
		DEVICES,
		`${DEVICES}?afterId=${native.idOf(desktop())}`,
	];
	const statuses = () => paths.map((path) => ask(path).status);
	const allow = (rights: number) =>
		store.write((tx) =>
			tx.run("UPDATE main.devices SET capabilities=? WHERE id=?", [rights, native.idOf(second)]),
		);
	const { read, draft, organize, approve, admin } = CAPABILITY_BITS;
	expect(statuses()).toEqual([200, 200, 200, 200]);
	allow(read | draft | organize | approve);
	expect(statuses()).toEqual([403, 403, 403, 403]);
	allow(admin);
	expect(statuses()).toEqual([200, 200, 200, 200]);
	await revoke(second);
	expect(paths.map((path) => ask(path))).toEqual(Array(4).fill(refusal(403, "FORBIDDEN")));
	expect(paths.map((path) => get(path).status)).toEqual([200, 200, 200, 200]);
});
