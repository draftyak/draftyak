import { afterEach, describe, expect, it } from "vitest";
import { expireNativeOutboxMissed } from "../../src/outbox/propose.ts";
import { readExpiryCandidatePage } from "../../src/outbox/scheduler-expiry-candidates.ts";
import { SchedulerLoop } from "../../src/outbox/scheduler-loop.ts";
import { checkClaimWindow, HOLD_RETRY_MS } from "../../src/outbox/scheduler-rules.ts";
import type { ExpiryFixture } from "../outbox/scheduler-expiry-fixture.ts";
import {
	advanceTo,
	attempts,
	claimPort,
	claimRequest,
	desktopFixture,
	sendAudits,
	stored,
} from "./scheduling-fixture.ts";

const open: ExpiryFixture[] = [];

afterEach(async () => {
	for (const fixture of open.splice(0)) await fixture.close();
});

async function setup(): Promise<ExpiryFixture> {
	const fixture = await desktopFixture();
	open.push(fixture);
	return fixture;
}

const signal = () => new AbortController().signal;

/** What a running hub does on each tick: miss what is too late, then claim what is due. */
async function tick(f: ExpiryFixture, ids: readonly string[]) {
	let missed = 0;
	let after: string | null = null;
	do {
		const page = readExpiryCandidatePage(f.target, after);
		for (const id of page.ids) if (expireNativeOutboxMissed(f.target, id)) missed++;
		after = page.nextCursor;
	} while (after !== null);
	const claims = [];
	for (const id of ids) {
		if (f.read(id)?.state !== "SCHEDULED") continue;
		const request = claimRequest(f, id);
		const now = f.base.time.wall;
		if (checkClaimWindow(request.window, now, now).ok)
			claims.push(await claimPort(f).claim(request, signal()));
	}
	return { missed, claims };
}

describe("a send whose window passed", () => {
	it.each(["asleep", "stopped"])("needs a new approval after the hub was %s", async (how) => {
		const f = await setup();
		const item = await f.approve("at");
		const request = claimRequest(f, item.id);
		advanceTo(f, request.window.deliverBy + 1);
		if (how === "stopped") await f.reopen();

		// The stored window refuses the claim even before the item is marked missed.
		await expect(claimPort(f).claim(request, signal())).resolves.toEqual({
			kind: "refused",
			reason: "window",
		});
		expect(await tick(f, [item.id])).toEqual({ missed: 1, claims: [] });
		expect(f.read(item.id)).toMatchObject({ state: "NEEDS_REAPPROVAL", stateReason: "missed" });
		expect(f.revisions.current(item.binding).lockId).toBeNull();

		const settled = stored(f);
		expect(await tick(f, [item.id])).toEqual({ missed: 0, claims: [] });
		const refused = { kind: "refused", reason: "state" };
		await expect(claimPort(f).claim(request, signal())).resolves.toEqual(refused);
		// Nor does a clock set back into the window bring the approval back.
		f.base.time.wall = request.window.notBefore + 1_000;
		await expect(claimPort(f).claim(request, signal())).resolves.toEqual(refused);
		expect(stored(f)).toEqual(settled);
		expect(attempts(f, item.id)).toEqual([]);
		expect(sendAudits(f)).toBe(0);
	});

	it("is claimable only while the window is open", async () => {
		const f = await setup();
		const last = await f.approve("at");
		const late = await f.approve("at");
		const { window } = claimRequest(f, last.id);
		advanceTo(f, window.notBefore - 1);
		expect(await tick(f, [last.id])).toEqual({ missed: 0, claims: [] });
		advanceTo(f, window.deliverBy - 1);
		const { missed, claims } = await tick(f, [last.id]);
		expect(missed).toBe(0);
		expect(claims.map(({ kind }) => kind)).toEqual(["claimed"]);
		advanceTo(f, claimRequest(f, late.id).window.deliverBy + 1);
		expect(await tick(f, [last.id, late.id])).toEqual({ missed: 1, claims: [] });
		expect(attempts(f, last.id)).toEqual(["ISSUED"]);
		expect(f.read(last.id)?.state).toBe("SENDING");
		expect(attempts(f, late.id)).toEqual([]);
	});

	it("is handled by the first tick when the scheduler starts again", async () => {
		const f = await setup();
		const item = await f.approve("at");
		advanceTo(f, claimRequest(f, item.id).window.deliverBy + 6 * 3_600_000);
		const seen: { reason: string; missed: number; claims: number }[] = [];
		const { promise: first, resolve: ticked } = Promise.withResolvers<void>();
		const loop = new SchedulerLoop({
			clock: f.base.clock,
			gate: { state: () => "running" },
			tick: async ({ reason }) => {
				const { missed, claims } = await tick(f, [item.id]);
				seen.push({ reason, missed, claims: claims.length });
				ticked();
				return HOLD_RETRY_MS;
			},
		});
		try {
			loop.start();
			await first;
		} finally {
			await loop.stop();
		}
		expect(seen).toEqual([{ reason: "start", missed: 1, claims: 0 }]);
		expect(f.read(item.id)?.stateReason).toBe("missed");
		expect(attempts(f, item.id)).toEqual([]);
	});

	it("keeps whichever of missed and cancelled came first", async () => {
		const f = await setup();
		const { base, target } = f;
		const missed = await f.approve("at");
		const cancelled = await f.approve("at");
		advanceTo(f, claimRequest(f, cancelled.id).window.deliverBy + 1);
		expect(expireNativeOutboxMissed(target, missed.id)).toBe(true);
		expect(target.cancel(base.device.peer, cancelled.id)?.cancelled).toBe(true);
		const before = stored(f);
		expect(target.cancel(base.device.peer, missed.id)).toMatchObject({
			cancelled: false,
			record: { state: "NEEDS_REAPPROVAL", stateReason: "missed" },
		});
		expect(expireNativeOutboxMissed(target, cancelled.id)).toBe(false);
		expect(stored(f)).toEqual(before);
	});
});
