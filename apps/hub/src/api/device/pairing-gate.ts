import { type NativeDevicePeer, nativePeerListener } from "../../authz/native-peer.ts";
import { hostPort, listenersFor } from "../../identity/device-pairing/addresses.ts";
import { deviceListeners } from "../../identity/device-pairing/listener-record.ts";
import type { HubSession } from "../../lifecycle/session.ts";

/**
 * Whether a Host header names where this connection arrived: the listener's own address, or a name
 * that an admin advertised for it.
 */
export function namesDeviceListener(
	session: HubSession,
	peer: NativeDevicePeer,
	host: string | undefined,
): boolean {
	const { address, port } = nativePeerListener(session.devices, peer);
	const own = hostPort(address, port);
	if (host === undefined || host === own) return host === own;
	const { binds, advertised } = session.store.read((db) =>
		deviceListeners(db, session.devices.state(db)),
	);
	return (
		advertised?.includes(host) === true &&
		binds.some((bind) => hostPort(bind.address, bind.port) === own) &&
		listenersFor(host, [own]).length > 0
	);
}
