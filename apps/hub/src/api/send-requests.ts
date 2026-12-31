import type { DraftSendRequest, DraftSendResult } from "@draftyak/protocol/inbox-api";
import { AuthzError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { systemClock } from "../kernel/clock.ts";
import { type HubSession, nativeOutboxContext } from "../lifecycle/session.ts";
import { answerSendRequest, requestSendInTransaction } from "../outbox/send-request.ts";
import { draftBinding } from "./device/draft-context.ts";
import {
	captureNativeOutboxFooterPolicy,
	type NativeOutboxFooterPolicy,
	operateNativeOutbox,
} from "./device/outbox-context.ts";
import { itemOf } from "./outbox-routes.ts";

export interface NativeSendRequests {
	/** Undefined for an id that isn't one of the owner's drafts. */
	request(
		peer: NativeDevicePeer,
		draftId: string,
		request: DraftSendRequest,
	): DraftSendResult | undefined;
}

/**
 * Turns the owner's saved drafts into sends that wait for approval. Nothing here approves or sends.
 * Without a footer policy the hub doesn't know what it would send, so it refuses every request.
 */
export function createNativeSendRequests(
	session: HubSession,
	footerPolicy?: NativeOutboxFooterPolicy,
): NativeSendRequests {
	const policy =
		footerPolicy === undefined ? undefined : captureNativeOutboxFooterPolicy(footerPolicy);
	return Object.freeze({
		request(
			peer: NativeDevicePeer,
			draftId: string,
			request: DraftSendRequest,
		): DraftSendResult | undefined {
			const outcome = answerSendRequest(() =>
				operateNativeOutbox(
					nativeOutboxContext(session),
					peer,
					"draft",
					(proposals, tx, grant, scope, stores) => {
						if (grant.userId !== grant.ownerUserId) throw new AuthzError("PRINCIPAL_REFUSED");
						const bound = draftBinding(tx, draftId, stores.revisions);
						return (
							bound &&
							requestSendInTransaction(
								{
									...stores,
									proposals,
									tx,
									scope,
									peer,
									grant,
									hub: session.identity.hid,
									clock: systemClock,
								},
								bound,
								request,
							)
						);
					},
					policy,
				),
			);
			return outcome?.kind === "waiting"
				? { kind: "waiting", item: itemOf(outcome.record) }
				: outcome;
		},
	});
}
