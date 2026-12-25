import type { CredentialVault } from "../../credentials/vault.ts";
import type { HubStore } from "../../store/store.ts";
import type { MetadataAccountRef } from "../../sync/apply.ts";
import type { GmailChannelError } from "./sync-binding.ts";

type Code = GmailChannelError["code"];

/** The Google tokens of an account, as the database had them at one moment. */
export interface GmailSignIn {
	/** The vault's reference. */
	readonly reference: string;
	/** Rises with every change of the tokens. */
	readonly generation: number;
	/** Whether a renewal runs, or was cut off. */
	readonly renewing: boolean;
}

export interface GmailSignInsOptions {
	readonly store: Pick<HubStore, "read" | "write">;
	readonly vault: Pick<
		CredentialVault,
		"describeInTransaction" | "replaceInTransaction" | "withCredential"
	>;
}

/** Google's refusals, each of which ends the sync of a mailbox until its owner does something. */
export const GMAIL_REFUSALS: ReadonlySet<Code> = new Set([
	"AUTH_EXPIRED",
	"AUTH_REVOKED",
	"PERMISSION_DENIED",
]);

/** Tells apart what Google refuses for good and what only needs a new token or a little time. */
export class GmailSignIns {
	readonly #options: GmailSignInsOptions;
	/** For each account whose token Google refused: the generation that ended that token. */
	readonly #refused = new Map<string, number>();
	constructor({ store, vault }: GmailSignInsOptions) {
		this.#options = { store, vault };
	}

	/** The sign-in to call with, or the answer for an account that has none or has changed. */
	read(account: MetadataAccountRef): GmailSignIn | "AUTH_REVOKED" | "TRANSIENT" {
		const { accountId, generation, pluginInstanceId } = account;
		return this.#options.store.read((sql) => {
			const current = sql.get(
				"SELECT 1 FROM main.accounts WHERE id=? AND generation=? AND plugin_instance_id=? AND account_json IS NOT NULL",
				[accountId, generation, pluginInstanceId],
			);
			if (current === undefined) return "TRANSIENT";
			const row = sql.get<{ reference: string; generation: number; status: string }>(
				`SELECT id AS reference,generation,status
				 FROM main.gmail_credentials JOIN main.credentials ON id=credential_ref
				 WHERE account_id=? AND invalid_at IS NULL AND status IN ('active','refreshing')`,
				[accountId],
			);
			if (row === undefined) return "AUTH_REVOKED";
			const { status, ...signIn } = row;
			return Object.freeze({ ...signIn, renewing: status !== "active" });
		});
	}

	/** A call has worked, so Google takes the account's token. */
	worked({ accountId }: MetadataAccountRef): void {
		this.#refused.delete(accountId);
	}

	/**
	 * What a failed call means, after another look at the sign-in that it was made with. Google may
	 * refuse a token that the hub still takes for valid, so only a renewed one that it refuses as well
	 * is given up.
	 */
	async judge(
		account: MetadataAccountRef,
		used: GmailSignIn,
		code: Code,
		signal: AbortSignal,
	): Promise<Code> {
		const now = this.read(account);
		if (typeof now === "string") return now;
		if (!GMAIL_REFUSALS.has(code)) {
			// Google says anything else only to a token that it takes.
			if (code !== "TRANSIENT") this.worked(account);
			return code;
		}
		if (now.renewing || now.reference !== used.reference) return "TRANSIENT";
		const refused = this.#refused.get(account.accountId);
		const renewed = refused !== undefined && used.generation >= refused && now.generation > refused;
		if (renewed && code !== "PERMISSION_DENIED") {
			this.#refused.delete(account.accountId);
			return "AUTH_EXPIRED";
		}
		if (now.generation !== used.generation) return "TRANSIENT";
		if (code === "PERMISSION_DENIED") return code;
		await this.#expire(account, now, signal);
		const ended = this.read(account);
		if (typeof ended === "string") return ended;
		this.#refused.set(account.accountId, ended.generation);
		return "TRANSIENT";
	}

	/** Ends the token before its time, so that the next request renews it. */
	async #expire(
		{ accountId }: MetadataAccountRef,
		{ reference, generation }: GmailSignIn,
		signal: AbortSignal,
	): Promise<void> {
		const { store, vault } = this.#options;
		const owner = { ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" } as const;
		try {
			await vault.withCredential(reference, owner, { requestClass: "read", signal }, (value) =>
				store.write((tx) => {
					const { generation: stored } = vault.describeInTransaction(tx, reference, owner);
					if (stored === generation && value.kind === "gmail-oauth")
						vault.replaceInTransaction(tx, reference, owner, { ...value, expiresAt: 0 });
				}),
			);
		} catch {
			// The change ends this use of the token too. A token whose time is over isn't lent at all.
		}
	}
}
