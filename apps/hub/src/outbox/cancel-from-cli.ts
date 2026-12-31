import { Ulid } from "@draftyak/protocol/scalars";
import { Authorizer } from "../authz/authorizer.ts";
import { NativeDraftRevisions } from "../drafts/revisions.ts";
import type { TimerClock } from "../kernel/clock.ts";
import type { MasterKey } from "../kernel/master-key.ts";
import type { HubSession } from "../lifecycle/session.ts";
import {
	cancelNativeOutboxFromCli,
	destroyNativeOutboxProposals,
	type NativeOutboxCancellation,
	NativeOutboxProposals,
} from "./propose.ts";

const destroyRevisions = NativeDraftRevisions.prototype.destroy;

/**
 * Trusted hub surface, without a device or a PIN: a cancellation only withdraws a send. The draft's
 * lock decides between it and a claim, exactly as it does for a device. Undefined for an unknown id.
 */
export function cancelOutboxFromCli(
	{ store, audit, devices, identity }: Pick<HubSession, "store" | "audit" | "devices" | "identity">,
	masterKey: MasterKey,
	clock: TimerClock,
	outboxId: string,
): NativeOutboxCancellation | undefined {
	if (!Ulid.safeParse(outboxId).success) return undefined;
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
			return cancelNativeOutboxFromCli(outbox, outboxId);
		} finally {
			destroyNativeOutboxProposals(outbox);
		}
	} finally {
		destroyRevisions.call(revisions);
	}
}
