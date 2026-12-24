import { afterAll, beforeAll, expect, it } from "vitest";
import type {
	DeviceListenerActor,
	DeviceListenerChange,
} from "../../src/identity/device-pairing/listener-changes.ts";
import type { PinProof } from "../../src/identity/pin.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { PairingHub } from "./pairing-hub.ts";

requireLoopbackNetworkGuard();
const [
	{ changeDeviceListeners, followDeviceListeners, listenerChangePinScope, removeDeviceBind },
	{ deviceListeners },
	{ advanceEpochForRestore },
	{ auditActions, owner, PIN },
	{ closeOriginalSessionAdminFixtures },
	{ pairingHub, refusalOf },
] = await Promise.all([
	import("../../src/identity/device-pairing/listener-changes.ts"),
	import("../../src/identity/device-pairing/listener-record.ts"),
	import("../../src/identity/devices.ts"),
	import("../authz/native-fixture.ts"),
	import("../identity/original-session-admin-fixture.ts"),
	import("./pairing-hub.ts"),
]);

const NOWHERE = Object.freeze({ binds: [], advertised: undefined });
let hub: PairingHub;
let admin: DeviceListenerActor;
beforeAll(async () => {
	hub = await pairingHub();
	admin = { kind: "device", peer: hub.fixture.owner.device.peer };
});
afterAll(closeOriginalSessionAdminFixtures);

const session = () => hub.fixture.originalSession;
const record = () => session().store.read((db) => deviceListeners(db, session().devices.state(db)));
const epoch = (): number => session().devices.currentState().epoch;
const bind = (address: string, port = 8443): DeviceListenerChange => ({
	kind: "bind",
	address,
	port,
});
const advertise = (...addresses: string[]): DeviceListenerChange => ({
	kind: "advertise",
	addresses,
});
const approve = (change: DeviceListenerChange, at = epoch()): Promise<PinProof> =>
	session().pins.verify(owner(hub.fixture.native), PIN, listenerChangePinScope(at, change));
const apply = (change: DeviceListenerChange, proof: PinProof, actor = admin): string | undefined =>
	session().store.write((tx) => changeDeviceListeners(session(), tx, change, actor, proof));
const change = async (value: DeviceListenerChange, actor = admin): Promise<string | undefined> =>
	apply(value, await approve(value), actor);
const remove = (id: string, actor = admin): void =>
	session().store.write((tx) => removeDeviceBind(session(), tx, id, actor));

it("records what an admin approved with the PIN, and forgets it at a new epoch", async () => {
	expect(record()).toEqual(NOWHERE);
	const followed: unknown[] = [];
	followDeviceListeners(session(), () => followed.push(record().binds.length));

	const lan = await change(bind("192.168.1.20"));
	const vpn = await change(bind("fd7a:115c:a1e0::1", 9443), { kind: "cli" });
	expect(record()).toEqual({
		binds: [
			{ id: lan, address: "192.168.1.20", port: 8443 },
			{ id: vpn, address: "fd7a:115c:a1e0::1", port: 9443 },
		],
		advertised: undefined,
	});
	expect(await change(bind("192.168.1.20"))).toBe(lan);
	expect(record().binds).toHaveLength(2);

	await change(advertise("192.168.1.20:8443", "[fd7a:115c:a1e0::1]:9443", "hub.home.arpa:8443"));
	expect(record().advertised).toEqual([
		"192.168.1.20:8443",
		"[fd7a:115c:a1e0::1]:9443",
		"hub.home.arpa:8443",
	]);
	remove(lan as string);
	expect(await refusalOf(() => remove(lan as string))).toBe("NOT_FOUND");
	expect(record().binds).toEqual([{ id: vpn, address: "fd7a:115c:a1e0::1", port: 9443 }]);
	expect(followed).toEqual([1, 2, 2, 1]);
	expect(auditActions(hub.fixture.native).filter((action) => action.startsWith("access."))).toEqual(
		[
			"access.bind_address_added",
			"access.bind_address_added",
			"access.advertised_addresses_set",
			"access.bind_address_removed",
		],
	);
	await change(advertise());
	remove(vpn as string);
	expect(record()).toEqual(NOWHERE);
});

it("refuses an address that isn't one exact place to listen", async () => {
	for (const address of [
		"0.0.0.0",
		"::",
		"255.255.255.255",
		"224.0.0.1",
		"ff02::1",
		"169.254.10.1",
		"169.254.169.254",
		"fe80::1",
		"fe80::1%eth0",
		"::ffff:192.168.1.20",
		"FD7A::1",
		"fd7a:0::1",
		"192.168.001.20",
		"192.168.1.20/24",
		"192.168.1",
		"hub.home.arpa",
		"localhost",
		"*",
		"",
	])
		expect([address, await refusalOf(() => approve(bind(address)))]).toEqual([
			address,
			"INVALID_REQUEST",
		]);
	for (const port of [0, 80, 1023, 65_536, 8443.5, Number.NaN, "8443" as unknown as number])
		expect(await refusalOf(() => approve(bind("192.168.1.20", port)))).toBe("INVALID_REQUEST");
	let reads = 0;
	const moving = {
		kind: "bind",
		port: 8443,
		get address() {
			return reads++ ? "0.0.0.0" : "192.168.1.20";
		},
	} as const;
	for (const value of [moving, new Proxy({ ...bind("192.168.1.20") }, {}), null, "bind", [], {}])
		expect(await refusalOf(() => approve(value as DeviceListenerChange))).toBe("INVALID_REQUEST");
	expect(reads).toBe(0);
});

it("advertises only what a recorded bind serves and a pairing code can carry", async () => {
	const id = await change(bind("192.168.1.30"));
	for (const refused of [
		["192.168.1.31:8443"],
		["192.168.1.30:8444"],
		["hub.home.arpa:8444"],
		["192.168.1.30:8443", "192.168.1.30:8443"],
		["HUB.home.arpa:8443"],
		["https://hub.home.arpa:8443"],
		["192.168.1.30"],
		Array.from({ length: 9 }, (_, index) => `hub${index}.home.arpa:8443`),
		Array.from(
			{ length: 8 },
			(_, index) => `${index}${"a".repeat(60)}.${"b".repeat(60)}.arpa:8443`,
		),
	])
		expect([refused, await refusalOf(() => change(advertise(...refused)))]).toEqual([
			refused,
			"INVALID_REQUEST",
		]);
	expect(record().advertised).toBeUndefined();
	remove(id as string);
});

it("takes no change without current admin authority and this change's own PIN proof", async () => {
	const wanted = bind("10.0.0.5");
	const pending = await hub.connect();
	const pairing = pending.pair(await hub.open());
	hub.windows.claim(pending.device.peer, pairing.claim);
	hub.windows.reveal(pending.device.peer, pairing.reveal);
	const stranger = await hub.connect();
	for (const [peer, code] of [
		[pending.device.peer, "DEVICE_PENDING"],
		[stranger.device.peer, "DEVICE_UNKNOWN"],
	] as const) {
		const actor = { kind: "device", peer } as const;
		expect(await refusalOf(() => change(wanted, actor))).toBe(code);
		expect(await refusalOf(() => remove("01J00000000000000000000000", actor))).toBe(code);
	}
	for (const other of [bind("10.0.0.6"), bind("10.0.0.5", 9443), advertise("10.0.0.5:8443")])
		expect(await refusalOf(async () => apply(wanted, await approve(other)))).toBe("PIN_REQUIRED");
	const stale = await approve(wanted, epoch() + 1);
	expect(await refusalOf(() => apply(wanted, stale))).toBe("PIN_REQUIRED");
	expect(await refusalOf(() => apply(wanted, {} as PinProof))).toBe("PIN_REQUIRED");
	const once = await approve(wanted);
	expect(
		await refusalOf(() =>
			session().store.write((tx: SqlTransaction) => {
				changeDeviceListeners(session(), tx, wanted, admin, once);
				changeDeviceListeners(session(), tx, bind("10.0.0.7"), admin, once);
			}),
		),
	).toBe("PIN_REQUIRED");
	expect(record()).toEqual(NOWHERE);
	for (let index = 0; index < 8; index++) await change(bind("10.0.0.5", 8443 + index));
	expect(await refusalOf(() => change(bind("10.0.0.5", 9999)))).toBe("INVALID_REQUEST");
	expect(record().binds).toHaveLength(8);

	session().store.write((tx) => {
		tx.run("DELETE FROM main.approval_pins");
		advanceEpochForRestore(session().devices, tx);
	});
	expect(record()).toEqual(NOWHERE);
	expect(await refusalOf(() => remove("01J00000000000000000000000", { kind: "cli" }))).toBe(
		"NOT_BOOTSTRAPPED",
	);
});
