import { peerOf } from "../../authz/decide.ts";
import { deviceApiError } from "../../authz/errors.ts";
import { type NativeDevicePeer, nativePeerSpki } from "../../authz/native-peer.ts";
import { assertHubSessionAdmission, type HubSession } from "../../lifecycle/session.ts";
import { DeviceRegistry } from "../devices.ts";
import { decideDeviceRequest } from "./allowlist.ts";

const registryState = DeviceRegistry.prototype.state;
const registryTransport = DeviceRegistry.prototype.factsByTransport;

/** Returns the device API error for a refused request, or undefined for an admitted one. */
export type DeviceRouteGate = (
	peer: NativeDevicePeer,
	method: unknown,
	target: unknown,
) => string | undefined;

/**
 * Decides each request from the certificate on its own TLS connection and the rights stored now.
 * It grants nothing: every handler still authorizes the same peer inside its own transaction.
 */
export function createDeviceRouteGate(session: HubSession): DeviceRouteGate {
	assertHubSessionAdmission(session);
	const { devices, store } = session;
	return (peer, method, target) => {
		try {
			assertHubSessionAdmission(session);
			const spki = nativePeerSpki(devices, peer);
			return store.read((db) => {
				const facts = registryTransport.call(devices, db, spki);
				const state = facts ?? registryState.call(devices, db);
				return decideDeviceRequest(peerOf(facts, state), method, target);
			});
		} catch (error) {
			return deviceApiError(error);
		}
	};
}
