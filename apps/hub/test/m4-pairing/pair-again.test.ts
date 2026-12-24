import { generateKeyPairSync } from "node:crypto";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { PairingDevice, PairingHub } from "./pairing-hub.ts";

requireLoopbackNetworkGuard();
// The hub keeps its clocks from the moment its modules load, so one is replaced first.
let ahead = 0;
const mono = performance.now.bind(performance);
vi.spyOn(performance, "now").mockImplementation(() => mono() + ahead);
const [
	{ pairingEkm, pairingSas },
	{ cliConfirmPinScope },
	{ nativePairingSas },
	{ nativePairingWindows },
	{ admit, bootstrap, owner, PIN },
	{ closeOriginalSessionAdminFixtures, pairingExchange },
	{ closeSessionTransport, sessionFixture, sessionTransport },
	{ connectFakeDevice },
	{ pairingHub, refusalOf },
] = await Promise.all([
	import("@draftyak/protocol/pairing"),
	import("../../src/authz/scopes.ts"),
	import("../../src/identity/pairing-windows.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../authz/native-fixture.ts"),
	import("../identity/original-session-admin-fixture.ts"),
	import("../lifecycle/session-helpers.ts"),
	import("../support/fake-device/harness.ts"),
	import("./pairing-hub.ts"),
]);

const CODE_MS = 300_000;
afterEach(() => {
	ahead = 0;
});
afterAll(async () => {
	await closeOriginalSessionAdminFixtures();
	vi.restoreAllMocks();
});

/** Pairs a device through a window of its own; `between` runs after the claim. */
async function pair(
	hub: PairingHub,
	device: PairingDevice,
	between: (deviceId: string) => Promise<void> | void = () => {},
): Promise<{ readonly deviceId: string; readonly refusal: string }> {
	const { peer } = device.device,
		{ claim, reveal } = device.pair(await hub.open()),
		{ deviceId } = hub.windows.claim(peer, claim);
	await between(deviceId);
	return { deviceId, refusal: await refusalOf(() => hub.windows.reveal(peer, reveal)) };
}
/** Opens the hub over a data folder, as every start of it does. */
async function start(data: ReturnType<typeof sessionFixture>) {
	const key = data.key(),
		session = await data.open({ masterKey: key });
	return {
		session,
		native: await sessionTransport(session, key, data.folder),
		windows: await nativePairingWindows(session),
		sas: nativePairingSas(session),
	};
}
const stored = (hub: PairingHub, deviceId: string) => {
	const { devices, store } = hub.fixture.originalSession;
	return store.read((db) => devices.facts(db, deviceId));
};

it("pairs a waiting device again with the same keys once its code has expired", async () => {
	const hub = await pairingHub();
	const sas = nativePairingSas(hub.fixture.originalSession);
	const device = await hub.connect();
	const { peer } = device.device;

	const first = await pair(hub, device);
	expect(first.refusal).toBe("NONE");
	expect(sas(first.deviceId)).toMatch(/^[0-9]{6}$/);
	ahead = CODE_MS;
	expect(sas(first.deviceId)).toBeUndefined();

	const again = device.pair(await hub.open(), "DYTEST new name");
	const answer = hub.windows.claim(peer, again.claim);
	expect(await refusalOf(() => hub.windows.reveal(peer, again.reveal))).toBe("NONE");
	expect(answer.deviceId).toBe(first.deviceId);
	expect(stored(hub, first.deviceId)).toMatchObject({
		name: "DYTEST new name",
		confirmedEpoch: null,
		storedCapabilities: [],
	});
	const { pid, nd } = JSON.parse(again.reveal.toString("utf8"));
	expect(sas(first.deviceId)).toBe(
		pairingSas(
			pairingEkm(device.client.socket, pid),
			Buffer.from(nd, "base64url"),
			Buffer.from(answer.nh, "base64url"),
		),
	);
	expect(hub.recorded()).toBe(1);
});

it("pairs a waiting device again with the same keys after the hub restarted", async () => {
	const data = sessionFixture("draftyak-pair-again-");
	let hub = await start(data);
	try {
		const desktop = await bootstrap(hub.native);
		const pairOnce = async (identity?: TestDevice) => {
			const approver = await connectFakeDevice(hub.native, desktop),
				{ client, device } = await connectFakeDevice(hub.native, identity),
				window = await hub.windows.open(approver.device.peer, { role: "device", pin: PIN }),
				{ claim, reveal } = pairingExchange(client, window.pairingCode),
				{ deviceId } = hub.windows.claim(device.peer, claim);
			expect(await refusalOf(() => hub.windows.reveal(device.peer, reveal))).toBe("NONE");
			return { device, deviceId };
		};
		const first = await pairOnce();
		expect(hub.sas(first.deviceId)).toMatch(/^[0-9]{6}$/);

		await closeSessionTransport(hub.native);
		await hub.session.close();
		hub = await start(data);
		expect(hub.sas(first.deviceId)).toBeUndefined();

		expect((await pairOnce(first.device)).deviceId).toBe(first.deviceId);
		expect(hub.sas(first.deviceId)).toMatch(/^[0-9]{6}$/);
	} finally {
		await closeSessionTransport(hub.native);
		await data.remove();
	}
});

it.each([
	["revoked", "its claim"],
	["revoked", "its reveal"],
	["confirmed", "its claim"],
	["confirmed", "its reveal"],
] as const)("refuses a device that was %s before %s and keeps its record", async (state, step) => {
	const hub = await pairingHub();
	const device = await hub.connect();
	const { deviceId } = await pair(hub, device);
	const { devices, pins, store } = hub.fixture.originalSession;
	const settle = async (): Promise<void> => {
		if (state === "revoked") {
			store.write((tx) => devices.revoke(tx, deviceId, { kind: "cli" }));
			return;
		}
		const proof = await pins.verify(owner(hub.fixture.native), PIN, cliConfirmPinScope(deviceId));
		store.write((tx) => devices.confirmFromCli(tx, deviceId, proof));
	};

	if (step === "its claim") await settle();
	const again = await pair(hub, device, step === "its reveal" ? settle : undefined);
	expect(again.refusal).toBe("PAIR_WINDOW_CLOSED");
	expect(again.deviceId === deviceId).toBe(step === "its reveal");
	expect(stored(hub, deviceId)).toMatchObject({
		revoked: state === "revoked",
		confirmedPreset: state === "confirmed" ? "cli" : null,
	});
	expect(hub.recorded()).toBe(1);
});

it("refuses a device that claimed the hub's first setup and never finished it", async () => {
	const data = sessionFixture("draftyak-pair-again-");
	const { native, windows } = await start(data);
	try {
		const early = await connectFakeDevice(native),
			deviceId = admit(native, early.device),
			approver = await connectFakeDevice(native, await bootstrap(native)),
			window = await windows.open(approver.device.peer, { role: "device", pin: PIN }),
			{ claim, reveal } = pairingExchange(early.client, window.pairingCode);
		expect(windows.claim(early.device.peer, claim).deviceId).not.toBe(deviceId);
		expect(await refusalOf(() => windows.reveal(early.device.peer, reveal))).toBe(
			"PAIR_WINDOW_CLOSED",
		);
	} finally {
		await closeSessionTransport(native);
		await data.remove();
	}
});

it("refuses a waiting device's certificate with another signing key", async () => {
	const hub = await pairingHub();
	const device = await hub.connect();
	const { deviceId } = await pair(hub, device);
	const other = await hub.connect({
		...device.device,
		privateKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey,
	});
	const again = await pair(hub, other);
	expect(again).toEqual({
		deviceId: expect.not.stringMatching(deviceId),
		refusal: "PAIR_WINDOW_CLOSED",
	});
	expect(stored(hub, deviceId)?.approvalKey).toBe(device.device.signingKey);
	expect(hub.recorded()).toBe(1);
});
