import { Ulid } from "@draftyak/protocol/scalars";
import type { AccountRecord } from "../accounts/records.ts";
import { fields, id, integer } from "../jobs/values.ts";
import {
	type NativeOutboxView,
	type NativeProposalRecord,
	ProposalError,
	viewNativeOutboxTarget,
} from "./propose.ts";
import { refuseProposal } from "./propose-errors.ts";
import { type PreclaimTarget, SchedulerError } from "./scheduler-ports.ts";
import type { AccountModeView, SendWindowMs } from "./scheduler-rules.ts";

const PAGE_SIZE = 50;
// An account can have 100 scheduled items, and nobody approves another 100 at once.
const MAX_WAITING = 200;

const idColumn = (name: string): string =>
	`CASE WHEN typeof(${name})='text' AND length(CAST(${name} AS BLOB))=26 THEN ${name} END AS id`;
/** Candidates only. The window is inside the signed payload, so each of them has to be read. */
export const WAITING_SQL: string = `SELECT ${idColumn("id")} FROM main.outbox INDEXED BY outbox_scheduled
 WHERE account_id=? AND schedule_kind IN ('now','at') AND state IN ('APPROVED','SCHEDULED') LIMIT ${MAX_WAITING + 1}`;
/** Repeats the condition of the index on live items, so that finished items are never visited. */
export const WAITING_ACCOUNTS_SQL: string = `SELECT DISTINCT ${idColumn("account_id")} FROM main.outbox INDEXED BY outbox_one_live_draft
 WHERE state IN ('APPROVED','SCHEDULED','SENDING','RETRY_WAIT','UNKNOWN') AND state IN ('APPROVED','SCHEDULED')`;

/** An approved item as it was when it was read. It carries no text, subject or recipient. */
export interface NativeOutboxDueItem {
	readonly outboxId: string;
	readonly accountId: string;
	readonly accountGeneration: number;
	/** For the rule before the claim, which cancels or holds the item unless this is "full". */
	readonly accountMode: AccountModeView;
	/** The claim refuses unless the item still has this version. */
	readonly version: number;
	readonly state: "APPROVED" | "SCHEDULED";
	readonly scheduleKind: "now" | "at";
	readonly window: SendWindowMs;
	readonly holdIfNewInbound: boolean;
	/** For the check with the provider; the caller adds a fresh readId. */
	readonly preclaim: Omit<PreclaimTarget, "readId">;
}
/** The place of an item in the order of its account. */
export interface NativeOutboxDueCursor {
	readonly notBefore: number;
	readonly outboxId: string;
}
export interface NativeOutboxDuePage {
	readonly items: readonly NativeOutboxDueItem[];
	/** Null when nothing is left after this page. */
	readonly nextCursor: NativeOutboxDueCursor | null;
}

function input<T>(read: () => T): T {
	try {
		return read();
	} catch {
		throw new SchedulerError("INVALID_INPUT");
	}
}
function view<T>(target: unknown, work: (view: NativeOutboxView) => T, checkLog = true): T {
	try {
		return viewNativeOutboxTarget(target, work, checkLog);
	} catch (error) {
		throw new SchedulerError(
			error instanceof ProposalError && error.code === "SCHEDULE_LIMIT"
				? "SCHEDULE_LIMIT"
				: "SCHEDULER_STORE",
		);
	}
}
function cursor(raw: unknown): NativeOutboxDueCursor {
	const { notBefore, outboxId } = fields(raw, ["notBefore", "outboxId"]);
	return Object.freeze({ notBefore: integer(notBefore), outboxId: id(outboxId) });
}
const place = (item: NativeOutboxDueItem): NativeOutboxDueCursor =>
	Object.freeze({ notBefore: item.window.notBefore, outboxId: item.outboxId });
function order(a: NativeOutboxDueCursor, b: NativeOutboxDueCursor): number {
	if (a.notBefore !== b.notBefore) return a.notBefore - b.notBefore;
	return a.outboxId < b.outboxId ? -1 : a.outboxId > b.outboxId ? 1 : 0;
}

function preclaim(record: NativeProposalRecord): NativeOutboxDueItem["preclaim"] {
	const { id: outboxId, accountId, snapshot } = record,
		// Without a stored watermark every reply counts as new.
		{ inboundWatermark = null } = record as NativeProposalRecord & {
			readonly inboundWatermark?: number | null;
		},
		common = { outboxId, accountId, conversationId: snapshot.conversation, inboundWatermark };
	if (snapshot.kind === "email") {
		const { threadId } = snapshot.email;
		return Object.freeze({
			...common,
			kind: "email",
			email: Object.freeze(threadId === undefined ? {} : { threadId }),
		});
	}
	const { channelId, threadTs, channelName, channelType, external, shared, memberCount } =
		snapshot.chat;
	return Object.freeze({
		...common,
		kind: "chat",
		chat: Object.freeze({
			channelId,
			...(threadTs === undefined ? {} : { threadTs }),
			channelName,
			channelType,
			external,
			shared,
			memberCount,
		}),
	});
}
/** Read-only is the owner's decision. A pause or a lost credential can be over soon. */
function modeOf({ mode, status }: AccountRecord["account"]): AccountModeView {
	if (mode === "read_only") return "read_only";
	return status === "active" ? "full" : "unavailable";
}
function dueItem(
	{ record, version }: { readonly record: NativeProposalRecord; readonly version: number },
	{ account, generation }: AccountRecord,
): NativeOutboxDueItem {
	const { state, notBefore, deliverBy, snapshot } = record,
		{ schedule } = snapshot;
	if (
		record.accountId !== account.id ||
		snapshot.kind !== account.channel ||
		state !== (schedule.kind === "now" ? "APPROVED" : "SCHEDULED") ||
		notBefore === null ||
		deliverBy === null
	)
		refuseProposal();
	return Object.freeze({
		outboxId: record.id,
		accountId: account.id,
		accountGeneration: generation,
		accountMode: modeOf(account),
		version,
		state,
		scheduleKind: schedule.kind,
		window: Object.freeze({ notBefore, deliverBy }),
		holdIfNewInbound: schedule.kind === "at" && schedule.holdIfNewInbound,
		preclaim: preclaim(record),
	});
}
function waiting(view: NativeOutboxView, account: AccountRecord): NativeOutboxDueItem[] {
	const rows = view.db.all<{ id: unknown }>(WAITING_SQL, [account.account.id]);
	if (rows.length > MAX_WAITING) refuseProposal("SCHEDULE_LIMIT");
	return rows.flatMap((row) => {
		const found = view.item(id(row.id));
		return found ? [dueItem(found, account)] : [];
	});
}

/**
 * The accounts that can have waiting items. They are only hints: each account's page checks the
 * account and its items. A malformed id is left out, so that one damaged item can't hold up the
 * other accounts.
 */
export function readNativeOutboxDueAccounts(target: unknown): readonly string[] {
	return view(
		target,
		({ db }) =>
			Object.freeze(
				db
					.all<{ id: unknown }>(WAITING_ACCOUNTS_SQL)
					.map((row) => row.id)
					.filter((value): value is string => Ulid.safeParse(value).success),
			),
		false,
	);
}

/**
 * The items of one account whose window begins at `until` or earlier, by the start of the window
 * and then by id. An item whose window is over stays in the page until the sweep of missed items
 * ends it. Items of an account that can't send now are here too, because the rule before the claim
 * has to cancel or hold them. An account that is being disconnected has none.
 */
export function readNativeOutboxDuePage(
	target: unknown,
	accountId: string,
	until: number,
	after: NativeOutboxDueCursor | null = null,
): NativeOutboxDuePage {
	const [wanted, end, from] = input(
		() => [id(accountId), integer(until), after === null ? null : cursor(after)] as const,
	);
	const due = view(target, (view) => {
		const account = view.account(wanted);
		return account ? waiting(view, account).filter(({ window }) => window.notBefore <= end) : [];
	});
	const rest = due
		.sort((a, b) => order(place(a), place(b)))
		.filter((item) => from === null || order(place(item), from) > 0);
	const items = rest.slice(0, PAGE_SIZE),
		last = items.at(-1);
	return Object.freeze({
		items: Object.freeze(items),
		nextCursor: last && rest.length > PAGE_SIZE ? place(last) : null,
	});
}
/** The same facts for one item, right before its claim; undefined once it has moved on. */
export function readNativeOutboxDueItem(
	target: unknown,
	outboxId: string,
): NativeOutboxDueItem | undefined {
	const wanted = input(() => id(outboxId));
	return view(target, (view) => {
		const found = view.item(wanted),
			account = found && view.account(found.record.accountId);
		return found && account && dueItem(found, account);
	});
}
/**
 * The first moment after `after` at which an item needs the scheduler: its window begins, or it is
 * over and the item is missed. Null when there is none. Pass 0 to see whether anything is due, and
 * the `until` of the pages just read to hear of everything that begins after them.
 *
 * It runs on every tick and only says when to look, so it leaves the check of the log to the reads
 * above. That check takes longer the longer an item waits.
 */
export function readNativeOutboxNextDue(target: unknown, after: number): number | null {
	const since = input(() => integer(after));
	return view(
		target,
		(view) => {
			let next: number | null = null;
			for (const row of view.db.all<{ id: unknown }>(WAITING_ACCOUNTS_SQL)) {
				const account = view.account(id(row.id));
				if (!account) continue;
				for (const { window } of waiting(view, account)) {
					const moment = [window.notBefore, window.deliverBy + 1].find((at) => at > since);
					if (moment !== undefined && (next === null || moment < next)) next = moment;
				}
			}
			return next;
		},
		false,
	);
}
