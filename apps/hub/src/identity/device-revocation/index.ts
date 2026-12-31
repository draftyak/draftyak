import { AuditChain } from "../../audit/chain.ts";
import { Authorizer } from "../../authz/authorizer.ts";
import { plainRecord } from "../../authz/decide.ts";
import { AuthzError, deviceApiError } from "../../authz/errors.ts";
import { closeNativeDeviceConnections, type NativeDevicePeer } from "../../authz/native-peer.ts";
import { revokePinScope } from "../../authz/scopes.ts";
import { appendDevicesChangedInTransaction, EventLog } from "../../events/log.ts";
import { WorkDatabase } from "../../jobs/database.ts";
import type { TimerClock } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import type { MasterKey } from "../../kernel/master-key.ts";
import { HubStore, type SqlReader, type SqlTransaction } from "../../store/store.ts";
import { type AuthorityLifetime, refuseUnlessNamed } from "../device-confirmation/index.ts";
import {
	type DeviceGrant,
	DeviceRegistry,
	type RevocationActor,
	revokeDuringRecovery,
} from "../devices.ts";
import { isLastApprover } from "../devices-rows.ts";
import { forgetDeviceOperations } from "../pending-admin/records.ts";
import { type PinProof, PinService } from "../pin.ts";
import { decideAboutApprover, type EndApprovals } from "./approvals.ts";

export interface RevokedDevice {
	/** False when it had been revoked before; its connections are closed again either way. */
	readonly revoked: boolean;
	/** How many approved, scheduled or retrying messages need approval again. */
	readonly reapproval: number;
}

/** The last approver goes only once recovery has started, whoever asks. */
export interface NativeDeviceRevocation {
	/** A current approver and the PIN. An approver may name itself. */
	revoke(peer: NativeDevicePeer, input: unknown): Promise<RevokedDevice>;
	/** Trusted hub surface, without a PIN. */
	revokeFromCli(device: unknown): RevokedDevice;
}

const read = HubStore.prototype.read;
const write = HubStore.prototype.write;
const append = AuditChain.prototype.append;
const registryState = DeviceRegistry.prototype.state;
const registryFacts = DeviceRegistry.prototype.facts;
const revokeDevice = DeviceRegistry.prototype.revoke;
const requirePeer = Authorizer.prototype.requirePeerDevice;
const verifyPin = PinService.prototype.verify;
const discardPin = PinService.prototype.discard;

export function createDeviceRevocation(
	lifetime: AuthorityLifetime,
	parts: {
		readonly store: HubStore;
		readonly masterKey: MasterKey;
		readonly clock: TimerClock;
		readonly recovery: {
			readonly settle: () => void;
			readonly inProgress: (db: SqlReader) => boolean;
		};
	},
): {
	readonly facade: NativeDeviceRevocation;
	/** On the hub's own surface, in one transaction with `first`, which runs before it. */
	readonly revokeAfter: (first: (tx: SqlTransaction) => void, device: string) => RevokedDevice;
} {
	const { store, clock, recovery } = parts;
	const events = new EventLog(new WorkDatabase(store), () => clock.wallMs());
	const decide = (
		device: string,
		by: (tx: SqlTransaction) => RevocationActor,
		{
			answering,
			first,
		}: { answering?: NativeDevicePeer; first?: (tx: SqlTransaction) => void } = {},
	): RevokedDevice => {
		try {
			const session = lifetime.active();
			const { devices } = session;
			recovery.settle();
			const change = (tx: SqlTransaction, endApprovals: EndApprovals) => {
				const facts = registryFacts.call(devices, tx, device);
				if (!facts) throw new AuthzError("DEVICE_UNKNOWN");
				const { deviceId } = facts;
				const actor = by(tx);
				const recovering = recovery.inProgress(tx);
				// Only an approver opens a pairing window, so a hub that loses its last one gets no other.
				if (!recovering && isLastApprover(tx, facts)) throw new AuthzError("LAST_APPROVER");
				const revoked =
					actor.kind === "cli" && recovering
						? revokeDuringRecovery(devices, tx, deviceId)
						: revokeDevice.call(devices, tx, deviceId, actor);
				let reapproval = 0;
				if (revoked) {
					reapproval = endApprovals(deviceId);
					const userId = registryState.call(devices, tx).ownerUserId;
					if (userId !== null) appendDevicesChangedInTransaction(events, tx, { userId, deviceId });
				}
				return { key: facts.spkiSha256, result: Object.freeze({ revoked, reapproval }) };
			};
			const { key, result } = decideAboutApprover(session, parts, (tx, endApprovals) => {
				first?.(tx);
				return change(tx, endApprovals);
			});
			forgetDeviceOperations(store, device);
			closeNativeDeviceConnections(devices, key, answering);
			return result;
		} catch (error) {
			throw refuseUnlessNamed(error);
		}
	};
	const revoke = async (peer: NativeDevicePeer, raw: unknown): Promise<RevokedDevice> => {
		const input = plainRecord(raw, ["device", "pin"]);
		if (!input || typeof input.device !== "string" || typeof input.pin !== "string")
			throw new AuthzError("CANDIDATE_INVALID");
		const { device, pin } = input;
		const scope = revokePinScope(device);
		const { audit, devices, pins } = lifetime.active();
		const authorizer = new Authorizer(devices);
		const approver = (db: SqlReader): DeviceGrant =>
			requirePeer.call(authorizer, db, peer, "approve");
		const { deviceId, userId } = read.call(store, approver) as DeviceGrant;
		let proof: PinProof;
		try {
			proof = await verifyPin.call(pins, userId, pin, scope);
		} catch (error) {
			const refusal = deviceApiError(error);
			// A hub that couldn't check the PIN has refused nobody.
			if (refusal !== "UNAVAILABLE")
				try {
					write.call(store, (tx: SqlTransaction) =>
						append.call(audit, tx, {
							id: newId(),
							at: clock.wallMs(),
							action: `device.revocation_refused.${refusal.toLowerCase()}`,
							actor: { kind: "device", id: deviceId },
							refs: { device },
						}),
					);
				} catch {
					/* The refusal stands without its audit record. */
				}
			throw error;
		}
		try {
			return decide(device, (tx) => ({ kind: "device", id: approver(tx).deviceId, proof }), {
				answering: peer,
			});
		} finally {
			discardPin.call(pins, proof);
		}
	};
	const facade: NativeDeviceRevocation = Object.freeze({
		revoke: (peer: NativeDevicePeer, input: unknown): Promise<RevokedDevice> =>
			lifetime.track(async () => revoke(peer, input)),
		revokeFromCli: (device: unknown): RevokedDevice => {
			if (typeof device !== "string") throw new AuthzError("CANDIDATE_INVALID");
			return decide(device, () => ({ kind: "cli" }));
		},
	});
	return {
		facade,
		revokeAfter: (first, device) => decide(device, () => ({ kind: "cli" }), { first }),
	};
}
