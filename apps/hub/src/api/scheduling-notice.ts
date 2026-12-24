import { UtcMs } from "@draftyak/protocol/scalars";
import { Authorizer, assertAuthorizerStore } from "../authz/authorizer.ts";
import { AuthzError } from "../authz/errors.ts";
import type { NativeDevicePeer } from "../authz/native-peer.ts";
import { systemClock } from "../kernel/clock.ts";
import { assertHubSessionAdmission, type HubSession } from "../lifecycle/session.ts";
import { HubStore, type SqlReader } from "../store/store.ts";

export interface SchedulingNotice {
	/** When the owner first confirmed the limits of scheduled sends; null until then. */
	readonly acknowledgedAt: number | null;
}
export interface SchedulingNoticeHandle {
	get(peer: NativeDevicePeer): SchedulingNotice;
	acknowledge(peer: NativeDevicePeer): SchedulingNotice;
}

const read = HubStore.prototype.read;
const write = HubStore.prototype.write;
const requirePeer = Authorizer.prototype.requirePeerDevice;
const assertCurrent = Authorizer.prototype.assertCurrentGrant;

function stored(db: SqlReader, owner: string): SchedulingNotice {
	const row = db.get<{ at: unknown }>(
		"SELECT acknowledged_at AS at FROM main.scheduling_notices WHERE user_id=?",
		[owner],
	);
	if (row === undefined) return Object.freeze({ acknowledgedAt: null });
	const at = UtcMs.safeParse(row.at);
	if (!at.success) throw new AuthzError("UNAVAILABLE");
	return Object.freeze({ acknowledgedAt: at.data });
}

/** Records that the owner has read a notice. It approves nothing and changes no send. */
export function createSchedulingNotice(session: HubSession): SchedulingNoticeHandle {
	assertHubSessionAdmission(session);
	const { store } = session;
	const authorizer = new Authorizer(session.devices);
	const live = (): void => {
		assertHubSessionAdmission(session);
		assertAuthorizerStore(authorizer, store);
	};
	live();
	return Object.freeze({
		get(peer: NativeDevicePeer): SchedulingNotice {
			live();
			return (read<SchedulingNotice>).call(store, (db) => {
				const grant = requirePeer.call(authorizer, db, peer, "read");
				const result = stored(db, grant.ownerUserId);
				assertCurrent.call(authorizer, db, grant);
				live();
				return result;
			});
		},
		acknowledge(peer: NativeDevicePeer): SchedulingNotice {
			live();
			return (write<SchedulingNotice>).call(store, (tx) => {
				const grant = requirePeer.call(authorizer, tx, peer, "admin");
				// The first confirmation stays; asking again changes nothing.
				tx.run(
					"INSERT INTO main.scheduling_notices(user_id,acknowledged_at) VALUES(?,?) ON CONFLICT(user_id) DO NOTHING",
					[grant.ownerUserId, UtcMs.parse(systemClock.wallMs())],
				);
				const result = stored(tx, grant.ownerUserId);
				if (result.acknowledgedAt === null) throw new AuthzError("UNAVAILABLE");
				const last = requirePeer.call(authorizer, tx, peer, "admin");
				if (last.ownerUserId !== grant.ownerUserId) throw new AuthzError("UNAVAILABLE");
				assertCurrent.call(authorizer, tx, last);
				live();
				return result;
			});
		},
	});
}
