import { NativeAccounts } from "../accounts/records.ts";
import type { AuditChain } from "../audit/chain.ts";
import { Authorizer } from "../authz/authorizer.ts";
import { NativeContacts } from "../contacts/service.ts";
import { type CredentialRefresh, CredentialVault } from "../credentials/vault.ts";
import { NativeDraftRevisions } from "../drafts/revisions.ts";
import { EventLog } from "../events/log.ts";
import { WorkDatabase } from "../jobs/database.ts";
import { MAX_WAIT_MS, systemClock, type TimerClock, withDeadline } from "../kernel/clock.ts";
import type { MasterKey } from "../kernel/master-key.ts";
import type { SidecarOutput } from "../kernel/sidecar-output.ts";
import { createSendClaims, type SendIssuer } from "../outbox/claim.ts";
import { type ChannelSender, createSendExecutor, SendExecutorError } from "../outbox/executor.ts";
import { createNativeCredentialRefresh } from "../outbox/executor-credentials.ts";
import {
	createNativeHttpSendTransport,
	type NativeHttpSendTransport,
} from "../outbox/http-send.ts";
import { nativeTickPorts } from "../outbox/native-tick.ts";
import { createOwnSends, type OwnSends } from "../outbox/own-sends.ts";
import {
	destroyNativeOutboxProposals,
	NativeOutboxProposals,
	type NativeProposalProviders,
} from "../outbox/propose.ts";
import type { SchedulerLoop, SchedulerLoopError, SchedulerTick } from "../outbox/scheduler-loop.ts";
import type {
	AccountModes,
	ChannelHooks,
	HoldView,
	SchedulerGate,
} from "../outbox/scheduler-ports.ts";
import type { PlanRow } from "../outbox/scheduler-rules.ts";
import { settleNativeOutboxAttempt, settleNativeOutboxSends } from "../outbox/settle.ts";
import { createOutboxTick, type SendPort } from "../outbox/tick.ts";
import { SendTicketStorage } from "../outbox/ticket-storage.ts";
import { SendTicketLedger } from "../outbox/tickets.ts";
import { lockSendApprovalVerifier, SendApprovalVerifier } from "../outbox/verifier.ts";
import { endNativeAccountSends } from "../outbox/void-triggers.ts";
import { isPluginInstanceOn } from "../plugins/activation/index.ts";
import { captureEgressPolicy, type EgressPolicy } from "../plugins/broker/network/index.ts";
import type { HubStore } from "../store/store.ts";
import { NativeRawStore } from "../sync/raw-store.ts";
import { createKeepAwake } from "./keep-awake.ts";
import { createLifecycleScheduler } from "./scheduler.ts";
import type { HubSession } from "./session.ts";
import { HUB_DRAIN_MS, type HubLifecycle } from "./state.ts";

export type SendPathErrorCode =
	/** A new hub has no owner yet, so it has nothing to send. */
	| "SEND_PATH_NO_OWNER"
	/** The hub was opened without a footer policy, so it knows no facts to check an item with. */
	| "SEND_PATH_NO_FOOTER_POLICY"
	| "SEND_PATH_UNAVAILABLE";
export class SendPathError extends Error {
	readonly code: SendPathErrorCode;
	constructor(code: SendPathErrorCode) {
		super(code);
		this.name = "SendPathError";
		this.code = code;
	}
}

/** What a channel's send services are built from. All of it belongs to one session's store. */
export interface SendChannelParts {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly vault: CredentialVault;
	readonly masterKey: MasterKey;
	readonly accounts: NativeAccounts;
	readonly ownerUserId: string;
	readonly outbox: NativeOutboxProposals;
	readonly ledger: SendTicketLedger;
	readonly attempts: SendTicketStorage;
	/** For the write in which a channel itself ends a send that it could prove only later. */
	readonly ownSends: Pick<OwnSends, "record">;
	/** Shared by all channels; the send path drains it before it closes them. */
	readonly transport: NativeHttpSendTransport;
	readonly networkPolicy: EgressPolicy;
	/** Whether the hub is ready. What a channel does by itself waits while it isn't. */
	readonly gate: SchedulerGate;
	readonly clock: TimerClock;
}
export interface SendChannel {
	readonly sender: ChannelSender;
	readonly hooks: ChannelHooks;
	/** For a channel that stores more than the ticket. */
	readonly issue?: SendIssuer;
	/** What else can keep an active account from sending, such as its sign-in. */
	readonly modes?: AccountModes;
	/** Exchanges a token that is about to end. Without it, sends wait until something else does. */
	readonly refresh?: CredentialRefresh;
	/** Runs once every send has ended. The credentials are locked after it, or after CHANNEL_END_MS. */
	readonly close?: () => void | Promise<void>;
}
/** The channels that can send. Items of any other channel are held and never claimed. */
export type SendChannels = Readonly<
	Partial<Record<PlanRow["kind"], (parts: SendChannelParts) => SendChannel>>
>;

/** What can go wrong while the hub goes on. */
export type SendPathFault =
	| SchedulerLoopError
	/** A send is over, but its item can't say so. It is tried again every minute, never sent again. */
	| "SEND_NOT_SETTLED"
	/** A channel couldn't be built. Its items are held until the next start. */
	| "SEND_CHANNEL_UNAVAILABLE";

export interface SendPathOptions {
	readonly session: Pick<HubSession, "store" | "audit" | "identity" | "devices" | "extensions">;
	readonly masterKey: MasterKey;
	readonly lifecycle: HubLifecycle;
	readonly clock?: TimerClock;
	readonly channels?: SendChannels;
	/** Without them the outbox can't check an item's current facts, so it refuses to send it. */
	readonly providers?: NativeProposalProviders;
	/** Tells the app until when the machine has to stay awake for the next send. */
	readonly keepAwake?: SidecarOutput["keepAwake"];
	/** Once for each failure, or episode of a tick that fails. The loop goes on. */
	readonly onError?: (code: SendPathFault) => void;
}
export interface SendPath {
	readonly scheduler: SchedulerLoop;
	/** What is held, as of the last tick. */
	holds(): readonly HoldView[];
	/**
	 * Call it before a request's work, and what it returns once that work has settled: the loop then
	 * ticks at once if an item or an account has changed in between.
	 */
	watch(): () => void;
	/**
	 * Starts no send any more and waits for the running ones, at most HUB_DRAIN_MS. One that hasn't
	 * answered by then stays UNKNOWN. Call it as soon as the lifecycle stops, whose own drain waits
	 * for the same sends without cutting them.
	 */
	drain(): Promise<void>;
	/** Ends the loop, drains and locks the ledger and the credentials. The lifecycle's stop calls it. */
	close(): Promise<void>;
}

const SETTLE_RETRY_MS = 60_000;
/** Between two steps through the receipts of earlier sends. */
const OWN_SENDS_MS = 1_000;
/** Short, so that a stop ends within HUB_DRAIN_MS even after the 8 seconds a running send gets. */
const CHANNEL_END_MS = 1_000;
export const LOG_END = "SELECT last_seq AS seq FROM main.event_meta WHERE singleton=1";
const CHANGE_AFTER = `SELECT 1 FROM main.events
 WHERE seq>? AND kind IN ('outbox.changed','accounts.changed') LIMIT 1`;
/** The hub has no setting for this yet. Local addresses are refused in any case. */
export const NO_EXTRA_LIMITS: EgressPolicy = captureEgressPolicy({
	deniedAddresses: [],
	deniedPorts: [],
});
const ignore = (): void => {};

/**
 * Builds everything that sends approved items, once per unlocked session, and starts its loop.
 * Opening the ledger first ends what an earlier run left under way, so nothing is sent twice. An
 * item that can't end stays as it is and holds up no other one. If any part can't be opened,
 * nothing is sent, the rest of the hub isn't affected, and the caller can try again.
 */
export function createSendPath(options: SendPathOptions): SendPath {
	const {
			session: { store, audit, identity, devices, extensions },
			masterKey,
			lifecycle,
			clock = systemClock,
			onError,
		} = options,
		now = (): number => clock.wallMs(),
		/** Ends each part that was built, the last one first. */
		built: (() => void | Promise<void>)[] = [];
	let loop: SchedulerLoop | undefined;
	let draining: Promise<void> | undefined;
	let closing: Promise<void> | undefined;
	/** Whether the tick that runs, or ran last, has named a failure of the store itself. */
	let named = false;
	let settleAt = Number.POSITIVE_INFINITY;

	function say(code: SendPathFault): void {
		try {
			onError?.(code);
		} catch {
			// A failing listener never stops the sends.
		}
	}
	async function unbuild(): Promise<void> {
		for (const end of built.splice(0).toReversed())
			try {
				await end();
			} catch {
				// Each part locks itself first, and the session still erases the key.
			}
	}
	function keep<T>(part: T, end: (part: T) => void | Promise<void>): T {
		built.push(() => end(part));
		return part;
	}
	function settleLater(): void {
		settleAt = clock.monotonicMs() + SETTLE_RETRY_MS;
	}
	function unsettled(): void {
		say("SEND_NOT_SETTLED");
		settleLater();
	}

	try {
		const { ownerUserId } = devices.currentState();
		if (ownerUserId === null) throw new SendPathError("SEND_PATH_NO_OWNER");
		const database = new WorkDatabase(store),
			events = new EventLog(database, now),
			authorizer = new Authorizer(devices),
			revisions = keep(new NativeDraftRevisions(store, audit, masterKey, clock), (part) =>
				part.destroy(),
			),
			target = keep(
				new NativeOutboxProposals(
					store,
					audit,
					masterKey,
					revisions,
					devices,
					authorizer,
					identity,
					clock,
					undefined,
					options.providers,
				),
				destroyNativeOutboxProposals,
			),
			endSends = endNativeAccountSends(target),
			vault = keep(
				new CredentialVault(store, audit, masterKey, clock, undefined, endSends),
				(part) => part.destroy(),
			),
			attempts = keep(new SendTicketStorage(store, audit, vault, masterKey, clock), (part) =>
				part.destroy(),
			),
			ledger = keep(new SendTicketLedger(store, audit, vault, masterKey, clock), (part) =>
				part.destroy(),
			),
			accounts = new NativeAccounts(database, events, audit, now, endSends);
		settleNativeOutboxSends(target, unsettled);
		const contacts = new NativeContacts(database, accounts, devices, clock),
			ownSends = createOwnSends({ store, attempts, database, events, contacts, clock });
		const verifier = keep(
				new SendApprovalVerifier(store, audit, devices, authorizer, {
					identity,
					target,
					masterKey,
					clock,
				}),
				lockSendApprovalVerifier,
			),
			transport = keep(
				createNativeHttpSendTransport({ ledger, vault, networkPolicy: NO_EXTRA_LIMITS, clock }),
				(part) => part.close(),
			),
			gate: SchedulerGate = {
				state: () => (lifecycle.state === "ready" ? "running" : "paused"),
			},
			parts: SendChannelParts = Object.freeze({
				store,
				audit,
				vault,
				masterKey,
				accounts,
				ownerUserId,
				outbox: target,
				ledger,
				attempts,
				ownSends,
				transport,
				networkPolicy: NO_EXTRA_LIMITS,
				gate,
				clock,
			}),
			senders: Partial<Record<PlanRow["kind"], ChannelSender>> = {},
			hooks: Partial<Record<PlanRow["kind"], ChannelHooks>> = {},
			issuers: Partial<Record<PlanRow["kind"], SendIssuer>> = {},
			modes: Partial<Record<PlanRow["kind"], AccountModes>> = {},
			exchanges: Partial<Record<PlanRow["kind"], CredentialRefresh>> = {};
		for (const kind of ["email", "chat"] as const) {
			const create = options.channels?.[kind];
			if (!create) continue;
			try {
				const channel = keep(create(parts), (part) =>
						withDeadline(clock, CHANNEL_END_MS, () => part.close?.()).then(ignore),
					),
					// A channel with a field that can't be read is registered with none of them.
					{ sender, hooks: checks, issue, modes: mode, refresh } = channel;
				senders[kind] = sender;
				hooks[kind] = checks;
				if (issue) issuers[kind] = issue;
				if (mode) modes[kind] = mode;
				if (refresh) exchanges[kind] = refresh;
			} catch {
				say("SEND_CHANNEL_UNAVAILABLE");
			}
		}
		const executor = createSendExecutor({
				store,
				lifecycle,
				attempts,
				credentials: createNativeCredentialRefresh({ store, vault, exchanges }),
				claims: createSendClaims({
					store,
					target,
					verifier,
					revisions,
					accounts,
					vault,
					attempts,
					raw: new NativeRawStore(database, accounts, devices, clock),
					database,
					policy: extensions,
					isPluginOn: isPluginInstanceOn,
					issuers,
					clock,
				}),
				settlement: {
					settle(attemptId, tx) {
						settleNativeOutboxAttempt(target, tx, attemptId);
						ownSends.record(tx, attemptId);
					},
				},
				senders,
				clock,
			}),
			/** The tick doesn't look at how an item ended, so this names one that couldn't. */
			sends: SendPort = {
				async execute(due, signal) {
					try {
						const result = await executor.execute(due, signal);
						if (result.kind === "ended" && !result.settled) unsettled();
						return result;
					} catch (error) {
						if (error instanceof SendExecutorError && error.code === "SEND_EXECUTOR_STORE")
							unsettled();
						throw error;
					}
				},
				pacingReleaseMono: (key) => executor.pacingReleaseMono(key),
			},
			body = createOutboxTick({
				clock,
				gate,
				channels: hooks,
				...nativeTickPorts(target, clock, modes),
				executor: sends,
				wake: () => loop?.wake(),
				onError(code) {
					named = true;
					say(code);
				},
			}),
			awake =
				options.keepAwake &&
				createKeepAwake({
					clock,
					gate,
					nextDue: () => body.nextDue(),
					tell: options.keepAwake,
				});

		/** Ends the items that couldn't follow their sends. A send that is under way isn't touched. */
		function settleAgain(): void {
			if (clock.monotonicMs() < settleAt) return;
			settleAt = Number.POSITIVE_INFINITY;
			try {
				settleNativeOutboxSends(target, settleLater);
			} catch {
				settleLater();
			}
		}
		const tick: SchedulerTick = async (context) => {
			let wait = MAX_WAIT_MS;
			named = false;
			settleAgain();
			// Before the claims, so that none takes the hub's own mail for a new reply.
			const more = ownSends.catchUp();
			try {
				wait = await body.tick(context);
			} finally {
				// Also after a tick that failed, so that no frame outlives its window.
				wait = Math.min(wait, awake?.update() ?? MAX_WAIT_MS);
			}
			return more ? Math.min(wait, OWN_SENDS_MS) : wait;
		};

		const drain = (): Promise<void> => {
			draining ??= withDeadline(clock, HUB_DRAIN_MS, async () => {
				await executor.drain().catch(ignore);
				await transport.drain();
			}).then(ignore);
			return draining;
		};
		const close = (): Promise<void> => {
			closing ??= (async () => {
				await loop?.stop();
				await drain();
				awake?.release();
				await unbuild();
			})();
			return closing;
		};
		// The loop adds its own step after this one, so a stop ends it first.
		lifecycle.addStopStep(close);
		const scheduler = createLifecycleScheduler({
			lifecycle,
			clock,
			tick,
			onError(code) {
				// A failure that the tick lives with can go on to end it, and is the same one then.
				if (code !== "SCHEDULER_STORE" || !named) say(code);
			},
		});
		loop = scheduler;

		function watch(): () => void {
			let since = 0;
			try {
				since = store.read((db) => db.get<{ seq: number }>(LOG_END)?.seq ?? 0);
			} catch {
				// Then everything in the log counts.
			}
			return () => {
				try {
					if (store.read((db) => db.get(CHANGE_AFTER, [since])) !== undefined) scheduler.wake();
				} catch {
					scheduler.wake();
				}
			};
		}
		return Object.freeze({ scheduler, holds: () => body.holds(), watch, drain, close });
	} catch (error) {
		void unbuild();
		throw error instanceof SendPathError ? error : new SendPathError("SEND_PATH_UNAVAILABLE");
	}
}
