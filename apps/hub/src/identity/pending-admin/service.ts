import {
	type Accepted,
	type BackupFile,
	type BackupPart,
	type Challenge,
	ChallengeRequest,
	type OperationCreated,
	OperationRequest,
	type OperationReview,
	OperationSecret,
	type OperationSecretHeld,
} from "@draftyak/protocol/device-api";
import { Ulid } from "@draftyak/protocol/scalars";
import { Authorizer } from "../../authz/authorizer.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import {
	isPolicyKind,
	locateNativePolicyProvider,
	openNativePolicyOperation,
	POLICY_KINDS,
	reviewNativePolicyOperation,
} from "../../policy/operations.ts";
import { HubStore, type SqlReader } from "../../store/store.ts";
import { openNativeAdminOperation, reviewNativeAdminOperation } from "../admin-operations.ts";
import { openNativeBackupOperation, reviewNativeBackupOperation } from "../backup-operations.ts";
import {
	issueNativeChallenge,
	openNativePairConfirmation,
	reviewNativePairConfirmation,
} from "../challenges.ts";
import { dataCopy, failure, guard, refuse } from "../challenges-support.ts";
import type { NativeApprovalsHandle } from "../native-account-approvals.ts";
import { pinChangeSecret } from "./pin-change.ts";
import type { PluginExecutor, PluginOperationRequest } from "./plugins.ts";
import type { OperationSecretCheck } from "./records.ts";
import type { ModuleAnswer } from "./registered.ts";

export type PendingAdminStatement = "approval.send.v1" | "pair-confirm.v1" | "admin.v1";

/** The device side of every approval: request, review, challenge, signed acceptance. */
export interface PendingAdminService {
	/**
	 * Finds out where the provider in a policy request leads. `open` and `challenge` need a fresh
	 * answer and can't wait for a name lookup themselves; every other request passes at once.
	 */
	locate(peer: NativeDevicePeer, request: unknown): Promise<void>;
	/** A plugin's files are read again first, so that request alone is answered with a promise. */
	open(peer: NativeDevicePeer, request: PluginOperationRequest): Promise<OperationCreated>;
	open(peer: NativeDevicePeer, request: unknown): OperationCreated;
	review(peer: NativeDevicePeer, id: string): OperationReview;
	/** The one secret an operation takes, sent after its review and before its challenge. */
	secret(peer: NativeDevicePeer, id: string, body: unknown): OperationSecretHeld;
	challenge(peer: NativeDevicePeer, request: unknown): Challenge;
	accept(
		peer: NativeDevicePeer,
		statement: PendingAdminStatement,
		envelope: unknown,
	): Promise<Accepted>;
	/** What a composed module answers this device about operation `id`, which the device approved. */
	authorization(peer: NativeDevicePeer, id: string): ModuleAnswer;
	/** The file of an approved backup, for the device that signed it and no other. */
	backupFile(peer: NativeDevicePeer, id: string): BackupFile;
	/** The next part of that file; `sent` tells when its answer has left the hub. */
	backupPart(
		peer: NativeDevicePeer,
		request: unknown,
		sent?: () => Promise<unknown>,
	): Promise<BackupPart>;
	/** Refuses new work at once, then waits for approvals being checked and ends any backup. */
	close(): Promise<void>;
}

interface Executor {
	readonly statement: PendingAdminStatement;
	/** Present for a kind that takes a secret. Until it holds one, it gets no challenge. */
	readonly secret?: OperationSecretCheck;
	open(peer: NativeDevicePeer, request: OperationRequest): OperationReview;
	review(peer: NativeDevicePeer, id: string): OperationReview;
}

const read = HubStore.prototype.read;
const requireKind = Authorizer.prototype.requirePeerKind;

/** The device's way to the session's one set of approval services; closing it closes them. */
export function createPendingAdminService(approvals: NativeApprovalsHandle): PendingAdminService {
	const {
		store,
		authorizer,
		accountMode,
		backups,
		deliveries,
		pinChange,
		policy,
		records,
		registered,
		challenges,
		accountChanges,
		pluginChanges,
		deviceChanges,
		addressChanges,
		providerKeys,
	} = guard(() => approvals.get());
	// A composed module may bring more kinds. Any other one refuses with one fixed code.
	const executors: ReadonlyMap<string, Executor | PluginExecutor> = new Map<
		string,
		Executor | PluginExecutor
	>([
		[
			"account.mode-full",
			{
				statement: "admin.v1",
				open: (peer, request) => openNativeAdminOperation(accountMode, peer, request),
				review: (peer, id) => reviewNativeAdminOperation(accountMode, peer, id),
			},
		],
		[
			"security.pin-change",
			{
				statement: "admin.v1",
				secret: pinChangeSecret,
				open: (peer, request) => pinChange.open(peer, request),
				review: (peer, id) => pinChange.review(peer, id),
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
		[
			"data.backup",
			{
				statement: "admin.v1",
				open: (peer, request) => {
					deliveries.check(peer);
					return openNativeBackupOperation(backups, peer, request);
				},
				review: (peer, id) => reviewNativeBackupOperation(backups, peer, id),
			},
		],
		...accountChanges,
		...pluginChanges,
		...(policy.connected ? POLICY_KINDS : []).map((kind): [string, Executor] => [
			kind,
			{
				statement: "admin.v1",
				open: (peer, request) => openNativePolicyOperation(policy, peer, request),
				review: (peer, id) => reviewNativePolicyOperation(policy, peer, id),
			},
		]),
		...deviceChanges,
		...addressChanges,
		...(providerKeys?.executors ?? []),
	]);
	const composed: Executor = {
		statement: "admin.v1",
		open: (peer, request) => registered.open(peer, request),
		review: (peer, id) => registered.review(peer, id),
	};
	const executor = (kind: string): Executor | PluginExecutor =>
		executors.get(kind) ?? (registered.serves(kind) ? composed : refuse("KIND_UNAVAILABLE"));
	const secretOf = (kind: string): OperationSecretCheck | undefined => {
		const chosen = executors.get(kind);
		return chosen && "secret" in chosen ? chosen.secret : undefined;
	};
	const entry = <T>(work: () => T): T =>
		guard(() => {
			approvals.get();
			const result = work();
			approvals.get();
			return result;
		});

	function open(peer: NativeDevicePeer, raw: PluginOperationRequest): Promise<OperationCreated>;
	function open(peer: NativeDevicePeer, raw: unknown): OperationCreated;
	function open(
		peer: NativeDevicePeer,
		raw: unknown,
	): OperationCreated | Promise<OperationCreated> {
		return entry(() => {
			const parsed = OperationRequest.safeParse(dataCopy(raw));
			if (!parsed.success) return refuse("INVALID_REQUEST");
			const request = parsed.data;
			const chosen = executor(request.kind);
			if ("openLater" in chosen)
				return chosen.openLater(peer, request).then(
					(id) => entry(() => Object.freeze({ id })),
					(error) => {
						throw failure(error);
					},
				);
			const { open, secret } = chosen;
			const id = records.open(peer, request, () => open(peer, request), secret !== undefined);
			return Object.freeze({ id });
		});
	}

	/** The policy request that a new operation makes, or that a challenge continues. */
	const operation = (peer: NativeDevicePeer, raw: unknown): OperationRequest | undefined => {
		const copy = dataCopy(raw);
		const challenge = ChallengeRequest.safeParse(copy).data;
		return challenge?.kind === "admin.v1"
			? records.find(peer, challenge.id).operation
			: OperationRequest.safeParse(copy).data;
	};

	return Object.freeze({
		async locate(peer: NativeDevicePeer, raw: unknown): Promise<void> {
			try {
				const asked = entry(() => operation(peer, raw));
				const instance = asked && isPolicyKind(asked.kind) ? asked.ids[1] : undefined;
				if (instance !== undefined && policy.connected)
					await locateNativePolicyProvider(policy, peer, instance);
			} catch (error) {
				throw failure(error);
			}
		},
		open,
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
		secret(peer: NativeDevicePeer, id: string, raw: unknown): OperationSecretHeld {
			return entry(() => {
				const parsed = OperationSecret.safeParse(dataCopy(raw));
				if (!parsed.success || !Ulid.safeParse(id).success) return refuse("INVALID_REQUEST");
				const { secret } = parsed.data;
				const bytes = Buffer.alloc(secret.length);
				try {
					bytes.write(secret, "latin1");
					records.hold(peer, id, bytes, secretOf);
				} finally {
					bytes.fill(0);
				}
				return Object.freeze({ id });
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
		backupFile: (peer: NativeDevicePeer, id: string) => entry(() => deliveries.file(peer, id)),
		backupPart: async (
			peer: NativeDevicePeer,
			request: unknown,
			sent?: () => Promise<unknown>,
		): Promise<BackupPart> => entry(() => deliveries.part(peer, request, sent)),
		close: approvals.close,
	});
}
