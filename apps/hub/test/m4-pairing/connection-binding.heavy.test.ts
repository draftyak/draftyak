import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { HttpReply } from "../api/device/route-helpers.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { FakeDevice } from "../support/fake-device/client.ts";
import type { PreparedHub } from "./http-hub.ts";

requireLoopbackNetworkGuard();
const [
	{ decodePairingPayload, makePairingClaim, PairingResult, pairingEkm },
	{ candidateRequest, exchange, request },
	{ closeHttpHubs, preparedHub, refused },
] = await Promise.all([
	import("@draftyak/protocol/pairing"),
	import("../api/device/route-helpers.ts"),
	import("./http-hub.ts"),
]);

let hub: PreparedHub;
beforeAll(async () => {
	hub = await preparedHub();
});
afterAll(closeHttpHubs);

interface Forged {
	/** The connection whose exporter value the claim uses. */
	readonly exporter?: FakeDevice;
	readonly transportSpkiSha256?: string;
	readonly secret?: string;
}
/** One claim sent over this device's connection, honest except for the forged parts. */
async function claim(
	device: FakeDevice,
	code: string,
	forged: Forged = {},
	persistent = false,
): Promise<{ reply: HttpReply; reveal: Buffer }> {
	const { pid, role, sec } = decodePairingPayload(code, Date.now());
	const nd = randomBytes(16);
	const body = makePairingClaim(
		{ pid, role, sec: forged.secret ?? sec },
		{
			name: "DYTEST desktop",
			transportSpkiSha256: forged.transportSpkiSha256 ?? device.transportSpkiSha256,
			signingKey: device.signingKey,
		},
		pairingEkm((forged.exporter ?? device).socket, pid),
		nd,
	);
	const bytes = candidateRequest(hub.port, "claim", Buffer.from(JSON.stringify(body)));
	return {
		reply: await exchange(device, bytes, persistent),
		reveal: Buffer.from(JSON.stringify({ pid, nd: nd.toString("base64url") })),
	};
}

it("accepts a claim only over this connection, for its certificate and this window's secret", async () => {
	const { code } = await hub.open(hub.devices.confirmed);
	const device = await hub.connect();
	const other = await hub.connect();
	for (const forged of [{ exporter: other }, { exporter: await hub.connect(device) }]) {
		const again = await hub.connect(device);
		expect(refused((await claim(again, code, forged)).reply)).toEqual([403, "PAIR_PROOF_INVALID"]);
	}
	const { reply, reveal } = await claim(device, code, {}, true);
	expect(reply.status).toBe(200);
	// Its reveal counts on that connection only, not on another one with the same certificate.
	const elsewhere = await hub.connect(device);
	expect((await exchange(elsewhere, candidateRequest(hub.port, "reveal", reveal))).status).toBe(
		403,
	);
	expect((await exchange(device, candidateRequest(hub.port, "reveal", reveal))).status).toBe(204);

	const next = await hub.open(hub.devices.confirmed);
	for (const forged of [
		{ transportSpkiSha256: other.transportSpkiSha256 },
		{ secret: randomBytes(16).toString("base64url") },
	])
		expect(refused((await claim(await hub.connect(), next.code, forged)).reply)).toEqual([
			403,
			"PAIR_PROOF_INVALID",
		]);
	const malformed = candidateRequest(hub.port, "claim", Buffer.from("00.00"));
	expect(refused(await hub.send(undefined, malformed))).toEqual([403, "PAIR_CLAIM_INVALID"]);
	const honest = await claim(await hub.connect(), next.code, {}, true);
	expect(honest.reply.status).toBe(200);
	expect(PairingResult.safeParse(JSON.parse(honest.reply.body.toString("utf8"))).success).toBe(
		true,
	);
});

it("refuses the owner's desktop when its certificate has another key", async () => {
	const status = request(hub.port, "GET", "/device/v1/status");
	const { confirmed } = hub.devices;
	expect((await hub.send(confirmed, status)).status).toBe(200);
	const other = await hub.connect();
	const swapped = {
		transportKey: other.transportKey,
		certificate: other.certificate,
		privateKey: confirmed.privateKey,
	};
	expect(refused(await hub.send(swapped, status))).toEqual([403, "FORBIDDEN"]);
});
