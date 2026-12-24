import type { SqlReader, SqlTransaction } from "../../store/store.ts";
import type { GmailMailbox } from "./body-index.ts";
import type { GmailAccountClients } from "./connection/account-clients.ts";
import { purgeGmailSync } from "./sync-purge.ts";

/** One component's rows of an account. */
export interface GmailAccountData {
	/** Deletes a bounded batch of the account's rows and says whether any may be left. */
	purge(sql: SqlTransaction, mailbox: GmailMailbox): boolean;
}
export interface GmailPurgeCounts {
	/** Outbox items the disconnect cancelled. */
	readonly cancelled: number;
	/** Items a send may have delivered, whose outcome was never learned, and damaged ones. */
	readonly unsettled: number;
	readonly messages: number;
	/** Stored files: message bodies and the attachments of drafts. */
	readonly bodies: number;
	readonly drafts: number;
	readonly outbox: number;
	/**
	 * Drafts and send attempts of any account whose stored data can't be read, so nobody can tell
	 * whose they are. They stay, and may be this account's.
	 */
	readonly unreadable: number;
	/** Google sign-ins. */
	readonly credentials: number;
	/** Pre-migration copies of the database. */
	readonly snapshots: number;
}
export interface GmailAccountBackup {
	readonly operationId: string;
	readonly at: number;
}
export interface GmailAccountBackups {
	/** Backups that may still hold the account. The hub can't change them; the owner replaces them. */
	readonly backups: readonly GmailAccountBackup[];
	readonly moreBackups: boolean;
}
/** How many items or backups a view lists. It says if there are more. */
export const LISTED = 200;

/** The account a stored record names. Null for a damaged one, or it would fail the whole query. */
const named = (path: string): string =>
	`CASE WHEN NOT json_valid(payload) THEN NULL WHEN json_type(payload,'${path}')='text' THEN json_extract(payload,'${path}') END`;
const DRAFT_ACCOUNT = named("$.draft.accountId");
const ATTEMPT_ACCOUNT = named("$.accountId");
// Every placeholder in these queries stands for the account's id.
const DRAFTS = `SELECT id FROM main.native_drafts WHERE ${DRAFT_ACCOUNT}=?`;
const OUTBOX = "SELECT id FROM main.outbox WHERE account_id=?";
/** The states of an item that a disconnect cancels, unless a send may have delivered it already. */
export const CANCELLABLE = "'PENDING_APPROVAL','APPROVED','SCHEDULED','RETRY_WAIT'";
const SENDING = "'SENDING','UNKNOWN'";
const ATTEMPTS = `SELECT id FROM main.native_send_attempts WHERE outbox_id IN (${OUTBOX})
 OR ${ATTEMPT_ACCOUNT}=?`;
const OPERATIONS = "SELECT id FROM main.native_admin_operations WHERE account_id=?";
/** An operation somebody asked for names its target in what they sent. */
const ASKED =
	"CASE WHEN json_valid(operation) THEN EXISTS(SELECT 1 FROM json_each(operation,'$.ids') WHERE value=?) ELSE 0 END";
const bound = (query: string, accountId: string): readonly string[] =>
	Array.from({ length: query.split("?").length - 1 }, () => accountId);
/** These name the account by identifiers and times only, and follow their own rules. */
const KEPT: ReadonlySet<string> = new Set(["events", "gmail_disconnects", "jobs"]);

const tables = (sql: SqlReader): ReadonlyMap<string, string> =>
	new Map(
		sql
			.all<{ name: string; definition: string }>(
				"SELECT name,sql AS definition FROM main.sqlite_schema WHERE type='table' AND sql IS NOT NULL",
			)
			.map((table) => [table.name, table.definition]),
	);

type Batch = readonly [table: string, key: string, where: string, limit: number];
/** Rows found by a query, one batch of one table at a time, children before their parents. */
const component = (...batches: readonly Batch[]): GmailAccountData => {
	const statements = batches.map(
		([table, key, where, limit]) =>
			[
				table,
				`DELETE FROM main.${table} WHERE (${key}) IN (SELECT ${key} FROM main.${table} WHERE ${where} LIMIT ${limit})`,
			] as const,
	);
	return Object.freeze({
		purge(sql: SqlTransaction, { accountId }: GmailMailbox): boolean {
			// A hub that never used a component may not have its tables.
			const present = tables(sql);
			return statements.some(
				([table, statement]) =>
					present.has(table) && sql.run(statement, bound(statement, accountId)).changes > 0,
			);
		},
	});
};

/**
 * The seal of a sent mail covers its receipt, and a backup that holds only one of the two can't be
 * restored. So each write deletes one attempt with its receipt.
 */
const SENT_EVIDENCE: GmailAccountData = Object.freeze({
	purge(sql: SqlTransaction, { accountId }: GmailMailbox): boolean {
		if (!tables(sql).has("native_send_attempts")) return false;
		const attempt = sql.get<{ id: string }>(`${ATTEMPTS} LIMIT 1`, bound(ATTEMPTS, accountId));
		if (!attempt) return false;
		sql.run("DELETE FROM main.native_gmail_send_receipts WHERE attempt_id=?", [attempt.id]);
		sql.run("DELETE FROM main.native_send_attempts WHERE id=?", [attempt.id]);
		return true;
	},
});
// The limits keep a step short where one row can hold megabytes. Attempts are found through their
// outbox item, so they come before it, and a draft goes once no item holds it any more.
const OUTBOX_ITEMS = component(
	["approvals", "id", "account_id=?", 200],
	["approval_challenges", "id", `kind='approval.send.v1' AND target_id IN (${OUTBOX})`, 200],
	["outbox", "id", "account_id=?", 16],
);
const DRAFT_HISTORY = component(
	["native_draft_locks", "id", `draft_id IN (${DRAFTS})`, 16],
	["native_reply_sources", "draft_id", `draft_id IN (${DRAFTS})`, 16],
	["native_draft_revisions", "draft_id,rev", `draft_id IN (${DRAFTS})`, 16],
	["native_drafts", "id", `id IN (${DRAFTS})`, 200],
);
const ADMIN_OPERATIONS = component(
	["native_admin_challenges", "id", `target_id IN (${OPERATIONS})`, 200],
	["native_admin_operations", "id", "account_id=?", 200],
	["pending_admin_operations", "id", ASKED, 200],
);
const PROVIDER_CONSENTS = component([
	"native_provider_consents",
	"account_id,instance_id",
	"account_id=?",
	200,
]);
const SYNC_RECORDS: GmailAccountData = Object.freeze({
	purge: (sql: SqlTransaction, { accountId }: GmailMailbox): boolean =>
		purgeGmailSync(sql, accountId).more,
});

/**
 * Every component of the hub that keeps rows of a Gmail account beside its mail and its token, in
 * the order in which their rows can go.
 */
export function gmailAccountData(clients: GmailAccountClients): readonly GmailAccountData[] {
	return Object.freeze([
		SENT_EVIDENCE,
		OUTBOX_ITEMS,
		DRAFT_HISTORY,
		ADMIN_OPERATIONS,
		PROVIDER_CONSENTS,
		SYNC_RECORDS,
		clients,
	]);
}

/** One bounded step over the components' rows; false once none is left. */
export function purgeGmailRecords(
	sql: SqlTransaction,
	mailbox: GmailMailbox,
	data: readonly GmailAccountData[],
): boolean {
	for (const owner of data) {
		const more: unknown = owner.purge(sql, mailbox);
		if (typeof more !== "boolean") throw new TypeError("Account data purge gave no answer");
		if (more) return true;
	}
	return false;
}

/** Whether any table still has a row of the account, whoever owns that table. */
export function gmailAccountRemains(sql: SqlReader, accountId: string): boolean {
	const present = tables(sql),
		found = (query: string): boolean =>
			sql.get(`${query} LIMIT 1`, bound(query, accountId)) !== undefined;
	for (const [table, definition] of present) {
		if (KEPT.has(table) || !/\baccount_id\b/.test(definition)) continue;
		if (!/^[a-z][a-z0-9_]*$/.test(table)) throw new TypeError("Account table name is invalid");
		if (found(`SELECT 1 FROM main.${table} WHERE account_id=?`)) return true;
	}
	// These name their account in another way.
	return (
		found("SELECT 1 FROM main.credentials WHERE owner_id=?") ||
		found(DRAFTS) ||
		(present.has("native_send_attempts") && found(ATTEMPTS)) ||
		(present.has("pending_admin_operations") &&
			found(`SELECT 1 FROM main.pending_admin_operations WHERE ${ASKED}`))
	);
}

/** Once `cancelled`, whatever is still open is an item that a send may have delivered. */
export function countGmailAccount(
	sql: SqlReader,
	accountId: string,
	cancelled = false,
): Omit<GmailPurgeCounts, "cancelled" | "credentials" | "snapshots"> {
	const count = (query: string): number =>
		sql.get<{ n: number }>(`SELECT count(*) AS n FROM (${query})`, bound(query, accountId))?.n ?? 0;
	return {
		messages: count("SELECT 1 FROM main.content_messages WHERE account_id=?"),
		bodies: count("SELECT 1 FROM main.rawcontent_objects WHERE account_id=? AND state='committed'"),
		drafts: count(DRAFTS),
		outbox: count(OUTBOX),
		unreadable:
			count(`SELECT 1 FROM main.native_drafts WHERE ${DRAFT_ACCOUNT} IS NULL`) +
			(tables(sql).has("native_send_attempts")
				? count(
						`SELECT 1 FROM main.native_send_attempts WHERE ${ATTEMPT_ACCOUNT} IS NULL AND outbox_id NOT IN (SELECT id FROM main.outbox)`,
					)
				: 0),
		unsettled: count(
			`${OUTBOX} AND state IN (${cancelled ? `${SENDING},${CANCELLABLE}` : SENDING})`,
		),
	};
}

/**
 * The backups made while this hub had the account, newest first; where their files are, it never
 * learns. The order of the audit log decides, so a clock that was set back hides none of them.
 */
export function gmailAccountBackups(sql: SqlReader, accountId: string): GmailAccountBackups {
	const entry = (pick: string, action: string): string =>
			`(SELECT ${pick}(seq) FROM main.audit_events WHERE action='${action}' AND json_extract(refs,'$.account')=?)`,
		rows = sql.all<{ refs: string; at: number }>(
			`SELECT refs,at FROM main.audit_events WHERE action='admin.data_backup.applied'
 AND seq>coalesce(${entry("min", "account.created")},0)
 AND seq<coalesce(${entry("max", "gmail.disconnect.completed")},9223372036854775807)
 ORDER BY seq DESC LIMIT ${LISTED + 1}`,
			[accountId, accountId],
		);
	return Object.freeze({
		backups: Object.freeze(
			rows.slice(0, LISTED).map(({ refs, at }) => {
				const { operation } = JSON.parse(refs) as { operation: unknown };
				return Object.freeze({ operationId: String(operation), at });
			}),
		),
		moreBackups: rows.length > LISTED,
	});
}
