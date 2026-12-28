import type { OperationRequest, OperationReview } from "@draftyak/protocol/device-api";
import { Authorizer } from "../../authz/authorizer.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import type { WorkScope } from "../../jobs/database.ts";
import {
	PluginActivationError,
	type PluginActivationErrorCode,
} from "../../kernel/plugin-runtime-errors.ts";
import type { PluginActivations } from "../../plugins/activation/index.ts";
import { HubStore, type SqlReader, type SqlTransaction } from "../../store/store.ts";
import type { AdminAcceptContext, AdminAcceptedFacts } from "../challenges-admin.ts";
import { type ChallengeErrorCode, refuse } from "../challenges-support.ts";
import { type AdminApprovals, type ApprovalTarget, approvalContexts } from "./approvals.ts";
import type { PendingAdminRecords } from "./records.ts";

type Kind = "plugin.install" | "plugin.upgrade";
export type PluginOperationRequest = OperationRequest & { readonly kind: Kind };
export interface PluginExecutor {
	readonly statement: "admin.v1";
	/** Reads the plugin's files again before it answers with the operation's id. */
	openLater(peer: NativeDevicePeer, request: OperationRequest): Promise<string>;
	review(peer: NativeDevicePeer, id: string): OperationReview;
}
export type PluginExecutors = readonly (readonly [Kind, PluginExecutor])[];
export interface PluginApprovalParts {
	readonly store: HubStore;
	readonly authorizer: Authorizer;
	readonly records: PendingAdminRecords;
	readonly approvals: AdminApprovals;
	/** Closing waits for what is in here. */
	readonly running: Set<Promise<unknown>>;
	/** The session's one switch. It refuses while it can't be opened. */
	readonly activations: () => Promise<PluginActivations>;
}

/** What a device hears of the switch's refusals. */
const CODES: Readonly<Record<PluginActivationErrorCode, ChallengeErrorCode>> = Object.freeze({
	input: "INVALID_REQUEST",
	forbidden: "UNAVAILABLE",
	not_found: "NOT_FOUND",
	// The other operation ends within two minutes.
	conflict: "UNAVAILABLE",
	stale: "STALE",
	approval: "CHALLENGE_INVALID",
	// Final: these are no longer the files that were reviewed.
	files: "STALE",
	// The app no longer brings the version that was shown.
	release: "STALE",
	inactive: "UNAVAILABLE",
	unsettled: "UNAVAILABLE",
	unavailable: "UNAVAILABLE",
});
const read = HubStore.prototype.read;
const requireKind = Authorizer.prototype.requirePeerKind;

const contexts = approvalContexts();
/** Tells the plugin switch what the owner approved, in the manner of `consumeAccountApproval`. */
export function consumePluginApproval(
	context: AdminAcceptContext,
	sql: SqlTransaction,
	scope: WorkScope,
): AdminAcceptedFacts {
	return contexts.consume(context, sql, scope);
}

/**
 * The owner's approval of a plugin that comes with the app. The switch keeps the reviewed files and
 * selects them, in the transaction that uses the approval up.
 */
export function createPluginApprovals(parts: PluginApprovalParts): PluginExecutors {
	const { store, authorizer, records, approvals, running, activations } = parts;
	/** Each plugin's newest operation. */
	const newest = new Map<string, string>();

	/** Passes a fixed code on. For a lost right the authorizer is asked again: it knows which one. */
	const pass = (error: unknown, peer: NativeDevicePeer, kind: Kind, tx?: SqlReader): never => {
		const code = error instanceof PluginActivationError ? error.code : "unavailable";
		if (code === "forbidden") {
			const right = (db: SqlReader): unknown => requireKind.call(authorizer, db, peer, kind);
			if (tx) right(tx);
			else read.call(store, right);
		}
		return refuse(CODES[code]);
	};
	const target = (
		service: PluginActivations,
		peer: NativeDevicePeer,
		kind: Kind,
		id: string,
	): ApprovalTarget => {
		const review = () => {
			try {
				return service.review(peer, id);
			} catch (error) {
				return pass(error, peer, kind);
			}
		};
		const { subject } = review();
		return {
			subject,
			version: subject.to.registryGeneration,
			write: (work) => service.write(work),
			prepare: () => service.prepare(peer, id).catch((error) => pass(error, peer, kind)),
			apply(scope, sql, facts) {
				contexts.run(scope, sql, facts, (context) => {
					try {
						service.apply(scope, context);
					} catch (error) {
						pass(error, peer, kind, sql);
					}
				});
			},
		};
	};
	const open = async (peer: NativeDevicePeer, request: PluginOperationRequest): Promise<string> => {
		const { kind } = request;
		const [plugin = ""] = request.ids;
		const service = await activations().catch(() => refuse("UNAVAILABLE"));
		const cancel = (id: string): void => {
			try {
				service.cancel(peer, id);
				records.settle(id);
				approvals.drop(id);
			} catch {
				/* It is over already or another device's, or the device may no longer ask. */
			}
		};
		// Whoever asks again has left the last review. An answer that is being checked still counts.
		const last = newest.get(plugin);
		if (last !== undefined && !approvals.checking(last)) cancel(last);
		const { id, digest, expiresAt, subject } = await service
			.open(peer, request)
			.catch((error) => pass(error, peer, kind));
		const operation = {
			id,
			kind,
			digest,
			version: subject.to.registryGeneration,
			expiresAt,
			refs: { plugin },
			target: (peer: NativeDevicePeer) => target(service, peer, kind, id),
		};
		try {
			records.open(peer, request, () => approvals.add(operation, subject));
		} catch (error) {
			cancel(id);
			throw error;
		}
		newest.set(plugin, id);
		return id;
	};
	const executor: PluginExecutor = Object.freeze({
		statement: "admin.v1",
		openLater(peer: NativeDevicePeer, request: OperationRequest): Promise<string> {
			const work = open(peer, request as PluginOperationRequest);
			running.add(work);
			const ended = (): boolean => running.delete(work);
			void work.then(ended, ended);
			return work;
		},
		review: approvals.review,
	});
	return Object.freeze([
		["plugin.install", executor],
		["plugin.upgrade", executor],
	] as const);
}
