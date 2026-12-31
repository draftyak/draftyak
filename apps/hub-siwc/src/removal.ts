import type { BeforeRemoveHandler } from "../../hub/src/index.ts";
import type { SiwcCredentials } from "./credential.ts";

// The siwc credential kind's removal hook. The hub awaits it for every AI instance it is about to
// delete, alone or with its plugin, and deletes nothing when it rejects.

/**
 * Revokes the instance's tokens at OpenAI, then deletes its vault entries and its siwc row.
 * Answers "revoke-unconfirmed" when OpenAI didn't confirm the revocation, and otherwise nothing.
 */
export function siwcBeforeRemove(
	credentials: Pick<SiwcCredentials, "revokeThenRemove">,
): BeforeRemoveHandler<string> {
	return async (instance) => {
		// Skipping what isn't an id would let the hub delete an instance whose tokens still work.
		if (typeof instance !== "string") throw new TypeError("Instance removal refused");
		// The hook passes no signal: the removal ends at its own limit or when the hub closes.
		const { signal } = new AbortController();
		return (await credentials.revokeThenRemove(instance, null, signal)) ?? undefined;
	};
}
