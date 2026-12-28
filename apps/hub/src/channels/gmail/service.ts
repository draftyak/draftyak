import { EventLog } from "../../events/log.ts";
import { MAX_WAIT_MS } from "../../kernel/clock.ts";
import type {
	ChannelService,
	ChannelServiceFactory,
	ChannelServicesFault,
} from "../../lifecycle/channel-services.ts";
import { SchedulerLoop, type TickContext } from "../../outbox/scheduler-loop.ts";
import { activePluginInstance } from "../../plugins/activation/instances.ts";
import type { SqlReader } from "../../store/store.ts";
import type { MetadataAccountRef } from "../../sync/apply.ts";
import { NativeSyncCursors } from "../../sync/cursors.ts";
import { SYNC_PRUNE_ROWS } from "../../sync/jobs.ts";
import type { GmailBodyResult } from "./body.ts";
import { GmailAccountClients } from "./connection/account-clients.ts";
import { readGmailSyncState } from "./cursor.ts";
import { createGmailPluginChannel, type GmailPluginChannelOptions } from "./plugin-channel.ts";
import { readGmailPollJournal } from "./poll-journal.ts";
import { transact } from "./sync-binding.ts";
import { sharedGmailReadBudget } from "./sync-budget.ts";
import { createGmailSyncService } from "./sync-service.ts";

/** What the session's plugin switch does for this channel. */
export interface GmailPlugins {
	/** Rejects while the plugin is off, or when this hub can't run plugins. */
	readonly start: GmailPluginChannelOptions["activations"]["start"];
	/** Lets the hub answer the requests of a mailbox's process, until the returned function is called. */
	readonly attach: GmailPluginChannelOptions["attach"];
}

/** What the service last saw of a mailbox. Its times are those of the timers' clock. */
interface Watched {
	readonly generation: number;
	syncedAt: number | null;
	/** Since when no pass has ended. */
	since: number;
	cleanAt: number;
	told: ChannelServicesFault | undefined;
}
/** A text that a device asked for. */
interface Opening {
	readonly accountId: string;
	readonly at: number;
	running: boolean;
	restsUntil: number;
}

const appendEvent = EventLog.prototype.append;
const pruneScans = NativeSyncCursors.prototype.prune;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
// Listing a large mailbox for the first time takes hours too.
const BEHIND_MS = 6 * HOUR_MS;
// More than this would take the room in Gmail's quota that a page of the sync needs.
const OPENED_PER_MINUTE = 15;
// A read can end the plugin's process, and a plugin that ends too often is switched off.
const FAILED_MS = 10 * MINUTE_MS;
const MAX_READ = 1_000;

const READ = `UPDATE main.gmail_bodies SET accessed_at=? WHERE message_id=? AND eviction_id IS NULL
 AND abs(?-accessed_at)>=${HOUR_MS}`;
const MESSAGE = "SELECT account_id AS accountId,generation FROM main.content_messages WHERE id=?";
// Also true while the plugin is off: its calls are refused then, and go on once it is on again.
const GMAIL_INSTANCE =
	"SELECT 1 FROM main.plugin_instances WHERE id=? AND plugin_id='channel-gmail'";

/** Keeps every connected Gmail mailbox current through the installed plugin while the hub runs. */
export function gmailChannelService(plugins: GmailPlugins): ChannelServiceFactory {
	return (parts): ChannelService => {
		const { clock, devices, gate, mail, networkPolicy, onError, ownerUserId, store, vault } = parts;
		const { cursors, database, engine, events, pages } = mail;
		const { refresh } = new GmailAccountClients({
			store,
			vault,
			database,
			events,
			egressPolicy: networkPolicy,
			now: () => clock.wallMs(),
		});
		const channel = createGmailPluginChannel({
			activations: { start: (id) => plugins.start(id) },
			attach: (entry) => plugins.attach(entry),
			store,
			refresh,
			onChanged,
		});
		const { bodies, polling, workers } = createGmailSyncService({
			...mail,
			scans: { cursors, engine, pages },
			budget: sharedGmailReadBudget(store, clock),
			channel,
			clock,
			devices,
			gate,
			onError,
			paused: rests,
			served: ({ pluginInstanceId }, sql) =>
				sql.get(GMAIL_INSTANCE, [pluginInstanceId]) !== undefined,
		});
		const ended = new AbortController();
		const watched = new Map<string, Watched>();
		const openings = new Map<string, Opening>();
		const read = new Set<string>();
		const care = new SchedulerLoop({ clock, gate, onError, tick: look });
		let stopping: Promise<void> | undefined;

		/** While the plugin is off nothing is asked, so no failure has to be waited out afterwards. */
		function rests(sql: SqlReader): boolean {
			return parts.paused(sql) || activePluginInstance(sql, "channel-gmail") === undefined;
		}
		function pollSoon(account: MetadataAccountRef): void {
			// Nothing but the owner ends a stop, by connecting the mailbox again.
			if (polling.status(account).stopCode === null) polling.resume(account);
			workers.wake(account.accountId);
		}
		function onChanged(accountId: string): void {
			const account = workers.running().find((running) => running.accountId === accountId);
			if (account) pollSoon(account);
		}

		/** What the mailboxes need besides their workers, looked at every few seconds. */
		function look({ reason, now }: TickContext): number {
			if (read.size > 0) {
				store.write((sql) => {
					for (const messageId of read) sql.run(READ, [now.wall, messageId, now.wall]);
				});
				read.clear();
			}
			const running = workers.running();
			for (const accountId of watched.keys())
				if (!running.some((account) => account.accountId === accountId)) watched.delete(accountId);
			for (const account of running) {
				try {
					careFor(account, now, reason === "divergence");
				} catch {
					// The account has changed, or can't be read. It holds up no other one.
				}
			}
			return MAX_WAIT_MS;
		}
		function careFor(account: MetadataAccountRef, now: TickContext["now"], moved: boolean): void {
			const { accountId, generation } = account;
			const { state, poll, resting } = store.read((sql) => ({
				state: readGmailSyncState(sql, { accountId, generation, userId: ownerUserId }),
				poll: readGmailPollJournal(sql, account)?.snapshot,
				resting: rests(sql),
			}));
			const known = watched.get(accountId);
			const isNew = known?.generation !== generation;
			const { syncedAt, stopCode } = state;
			const mailbox: Watched = isNew
				? { generation, syncedAt, since: now.mono, cleanAt: now.mono, told: undefined }
				: known;
			watched.set(accountId, mailbox);
			// The next poll is stored by the computer's clock. If that was set back, it is far away.
			if ((moved || isNew) && poll?.phase === "waiting" && poll.nextDueMs - now.wall > MINUTE_MS)
				pollSoon(account);
			if (resting || syncedAt !== mailbox.syncedAt) mailbox.since = now.mono;
			mailbox.syncedAt = syncedAt;
			const fault =
				stopCode !== null
					? "CHANNEL_MAILBOX_STOPPED"
					: now.mono - mailbox.since >= BEHIND_MS
						? "CHANNEL_MAILBOX_BEHIND"
						: undefined;
			if (fault !== mailbox.told) {
				mailbox.told = fault;
				if (fault !== undefined) onError(fault);
				changed(account);
			}
			if (now.mono < mailbox.cleanAt) return;
			const removed = transact(database, (scope) =>
				pruneScans.call(cursors, scope, account, SYNC_PRUNE_ROWS),
			);
			if (removed < SYNC_PRUNE_ROWS) mailbox.cleanAt = now.mono + HOUR_MS;
		}

		/** Has the devices read again how current the mailbox is. */
		function changed({ accountId }: MetadataAccountRef): void {
			transact(database, (scope) =>
				appendEvent.call(events, scope, {
					userId: ownerUserId,
					accountId,
					dataClass: "gmail.metadata",
					kind: "accounts.changed",
					ids: [accountId],
				}),
			);
		}

		/** Undefined when the text may not be asked for now. */
		function opening(account: MetadataAccountRef, messageId: string): Opening | undefined {
			const { accountId, generation } = account;
			const now = clock.monotonicMs();
			const recent = ({ at }: Opening): boolean => now - at < MINUTE_MS;
			for (const [key, one] of openings)
				if (!one.running && !recent(one) && one.restsUntil <= now) openings.delete(key);
			const key = `${messageId} ${generation}`;
			const before = openings.get(key);
			if (before?.running) return before;
			if (before && before.restsUntil > now) return undefined;
			const others = [...openings.values()].filter((one) => one.accountId === accountId);
			if (others.filter(recent).length >= OPENED_PER_MINUTE) return undefined;
			const next = { accountId, at: now, running: true, restsUntil: 0 };
			openings.set(key, next);
			return next;
		}
		function fetched(asked: Opening, result: GmailBodyResult): boolean {
			asked.running = false;
			if (result.kind === "ready") return true;
			const { error, reason } = result;
			if (reason === "failed" || reason === "unreadable")
				asked.restsUntil = clock.monotonicMs() + Math.max(FAILED_MS, error?.retryAfterMs ?? 0);
			return false;
		}
		async function open(messageId: string, signal: AbortSignal): Promise<boolean> {
			if (gate.state() !== "running") return false;
			const message = store.read(
				(sql) =>
					activePluginInstance(sql, "channel-gmail") &&
					sql.get<{ accountId: string; generation: number }>(MESSAGE, [messageId]),
			);
			const account = workers
				.running()
				.find(
					({ accountId, generation }) =>
						accountId === message?.accountId && generation === message.generation,
				);
			const asked = account && opening(account, messageId);
			if (!asked) return false;
			// It is still fetched when the one who asked has left, and is there for the next try.
			const text = bodies.open(account, messageId, ended.signal);
			const left = Promise.withResolvers<false>();
			signal.addEventListener("abort", () => left.resolve(false), { once: true });
			if (signal.aborted) left.resolve(false);
			return Promise.race([text.then((result) => fetched(asked, result)), left.promise]);
		}
		function opened(messageId: string): void {
			if (read.size < MAX_READ) read.add(messageId);
			care.wake();
		}
		async function stop(): Promise<void> {
			ended.abort();
			try {
				await Promise.all([care.stop(), workers.stop()]);
			} finally {
				await channel.close();
			}
		}

		workers.start();
		care.start();
		return Object.freeze({
			wake(accountId?: string): void {
				workers.wake(accountId);
				if (accountId !== undefined) return;
				for (const account of workers.running()) workers.wake(account.accountId);
			},
			open,
			opened,
			stop(): Promise<void> {
				stopping ??= stop();
				return stopping;
			},
		});
	};
}
