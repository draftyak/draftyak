import type { DeviceCapability } from "@draftyak/protocol/entities/device";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { PolicyFixture } from "./policy-fixture.ts";

requireLoopbackNetworkGuard();
vi.mock("../../src/policy/classification.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/policy/classification.ts")>();
	const { withStandInNames } = await import("./names.ts");
	return {
		...actual,
		classifyEndpoint: (...input: Parameters<typeof actual.classifyEndpoint>) =>
			withStandInNames(() => actual.classifyEndpoint(...input)),
	};
});
const { enrollRecovery } = await import("../m4-device-authority/asking.ts");
const { envelope, tamper } = await import("../m4-pending-admin/fixture.ts");
const { native } = await import("../m4-pending-admin/service-fixture.ts");
const { ENDPOINTS, PROVIDER_NAME, policyFixture, serverAt } = await import("./policy-fixture.ts");
const { advanceEpochForRestore } = await import("../../src/identity/devices.ts");

const LOOSEN = "policy.routing-loosen";
const AUTO = "policy.auto-draft-enable";
const APPROVER: readonly DeviceCapability[] = ["read", "draft", "organize", "approve"];
const TABLES = ["native_provider_consents", "native_auto_drafts"] as const;
const ENDS = ["provider_consent.revoke", "auto_draft.disable"] as const;
const [BOTH, NEITHER] = [
	{ consent: true, drafting: true },
	{ consent: false, drafting: false },
];
type Ids = readonly [account: string, instance: string];
type Row = Readonly<Record<"account_id" | "instance_id" | "payload" | "mac", string>>;

let p: PolicyFixture;
/** The device whose rights change; the hub's first device stays as it is. */
let desktop: TestDevice;
beforeEach(async () => {
	p = await policyFixture();
	// One more, because no right is taken that only the asking device would keep.
	await p.desktop();
	desktop = await p.desktop();
});
afterEach(() => p.close());

/** An account and a provider at its own address, which needs a consent and may then draft by itself. */
const pair = (): Ids => [p.f.createAccount(), p.providers.put()];
/** Lets the provider have the account's mail and draft by itself, each with an approval. */
async function allow(device: TestDevice, ids: Ids): Promise<void> {
	await p.approve(LOOSEN, ids, device);
	await p.approve(AUTO, ids, device);
}
/** What counts now. */
const state = ([accountId, instanceId]: Ids) => ({
	consent: p.covers({
		accountId,
		instanceId,
		profileId: "messages-api-v1",
		provider: "gmail",
		providerName: PROVIDER_NAME,
		endpoint: ENDPOINTS.own,
		destination: "cloud-no-train",
		training: "no-train",
	}),
	drafting: p.drafting(accountId)?.instanceId === instanceId,
});
const rows = (): Row[][] =>
	p.f.session.store.read((db) =>
		TABLES.map((table) => db.all<Row>(`SELECT * FROM main.${table} ORDER BY account_id`)),
	);
/** Writes rows past the hub, as somebody with the open database could. */
const putBack = (held: Row[][]): void =>
	p.f.session.store.write((db) => {
		for (const [index, table] of TABLES.entries())
			for (const { account_id, instance_id, payload, mac } of held[index] ?? [])
				db.run(`INSERT OR REPLACE INTO main.${table} VALUES(?,?,?,?)`, [
					account_id,
					instance_id,
					payload,
					mac,
				]);
	});
const administers = ({ peer }: TestDevice): boolean => {
	try {
		p.f.session.store.read((db) => p.f.native.authorizer.requirePeerDevice(db, peer, "admin"));
		return true;
	} catch {
		return false;
	}
};
/** The two events that end what `allow` stored, consent first. */
const ends = ([account, instance]: Ids, actor: string | null) =>
	ENDS.map((action) => ({ action, refs: { account, instance }, actor }));
/**
 * Tries to take the right while the log takes no such event: nothing at all changes. A PIN is
 * checked before that, and its own event stays.
 */
async function refused(
	action: string,
	take: () => unknown,
	checked: readonly string[] = [],
): Promise<void> {
	const now = () => ({
		log: p.f.auditLog().trimEnd().split("\n"),
		rows: rows(),
		told: p.told(),
	});
	const before = now();
	tamper(
		p.f,
		`CREATE TRIGGER dytest_refusal BEFORE INSERT ON audit_events WHEN NEW.action='${action}' BEGIN SELECT RAISE(ABORT,'DYTEST'); END`,
	);
	await expect((async () => take())()).rejects.toMatchObject({ code: "UNAVAILABLE" });
	const after = now();
	const added = after.log.splice(before.log.length);
	expect(added.map((line) => (JSON.parse(line) as { action: string }).action)).toEqual(checked);
	expect(after).toEqual(before);
	expect(administers(desktop)).toBe(true);
	tamper(p.f, "DROP TRIGGER dytest_refusal");
}

describe("what a device approved for a provider, once it may no longer administer the hub", () => {
	it("ends with that right, each with its own event, and other devices' approvals stay", async () => {
		const [mine, others] = [pair(), pair()];
		await allow(desktop, mine);
		await allow(p.f.device, others);
		// Another device has decided anew for this account since.
		const [account, first, second] = [
			p.f.createAccount(),
			p.providers.put(serverAt("local")),
			p.providers.put(serverAt("local")),
		];
		await p.approve(AUTO, [account, first], desktop);
		await p.approve(AUTO, [account, second]);
		const before = { events: p.events().length, rows: rows(), told: p.told().length };

		await p.narrow(desktop, APPROVER);
		expect(p.events().slice(before.events)).toEqual(ends(mine, native.idOf(p.f.device)));
		expect(p.told().slice(before.told)).toEqual([mine[0], mine[0]]);
		expect(rows()).toEqual(
			before.rows.map((table) => table.filter(({ account_id }) => account_id !== mine[0])),
		);
		expect([state(mine), state(others)]).toEqual([NEITHER, BOTH]);
		expect(p.drafting(account)).toMatchObject({ instanceId: second });
	});

	it("doesn't come back with that right, nor do its old rows: only a new approval counts", async () => {
		const ids = pair();
		await allow(desktop, ids);
		expect(state(ids)).toEqual(BOTH);
		const old = rows();
		const again = await p.narrow(desktop, APPROVER);
		await p.restoreRights(desktop);
		expect(administers(again)).toBe(true);
		expect(state(ids)).toEqual(NEITHER);
		putBack(old);
		expect(rows()).toEqual(old);
		expect(state(ids)).toEqual(NEITHER);

		await p.approve(LOOSEN, ids, again);
		expect(state(ids)).toEqual({ consent: true, drafting: false });
		await p.approve(AUTO, ids, again);
		expect(state(ids)).toEqual(BOTH);
	});

	it("ends also while its row can't be read or is gone", async () => {
		const [gone, later] = [pair(), pair()];
		await allow(desktop, gone);
		const taken = rows();
		tamper(p.f, TABLES.map((table) => `DELETE FROM ${table};`).join(""));
		p.f.time.wall += 60_000;
		await allow(desktop, later);
		// With the clock set back, these two were approved in the future and don't count for now.
		p.f.time.wall -= 30_000;
		expect(state(later)).toEqual(NEITHER);
		const before = p.events().length;
		await p.narrow(desktop, APPROVER);
		p.f.time.wall += 30_000;
		await p.restoreRights(desktop);
		putBack(taken);
		expect([state(gone), state(later)]).toEqual([NEITHER, NEITHER]);
		const by = native.idOf(p.f.device);
		const [endedFirst, endedLater] = [ends(gone, by), ends(later, by)];
		expect(p.events().slice(before)).toEqual(
			[0, 1].flatMap((kind) => [endedFirst[kind], endedLater[kind]]),
		);
	});

	it.each([
		["", ""],
		[", also while its row can't be read", "UPDATE native_auto_drafts SET payload='{'"],
		[", also while its row is gone", "DELETE FROM native_auto_drafts"],
	])("takes with it the drafting that another device let its provider do%s", async (_, change) => {
		const ids = pair();
		await p.approve(LOOSEN, ids, desktop);
		await p.approve(AUTO, ids);
		expect(state(ids)).toEqual(BOTH);
		if (change) tamper(p.f, change);
		const before = p.events().length;
		await p.narrow(desktop, APPROVER);
		expect(p.events().slice(before)).toEqual(ends(ids, native.idOf(p.f.device)));
		expect(rows()).toEqual([[], []]);
		expect(state(ids)).toEqual(NEITHER);
		await p.restoreRights(desktop);
		expect(state(ids)).toEqual(NEITHER);
		await p.approve(LOOSEN, ids);
		expect(state(ids)).toEqual({ consent: true, drafting: false });
		await p.approve(AUTO, ids);
		expect(state(ids)).toEqual(BOTH);
	});

	it("leaves the drafting that another device approved for a provider on this computer", async () => {
		const ids = pair();
		await p.approve(LOOSEN, ids, desktop);
		// Its server has moved here since, where it needs no consent.
		p.providers.change(ids[1], serverAt("local"));
		await p.approve(AUTO, ids);
		const before = { events: p.events().length, rows: rows() };
		await p.narrow(desktop, APPROVER);
		const [consentEnded] = ends(ids, native.idOf(p.f.device));
		expect(p.events().slice(before.events)).toEqual([consentEnded]);
		expect(rows()).toEqual([[], before.rows[1]]);
		expect(p.drafting(ids[0])).toMatchObject({ instanceId: ids[1], destination: "local" });
	});

	it("stays when the device loses any other right", async () => {
		const ids = pair();
		await allow(desktop, ids);
		const before = p.events();
		await p.narrow(desktop, ["read", "approve", "admin"]);
		expect(state(ids)).toEqual(BOTH);
		expect(p.events()).toEqual(before);
	});

	it.each([
		["another device", ["pin.verified"]],
		["the hub's own surface", []],
		["the start of a recovery", []],
	] as const)("ends with its revocation by %s, or neither does", async (by, checked) => {
		const [mine, others] = [pair(), pair()];
		await allow(desktop, mine);
		await allow(p.f.device, others);
		const before = p.events().length;
		const told = p.told();
		const { recovery, revocation } = p.authority();
		const [device, code] = [native.idOf(desktop), await enrollRecovery(p.f.session)];
		const revoke = async () => {
			if (by === "another device")
				return revocation.revoke(p.f.device.peer, { device, pin: native.PIN });
			if (by === "the hub's own surface") return revocation.revokeFromCli(device);
			return recovery.start(code, device);
		};
		for (const action of ENDS) await refused(action, revoke, checked);
		expect([state(mine), state(others)]).toEqual([BOTH, BOTH]);

		await revoke();
		const actor = by === "another device" ? native.idOf(p.f.device) : null;
		expect(p.events().slice(before)).toEqual(ends(mine, actor));
		expect(p.told()).toEqual([...told, mine[0], mine[0]]);
		expect([state(mine), state(others)]).toEqual([NEITHER, BOTH]);
		expect(rows().map((table) => table.map(({ account_id }) => account_id))).toEqual([
			[others[0]],
			[others[0]],
		]);
	});

	it("doesn't count for the same device when a restored hub confirms it again", async () => {
		const ids = pair();
		await allow(desktop, ids);
		p.f.session.store.write((tx) => {
			tx.run("DELETE FROM main.approval_pins WHERE user_id=?", [native.owner(p.f.native)]);
			advanceEpochForRestore(p.f.session.devices, tx);
		});
		const approver = await native.bootstrap(p.f.native);
		const { id } = p.service.open(approver.peer, {
			kind: "pair-confirm",
			ids: [native.idOf(desktop)],
			preset: "desktop",
		});
		const asked = p.service.challenge(approver.peer, { kind: "pair-confirm.v1", id });
		await p.service.accept(approver.peer, "pair-confirm.v1", envelope(asked, approver));
		expect(administers(desktop)).toBe(true);
		expect(state(ids)).toEqual(NEITHER);
	});

	it.each(ENDS)("stays, as does that right, if the log can't take %s", async (action) => {
		const ids = pair();
		await allow(desktop, ids);
		const narrowed = { device: native.idOf(desktop), capabilities: APPROVER };
		const narrow = () => p.authority().capabilities.narrow(p.f.device.peer, narrowed);
		await refused(action, narrow);
		expect(state(ids)).toEqual(BOTH);
		narrow();
		expect(administers(desktop)).toBe(false);
		expect(state(ids)).toEqual(NEITHER);
	});
});
