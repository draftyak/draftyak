import { constants } from "node:crypto";
import { createServer, type Server } from "node:tls";
import { afterEach, expect, it } from "vitest";
import type { NativeDeviceTls as NativeDeviceTlsType } from "../../src/authz/native-peer.ts";
import type { NativeFixture } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [
	{ AuthzError },
	{ NativeDeviceTls, nativePeerSpki },
	{ HubIdentity },
	{ refuseSessionTickets },
	{ closeFixture, fixture },
	{ attemptTls, spkiPin, tlsCredentials },
] = await Promise.all([
	import("../../src/authz/errors.ts"),
	import("../../src/authz/native-peer.ts"),
	import("../../src/identity/hub-key.ts"),
	import("../../src/identity/device-pairing/session-tickets.ts"),
	import("../authz/native-fixture.ts"),
	import("./tls-client.ts"),
]);

const GREETING = "hub";
let f: NativeFixture | undefined;
let listener: NativeDeviceTlsType | undefined;
const servers: Server[] = [];

afterEach(async () => {
	for (const server of servers.splice(0))
		await new Promise<void>((resolve) => server.close(() => resolve()));
	const current = f,
		device = listener;
	f = undefined;
	listener = undefined;
	await device?.close();
	if (current) await closeFixture(current);
});

/** The hub's real device listener; it greets each device whose connection became a peer. */
async function hub(): Promise<{ port: number; peers: { spki: string; reused: boolean }[] }> {
	const current = await fixture();
	f = current;
	const peers: { spki: string; reused: boolean }[] = [];
	listener = new NativeDeviceTls(current.registry, current.identity, (peer, socket) => {
		peers.push({ spki: nativePeerSpki(current.registry, peer), reused: socket.isSessionReused() });
		socket.end(GREETING);
	});
	return { port: await listener.listen(), peers };
}

/** An ordinary TLS 1.3 server that holds the hub's own certificate and key. */
async function ordinary(options: { ticketKeys?: Buffer; secureOptions?: number }): Promise<number> {
	if (!f) throw new Error("Hub not started");
	const key = HubIdentity.prototype.tlsPrivateKey.call(f.identity);
	try {
		const server = createServer(
			{
				key,
				cert: f.identity.certificate,
				minVersion: "TLSv1.3",
				requestCert: true,
				rejectUnauthorized: false,
				...options,
			},
			(socket) => {
				socket.on("error", () => {});
				socket.end(GREETING);
			},
		);
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Server address unavailable");
		return address.port;
	} finally {
		key.fill(0);
	}
}

it("sends a device no session ticket, and turns down tickets made with its own certificate", async () => {
	const { port, peers } = await hub();
	const device = await tlsCredentials("P-256");
	const sessions: (Buffer | undefined)[] = [undefined];
	// The same client does take tickets from a server that sends them, stateful ones included.
	for (const options of [
		{ ticketKeys: Buffer.alloc(48) },
		{ secureOptions: constants.SSL_OP_NO_TICKET },
	]) {
		const elsewhere = await attemptTls(await ordinary(options), device);
		expect(elsewhere).toMatchObject({ greeting: GREETING, protocol: "TLSv1.3" });
		expect(elsewhere.tickets).toBeGreaterThan(0);
		sessions.push(elsewhere.session);
	}
	for (const session of sessions)
		expect(await attemptTls(port, { ...device, ...(session && { session }) })).toEqual({
			greeting: GREETING,
			protocol: "TLSv1.3",
			tickets: 0,
			session: undefined,
			reused: false,
		});
	expect(peers).toEqual(sessions.map(() => ({ spki: spkiPin(device), reused: false })));
});

it("makes no peer for TLS 1.2, a missing certificate or a certificate key that isn't P-256", async () => {
	const { port, peers } = await hub();
	const device = await tlsCredentials("P-256");
	for (const options of [
		{ ...device, maxVersion: "TLSv1.2" as const },
		{},
		await tlsCredentials("P-384"),
		await tlsCredentials("RSA"),
	])
		expect((await attemptTls(port, options)).greeting).toBe("");
	expect(peers).toEqual([]);
	expect((await attemptTls(port, device)).greeting).toBe(GREETING);
	expect(peers).toEqual([{ spki: spkiPin(device), reused: false }]);
});

it("refuses a server on which tickets can't be turned off", () => {
	for (const server of [{}, { _sharedCreds: null }, { _sharedCreds: { context: {} } }]) {
		let code = "NO_REFUSAL";
		try {
			refuseSessionTickets(server as unknown as Server);
		} catch (error) {
			code = error instanceof AuthzError ? error.code : "UNEXPECTED_ERROR";
		}
		expect(code).toBe("UNAVAILABLE");
	}
});
