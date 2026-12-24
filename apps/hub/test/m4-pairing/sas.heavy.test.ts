import { afterAll, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [
	{ pairingEkm, pairingSas },
	{ PairConfirmOperations },
	{ nativePairingSas },
	{ newId },
	{ closeOriginalSessionAdminFixtures },
	{ altered, pairingHub, refusalOf },
] = await Promise.all([
	import("@draftyak/protocol/pairing"),
	import("../../src/identity/challenges-pair-confirm.ts"),
	import("../../src/identity/pairing-windows.ts"),
	import("../../src/kernel/ids.ts"),
	import("../identity/original-session-admin-fixture.ts"),
	import("./pairing-hub.ts"),
]);

afterAll(closeOriginalSessionAdminFixtures);

it("gives the approver's review the code that the device computes itself", async () => {
	const hub = await pairingHub();
	const { originalSession: session, native, owner } = hub.fixture;
	const sas = nativePairingSas(session);
	const operations = new PairConfirmOperations(
		session.store,
		session.audit,
		session.devices,
		native.authorizer,
		{ wallMs: () => Date.now(), monotonicMs: () => Math.floor(performance.now()) },
		sas,
	);
	const review = (candidate: string) => {
		const request = { kind: "pair-confirm", ids: [candidate], preset: "desktop" };
		return operations.review(owner.device.peer, operations.open(owner.device.peer, request).id);
	};

	const device = await hub.connect();
	const { peer } = device.device;
	const broken = device.pair(await hub.open());
	const refused = hub.windows.claim(peer, broken.claim);
	const wrong = altered(broken.reveal, { nd: "A".repeat(22) });
	expect(await refusalOf(() => hub.windows.reveal(peer, wrong))).toBe("PAIR_COMMITMENT_MISMATCH");

	const pairing = device.pair(await hub.open());
	const { deviceId, nh } = hub.windows.claim(peer, pairing.claim);
	expect(sas(deviceId)).toBeUndefined();
	hub.windows.reveal(peer, pairing.reveal);
	const { pid, nd } = JSON.parse(pairing.reveal.toString("utf8"));
	const own = pairingSas(
		pairingEkm(device.client.socket, pid),
		Buffer.from(nd, "base64url"),
		Buffer.from(nh, "base64url"),
	);
	expect(own).toMatch(/^[0-9]{6}$/);
	expect(sas(deviceId)).toBe(own);
	expect(review(deviceId).subject).toMatchObject({ candidate: deviceId, sas: own });

	for (const candidate of [refused.deviceId, newId()]) {
		expect(sas(candidate)).toBeUndefined();
		expect(() => review(candidate)).toThrow("NOT_FOUND");
	}
	await session.close();
	expect(await refusalOf(() => sas(deviceId))).toBe("UNAVAILABLE");
});
