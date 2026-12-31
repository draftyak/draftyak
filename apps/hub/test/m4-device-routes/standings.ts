import { randomBytes } from "node:crypto";
import { type ConnectionOptions, connect } from "node:tls";
import type { NativeFixture, TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";
import type { FakeDeviceIdentity } from "../support/fake-device/client.ts";

requireLoopbackNetworkGuard();
const [
	{ CONFIRMATION_PRESETS },
	{ canonicalize },
	{ signStatement },
	{ pairConfirmPinScope, revokePinScope },
	{ advanceEpochForRestore },
	{ nativePairingWindows },
	{ admit, bootstrap, device, idOf, owner, PIN },
	{ pairingExchange },
	{ sessionTransport, closeSessionTransport },
	{ connectFakeDevice },
] = await Promise.all([
	import("@draftyak/protocol/entities/device"),
	import("@draftyak/protocol/jcs"),
	import("@draftyak/protocol/sign"),
	import("../../src/authz/scopes.ts"),
	import("../../src/identity/devices.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../authz/native-fixture.ts"),
	import("../identity/original-session-admin-fixture.ts"),
	import("../lifecycle/session-helpers.ts"),
	import("../support/fake-device/harness.ts"),
]);

/** Every way a client certificate can stand with a hub that was restored once. */
export const STANDINGS = [
	"unknown",
	"revoked",
	"pending",
	"stale",
	"cli",
	"mobile",
	"desktop",
] as const;
export type Standing = (typeof STANDINGS)[number];
export interface PreparedStandings {
	readonly hid: string;
	readonly identities: Readonly<Record<Standing, FakeDeviceIdentity>>;
	readonly ids: Readonly<Record<Exclude<Standing, "unknown">, string>>;
}

/** Lets a device in through the owner's pairing window; it still waits for its confirmation. */
export async function pair(
	session: Awaited<ReturnType<SessionFixture["open"]>>,
	native: NativeFixture,
	opener: TestDevice,
): Promise<TestDevice> {
	const windows = await nativePairingWindows(session);
	const opened = await windows.open(opener.peer, { role: "device", pin: PIN });
	const { client, device: candidate } = await connectFakeDevice(native);
	const exchange = pairingExchange(client, opened.pairingCode);
	try {
		windows.claim(candidate.peer, exchange.claim);
		candidate.id = windows.reveal(candidate.peer, exchange.reveal).deviceId;
		return candidate;
	} finally {
		exchange.claim.fill(0);
		exchange.reveal.fill(0);
	}
}

export async function confirm(
	native: NativeFixture,
	approver: TestDevice,
	candidate: TestDevice,
	preset: "desktop" | "mobile" | "cli",
): Promise<void> {
	const nonce = randomBytes(16).toString("base64url");
	const at = Date.now();
	const body = {
		v: 1,
		hub: native.identity.hid,
		epoch: native.registry.currentState().epoch,
		device: idOf(approver),
		nonce,
		iat: at,
		exp: at + 30_000,
		candidate: idOf(candidate),
		role: "device",
		transportSpkiSha256: candidate.transportSpkiSha256,
		signingKey: candidate.signingKey,
		capabilities: [...CONFIRMATION_PRESETS[preset]],
	};
	const proof = await native.pins.verify(owner(native), PIN, pairConfirmPinScope(nonce));
	native.store.write((tx) =>
		native.registry.confirmByApprover(
			tx,
			{
				approver: idOf(approver),
				candidate: idOf(candidate),
				preset,
				statement: Buffer.from(canonicalize(body)),
				signature: signStatement("pair-confirm.v1", body, approver.privateKey),
			},
			proof,
		),
	);
}

/** Genuine pairing, bootstrap, restore, confirmation and revocation; no row is written by hand. */
export async function prepareStandings(fixture: SessionFixture): Promise<PreparedStandings> {
	const key = fixture.key();
	const session = await fixture.open({ masterKey: key });
	const native = await sessionTransport(session, key, fixture.folder);
	try {
		const stale = await bootstrap(native);
		native.store.write((tx) => {
			tx.run("DELETE FROM main.approval_pins WHERE user_id=?", [owner(native)]);
			advanceEpochForRestore(native.registry, tx);
		});
		const pending = await device(native);
		admit(native, pending);
		const desktop = await bootstrap(native);
		const cli = await pair(session, native, desktop);
		await confirm(native, desktop, cli, "cli");
		const mobile = await pair(session, native, desktop);
		await confirm(native, desktop, mobile, "mobile");
		const revoked = await pair(session, native, desktop);
		await confirm(native, desktop, revoked, "cli");
		const proof = await native.pins.verify(owner(native), PIN, revokePinScope(idOf(revoked)));
		native.store.write((tx) =>
			native.registry.revoke(tx, idOf(revoked), { kind: "device", id: idOf(desktop), proof }),
		);
		const unknown = await device(native);
		return {
			hid: session.hid,
			identities: { unknown, revoked, pending, stale, cli, mobile, desktop },
			ids: {
				revoked: idOf(revoked),
				pending: idOf(pending),
				stale: idOf(stale),
				cli: idOf(cli),
				mobile: idOf(mobile),
				desktop: idOf(desktop),
			},
		};
	} finally {
		await closeSessionTransport(native);
		await session.close();
	}
}

/** Moves a running hub to a new epoch as a restore does, then confirms one device again. */
export async function restoreAndConfirm(
	fixture: SessionFixture,
	session: Awaited<ReturnType<SessionFixture["open"]>>,
	prepared: PreparedStandings,
	again: "mobile" | "cli",
): Promise<void> {
	const native = await sessionTransport(session, fixture.key(), fixture.folder);
	try {
		native.store.write((tx) => {
			tx.run("DELETE FROM main.approval_pins");
			advanceEpochForRestore(native.registry, tx);
		});
		const approver = await bootstrap(native);
		const candidate = await device(native, prepared.identities[again] as TestDevice);
		candidate.id = prepared.ids[again];
		await confirm(native, approver, candidate, again);
	} finally {
		await closeSessionTransport(native);
	}
}

/** Everything the listener sends back to one request on its own TLS 1.3 connection. */
function converse(
	port: number,
	identity: FakeDeviceIdentity | undefined,
	bytes: Uint8Array | string,
	options: ConnectionOptions = {},
): Promise<{ readonly secured: boolean; readonly received: string }> {
	requireLoopbackNetworkGuard();
	return new Promise((resolve, reject) => {
		const socket = connect({
			host: "127.0.0.1",
			port,
			rejectUnauthorized: false,
			minVersion: "TLSv1.3",
			maxVersion: "TLSv1.3",
			...(identity && {
				key: identity.transportKey.export({ format: "pem", type: "pkcs8" }),
				cert: identity.certificate,
			}),
			...options,
		});
		let received = "";
		let secured = false;
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error("The device listener neither answered nor closed"));
		}, 20_000);
		socket.on("error", () => {});
		socket.once("secureConnect", () => {
			secured = true;
			socket.write(bytes);
		});
		socket.on("data", (chunk: Buffer) => {
			received += chunk.toString("latin1");
			if (/^HTTP\/1\.1 101 [\s\S]*\r\n\r\n/.test(received)) socket.destroy();
		});
		socket.once("close", () => {
			clearTimeout(timer);
			resolve({ secured, received });
		});
	});
}

export interface Reply {
	readonly status: string;
	readonly body: string;
}
function readReply(received: string): Reply {
	const split = received.indexOf("\r\n\r\n");
	const status = /^HTTP\/1\.1 ([0-9]{3}) /.exec(received)?.[1];
	if (split < 0 || !status) throw new Error("The device listener sent something other than HTTP");
	return { status, body: received.slice(split + 4) };
}
export async function reply(...input: Parameters<typeof converse>): Promise<Reply> {
	return readReply((await converse(...input)).received);
}
/**
 * The status with its error code, `closed` when the listener hung up without an answer, or
 * `no TLS` when the handshake itself failed.
 */
export async function answer(...input: Parameters<typeof converse>): Promise<string> {
	const { secured, received } = await converse(...input);
	if (received === "") return secured ? "closed" : "no TLS";
	const { status, body } = readReply(received);
	const code = /^\{"code":"([A-Z_]+)"\}$/.exec(body)?.[1];
	return code ? `${status} ${code}` : status;
}

export function http(
	port: number,
	method: string,
	target: string,
	headers: readonly string[] = [],
	body = "",
	connection: "close" | "keep-alive" = "close",
): string {
	return [
		`${method} ${target} HTTP/1.1`,
		`Host: 127.0.0.1:${port}`,
		`Connection: ${connection}`,
		...(body === ""
			? []
			: ["Content-Type: application/json", `Content-Length: ${Buffer.byteLength(body)}`]),
		...headers,
		"",
		body,
	].join("\r\n");
}
export function upgrade(port: number, headers: readonly string[] = []): string {
	return [
		"GET /device/v1/events HTTP/1.1",
		`Host: 127.0.0.1:${port}`,
		"Connection: Upgrade",
		"Upgrade: websocket",
		"Sec-WebSocket-Version: 13",
		`Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
		"Sec-WebSocket-Protocol: draftyak.events.v1",
		...headers,
		"",
		"",
	].join("\r\n");
}
