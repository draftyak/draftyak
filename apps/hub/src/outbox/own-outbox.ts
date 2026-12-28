import { Authorizer } from "../authz/authorizer.ts";
import { NativeDraftRevisions } from "../drafts/revisions.ts";
import type { TimerClock } from "../kernel/clock.ts";
import type { MasterKey } from "../kernel/master-key.ts";
import type { HubSession } from "../lifecycle/session.ts";
import { destroyNativeOutboxProposals, NativeOutboxProposals } from "./propose.ts";

export interface OwnOutboxParts
	extends Pick<HubSession, "store" | "audit" | "devices" | "identity"> {
	readonly masterKey: MasterKey;
	readonly clock: TimerClock;
}

const destroyRevisions = NativeDraftRevisions.prototype.destroy;

/**
 * An outbox only for `work`, for a module that has to end items also when the session's approvals
 * can't be opened. Opening it reads the store, so it has to happen before the write it joins.
 */
export function withOwnOutbox<T>(
	parts: OwnOutboxParts,
	work: (outbox: NativeOutboxProposals) => T,
): T {
	const { store, audit, devices, identity, masterKey, clock } = parts;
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
			return work(outbox);
		} finally {
			destroyNativeOutboxProposals(outbox);
		}
	} finally {
		destroyRevisions.call(revisions);
	}
}
