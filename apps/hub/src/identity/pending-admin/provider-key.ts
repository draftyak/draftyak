import {
	AdminSecretSetSubject,
	type OperationRequest,
	type OperationReview,
} from "@draftyak/protocol/device-api";
import { jcsSha256 } from "@draftyak/protocol/hash";
import { STATEMENT_TTL_MS } from "@draftyak/protocol/statements";
import { AiInstanceError } from "../../ai/instances/configuration.ts";
import type { AiInstanceKeys } from "../../ai/instances/keys.ts";
import { Authorizer } from "../../authz/authorizer.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import { WorkDatabase } from "../../jobs/database.ts";
import type { Clock } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import { HubStore, type SqlReader } from "../../store/store.ts";
import { failure, refuse, sample } from "../challenges-support.ts";
import type { AdminApprovals, ApprovalTarget } from "./approvals.ts";
import type { OperationSecretCheck, PendingAdminRecords } from "./records.ts";

const KIND = "tool.secret-set";

export interface ProviderKeyExecutor {
	readonly statement: "admin.v1";
	readonly secret: OperationSecretCheck;
	open(peer: NativeDevicePeer, request: OperationRequest): OperationReview;
	review(peer: NativeDevicePeer, id: string): OperationReview;
}
export interface ProviderKeyApprovals {
	readonly executors: readonly (readonly [typeof KIND, ProviderKeyExecutor])[];
	/** Ends what still waits for a provider that changed or goes, with the key it may hold. */
	forget(instanceId: string): void;
}
export interface ProviderKeyApprovalParts {
	readonly store: HubStore;
	readonly authorizer: Authorizer;
	readonly records: PendingAdminRecords;
	readonly approvals: AdminApprovals;
	readonly clock: Clock;
	/** The session's own store of the owner's providers. It opens outside a store transaction. */
	readonly keys: () => AiInstanceKeys;
}

interface Waiting {
	readonly device: string;
	readonly instance: string;
	readonly intent: AdminSecretSetSubject["intent"];
}

const read = HubStore.prototype.read;
const requireKind = Authorizer.prototype.requirePeerKind;

/** A device hears only that a provider is unknown or that it can't take this key. */
function ask<T>(work: () => T): T {
	try {
		return work();
	} catch (error) {
		const code = error instanceof AiInstanceError ? error.code : "AI_INSTANCE_UNAVAILABLE";
		if (code === "AI_INSTANCE_NOT_FOUND") return refuse("NOT_FOUND");
		return refuse(code === "AI_INSTANCE_UNAVAILABLE" ? "UNAVAILABLE" : "STALE");
	}
}

/**
 * The owner's approval of a model provider's key. The review names the provider and the address
 * that the key is for. The key itself comes after it, and is stored in the transaction that uses
 * the approval up.
 */
export function createProviderKeyApprovals(parts: ProviderKeyApprovalParts): ProviderKeyApprovals {
	const { store, authorizer, records, approvals, clock, keys } = parts;
	const database = new WorkDatabase(store);
	/** Every operation that nothing has ended here yet, by its id. */
	const waiting = new Map<string, Waiting>();
	const end = (id: string): void => {
		waiting.delete(id);
		records.settle(id);
		approvals.drop(id);
	};

	const describe = (
		{ find }: AiInstanceKeys,
		db: SqlReader,
		owner: string,
		instanceId: string,
	): AdminSecretSetSubject => {
		const { instance, intent } = ask(() => find(db, owner, instanceId));
		const { id, configurationRevision, pluginId, providerName, endpoint, profile } = instance;
		const subject = AdminSecretSetSubject.safeParse({
			...{ v: 1, intent, instanceId: id, configurationRevision },
			...{ pluginId, providerName, endpoint, profile },
		});
		// The contract has rules of its own for what an owner can review.
		return subject.success ? subject.data : refuse("STALE");
	};
	const target = (
		peer: NativeDevicePeer,
		id: string,
		digest: string,
		instanceId: string,
	): ApprovalTarget => {
		const provider = ask(keys);
		/** The provider as the owner reviewed it. Once it differs, this operation is over. */
		const reviewed = (db: SqlReader, owner: string): AdminSecretSetSubject => {
			let subject: AdminSecretSetSubject | undefined;
			try {
				subject = describe(provider, db, owner, instanceId);
			} catch (error) {
				if (failure(error).wire === "UNAVAILABLE") throw error;
			}
			if (subject && jcsSha256(subject) === digest) return subject;
			end(id);
			return refuse("STALE");
		};
		const subject = read.call(store, (db: SqlReader) =>
			reviewed(db, requireKind.call(authorizer, db, peer, KIND).ownerUserId),
		) as AdminSecretSetSubject;
		return {
			subject,
			version: subject.configurationRevision,
			write: (work) => database.write((scope) => work(scope, database.sql(scope))),
			apply(_scope, sql, { owner, deviceId }) {
				reviewed(sql, owner);
				records.withSecret(id, (secret) =>
					ask(() => provider.set(sql, owner, instanceId, secret, { kind: "device", id: deviceId })),
				);
			},
			// The provider has its first key now, so what another request holds as that is over.
			committed() {
				for (const [other, asked] of waiting)
					if (other !== id && asked.instance === instanceId && asked.intent === "set") end(other);
			},
		};
	};
	const executor: ProviderKeyExecutor = Object.freeze({
		statement: "admin.v1",
		// The provider alone can tell whether a key is right; the request's own rules bound it.
		secret: () => true,
		open(peer: NativeDevicePeer, request: OperationRequest): OperationReview {
			const [instance = ""] = request.ids;
			const provider = ask(keys);
			const { device, subject } = read.call(store, (db: SqlReader) => {
				const { deviceId, ownerUserId } = requireKind.call(authorizer, db, peer, KIND);
				return { device: deviceId, subject: describe(provider, db, ownerUserId, instance) };
			}) as { device: string; subject: AdminSecretSetSubject };
			// Whoever asks again has left the last review. An answer that is being checked still counts.
			for (const [last, asked] of waiting)
				if (asked.device === device && asked.instance === instance && !approvals.checking(last))
					end(last);
			const at = sample(clock).wall;
			const id = newId(at);
			const digest = jcsSha256(subject);
			const review = approvals.add(
				{
					id,
					kind: KIND,
					digest,
					version: subject.configurationRevision,
					expiresAt: at + STATEMENT_TTL_MS,
					refs: { instance },
					target: (peer) => target(peer, id, digest, instance),
				},
				subject,
			);
			waiting.set(id, { device, instance, intent: subject.intent });
			return review;
		},
		review: approvals.review,
	});
	return Object.freeze({
		executors: Object.freeze([[KIND, executor] as const]),
		forget(instanceId: string): void {
			for (const [id, { instance }] of waiting) if (instance === instanceId) end(id);
		},
	});
}
