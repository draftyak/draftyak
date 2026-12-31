import { CONFIRMATION_PRESETS, DeviceCapability } from "@draftyak/protocol/entities/device";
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
		writeRights(hub, device, 0b11001);
		expect(await refuses(phone, ["read"], ["read", "draft"], { admin: device.id })).toBe(
			"CAPABILITY_MISSING",
		);
		expect(recorded(hub)).toHaveLength(1);
	});

	it("never gives more than the confirmation did, nor the right to approve", async () => {
		const [device, phone] = [await confirmed(), await confirmed("mobile")];
		expect(await refuses(phone, MOBILE, APPROVER)).toBe("PRESET_REFUSED");
		expect(await refuses(phone, MOBILE, [...MOBILE, "admin"])).toBe("PRESET_REFUSED");
		expect(await refuses(device, DESKTOP, [...MOBILE, "admin"])).toBe("PRESET_REFUSED");
		writeRights(hub, device, 0b00111);
		expect(await refuses(device, MOBILE, APPROVER)).toBe("PRESET_REFUSED");
		expect(await refuses(device, MOBILE, DESKTOP)).toBe("PRESET_REFUSED");
		expect(await refuses(device, MOBILE, [...MOBILE, "admin"])).toBe("PRESET_REFUSED");
		writeRights(hub, device, 0b01111);
		change(device, APPROVER, DESKTOP);
		expect(hub.held(phone)).toEqual(MOBILE);
		expect(recorded(hub).map(({ action }) => action)).toEqual(["device.capabilities_added.admin"]);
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

	it("takes no right from a device that can approve or administer", async () => {
		const device = await confirmed();
		// One more desktop: how many there are makes no difference.
		await confirmed();
		const rights = (set: number) => DESKTOP.filter((_, bit) => (set & (1 << bit)) !== 0);
		for (let held = 1; held <= 0b11111; held++)
			for (let kept = 1; kept < held; kept++) {
				if ((kept & held) !== kept) continue;
				const [from, to] = [rights(held), rights(kept)];
				writeRights(hub, device, held);
				if (held <= 0b00111) change(device, from, to);
				else expect(await refuses(device, from, to), `${from} to ${to}`).toBe("PRESET_REFUSED");
			}
		expect(recorded(hub)).toHaveLength(12);
	});

	it("confirms a device that can approve with every right", () => {
		const approving = Object.values(CONFIRMATION_PRESETS).filter((preset) =>
			preset.includes("approve"),
		);
		expect(approving).not.toEqual([]);
		// None of them is ever taken away, so the last device that can approve also administers the hub.
		for (const preset of approving) expect(preset).toEqual(DeviceCapability.options);
	});
});
