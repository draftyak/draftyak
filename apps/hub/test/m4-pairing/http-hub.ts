import { expect } from "vitest";
import type { NativeDeviceContext } from "../../src/api/device/context.ts";
import type { DeviceListenerChange } from "../../src/identity/device-pairing/listener-changes.ts";
import type { HttpReply, RouteCredentials } from "../api/device/route-helpers.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";
import type { FakeDevice, FakeDeviceIdentity } from "../support/fake-device/client.ts";

requireLoopbackNetworkGuard();
const [
	{ openNativeDeviceApi },
	{ checkApiErrorBytes, PairingWindow },
	{ PairingRefusal },
	{ exchange, pairingRequest, PIN, prepareRouteDevices },
	{ sessionFixture, nativeBinding },
	{ openFakeDevice },
	{ changeListeners },
] = await Promise.all([
	import("../../src/index.ts"),
	import("@draftyak/protocol/device-api"),
	import("@draftyak/protocol/pairing"),
	import("../api/device/route-helpers.ts"),
	import("../lifecycle/session-helpers.ts"),
	import("../support/fake-device/client.ts"),
	import("./admin-listeners.ts"),
]);

export interface HttpHub {
	readonly port: number;
	readonly context: NativeDeviceContext;
	/** Connects to the hub's own loopback listener, or to another one at this port. */
	connect(identity?: FakeDeviceIdentity, at?: number): Promise<FakeDevice>;
	/** One request on a connection of its own. */
	send(identity: FakeDeviceIdentity | undefined, bytes: Uint8Array): Promise<HttpReply>;
	/** Opens a window as this confirmed device, whose connection holds it until it closes. */
	open(
		identity: FakeDeviceIdentity,
	): Promise<{ readonly opener: FakeDevice; readonly code: string }>;
}

export interface PreparedHub extends HttpHub {
	readonly devices: RouteCredentials;
}

const fixtures: SessionFixture[] = [];
const contexts: NativeDeviceContext[] = [];
const clients: FakeDevice[] = [];

/**
 * The device API over a folder that already holds a confirmed, a pending and a revoked device, and
 * these choices of its admin.
 */
export async function preparedHub(
	changes: readonly DeviceListenerChange[] = [],
): Promise<PreparedHub> {
	const fixture = folder();
	const devices = await prepareRouteDevices(fixture);
	if (changes.length > 0) {
		const session = await fixture.open({ masterKey: fixture.key() });
		for (const change of changes) await changeListeners(session, change);
		await session.close();
	}
	return { ...(await start(fixture)), devices };
}

/** The device API over an empty folder, waiting for its first desktop. */
export async function emptyHub(bootstrapSecret: Uint8Array): Promise<HttpHub> {
	return start(folder(), bootstrapSecret);
}

function folder(): SessionFixture {
	const fixture = sessionFixture("draftyak-pairing-http-");
	fixtures.push(fixture);
	return fixture;
}

async function start(fixture: SessionFixture, bootstrapSecret?: Uint8Array): Promise<HttpHub> {
	const context = await openNativeDeviceApi(
		{ folder: fixture.folder, nativeBinding, masterKey: fixture.key() },
		Object.freeze({ testUpstreams: false }),
		bootstrapSecret,
	);
	contexts.push(context);
	const { port, hid } = context.endpoint;
	const connect = async (identity?: FakeDeviceIdentity, at = port): Promise<FakeDevice> => {
		const client = await openFakeDevice({ port: at, hid }, identity);
		clients.push(client);
		return client;
	};
	return {
		port,
		context,
		connect,
		send: async (identity, bytes) => exchange(await connect(identity), bytes),
		async open(identity) {
			const opener = await connect(identity);
			const reply = await exchange(opener, pairingRequest(port, windowBody()), true);
			expect(reply.status).toBe(200);
			return {
				opener,
				code: PairingWindow.parse(JSON.parse(reply.body.toString("utf8"))).pairingCode,
			};
		},
	};
}

export async function closeHttpHubs(): Promise<void> {
	await Promise.all(clients.splice(0).map((client) => client.close()));
	for (const context of contexts.splice(0)) await context.close();
	for (const fixture of fixtures.splice(0)) await fixture.remove();
}

export const windowBody = (pin: string = PIN): Buffer =>
	Buffer.from(JSON.stringify({ role: "device", pin }));

/** The status and fixed code of a refusal, whose body must be exactly the contract's. */
export function refused(reply: HttpReply): readonly [status: number, code: string] {
	const value = JSON.parse(reply.body.toString("utf8"));
	expect(reply.closed).toBe(true);
	expect(value).toEqual({ code: expect.any(String) });
	expect(
		checkApiErrorBytes(reply.body, reply.status) ||
			(reply.status === 403 && PairingRefusal.safeParse(value).success),
	).toBe(true);
	return [reply.status, value.code];
}
