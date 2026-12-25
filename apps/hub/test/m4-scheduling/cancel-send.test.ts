import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NativeDevicePeer } from "../../src/authz/native-peer.ts";
import type { NativeOutboxCancellation } from "../../src/outbox/propose.ts";
import { MINUTE, type Run, SECOND, SendHub } from "../lifecycle/send-path-fixture.ts";
import { type ApprovedItem, approvalRows } from "../outbox/claim-fixture.ts";
import { commandLine } from "./scheduling-fixture.ts";

/** Where a cancellation meets a send that the running hub is taking out. */
const EARLY = ["before its time", "while it is held", "at the last read", "at the policy"] as const;
const LATE = ["before its request", "during its request", "after its answer"] as const;
type Step = (typeof EARLY)[number] | (typeof LATE)[number];

let hub: SendHub;
let peers: Readonly<Record<"desktop" | "command line", NativeDevicePeer>>;
beforeEach(async () => {
	hub = await SendHub.open();
	peers = { desktop: hub.f.device.peer, "command line": (await commandLine(hub.f.native)).peer };
});
afterEach(() => hub.close());

const until = (moment: number): number => moment - hub.clock.wall;
const status = ({ binding }: ApprovedItem, value: "active" | "paused") =>
	hub.f.replaceAccount(binding.accountId, (account) => ({ ...account, status: value }));

/** Lets the hub run until the item's window is over, and cancels the item at this step. */
async function cancelAt(step: Step, item: ApprovedItem, peer: NativeDevicePeer) {
	const answers: (NativeOutboxCancellation | undefined)[] = [];
	const at = (now: Step): void => {
		if (now === step && answers.length === 0) answers.push(hub.f.target.cancel(peer, item.id));
	};
	const { policy } = hub;
	hub.policy = () => {
		at("at the policy");
		return policy();
	};
	const run = await hub.start({
		change: ({ sender, hooks, ...rest }) => ({
			...rest,
			hooks: {
				async preclaim(...asked) {
					const found = await hooks.preclaim(...asked);
					at("at the last read");
					return found;
				},
			},
			sender: {
				async send(...order) {
					at("before its request");
					await sender.send(...order);
				},
			},
		}),
	});
	if (run.chat && step === "during its request") run.chat.answer = undefined;
	await hub.pass(until(item.notBefore) - SECOND);
	at("before its time");
	if (step === "while it is held") status(item, "paused");
	await hub.pass(MINUTE);
	if (step === "while it is held") {
		expect(run.path.holds()).toMatchObject([{ accountId: item.binding.accountId }]);
		at(step);
		status(item, "active");
	}
	at("during its request");
	run.chat?.respond();
	at("after its answer");
	await hub.pass(until(item.deliverBy) + MINUTE, 15 * SECOND);
	expect(answers).toHaveLength(1);
	expect(run.errors).toEqual([]);
	return { run, answer: answers[0] };
}
/** The item's approvals that a claim could still spend. */
const usable = ({ id }: ApprovedItem) =>
	approvalRows(hub.f, id).filter((row) => row.consumed_at === null && row.voided_at === null);
const sent = ({ chat }: Run) => chat?.requests;

describe.each(["desktop", "command line"] as const)("a send cancelled from the %s", (from) => {
	it.each(EARLY)("never leaves the hub: %s", async (step) => {
		const item = await hub.approve("at");
		const { run, answer } = await cancelAt(step, item, peers[from]);
		expect(answer).toMatchObject({ cancelled: true, record: { state: "CANCELLED" } });
		expect(sent(run)).toEqual([]);
		expect(hub.attempts()).toEqual([]);
		expect(hub.state(item)).toEqual({ state: "CANCELLED", reason: null });
		expect(usable(item)).toEqual([]);
		expect(hub.f.revisions.current(item.binding).lockId).toBeNull();
		// Nor does the next run of the hub know of anything to send.
		await run.lifecycle.stop("shutdown");
		const next = await hub.start();
		await hub.pass(MINUTE);
		expect(sent(next)).toEqual([]);
		expect(hub.f.target.cancel(peers[from], item.id)).toEqual({
			cancelled: false,
			record: answer?.record,
		});
	});

	it.each(LATE)("is told that it came too late: %s", async (step) => {
		const item = await hub.approve("at");
		const { run, answer } = await cancelAt(step, item, peers[from]);
		const state = step === "after its answer" ? "SENT" : "SENDING";
		expect(answer).toMatchObject({ cancelled: false, record: { id: item.id, state } });
		expect(sent(run)).toEqual([item.id]);
		expect(hub.attempts()).toEqual([{ outboxId: item.id, state: "SENT" }]);
		expect(hub.state(item)).toEqual({ state: "SENT", reason: null });
		expect(usable(item)).toEqual([]);
	});
});

describe("a hub that stops between a cancellation and a claim", () => {
	it("sends nothing in its next run when only the cancellation was stored", async () => {
		const [cancelled, other] = [await hub.approve("at"), await hub.approve("at")];
		await hub.pass(until(cancelled.notBefore));
		expect(hub.f.target.cancel(peers.desktop, cancelled.id)?.cancelled).toBe(true);
		const run = await hub.start({ session: await hub.reopen() });
		await hub.pass(until(cancelled.deliverBy) + MINUTE, 15 * SECOND);
		expect(sent(run)).toEqual([other.id]);
		expect(hub.attempts()).toEqual([{ outboxId: other.id, state: "SENT" }]);
		expect(hub.state(cancelled).state).toBe("CANCELLED");
		expect(usable(cancelled)).toEqual([]);
	});

	it("takes no cancellation back when only the claim was stored", async () => {
		const item = await hub.approve("at");
		await hub.leave(item, "ISSUED");
		expect(hub.f.target.cancel(peers.desktop, item.id)).toMatchObject({
			cancelled: false,
			record: { state: "SENDING" },
		});
		const run = await hub.start({ session: await hub.reopen() });
		await hub.pass(MINUTE);
		expect(sent(run)).toEqual([]);
		const ended = { state: "NEEDS_REAPPROVAL", reason: "policy" };
		expect(hub.state(item)).toEqual(ended);
		expect(hub.f.target.cancel(peers["command line"], item.id)).toMatchObject({
			cancelled: false,
			record: { state: ended.state, stateReason: ended.reason },
		});
		expect(usable(item)).toEqual([]);
	});
});
