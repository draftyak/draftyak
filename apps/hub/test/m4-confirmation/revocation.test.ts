import { once } from "node:events";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { DeviceHub, PairedDevice } from "./fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ deviceHub, PIN, refusal, WRONG_PIN },
	{ seedColleague, seedItem, storedItem },
	{ openEncrypted },
	{ nativeBinding },
] = await Promise.all([
	import("./fixture.ts"),
	import("./outbox-rows.ts"),
	import("../../src/store/open.ts"),
	import("../store/helpers.ts"),
]);

const DESKTOP = ["read", "draft", "organize", "approve", "admin"];
const count = (items: readonly string[], item: string): number =>
	items.filter((each) => each === item).length;

describe("revoking a device", { concurrent: false }, () => {
	let hub: DeviceHub;
	const approver = async (): Promise<PairedDevice> => {
		const device = await hub.pair();
		await hub.confirm(hub.owner, device);
		return device;
	};
	const revoke = (by: PairedDevice, device: string, pin = PIN) =>
		hub.authority.revocation.revoke(by.device.peer, { device, pin });
	beforeAll(async () => {
		hub = await deviceHub();
	});
	afterAll(async () => {
		await hub.close();
	});

	it("closes its connections and sends every message it approved back for approval", async () => {
		const lost = await approver();
		const second = await hub.connect(lost.client);
		const returned = (["APPROVED", "SCHEDULED", "RETRY_WAIT"] as const).map((state) => ({
			state,
			item: seedItem(hub, state, lost.id),
		}));
		const collecting = seedItem(hub, "PENDING_APPROVAL", lost.id);
		const sending = seedItem(hub, "SENDING", lost.id);
		const unknown = seedItem(hub, "UNKNOWN", lost.id);
		const kept = seedItem(hub, "APPROVED", hub.owner.id);
		const before = { audit: hub.audit(), outbox: hub.events("outbox.changed").length };
		const ended = [lost, second].map(({ client }) => once(client.socket, "close"));

		expect(await revoke(hub.owner, lost.id)).toEqual({ revoked: true, reapproval: 3 });
		expect([hub.held(lost), hub.held(second)]).toEqual([[], []]);
		await Promise.all(ended);
		expect(hub.held(hub.owner)).toEqual(DESKTOP);
		expect(hub.held(await hub.connect(lost.client))).toEqual([]);

		for (const { state, item } of returned)
			expect(storedItem(hub, item), state).toEqual({
				state: "NEEDS_REAPPROVAL",
				reason: "approver_revoked",
				locked: false,
				approval: state === "RETRY_WAIT" ? "consumed" : "approver_revoked",
			});
		expect(storedItem(hub, collecting)).toEqual({
			state: "PENDING_APPROVAL",
			reason: null,
			locked: true,
			approval: "approver_revoked",
		});
		// A request that may already have left can't be taken back.
		for (const [state, item] of [
			["SENDING", sending],
			["UNKNOWN", unknown],
		] as const)
			expect(storedItem(hub, item)).toEqual({
				state,
				reason: null,
				locked: true,
				approval: "consumed",
			});
		expect(storedItem(hub, kept)).toEqual({
			state: "APPROVED",
			reason: null,
			locked: true,
			approval: "live",
		});

		expect(hub.events("devices.changed").at(-1)).toEqual({
			ids: [lost.id],
			dataClass: "hub.state",
		});
		expect(
			hub
				.events("outbox.changed")
				.slice(before.outbox)
				.flatMap(({ ids }) => ids)
				.sort(),
		).toEqual([...returned.map(({ item }) => item.outbox), collecting.outbox].sort());
		const written = hub.audit().slice(before.audit.length);
		expect(
			["device.revoked", "approval.lapsed", "outbox.revoked"].map((action) =>
				count(written, action),
			),
		).toEqual([1, 3, 3]);
	});

	it("takes back another person's approval only together with the message", async () => {
		const lost = await approver();
		const colleague = seedColleague(hub);
		const returned = seedItem(hub, "APPROVED", lost.id, colleague);
		const collecting = seedItem(hub, "PENDING_APPROVAL", lost.id, colleague);
		const before = { audit: hub.audit(), outbox: hub.events("outbox.changed").length };

		expect(await revoke(hub.owner, lost.id)).toEqual({ revoked: true, reapproval: 1 });
		expect(storedItem(hub, returned)).toEqual({
			state: "NEEDS_REAPPROVAL",
			reason: "approver_revoked",
			locked: false,
			approval: "approver_revoked",
			second: "approver_revoked",
		});
		expect(storedItem(hub, collecting)).toEqual({
			state: "PENDING_APPROVAL",
			reason: null,
			locked: true,
			approval: "approver_revoked",
			second: "live",
		});
		const written = hub.audit().slice(before.audit.length);
		expect(count(written, "approval.lapsed")).toBe(3);
		const told = hub.events("outbox.changed").slice(before.outbox);
		expect(told.flatMap(({ ids }) => ids).sort()).toEqual(
			[returned.outbox, collecting.outbox].sort(),
		);
	});

	it("needs a current approver and the PIN, and changes nothing the second time", async () => {
		const lost = await approver();
		const item = seedItem(hub, "APPROVED", lost.id);
		const cli = await hub.pair();
		await hub.authority.confirmation.confirmFromCli({ device: cli.id, sas: cli.sas, pin: PIN });
		expect(await refusal(() => revoke(cli, lost.id))).toBe("CAPABILITY_MISSING");
		expect(await refusal(() => revoke(hub.owner, lost.id, WRONG_PIN))).toBe("PIN_INVALID");
		expect(await refusal(() => revoke(hub.owner, "01DYTEST000000000000000000"))).toBe(
			"DEVICE_UNKNOWN",
		);
		let ran = 0;
		const count = () => {
			ran++;
			return PIN;
		};
		for (const hostile of [
			undefined,
			{ device: lost.id },
			{ device: lost.id, pin: PIN, cli: true },
			Object.defineProperty({ device: lost.id }, "pin", { get: count, enumerable: true }),
			new Proxy({ device: lost.id, pin: PIN }, { get: count, ownKeys: () => [count()] }),
		])
			expect(
				await refusal(() => hub.authority.revocation.revoke(hub.owner.device.peer, hostile)),
			).toBe("CANDIDATE_INVALID");
		expect(ran).toBe(0);
		expect(hub.held(lost)).toEqual(DESKTOP);
		expect(storedItem(hub, item)).toMatchObject({ state: "APPROVED", approval: "live" });

		expect(await revoke(hub.owner, lost.id)).toEqual({ revoked: true, reapproval: 1 });
		const settled = hub.audit();
		expect(await revoke(hub.owner, lost.id)).toEqual({ revoked: false, reapproval: 0 });
		expect(hub.authority.revocation.revokeFromCli(lost.id)).toEqual({
			revoked: false,
			reapproval: 0,
		});
		expect(await refusal(() => revoke(lost, hub.owner.id))).toBe("PEER_REFUSED");
		expect(hub.audit()).toEqual([...settled, "pin.verified"]);
	});

	it("refuses a wrong PIN also when the log can't take it, and records only what it checked", async () => {
		const lost = await approver();
		const { filename, key } = hub.transport;
		const db = openEncrypted({ filename, nativeBinding }, key);
		const settled = hub.audit();
		try {
			for (const [statement, code, recorded] of [
				["UPDATE ON approval_pins", "PIN_REQUIRED", []],
				[
					"INSERT ON audit_events WHEN NEW.action GLOB 'device.*'",
					"PIN_INVALID",
					["pin.failed", "pin.failed"],
				],
			] as const) {
				db.exec(
					`CREATE TRIGGER dytest_fault BEFORE ${statement} BEGIN SELECT RAISE(ABORT,'DYTEST fault'); END`,
				);
				expect(await refusal(() => revoke(hub.owner, lost.id, WRONG_PIN))).toBe(code);
				db.exec("DROP TRIGGER dytest_fault");
				expect(hub.audit()).toEqual([...settled, ...recorded]);
			}
		} finally {
			db.exec("DROP TRIGGER IF EXISTS dytest_fault");
			db.close();
		}
		expect(await revoke(hub.owner, lost.id)).toEqual({ revoked: true, reapproval: 0 });
	});

	it("never removes the last approver, neither at the hub nor from its own device", async () => {
		const other = await approver();
		const { revocation } = hub.authority;
		expect(revocation.revokeFromCli(other.id)).toEqual({ revoked: true, reapproval: 0 });
		expect(hub.held(other)).toEqual([]);
		expect(await refusal(() => revocation.revokeFromCli(hub.owner.id))).toBe("LAST_APPROVER");
		expect(await refusal(() => revocation.revokeFromCli({ device: hub.owner.id }))).toBe(
			"CANDIDATE_INVALID",
		);
		const settled = hub.audit();
		expect(await refusal(() => revoke(hub.owner, hub.owner.id))).toBe("LAST_APPROVER");
		expect(hub.audit()).toEqual([...settled, "pin.verified"]);
		expect(hub.held(hub.owner)).toEqual(DESKTOP);
		const waiting = await hub.pair();
		expect(revocation.revokeFromCli(waiting.id)).toEqual({ revoked: true, reapproval: 0 });
		expect(
			await refusal(() =>
				hub.authority.confirmation.confirmFromCli({
					device: waiting.id,
					sas: waiting.sas,
					pin: PIN,
				}),
			),
		).toBe("DEVICE_REVOKED");
	});

	it("changes nothing at all when one of the messages fails its check", async () => {
		const lost = await approver();
		const good = seedItem(hub, "APPROVED", lost.id);
		const bad = seedItem(hub, "APPROVED", lost.id);
		const mac = (value: string): void =>
			hub.session.store.write((tx) => {
				tx.run("UPDATE main.outbox SET mac=? WHERE id=?", [value, bad.outbox]);
			});
		const original = hub.session.store.read((db) =>
			db.get<{ mac: string }>("SELECT mac FROM main.outbox WHERE id=?", [bad.outbox]),
		)?.mac;
		mac("0".repeat(64));
		const settled = hub.audit();
		expect(await refusal(() => revoke(hub.owner, lost.id))).toBe("UNAVAILABLE");
		expect(hub.audit()).toEqual([...settled, "pin.verified"]);
		expect(hub.held(lost)).toEqual(DESKTOP);
		expect(storedItem(hub, good)).toMatchObject({ state: "APPROVED", approval: "live" });
		mac(original ?? "");
		expect(await revoke(hub.owner, lost.id)).toEqual({ revoked: true, reapproval: 2 });
	});

	it("answers an approver that revokes itself before closing its connection", async () => {
		const leaving = await approver();
		const { socket } = leaving.client;
		const ended = once(socket, "close");
		expect(await revoke(leaving, leaving.id)).toEqual({ revoked: true, reapproval: 0 });
		expect(hub.held(leaving)).toEqual([]);
		expect(socket.destroyed).toBe(false);
		await ended;
	});
});
