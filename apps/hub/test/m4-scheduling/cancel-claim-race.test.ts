import { setImmediate as turn } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProposalError } from "../../src/outbox/propose.ts";
import { withFault } from "../outbox/claim-fixture.ts";
import type { ExpiryFixture } from "../outbox/scheduler-expiry-fixture.ts";
import {
	advanceTo,
	attempts,
	claimPort,
	claimRequest,
	desktopFixture,
	type SchedulingFixture,
	schedulingFixture,
	sendAudits,
	stored,
} from "./scheduling-fixture.ts";

const signal = () => new AbortController().signal;
const lost = { kind: "refused", reason: "state" };

/** An approved item, its claim request, and the clock inside the approved window. */
async function due(f: ExpiryFixture, kind: "now" | "at" = "at") {
	const item = await f.approve(kind);
	const request = claimRequest(f, item.id);
	advanceTo(f, Math.max(f.base.time.wall, request.window.notBefore + 1_000));
	return { item, request };
}

describe("a cancellation racing a claim", () => {
	let f: SchedulingFixture;

	beforeAll(async () => {
		f = await schedulingFixture();
	}, 120_000);

	afterAll(() => f?.close());

	it.each(["now", "at"] as const)(
		"claims nothing of an item for %s when the cancellation comes first",
		async (kind) => {
			const { base, target, revisions } = f.expiry;
			const { item, request } = await due(f.expiry, kind);
			expect(target.cancel(base.device.peer, item.id)?.cancelled).toBe(true);
			const before = stored(f.expiry);
			await expect(claimPort(f.expiry).claim(request, signal())).resolves.toEqual(lost);
			expect(stored(f.expiry)).toEqual(before);
			expect(attempts(f.expiry, item.id)).toEqual([]);
			expect(revisions.current(item.binding).lockId).toBeNull();
		},
	);

	it.each(["now", "at"] as const)(
		"reports the send of an item for %s as started when the claim comes first",
		async (kind) => {
			const { base, target, revisions } = f.expiry;
			const { item, request } = await due(f.expiry, kind);
			await expect(claimPort(f.expiry).claim(request, signal())).resolves.toMatchObject({
				kind: "claimed",
				attempt: { outboxId: item.id, state: "ISSUED" },
			});
			const before = stored(f.expiry);
			for (const peer of [base.device.peer, f.cli.peer])
				expect(target.cancel(peer, item.id)).toMatchObject({
					cancelled: false,
					record: { id: item.id, state: "SENDING" },
				});
			expect(stored(f.expiry)).toEqual(before);
			expect(attempts(f.expiry, item.id)).toEqual(["ISSUED"]);
			expect(revisions.current(item.binding).lockId).not.toBeNull();
		},
	);

	it("wins against a claim that waits for the send policy", async () => {
		const { base, target } = f.expiry;
		const { item, request } = await due(f.expiry);
		const [asked, answered] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const read = () => {
			asked.resolve();
			return answered.promise;
		};
		const claim = claimPort(f.expiry, { read }).claim(request, signal());
		await asked.promise;
		expect(target.cancel(f.cli.peer, item.id)?.cancelled).toBe(true);
		const before = stored(f.expiry);
		answered.resolve();
		await expect(claim).resolves.toEqual(lost);
		expect(stored(f.expiry)).toEqual(before);
		expect(target.cancel(base.device.peer, item.id)?.cancelled).toBe(false);
	});

	it("gives every item exactly one winner across interleavings", async () => {
		const { base, target } = f.expiry;
		const items = [];
		for (let index = 0; index < 8; index++) items.push(await f.expiry.approve("at"));
		const requests = items.map(({ id }) => claimRequest(f.expiry, id));
		advanceTo(f.expiry, Math.max(...requests.map(({ window }) => window.notBefore)) + 1_000);
		const turns = async (count: number) => {
			for (let passed = 0; passed < count; passed++) await turn();
		};
		const outcomes = await Promise.all(
			requests.map(async (request, index) => {
				const peer = index % 2 === 0 ? base.device.peer : f.cli.peer;
				const asked = Promise.withResolvers<void>();
				const read = () => {
					asked.resolve();
					return turns(4);
				};
				const cancelled = async () => {
					await asked.promise;
					await turns(index);
					return target.cancel(peer, request.outboxId);
				};
				const [claim, cancel] = await Promise.all([
					claimPort(f.expiry, { read }).claim(request, signal()),
					cancelled(),
				]);
				return { id: request.outboxId, claimed: claim.kind === "claimed", cancel };
			}),
		);
		for (const { id, claimed, cancel } of outcomes) {
			expect(cancel?.cancelled).toBe(!claimed);
			expect(attempts(f.expiry, id)).toEqual(claimed ? ["ISSUED"] : []);
			expect(f.expiry.read(id)?.state).toBe(claimed ? "SENDING" : "CANCELLED");
		}
		expect(new Set(outcomes.map(({ claimed }) => claimed)).size).toBe(2);
	});

	it("lets only one of the desktop and the CLI do the cancelling", async () => {
		const { base, target } = f.expiry;
		const { item } = await due(f.expiry);
		const results = await Promise.all(
			[base.device.peer, f.cli.peer].map(async (peer) => {
				await Promise.resolve();
				return target.cancel(peer, item.id);
			}),
		);
		expect(results.map((result) => result?.cancelled)).toEqual([true, false]);
		expect(results[1]?.record).toEqual(results[0]?.record);
	});

	it("can still cancel after a claim fails halfway", async () => {
		const { base, target } = f.expiry;
		const { item, request } = await due(f.expiry);
		const before = stored(f.expiry);
		const crashing = claimPort(f.expiry, {
			holding: () => {
				throw new Error("DYTEST claim stopped");
			},
		});
		await expect(crashing.claim(request, signal())).resolves.toEqual(lost);
		expect(stored(f.expiry)).toEqual(before);
		expect(target.cancel(base.device.peer, item.id)?.cancelled).toBe(true);
		expect(attempts(f.expiry, item.id)).toEqual([]);
	});

	it("refuses to cancel in the middle of a claim's own transaction", async () => {
		const { base, target } = f.expiry;
		const { item, request } = await due(f.expiry);
		let inner: unknown;
		const reentrant = claimPort(f.expiry, {
			holding: () => {
				try {
					inner = target.cancel(base.device.peer, item.id);
				} catch (error) {
					inner = error;
				}
			},
		});
		await expect(reentrant.claim(request, signal())).resolves.toMatchObject({ kind: "claimed" });
		expect(inner).toBeInstanceOf(Error);
		expect(attempts(f.expiry, item.id)).toEqual(["ISSUED"]);
		expect(target.cancel(base.device.peer, item.id)).toMatchObject({
			cancelled: false,
			record: { state: "SENDING" },
		});
	});
});

describe("a cancellation across failures and restarts", () => {
	it("leaves the item ready to send when any of its steps fails", async () => {
		const f = await desktopFixture();
		try {
			const { base, target, revisions } = f;
			const { item, request } = await due(f);
			const lock = revisions.current(item.binding).lockId;
			const before = stored(f);
			for (const [table, event, action] of [
				["audit_events", "INSERT", "approval.lapsed"],
				["approvals", "UPDATE"],
				["audit_events", "INSERT", "draft.freeze_released"],
				["native_draft_locks", "UPDATE"],
				["audit_events", "INSERT", "draft.unlocked"],
				["native_drafts", "UPDATE"],
				["audit_events", "INSERT", "outbox.cancelled"],
				["outbox", "UPDATE"],
				["events", "INSERT"],
			] as const)
				withFault(
					base,
					`${event} ON ${table}${action ? ` WHEN NEW.action='${action}'` : ""}`,
					() => {
						expect(() => target.cancel(base.device.peer, item.id), table).toThrow(ProposalError);
						expect(stored(f), table).toEqual(before);
					},
				);
			expect(revisions.current(item.binding).lockId).toBe(lock);
			await expect(claimPort(f).claim(request, signal())).resolves.toMatchObject({
				kind: "claimed",
			});
			expect(target.cancel(base.device.peer, item.id)?.cancelled).toBe(false);
		} finally {
			await f.close();
		}
	});

	it("still refuses the claim after the hub restarts", async () => {
		const f = await desktopFixture();
		try {
			const { item, request } = await due(f);
			f.target.cancel(f.base.device.peer, item.id);
			await f.reopen();
			await expect(claimPort(f).claim(request, signal())).resolves.toEqual(lost);
			expect(f.read(item.id)?.state).toBe("CANCELLED");
			expect(attempts(f, item.id)).toEqual([]);
			expect(sendAudits(f)).toBe(0);
		} finally {
			await f.close();
		}
	});
});
