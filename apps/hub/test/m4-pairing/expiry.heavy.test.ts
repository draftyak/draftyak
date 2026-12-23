import { afterAll, afterEach, expect, it, vi } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const drawn = vi.hoisted(() => [] as Buffer[]);
vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>();
	return {
		...actual,
		randomBytes: (size: number): Buffer => {
			const bytes = actual.randomBytes(size);
			drawn.push(bytes);
			return bytes;
		},
	};
});

// The hub keeps its clocks from the moment its modules load, so they are replaced first.
const ahead = { wall: 0, mono: 0 };
const wall = Date.now.bind(Date),
	mono = performance.now.bind(performance);
vi.spyOn(Date, "now").mockImplementation(() => wall() + ahead.wall);
vi.spyOn(performance, "now").mockImplementation(() => mono() + ahead.mono);
const [
	{ decodePairingPayload },
	{ nativePairingSas },
	{ closeOriginalSessionAdminFixtures },
	{ altered, pairingHub, refusalOf },
] = await Promise.all([
	import("@draftyak/protocol/pairing"),
	import("../../src/identity/pairing-windows.ts"),
	import("../identity/original-session-admin-fixture.ts"),
	import("./pairing-hub.ts"),
]);

const WINDOW_MS = 300_000;
afterEach(() => {
	ahead.wall = ahead.mono = 0;
});
afterAll(async () => {
	await closeOriginalSessionAdminFixtures();
	vi.restoreAllMocks();
});

it("closes at exp by either clock, for the claim and for its reveal", async () => {
	const hub = await pairingHub();
	const device = await hub.connect();
	const peer = device.device.peer;
	for (const clock of ["wall", "mono"] as const) {
		const code = await hub.open();
		expect(decodePairingPayload(code, Date.now()).exp - Date.now()).toBeLessThanOrEqual(WINDOW_MS);
		const claimedLate = device.pair(code);
		ahead[clock] = WINDOW_MS;
		expect(await refusalOf(() => hub.windows.claim(peer, claimedLate.claim))).toBe(
			"PAIR_WINDOW_CLOSED",
		);
		// Turning the clock back doesn't open it again.
		ahead[clock] = 0;
		expect(await refusalOf(() => hub.windows.claim(peer, claimedLate.claim))).toBe(
			"PAIR_WINDOW_CLOSED",
		);

		const revealedLate = device.pair(await hub.open());
		ahead[clock] = WINDOW_MS - 60_000;
		expect(await refusalOf(() => hub.windows.claim(peer, revealedLate.claim))).toBe("NONE");
		ahead[clock] = WINDOW_MS;
		expect(await refusalOf(() => hub.windows.reveal(peer, revealedLate.reveal))).toBe(
			"PAIR_WINDOW_CLOSED",
		);
		ahead[clock] = 0;
	}
	expect(hub.recorded()).toBe(0);
});

it("counts no failure against a window whose time is up", async () => {
	const hub = await pairingHub();
	const device = await hub.connect();
	const pairing = device.pair(await hub.open());
	ahead.wall = WINDOW_MS;
	expect(
		await refusalOf(() =>
			hub.windows.claim(device.device.peer, altered(pairing.claim, { role: "host:sms" })),
		),
	).toBe("PAIR_CLAIM_INVALID");
	ahead.wall = 0;
	expect(await refusalOf(() => hub.windows.claim(device.device.peer, pairing.claim))).toBe(
		"PAIR_WINDOW_CLOSED",
	);
});

it("erases a window's secrets when its time is up, without waiting for a claim", async () => {
	const hub = await pairingHub();
	const device = await hub.connect();
	const timers = vi.spyOn(globalThis, "setTimeout");
	try {
		const code = await hub.open();
		const { pid, sec } = decodePairingPayload(code, Date.now());
		const held = drawn.filter((bytes) => [pid, sec].includes(bytes.toString("base64url")));
		expect(held).toHaveLength(2);
		const pairing = device.pair(code);

		const started = timers.mock.calls.flatMap(([callback, delay], index) =>
			delay === WINDOW_MS ? [{ callback, timer: timers.mock.results[index]?.value }] : [],
		);
		expect(started).toHaveLength(1);
		for (const { callback, timer } of started) {
			expect(timer.hasRef()).toBe(false);
			callback();
		}
		expect(held.every((bytes) => bytes.every((byte) => byte === 0))).toBe(true);
		expect(await refusalOf(() => hub.windows.claim(device.device.peer, pairing.claim))).toBe(
			"PAIR_WINDOW_CLOSED",
		);
	} finally {
		timers.mockRestore();
	}
});

it("keeps a recorded device's comparison code for five minutes by either clock", async () => {
	const hub = await pairingHub();
	const sas = nativePairingSas(hub.fixture.originalSession);
	for (const clock of ["wall", "mono"] as const) {
		const device = await hub.connect();
		const pairing = device.pair(await hub.open());
		const { deviceId } = hub.windows.claim(device.device.peer, pairing.claim);
		hub.windows.reveal(device.device.peer, pairing.reveal);
		ahead[clock] = WINDOW_MS - 60_000;
		expect(sas(deviceId)).toMatch(/^[0-9]{6}$/);
		ahead[clock] = WINDOW_MS;
		expect(sas(deviceId)).toBeUndefined();
		ahead[clock] = 0;
		expect(sas(deviceId)).toBeUndefined();
	}
});
