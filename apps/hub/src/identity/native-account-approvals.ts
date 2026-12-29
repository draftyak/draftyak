import type { SendPolicyInput } from "@draftyak/extensions";
import {
	type Accepted,
	type Challenge,
	OperationRequest,
	type OperationReview,
} from "@draftyak/protocol/device-api";
import type { HubMode } from "@draftyak/protocol/hub-runtime";
import { NativeAccountProviders } from "../ai/account-provider.ts";
import type { NativeAiInstances } from "../ai/instances/service.ts";
import { Authorizer } from "../authz/authorizer.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { NativeDraftRevisions } from "../drafts/revisions.ts";
import type { TimerClock } from "../kernel/clock.ts";
import type { MasterKey } from "../kernel/master-key.ts";
import {
	assertHubSessionAdmission,
	type HubSession,
	HubSessionError,
} from "../lifecycle/session.ts";
import {
	destroyNativeOutboxProposals,
	NativeOutboxProposals,
	type NativeProposalProviders,
} from "../outbox/propose.ts";
import { lockSendApprovalVerifier, SendApprovalVerifier } from "../outbox/verifier.ts";
import type { SendApprovalPolicyInput } from "../outbox/verifier-types.ts";
import type { ProviderInstances } from "../policy/instances.ts";
import {
	lockNativePolicyOperations,
	NativePolicyOperations,
	type NativePolicyOperationsOptions,
} from "../policy/operations.ts";
import type { HubStore } from "../store/store.ts";
import {
	lockNativeAdminOperations,
	NativeAccountModeOperations,
	openNativeAdminOperation,
	reviewNativeAdminOperation,
} from "./admin-operations.ts";
import { lockNativeBackupOperations, NativeBackupOperations } from "./backup-operations.ts";
import {
	acceptNativeChallenge,
	ChallengeService,
	issueNativeChallenge,
	lockNativeChallenges,
} from "./challenges.ts";
import { dataCopy, refuse } from "./challenges-support.ts";
import {
	type AccountApprovals,
	type AccountPorts,
	createAccountApprovals,
} from "./pending-admin/accounts.ts";
import { createAddressApprovals } from "./pending-admin/addresses.ts";
import { type AdminExecutors, createAdminApprovals } from "./pending-admin/approvals.ts";
import { type BackupDeliveries, createBackupDeliveries } from "./pending-admin/backup.ts";
import { createDeviceCapabilityApprovals } from "./pending-admin/device-capabilities.ts";
import { createPinChangeOperations, type PinChangeOperations } from "./pending-admin/pin-change.ts";
import {
	createPluginApprovals,
	type PluginApprovalParts,
	type PluginExecutors,
} from "./pending-admin/plugins.ts";
import {
	createProviderKeyApprovals,
	type ProviderKeyApprovals,
} from "./pending-admin/provider-key.ts";
import { createPendingAdminRecords, type PendingAdminRecords } from "./pending-admin/records.ts";
import {
	createRegisteredAdminOperations,
	type RegisteredAdminOperations,
} from "./pending-admin/registered.ts";

/** Opens and reviews account mode only; constituent services and keys stay with the session. */
export interface NativeAccountApprovals {
	open(peer: NativeDevicePeer, request: OperationRequest): OperationReview;
	review(peer: NativeDevicePeer, operationId: string): OperationReview;
	issue(peer: NativeDevicePeer, operationId: string): Challenge;
	accept(peer: NativeDevicePeer, raw: unknown): Promise<Accepted>;
}

/** Facts other hub services own. An operation that needs an absent one refuses. */
export interface NativeApprovalPorts extends AccountPorts {
	/** The six digits kept for a candidate by the pairing window that admitted it. */
	readonly pairConfirmSas?: (candidateId: string) => string | undefined;
	/** Current native facts and flags for a saved draft. */
	readonly proposals?: NativeProposalProviders;
	/** The plugin switch of a hub whose app release brings plugins. */
	readonly plugins?: PluginApprovalParts["activations"];
	/** The owner's AI provider instances, for the approvals that let one have content. */
	readonly providerInstances?: ProviderInstances;
	/** Ends what still runs for a provider that the owner took back for an account. */
	readonly providerWithdrawn?: NativePolicyOperationsOptions["withdrawn"];
	/** The session's store of the owner's model providers. */
	readonly aiInstances?: () => Pick<NativeAiInstances, "keys">;
	/** How this hub runs. A composed module's operations need it. */
	readonly mode?: HubMode;
}

/** The session's one set of approval services; a second challenge service would retire this one. */
export interface NativeApprovals {
	readonly store: HubStore;
	readonly authorizer: Authorizer;
	readonly accountMode: NativeAccountModeOperations;
	readonly backups: NativeBackupOperations;
	readonly deliveries: BackupDeliveries;
	readonly pinChange: PinChangeOperations;
	readonly policy: NativePolicyOperations;
	/** Which one provider each account uses; absent without a store of provider instances. */
	readonly providers: NativeAccountProviders | undefined;
	readonly records: PendingAdminRecords;
	/** The kinds a composed module brings; without one it serves none. */
	readonly registered: RegisteredAdminOperations;
	readonly challenges: ChallengeService;
	/** Connecting and disconnecting accounts, as far as a channel handed in a port. */
	readonly accountChanges: AccountApprovals["executors"];
	/** Switching plugins on; none without the plugin switch. */
	readonly pluginChanges: PluginExecutors;
	/** The keys of the owner's model providers; none without the store of these. */
	readonly providerKeys: ProviderKeyApprovals | undefined;
	/** The waiting messages that a send approval is about. */
	readonly proposals: NativeOutboxProposals;
	/** Giving a paired device a right. */
	readonly deviceChanges: AdminExecutors;
	/** Adding an address for devices, and setting those that pairing codes name. */
	readonly addressChanges: AdminExecutors;
	/** What the session's `accountApprovals()` returns. */
	readonly accounts: NativeAccountApprovals;
	/** The only way to accept: closing waits until it has settled. */
	accept(peer: NativeDevicePeer, statement: string, envelope: unknown): Promise<Accepted>;
}

/** Internal session lifetime seam; it is not a second public construction entry. */
export interface NativeApprovalsHandle {
	/** Composes on first use and refuses once closing has started. */
	get(): NativeApprovals;
	beginClose(): void;
	close(): Promise<void>;
}

const destroyRevisions = NativeDraftRevisions.prototype.destroy;

function unavailable(): never {
	throw new HubSessionError("SESSION_UNAVAILABLE");
}

/** Capture only. The original session caches this handle before calling get(). */
export function createNativeApprovalsHandle(
	session: HubSession,
	masterKey: MasterKey,
	clock: TimerClock,
	ports: NativeApprovalPorts,
): NativeApprovalsHandle {
	const accepting = new Set<Promise<unknown>>();
	const releases: Array<() => void> = [];
	let composed: NativeApprovals | undefined;
	let started = false;
	let closed = false;
	let closing: Promise<void> | undefined;

	const active = (): void => {
		if (closed) unavailable();
		assertHubSessionAdmission(session);
	};
	/** Newest first. A release that fails is kept for the next close. */
	const release = (): boolean => {
		for (let index = releases.length - 1; index >= 0; index--) {
			try {
				releases[index]?.();
				releases.splice(index, 1);
			} catch {
				/* Kept. */
			}
		}
		return releases.length === 0;
	};
	/** The session can start to close while a part is constructed. */
	const keep = <T>(part: T, free: (part: T) => void): T => {
		releases.push(() => free(part));
		active();
		return part;
	};
	const compose = (): NativeApprovals => {
		active();
		const { store, audit, devices, identity, pins, extensions } = session;
		const authorizer = new Authorizer(devices);
		const revisions = keep(new NativeDraftRevisions(store, audit, masterKey, clock), (part) =>
			destroyRevisions.call(part),
		);
		const proposals = keep(
			new NativeOutboxProposals(
				store,
				audit,
				masterKey,
				revisions,
				devices,
				authorizer,
				identity,
				clock,
				{},
				ports.proposals,
			),
			destroyNativeOutboxProposals,
		);
		const send = keep(
			new SendApprovalVerifier(store, audit, devices, authorizer, {
				identity,
				target: proposals,
				masterKey,
				clock,
				// Installed policies can only deny: a send that would need more approvals is refused instead.
				policy: Object.freeze({
					id: "extensions",
					evaluate: (input: SendApprovalPolicyInput) =>
						extensions.evaluateSendPolicy(input as SendPolicyInput),
				}),
			}),
			lockSendApprovalVerifier,
		);
		const accountMode = keep(
			new NativeAccountModeOperations(
				store,
				audit,
				masterKey,
				devices,
				authorizer,
				identity,
				clock,
			),
			lockNativeAdminOperations,
		);
		const backups = keep(
			new NativeBackupOperations(session, masterKey, clock),
			lockNativeBackupOperations,
		);
		const deliveries = createBackupDeliveries({ session, operations: backups, authorizer, clock });
		const records = keep(
			createPendingAdminRecords({
				store,
				masterKey,
				authorizer,
				clock,
				admit: (operation, device) => {
					if (operation.kind === "data.backup") deliveries.admit(device);
				},
			}),
			(part) => part.lock(),
		);
		const pinChange = keep(
			createPinChangeOperations({
				store,
				audit,
				pins,
				devices,
				authorizer,
				identity,
				records,
				clock,
			}),
			(part) => part.lock(),
		);
		const { providerInstances: instances, providerWithdrawn: withdrawn } = ports;
		const policy = keep(
			new NativePolicyOperations({
				store,
				audit,
				pins,
				masterKey,
				devices,
				authorizer,
				identity,
				clock,
				...(instances && { instances }),
				...(withdrawn && { withdrawn }),
			}),
			lockNativePolicyOperations,
		);
		const providers =
			instances &&
			keep(
				new NativeAccountProviders({
					store,
					audit,
					pins,
					masterKey,
					authorizer,
					clock,
					instances,
				}),
				(part) => part.lock(),
			);
		const registered = keep(
			createRegisteredAdminOperations({ session, authorizer, clock, mode: ports.mode }),
			(part) => part.lock(),
		);
		const challenges = keep(
			new ChallengeService(store, audit, pins, devices, authorizer, {
				identity,
				clock,
				send,
				admin: accountMode,
				backup: backups,
				pinChange,
				policy,
				registered,
				pending: records,
				pairConfirmSas: ports.pairConfirmSas,
			}),
			lockNativeChallenges,
		);
		const approvals = keep(createAdminApprovals({ session, authorizer, records, clock }), (part) =>
			part.lock(),
		);
		const accountChanges = keep(
			createAccountApprovals({ session, authorizer, approvals, clock, running: accepting }, ports),
			(part) => part.lock(),
		);
		const { plugins: activations, aiInstances } = ports;
		const providerKeys =
			aiInstances &&
			createProviderKeyApprovals({
				...{ store, authorizer, records, approvals, clock },
				keys: () => aiInstances().keys,
			});
		const pluginChanges = activations
			? createPluginApprovals({
					...{ store, authorizer, records, approvals, activations },
					running: accepting,
				})
			: [];
		const parts = { session, authorizer, approvals, clock };
		const deviceChanges = createDeviceCapabilityApprovals(parts);
		const addressChanges = createAddressApprovals(parts);
		const accept = (
			peer: NativeDevicePeer,
			statement: string,
			envelope: unknown,
		): Promise<Accepted> => {
			const work: Promise<Accepted> = acceptNativeChallenge(challenges, peer, statement, envelope)
				.then((accepted) => {
					records.settle(accepted.id);
					if (statement === "admin.v1") deliveries.start(peer, accepted.id);
					return accepted;
				})
				.finally(() => accepting.delete(work));
			accepting.add(work);
			return work;
		};
		const entry = <T>(work: () => T): T => {
			active();
			const result = work();
			active();
			return result;
		};
		const accounts: NativeAccountApprovals = Object.freeze({
			open: (peer: NativeDevicePeer, raw: OperationRequest): OperationReview =>
				entry(() => {
					const parsed = OperationRequest.safeParse(dataCopy(raw));
					if (!parsed.success) return refuse("INVALID_REQUEST");
					const request = parsed.data;
					const id = records.open(peer, request, () =>
						openNativeAdminOperation(accountMode, peer, request),
					);
					return reviewNativeAdminOperation(accountMode, peer, id);
				}),
			review: (peer: NativeDevicePeer, id: string): OperationReview =>
				entry(() => reviewNativeAdminOperation(accountMode, peer, records.find(peer, id).id)),
			issue: (peer: NativeDevicePeer, id: string): Challenge =>
				entry(() =>
					issueNativeChallenge(challenges, peer, {
						kind: "admin.v1",
						id: records.find(peer, id).id,
					}),
				),
			accept(peer: NativeDevicePeer, raw: unknown): Promise<Accepted> {
				active();
				return accept(peer, "admin.v1", raw);
			},
		});
		return Object.freeze({
			store,
			authorizer,
			accountMode,
			backups,
			deliveries,
			pinChange,
			policy,
			providers,
			records,
			registered,
			challenges,
			accountChanges: accountChanges.executors,
			pluginChanges,
			providerKeys,
			proposals,
			deviceChanges,
			addressChanges,
			accounts,
			accept,
		});
	};

	const beginClose = (): void => {
		closed = true;
		release();
	};
	return Object.freeze({
		get(): NativeApprovals {
			if (!started) {
				started = true;
				try {
					composed = compose();
				} catch {
					beginClose();
				}
			}
			active();
			return composed ?? unavailable();
		},
		beginClose,
		close(): Promise<void> {
			if (closing) return closing;
			beginClose();
			const deliveries = composed?.deliveries.close();
			// An acceptance still in its synchronous first part is added only after it.
			const attempt = Promise.resolve()
				.then(() => Promise.allSettled([...accepting, deliveries]))
				.then(() => {
					if (!release()) unavailable();
				});
			closing = attempt;
			void attempt.catch(() => {
				if (closing === attempt) closing = undefined;
			});
			return attempt;
		},
	});
}
