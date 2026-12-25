import type { ChannelService, ChannelServiceFactory } from "../../lifecycle/channel-services.ts";
import { activePluginInstance } from "../../plugins/activation/instances.ts";
import { GmailAccountClients } from "./connection/account-clients.ts";
import { createGmailPluginChannel, type GmailPluginChannelOptions } from "./plugin-channel.ts";
import { sharedGmailReadBudget } from "./sync-budget.ts";
import { createGmailSyncService } from "./sync-service.ts";

/** What the session's plugin switch does for this channel. */
export interface GmailPlugins {
	/** Rejects while the plugin is off, or when this hub can't run plugins. */
	readonly start: GmailPluginChannelOptions["activations"]["start"];
	/** Lets the hub answer the requests of a mailbox's process, until the returned function is called. */
	readonly attach: GmailPluginChannelOptions["attach"];
}

const MESSAGE = "SELECT account_id AS accountId,generation FROM main.content_messages WHERE id=?";
// Also true while the plugin is off: its calls are refused then, and go on once it is on again.
const GMAIL_INSTANCE =
	"SELECT 1 FROM main.plugin_instances WHERE id=? AND plugin_id='channel-gmail'";

/** Keeps every connected Gmail mailbox current through the installed plugin while the hub runs. */
export function gmailChannelService(plugins: GmailPlugins): ChannelServiceFactory {
	return (parts): ChannelService => {
		const { clock, devices, gate, mail, networkPolicy, onError, paused, store, vault } = parts;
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
			paused,
			served: ({ pluginInstanceId }, sql) =>
				sql.get(GMAIL_INSTANCE, [pluginInstanceId]) !== undefined,
		});
		const ended = new AbortController();
		let stopping: Promise<void> | undefined;

		function onChanged(accountId: string): void {
			const account = workers.running().find((running) => running.accountId === accountId);
			if (!account) return;
			// A plugin never undoes a stop. That takes the owner, who connects the mailbox again.
			if (polling.status(account).stopCode === null) polling.resume(account);
			workers.wake(accountId);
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
			if (!account) return false;
			const waiting = AbortSignal.any([signal, ended.signal]);
			return (await bodies.open(account, messageId, waiting)).kind === "ready";
		}
		async function stop(): Promise<void> {
			ended.abort();
			try {
				await workers.stop();
			} finally {
				await channel.close();
			}
		}

		workers.start();
		return Object.freeze({
			wake(accountId?: string): void {
				workers.wake(accountId);
				if (accountId !== undefined) return;
				for (const account of workers.running()) workers.wake(account.accountId);
			},
			open,
			stop(): Promise<void> {
				stopping ??= stop();
				return stopping;
			},
		});
	};
}
