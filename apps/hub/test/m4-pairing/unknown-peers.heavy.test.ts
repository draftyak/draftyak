import { afterAll, beforeAll, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { PreparedHub } from "./http-hub.ts";

requireLoopbackNetworkGuard();
const [
	{ DEVICE_API_ROUTES, DeviceStatus },
	{ createNativeApiRouter, NATIVE_API_ROUTE_DESCRIPTORS },
	{ candidateRequest, exchange, PIN, pairingRequest, request },
	{ closeOriginalSessionAdminFixtures, pairingExchange },
	{ closeHttpHubs, preparedHub, refused, windowBody },
	{ pairingHub },
] = await Promise.all([
	import("@draftyak/protocol/device-api"),
	import("../../src/index.ts"),
	import("../api/device/route-helpers.ts"),
	import("../identity/original-session-admin-fixture.ts"),
	import("./http-hub.ts"),
	import("./pairing-hub.ts"),
]);

let hub: PreparedHub;
beforeAll(async () => {
	hub = await preparedHub();
});
afterAll(async () => {
	await closeHttpHubs();
	await closeOriginalSessionAdminFixtures();
});

const post = (path: string, body: Uint8Array): Buffer =>
	request(
		hub.port,
		"POST",
		path,
		["Content-Type: application/json", `Content-Length: ${body.byteLength}`],
		body,
	);
const upgrade = (path: string): Buffer =>
	Buffer.from(
		`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${hub.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Protocol: draftyak.events.v1\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.alloc(16, 1).toString("base64")}\r\n\r\n`,
	);
/** A well-formed request for a route of the device API. */
function wellFormed(route: (typeof DEVICE_API_ROUTES)[number]): Buffer {
	if (route.id === "events") return upgrade(route.path);
	if (route.id === "pairing-window") return pairingRequest(hub.port, windowBody());
	if (route.method === "GET")
		return request(hub.port, "GET", route.path.replace("<id>", "01J00000000000000000000000"));
	const bodies: Record<string, unknown> = {
		bootstrap: { pin: PIN },
		"sync-pause": { paused: true },
	};
	return post(route.path, Buffer.from(JSON.stringify(bodies[route.id] ?? {})));
}

it("lets an unknown or revoked certificate reach the pairing paths only, window or not", async () => {
	for (const windowOpen of [false, true]) {
		const code = windowOpen ? (await hub.open(hub.devices.confirmed)).code : undefined;
		for (const identity of [undefined, hub.devices.revoked]) {
			for (const bytes of [
				...DEVICE_API_ROUTES.map(wellFormed),
				request(hub.port, "GET", "/"),
				request(hub.port, "GET", "/device/v1/not-a-route"),
				request(hub.port, "DELETE", "/device/v1/status"),
				request(hub.port, "GET", "/pair/v1"),
				pairingRequest(hub.port, Buffer.from("{")),
				pairingRequest(hub.port, Buffer.alloc(8_000, 0x20)),
				upgrade("/device/v1/not-a-route"),
			])
				expect(refused(await hub.send(identity, bytes))).toEqual([403, "FORBIDDEN"]);
			expect(
				refused(await hub.send(identity, candidateRequest(hub.port, "claim", Buffer.from("{}")))),
			).toEqual([403, "PAIR_CLAIM_INVALID"]);
		}
		if (code === undefined) continue;
		const device = await hub.connect();
		const { claim } = pairingExchange(device, code);
		const reply = await exchange(device, candidateRequest(hub.port, "claim", claim), true);
		expect(reply.status).toBe(200);
	}
	// A device the hub knows still learns what is wrong with its request.
	for (const [bytes, expected] of [
		[request(hub.port, "GET", "/device/v1/not-a-route"), [404, "NOT_FOUND"]],
		[request(hub.port, "DELETE", "/device/v1/status"), [400, "INVALID_REQUEST"]],
	] as const)
		expect(refused(await hub.send(hub.devices.confirmed, bytes))).toEqual(expected);
});

it("gives a pending device its status and nothing else", async () => {
	const { pending } = hub.devices;
	const served: Record<string, readonly [number, string]> = {
		bootstrap: [409, "STALE"],
		"pairing-window": [403, "FORBIDDEN"],
		"send-review": [403, "FORBIDDEN"],
		"sync-pause": [403, "FORBIDDEN"],
	};
	for (const route of DEVICE_API_ROUTES) {
		if (route.id === "events") {
			const { socket } = await hub.connect(pending);
			const answer = socket.setEncoding("latin1").toArray();
			socket.write(wellFormed(route));
			expect((await answer).join("")).toMatch(/^HTTP\/1\.1 403 /);
			continue;
		}
		const reply = await hub.send(pending, wellFormed(route));
		if (route.id === "status") {
			const status = DeviceStatus.parse(JSON.parse(reply.body.toString("utf8")));
			expect(status).toMatchObject({ confirmed: false, capabilities: [] });
		} else if (served[route.id])
			expect([route.id, ...refused(reply)]).toEqual([route.id, ...(served[route.id] ?? [])]);
		else expect([400, 403, 404]).toContain(refused(reply)[0]);
	}
});

it("has no pairing route on the app's API", async () => {
	expect(NATIVE_API_ROUTE_DESCRIPTORS.filter(({ path }) => path.includes("pair"))).toEqual([]);
	const { fixture } = await pairingHub();
	const router = createNativeApiRouter(fixture.originalSession);
	for (const path of ["/pair/v1/claim", "/pair/v1/reveal", "/device/v1/pairing/windows"])
		expect(router.dispatch(fixture.owner.device.peer, "POST", path, windowBody()).status).toBe(404);
});
