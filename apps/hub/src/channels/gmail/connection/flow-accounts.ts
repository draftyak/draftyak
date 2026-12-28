import { AdminAccountConnectSubject } from "@draftyak/protocol/device-api";
import type { Account } from "@draftyak/protocol/entities/account";
import type { AccountRecord, NativeAccounts } from "../../../accounts/records.ts";
import type { CredentialActor, CredentialValue } from "../../../credentials/vault.ts";
import type { WorkDatabase, WorkScope } from "../../../jobs/database.ts";
import type { GmailAccountClients } from "./account-clients.ts";
import type { FlowRow } from "./flow-rows.ts";
import {
	defaultAlias,
	type GmailFlowReason,
	type GmailFlowStart,
	refuseFlow,
} from "./flow-values.ts";
import type { GmailFlowClient } from "./google-oauth.ts";

/** The installed, switched-on Gmail plugin instance that connected mailboxes belong to. */
export interface GmailInstallation {
	readonly pluginInstanceId: string;
	readonly generation: number;
}
export type FlowChoice = Pick<
	FlowRow,
	"accountId" | "reconnect" | "alias" | "mode" | "historyLimitDays" | "disclosureVersion"
>;
export interface SignedInMailbox {
	readonly address: string;
	readonly client: GmailFlowClient;
}

type EmailAccount = Extract<Account, { channel: "email" }>;
interface EmailRecord {
	readonly account: EmailAccount;
	readonly generation: number;
}
function isEmail(record: AccountRecord): record is EmailRecord {
	return record.account.channel === "email";
}

/** What a sign-in flow reads and writes of the owner's accounts, always in the caller's write. */
export class FlowAccounts {
	readonly #database: WorkDatabase;
	readonly #accounts: NativeAccounts;
	readonly #clients: GmailAccountClients;
	constructor(database: WorkDatabase, accounts: NativeAccounts, clients: GmailAccountClients) {
		this.#database = database;
		this.#accounts = accounts;
		this.#clients = clients;
	}

	#all(scope: WorkScope, userId: string): readonly AccountRecord[] {
		const records: AccountRecord[] = [];
		let after: string | null = null;
		do {
			const page = this.#accounts.page(scope, userId, after);
			records.push(...page.accounts);
			after = page.nextId;
		} while (after !== null);
		return records;
	}

	/** An existing mailbox of this plugin instance that isn't being disconnected. */
	#existing(
		scope: WorkScope,
		userId: string,
		accountId: string,
		installation: GmailInstallation,
	): EmailRecord | undefined {
		const record = this.#accounts.get(scope, userId, accountId);
		return record !== undefined &&
			isEmail(record) &&
			record.account.status !== "disconnecting" &&
			record.account.pluginInstanceId === installation.pluginInstanceId
			? record
			: undefined;
	}

	/** What a new flow is for: a new account under a free alias, or one the owner has. */
	choose(
		scope: WorkScope,
		userId: string,
		input: GmailFlowStart,
		installation: GmailInstallation,
		newAccountId: string,
	): FlowChoice {
		const { mode, disclosureVersion } = input;
		if (input.accountId !== null) {
			const { account } =
				this.#existing(scope, userId, input.accountId, installation) ?? refuseFlow("NOT_FOUND");
			if (disclosureVersion < account.disclosureVersion) return refuseFlow("INVALID_REQUEST");
			const { id, alias, historyLimitDays } = account;
			return { accountId: id, reconnect: 1, alias, mode, historyLimitDays, disclosureVersion };
		}
		const taken = new Set(this.#all(scope, userId).map(({ account }) => account.alias));
		const alias = input.alias ?? defaultAlias(taken);
		if (taken.has(alias)) return refuseFlow("INVALID_REQUEST");
		const { historyLimitDays } = input;
		return {
			accountId: newAccountId,
			reconnect: 0,
			alias,
			mode,
			historyLimitDays,
			disclosureVersion,
		};
	}

	/** Why the flow can't become a connection any more, or undefined while it still can. */
	blocked(
		scope: WorkScope,
		row: FlowRow,
		installation: GmailInstallation,
		address: string | undefined,
	): GmailFlowReason | undefined {
		if (row.reconnect === 1) {
			const record = this.#existing(scope, row.userId, row.accountId, installation);
			if (record === undefined) return "account-changed";
			return address === undefined || address === record.account.address
				? undefined
				: "wrong-mailbox";
		}
		const accounts = this.#all(scope, row.userId).map(({ account }) => account);
		if (
			address !== undefined &&
			accounts.some((account) => account.channel === "email" && account.address === address)
		)
			return "already-connected";
		return accounts.some(({ alias }) => alias === row.alias) ? "account-changed" : undefined;
	}

	/**
	 * What became of the permission a failed flow was given, or undefined if it has to be revoked.
	 * That happens only to a new connection's, and only if no connected mailbox can depend on it.
	 * Every mailbox whose client may be of the same Cloud project can, also under another address:
	 * it can be the same Google account, renamed. `kept` is said only when the mailbox that signed
	 * in is known, is connected with this client and works.
	 */
	sharing(
		scope: WorkScope,
		row: FlowRow,
		clientId: string,
		address: string | undefined,
	): "kept" | "unconfirmed" | undefined {
		const sql = this.#database.sql(scope);
		const dependent = this.#all(scope, row.userId)
			.filter(isEmail)
			.filter(({ account }) => account.status !== "disconnecting")
			.map(({ account }) => ({
				account,
				client: this.#clients.relation(sql, account.id, clientId),
			}))
			.filter(({ client }) => client !== "other-project");
		const inUse = dependent.some(
			({ account, client }) =>
				client === "own" &&
				account.address === address &&
				account.status !== "credential_lost" &&
				this.#clients.hasTokens(sql, account.id),
		);
		if (inUse) return "kept";
		return row.reconnect === 1 || dependent.length > 0 ? "unconfirmed" : undefined;
	}

	/**
	 * What becomes of the permission the account had before this flow. After a sign-in with a client
	 * of another Cloud project it isn't used any more, but Google keeps it until the owner removes it.
	 */
	earlier(scope: WorkScope, row: FlowRow, clientId: string): "none" | "unconfirmed" {
		if (row.reconnect === 0) return "none";
		const client = this.#clients.relation(this.#database.sql(scope), row.accountId, clientId);
		return client === "own" || client === "same-project" ? "none" : "unconfirmed";
	}

	/** What the owner approves. A reconnect shows the account's own alias and history as they are. */
	subject(
		scope: WorkScope,
		row: FlowRow,
		installation: GmailInstallation,
		address: string,
	): AdminAccountConnectSubject {
		const kept =
			row.reconnect === 1
				? (this.#existing(scope, row.userId, row.accountId, installation)?.account ??
					refuseFlow("STALE"))
				: row;
		return AdminAccountConnectSubject.parse({
			v: 1,
			channel: "email",
			account: row.accountId,
			ownerUserId: row.userId,
			alias: kept.alias,
			mode: row.mode,
			historyLimitDays: kept.historyLimitDays,
			disclosureVersion: row.disclosureVersion,
			pluginInstanceId: installation.pluginInstanceId,
			address,
		});
	}

	/** Writes the account and its client in the approval's transaction. `storeTokens` completes it. */
	connect(
		scope: WorkScope,
		row: FlowRow,
		installation: GmailInstallation,
		mailbox: SignedInMailbox,
		actor: CredentialActor,
	): void {
		const { accountId, userId, mode, disclosureVersion } = row;
		if (row.reconnect === 1) {
			const { account, generation } =
				this.#existing(scope, userId, accountId, installation) ?? refuseFlow("STALE");
			this.#accounts.replace(
				scope,
				{
					...account,
					mode,
					disclosureVersion,
					status: account.status === "credential_lost" ? "active" : account.status,
					deletionDeadline: null,
				},
				generation,
			);
		} else {
			this.#accounts.create(scope, {
				id: accountId,
				userId,
				alias: row.alias,
				mode,
				status: "active",
				deletionDeadline: null,
				historyLimitDays: row.historyLimitDays,
				disclosureVersion,
				createdAt: row.createdAt,
				channel: "email",
				pluginInstanceId: installation.pluginInstanceId,
				address: mailbox.address,
			});
		}
		this.#clients.bindInTransaction(scope, accountId, mailbox.client, actor);
	}

	/** Gives the account its tokens. In place of earlier ones, that stops their running refresh. */
	storeTokens(
		scope: WorkScope,
		{ accountId, userId, reconnect }: FlowRow,
		tokens: Extract<CredentialValue, { kind: "gmail-oauth" }>,
	): void {
		const { credentials } = this.#clients;
		if (reconnect === 1) credentials.replaceInTransaction(scope, accountId, tokens);
		else credentials.createInTransaction(scope, accountId, userId, tokens);
	}
}
