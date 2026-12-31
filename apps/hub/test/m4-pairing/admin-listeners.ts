import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import type { DeviceListenerChange } from "../../src/identity/device-pairing/listener-changes.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [{ changeDeviceListeners, listenerChangePinScope }, { PIN }] = await Promise.all([
	import("../../src/identity/device-pairing/listener-changes.ts"),
	import("../authz/native-fixture.ts"),
]);

/** Makes one change as the local CLI, with a PIN proof for exactly that change. */
export async function changeListeners(
	session: HubSession,
	change: DeviceListenerChange,
): Promise<string> {
	const { ownerUserId, epoch } = session.devices.currentState();
	if (ownerUserId === null) throw new Error("Hub has no owner");
	const proof = await session.pins.verify(ownerUserId, PIN, listenerChangePinScope(epoch, change));
	return (
		session.store.write((tx) =>
			changeDeviceListeners(session, tx, change, { kind: "cli" }, proof),
		) ?? ""
	);
}

/** A port that another program holds at this address, or with `0.0.0.0` at every one. */
export async function heldPort(
	address = "127.0.0.1",
): Promise<{ port: number; release(): Promise<void> }> {
	const server = createServer().listen(0, address);
	await once(server, "listening");
	return {
		port: (server.address() as AddressInfo).port,
		async release() {
			server.close();
			await once(server, "close");
		},
	};
}
