import { types } from "node:util";
import type { ParsedMail } from "@draftyak/content";
import { normalizeAddress } from "@draftyak/content/mail-parser";
import type { EmailAccount } from "@draftyak/protocol/entities/account";
import { EmailAddress } from "@draftyak/protocol/entities/common";
import type { Contact } from "@draftyak/protocol/entities/contact";
import { Sha256Hex } from "@draftyak/protocol/scalars";
import { contentHash, SendSnapshotV1 } from "@draftyak/protocol/snapshot";
import { NativeAccounts } from "../accounts/records.ts";
import { DeviceRegistry } from "../identity/devices.ts";
import { WorkDatabase, type WorkScope } from "../jobs/database.ts";
import { fields, id, integer } from "../jobs/values.ts";
import type { Clock } from "../kernel/clock.ts";
import { SendTicketStorage } from "../outbox/ticket-storage.ts";
import type { SqlTransaction } from "../store/store.ts";
import type { MetadataAccountRef } from "../sync/apply.ts";
import { type ContactProof, hasKnownContact, saveKnownContact } from "./store.ts";

const ACCOUNT_FIELDS = ["accountId", "generation", "pluginInstanceId", "ownerEpoch", "mode"];
const RECIPIENT_FIELDS = ["to", "cc", "bcc"] as const;
// The mail parser returns at most this many mailboxes for one header. A draft has fewer recipients.
const MAX_ADDRESSES = 500;
const PROPOSAL = `SELECT CASE WHEN typeof(payload)='text' AND length(CAST(payload AS BLOB)) BETWEEN 1 AND 2097152 THEN payload END AS payload
 FROM main.outbox WHERE id=?`;
const original = Object.freeze({
	sql: WorkDatabase.prototype.sql,
	abort: WorkDatabase.prototype.abort,
	assertTransaction: WorkDatabase.prototype.assertTransaction,
	assertReadTransaction: WorkDatabase.prototype.assertReadTransaction,
	account: NativeAccounts.prototype.getInTransaction,
	authority: DeviceRegistry.prototype.state,
	attempt: SendTicketStorage.prototype.find,
	attemptPayload: SendTicketStorage.prototype.payload,
});

/** A contact in the form that the new-recipient classifier takes. */
export type KnownContact = Readonly<Pick<Contact, "accountId" | "addressNorm" | "known">>;
export class NativeContactsError extends Error {
	readonly code = "CONTACTS_UNAVAILABLE";
	constructor() {
		super("Known contacts unavailable");
		this.name = "NativeContactsError";
	}
}
function refuse(): never {
	throw new NativeContactsError();
}

/** The address rule of drafts and their flags. It keeps the case of the part before the @. */
function normalized(value: unknown): string {
	const address = typeof value === "string" ? normalizeAddress(value) : undefined;
	return EmailAddress.safeParse(address).data ?? refuse();
}
/** Reads one own data field and never runs a getter or a proxy trap. */
function field(value: unknown, name: string): unknown {
	if (value === null || typeof value !== "object" || types.isProxy(value)) refuse();
	const descriptor = Object.getOwnPropertyDescriptor(value, name);
	return descriptor && "value" in descriptor ? descriptor.value : refuse();
}
function items(list: unknown): unknown[] {
	if (types.isProxy(list) || !Array.isArray(list) || list.length > MAX_ADDRESSES) refuse();
	return Array.from({ length: list.length }, (_, index) => field(list, String(index)));
}
function mailboxes(mail: ParsedMail, name: "from" | (typeof RECIPIENT_FIELDS)[number]): string[] {
	return items(field(mail, name)).map((mailbox) => normalized(field(mailbox, "address")));
}

/**
 * The hub's own list of the addresses that an email account has written to. Only a send that the
 * hub verified or sent mail that it parsed adds one. Received mail never does.
 */
export class NativeContacts {
	readonly #database: WorkDatabase;
	readonly #accounts: NativeAccounts;
	readonly #registry: DeviceRegistry;
	readonly #clock: Clock;
	constructor(
		database: WorkDatabase,
		accounts: NativeAccounts,
		registry: DeviceRegistry,
		clock: Clock,
	) {
		this.#database = database;
		this.#accounts = accounts;
		this.#registry = registry;
		this.#clock = clock;
	}
	/** The owner's email account, unless its data is being removed. */
	#account(
		tx: SqlTransaction,
		accountId: string,
		ownerEpoch?: number,
	): { readonly account: EmailAccount; readonly generation: number } {
		const state = original.authority.call(this.#registry, tx);
		if (
			!state.bootstrapDone ||
			state.ownerUserId === null ||
			(ownerEpoch !== undefined && ownerEpoch !== state.epoch)
		)
			refuse();
		const record = original.account.call(this.#accounts, tx, state.ownerUserId, accountId);
		if (record?.account.channel !== "email" || record.account.status === "disconnecting") refuse();
		return { account: record.account, generation: record.generation };
	}
	#save(
		tx: SqlTransaction,
		accountId: string,
		addresses: readonly string[],
		proof: ContactProof,
	): number {
		let added = 0;
		for (const address of new Set(addresses))
			if (saveKnownContact(tx, accountId, address, proof)) added++;
		return added;
	}
	#known(tx: SqlTransaction, accountId: string, addresses: readonly string[]): KnownContact[] {
		const { account } = this.#account(tx, id(accountId));
		return [...new Set(items(addresses).map(normalized))]
			.filter((address) => hasKnownContact(tx, account.id, address))
			.map((text) => ({
				accountId: account.id,
				addressNorm: { untrusted: true, text },
				known: true,
			}));
	}
	isKnown(scope: WorkScope, accountId: string, address: string): boolean {
		try {
			const tx = original.sql.call(this.#database, scope);
			return this.#known(tx, accountId, [address]).length === 1;
		} catch {
			throw new NativeContactsError();
		}
	}
	/**
	 * The known contacts among a draft's recipients, for a caller with only the transaction, such as
	 * the flag provider. It reads the account once and writes nothing.
	 */
	knownInTransaction(
		tx: SqlTransaction,
		accountId: string,
		addresses: readonly string[],
	): readonly KnownContact[] {
		try {
			original.assertReadTransaction.call(this.#database, tx);
			return this.#known(tx, accountId, addresses);
		} catch {
			throw new NativeContactsError();
		}
	}
	/**
	 * Adds the recipients of an outbox item whose stored attempt is SENT, and returns how many are
	 * new. The addresses come from the frozen content that the attempt was approved for, never from
	 * the caller. A send from an earlier connection of the account counts, because the address of an
	 * account never changes. A chat send names a channel and no person, so it adds nobody. Call it in
	 * the write that stores the outcome, and catch a refusal there so that the outcome stays.
	 */
	recordVerifiedSend(tx: SqlTransaction, attempts: SendTicketStorage, outboxId: string): number {
		try {
			original.assertTransaction.call(this.#database, tx);
			const attempt = original.attempt.call(attempts, tx, "outbox_id", id(outboxId));
			if (attempt?.state !== "SENT") refuse();
			const sent = original.attemptPayload.call(attempts, attempt);
			const row = tx.get<{ payload: string | null }>(PROPOSAL, [outboxId]);
			if (typeof row?.payload !== "string") refuse();
			const snapshot = SendSnapshotV1.parse(JSON.parse(row.payload).snapshot);
			if (
				contentHash(snapshot) !== sent.contentHash ||
				snapshot.outbox !== outboxId ||
				snapshot.account !== sent.accountId ||
				snapshot.epoch !== sent.epoch
			)
				refuse();
			if (snapshot.kind !== "email") return 0;
			const { account } = this.#account(tx, sent.accountId, sent.epoch);
			const { email } = snapshot;
			return this.#save(
				tx,
				account.id,
				RECIPIENT_FIELDS.flatMap((name) => email[name].map(normalized)),
				{ kind: "verified-send", ref: outboxId, at: integer(attempt.updated_at) },
			);
		} catch {
			throw new NativeContactsError();
		}
	}
	/**
	 * Adds the recipients of a message that the account's own address sent, and returns how many are
	 * new. `mail` is the hub's own parse, which is outbound only with evidence that the account sent
	 * it. It doesn't mark automatic replies, so those count too. Any other mail adds nobody, even from
	 * another address of the mailbox. Call it in the write that stores the message: a stale account or
	 * malformed mail cancels that write, even if the error is caught.
	 */
	recordSentMail(scope: WorkScope, input: MetadataAccountRef, mail: ParsedMail): number {
		try {
			const tx = original.sql.call(this.#database, scope);
			const ref = fields(input, ACCOUNT_FIELDS);
			const { account, generation } = this.#account(tx, id(ref.accountId), integer(ref.ownerEpoch));
			if (
				generation !== ref.generation ||
				account.pluginInstanceId !== ref.pluginInstanceId ||
				account.mode !== ref.mode ||
				account.status !== "active"
			)
				refuse();
			if (field(mail, "direction") !== "outbound") return 0;
			const from = mailboxes(mail, "from");
			if (from.length !== 1 || from[0] !== normalized(account.address)) return 0;
			return this.#save(
				tx,
				account.id,
				RECIPIENT_FIELDS.flatMap((name) => mailboxes(mail, name)),
				{
					kind: "provider-sent",
					ref: Sha256Hex.parse(field(mail, "rawSha256")),
					at: integer(this.#clock.wallMs()),
				},
			);
		} catch {
			try {
				original.abort.call(this.#database, scope);
			} catch {
				/* A foreign or ended scope stays refused. */
			}
			throw new NativeContactsError();
		}
	}
}
