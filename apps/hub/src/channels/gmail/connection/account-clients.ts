import { fileURLToPath } from "node:url";
import type { GmailFlowClient } from "@draftyak/protocol/oauth-relay";
import type {
	CredentialActor,
	CredentialBinding,
	CredentialRefresh,
	CredentialVault,
} from "../../../credentials/vault.ts";
import { CredentialError } from "../../../credentials/vault.ts";
import type { WorkDatabase, WorkScope } from "../../../jobs/database.ts";
import { id } from "../../../jobs/values.ts";
import type { HubStore, SqlReader, SqlTransaction } from "../../../store/store.ts";
import type { GmailMailbox } from "../body-index.ts";
import { purgeFlows } from "./flow-rows.ts";
import {
	type GmailCredentialOptions,
	GmailCredentials,
	type GoogleDesktopClient,
} from "./google-credentials.ts";

export const GMAIL_CONNECTION_MIGRATIONS: string = fileURLToPath(
	new URL("./connection-migrations/", import.meta.url),
);

interface ClientRow {
	readonly clientId: string;
	readonly secretRef: string | null;
}
const SELECT = `SELECT client_id AS clientId,secret_ref AS secretRef
 FROM main.gmail_account_clients WHERE account_id=?`;
// The vault has no kind for an OAuth client secret; a provider key is the same sealed string.
const secretOwner = (accountId: string): CredentialBinding => ({
	ownerKind: "provider",
	ownerId: accountId,
	kind: "provider-key",
});
const unavailable = (): CredentialError => new CredentialError();
/** Google's client IDs start with the number of their Cloud project and a dash. */
const projectNumber = (clientId = ""): string | undefined => /^([1-9][0-9]*)-/.exec(clientId)?.[1];

export type GmailAccountClientOptions = Omit<GmailCredentialOptions, "clientFor">;
export type ClientRelation = "own" | "same-project" | "other-project" | "unknown";

/** The OAuth client each mailbox signed in with, and the mailbox's credentials built on it. */
export class GmailAccountClients {
	readonly #store: HubStore;
	readonly #vault: CredentialVault;
	readonly #database: WorkDatabase;
	#loaded: { readonly accountId: string; readonly client: GoogleDesktopClient } | undefined;
	/** Creates and replaces a mailbox's tokens. Refresh them through `refresh` below. */
	readonly credentials: GmailCredentials;
	/** The vault's refresh adapter for a connected mailbox, with that mailbox's own client. */
	readonly refresh: CredentialRefresh;
	constructor(options: GmailAccountClientOptions) {
		this.#store = options.store;
		this.#vault = options.vault;
		this.#database = options.database;
		this.credentials = new GmailCredentials({
			...options,
			clientFor: (accountId) => {
				if (this.#loaded?.accountId !== accountId) throw unavailable();
				return this.#loaded.client;
			},
		});
		this.refresh = async (value, context) => {
			const accountId = context.binding.ownerId;
			const client = await this.#load(accountId, context.signal);
			// The adapter asks for the client before its first await, so it never outlives this turn.
			this.#loaded = { accountId, client };
			try {
				return this.credentials.refresh(value, context);
			} finally {
				this.#loaded = undefined;
			}
		};
	}

	async #load(accountId: string, signal: AbortSignal): Promise<GoogleDesktopClient> {
		const row = this.#store.read((sql) => sql.get<ClientRow>(SELECT, [id(accountId)]));
		if (row === undefined) throw unavailable();
		const { clientId, secretRef } = row;
		if (secretRef === null) return { clientId };
		return this.#vault.withCredential(
			secretRef,
			secretOwner(accountId),
			{ requestClass: "read", signal },
			(value) => {
				if (value.kind !== "provider-key") throw unavailable();
				return { clientId, clientSecret: value.key };
			},
		);
	}

	/**
	 * How this client relates to the one the mailbox signed in with. Google's permissions cover a
	 * whole Cloud project, and revoking one ends them all.
	 */
	relation(sql: SqlReader, accountId: string, clientId: string): ClientRelation {
		const own = sql.get<ClientRow>(SELECT, [id(accountId)])?.clientId;
		if (own === clientId) return "own";
		const [project, other] = [projectNumber(own), projectNumber(clientId)];
		if (project === undefined || other === undefined) return "unknown";
		return project === other ? "same-project" : "other-project";
	}

	/** Whether the hub holds tokens for the mailbox that it can use. */
	hasTokens(sql: SqlReader, accountId: string): boolean {
		const row = sql.get(
			`SELECT 1 FROM main.gmail_credentials JOIN main.credentials ON id=credential_ref
			 WHERE account_id=? AND status='active'`,
			[id(accountId)],
		);
		return row !== undefined;
	}

	/** Binds the mailbox to the client it just signed in with, in place of an earlier one. */
	bindInTransaction(
		scope: WorkScope,
		accountId: string,
		client: GmailFlowClient,
		actor: CredentialActor,
	): void {
		const sql = this.#database.sql(scope);
		this.removeInTransaction(scope, accountId, actor);
		const secretRef =
			client.clientSecret === null
				? null
				: this.#vault.createInTransaction(
						sql,
						secretOwner(accountId),
						{ kind: "provider-key", key: client.clientSecret },
						actor,
					);
		sql.run(
			"INSERT INTO main.gmail_account_clients(account_id,client_id,secret_ref) VALUES(?,?,?)",
			[accountId, client.clientId, secretRef],
		);
	}

	/** Part of a purge: forgets the mailbox's client and deletes its sealed secret. */
	removeInTransaction(scope: WorkScope, accountId: string, actor?: CredentialActor): void {
		const sql = this.#database.sql(scope);
		const row = sql.get<ClientRow>(SELECT, [id(accountId)]);
		if (row === undefined) return;
		sql.run("DELETE FROM main.gmail_account_clients WHERE account_id=?", [accountId]);
		if (row.secretRef !== null)
			this.#vault.purgeInTransaction(sql, row.secretRef, secretOwner(accountId), actor);
	}

	/** What the sign-in keeps beside the tokens, deleted in a write that another module opened. */
	purge(sql: SqlTransaction, { accountId }: GmailMailbox): boolean {
		this.#database.join(sql, (scope) => {
			this.removeInTransaction(scope, accountId);
			purgeFlows(this.#database.sql(scope), accountId);
		});
		return false;
	}

	toJSON(): string {
		return "[REDACTED]";
	}
}
