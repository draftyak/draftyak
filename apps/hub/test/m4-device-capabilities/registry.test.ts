import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CapabilityChange } from "../../src/identity/devices.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { DeviceHub, PairedDevice } from "../m4-confirmation/fixture.ts";

requireLoopbackNetworkGuard();
const [{ deviceHub, PIN, refusal }, { APPROVER, DESKTOP, MOBILE, recorded, writeRights }] =
	await Promise.all([import("../m4-confirmation/fixture.ts"), import("./rights.ts")]);

const UNKNOWN = "01HZZZZZZZZZZZZZZZZZZZZZZZ";

// Each service refuses these before it asks; the registry holds them for whoever asks.
describe("a change of rights in the device registry", { concurrent: false }, () => {
	let hub: DeviceHub;
	const confirmed = async (preset: "desktop" | "mobile" = "desktop"): Promise<PairedDevice> => {
		const device = await hub.pair();
		await hub.confirm(hub.owner, device, preset);
		return device;
	};
	const change = (device: PairedDevice, from: unknown, to: unknown, more: object = {}): void => {
		const asked = { device: device.id, from, to, admin: hub.owner.id, ...more } as CapabilityChange;
		const { devices, store } = hub.session;
		store.write((tx) => devices.changeCapabilities(tx, asked));
	};
	const refuses = (...values: Parameters<typeof change>) => refusal(() => change(...values));
	beforeEach(async () => {
		hub = await deviceHub();
	});
	afterEach(async () => {
		await hub.close();
	});

	it("refuses what isn't one step up or down, and an unknown, waiting or revoked device", async () => {
		const phone = await confirmed("mobile");
		const waiting = await hub.pair();
		const revoked = await confirmed("mobile");
		await hub.authority.revocation.revoke(hub.owner.device.peer, { device: revoked.id, pin: PIN });
		for (const [from, to, more] of [
			[MOBILE, []],
			[MOBILE, MOBILE],
			[MOBILE, ["read", "approve"]],
			[MOBILE, ["root"]],
			[MOBILE, "read"],
			[MOBILE, ["read"], { operation: "operation" }],
			[MOBILE, ["read"], { reason: "lost" }],
		] as const)
			expect(await refuses(phone, from, to, more), String(to)).toBe("CANDIDATE_INVALID");
		expect(await refuses(phone, MOBILE, ["read"], { device: UNKNOWN })).toBe("DEVICE_UNKNOWN");
		expect(await refuses(waiting, MOBILE, ["read"])).toBe("DEVICE_PENDING");
		expect(await refuses(revoked, MOBILE, ["read"])).toBe("DEVICE_REVOKED");
		expect(recorded(hub)).toEqual([]);
	});

	it("needs a current admin of another device who holds what it gives", async () => {
		const [device, phone, revoked] = [
			await confirmed(),
			await confirmed("mobile"),
			await confirmed(),
		];
		await hub.authority.revocation.revoke(hub.owner.device.peer, { device: revoked.id, pin: PIN });
		const by = (admin: string) => refuses(phone, MOBILE, ["read"], { admin });
		expect(await by(UNKNOWN)).toBe("DEVICE_UNKNOWN");
		expect(await by(revoked.id)).toBe("DEVICE_REVOKED");
		expect(await by(phone.id)).toBe("CAPABILITY_MISSING");
		for (const to of [APPROVER, ["read"]])
			expect(await refuses(hub.owner, DESKTOP, to)).toBe("PRINCIPAL_REFUSED");
		change(phone, MOBILE, ["read"]);
		change(device, DESKTOP, ["read", "approve", "admin"]);
		expect(await refuses(phone, ["read"], ["read", "draft"], { admin: device.id })).toBe(
			"CAPABILITY_MISSING",
		);
		expect(recorded(hub)).toHaveLength(2);
	});

	it("never gives more than the confirmation did, nor the right to approve", async () => {
		// One more desktop, so that the hub keeps an approver and an admin beside the asking device.
		await confirmed();
		const [device, phone] = [await confirmed(), await confirmed("mobile")];
		expect(await refuses(phone, MOBILE, APPROVER)).toBe("PRESET_REFUSED");
		expect(await refuses(phone, MOBILE, [...MOBILE, "admin"])).toBe("PRESET_REFUSED");
		expect(await refuses(device, DESKTOP, [...MOBILE, "admin"])).toBe("PRESET_REFUSED");
		change(device, DESKTOP, MOBILE);
		expect(await refuses(device, MOBILE, APPROVER)).toBe("PRESET_REFUSED");
		expect(await refuses(device, MOBILE, DESKTOP)).toBe("PRESET_REFUSED");
		expect(hub.held(phone)).toEqual(MOBILE);
		expect(recorded(hub)).toHaveLength(1);
	});

	it("applies only to the rights that were decided about, and counts every change", async () => {
		const phone = await confirmed("mobile");
		const { devices } = hub.session;
		expect(devices.capabilityChanges(phone.id)).toBe(0);
		change(phone, MOBILE, ["read"]);
		expect(await refuses(phone, MOBILE, ["read", "draft"])).toBe("STATEMENT_STALE");
		change(phone, ["read"], MOBILE);
		expect(devices.capabilityChanges(phone.id)).toBe(2);
		expect(devices.capabilityChanges(hub.owner.id)).toBe(0);
		expect(hub.held(phone)).toEqual(MOBILE);
		expect(recorded(hub).map(({ action }) => action)).toEqual([
			"device.capabilities_removed.draft_organize",
			"device.capabilities_added.draft_organize",
		]);
	});

	it("keeps the last approver, as a revocation does", async () => {
		const [device, other] = [await confirmed(), await confirmed()];
		writeRights(hub, hub.owner, 0b10111);
		writeRights(hub, other, 0b10111);
		const { devices, store } = hub.session;
		expect(await refuses(device, DESKTOP, MOBILE)).toBe("LAST_APPROVER");
		expect(
			await refusal(() => store.write((tx) => devices.revoke(tx, device.id, { kind: "cli" }))),
		).toBe("LAST_APPROVER");
		change(device, DESKTOP, APPROVER);
		expect(hub.held(device)).toEqual(APPROVER);
	});

	it("keeps the last admin beside the asking one", async () => {
		const [device, other] = [await confirmed(), await confirmed()];
		writeRights(hub, other, 0b01111);
		expect(await refuses(device, DESKTOP, APPROVER)).toBe("LAST_APPROVER");
		expect(await refuses(device, DESKTOP, MOBILE)).toBe("LAST_APPROVER");
		change(device, DESKTOP, ["read", "approve", "admin"]);
		writeRights(hub, other, 0b11111);
		change(device, ["read", "approve", "admin"], ["read"]);
		expect(hub.held(device)).toEqual(["read"]);
	});
});
