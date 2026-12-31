import type { Account } from "@draftyak/protocol/entities/account";
import type {
	ChatConversationChange,
	ChatMessageChange,
	NormalizedChange,
} from "@draftyak/protocol/normalized-change";
import type { MetadataAccountRef } from "../../src/sync/account-ref.ts";
import type { MailboxParts } from "../drafts/mailbox-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [
	{ NativeAccounts },
	{ EventLog },
	{ WorkDatabase },
	{ JobQueue },
	{ systemClock },
	{ newId },
	{ NativeChatStore, prepareChatPage },
] = await Promise.all([
	import("../../src/accounts/records.ts"),
	import("../../src/events/log.ts"),
	import("../../src/jobs/database.ts"),
	import("../../src/jobs/queue.ts"),
	import("../../src/kernel/clock.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/sync/chat-store.ts"),
]);

export interface ChatRoom {
	readonly account: Extract<Account, { channel: "chat" }>;
	/** Stores one page of changes from the provider. */
	apply(...changes: readonly NormalizedChange[]): void;
	/** Pauses and resumes the account; what the provider then sends is stored under new ids. */
	resume(): void;
	/** The hub's own id of a thread as last stored. */
	conversation(threadTs: string): string;
}

export const channelChange = (
	overrides: Partial<ChatConversationChange> = {},
): ChatConversationChange => ({
	kind: "chat.conversation",
	channelId: "C-DYTEST",
	name: "dytest-room",
	type: "private",
	external: true,
	shared: true,
	memberCount: 4,
	archived: false,
	member: true,
	...overrides,
});
export const messageChange = (
	ts: string,
	overrides: Partial<ChatMessageChange> = {},
): ChatMessageChange => ({
	kind: "chat.message",
	channelId: "C-DYTEST",
	ts,
	sentAt: 1_700_000_000_000,
	author: { kind: "user", id: "U-DYTEST-sender" },
	text: "DYTEST chat message",
	...overrides,
});

/** One chat account with the hub's own chat store, filled from the provider's pages. */
export function chatRoom({
	store,
	audit,
	devices,
	ownerUserId,
	pluginInstanceId = newId(),
}: Omit<MailboxParts, "key">): ChatRoom {
	const database = new WorkDatabase(store);
	const events = new EventLog(database, systemClock.wallMs);
	const accounts = new NativeAccounts(database, events, audit, systemClock.wallMs);
	const jobs = new JobQueue(database, events, systemClock);
	const chats = new NativeChatStore(database, accounts, devices, jobs, events, systemClock);
	const account: ChatRoom["account"] = {
		channel: "chat",
		id: newId(),
		userId: ownerUserId,
		alias: "dytest-chat",
		mode: "full",
		status: "active",
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: 1000,
		pluginInstanceId,
		teamId: "T-DYTEST",
		selfUserId: "U-DYTEST-owner",
	};
	database.write((scope) => accounts.create(scope, account));
	let ref: MetadataAccountRef = Object.freeze({
		accountId: account.id,
		generation: 1,
		pluginInstanceId: account.pluginInstanceId,
		ownerEpoch: store.read((sql) => devices.state(sql).epoch),
		mode: account.mode,
	});
	return {
		account,
		apply(...changes): void {
			const { cursor, revision } = database.write((scope) => chats.checkpoint(scope, ref));
			const page = prepareChatPage({
				...ref,
				expectedCursor: cursor,
				expectedRevision: revision,
				cursor: `DYTEST-room-${revision + 1}`,
				changes,
			});
			const lease = database.write((scope) => {
				const id = newId();
				jobs.enqueue(scope, {
					id,
					accountId: account.id,
					ownerId: ownerUserId,
					kind: "sync",
					refId: account.pluginInstanceId,
				});
				const claimed = jobs.claim(scope, account.id, id);
				if (!claimed) throw new Error("DYTEST chat job not claimed");
				return claimed;
			});
			const applied = database.write((scope) => chats.applyPage(scope, lease, page));
			database.write((scope) => jobs.complete(scope, applied.lease));
		},
		resume(): void {
			for (const status of ["paused", "active"] as const) {
				const { generation } = ref;
				database.write((scope) => accounts.replace(scope, { ...account, status }, generation));
				ref = Object.freeze({ ...ref, generation: generation + 1 });
			}
		},
		conversation(threadTs): string {
			const row = store.read((sql) =>
				sql.get<{ id: string }>(
					"SELECT id FROM main.chatcontent_threads WHERE account_id=? AND thread_ts=? ORDER BY generation DESC LIMIT 1",
					[account.id, threadTs],
				),
			);
			if (!row) throw new Error("DYTEST chat thread missing");
			return row.id;
		},
	};
}
