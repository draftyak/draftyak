import { afterAll, beforeAll, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { PreparedHub } from "./http-hub.ts";

requireLoopbackNetworkGuard();
const [
	{ DeviceStatus },
	{ decodePairingPayload },
	{ candidateRequest, exchange, pairingRequest, request },
	{ pairingExchange },
	{ heldPort },
	{ closeHttpHubs, preparedHub, refused, windowBody },
] = await Promise.all([
	import("@draftyak/protocol/device-api"),
	import("@draftyak/protocol/pairing"),
	import("../api/device/route-helpers.ts"),
	import("../identity/original-session-admin-fixture.ts"),
	import("./admin-listeners.ts"),
	import("./http-hub.ts"),
]);

const NAME = "hub.home.arpa";
let hub: PreparedHub;
let taken: Awaited<ReturnType<typeof heldPort>>;
beforeAll(async () => {
	taken = await heldPort();
	hub = await preparedHub([
		{ kind: "bind", address: "127.0.0.1", port: taken.port },
		{ kind: "advertise", addresses: [`${NAME}:${taken.port}`, `127.0.0.1:${taken.port}`] },
	]);
});
afterAll(closeHttpHubs);

const naming = (host: string, bytes: Buffer): Buffer =>
	Buffer.from(bytes.toString("latin1").replace(/\r\nHost: [^\r]+/, `\r\nHost: ${host}`), "latin1");
const status = (host: string): Buffer =>
	naming(host, request(hub.port, "GET", "/device/v1/status"));
const events = (host: string): Buffer =>
	Buffer.from(
		`GET /device/v1/events HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Protocol: draftyak.events.v1\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.alloc(16, 1).toString("base64")}\r\n\r\n`,
	);

it("refuses a window while no device could reach its addresses, until one can", async () => {
	const ask = () => hub.send(hub.devices.confirmed, pairingRequest(hub.port, windowBody()));
	expect(refused(await ask())).toEqual([409, "WINDOW_UNAVAILABLE"]);
	await taken.release();
	const { code } = await hub.open(hub.devices.confirmed);
	expect(decodePairingPayload(code, Date.now()).addr).toEqual([
		`${NAME}:${taken.port}`,
		`127.0.0.1:${taken.port}`,
	]);
});

it("pairs a device through the advertised address and not through the hub's own", async () => {
	const { code } = await hub.open(hub.devices.confirmed);
	const local = await hub.connect();
	const missed = candidateRequest(hub.port, "claim", pairingExchange(local, code).claim);
	expect(refused(await exchange(local, missed))).toEqual([403, "PAIR_WINDOW_CLOSED"]);

	const device = await hub.connect(undefined, taken.port);
	const { claim, reveal } = pairingExchange(device, code);
	const host = `${NAME}:${taken.port}`;
	const claimed = await exchange(
		device,
		naming(host, candidateRequest(taken.port, "claim", claim)),
		true,
	);
	expect(claimed.status).toBe(200);
	const revealed = naming(host, candidateRequest(taken.port, "reveal", reveal));
	expect((await exchange(device, revealed)).status).toBe(204);

	const reply = await exchange(await hub.connect(device, taken.port), status(host));
	expect(DeviceStatus.parse(JSON.parse(reply.body.toString("utf8")))).toMatchObject({
		confirmed: false,
		capabilities: [],
	});
});

it("checks devices the same way at either address, and the name each one used", async () => {
	const at = {
		own: `127.0.0.1:${hub.port}`,
		added: `127.0.0.1:${taken.port}`,
		name: `${NAME}:${taken.port}`,
	};
	const { confirmed, revoked } = hub.devices;
	for (const [port, right, wrong] of [
		[hub.port, [at.own], [at.added, at.name, `${NAME}:${hub.port}`]],
		[taken.port, [at.added, at.name], [at.own, `other.home.arpa:${taken.port}`, NAME, ""]],
	] as const) {
		for (const host of right) {
			expect((await exchange(await hub.connect(confirmed, port), status(host))).status).toBe(200);
			for (const identity of [undefined, revoked])
				expect(refused(await exchange(await hub.connect(identity, port), status(host)))).toEqual([
					403,
					"FORBIDDEN",
				]);
		}
		for (const host of wrong)
			expect(refused(await exchange(await hub.connect(confirmed, port), status(host)))).toEqual([
				403,
				"FORBIDDEN",
			]);
		for (const host of [...right, ...wrong]) {
			const { socket } = await hub.connect(confirmed, port);
			const answer = new Promise<string>((resolve) =>
				socket.once("data", (chunk) => resolve(chunk.toString("latin1"))),
			);
			socket.write(events(host));
			const accepted = (right as readonly string[]).includes(host);
			expect([host, (await answer).slice(0, 13)]).toEqual([
				host,
				`HTTP/1.1 ${accepted ? 101 : 403} `,
			]);
			socket.destroy();
		}
	}
});
