import { Authorizer } from "../../authz/authorizer.ts";
import { effectiveCapabilities, plainRecord } from "../../authz/decide.ts";
import { AuthzError } from "../../authz/errors.ts";
import { closeNativeDeviceConnections, type NativeDevicePeer } from "../../authz/native-peer.ts";
import { revokePinScope } from "../../authz/scopes.ts";
import { NativeDraftRevisions } from "../../drafts/revisions.ts";
import {
	appendDevicesChangedInTransaction,
	appendOutboxRestoreChangedInTransaction,
	EventLog,
} from "../../events/log.ts";
import { WorkDatabase, type WorkScope } from "../../jobs/database.ts";
import type { TimerClock } from "../../kernel/clock.ts";
import type { MasterKey } from "../../kernel/master-key.ts";
import type { HubSession } from "../../lifecycle/session.ts";
import {
	destroyNativeOutboxProposals,
	NativeOutboxProposals,
	returnRevokedNativeOutboxInTransaction,
} from "../../outbox/propose.ts";
import { ApprovalRows } from "../../outbox/verifier-rows.ts";
import { HubStore, type SqlReader, type SqlTransaction } from "../../store/store.ts";
import { type AuthorityLifetime, refuseUnlessNamed } from "../device-confirmation/index.ts";
import {
	type DeviceGrant,
	DeviceRegistry,
	type RevocationActor,
	revokeDuringRecovery,
} from "../devices.ts";
import { currentApprovers } from "../devices-rows.ts";
import { forgetDeviceOperations } from "../pending-admin/records.ts";
import { PinService } from "../pin.ts";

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
const registryState = DeviceRegistry.prototype.state;
const registryFacts = DeviceRegistry.prototype.facts;
const revokeDevice = DeviceRegistry.prototype.revoke;
const requirePeer = Authorizer.prototype.requirePeerDevice;
const verifyPin = PinService.prototype.verify;
const discardPin = PinService.prototype.discard;
const destroyRevisions = NativeDraftRevisions.prototype.destroy;
// A message waiting to retry was claimed, so the approval it depends on is already consumed.
const APPROVED_WITH = `SELECT DISTINCT o.id FROM main.outbox o JOIN main.approvals a ON a.outbox_id=o.id
 WHERE a.device_id=? AND a.voided_at IS NULL AND o.state IN ('APPROVED','SCHEDULED','RETRY_WAIT') ORDER BY o.id`;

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
	const { store, masterKey, clock, recovery } = parts;
	const database = new WorkDatabase(store);
	const events = new EventLog(database, () => clock.wallMs());
	// Its own outbox: a device can still be revoked when the session's approvals can't be opened.
	const withOutbox = <T>(
		{ audit, devices, identity }: HubSession,
		work: (outbox: NativeOutboxProposals) => T,
	): T => {
		const revisions = new NativeDraftRevisions(store, audit, masterKey, clock);
		try {
			const outbox = new NativeOutboxProposals(
				store,
				audit,
				masterKey,
				revisions,
				devices,
				new Authorizer(devices),
				identity,
				clock,
			);
			try {
				return work(outbox);
			} finally {
				destroyNativeOutboxProposals(outbox);
			}
		} finally {
			destroyRevisions.call(revisions);
		}
	};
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
			const { audit, devices } = session;
			recovery.settle();
			const approvals = new ApprovalRows(store, audit, masterKey);
			const change = (tx: SqlTransaction, outbox: NativeOutboxProposals) => {
				const facts = registryFacts.call(devices, tx, device);
				if (!facts) throw new AuthzError("DEVICE_UNKNOWN");
				const { deviceId, epoch } = facts;
				const actor = by(tx);
				const recovering = recovery.inProgress(tx);
				// Only an approver opens a pairing window, so a hub that loses its last one gets no other.
				if (
					!recovering &&
					effectiveCapabilities(facts).includes("approve") &&
					currentApprovers(tx, epoch) === 1
				)
					throw new AuthzError("LAST_APPROVER");
				const revoked =
					actor.kind === "cli" && recovering
						? revokeDuringRecovery(devices, tx, deviceId)
						: revokeDevice.call(devices, tx, deviceId, actor);
				let reapproval = 0;
				if (revoked) {
					const at = clock.wallMs();
					const affected = tx.all<{ id: string }>(APPROVED_WITH, [deviceId]).map(({ id }) => id);
					const voided = approvals.voidRevoked(tx, deviceId, affected, at);
					reapproval = returnRevokedNativeOutboxInTransaction(outbox, tx, affected, at);
					// An item still collecting approvals stays pending, one approval short.
					for (const lost of voided)
						if (!affected.includes(lost.outboxId))
							appendOutboxRestoreChangedInTransaction(events, tx, lost);
					const userId = registryState.call(devices, tx).ownerUserId;
					if (userId !== null) appendDevicesChangedInTransaction(events, tx, { userId, deviceId });
				}
				return { key: facts.spkiSha256, result: Object.freeze({ revoked, reapproval }) };
			};
			const { key, result } = withOutbox(session, (outbox) =>
				database.write((work: WorkScope) => {
					const tx = database.sql(work);
					first?.(tx);
					return change(tx, outbox);
				}),
			);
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
		const { devices, pins } = lifetime.active();
		const authorizer = new Authorizer(devices);
		const approver = (db: SqlReader): DeviceGrant =>
			requirePeer.call(authorizer, db, peer, "approve");
		const { userId } = read.call(store, approver) as DeviceGrant;
		const proof = await verifyPin.call(pins, userId, pin, scope);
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
