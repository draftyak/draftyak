import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProposalError } from "../../src/outbox/propose.ts";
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

/** An approved item, its claim request, and the clock inside the approved window. */
async function due(f: ExpiryFixture) {
	const item = await f.approve("at");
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

	it("sends nothing when the cancellation comes first", async () => {
		const { base, target, revisions } = f.expiry;
		const { item, request } = await due(f.expiry);
		expect(target.cancel(base.device.peer, item.id)?.cancelled).toBe(true);
		const before = stored(f.expiry);
		await expect(claimPort(f.expiry).claim(request, signal())).resolves.toEqual({
			kind: "refused",
			reason: "state",
		});
		expect(stored(f.expiry)).toEqual(before);
		expect(attempts(f.expiry, item.id)).toEqual([]);
		expect(revisions.current(item.binding).lockId).toBeNull();
	});

	it("reports the send as started when the claim comes first", async () => {
		const { base, target, revisions } = f.expiry;
		const { item, request } = await due(f.expiry);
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
	});

	it("wins against a claim that is still reading from the provider", async () => {
		const { base, target } = f.expiry;
		const { item, request } = await due(f.expiry);
		let finish = () => {};
		const read = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const claim = claimPort(f.expiry, { read: () => read }).claim(request, signal());
		expect(target.cancel(f.cli.peer, item.id)?.cancelled).toBe(true);
		finish();
		await expect(claim).resolves.toEqual({ kind: "refused", reason: "state" });
		expect(attempts(f.expiry, item.id)).toEqual([]);
		expect(target.cancel(base.device.peer, item.id)?.cancelled).toBe(false);
	});

	it("gives every item exactly one winner across interleavings", async () => {
		const { base, target } = f.expiry;
		const items = [];
		for (let index = 0; index < 6; index++) items.push(await f.expiry.approve("at"));
		const requests = items.map(({ id }) => claimRequest(f.expiry, id));
		advanceTo(f.expiry, Math.max(...requests.map(({ window }) => window.notBefore)) + 1_000);
		const turns = async (count: number) => {
			for (let turn = 0; turn < count; turn++) await Promise.resolve();
		};
		const outcomes = await Promise.all(
			requests.map(async (request, index) => {
				const peer = index % 2 === 0 ? base.device.peer : f.cli.peer;
				const [claim, cancel] = await Promise.all([
					claimPort(f.expiry, { read: () => turns(index * 2) }).claim(request, signal()),
					turns(10 - index * 2).then(() => target.cancel(peer, request.outboxId)),
				]);
				return { id: request.outboxId, claimed: claim.kind === "claimed", cancel };
			}),
		);
		for (const { id, claimed, cancel } of outcomes) {
			expect(cancel?.cancelled).toBe(!claimed);
			expect(attempts(f.expiry, id).length).toBe(claimed ? 1 : 0);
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
		await expect(crashing.claim(request, signal())).rejects.toThrow();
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

const CANCEL_FAULT = `CREATE TABLE dytest_cancel_fault (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
) STRICT;
INSERT INTO dytest_cancel_fault(singleton,enabled) VALUES(1,0);
CREATE TRIGGER dytest_cancel_abort AFTER UPDATE ON outbox
WHEN NEW.state='CANCELLED' AND (SELECT enabled FROM dytest_cancel_fault WHERE singleton=1)=1
BEGIN
  SELECT RAISE(ABORT,'DYTEST_CANCEL_FAULT');
END;
`;

describe("a cancellation across failures and restarts", () => {
	it("leaves the item ready to send when it fails halfway", async () => {
		const directory = mkdtempSync(path.join(os.tmpdir(), "draftyak-cancel-fault-"));
		const migration = path.join(directory, "0001_cancel_fault.sql");
		writeFileSync(migration, CANCEL_FAULT, { encoding: "utf8", flag: "wx", mode: 0o600 });
		const f = await desktopFixture({ cancelfault: directory });
		try {
			const { base, target, revisions } = f;
			const { item, request } = await due(f);
			const fault = (enabled: 0 | 1) =>
				base.native.store.write((tx) =>
					tx.run("UPDATE main.dytest_cancel_fault SET enabled=? WHERE singleton=1", [enabled]),
				);
			fault(1);
			const lock = revisions.current(item.binding).lockId;
			const before = stored(f);
			expect(() => target.cancel(base.device.peer, item.id)).toThrow(ProposalError);
			expect(stored(f)).toEqual(before);
			expect(revisions.current(item.binding).lockId).toBe(lock);
			fault(0);
			await expect(claimPort(f).claim(request, signal())).resolves.toMatchObject({
				kind: "claimed",
			});
			expect(target.cancel(base.device.peer, item.id)?.cancelled).toBe(false);
		} finally {
			await f.close();
			unlinkSync(migration);
			rmdirSync(directory);
		}
	});

	it("still refuses the claim after the hub restarts", async () => {
		const f = await desktopFixture();
		try {
			const { item, request } = await due(f);
			f.target.cancel(f.base.device.peer, item.id);
			await f.reopen();
			await expect(claimPort(f).claim(request, signal())).resolves.toEqual({
				kind: "refused",
				reason: "state",
			});
			expect(f.read(item.id)?.state).toBe("CANCELLED");
			expect(attempts(f, item.id)).toEqual([]);
			expect(sendAudits(f)).toBe(0);
		} finally {
			await f.close();
		}
	});
});
