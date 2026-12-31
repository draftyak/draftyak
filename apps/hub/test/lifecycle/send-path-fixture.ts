import { fileURLToPath } from "node:url";
import type { TicketedRequest } from "@draftyak/protocol/send-ticket";
import type {
	SendChannel,
	SendChannelParts,
	SendPath,
	SendPathOptions,
} from "../../src/lifecycle/send-path.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import type { HubLifecycle } from "../../src/lifecycle/state.ts";
import type { ChannelSender, SendOrder } from "../../src/outbox/executor.ts";
import type { NativeProposalRecord } from "../../src/outbox/propose.ts";
import type {
	ChannelHooks,
	PreclaimObservation,
	PreclaimTarget,
} from "../../src/outbox/scheduler-ports.ts";
import type { SendTicketStorage } from "../../src/outbox/ticket-storage.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { Fixture } from "../identity/challenges-fixture.ts";
import type { ApprovedItem, Kind } from "../outbox/claim-fixture.ts";
import type { Channel, PortFixture } from "../outbox/claim-port-fixture.ts";
import type { Candidate } from "../outbox/propose-fixture.ts";
import type { FakeClock as ManualClock } from "../outbox/scheduler-fixture.ts";
import type { ApprovedPlugins } from "../plugins/activation/approved-plugins.ts";

requireLoopbackNetworkGuard();
const { itemRow } = await import("../outbox/claim-fixture.ts");
const { approved, attemptOf, claimItem, credential, credentialOf, portFixture } = await import(
	"../outbox/claim-port-fixture.ts"
);
const { FakeClock, observe, settle } = await import("../outbox/scheduler-fixture.ts");
const { gmailReceipt } = await import("../outbox/settle-fixture.ts");
const { approvedPlugins, PLUGIN_NAMESPACES } = await import(
	"../plugins/activation/approved-plugins.ts"
);
const { nativeBinding } = await import("../store/helpers.ts");
const { captureNativeOutboxFooterPolicy } = await import("../../src/api/device/outbox-context.ts");
const { AuditChain } = await import("../../src/audit/chain.ts");
const { DeviceRegistry } = await import("../../src/identity/devices.ts");
const { HubIdentity } = await import("../../src/identity/hub-key.ts");
const { PinService } = await import("../../src/identity/pin.ts");
const { createHubLifecycle } = await import("../../src/lifecycle/state.ts");
const { createSendPath } = await import("../../src/lifecycle/send-path.ts");
const { SendTicketLedger } = await import("../../src/outbox/tickets.ts");
const { openEncrypted } = await import("../../src/store/open.ts");
const { HubStore } = await import("../../src/store/store.ts");
const { renderLocalWallTime } = await import("@draftyak/protocol/schedule");

export const SECOND = 1_000;
export const MINUTE = 60_000;

/** The request that an attempt's ticket was issued for. */
function ticketed(attempts: SendTicketStorage, attemptId: string): TicketedRequest {
	return attempts.read((db) => {
		const row = attempts.find(db, "id", attemptId);
		if (!row) throw new Error("DYTEST attempt missing");
		const { ticket, headers } = attempts.payload(row),
			{ instanceId, method, url, contentType } = ticket;
		return { ticket, instanceId, method, url, contentType, headers, body: row.body };
	});
}

/** What Slack answers to a message that it has taken. */
const posted = () => ({
	status: 200,
	headers: [["content-type", "application/json"]] as const,
	body: Buffer.from('{"ok":true,"channel":"C0DYTEST01","ts":"1800000000.000100"}'),
});

/** A provider that notes each request, and an account check that finds what the test wants. */
export class FakeChannel implements ChannelSender {
	/** Every request that has left: the outbox id of its item, and what it carried. */
	readonly sent: { readonly id: string; readonly body: Buffer }[] = [];
	/** Those that the hub cut before their answer. */
	readonly cut: string[] = [];
	readonly reads: PreclaimTarget[] = [];
	readonly hooks: ChannelHooks;
	/** The answer to a request. Undefined leaves it open until respond() or until the hub cuts it. */
	answer: "SENT" | undefined = "SENT";
	#waiting: (() => void) | undefined;
	/** What the check right before a send finds. */
	found: Pick<PreclaimObservation, "facts" | "newestInbound"> = {
		facts: "unchanged",
		newestInbound: null,
	};
	closed = 0;
	readonly #parts: SendChannelParts;

	constructor(parts: SendChannelParts) {
		this.#parts = parts;
		this.hooks = { preclaim: async (target) => this.#read(target) };
	}
	#read(target: PreclaimTarget): PreclaimObservation {
		this.reads.push(target);
		const { clock } = this.#parts,
			wall = clock.wallMs(),
			mono = clock.monotonicMs(),
			times = { requestWall: wall, requestMono: mono, responseWall: wall, responseMono: mono };
		return {
			date: observe(wall, times, target.readId, target.accountId),
			complete: true,
			...this.found,
		};
	}
	async send(attemptId: string, order: SendOrder, signal: AbortSignal): Promise<void> {
		const { attempts, ledger } = this.#parts,
			request = ticketed(attempts, attemptId),
			{ dispatch, credential } = ledger.beginDispatch(ledger.redeem(request, order.within)),
			id = attempts.read((db) => attempts.find(db, "id", attemptId))?.outbox_id ?? "";
		this.sent.push({ id, body: Buffer.from(request.body) });
		// Before the wait, so that an answer after the item's window can still be stored.
		ledger.prepareDispatchWrite(dispatch);
		if (!this.answer)
			await new Promise<void>((resolve) => {
				this.#waiting = resolve;
				signal.addEventListener("abort", () => resolve(), { once: true });
			});
		if (signal.aborted) this.cut.push(id);
		else if (credential.binding.kind === "gmail-oauth")
			ledger.completeGmailSend(dispatch, gmailReceipt());
		else ledger.completeSlackSend(dispatch, posted());
	}
	get requests(): string[] {
		return this.sent.map(({ id }) => id);
	}
	/** Answers the request that is open. */
	respond(): void {
		this.#waiting?.();
	}
	close(): void {
		this.closed++;
	}
}

export type StartOptions = Partial<SendPathOptions> & {
	/** An empty registry, as long as no channel can send. */
	readonly empty?: boolean;
	readonly email?: (parts: SendChannelParts) => SendChannel;
	/** Makes another channel out of the usual one. */
	readonly change?: (channel: SendChannel, parts: SendChannelParts) => SendChannel;
	/** What the lifecycle does last. */
	readonly closed?: () => void;
};
/** One run of the hub on the store: its lifecycle, its send path and what the app is told. */
export interface Run {
	readonly lifecycle: HubLifecycle;
	readonly path: SendPath;
	readonly chat: FakeChannel | undefined;
	readonly frames: (number | null)[];
	readonly errors: string[];
}
export class SendHub {
	readonly f: Fixture;
	readonly clock: ManualClock;
	/** The plugins of the accounts. Each is switched on with the first item of its channel. */
	readonly plugins: ApprovedPlugins;
	/** What the policy extension of the hub answers. */
	policy: () => unknown = () => ({ kind: "require", approvals: 1, roles: [] });
	readonly #port: PortFixture;
	readonly #reopened: (() => void)[] = [];

	private constructor(port: PortFixture, plugins: ApprovedPlugins) {
		const { f } = port,
			clock = new FakeClock(f.time.wall, f.time.mono);
		// The store's own services and the send path share one time.
		Object.defineProperties(f.time, {
			wall: {
				get: () => clock.wall,
				set: (wall: number) => {
					clock.wall = wall;
				},
			},
			mono: {
				get: () => clock.mono,
				set: (mono: number) => {
					clock.mono = mono;
				},
			},
		});
		this.f = f;
		this.clock = clock;
		this.plugins = plugins;
		this.#port = port;
	}
	static async open(): Promise<SendHub> {
		const port = await portFixture(PLUGIN_NAMESPACES),
			{ store, audit, registry: devices } = port.f.native;
		return new SendHub(port, await approvedPlugins({ store, audit, devices }));
	}
	/** An approved message of a connected account of its own, before it is due. */
	async approve(
		kind: Kind,
		{ laterMs = 0, channel = "chat" }: { readonly laterMs?: number; channel?: Channel } = {},
	): Promise<ApprovedItem> {
		const { wall, mono } = this.clock,
			pluginInstanceId = await this.plugins.switchOn(channel),
			item = await approved(this.#port, kind, channel, {
				account: (account) => ({ ...account, pluginInstanceId }),
				prepare: ({ input }) => {
					const { schedule } = input.snapshot;
					if (schedule.kind === "at") {
						const notBefore = schedule.notBefore + laterMs;
						Object.assign(schedule, {
							notBefore,
							localWallTime: renderLocalWallTime(notBefore, schedule.zone),
						});
					}
					return input;
				},
			});
		// The helper has moved the clock to the item's start.
		Object.assign(this.clock, { wall, mono });
		return item;
	}
	/** A message of a connected account that waits for its approval, by default for a day. */
	async propose(channel: Channel, expiresAt?: number): Promise<Candidate> {
		const pluginInstanceId = await this.plugins.switchOn(channel),
			item = this.f.candidate({
				channel,
				account: (account) => ({ ...account, pluginInstanceId }),
				...(expiresAt !== undefined && { expiresAt }),
			}),
			{ snapshot } = item.input;
		if (snapshot.kind === "chat") Object.assign(snapshot.chat, { channelId: "C0DYTEST01" });
		this.f.target.propose(this.f.device.peer, item.input);
		this.f.native.store.write((tx) =>
			this.#port.options.vault.createInTransaction(tx, credentialOf(item), credential(channel)),
		);
		return item;
	}
	/** Gives the hub another footer, as its next start reads it from the policy. */
	setFooter(footer: string): void {
		Object.assign(this.f.footerPolicy, captureNativeOutboxFooterPolicy({ footer }));
	}
	/** Claims the item when it is due and leaves its attempt at this step, as a crash would. */
	async leave(item: ApprovedItem, step: "ISSUED" | "REDEEMED" | "SENDING"): Promise<void> {
		const { native, clock } = this.f,
			{ vault, attempts } = this.#port.options,
			ledger = new SendTicketLedger(native.store, native.audit, vault, native.key, clock);
		this.clock.advance(item.notBefore - this.clock.wall);
		const claimed = await claimItem(this.#port, item),
			id = attemptOf(this.#port, item.id)?.id;
		if (claimed.kind !== "claimed" || !id) throw new Error("DYTEST claim refused");
		if (step === "ISSUED") return;
		const redeemed = ledger.redeem(ticketed(attempts, id));
		if (step === "SENDING") ledger.beginDispatch(redeemed);
	}
	/** The same hub as its next process opens it, which remembers nothing of the first one. */
	async reopen(): Promise<SendPathOptions["session"]> {
		const { filename, key } = this.f.native,
			secret = key.derive("audit"),
			audit = new AuditChain(secret);
		secret.fill(0);
		const store = new HubStore({
				filename,
				nativeBinding,
				masterKey: key,
				migrations: {
					faults: fileURLToPath(new URL("../identity/fixtures/challenge-faults/", import.meta.url)),
				},
			}),
			identity = await HubIdentity.loadOrCreate(store, key),
			pins = new PinService(store, audit),
			devices = new DeviceRegistry(store, audit, pins, { identity });
		this.#reopened.push(() => {
			devices.lock();
			pins.lock();
			identity.lock();
			store.close();
			audit.destroy();
		});
		return this.#session({ store, audit, identity, devices });
	}
	#session(parts: Pick<HubSession, "store" | "audit" | "identity" | "devices">) {
		return {
			...parts,
			extensions: {
				evaluateSendPolicy: async () => this.policy(),
			} as unknown as HubSession["extensions"],
		};
	}
	/** Runs statements on a connection of its own, as damage from outside the hub does. */
	alter(sql: string): void {
		const { filename, key } = this.f.native,
			db = openEncrypted({ filename, nativeBinding }, key);
		try {
			db.exec(sql);
		} finally {
			db.close();
		}
	}
	/** Unlocks the hub and starts sending. */
	async start(options: StartOptions = {}): Promise<Run> {
		const { native, providers } = this.f,
			{ empty, email, change = (channel) => channel, closed = () => {}, ...changes } = options,
			lifecycle = createHubLifecycle({ clock: this.clock }),
			frames: (number | null)[] = [],
			errors: string[] = [];
		let chat: FakeChannel | undefined;
		await lifecycle.unlock(async () => ({ close: closed }));
		const path = createSendPath({
			session: this.#session({
				store: native.store,
				audit: native.audit,
				identity: native.identity,
				devices: native.registry,
			}),
			masterKey: native.key,
			lifecycle,
			clock: this.clock,
			...(providers && { providers }),
			channels: empty
				? {}
				: {
						...(email && { email }),
						chat(parts) {
							const channel = new FakeChannel(parts),
								{ hooks } = channel;
							chat = channel;
							return change({ sender: channel, hooks, close: () => channel.close() }, parts);
						},
					},
			keepAwake: async (untilMs) => void frames.push(untilMs),
			onError: (code) => errors.push(code),
			...changes,
		});
		await settle();
		return { lifecycle, path, chat, frames, errors };
	}
	/** Lets time pass in short steps, so that every wait on the way ends at its own moment. */
	async pass(ms: number, stepMs: number = SECOND): Promise<void> {
		for (let left = ms; left > 0; left -= stepMs) {
			this.clock.advance(Math.min(left, stepMs));
			await settle();
		}
	}
	state({ id }: Pick<ApprovedItem, "id">): { state: unknown; reason: unknown } {
		const row = itemRow(this.f, id);
		return { state: row.state, reason: JSON.parse(String(row.payload)).stateReason };
	}
	stored(id: string): NativeProposalRecord {
		const { target } = this.f,
			record = target.write((tx) => target.get(tx, id));
		if (!record) throw new Error("DYTEST item missing");
		return record;
	}
	attempts(): { outboxId: string; state: string }[] {
		return this.f.native.store.read((db) =>
			db.all("SELECT outbox_id AS outboxId,state FROM main.native_send_attempts ORDER BY id"),
		);
	}
	async close(): Promise<void> {
		for (const end of this.#reopened.splice(0)) end();
		await this.plugins.close();
		await this.#port.close();
	}
}
