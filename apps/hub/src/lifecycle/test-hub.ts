import type { AuditChain } from "../audit/chain.ts";
import type { Clock } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import type { HubStore, SqlReader } from "../store/store.ts";

export type OtherHubsFolder = "TEST_DATA_FOLDER" | "REAL_DATA_FOLDER";

/** The first entry of a test hub's audit log, where it can neither be removed nor added later. */
const MADE_FOR_TESTS = "hub.made_for_tests";
const FIRST_ENTRY = "SELECT action FROM main.audit_events ORDER BY seq LIMIT 1";
const firstAction = (db: SqlReader): string | undefined =>
	db.get<{ action: string }>(FIRST_ENTRY)?.action;

/**
 * Why this hub must not open the store, if the store is one of the other kind. One that has neither
 * an identity nor an audit entry is still nobody's: its first run was interrupted.
 */
export function otherHubsFolder(
	store: HubStore,
	hub: { readonly test: boolean; readonly established: boolean },
): OtherHubsFolder | undefined {
	const first = store.read(firstAction);
	if (first === MADE_FOR_TESTS) return hub.test ? undefined : "TEST_DATA_FOLDER";
	return hub.test && (hub.established || first !== undefined) ? "REAL_DATA_FOLDER" : undefined;
}

/** Marks a new store before anything else is in it. The mark is part of every copy, too. */
export function markTestHub(store: HubStore, audit: AuditChain, clock: Clock): void {
	store.write((tx) => {
		if (firstAction(tx) === MADE_FOR_TESTS) return;
		const at = clock.wallMs();
		audit.append(tx, {
			id: newId(at),
			at,
			action: MADE_FOR_TESTS,
			actor: { kind: "hub", id: null },
			refs: {},
		});
	});
}
