import { addAbortListener } from "node:events";
import { SEND_TICKET_TTL_MS } from "@draftyak/protocol/send-ticket";
import {
	type CredentialBinding,
	CredentialError,
	type CredentialRefresh,
	type CredentialVault,
} from "../credentials/vault.ts";
import type { HubStore } from "../store/store.ts";
import type { SendCredentialPort, Unclaimed } from "./executor.ts";
import { CLAIM_TIMEOUT_MS, HOLD_RETRY_MS, MIN_RETRY_MS, type PlanRow } from "./scheduler-rules.ts";

/** A claim needs a credential that outlives its ticket, and has some time of its own before that. */
const AHEAD_MS = SEND_TICKET_TTL_MS + CLAIM_TIMEOUT_MS;
const CREDENTIAL_KINDS = Object.freeze({ email: "gmail-oauth", chat: "slack-token" } as const);
const RUNNING: Unclaimed = Object.freeze({ kind: "busy", retryInMs: MIN_RETRY_MS });
const DUE: Unclaimed = Object.freeze({ kind: "busy", retryInMs: HOLD_RETRY_MS });
const GONE: Unclaimed = Object.freeze({ kind: "refused", reason: "state" });

/**
 * Refreshes through the hub's vault, which runs one exchange per credential at a time and stores a
 * new token before anything uses it.
 */
export function createNativeCredentialRefresh(options: {
	readonly store: HubStore;
	/** Of the same store. */
	readonly vault: CredentialVault;
	/** How a channel exchanges a token for a new one. Without it the claim takes the token as it is. */
	readonly exchanges: Readonly<Partial<Record<PlanRow["kind"], CredentialRefresh>>>;
}): SendCredentialPort {
	const { store, vault } = options,
		exchanges = { ...options.exchanges };

	/** The credential to refresh. In every other case the claim itself says what is wrong, if anything. */
	function findDue(owner: CredentialBinding): string | undefined {
		try {
			return store.write((tx) =>
				vault.refreshStateInTransaction(tx, owner, AHEAD_MS) === "due"
					? vault.describeBindingInTransaction(tx, owner).reference
					: undefined,
			);
		} catch {
			return undefined;
		}
	}
	/** What a claim would answer after a refresh that failed. */
	function afterFailure(owner: CredentialBinding): Unclaimed {
		try {
			return store.write((tx) => {
				if (vault.refreshStateInTransaction(tx, owner, AHEAD_MS) === "running") return RUNNING;
				// Throws once the credential is revoked, or lost to an exchange without a clear end.
				vault.describeBindingInTransaction(tx, owner);
				return DUE;
			});
		} catch (error) {
			return error instanceof CredentialError ? GONE : DUE;
		}
	}
	return Object.freeze({
		async refresh(
			{ accountId, kind }: Pick<PlanRow, "accountId" | "kind">,
			signal: AbortSignal,
		): Promise<Unclaimed | undefined> {
			const refresh = exchanges[kind],
				owner = { ownerKind: "account", ownerId: accountId, kind: CREDENTIAL_KINDS[kind] } as const,
				reference = refresh && !signal.aborted ? findDue(owner) : undefined;
			if (!refresh || reference === undefined) return undefined;
			const waiting = new AbortController(),
				stop = addAbortListener(signal, () => waiting.abort());
			try {
				await vault.withCredential(
					reference,
					owner,
					{
						requestClass: "read",
						refreshAheadMs: AHEAD_MS,
						signal: waiting.signal,
						refresh: (value, context) => {
							// From here on the vault's own time limit is the only one.
							stop[Symbol.dispose]();
							return refresh(value, context);
						},
					},
					() => undefined,
				);
				return undefined;
			} catch {
				return afterFailure(owner);
			} finally {
				stop[Symbol.dispose]();
			}
		},
	});
}
