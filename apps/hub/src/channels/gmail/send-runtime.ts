import { CredentialError } from "../../credentials/vault.ts";
import { EventLog } from "../../events/log.ts";
import { WorkDatabase } from "../../jobs/database.ts";
import { newId } from "../../kernel/ids.ts";
import type { SendChannelParts } from "../../lifecycle/send-path.ts";
import { storedAs } from "../../sync/stored-as.ts";
import { GmailAccountClients } from "./connection/account-clients.ts";
import type { GmailCredentialDeadline } from "./connection/google-credentials.ts";
import { readGmailSyncState } from "./cursor.ts";
import { createGmailAccountFacts } from "./preclaim.ts";
import { GMAIL_DAILY_LIMITS, type GmailSyncedMail } from "./quota-daily.ts";
import { createGmailSendChannel, type GmailSendChannel } from "./send-services.ts";
import { sharedGmailReadBudget } from "./sync-budget.ts";

const PERSONAL_ADDRESS = /@(?:gmail|googlemail)\.com$/;
/** A mailbox that stored more mail than this in the time asked for isn't counted. */
const MAX_STORED = 10_000;
/** How far this computer's clock may be behind Google's. */
const CLOCK_SKEW_MS = 60 * 60_000;
const STORED = `FROM main.content_messages INDEXED BY content_messages_page
 WHERE account_id=? AND generation=? AND id>?`;

interface StoredMail {
	readonly providerId: string;
	readonly internalDate: number;
	readonly labels: string;
}

/** Sending through Gmail for the accounts of this session, with their own tokens and synced mail. */
export function openGmailSendChannel(parts: SendChannelParts): GmailSendChannel {
	const { store, audit, vault, accounts, outbox, ownerUserId, networkPolicy, clock } = parts,
		now = (): number => clock.wallMs(),
		database = new WorkDatabase(store),
		facts = createGmailAccountFacts(parts),
		clients = new GmailAccountClients({
			store,
			vault,
			database,
			events: new EventLog(database, now),
			audit,
			withOutbox: (work) => work(outbox),
			egressPolicy: networkPolicy,
			now,
		});

	/** Throws without a token. The restore of a backup revokes them all, and that end has no date. */
	function deadline(accountId: string): GmailCredentialDeadline | null {
		const end = clients.credentials.deadline(accountId);
		if (end === null && !store.read((db) => clients.hasTokens(db, accountId)))
			throw new CredentialError();
		return end;
	}
	function dailyLimit(accountId: string): number {
		const address = facts.address(accountId);
		return address === undefined || PERSONAL_ADDRESS.test(address)
			? GMAIL_DAILY_LIMITS.personal
			: GMAIL_DAILY_LIMITS.workspace;
	}
	/** Undefined whenever the mail isn't complete, or too much to count: then nothing is claimed. */
	function synced(accountId: string, since: number): readonly GmailSyncedMail[] | undefined {
		try {
			return store.write((tx) => {
				const record = accounts.getInTransaction(tx, ownerUserId, accountId);
				if (record?.account.channel !== "email") return undefined;
				const { account, generation } = record,
					state = readGmailSyncState(tx, { accountId, userId: ownerUserId, generation }),
					stored = storedAs(tx, { accountId, generation, mode: account.mode });
				if (state.syncedAt === null) return undefined;
				// An id starts with the time the hub stored the mail, which is after it was sent.
				const first = newId(Math.max(0, since - CLOCK_SKEW_MS)).slice(0, 10),
					range = [accountId, stored.generation, first];
				if (tx.get(`SELECT 1 ${STORED} ORDER BY id LIMIT 1 OFFSET ?`, [...range, MAX_STORED]))
					return undefined;
				return tx
					.all<StoredMail>(
						`SELECT provider_id AS providerId,internal_date AS internalDate,label_json AS labels
 ${STORED} AND internal_date>?`,
						[...range, since],
					)
					.map(({ providerId, internalDate, labels }) => ({
						providerId,
						internalDate,
						labelIds: JSON.parse(labels),
					}));
			});
		} catch {
			return undefined;
		}
	}

	return createGmailSendChannel({
		credentials: { refresh: clients.refresh, deadline },
		dailyLimit,
		synced,
		// The sign-in doesn't store whether the owner's Google app is published.
		grant: () => undefined,
		readUnits: sharedGmailReadBudget(store, clock),
	})(parts);
}
