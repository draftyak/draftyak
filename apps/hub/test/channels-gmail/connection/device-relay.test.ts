import { connect } from "node:tls";
import { afterEach, expect, it } from "vitest";
import {
	dispatchGmailRelay,
	isGmailRelay,
} from "../../../src/channels/gmail/connection/flow-routes.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { requireLoopbackNetworkGuard } from "../../helpers/loopback-network.ts";
import { MAILBOX, REDIRECT } from "./google-fixture.ts";
import {
	CLIENT,
	CODE,
	NEW_ACCOUNT,
	type SignInFixture,
	settle,
	signInFixture,
} from "./sign-in-fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ openNativeDeviceApi },
	{ attachNativeDeviceHttp },
	{ NativeDeviceTls },
	{ prepareRouteDevices, request },
	{ sessionFixture, nativeBinding },
	{ openFakeDevice },
	{ exchange },
] = await Promise.all([
	import("../../../src/api/device/context.ts"),
	import("../../../src/api/device/routes.ts"),
	import("../../../src/authz/native-peer.ts"),
	import("../../api/device/route-helpers.ts"),
	import("../../lifecycle/session-helpers.ts"),
	import("../../support/fake-device/client.ts"),
	import("../../api/device/route-helpers.ts"),
]);

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).toReversed()) await close();
});

const path = (id: string): string => `/device/v1/accounts/gmail/flow/${id}`;
function post(port: number, id: string, body: unknown, padTo = 0): Buffer {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	const bytes = Buffer.from(text.padEnd(padTo));
	return request(
		port,
		"POST",
		path(id),
		["Content-Type: application/json", `Content-Length: ${bytes.byteLength}`],
		bytes,
	);
}

it("carries a flow from the owner's client to Google's code over the device's own connection", async () => {
	const s: SignInFixture = await signInFixture();
	cleanup.push(() => s.close());
	const listener = new NativeDeviceTls(s.f.registry, s.f.identity, (peer, socket) =>
		attachNativeDeviceHttp(socket, async (step) => {
			if (!isGmailRelay(step)) throw new Error("Not a relay step");
			return dispatchGmailRelay(s.signIn, peer, step);
		}),
	);
	const port = await listener.listen();
	cleanup.push(() => listener.close());
	const send = async (
		id: string,
		body: unknown,
		{ certificate, transportKey } = s.device,
	): Promise<{ status: number; value: unknown }> => {
		const socket = connect({
			host: "127.0.0.1",
			port,
			cert: certificate,
			key: transportKey.export({ format: "pem", type: "pkcs8" }),
			rejectUnauthorized: false,
			minVersion: "TLSv1.3",
		});
		const chunks: Buffer[] = [];
		socket.on("data", (chunk: Buffer) => chunks.push(chunk));
		socket.once("secureConnect", () => socket.write(post(port, id, body)));
		await new Promise<void>((resolve, reject) => {
			socket.once("close", () => resolve());
			socket.once("error", reject);
		});
		const [head = "", text = ""] = Buffer.concat(chunks).toString().split("\r\n\r\n");
		return { status: Number(head.split(" ")[1]), value: JSON.parse(text) };
	};

	const { id: flowId } = s.signIn.start(s.device.peer, NEW_ACCOUNT);
	const client = { flowId, client: CLIENT, redirectUri: REDIRECT };
	const forbidden = { status: 403, value: { code: "FORBIDDEN" } };
	const phone = s.secondDevice("mobile");
	expect(await send("client", client, phone)).toEqual(forbidden);
	expect(await send("client", client)).toMatchObject({
		status: 200,
		value: { id: flowId, phase: "ready", clientId: CLIENT.clientId },
	});
	expect(await send("client", client)).toEqual({ status: 409, value: { code: "STALE" } });
	const { status, value } = await send("authorize", { flowId });
	expect(status).toBe(200);
	const { authorizationUrl } = value as { authorizationUrl: string };
	const state = new URL(authorizationUrl).searchParams.get("state");
	const answer = { flowId, state, code: CODE, redirectUri: REDIRECT };
	expect(await send("authorize", { flowId }, phone)).toEqual(forbidden);
	expect(await send("relay", answer, phone)).toEqual(forbidden);
	expect(await send("relay", answer)).toMatchObject({ status: 200, value: { id: flowId } });
	await settle();
	expect(s.now()).toMatchObject({ phase: "review", address: MAILBOX });
	expect(await send("relay", answer)).toEqual({ status: 409, value: { code: "STALE" } });
	expect(s.google.exchange).toHaveBeenCalledTimes(1);
});

it("mounts the relay on the hub's device listener for confirmed administrators", async () => {
	const fixture = sessionFixture("draftyak-gmail-relay-");
	cleanup.push(() => fixture.remove());
	const devices = await prepareRouteDevices(fixture);
	const context = await openNativeDeviceApi(
		{ folder: fixture.folder, nativeBinding, masterKey: fixture.key() },
		Object.freeze({ testUpstreams: false }),
	);
	cleanup.push(() => context.close());
	const { port, hid } = context.endpoint;
	const reply = async (bytes: Buffer, identity = devices.confirmed) => {
		const device = await openFakeDevice({ port, hid }, identity);
		cleanup.push(() => device.close());
		const { status, body } = await exchange(device, bytes);
		return { status, value: JSON.parse(body.toString()) };
	};
	const refused = (status: number, code: string) => ({ status, value: { code } });
	const flowId = newId();
	const client = { flowId, client: CLIENT, redirectUri: REDIRECT };
	const relay = { flowId, state: "A".repeat(43), code: CODE, redirectUri: REDIRECT };

	expect(await reply(post(port, "client", client))).toEqual(refused(404, "NOT_FOUND"));
	expect(await reply(post(port, "client", client, 32_768))).toEqual(refused(404, "NOT_FOUND"));
	expect(await reply(post(port, "client", client, 32_769))).toEqual(refused(413, "TOO_LARGE"));
	expect(await reply(post(port, "authorize", { flowId }))).toEqual(refused(404, "NOT_FOUND"));
	expect(await reply(post(port, "authorize", { flowId }, 513))).toEqual(refused(413, "TOO_LARGE"));
	expect(await reply(post(port, "relay", relay))).toEqual(refused(404, "NOT_FOUND"));
	expect(await reply(post(port, "relay", relay, 2049))).toEqual(refused(413, "TOO_LARGE"));
	expect(await reply(post(port, "relay", { ...relay, code: "" }))).toEqual(
		refused(400, "INVALID_REQUEST"),
	);
	expect(await reply(post(port, "authorize", "{"))).toEqual(refused(400, "INVALID_REQUEST"));
	expect(await reply(request(port, "GET", path("authorize")))).toEqual(
		refused(400, "INVALID_REQUEST"),
	);
	expect(await reply(post(port, "start", NEW_ACCOUNT))).toEqual(refused(404, "NOT_FOUND"));
	expect(await reply(post(port, "authorize", { flowId }), devices.pending)).toEqual(
		refused(403, "FORBIDDEN"),
	);
});
