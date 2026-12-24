import type { NativePairingWindows } from "../../src/identity/pairing-windows.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { OriginalSessionAdminFixture } from "../identity/original-session-admin-fixture.ts";
import type { FakeDeviceConnection } from "../support/fake-device/harness.ts";
import type { FakeDeviceIdentity } from "../support/fake-device/index.ts";

requireLoopbackNetworkGuard();
const [
	{ AuthzError },
	{ DevicePairingRefusal },
	{ NativeAdminError },
	{ PinError },
	{ nativePairingWindows },
	{ PIN },
	{ originalSessionAdminFixture, pairingExchange },
	{ connectFakeDevice },
] = await Promise.all([
	import("../../src/authz/errors.ts"),
	import("../../src/identity/devices-pairing.ts"),
	import("../../src/identity/admin-errors.ts"),
	import("../../src/identity/pin.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../authz/native-fixture.ts"),
	import("../identity/original-session-admin-fixture.ts"),
	import("../support/fake-device/harness.ts"),
]);

export interface PairingBytes {
	readonly claim: Buffer;
	readonly reveal: Buffer;
}
export interface PairingDevice extends FakeDeviceConnection {
	/** Fresh claim and reveal bytes for a code, bound to this device's own connection. */
	pair(pairingCode: string, name?: string): PairingBytes;
}
export interface PairingHub {
	readonly fixture: OriginalSessionAdminFixture;
	readonly windows: NativePairingWindows;
	/** Opens a window as the confirmed owner and returns its pairing code. */
	open(pin?: string): Promise<string>;
	/** A new device, or the one with this identity again. */
	connect(identity?: FakeDeviceIdentity): Promise<PairingDevice>;
	/** Devices recorded through an opened window. */
	recorded(): number;
}

/** A real session whose owner's desktop is confirmed and connected over the hub's TLS listener. */
export async function pairingHub(): Promise<PairingHub> {
	const fixture = await originalSessionAdminFixture();
	const windows = await nativePairingWindows(fixture.originalSession);
	return {
		fixture,
		windows,
		async open(pin = PIN) {
			return (await windows.open(fixture.owner.device.peer, { role: "device", pin })).pairingCode;
		},
		async connect(identity) {
			const connection = await connectFakeDevice(fixture.native, identity);
			fixture.clients.push(connection.client);
			return {
				...connection,
				pair: (code, name) => pairingExchange(connection.client, code, name),
			};
		},
		recorded: () =>
			fixture.originalSession.store.read(
				(db) =>
					db.get<{ n: number }>("SELECT count(*) AS n FROM devices WHERE claim_window='pairing'")
						?.n ?? -1,
			),
	};
}

/** The fixed code an operation refuses with, or "NONE"; any other error fails the test. */
export async function refusalOf(operation: () => unknown): Promise<string> {
	try {
		await operation();
	} catch (error) {
		if (
			error instanceof AuthzError ||
			error instanceof DevicePairingRefusal ||
			error instanceof NativeAdminError ||
			error instanceof PinError
		)
			return error.code;
		throw error;
	}
	return "NONE";
}

/** The same claim bytes with some members changed, removed (undefined) or added. */
export function altered(claim: Uint8Array, members: Record<string, unknown>): Buffer {
	return Buffer.from(
		JSON.stringify({ ...JSON.parse(Buffer.from(claim).toString("utf8")), ...members }),
	);
}

/** Another valid value of the same length. */
export const flipped = (text: string): string => `${text[0] === "0" ? "1" : "0"}${text.slice(1)}`;
