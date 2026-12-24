import type { SqlTransaction } from "../store/store.ts";

/**
 * What made an address a known contact: the outbox item, or the SHA-256 of the sent message. `at`
 * is when the hub stored that outcome or read that message, never the message's own date.
 */
export interface ContactProof {
	readonly kind: "verified-send" | "provider-sent";
	readonly ref: string;
	readonly at: number;
}

export function hasKnownContact(tx: SqlTransaction, accountId: string, address: string): boolean {
	return (
		tx.get("SELECT 1 FROM main.known_contacts WHERE account_id=? AND address_norm=?", [
			accountId,
			address,
		]) !== undefined
	);
}

/** Keeps the first proof that the hub saw and the latest one. Returns whether the contact is new. */
export function saveKnownContact(
	tx: SqlTransaction,
	accountId: string,
	address: string,
	{ kind, ref, at }: ContactProof,
): boolean {
	const added =
		tx.run(
			`INSERT INTO main.known_contacts(account_id,address_norm,first_kind,first_ref,first_at,last_kind,last_ref,last_at)
 VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account_id,address_norm) DO NOTHING`,
			[accountId, address, kind, ref, at, kind, ref, at],
		).changes === 1;
	if (!added)
		tx.run(
			"UPDATE main.known_contacts SET last_kind=?,last_ref=?,last_at=? WHERE account_id=? AND address_norm=? AND last_at<=?",
			[kind, ref, at, accountId, address, at],
		);
	return added;
}

/** Removes one bounded batch of an account's contacts. */
export function purgeKnownContacts(
	tx: SqlTransaction,
	accountId: string,
	limit: number,
): { readonly deleted: number; readonly more: boolean } {
	const { changes } = tx.run(
		`DELETE FROM main.known_contacts WHERE account_id=? AND address_norm IN
 (SELECT address_norm FROM main.known_contacts WHERE account_id=? ORDER BY address_norm LIMIT ?)`,
		[accountId, accountId, limit],
	);
	return {
		deleted: changes,
		more:
			tx.get("SELECT 1 FROM main.known_contacts WHERE account_id=? LIMIT 1", [accountId]) !==
			undefined,
	};
}
