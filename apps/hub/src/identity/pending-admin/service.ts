import {
	type Accepted,
	type Challenge,
	ChallengeRequest,
	type OperationCreated,
	OperationRequest,
	type OperationReview,
} from "@draftyak/protocol/device-api";
import { Ulid } from "@draftyak/protocol/scalars";
import { Authorizer } from "../../authz/authorizer.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import { HubStore, type SqlReader } from "../../store/store.ts";
import { openNativeAdminOperation, reviewNativeAdminOperation } from "../admin-operations.ts";
import {
	issueNativeChallenge,
	openNativePairConfirmation,
	reviewNativePairConfirmation,
} from "../challenges.ts";
import { dataCopy, failure, guard, refuse } from "../challenges-support.ts";
import type { NativeApprovalsHandle } from "../native-account-approvals.ts";
import type { ModuleAnswer } from "./registered.ts";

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

const read = HubStore.prototype.read;
const requireKind = Authorizer.prototype.requirePeerKind;

/** The device's way to the session's one set of approval services; closing it closes them. */
export function createPendingAdminService(approvals: NativeApprovalsHandle): PendingAdminService {
	const { store, authorizer, accountMode, records, registered, challenges, accountChanges } = guard(
		() => approvals.get(),
	);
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
					reviewNativePairConfirmation(
						challenges,
						peer,
						openNativePairConfirmation(challenges, peer, request).id,
					),
				review: (peer, id) => reviewNativePairConfirmation(challenges, peer, id),
			},
		],
		...accountChanges,
	]);
	const composed: Executor = {
		statement: "admin.v1",
		open: (peer, request) => registered.open(peer, request),
		review: (peer, id) => registered.review(peer, id),
	};
	const executor = (kind: string): Executor =>
		executors.get(kind) ?? (registered.serves(kind) ? composed : refuse("KIND_UNAVAILABLE"));
	const entry = <T>(work: () => T): T =>
		guard(() => {
			approvals.get();
			const result = work();
			approvals.get();
			return result;
		});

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
			try {
				return await approvals.get().accept(peer, statement, envelope);
			} catch (error) {
				throw failure(error);
			}
		},
		authorization(peer: NativeDevicePeer, id: string): ModuleAnswer {
			return entry(() =>
				Ulid.safeParse(id).success ? registered.authorization(peer, id) : refuse("INVALID_REQUEST"),
			);
		},
		close: approvals.close,
	});
}
