import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { FakeDevice } from "../support/fake-device/client.ts";
import type { HttpHub, PreparedHub } from "./http-hub.ts";

requireLoopbackNetworkGuard();
const [
	{ candidateRequest, exchange, PIN, pairingRequest },
	{ pairingExchange },
	{ closeHttpHubs, emptyHub, preparedHub, refused, windowBody },
	{ altered, flipped },
] = await Promise.all([
	import("../api/device/route-helpers.ts"),
	import("../identity/original-session-admin-fixture.ts"),
	import("./http-hub.ts"),
	import("./pairing-hub.ts"),
]);

let hub: PreparedHub;
beforeAll(async () => {
	hub = await preparedHub();
});
afterAll(closeHttpHubs);

/** Three malformed claims for one window, each on its own connection, and then a good one. */
async function burn(
	on: HttpHub,
	pair: (device: FakeDevice) => { readonly claim: Uint8Array },
): Promise<void> {
	const claim = async (members: Record<string, unknown>) => {
		const device = await on.connect();
		const body = altered(pair(device).claim, members);
		return refused(await exchange(device, candidateRequest(on.port, "claim", body)));
	};
	for (const members of [{ role: "host:sms" }, { name: undefined }, { preset: "desktop" }])
		expect(await claim(members)).toEqual([403, "PAIR_CLAIM_INVALID"]);
	expect(await claim({})).toEqual([403, "PAIR_WINDOW_CLOSED"]);
}

it("counts malformed claims against the window they name", async () => {
	const { code } = await hub.open(hub.devices.confirmed);
	await burn(hub, (device) => pairingExchange(device, code));
});

it("counts malformed claims against the first desktop's window", async () => {
	const secret = randomBytes(16);
	const first = await emptyHub(Buffer.from(secret));
	await burn(first, (device) => device.pairing(secret));
});

it("answers a wrong and then a locked PIN with the contract's codes", async () => {
	const ask = async (pin: string) =>
		refused(await hub.send(hub.devices.confirmed, pairingRequest(hub.port, windowBody(pin))));
	expect(await ask(flipped(PIN))).toEqual([403, "PIN_INVALID"]);
	for (let attempt = 1; attempt < 5; attempt++) await ask(flipped(PIN));
	expect(await ask(PIN)).toEqual([429, "PIN_LOCKED"]);
});
