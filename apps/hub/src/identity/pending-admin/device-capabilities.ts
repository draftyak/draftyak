import {
	AdminDeviceCapabilitiesSubject,
	canGrant,
	type OperationRequest,
} from "@draftyak/protocol/device-api";
import { CONFIRMATION_PRESETS, type DeviceCapability } from "@draftyak/protocol/entities/device";
import { jcsSha256 } from "@draftyak/protocol/hash";
import { STATEMENT_TTL_MS } from "@draftyak/protocol/statements";
import { Authorizer } from "../../authz/authorizer.ts";
import { effectiveCapabilities } from "../../authz/decide.ts";
import { AuthzError } from "../../authz/errors.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import { appendDevicesChangedInTransaction, EventLog } from "../../events/log.ts";
import { WorkDatabase } from "../../jobs/database.ts";
import type { Clock } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import type { HubSession } from "../../lifecycle/session.ts";
import { HubStore, type SqlReader } from "../../store/store.ts";
import { refuse, sample } from "../challenges-support.ts";
import { type DeviceFacts, DeviceRegistry } from "../devices.ts";
import type { AdminApprovals, AdminExecutor, AdminExecutors, ApprovalTarget } from "./approvals.ts";

export interface DeviceCapabilityParts {
	readonly session: Pick<HubSession, "store" | "devices">;
	readonly authorizer: Authorizer;
	readonly approvals: AdminApprovals;
	readonly clock: Clock;
}

const KIND = "security.device-capabilities";
const read = HubStore.prototype.read;
const requireKind = Authorizer.prototype.requirePeerKind;
const registryFacts = DeviceRegistry.prototype.facts;
const change = DeviceRegistry.prototype.changeCapabilities;
const changes = DeviceRegistry.prototype.capabilityChanges;

/** What the owner reviews; undefined when the device can't be given these rights. */
function widened(
	facts: DeviceFacts,
	capabilities: readonly DeviceCapability[],
): AdminDeviceCapabilitiesSubject | undefined {
	const { confirmedPreset: preset, deviceId: device, name, pairedAt } = facts;
	const ceiling: readonly DeviceCapability[] = preset ? CONFIRMATION_PRESETS[preset] : [];
	if (capabilities.some((right) => !ceiling.includes(right))) return undefined;
	return AdminDeviceCapabilitiesSubject.safeParse({
		device,
		name,
		transportSpkiSha256: facts.spkiSha256,
		signingKey: facts.approvalKey,
		pairedAt,
		// Empty while the device is unconfirmed or revoked, which makes no subject.
		current: effectiveCapabilities(facts),
		capabilities,
	}).data;
}

/**
 * The owner's approval of giving a device back rights that its confirmation allows. Taking rights
 * needs no approval, and only the comparison of the codes gives the right to approve.
 */
export function createDeviceCapabilityApprovals(parts: DeviceCapabilityParts): AdminExecutors {
	const { session, authorizer, approvals, clock } = parts;
	const { store, devices } = session;
	const wall = (): number => sample(clock).wall;
	const database = new WorkDatabase(store);
	const events = new EventLog(database, wall);

	const target = (peer: NativeDevicePeer, request: OperationRequest): ApprovalTarget => {
		if (request.kind !== KIND) return refuse("INVALID_REQUEST");
		const [device] = request.ids;
		return read.call(store, (db: SqlReader): ApprovalTarget => {
			const admin = requireKind.call(authorizer, db, peer, KIND);
			const facts = registryFacts.call(devices, db, device) ?? refuse("NOT_FOUND");
			if (device === admin.deviceId) throw new AuthzError("PRINCIPAL_REFUSED");
			const subject = widened(facts, request.capabilities) ?? refuse("STALE");
			if (!canGrant(admin.capabilities, subject)) throw new AuthzError("CAPABILITY_MISSING");
			return {
				subject,
				version: changes.call(devices, device),
				write: (work) => database.write((scope) => work(scope, database.sql(scope))),
				apply(_scope, sql, { owner: userId, deviceId, statement: { op: operation } }) {
					const { current: from, capabilities: to } = subject;
					change.call(devices, sql, { device, from, to, admin: deviceId, operation });
					appendDevicesChangedInTransaction(events, sql, { userId, deviceId: device });
				},
			};
		}) as ApprovalTarget;
	};
	const executor: AdminExecutor = Object.freeze({
		statement: "admin.v1",
		open(peer: NativeDevicePeer, request: OperationRequest) {
			const { subject, version } = target(peer, request);
			const at = wall();
			return approvals.add(
				{
					id: newId(at),
					kind: KIND,
					digest: jcsSha256(subject),
					version,
					expiresAt: at + STATEMENT_TTL_MS,
					target: (asking) => target(asking, request),
				},
				subject,
			);
		},
		review: approvals.review,
	});
	return Object.freeze([[KIND, executor] as const]);
}
