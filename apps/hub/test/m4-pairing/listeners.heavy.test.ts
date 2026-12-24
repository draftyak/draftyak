import { Server } from "node:net";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { PairingListeners } from "../../src/api/device/pairing-listeners.ts";
import type { NativeDevicePeer } from "../../src/authz/native-peer.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { PairingHub } from "./pairing-hub.ts";

requireLoopbackNetworkGuard();
const [
	{ decodePairingPayload },
	{ openPairingListeners },
	{ nativeListenerEndpoints, nativePeerEndpoint },
	{ removeDeviceBind },
	{ advanceEpochForRestore },
	{ closeOriginalSessionAdminFixtures },
	{ openFakeDevice },
	{ changeListeners, heldPort },
	{ pairingHub, refusalOf },
	{ attemptTls, tlsCredentials },
] = await Promise.all([
	import("@draftyak/protocol/pairing"),
	import("../../src/api/device/pairing-listeners.ts"),
	import("../../src/authz/native-peer.ts"),
	import("../../src/identity/device-pairing/listener-changes.ts"),
	import("../../src/identity/devices.ts"),
	import("../identity/original-session-admin-fixture.ts"),
	import("../support/fake-device/client.ts"),
	import("./admin-listeners.ts"),
	import("./pairing-hub.ts"),
	import("./tls-client.ts"),
]);

const ADDRESS = "127.0.0.1";
const ELSEWHERE = "10.255.255.1";
let hub: PairingHub;
let peers: NativeDevicePeer[];
const opened: PairingListeners[] = [];
beforeAll(async () => {
	hub = await pairingHub();
});
afterEach(async () => {
	vi.restoreAllMocks();
	for (const listeners of opened.splice(0)) await listeners.close();
});
afterAll(closeOriginalSessionAdminFixtures);

const session = () => hub.fixture.originalSession;
const own = (): string => `${ADDRESS}:${hub.fixture.native.port}`;
const live = (): readonly string[] => nativeListenerEndpoints(session().devices);
function manage(): PairingListeners {
	peers = [];
	const listeners = openPairingListeners(session(), (peer) => peers.push(peer));
	opened.push(listeners);
	return listeners;
}
const bind = (port: number, address = ADDRESS): Promise<string> =>
	changeListeners(session(), { kind: "bind", address, port });
const advertise = (...addresses: string[]): Promise<string> =>
	changeListeners(session(), { kind: "advertise", addresses });
const remove = (id: string): void =>
	session().store.write((tx) => removeDeviceBind(session(), tx, id, { kind: "cli" }));
async function freePort(): Promise<number> {
	const { port, release } = await heldPort();
	await release();
	return port;
}

it("listens where an admin says until the bind is removed, under the same TLS rules", async () => {
	const listeners = manage();
	const port = await freePort();
	const id = await bind(port);
	await vi.waitFor(() =>
		expect(listeners.status()).toEqual([
			{ id, address: ADDRESS, port, state: "listening", reached: false },
		]),
	);
	expect(live()).toEqual([own(), `${ADDRESS}:${port}`]);

	const known = await tlsCredentials("P-256");
	for (const options of [
		{},
		{ ...known, maxVersion: "TLSv1.2" as const },
		await tlsCredentials("P-384"),
	])
		expect(await attemptTls(port, options)).toMatchObject({ greeting: "", tickets: 0 });
	expect([peers.length, listeners.status()[0]?.reached]).toEqual([0, false]);

	const { hid } = session();
	const device = await openFakeDevice({ port, hid });
	await vi.waitFor(() => expect(peers).toHaveLength(1));
	expect(nativePeerEndpoint(session().devices, peers[0] as NativeDevicePeer)).toEqual({
		address: ADDRESS,
		port,
		hid,
	});
	expect(listeners.status()[0]?.reached).toBe(true);

	const closed = new Promise((resolve) => device.socket.once("close", resolve));
	remove(id);
	await closed;
	expect(listeners.status()).toEqual([]);
	expect(live()).toEqual([own()]);
	expect((await attemptTls(port, known)).protocol).toBeNull();
});

it("says why an address can't be opened, opens nothing in its place, and tries it again", async () => {
	const listen = vi.spyOn(Server.prototype, "listen");
	const timers = vi.spyOn(globalThis, "setTimeout");
	const listeners = manage();
	const [taken, refused] = [await heldPort(), await freePort()];
	const binds = [await bind(taken.port), await bind(8443, ELSEWHERE)];
	await listeners.settle();
	listen.mockClear();
	listen.mockImplementation(function (this: Server) {
		const error = Object.assign(new Error("DYTEST"), { code: "EACCES" });
		process.nextTick(() => this.emit("error", error));
		return this;
	});
	binds.push(await bind(refused));
	await listeners.settle();
	const states = () => listeners.status().map(({ id, state }) => [binds.indexOf(id), state]);
	expect(states().sort()).toEqual([
		[0, "denied"],
		[1, "address-missing"],
		[2, "denied"],
	]);
	const asked = listen.mock.calls.map(([port, host]: readonly unknown[]) => `${host}:${port}`);
	expect(new Set(asked)).toEqual(new Set([`${ADDRESS}:${taken.port}`, `${ADDRESS}:${refused}`]));
	expect(live()).toEqual([own()]);

	listen.mockRestore();
	await listeners.settle();
	expect(states().sort()).toEqual([
		[0, "in-use"],
		[1, "address-missing"],
		[2, "listening"],
	]);
	await taken.release();
	const again = timers.mock.calls.findLastIndex(([callback]) => callback === listeners.settle);
	expect(timers.mock.calls[again]?.[1]).toBe(30_000);
	expect(timers.mock.results[again]?.value.hasRef()).toBe(false);
	timers.mock.calls[again]?.[0]();
	await vi.waitFor(() => expect(states()).toContainEqual([0, "listening"]));
	for (const id of binds) remove(id);
	await listeners.settle();
	expect(live()).toEqual([own()]);
});

it("leads a new device only to advertised addresses where the hub is listening", async () => {
	const listeners = manage();
	const [up, down] = [await freePort(), await heldPort()];
	const binds = [await bind(up), await bind(down.port)];
	const code = async () => decodePairingPayload(await hub.open(), Date.now()).addr;
	await listeners.settle();
	expect(await code()).toEqual([own()]);

	await advertise(`${ADDRESS}:${down.port}`, `hub.home.arpa:${up}`);
	expect(await code()).toEqual([`hub.home.arpa:${up}`]);
	remove(binds[0] as string);
	await listeners.settle();
	expect(await refusalOf(code)).toBe("WINDOW_UNAVAILABLE");
	await down.release();
	await listeners.settle();
	expect(await code()).toEqual([`${ADDRESS}:${down.port}`]);

	// Nothing leaves out addresses to make a code fit.
	const long = Array.from({ length: 8 }, (_, i) => `${`${i}`.padEnd(60, "a")}.arpa:${down.port}`);
	session().store.write((tx) =>
		tx.run("UPDATE main.device_listener_advertised SET addresses=?", [JSON.stringify(long)]),
	);
	expect(await refusalOf(code)).toBe("WINDOW_UNAVAILABLE");
	await advertise();
	remove(binds[1] as string);
});

it("takes no connection for a bind that a new epoch dropped, and nothing after close", async () => {
	const listeners = manage();
	const port = await freePort();
	await bind(port);
	await listeners.settle();
	session().store.write((tx) => {
		tx.run("DELETE FROM main.approval_pins");
		advanceEpochForRestore(session().devices, tx);
	});
	const known = await tlsCredentials("P-256");
	expect((await attemptTls(port, known)).greeting).toBe("");
	expect([peers.length, listeners.status()[0]?.reached]).toEqual([0, false]);
	await listeners.settle();
	expect([listeners.status(), live()]).toEqual([[], [own()]]);

	await listeners.close();
	await listeners.settle();
	expect([listeners.status(), live()]).toEqual([[], [own()]]);
});
