import type { ApiClient, ApiScheduledSend, ApiScheduledSendPage } from "@draftyak/client";
import type { OutboxState, StateReason } from "@draftyak/protocol/entities/outbox";
import type { Schedule, ScheduleAt } from "@draftyak/protocol/snapshot";
import { createPresentationStore } from "./presentation-store.ts";

export type ScheduledSendsPort = Pick<ApiClient, "pageScheduledSends" | "cancelOutboxItem">;

export interface SendApprovalRequest {
	readonly draftId: string;
	readonly accountId: string;
	/** The revision that the earlier send had frozen. A newer one has to be reviewed first. */
	readonly rev: number;
	readonly schedule: Schedule;
}

/**
 * The host freezes the open draft as a new proposal, opens its approval and resolves once that is
 * open. It never approves, and it refuses a time that is no longer allowed.
 */
export interface SendApprovalPort {
	requestApproval(
		request: SendApprovalRequest,
		options: { readonly signal: AbortSignal },
	): Promise<void>;
}

export interface ScheduledSends {
	readonly sends: readonly ApiScheduledSend[];
	readonly scheduling: Readonly<ApiScheduledSendPage["scheduling"]>;
	readonly holdsKnown: boolean;
	/** False when the hub has more sends than one list reads. */
	readonly complete: boolean;
}

export type ScheduledIntent = "cancel" | "reschedule" | "send_now";
export type ScheduledActionStatus =
	| "cancelling"
	| "requesting"
	| "cancelled"
	| "approval_requested"
	/** Another send of the same draft is listed now, so this report no longer describes the draft. */
	| "scheduled_again"
	/** The hub can't rule out that the message went out, and the owner hasn't been told yet. */
	| "may_have_gone_out"
	| "too_late"
	| "missing"
	/** Nobody knows yet whether the send was cancelled, so it may still go out. */
	| "unconfirmed"
	/** The earlier send can't go out any more, but no new approval was opened. */
	| "approval_failed";

export interface ScheduledAction {
	readonly intent: ScheduledIntent;
	readonly send: ApiScheduledSend;
	readonly schedule: Schedule | null;
	readonly status: ScheduledActionStatus;
	readonly state: OutboxState | null;
}

export interface ScheduledSendsSnapshot {
	/** The last complete answer. It stays visible while a newer one is read. */
	readonly list: ScheduledSends | null;
	readonly reading: "idle" | "running" | "current" | "failed";
	readonly action: ScheduledAction | null;
}

export interface ScheduledSendsController {
	getSnapshot(): ScheduledSendsSnapshot;
	subscribe(notify: () => void): () => void;
	load(): Promise<void>;
	/** For live updates: resolves only with a list that was read after this call. */
	refetch(signal: AbortSignal): Promise<void>;
	cancel(outboxId: string): Promise<void>;
	reschedule(outboxId: string, schedule: ScheduleAt): Promise<void>;
	sendNow(outboxId: string): Promise<void>;
	/** Repeats an action that ended as "unconfirmed" or "approval_failed". */
	retry(): Promise<void>;
	dismiss(): void;
	close(): Promise<void>;
}

interface Withdrawal {
	readonly status: "cancelled" | "may_have_gone_out" | "too_late" | "missing" | "unconfirmed";
	readonly state: OutboxState | null;
	/** The send was already cancelled before this request, so its draft may be scheduled again. */
	readonly earlier: boolean;
}

const PAGE_LIMIT = 40;
const NOW: Schedule = Object.freeze({ kind: "now" });

function isMissing(error: unknown): boolean {
	try {
		return Object.getOwnPropertyDescriptor(Object(error), "code")?.value === "NOT_FOUND";
	} catch {
		return false;
	}
}

/** After an older backup or an unfinished look-up nobody knows whether the service took the message. */
export function mayHaveGoneOut(state: OutboxState, reason: StateReason | null): boolean {
	return state === "NEEDS_REAPPROVAL" && (reason === "restored" || reason === "not_found");
}

/** Only the hub's answer settles whether a send can still go out; an error settles nothing. */
async function withdraw(
	client: ScheduledSendsPort,
	outboxId: string,
	warned: boolean,
	signal: AbortSignal,
): Promise<Withdrawal> {
	try {
		const { outcome, state, stateReason } = await client.cancelOutboxItem(outboxId, { signal });
		const earlier = outcome === "unchanged" && state === "CANCELLED";
		if (!warned && mayHaveGoneOut(state, stateReason))
			return { status: "may_have_gone_out", state, earlier };
		const released = state === "CANCELLED" || state === "NEEDS_REAPPROVAL";
		return { status: released ? "cancelled" : "too_late", state, earlier };
	} catch (error) {
		return { status: isMissing(error) ? "missing" : "unconfirmed", state: null, earlier: false };
	}
}

function isScheduledAgain(list: ScheduledSends | null, { item }: ApiScheduledSend): boolean {
	return (
		list?.sends.some(
			({ item: other }) =>
				other.draftId === item.draftId &&
				other.id !== item.id &&
				other.state !== "NEEDS_REAPPROVAL",
		) ?? false
	);
}

async function readSends(client: ScheduledSendsPort, signal: AbortSignal): Promise<ScheduledSends> {
	const sends: ApiScheduledSend[] = [];
	let holdsKnown = true;
	let afterId: string | null = null;
	for (let count = 1; ; count += 1) {
		const page: ApiScheduledSendPage = await client.pageScheduledSends(afterId, { signal });
		sends.push(...page.sends);
		holdsKnown &&= page.holdsKnown;
		if (page.nextId === null || count === PAGE_LIMIT)
			return Object.freeze({
				sends: Object.freeze(sends),
				scheduling: Object.freeze({ ...page.scheduling }),
				holdsKnown,
				complete: page.nextId === null,
			});
		// A cursor that stands still would read the same page for ever.
		if (afterId !== null && page.nextId <= afterId) throw new Error("Scheduled sends unavailable");
		afterId = page.nextId;
	}
}

/**
 * The owner's scheduled sends. Reschedule and Send now first cancel the earlier send and then ask
 * for a new approval; without the hub's word that the earlier one is out, they stop.
 */
export function createScheduledSendsController(
	client: ScheduledSendsPort,
	approval: SendApprovalPort,
): ScheduledSendsController {
	const store = createPresentationStore<ScheduledSendsSnapshot>(
		Object.freeze({ list: null, reading: "idle", action: null }),
	);
	let reading: Promise<void> | undefined;
	let readAgain = false;
	let acting = false;

	function update(change: Partial<ScheduledSendsSnapshot>): void {
		store.publish(Object.freeze({ ...store.getSnapshot(), ...change }));
	}

	function load(): Promise<void> {
		if (reading !== undefined) {
			readAgain = true;
			return reading;
		}
		reading = store.track(async (signal) => {
			let result: { -readonly [Key in keyof ScheduledSendsSnapshot]?: ScheduledSendsSnapshot[Key] };
			do {
				readAgain = false;
				try {
					result = { list: await readSends(client, signal), reading: "current" };
				} catch {
					result = { reading: "failed" };
				}
			} while (readAgain && !signal.aborted);
			reading = undefined;
			const { action } = store.getSnapshot();
			// A report about an earlier send must not contradict the list below it.
			if (!acting && action !== null && result.list && isScheduledAgain(result.list, action.send))
				result.action = Object.freeze({ ...action, status: "scheduled_again" });
			update(result);
		});
		update({ reading: "running" });
		return reading;
	}

	function refetch(signal: AbortSignal): Promise<void> {
		return new Promise((resolve, reject) => {
			const stop = (): void => reject(new Error("Scheduled sends unavailable"));
			if (signal.aborted || store.isClosed()) {
				stop();
				return;
			}
			signal.addEventListener("abort", stop, { once: true });
			void load().then(() => {
				signal.removeEventListener("abort", stop);
				if (!store.isClosed() && store.getSnapshot().reading === "current") resolve();
				else stop();
			});
		});
	}

	function start(
		intent: ScheduledIntent,
		send: ApiScheduledSend | undefined,
		schedule: Schedule | null,
	): Promise<void> {
		if (acting || send === undefined || store.isClosed()) return Promise.resolve();
		acting = true;
		const report = (status: ScheduledActionStatus, state: OutboxState | null = null): void =>
			update({ action: Object.freeze({ intent, send, schedule, status, state }) });
		report("cancelling");
		return store.track(async (signal) => {
			const { draftId, accountId, rev, id } = send.item;
			// The list shows this warning next to the buttons that ask for a new approval.
			const warned = schedule !== null && mayHaveGoneOut(send.item.state, send.item.stateReason);
			const withdrawn = await withdraw(client, id, warned, signal);
			let status: ScheduledActionStatus = withdrawn.status;
			if (withdrawn.earlier && !signal.aborted) {
				await load();
				const { list, reading: latest } = store.getSnapshot();
				if (latest !== "current") status = "unconfirmed";
				else if (isScheduledAgain(list, send)) status = "scheduled_again";
			}
			if (status === "cancelled" && schedule !== null && !signal.aborted) {
				report("requesting");
				try {
					const request = Object.freeze({ draftId, accountId, rev, schedule });
					await approval.requestApproval(request, { signal });
					status = "approval_requested";
				} catch {
					status = "approval_failed";
				}
			}
			acting = false;
			report(status, withdrawn.state);
			await load();
		});
	}

	const listed = (outboxId: string): ApiScheduledSend | undefined =>
		store.getSnapshot().list?.sends.find(({ item }) => item.id === outboxId);

	return Object.freeze({
		getSnapshot: store.getSnapshot,
		subscribe: store.subscribe,
		load,
		refetch,
		cancel: (outboxId: string) => start("cancel", listed(outboxId), null),
		reschedule: (outboxId: string, schedule: ScheduleAt) =>
			start("reschedule", listed(outboxId), schedule),
		sendNow: (outboxId: string) => start("send_now", listed(outboxId), NOW),
		retry(): Promise<void> {
			const { action } = store.getSnapshot();
			return action?.status === "unconfirmed" || action?.status === "approval_failed"
				? start(action.intent, action.send, action.schedule)
				: Promise.resolve();
		},
		dismiss(): void {
			if (!acting) update({ action: null });
		},
		close: store.close,
	});
}
