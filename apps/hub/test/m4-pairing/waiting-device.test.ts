import { afterAll, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { PairingHub } from "./pairing-hub.ts";

requireLoopbackNetworkGuard();
const [
	{ nativePairingSas },
	{ owner },
	{ closeOriginalSessionAdminFixtures },
	{ altered, flipped, pairingHub, refusalOf },
] = await Promise.all([
	import("../../src/identity/pairing-windows.ts"),
	import("../authz/native-fixture.ts"),
	import("../identity/original-session-admin-fixture.ts"),
	import("./pairing-hub.ts"),
]);

afterAll(closeOriginalSessionAdminFixtures);

/** What the event log says about devices, oldest first. */
const announced = (hub: PairingHub) =>
	hub.fixture.originalSession.store.read((db) =>
		db.all<{ user: string; account: string | null; dataClass: string; ids: string }>(
			`SELECT user_id AS user, account_id AS account, data_class AS dataClass, ids
			 FROM events WHERE kind='devices.changed' ORDER BY seq`,
		),
	);

it("tells the owner's devices which device waits as soon as its digits can be read", async () => {
	const hub = await pairingHub();
	const sas = nativePairingSas(hub.fixture.originalSession);
	const before = announced(hub).length;
	const device = await hub.connect();
	const { claim, reveal } = device.pair(await hub.open());
	const { deviceId } = hub.windows.claim(device.device.peer, claim);
	expect(announced(hub)).toHaveLength(before);

	expect(hub.windows.reveal(device.device.peer, reveal).deviceId).toBe(deviceId);
	expect(announced(hub).slice(before)).toEqual([
		{
			user: owner(hub.fixture.native),
			account: null,
			dataClass: "hub.state",
			ids: JSON.stringify([deviceId]),
		},
	]);
	expect(sas(deviceId)).toMatch(/^[0-9]{6}$/);
});

it("says nothing about a device whose pairing failed", async () => {
	const hub = await pairingHub();
	const before = announced(hub).length;
	const device = await hub.connect();
	const { claim, reveal } = device.pair(await hub.open());
	hub.windows.claim(device.device.peer, claim);
	const { nd } = JSON.parse(reveal.toString("utf8"));
	const wrong = altered(reveal, { nd: flipped(nd) });
	expect(await refusalOf(() => hub.windows.reveal(device.device.peer, wrong))).not.toBe("NONE");
	expect(announced(hub)).toHaveLength(before);
	expect(hub.recorded()).toBe(0);
});
