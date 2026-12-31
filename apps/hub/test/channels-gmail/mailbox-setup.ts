import type { Account } from "@draftyak/protocol/entities/account";
import { GmailAccountClients } from "../../src/channels/gmail/connection/account-clients.ts";
import { CredentialVault } from "../../src/credentials/vault.ts";
import type { TimerClock } from "../../src/kernel/clock.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { MasterKey } from "../../src/kernel/master-key.ts";
import { type HubSession, nativeMailServices } from "../../src/lifecycle/session.ts";
import { withOwnOutbox } from "../../src/outbox/own-outbox.ts";
import { recordInstance } from "../../src/plugins/activation/instances.ts";
import type { BundledPluginId } from "../../src/plugins/installer/index.ts";
import { PUBLIC_POLICY } from "./connection/google-fixture.ts";

const HOUR = 3_600_000;
export const CLIENT = { clientId: "DYTEST-client", clientSecret: "DYTEST-secret" };
export const TOKENS = {
	kind: "gmail-oauth",
	accessToken: "DYTEST-a1",
	refreshToken: "DYTEST-r1",
} as const;

export interface MailboxSetup {
	/** Records the owner's approval of a plugin, and gives the id that its accounts belong to. */
	install(pluginId: BundledPluginId): string;
	/** Stores what a finished sign-in stores. */
	connect(options: {
		pluginInstanceId: string;
		alias?: string;
		expiresAt?: number;
		createdAt?: number;
	}): Account;
	/** Replaces the account's record, and its tokens too when it was signed in again. */
	change(account: Account, changes: Partial<Account>, signedIn?: boolean): void;
	/** Call it before the session closes. */
	close(): void;
}

/** What approvals and sign-ins leave in the database of an open hub that has an owner. */
export function mailboxSetup(
	session: HubSession,
	masterKey: MasterKey,
	clock: TimerClock,
): MailboxSetup {
	const { store, audit, devices, identity } = session;
	const { accounts, database, events } = nativeMailServices(session);
	const userId = devices.currentState().ownerUserId ?? "";
	const vault = new CredentialVault(store, audit, masterKey, clock);
	const google = new GmailAccountClients({
		store,
		vault,
		database,
		events,
		audit,
		withOutbox: (work) =>
			withOwnOutbox({ store, audit, devices, identity, masterKey, clock }, work),
		egressPolicy: PUBLIC_POLICY,
		now: () => clock.wallMs(),
	});
	return {
		install(pluginId) {
			const [versionId, registryId, digest] = [newId(), newId(), "a".repeat(64)];
			return store.write((sql) => {
				const { epoch } = devices.state(sql);
				sql.run("INSERT INTO main.plugin_versions VALUES(?,?,'1.0.0','{}',0)", [
					versionId,
					pluginId,
				]);
				sql.run("INSERT INTO main.plugin_generations VALUES(?,?,?,?,?,1,'staged')", [
					registryId,
					pluginId,
					versionId,
					userId,
					epoch,
				]);
				return recordInstance(sql, {
					pluginId,
					registryId,
					versionId,
					epoch,
					generation: 1,
					artifactDigest: digest,
					surfaceDigest: digest,
					reviewDigest: digest,
					operationId: newId(),
					at: 0,
				});
			});
		},
		connect({ pluginInstanceId, alias = "dytest-mailbox", expiresAt, createdAt = clock.wallMs() }) {
			const account: Account = {
				id: newId(),
				userId,
				mode: "full",
				status: "active",
				deletionDeadline: null,
				historyLimitDays: 30,
				disclosureVersion: 1,
				createdAt,
				pluginInstanceId,
				channel: "email",
				alias,
				address: `${alias}@example.invalid`,
			};
			const tokens = { ...TOKENS, expiresAt: expiresAt ?? clock.wallMs() + 10 * HOUR };
			database.write((scope) => {
				accounts.create(scope, account);
				google.credentials.createInTransaction(scope, account.id, userId, tokens);
				google.bindInTransaction(scope, account.id, CLIENT, { kind: "hub", id: null });
			});
			return account;
		},
		change(account, changes, signedIn = false) {
			const tokens = { ...TOKENS, expiresAt: clock.wallMs() + 10 * HOUR };
			database.write((scope) => {
				const generation = accounts.get(scope, userId, account.id)?.generation ?? 0;
				accounts.replace(scope, { ...account, ...changes } as Account, generation);
				if (signedIn) google.credentials.replaceInTransaction(scope, account.id, tokens);
			});
		},
		close: () => vault.destroy(),
	};
}
