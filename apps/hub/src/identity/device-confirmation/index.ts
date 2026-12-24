import type {
	Accepted,
	Challenge,
	OperationCreated,
	OperationReview,
} from "@draftyak/protocol/device-api";
import type { DeviceCapability } from "@draftyak/protocol/entities/device";
import { canonicalize } from "@draftyak/protocol/jcs";
import { candidateRefusal, plainRecord } from "../../authz/decide.ts";
import { AuthzError } from "../../authz/errors.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import { cliConfirmPinScope } from "../../authz/scopes.ts";
import { appendDevicesChangedInTransaction, EventLog } from "../../events/log.ts";
import { WorkDatabase, type WorkScope } from "../../jobs/database.ts";
import type { Clock } from "../../kernel/clock.ts";
import type { HubSession } from "../../lifecycle/session.ts";
import { HubStore, type SqlReader } from "../../store/store.ts";
import {
	acceptNativeChallenge,
	type ChallengeService,
	issueNativeChallenge,
	openNativePairConfirmation,
	reviewNativePairConfirmation,
} from "../challenges.ts";
import { DeviceRegistry } from "../devices.ts";
import { PinError, PinService } from "../pin.ts";

/** The hub's own code for a claimed device; undefined once its pairing window has ended. */
export type PairingCodeSource = (device: string) => string | undefined;

/** A pending device as the hub's trusted surface shows it. The name is the claimant's own text. */
export interface PendingDevice {
	readonly device: string;
	readonly name: string;
	readonly sas: string;
	readonly transportSpkiSha256: string;
	readonly signingKey: string;
}
export interface ConfirmedDevice {
	readonly device: string;
	readonly capabilities: readonly DeviceCapability[];
}

/** Later devices only: the first approver comes from bootstrap, which happens once per hub. */
export interface NativeDeviceConfirmation {
	/** A current approver selects the pending device and the preset it would get. */
	open(peer: NativeDevicePeer, request: unknown): OperationCreated;
	review(peer: NativeDevicePeer, operation: string): OperationReview;
	issue(peer: NativeDevicePeer, operation: string): Challenge;
	/** The signed statement and the PIN; nothing earlier gives the device any capability. */
	accept(peer: NativeDevicePeer, envelope: unknown): Promise<Accepted>;
	/** Trusted hub surface: what to compare with the other screen. */
	pending(device: string): PendingDevice;
	/** Trusted hub surface: the compared code and the PIN give read and draft, never more. */
	confirmFromCli(input: unknown): Promise<ConfirmedDevice>;
}

/** The admission every device decision shares; it grants no rights. */
export interface AuthorityLifetime {
	/** Aborts as soon as the session starts to close. */
	readonly closing: AbortSignal;
	/** Returns the original open session or refuses. */
	active(): HubSession;
	/** Keeps the session open until this work has settled. */
	track<T>(work: () => Promise<T>): Promise<T>;
}

const read = HubStore.prototype.read;
const registryState = DeviceRegistry.prototype.state;
const currentState = DeviceRegistry.prototype.currentState;
const registryFacts = DeviceRegistry.prototype.facts;
const confirm = DeviceRegistry.prototype.confirmFromCli;
const verifyPin = PinService.prototype.verify;
const discardPin = PinService.prototype.discard;

export function refuseUnlessNamed(error: unknown): AuthzError | PinError {
	return error instanceof AuthzError || error instanceof PinError
		? error
		: new AuthzError("UNAVAILABLE");
}

/** The device a trusted surface may act on: still pending, with a code to compare. */
export function pendingDevice(
	session: HubSession,
	db: SqlReader,
	device: unknown,
	codeOf: PairingCodeSource,
): PendingDevice {
	const { epoch } = registryState.call(session.devices, db);
	const facts =
		typeof device === "string" ? registryFacts.call(session.devices, db, device) : undefined;
	const refusal = candidateRefusal(facts, epoch);
	if (refusal || !facts) throw new AuthzError(refusal ?? "DEVICE_UNKNOWN");
	const sas = codeOf(facts.deviceId);
	if (typeof sas !== "string" || !/^[0-9]{6}$/.test(sas))
		throw new AuthzError("CANDIDATE_NOT_PENDING");
	return Object.freeze({
		device: facts.deviceId,
		name: facts.name,
		sas,
		transportSpkiSha256: facts.spkiSha256,
		signingKey: facts.approvalKey,
	});
}

export function createDeviceConfirmation(
	lifetime: AuthorityLifetime,
	parts: {
		readonly store: HubStore;
		readonly clock: Clock;
		readonly challenges: () => ChallengeService;
		readonly codeOf: PairingCodeSource;
	},
): NativeDeviceConfirmation {
	const { store, clock, challenges, codeOf } = parts;
	const database = new WorkDatabase(store);
	const events = new EventLog(database, () => clock.wallMs());
	const shared = <T>(work: (service: ChallengeService) => T): T => {
		lifetime.active();
		return work(challenges());
	};
	const pending = (device: unknown): PendingDevice => {
		try {
			const session = lifetime.active();
			return read.call(store, (db: SqlReader) =>
				pendingDevice(session, db, device, codeOf),
			) as PendingDevice;
		} catch (error) {
			throw refuseUnlessNamed(error);
		}
	};
	const confirmFromCli = async (raw: unknown): Promise<ConfirmedDevice> => {
		const input = plainRecord(raw, ["device", "sas", "pin"]);
		if (!input || typeof input.pin !== "string") throw new AuthzError("CANDIDATE_INVALID");
		const shown = pending(input.device);
		if (input.sas !== shown.sas) throw new AuthzError("STATEMENT_MISMATCH");
		const session = lifetime.active();
		const owner = currentState.call(session.devices).ownerUserId;
		if (owner === null) throw new AuthzError("NOT_BOOTSTRAPPED");
		const scope = cliConfirmPinScope(shown.device);
		const proof = await verifyPin.call(session.pins, owner, input.pin, scope);
		try {
			return database.write((work: WorkScope) => {
				const tx = database.sql(work);
				// The window can end, or another surface can decide, while the PIN is checked.
				const current = pendingDevice(lifetime.active(), tx, shown.device, codeOf);
				if (canonicalize(current) !== canonicalize(shown))
					throw new AuthzError("CANDIDATE_NOT_PENDING");
				const grant = confirm.call(session.devices, tx, shown.device, proof);
				appendDevicesChangedInTransaction(events, tx, {
					userId: grant.ownerUserId,
					deviceId: grant.deviceId,
				});
				return Object.freeze({ device: grant.deviceId, capabilities: grant.capabilities });
			});
		} catch (error) {
			throw refuseUnlessNamed(error);
		} finally {
			discardPin.call(session.pins, proof);
		}
	};
	return Object.freeze({
		open: (peer: NativeDevicePeer, request: unknown): OperationCreated =>
			shared((service) => openNativePairConfirmation(service, peer, request)),
		review: (peer: NativeDevicePeer, operation: string): OperationReview =>
			shared((service) => reviewNativePairConfirmation(service, peer, operation)),
		issue: (peer: NativeDevicePeer, operation: string): Challenge =>
			shared((service) =>
				issueNativeChallenge(service, peer, { kind: "pair-confirm.v1", id: operation }),
			),
		accept: (peer: NativeDevicePeer, envelope: unknown): Promise<Accepted> =>
			lifetime.track(async () =>
				shared((service) => acceptNativeChallenge(service, peer, "pair-confirm.v1", envelope)),
			),
		pending,
		confirmFromCli: (input: unknown): Promise<ConfirmedDevice> =>
			lifetime.track(async () => confirmFromCli(input)),
	});
}
