import type { TLSSocket } from "node:tls";
import { INBOX_PAGE_ITEMS, MessagePage } from "@draftyak/protocol/inbox-api";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { HubSession } from "../../src/lifecycle/session.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";
import type { FakeDevice, FakeDeviceIdentity } from "../support/fake-device/client.ts";
import { closeRunning, dial, openStream, runHub } from "./running.ts";
import { answer, http, prepareStandings, reply, upgrade } from "./standings.ts";

requireLoopbackNetworkGuard();
const [
	{ NativeDeviceTls },
	{ revokePinScope },
	{ advanceEpochForRestore },
	{ createDeviceConnections, RECHECK_MS },
	{ createNativeApiRouter },
	{ exchange, pairingRequest, request, socketClosed },
	{ mailSource, parsedMail },
	{ device, PIN },
	{ closeSessionTransport, sessionFixture, sessionTransport },
] = await Promise.all([
	import("../../src/index.ts"),
	import("../../src/authz/scopes.ts"),
	import("../../src/identity/devices.ts"),
	import("../../src/identity/device-events/connections.ts"),
	import("../../src/api/router.ts"),
	import("../api/device/route-helpers.ts"),
	import("../api/mail-fixture.ts"),
	import("../authz/native-fixture.ts"),
	import("../lifecycle/session-helpers.ts"),
]);

const fixtures: SessionFixture[] = [];
afterEach(async () => {
	await closeRunning();
	for (const fixture of fixtures.splice(0)) await fixture.remove();
});
function folder(): SessionFixture {
	const fixture = sessionFixture("draftyak-device-connections-");
	fixtures.push(fixture);
	return fixture;
}

/** Checks the PIN now, so that the revocation itself is one short commit later. */
async function revocation(
	session: HubSession,
	target: string,
	approver: string,
): Promise<() => void> {
	const owner = session.devices.currentState().ownerUserId;
	if (!owner) throw new Error("The hub has no owner");
	const proof = await session.pins.verify(owner, PIN, revokePinScope(target));
	return () => {
		session.store.write((tx) =>
			session.devices.revoke(tx, target, { kind: "device", id: approver, proof }),
		);
	};
}
/** Fails when the work outlasts `limit`, which stays far below every transport timeout. */
async function within<T>(limit: number, work: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error("A connection outlived its device")), limit);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

it("ends a revoked device's connections and leaves every other device alone", async () => {
	const fixture = folder();
	const { hid, identities, ids } = await prepareStandings(fixture);
	const { port, session } = await runHub(fixture);
	const revoke = await revocation(session, ids.desktop, ids.desktop);
	const opener = await dial(port, hid, identities.desktop);
	const window = Buffer.from(JSON.stringify({ role: "device", pin: PIN }));
	expect((await exchange(opener, pairingRequest(port, window), true)).status).toBe(200);
	const events = await openStream(port, identities.desktop);
	const kept = await openStream(port, identities.mobile);
	const idle = await dial(port, hid, identities.desktop);
	const mobile = await dial(port, hid, identities.mobile);
	const pending = await dial(port, hid, identities.pending);
	revoke();
	const [, , code] = await within(
		RECHECK_MS * 3,
		Promise.all([socketClosed(opener.socket), socketClosed(idle.socket), events.closed]),
	);
	expect(code).toBe(1008);
	expect(kept.socket.readyState).toBe(WebSocket.OPEN);
	for (const [client, confirmed] of [
		[mobile, true],
		[pending, false],
	] as const) {
		const status = await exchange(client, request(port, "GET", "/device/v1/status"));
		expect(JSON.parse(status.body.toString("utf8"))).toMatchObject({ confirmed });
	}
	// Reconnecting gets a plain refusal instead of a stream.
	const status = http(port, "GET", "/device/v1/status");
	expect(await answer(port, identities.desktop, status)).toBe("403 FORBIDDEN");
	expect(await answer(port, identities.desktop, upgrade(port))).toBe("403 FORBIDDEN");
});

it("gives a device the mail that the hub's own API gives it", async () => {
	const fixture = folder();
	const { identities } = await prepareStandings(fixture);
	const { port, session } = await runHub(fixture);
	const mailbox = await mailSource(session).mailbox();
	const text = "DYTEST \u{1F9A9} ".repeat(2000);
	const [first] = mailbox.seed(
		Array.from({ length: INBOX_PAGE_ITEMS + 1 }, (_, at) => ({
			thread: "DYTEST-thread",
			at,
			mail: at === 0 ? { body: { ...parsedMail().body, text } } : {},
		})),
	);
	const native = await sessionTransport(session, fixture.key(), fixture.folder);
	try {
		const { peer } = await device(native, identities.mobile as TestDevice);
		const hub = createNativeApiRouter(session);
		/** The device's answer, once it equals the hub's own byte for byte. */
		const read = async (path: string): Promise<{ status: string; body: string }> => {
			const over = await reply(port, identities.mobile, http(port, "GET", path));
			const own = hub.dispatch(peer, "GET", path, undefined);
			const body = Buffer.from(over.body, "latin1");
			expect([over.status, body.equals(own.body)], path).toEqual([String(own.status), true]);
			expect(over.body).not.toContain("DYTEST-secret");
			return { status: over.status, body: body.toString("utf8") };
		};
		const list = `/api/v1/conversations?accountId=${mailbox.id}`;
		const { conversations } = JSON.parse((await read(list)).body);
		expect(conversations).toHaveLength(1);
		const thread = `/api/v1/conversations/${conversations[0].id}/messages`;
		const page = MessagePage.parse(JSON.parse((await read(thread)).body));
		expect(page.messages).toHaveLength(INBOX_PAGE_ITEMS);
		const older = `${thread}?before=${page.nextBefore}`;
		const last = MessagePage.parse(JSON.parse((await read(older)).body));
		expect([last.messages.map(({ id }) => id), last.nextBefore]).toEqual([[first], null]);
		const body = await read(`/api/v1/messages/${first}/body`);
		expect(JSON.parse(body.body)).toMatchObject({ messageId: first, body: { text } });
		for (const [path, status, code] of [
			[`${list}&accountId=${mailbox.id}`, "400", "INVALID_REQUEST"],
			[`${list}&limit=1000`, "400", "INVALID_REQUEST"],
			[`${older}&before=${page.nextBefore}`, "400", "INVALID_REQUEST"],
			[`${thread}?afterId=${first}`, "400", "INVALID_REQUEST"],
			[`/api/v1/conversations?accountId=${first}`, "404", "NOT_FOUND"],
			[`/api/v1/conversations/${first}/messages`, "404", "NOT_FOUND"],
			[`/api/v1/messages/${mailbox.id}/body`, "404", "NOT_FOUND"],
		] as const)
			expect(await read(path), path).toEqual({ status, body: `{"code":"${code}"}` });
	} finally {
		await closeSessionTransport(native);
	}
});

it("stops a device's mail with its revocation, also between two pages", async () => {
	const fixture = folder();
	const { hid, identities, ids } = await prepareStandings(fixture);
	const { port, session } = await runHub(fixture);
	const mailbox = await mailSource(session).mailbox();
	const [first] = mailbox.seed(
		Array.from({ length: INBOX_PAGE_ITEMS + 1 }, (_, at) => ({ thread: "DYTEST-thread", at })),
	);
	const get = (path: string): string => http(port, "GET", path);
	const list = `/api/v1/conversations?accountId=${mailbox.id}`;
	const revoke = await revocation(session, ids.desktop, ids.desktop);
	const { conversations } = JSON.parse((await reply(port, identities.desktop, get(list))).body);
	const thread = `/api/v1/conversations/${conversations[0].id}/messages`;
	const page = MessagePage.parse(
		JSON.parse((await reply(port, identities.desktop, get(thread))).body),
	);
	const older = `${thread}?before=${page.nextBefore}`;
	const body = `/api/v1/messages/${first}/body`;
	const open = await dial(port, hid, identities.desktop);
	const late: Buffer[] = [];
	open.socket.on("data", (chunk: Buffer) => late.push(chunk));
	open.socket.on("error", () => {});
	revoke();
	open.socket.write(request(port, "GET", older));
	await within(RECHECK_MS * 3, socketClosed(open.socket));
	// Refused, unless the hub ended the connection before it read the request.
	expect(Buffer.concat(late).toString("latin1")).toMatch(
		/^(?:HTTP\/1\.1 403 [^{]*\{"code":"FORBIDDEN"\})?$/,
	);
	for (const path of [older, body, thread, list]) {
		expect(await answer(port, identities.desktop, get(path)), path).toBe("403 FORBIDDEN");
		expect(await answer(port, identities.pending, get(path)), path).toBe("403 FORBIDDEN");
		expect(await answer(port, identities.mobile, get(path)), path).toBe("200");
	}
});

it("ends every confirmed connection when a restore moves the epoch", async () => {
	const fixture = folder();
	const { hid, identities } = await prepareStandings(fixture);
	const { port, session } = await runHub(fixture);
	const events = await openStream(port, identities.mobile);
	const idle = await dial(port, hid, identities.cli);
	const pending = await dial(port, hid, identities.pending);
	session.store.write((tx) => advanceEpochForRestore(session.devices, tx));
	const [, code] = await within(
		RECHECK_MS * 3,
		Promise.all([socketClosed(idle.socket), events.closed]),
	);
	expect(code).toBe(1008);
	expect((await exchange(pending, request(port, "GET", "/device/v1/status"))).status).toBe(200);
	expect(await answer(port, identities.mobile, upgrade(port))).toBe("403 FORBIDDEN");
});

it("closes at once when the revocation's writer asks, and when rights can't be read", async () => {
	const fixture = folder();
	const { hid, identities, ids } = await prepareStandings(fixture);
	const session = await fixture.open();
	const revoke = await revocation(session, ids.cli, ids.desktop);
	const sockets: TLSSocket[] = [];
	const ended: Array<readonly [TLSSocket | undefined, number]> = [];
	const connections = createDeviceConnections(session, (socket, code) => {
		ended.push([socket, code]);
		return false;
	});
	const listener = new NativeDeviceTls(session.devices, session.identity, (peer, socket) => {
		connections.track(peer, socket);
		sockets.push(socket);
	});
	try {
		const port = await listener.listen();
		const open = async (identity: FakeDeviceIdentity): Promise<FakeDevice> => {
			const count = sockets.length;
			const client = await dial(port, hid, identity);
			await vi.waitFor(() => expect(sockets).toHaveLength(count + 1));
			return client;
		};
		const first = await open(identities.cli);
		const rest = [
			await open(identities.mobile),
			await open(identities.unknown),
			await open(identities.revoked),
		];
		connections.recheck();
		expect(ended).toEqual([]);
		revoke();
		connections.recheck();
		expect(ended).toEqual([[sockets[0], 1008]]);
		await within(RECHECK_MS, socketClosed(first.socket));
		expect(rest.map((client) => client.socket.closed)).toEqual([false, false, false]);
		session.devices.lock();
		connections.recheck();
		expect(ended.slice(1)).toEqual(sockets.slice(1).map((socket) => [socket, 1011]));
		await within(RECHECK_MS, Promise.all(rest.map((client) => socketClosed(client.socket))));
	} finally {
		connections.close();
		await listener.close();
	}
	expect(() => connections.track({} as never, sockets[0] as TLSSocket)).toThrow(
		"Device connections are closed",
	);
});
