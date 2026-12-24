import type { SendPolicyInput } from "@draftyak/extensions";
import {
	type Accepted,
	type Challenge,
	ChallengeRequest,
	type OperationCreated,
	OperationRequest,
	type OperationReview,
} from "@draftyak/protocol/device-api";
import type { HubMode } from "@draftyak/protocol/hub-runtime";
import { Ulid } from "@draftyak/protocol/scalars";
import { Authorizer } from "../../authz/authorizer.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import { NativeDraftRevisions } from "../../drafts/revisions.ts";
import { systemClock, type TimerClock } from "../../kernel/clock.ts";
import type { MasterKey } from "../../kernel/master-key.ts";
import { assertHubSessionAdmission, type HubSession } from "../../lifecycle/session.ts";
import {
	destroyNativeOutboxProposals,
	NativeOutboxProposals,
	type NativeProposalProviders,
} from "../../outbox/propose.ts";
import { lockSendApprovalVerifier, SendApprovalVerifier } from "../../outbox/verifier.ts";
import type { SendApprovalPolicyInput } from "../../outbox/verifier-types.ts";
import { HubStore, type SqlReader } from "../../store/store.ts";
import {
	lockNativeAdminOperations,
	NativeAccountModeOperations,
	openNativeAdminOperation,
	reviewNativeAdminOperation,
} from "../admin-operations.ts";
import {
	acceptNativeChallenge,
	ChallengeService,
	issueNativeChallenge,
	lockNativeChallenges,
} from "../challenges.ts";
import { dataCopy, failure, guard, refuse } from "../challenges-support.ts";
import { createPendingAdminRecords } from "./records.ts";
import { createRegisteredAdminOperations, type ModuleAnswer } from "./registered.ts";

/** Facts other hub services own. An operation that needs an absent one refuses. */
export interface PendingAdminPorts {
	/** The six digits kept for a candidate by the pairing window that admitted it. */
	readonly pairConfirmSas?: (candidateId: string) => string | undefined;
	/** Current native facts and flags for a saved draft. */
	readonly proposals?: NativeProposalProviders;
	/** How this hub runs. A composed module's operations need it. */
	readonly mode?: HubMode;
}
export type PendingAdminStatement = "approval.send.v1" | "pair-confirm.v1" | "admin.v1";

/** The device side of every approval: request, review, challenge, signed acceptance. */
export interface PendingAdminService {
	open(peer: NativeDevicePeer, request: unknown): OperationCreated;
	review(peer: NativeDevicePeer, id: string): OperationReview;
	challenge(peer: NativeDevicePeer, request: unknown): Challenge;
	accept(
		peer: NativeDevicePeer,
		statement: PendingAdminStatement,
		envelope: unknown,
	): Promise<Accepted>;
	/** What a composed module answers this device about operation `id`, which the device approved. */
	authorization(peer: NativeDevicePeer, id: string): ModuleAnswer;
	/** Refuses new work at once, then waits for approvals already being checked. */
	close(): Promise<void>;
}

interface Executor {
	readonly statement: PendingAdminStatement;
	open(peer: NativeDevicePeer, request: OperationRequest): OperationReview;
	review(peer: NativeDevicePeer, id: string): OperationReview;
}

const read = HubStore.prototype.read,
	assertKey = HubStore.prototype.assertMasterKey;
const requireKind = Authorizer.prototype.requirePeerKind;
const destroyRevisions = NativeDraftRevisions.prototype.destroy;
const openPair = ChallengeService.prototype.openPairConfirmation,
	reviewPair = ChallengeService.prototype.reviewPairConfirmation;

/** One coordinator per unlocked session; it retires any earlier one of the same store. */
export function createPendingAdminService(
	session: HubSession,
	masterKey: MasterKey,
	ports: PendingAdminPorts = {},
	clock: TimerClock = systemClock,
): PendingAdminService {
	const accepting = new Set<Promise<Accepted>>();
	const releases: Array<() => void> = [];
	let closed = false;
	let closing: Promise<void> | undefined;

	const active = (): void => {
		if (closed) refuse("UNAVAILABLE");
		assertHubSessionAdmission(session);
		assertKey.call(session.store, masterKey);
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

	const compose = () => {
		active();
		const { store, audit, devices, identity, pins, extensions } = session;
		const authorizer = new Authorizer(devices);
		const revisions = new NativeDraftRevisions(store, audit, masterKey, clock);
		releases.push(() => destroyRevisions.call(revisions));
		const proposals = new NativeOutboxProposals(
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
		);
		releases.push(() => destroyNativeOutboxProposals(proposals));
		const send = new SendApprovalVerifier(store, audit, devices, authorizer, {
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
		});
		releases.push(() => lockSendApprovalVerifier(send));
		const accountMode = new NativeAccountModeOperations(
			store,
			audit,
			masterKey,
			devices,
			authorizer,
			identity,
			clock,
		);
		releases.push(() => lockNativeAdminOperations(accountMode));
		const records = createPendingAdminRecords({ store, masterKey, authorizer, clock });
		releases.push(() => records.lock());
		const registered = createRegisteredAdminOperations({
			session,
			authorizer,
			clock,
			mode: ports.mode,
		});
		releases.push(() => registered.lock());
		const challenges = new ChallengeService(store, audit, pins, devices, authorizer, {
			identity,
			clock,
			send,
			admin: accountMode,
			registered,
			pending: records,
			...(ports.pairConfirmSas === undefined ? {} : { pairConfirmSas: ports.pairConfirmSas }),
		});
		releases.push(() => lockNativeChallenges(challenges));
		// A composed module may bring more kinds. Any other one refuses with one fixed code.
		const executors: ReadonlyMap<string, Executor> = new Map<string, Executor>([
			[
				"account.mode-full",
				{
					statement: "admin.v1",
					open: (peer, request) => openNativeAdminOperation(accountMode, peer, request),
					review: (peer, id) => reviewNativeAdminOperation(accountMode, peer, id),
				},
			],
			[
				"pair-confirm",
				{
					statement: "pair-confirm.v1",
					open: (peer, request) =>
						reviewPair.call(challenges, peer, openPair.call(challenges, peer, request).id),
					review: (peer, id) => reviewPair.call(challenges, peer, id),
				},
			],
		]);
		return { store, authorizer, records, registered, challenges, executors };
	};
	let parts: ReturnType<typeof compose>;
	try {
		parts = compose();
	} catch (error) {
		release();
		throw failure(error);
	}
	const { store, authorizer, records, registered, challenges, executors } = parts;
	const composed: Executor = {
		statement: "admin.v1",
		open: (peer, request) => registered.open(peer, request),
		review: (peer, id) => registered.review(peer, id),
	};
	const executor = (kind: string): Executor =>
		executors.get(kind) ?? (registered.serves(kind) ? composed : refuse("KIND_UNAVAILABLE"));
	const entry = <T>(work: () => T): T =>
		guard(() => {
			active();
			const result = work();
			active();
			return result;
		});

	const close = (): Promise<void> => {
		if (closing) return closing;
		closed = true;
		release();
		const attempt = Promise.allSettled([...accepting]).then(() => {
			if (!release()) refuse("UNAVAILABLE");
		});
		closing = attempt;
		void attempt.catch(() => {
			if (closing === attempt) closing = undefined;
		});
		return attempt;
	};

	return Object.freeze({
		open(peer: NativeDevicePeer, raw: unknown): OperationCreated {
			return entry(() => {
				const parsed = OperationRequest.safeParse(dataCopy(raw));
				if (!parsed.success) return refuse("INVALID_REQUEST");
				const request = parsed.data;
				const { open } = executor(request.kind);
				return Object.freeze({ id: records.open(peer, request, () => open(peer, request)) });
			});
		},
		review(peer: NativeDevicePeer, id: string): OperationReview {
			return entry(() => {
				if (!Ulid.safeParse(id).success) return refuse("INVALID_REQUEST");
				const held = records.find(peer, id);
				const review = executor(held.operation.kind).review(peer, id);
				if (
					review.id !== held.id ||
					review.kind !== held.operation.kind ||
					review.digest !== held.targetDigest ||
					review.expiresAt !== held.expiresAt
				)
					return refuse("STALE");
				return Object.freeze({
					...review,
					remainingMs: Math.min(review.remainingMs, held.remainingMs),
				});
			});
		},
		challenge(peer: NativeDevicePeer, raw: unknown): Challenge {
			return entry(() => {
				const parsed = ChallengeRequest.safeParse(dataCopy(raw));
				if (!parsed.success) return refuse("INVALID_REQUEST");
				const request = parsed.data;
				if (request.kind === "agent-session.v1") return refuse("KIND_UNAVAILABLE");
				read.call(store, (db: SqlReader) => {
					requireKind.call(authorizer, db, peer, request.kind);
				});
				if (
					request.kind !== "approval.send.v1" &&
					executor(records.find(peer, request.id).operation.kind).statement !== request.kind
				)
					return refuse("NOT_FOUND");
				return issueNativeChallenge(challenges, peer, request);
			});
		},
		async accept(
			peer: NativeDevicePeer,
			statement: PendingAdminStatement,
			envelope: unknown,
		): Promise<Accepted> {
			const work = entry(() => acceptNativeChallenge(challenges, peer, statement, envelope));
			accepting.add(work);
			try {
				const accepted = await work;
				records.settle(accepted.id);
				return accepted;
			} catch (error) {
				throw failure(error);
			} finally {
				accepting.delete(work);
			}
		},
		authorization(peer: NativeDevicePeer, id: string): ModuleAnswer {
			return entry(() =>
				Ulid.safeParse(id).success ? registered.authorization(peer, id) : refuse("INVALID_REQUEST"),
			);
		},
		close,
	});
}
