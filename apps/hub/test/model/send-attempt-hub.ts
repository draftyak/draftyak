import { NativeAccounts } from "../../src/accounts/records.ts";
import { EventLog } from "../../src/events/log.ts";
import { evaluateSendPolicies } from "../../src/extensions/policy.ts";
import { WorkDatabase } from "../../src/jobs/database.ts";
import { createHubLifecycle, type HubStopReport } from "../../src/lifecycle/state.ts";
import { createSendClaims } from "../../src/outbox/claim.ts";
import { createNativeSender, createSendExecutor } from "../../src/outbox/executor.ts";
import { createNativeCredentialRefresh } from "../../src/outbox/executor-credentials.ts";
import { createNativeHttpSendTransport } from "../../src/outbox/http-send.ts";
import { nativeTickPorts } from "../../src/outbox/native-tick.ts";
import type { TickReason } from "../../src/outbox/scheduler-loop.ts";
import type { ClaimPort, PreclaimReader } from "../../src/outbox/scheduler-ports.ts";
import { observeBrokerDate } from "../../src/outbox/scheduler-rules.ts";
import { settleNativeOutboxAttempt } from "../../src/outbox/settle.ts";
import { createOutboxTick } from "../../src/outbox/tick.ts";
import { withNetworkTestHooks } from "../../src/plugins/broker/network/test-context.ts";
import { NativeRawStore } from "../../src/sync/raw-store.ts";
import { FakeClock } from "../kernel/fake-clock.ts";
import { loopbackTo } from "../outbox/executor-fixture.ts";
import { type HubInput, type OpenHub, openHub } from "../outbox/settle-hub.ts";

/** The steps of a send in their order. The provider sees "requested" and "answered", the hub the others. */
export type Step =
	/** The ticket is stored. */
	| "issued"
	/** The ticket is used up. */
	| "redeemed"
	/**
	 * The attempt is stored as under way, and the connection is open on the hub's side. Nothing is
	 * written yet, which the hub process checks itself because the provider can't.
	 */
	| "sending"
	/** The provider has the whole request and says nothing. */
	| "requested"
	/** It has taken the mail, and the hub asks for its receipt. */
	| "answered"
	/** The write that stores the outcome has done everything but its commit. */
	| "storing"
	/** The outcome is stored. */
	| "stored";
export interface SendingHubInput extends HubInput {
	/** The mail provider on this machine. */
	readonly ca: string;
	readonly port: number;
}
export interface SendingHub extends OpenHub {
	readonly clock: FakeClock;
	readonly claims: ClaimPort;
	/** What the scheduler holds back, and what it couldn't do. */
	readonly trouble: readonly unknown[];
	/** Ticks whenever the scheduler asks for it, until this much time has passed. */
	run(ms: number): Promise<void>;
	stop(): Promise<HubStopReport>;
}

/** Starts a hub over an existing file, with everything of its own that sends an approved mail. */
export async function startSendingHub(
	input: SendingHubInput,
	at: (step: Step) => void = () => undefined,
): Promise<SendingHub> {
	const clock = new FakeClock(input.wall, 0),
		lifecycle = createHubLifecycle({ clock }),
		hub = await openHub(input, clock),
		{ store, audit, registry, vault, target, verifier, revisions, ledger, storage: attempts } = hub,
		database = new WorkDatabase(store),
		now = () => clock.wallMs(),
		accounts = new NativeAccounts(database, new EventLog(database, now), audit, now),
		claims = createSendClaims({
			store,
			target,
			verifier,
			revisions,
			accounts,
			vault,
			attempts,
			raw: new NativeRawStore(database, accounts, registry, clock),
			database,
			policy: { evaluateSendPolicy: (asked) => evaluateSendPolicies([], asked, clock) },
			isPluginOn: () => true,
			clock,
		}),
		transport = createNativeHttpSendTransport({
			ledger,
			vault,
			networkPolicy: { deniedAddresses: [], deniedPorts: [] },
			clock,
		}),
		executor = createSendExecutor({
			store,
			lifecycle,
			attempts,
			credentials: createNativeCredentialRefresh({ store, vault, exchanges: {} }),
			claims: {
				async claim(request, signal) {
					const result = await claims.claim(request, signal);
					if (result.kind === "claimed") at("issued");
					return result;
				},
			},
			settlement: {
				settle(attemptId, tx) {
					settleNativeOutboxAttempt(target, tx, attemptId);
					at("storing");
				},
			},
			senders: {
				email: createNativeSender({
					ledger,
					attempts,
					transport: {
						...transport,
						send(redemption, signal) {
							at("redeemed");
							return transport.send(redemption, signal, () => {
								at("sending");
								return true;
							});
						},
					},
				}),
			},
			clock,
		}),
		/** No reader for mail exists yet: nothing new has come in, and the provider's clock is right. */
		preclaim: PreclaimReader = async ({ readId, accountId }) => {
			const { wall, mono } = clock;
			return {
				date: observeBrokerDate({
					header: new Date(wall).toUTCString(),
					readId,
					accountId,
					requestWall: wall,
					requestMono: mono,
					responseWall: wall,
					responseMono: mono,
				}),
				complete: true,
				facts: "unchanged",
				newestInbound: null,
			};
		},
		trouble: unknown[] = [],
		scheduler = createOutboxTick({
			clock,
			gate: { state: () => "running" },
			channels: { email: { preclaim } },
			...nativeTickPorts(target, clock),
			executor: {
				async execute(due, signal) {
					const result = await executor.execute(due, signal);
					at("stored");
					return result;
				},
				pacingReleaseMono: executor.pacingReleaseMono,
			},
			wake: () => undefined,
			onHold: (hold) => trouble.push(hold),
			onError: (code) => trouble.push(code),
		}),
		hooks = loopbackTo(input.ca, input.port),
		{ signal } = new AbortController();
	let reason: TickReason = "start";
	await lifecycle.unlock(async () => hub);
	lifecycle.addStopStep(() => transport.drain());
	lifecycle.addStopStep(() => executor.drain());
	return {
		...hub,
		clock,
		claims,
		trouble,
		async run(ms) {
			for (const end = clock.wall + ms; clock.wall < end; reason = "timer") {
				const context = { reason, now: { wall: clock.wall, mono: clock.mono }, signal },
					wait = await withNetworkTestHooks(hooks, () => scheduler.tick(context));
				clock.advance(Math.max(wait, 1));
			}
		},
		stop: () => lifecycle.stop("test"),
	};
}
