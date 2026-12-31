import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { DeviceHub } from "./fixture.ts";

requireLoopbackNetworkGuard();
const [{ deviceHub, PIN, refusal }, { seedDevice }, { advanceEpochForRestore }] = await Promise.all(
	[import("./fixture.ts"), import("./device-rows.ts"), import("../../src/identity/devices.ts")],
);

describe("the list of devices for the hub's own surface", { concurrent: false }, () => {
	let hub: DeviceHub;
	const list = () => hub.authority.confirmation.list();
	beforeEach(async () => {
		hub = await deviceHub();
	});
	afterEach(async () => {
		await hub.close();
	});

	it("says what each device is and may do, and nothing about its keys or digits", async () => {
		const { confirmation, revocation } = hub.authority;
		const reader = await hub.pair();
		await confirmation.confirmFromCli({ device: reader.id, sas: reader.sas, pin: PIN });
		const phone = await hub.pair();
		await hub.confirm(hub.owner, phone, "mobile");
		revocation.revokeFromCli(phone.id);
		const second = await hub.pair();
		await hub.confirm(hub.owner, second);
		const waiting = await hub.pair();

		const { devices, more } = list();
		expect(more).toBe(false);
		const pairedAt = expect.any(Number);
		const name = expect.stringMatching(/^DYTEST/);
		const desktop = { name, kind: "desktop", state: "confirmed", approves: true, pairedAt };
		expect(devices).toEqual([
			{ ...desktop, id: second.id },
			{ ...desktop, id: hub.owner.id },
			{ id: waiting.id, name, kind: null, state: "waiting", approves: false, pairedAt },
			{ ...desktop, id: reader.id, kind: "cli", approves: false },
			{ ...desktop, id: phone.id, kind: "mobile", state: "revoked", approves: false },
		]);
		for (const { pairedAt: at } of devices) expect(Math.abs(Date.now() - at)).toBeLessThan(600_000);

		// After a restore every device has to be confirmed again.
		hub.session.store.write((tx) => advanceEpochForRestore(hub.session.devices, tx));
		const states = list().devices.map(({ state, approves }) => ({ state, approves }));
		expect(states).toEqual([
			...Array(4).fill({ state: "waiting", approves: false }),
			{ state: "revoked", approves: false },
		]);
	});

	it("stops at a fixed number, and keeps the devices that count", () => {
		const ids = Array.from({ length: 32 }, (_, index) => seedDevice(hub, `DYTEST ${index}`));
		const { devices, more } = list();
		expect(more).toBe(true);
		expect(devices.map(({ id }) => id)).toEqual([hub.owner.id, ...ids.toReversed().slice(0, 31)]);
		expect(devices[1]).toEqual({
			id: ids.at(-1),
			name: "DYTEST 31",
			kind: null,
			state: "waiting",
			approves: false,
			pairedAt: 7,
		});
	});

	it("leaves out a claim that no owner stands behind, and ends with the session", async () => {
		seedDevice(hub, "DYTEST nobody", false);
		expect(list().devices.map(({ id }) => id)).toEqual([hub.owner.id]);
		const { confirmation } = hub.authority;
		await hub.session.close();
		expect(await refusal(() => confirmation.list())).toBe("UNAVAILABLE");
	});
});
