import type { NativeAccounts } from "../accounts/records.ts";
import type { AuditChain } from "../audit/chain.ts";
import { Authorizer } from "../authz/authorizer.ts";
import { CredentialVault } from "../credentials/vault.ts";
import { NativeDraftRevisions } from "../drafts/revisions.ts";
import type { DeviceRegistry } from "../identity/devices.ts";
import type { JobKind } from "../jobs/queue.ts";
import {
	captureHandlers,
	type JobHandlers,
	type JobReference,
	type JobRunner,
	type JobRunnerError,
} from "../jobs/runner.ts";
import { systemClock, type TimerClock, withDeadline } from "../kernel/clock.ts";
import type { MasterKey } from "../kernel/master-key.ts";
import { destroyNativeOutboxProposals, NativeOutboxProposals } from "../outbox/propose.ts";
import type { Method, SchedulerLoopError } from "../outbox/scheduler-loop.ts";
import type { SchedulerGate } from "../outbox/scheduler-ports.ts";
import { endNativeAccountSends } from "../outbox/void-triggers.ts";
import type { ChannelProcess } from "../plugins/activation/channel-processes.ts";
import { refuseActivation } from "../plugins/activation/errors.ts";
import type { PluginActivations } from "../plugins/activation/index.ts";
import type { EgressPolicy } from "../plugins/broker/network/index.ts";
import type { BundledPluginId } from "../plugins/installer/index.ts";
import type { PluginActivation } from "../plugins/supervisor/index.ts";
import type { HubStore, SqlReader } from "../store/store.ts";
import type { ChannelPort, SyncJobsError } from "../sync/jobs.ts";
import type { NativeMailServices } from "../sync/native-mail-services.ts";
import { createLifecycleJobRunner } from "./job-runner.ts";
import { nativeSyncPaused } from "./native-runtime-state.ts";
import { LOG_END } from "./send-path.ts";
import {
	type HubSession,
	nativeChannelHost,
	nativeMailServices,
	nativeNetworkPolicy,
	nativePluginActivations,
} from "./session.ts";
import { HUB_DRAIN_MS, type HubLifecycle } from "./state.ts";
import { createLifecycleSyncJobs } from "./sync-jobs.ts";

export type ChannelServicesErrorCode =
	/** A new hub has no owner yet, so it has no accounts either. */
	"CHANNEL_SERVICES_NO_OWNER" | "CHANNEL_SERVICES_UNAVAILABLE";
export class ChannelServicesError extends Error {
	readonly code: ChannelServicesErrorCode;
	constructor(code: ChannelServicesErrorCode) {
		super(code);
		this.name = "ChannelServicesError";
		this.code = code;
	}
}

/** What can go wrong while the hub goes on. */
export type ChannelServicesFault =
	| SyncJobsError
	| JobRunnerError
	| SchedulerLoopError
	/** A service couldn't be built. Nothing runs for it until the next start. */
	| "CHANNEL_SERVICE_UNAVAILABLE"
	/** This hub can't run plugins now, said once until it can. A plugin that is off is no fault. */
	| "CHANNEL_PLUGINS_UNAVAILABLE"
	/**
	 * A service failed when it was woken, said once until a wake gets through, or when it ended. Or
	 * the end ran out of time: an account whose token exchange was cut has to be signed in again.
	 */
	| "CHANNEL_SERVICE_FAILED"
	/** An account gets no new messages until the owner connects it again. Said once for each stop. */
	| "CHANNEL_MAILBOX_STOPPED"
	/** Nothing got through to an account for hours, said once until something does. */
	| "CHANNEL_MAILBOX_BEHIND";

/** What a channel does by itself, such as looking for new mail. It works from the moment it is built. */
export interface ChannelService {
	/**
	 * The kinds of stored jobs that it does for its channel's accounts. One whose account is gone may
	 * come to it as well, and has to be ended. All handlers of one kind need the same `lease`. Each has
	 * to limit its own time: all channels share the runner's few places, and one that hangs keeps its
	 * place.
	 */
	readonly jobs?: JobHandlers;
	/**
	 * Looks for work at once: for one account, or for all of them and for those that are new, changed
	 * or gone. The hub wakes a service after its start, too, and often there is nothing to do.
	 */
	wake(accountId?: string): void;
	/**
	 * Fetches the text of one of the channel's messages that isn't stored yet, and says whether it is
	 * now. It waits no longer than the signal and the service last.
	 */
	open?(messageId: string, signal: AbortSignal): Promise<boolean>;
	/** Somebody read a stored text. A channel that removes texts nobody reads keeps it then. */
	opened?(messageId: string): void;
	/** Idempotent: starts nothing any more, cuts what runs and resolves once all of it has ended. */
	stop(): void | Promise<void>;
}

/** What a channel needs to work through its plugin. */
export interface ChannelPlugins {
	/** The plugin as the owner last approved it. Rejects while it is off or can't run in this hub. */
	start(id: BundledPluginId): Promise<PluginActivation>;
	/** Lets the hub answer the process's requests, until the returned function is called. */
	attach(process: ChannelProcess): () => void;
}
/** What a channel's service is built from. All of it belongs to one session's store. */
export interface ChannelServiceParts {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly vault: CredentialVault;
	readonly masterKey: MasterKey;
	readonly accounts: NativeAccounts;
	readonly devices: DeviceRegistry;
	readonly identity: HubSession["identity"];
	/** The session's one set. Its stores and queues only work with each other. */
	readonly mail: NativeMailServices;
	readonly plugins: ChannelPlugins;
	readonly ownerUserId: string;
	readonly networkPolicy: EgressPolicy;
	readonly clock: TimerClock;
	/** Closed during a maintenance and from the stop on. */
	readonly gate: SchedulerGate;
	/** The owner's pause switch. It throws when it can't be read, and then nothing may sync. */
	readonly paused: (sql: SqlReader) => boolean;
	/** Tells the hub's job runner that a job was stored. */
	readonly wakeJobs: () => void;
	/**
	 * The hub's own mail sync as the whole service of a channel that only answers its calls. It starts
	 * at once. Each start of the hub has only one, so a second call throws.
	 */
	readonly syncMail: (channel: ChannelPort) => ChannelService;
	readonly onError: (code: ChannelServicesFault) => void;
}
export type ChannelServiceFactory = (parts: ChannelServiceParts) => ChannelService;
export type ChannelServiceFactories = Readonly<
	Partial<Record<"email" | "chat", ChannelServiceFactory>>
>;

export interface ChannelServicesOptions {
	readonly session: HubSession;
	readonly masterKey: MasterKey;
	readonly lifecycle: HubLifecycle;
	readonly clock?: TimerClock;
	readonly channels?: ChannelServiceFactories;
	/**
	 * The hub's own kinds of jobs, such as drafts and retention. A hub has only one job runner. If a
	 * channel does one of these kinds as well, the jobs of its accounts go to the channel.
	 */
	readonly jobs?: (parts: ChannelServiceParts) => JobHandlers;
	readonly onError?: (code: ChannelServicesFault) => void;
}
export interface ChannelServices {
	/** Lets the services look for work, for one account or for all of them. */
	wake(accountId?: string): void;
	/**
	 * Call it before a request's work, and what it returns once that work has settled: the services
	 * are then woken if an account was connected, changed or removed in between.
	 */
	watch(): () => void;
	/** Lets the message's channel fetch its text, and says whether it is stored now. Never rejects. */
	open?(messageId: string, signal: AbortSignal): Promise<boolean>;
	/** Tells the services that a stored text was read. */
	opened?(messageId: string): void;
	/**
	 * Starts nothing any more, cuts what runs and waits until all of it has ended. A token exchange
	 * gets some seconds of its own before it is cut. Call it as soon as the lifecycle stops. Its stop
	 * and the closing of the session's context wait for the same end.
	 */
	close(): Promise<void>;
}

/** The handlers of one kind of job: the hub's own and those of the channels. */
interface KindHandlers {
	readonly lease: "runner" | "handler";
	readonly hub?: Method;
	readonly email?: Method;
	readonly chat?: Method;
}

const ACCOUNT_AFTER = "SELECT 1 FROM main.events WHERE seq>? AND kind='accounts.changed' LIMIT 1";
/** How long the end waits for token exchanges. The rest of the hub's stop needs some time as well. */
const EXCHANGE_DRAIN_MS = HUB_DRAIN_MS - 2_000;
const ignore = (): void => {};
const NOTHING: ChannelServices = Object.freeze({
	wake: ignore,
	watch: () => ignore,
	close: async () => {},
});

/**
 * Builds everything that channels do in the background, once per unlocked session, and starts it.
 * A service that can't be built, or that fails, holds up no other one. This only throws while
 * nothing has started yet, so the caller can try again.
 */
export function createChannelServices(options: ChannelServicesOptions): ChannelServices {
	const { session, masterKey, lifecycle, clock = systemClock, channels, jobs, onError } = options;
	const factories = (["email", "chat"] as const).flatMap((channel) => {
		const create = channels?.[channel];
		return create ? [{ channel, create }] : [];
	});
	if (factories.length === 0 && !jobs) return NOTHING;

	const { store, audit, devices } = session;
	/** Every service that was built, also one whose jobs were refused: the end waits for all. */
	const built: ChannelService[] = [];
	const services: { readonly service: ChannelService; failed: boolean }[] = [];
	const handlers = new Map<JobKind, KindHandlers>();
	let runner: JobRunner | undefined;
	let ending = false;
	let closing: Promise<void> | undefined;
	let noPlugins = false;

	/** A failing listener never stops the services. */
	function say(code: ChannelServicesFault): void {
		void Promise.try(() => onError?.(code)).catch(ignore);
	}
	function wake(accountId?: string): void {
		if (ending) return;
		for (const entry of services)
			void Promise.try(() => entry.service.wake(accountId)).then(
				() => {
					entry.failed = false;
				},
				() => {
					if (!entry.failed && !ending) say("CHANNEL_SERVICE_FAILED");
					entry.failed = true;
				},
			);
		runner?.recheck();
	}
	async function end(): Promise<void> {
		const all = [...built, ...(runner ? [runner] : [])];
		const stops = Promise.allSettled(all.map((part) => Promise.try(() => part.stop())));
		// An exchange goes on without the call that began it. A cut one costs the account its sign-in.
		const exchanged = Promise.try(() =>
			withDeadline(clock, EXCHANGE_DRAIN_MS, () => stops.then(() => vault?.joinExchanges())),
		).then(
			({ ok }) => ok,
			() => false,
		);
		const ends = await stops;
		const inTime = await exchanged;
		ends.push(...(await Promise.allSettled([vault?.drain()])));
		lock();
		if (!inTime || ends.some(({ status }) => status === "rejected")) say("CHANNEL_SERVICE_FAILED");
	}
	function close(): Promise<void> {
		ending = true;
		closing ??= end();
		return closing;
	}

	async function activations(): Promise<PluginActivations> {
		try {
			if (ending) refuseActivation();
			// Without the host nothing answers a process, so none may start. Asking for a part of it makes
			// the hub build it. That happens each time, as a session gets one only after its owner has
			// confirmed the desktop.
			void nativeChannelHost(session).tickets;
			const opened = await nativePluginActivations(session);
			noPlugins = false;
			return opened;
		} catch (error) {
			if (!noPlugins && !ending) say("CHANNEL_PLUGINS_UNAVAILABLE");
			noPlugins = true;
			throw error;
		}
	}
	const plugins: ChannelPlugins = Object.freeze({
		async start(id: BundledPluginId) {
			const activation = await (await activations()).start(id);
			return ending ? refuseActivation() : activation;
		},
		attach: (process: ChannelProcess) =>
			ending ? refuseActivation() : nativeChannelHost(session).processes.add(process),
	});

	/** Erases the keys of what ends an account's messages. The vault that asks for it goes first. */
	function lock(): void {
		if (outbox) destroyNativeOutboxProposals(outbox);
		revisions?.destroy();
	}

	let revisions: NativeDraftRevisions | undefined;
	let outbox: NativeOutboxProposals | undefined;
	let vault: CredentialVault | undefined;
	let parts: ChannelServiceParts;
	try {
		const { ownerUserId } = devices.currentState();
		if (ownerUserId === null) throw new ChannelServicesError("CHANNEL_SERVICES_NO_OWNER");
		const mail = nativeMailServices(session);
		revisions = new NativeDraftRevisions(store, audit, masterKey, clock);
		outbox = new NativeOutboxProposals(
			store,
			audit,
			masterKey,
			revisions,
			devices,
			new Authorizer(devices),
			session.identity,
			clock,
		);
		const endSends = endNativeAccountSends(outbox);
		vault = new CredentialVault(store, audit, masterKey, clock, undefined, endSends);
		parts = Object.freeze({
			store,
			audit,
			vault,
			masterKey,
			accounts: mail.accounts,
			devices,
			identity: session.identity,
			mail,
			plugins,
			ownerUserId,
			networkPolicy: nativeNetworkPolicy(session),
			clock,
			gate: {
				state: () => (lifecycle.state === "ready" && !ending ? "running" : "paused"),
			} satisfies SchedulerGate,
			paused: nativeSyncPaused,
			wakeJobs: () => runner?.wake(),
			syncMail(channel: ChannelPort) {
				const sync = createLifecycleSyncJobs({
					lifecycle,
					session,
					clock,
					channel,
					paused: nativeSyncPaused,
					wake: () => runner?.wake(),
					onError: say,
				});
				const service: ChannelService = {
					jobs: { sync: sync.handler },
					wake: () => sync.wake(),
					stop: () => sync.stop(),
				};
				// It runs from here on, whatever becomes of its channel.
				built.push(service);
				return service;
			},
			onError: say,
		});
		// The loops add their own steps after this one, so a stop ends them first.
		lifecycle.addStopStep(close);
	} catch (error) {
		vault?.destroy();
		lock();
		throw error instanceof ChannelServicesError
			? error
			: new ChannelServicesError("CHANNEL_SERVICES_UNAVAILABLE");
	}

	/** Takes all of the handlers or, if one of them doesn't fit, none. */
	function take(by: "hub" | "email" | "chat", more: JobHandlers = {}): void {
		const taken = captureHandlers(more);
		// The runner claims the jobs of one kind in one way, whoever does them.
		for (const [kind, { lease }] of taken)
			if ((handlers.get(kind)?.lease ?? lease) !== lease)
				throw new ChannelServicesError("CHANNEL_SERVICES_UNAVAILABLE");
		for (const [kind, { lease, run }] of taken)
			handlers.set(kind, { ...handlers.get(kind), lease, [by]: run });
	}
	/** Gives each job to the handler of its account's channel, as the account's record says now. */
	function dispatch({ hub, email, chat }: KindHandlers): Method | undefined {
		if (!email && !chat) return hub;
		return (job, signal) => {
			const { ownerId, accountId } = job as JobReference;
			// The record can only be read in a write. This one changes nothing.
			const record = store.write((sql) => parts.accounts.getInTransaction(sql, ownerId, accountId));
			const run = record
				? ({ email, chat }[record.account.channel] ?? hub)
				: (hub ?? email ?? chat);
			// Never the other channel's: the run fails, the runner tells it and asks again.
			if (!run) throw new ChannelServicesError("CHANNEL_SERVICES_UNAVAILABLE");
			return run(job, signal);
		};
	}
	/** Whatever a failed attempt has started ends at once, and the end waits for it as well. */
	function attempt(work: () => void): void {
		const before = built.length;
		try {
			work();
		} catch {
			for (const part of built.slice(before)) void Promise.try(() => part.stop()).catch(ignore);
			say("CHANNEL_SERVICE_UNAVAILABLE");
		}
	}
	attempt(() => take("hub", jobs?.(parts)));
	for (const { channel, create } of factories)
		attempt(() => {
			const service = create(parts);
			built.push(service);
			take(channel, service.jobs);
			services.push({ service, failed: false });
		});
	if (handlers.size > 0)
		attempt(() => {
			const { database, jobs: queue } = parts.mail;
			const merged = Object.fromEntries(
				[...handlers].map(([kind, all]) => [kind, { lease: all.lease, run: dispatch(all) }]),
			) as JobHandlers;
			runner = createLifecycleJobRunner({
				lifecycle,
				clock,
				database,
				queue,
				handlers: merged,
				onError: say,
			});
		});
	lifecycle.addReadyStep(wake);
	wake();

	function watch(): () => void {
		let since = 0;
		try {
			since = store.read((db) => db.get<{ seq: number }>(LOG_END)?.seq ?? 0);
		} catch {
			// Then everything in the log counts.
		}
		return () => {
			try {
				if (store.read((db) => db.get(ACCOUNT_AFTER, [since])) === undefined) return;
			} catch {
				// The services find out by themselves.
			}
			wake();
		};
	}
	async function open(messageId: string, signal: AbortSignal): Promise<boolean> {
		for (const { service } of services) {
			if (ending || signal.aborted) return false;
			const asked = Promise.try(() => service.open?.(messageId, signal));
			if ((await asked.catch(() => false)) === true) return true;
		}
		return false;
	}
	function opened(messageId: string): void {
		if (ending) return;
		for (const { service } of services)
			void Promise.try(() => service.opened?.(messageId)).catch(ignore);
	}
	return Object.freeze({ wake, watch, open, opened, close });
}
