import { DeviceCapabilities, type DeviceCapability } from "@draftyak/protocol/entities/device";
import { Authorizer } from "../../authz/authorizer.ts";
import { effectiveCapabilities, plainRecord } from "../../authz/decide.ts";
import { AuthzError } from "../../authz/errors.ts";
import { closeNativeDeviceConnections, type NativeDevicePeer } from "../../authz/native-peer.ts";
import { appendDevicesChangedInTransaction, EventLog } from "../../events/log.ts";
import { WorkDatabase } from "../../jobs/database.ts";
import type { TimerClock } from "../../kernel/clock.ts";
import type { MasterKey } from "../../kernel/master-key.ts";
import { endDeviceChoicesInTransaction } from "../../policy/consent.ts";
import type { HubStore } from "../../store/store.ts";
import { type AuthorityLifetime, refuseUnlessNamed } from "../device-confirmation/index.ts";
import { decideAboutApprover } from "../device-revocation/approvals.ts";
import { DeviceRegistry } from "../devices.ts";
import { forgetDeviceOperations } from "../pending-admin/records.ts";

export interface NarrowedDevice {
	/** Everything the device may still do. */
	readonly capabilities: readonly DeviceCapability[];
	/** How many approved, scheduled or retrying messages need approval again. */
	readonly reapproval: number;
}

export interface NativeDeviceCapabilities {
	/**
	 * Leaves another device only the named rights. An admin asks for it without the PIN, because it
	 * only takes access away. Giving rights is a pending operation that the PIN approves. What would
	 * leave the asking device as the only one that can approve or administer is refused.
	 */
	narrow(peer: NativeDevicePeer, input: unknown): NarrowedDevice;
}

const registryFacts = DeviceRegistry.prototype.facts;
const change = DeviceRegistry.prototype.changeCapabilities;
const requirePeer = Authorizer.prototype.requirePeerDevice;

export function createDeviceCapabilities(
	lifetime: AuthorityLifetime,
	parts: {
		readonly store: HubStore;
		readonly masterKey: MasterKey;
		readonly clock: TimerClock;
	},
): NativeDeviceCapabilities {
	const { store, clock } = parts;
	const events = new EventLog(new WorkDatabase(store), () => clock.wallMs());
	const narrow = (peer: NativeDevicePeer, raw: unknown): NarrowedDevice => {
		const input = plainRecord(raw, ["device", "capabilities"]);
		const kept = DeviceCapabilities.safeParse(input?.capabilities).data;
		const device = input?.device;
		if (!kept || typeof device !== "string") throw new AuthzError("CANDIDATE_INVALID");
		const session = lifetime.active();
		const { audit, devices } = session;
		const { key, lost, result } = decideAboutApprover(session, parts, (tx, endApprovals) => {
			const admin = requirePeer.call(new Authorizer(devices), tx, peer, "admin");
			const facts = registryFacts.call(devices, tx, device);
			const held = facts ? effectiveCapabilities(facts) : [];
			if (!facts || held.length === 0) throw new AuthzError("DEVICE_UNKNOWN");
			if (facts.deviceId === admin.deviceId) throw new AuthzError("PRINCIPAL_REFUSED");
			if (kept.some((right) => !held.includes(right))) throw new AuthzError("PRESET_REFUSED");
			const capabilities = held.filter((right) => kept.includes(right));
			const lost = held.filter((right) => !kept.includes(right));
			let reapproval = 0;
			if (lost.length > 0) {
				const by = { admin: admin.deviceId, from: held, to: capabilities };
				change.call(devices, tx, { device, ...by });
				if (lost.includes("approve")) reapproval = endApprovals(device);
				if (lost.includes("admin"))
					endDeviceChoicesInTransaction(audit, events, tx, {
						deviceId: device,
						by: { kind: "device", id: admin.deviceId },
						at: clock.wallMs(),
					});
				const userId = admin.ownerUserId;
				appendDevicesChangedInTransaction(events, tx, { userId, deviceId: device });
			}
			return { key: facts.spkiSha256, lost, result: Object.freeze({ capabilities, reapproval }) };
		});
		if (lost.length > 0) {
			forgetDeviceOperations(store, device);
			closeNativeDeviceConnections(devices, key);
		}
		return result;
	};
	return Object.freeze({
		narrow(peer: NativeDevicePeer, input: unknown): NarrowedDevice {
			try {
				return narrow(peer, input);
			} catch (error) {
				throw refuseUnlessNamed(error);
			}
		},
	});
}
