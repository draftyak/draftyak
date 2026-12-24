import { randomBytes } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { PairingDevice, PairingHub } from "./pairing-hub.ts";

requireLoopbackNetworkGuard();
const [
	{ decodePairingPayload },
	{ nativePeerSpki },
	{ closeOriginalSessionAdminFixtures },
	{ altered, flipped, pairingHub, refusalOf },
	{ PIN },
] = await Promise.all([
	import("@draftyak/protocol/pairing"),
	import("../../src/authz/native-peer.ts"),
	import("../identity/original-session-admin-fixture.ts"),
	import("./pairing-hub.ts"),
	import("../authz/native-fixture.ts"),
]);

afterAll(closeOriginalSessionAdminFixtures);

type Failure = { readonly code: string; readonly change: (claim: Buffer) => Buffer };
const FAILURES = {
	"a missing member": {
		code: "PAIR_CLAIM_INVALID",
		change: (claim) => altered(claim, { signingKey: undefined }),
	},
	"an unknown member": {
		code: "PAIR_CLAIM_INVALID",
		change: (claim) => altered(claim, { preset: "desktop" }),
	},
	"another role": {
		code: "PAIR_CLAIM_INVALID",
		change: (claim) => altered(claim, { role: "host:sms" }),
	},
	"another certificate's pin": {
		code: "PAIR_PROOF_INVALID",
		change: (claim) => altered(claim, { transportSpkiSha256: "ab".repeat(32) }),
	},
	"a wrong proof": {
		code: "PAIR_PROOF_INVALID",
		change: (claim) => altered(claim, { proof: flipped(JSON.parse(claim.toString()).proof) }),
	},
} satisfies Record<string, Failure>;
const failures: readonly Failure[] = Object.values(FAILURES);

const claim = (hub: PairingHub, device: PairingDevice, body: Uint8Array): Promise<string> =>
	refusalOf(() => hub.windows.claim(device.device.peer, body));
const reveal = (hub: PairingHub, device: PairingDevice, body: Uint8Array): Promise<string> =>
	refusalOf(() => hub.windows.reveal(device.device.peer, body));
/** Closes the device's connection and waits until the hub has dropped its peer. */
async function hangUp(hub: PairingHub, device: PairingDevice): Promise<void> {
	await device.client.close();
	await vi.waitFor(() =>
		expect(() => nativePeerSpki(hub.fixture.native.registry, device.device.peer)).toThrow(),
	);
}

it("counts every refused claim that names the window, whatever is wrong with it", async () => {
	const hub = await pairingHub();
	const device = await hub.connect();
	for (const burning of [failures.slice(0, 3), failures.slice(2)]) {
		const burned = device.pair(await hub.open());
		for (const { code, change } of burning)
			expect(await claim(hub, device, change(burned.claim))).toBe(code);
		expect(await claim(hub, device, burned.claim)).toBe("PAIR_WINDOW_CLOSED");
	}
	expect(hub.recorded()).toBe(0);

	const kept = device.pair(await hub.open());
	for (const { code, change } of [FAILURES["a missing member"], FAILURES["a wrong proof"]])
		expect(await claim(hub, device, change(kept.claim))).toBe(code);
	expect(await claim(hub, device, kept.claim)).toBe("NONE");
	expect(await reveal(hub, device, kept.reveal)).toBe("NONE");
	expect(hub.recorded()).toBe(1);
});

it("leaves the window alone when a refused claim doesn't clearly name it", async () => {
	const hub = await pairingHub();
	const device = await hub.connect();
	const pairing = device.pair(await hub.open());
	const { pid } = JSON.parse(pairing.claim.toString());
	const other = randomBytes(16).toString("base64url");
	for (const [body, code] of [
		[Buffer.from("{"), "PAIR_CLAIM_INVALID"],
		[Buffer.from(JSON.stringify([pid])), "PAIR_CLAIM_INVALID"],
		[Buffer.from(JSON.stringify({ claim: { pid } })), "PAIR_CLAIM_INVALID"],
		[Buffer.from(`{"pid":"${pid}","pid":"${pid}"}`), "PAIR_CLAIM_INVALID"],
		[Buffer.from(JSON.stringify({ pid: other })), "PAIR_CLAIM_INVALID"],
		[altered(pairing.claim, { pid: undefined }), "PAIR_CLAIM_INVALID"],
		[Buffer.concat([pairing.claim, Buffer.alloc(4_097, 0x20)]), "PAIR_CLAIM_INVALID"],
		[new Proxy(pairing.claim, {}), "PAIR_CLAIM_INVALID"],
		[altered(pairing.claim, { pid: other }), "PAIR_WINDOW_CLOSED"],
	] as const)
		expect(await claim(hub, device, body)).toBe(code);
	expect(await claim(hub, device, pairing.claim)).toBe("NONE");
});

it("counts a claim whose connection is gone once, and keeps the window for the next device", async () => {
	const hub = await pairingHub();
	const code = await hub.open();
	const [gone, next] = [await hub.connect(), await hub.connect()];
	const [lost, kept] = [gone.pair(code), next.pair(code)];
	await hangUp(hub, gone);
	for (let attempt = 0; attempt < 2; attempt++)
		expect(await claim(hub, gone, lost.claim)).toBe("PAIR_WINDOW_CLOSED");
	expect(await claim(hub, next, kept.claim)).toBe("NONE");

	const second = await hub.open();
	const late = next.pair(second);
	for (let attempt = 0; attempt < 3; attempt++)
		expect(await claim(hub, gone, altered(late.claim, {}))).toBe("PAIR_WINDOW_CLOSED");
	expect(await claim(hub, next, late.claim)).toBe("PAIR_WINDOW_CLOSED");
	expect(hub.recorded()).toBe(0);
});

it("admits one claim, takes its reveal on that connection only, and replays nothing", async () => {
	const hub = await pairingHub();
	const code = await hub.open();
	const [first, second] = [await hub.connect(), await hub.connect()];
	const [mine, theirs] = [first.pair(code), second.pair(code)];
	expect(await claim(hub, first, mine.claim)).toBe("NONE");
	expect(await claim(hub, second, theirs.claim)).toBe("PAIR_WINDOW_CLOSED");
	expect(await claim(hub, first, mine.claim)).toBe("PAIR_WINDOW_CLOSED");
	expect(await reveal(hub, second, mine.reveal)).toBe("PAIR_WINDOW_CLOSED");
	expect(await reveal(hub, first, Buffer.from("{}"))).toBe("PAIR_REVEAL_INVALID");
	expect(hub.recorded()).toBe(0);
	expect(await reveal(hub, first, mine.reveal)).toBe("NONE");
	expect(hub.recorded()).toBe(1);

	expect(await reveal(hub, first, mine.reveal)).toBe("PAIR_WINDOW_CLOSED");
	// A new window takes neither the old window's claim nor a failure from it.
	const fresh = second.pair(await hub.open());
	for (let attempt = 0; attempt < 3; attempt++)
		expect(await claim(hub, first, mine.claim)).toBe("PAIR_WINDOW_CLOSED");
	expect(await claim(hub, second, fresh.claim)).toBe("NONE");
	expect(await reveal(hub, second, fresh.reveal)).toBe("NONE");
	expect(hub.recorded()).toBe(2);
});

it("ends the exchange at a reveal that breaks the claim's commitment", async () => {
	const hub = await pairingHub();
	const device = await hub.connect();
	const pairing = device.pair(await hub.open());
	expect(await claim(hub, device, pairing.claim)).toBe("NONE");
	const other = altered(pairing.reveal, { nd: randomBytes(16).toString("base64url") });
	expect(await reveal(hub, device, other)).toBe("PAIR_COMMITMENT_MISMATCH");
	expect(await reveal(hub, device, pairing.reveal)).toBe("PAIR_WINDOW_CLOSED");
	expect(hub.recorded()).toBe(0);
});

it("says why the PIN was refused, locks after five, and keeps the window already open", async () => {
	const hub = await pairingHub();
	const device = await hub.connect();
	const pairing = device.pair(await hub.open());
	const answers: string[] = [];
	for (let attempt = 0; attempt < 5; attempt++)
		answers.push(await refusalOf(() => hub.open(flipped(PIN))));
	expect(answers.slice(0, 4)).toEqual(Array(4).fill("PIN_INVALID"));
	expect(await refusalOf(() => hub.open())).toBe("PIN_LOCKED");
	expect(await claim(hub, device, pairing.claim)).toBe("NONE");
	expect(await reveal(hub, device, pairing.reveal)).toBe("NONE");
});

it("opens nothing for a pending device or an opener that has hung up", async () => {
	const hub = await pairingHub();
	const [pending, watcher] = [await hub.connect(), await hub.connect()];
	const pairing = pending.pair(await hub.open());
	expect(await claim(hub, pending, pairing.claim)).toBe("NONE");
	expect(await reveal(hub, pending, pairing.reveal)).toBe("NONE");
	expect(
		await refusalOf(() => hub.windows.open(pending.device.peer, { role: "device", pin: PIN })),
	).toBe("DEVICE_PENDING");

	const code = await hub.open();
	expect(decodePairingPayload(code, Date.now()).role).toBe("device");
	const late = watcher.pair(code);
	await hub.fixture.owner.client.close();
	await vi.waitFor(async () => expect(await refusalOf(() => hub.open())).not.toBe("NONE"));
	expect(await claim(hub, watcher, late.claim)).toBe("PAIR_WINDOW_CLOSED");
	expect(hub.recorded()).toBe(1);
});
