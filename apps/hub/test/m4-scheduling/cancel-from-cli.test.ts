import { setImmediate as turn } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "../../src/kernel/ids.ts";
import { nativeHubControl } from "../../src/lifecycle/session.ts";
import {
	advanceTo,
	attempts,
	claimPort,
	claimRequest,
	type SchedulingFixture,
	schedulingFixture,
	stored,
} from "./scheduling-fixture.ts";

const signal = () => new AbortController().signal;

describe("a cancellation from the hub's own computer", () => {
	let f: SchedulingFixture;
	const cancel = (id: string) => nativeHubControl(f.session).cancelOutbox(id);
	/** An approved item, its claim request, and the clock inside the approved window. */
	const due = async () => {
		const item = await f.expiry.approve("at");
		const request = claimRequest(f.expiry, item.id);
		advanceTo(f.expiry, Math.max(f.expiry.base.time.wall, request.window.notBefore + 1_000));
		return { item, request };
	};
	const lastAudit = () =>
		f.session.store.read((db) => {
			f.session.audit.verify(db);
			return db.get(
				"SELECT action,actor_kind,actor_id,refs FROM main.audit_events ORDER BY seq DESC LIMIT 1",
			);
		});

	/** Why each approval of the item ended; null for one that is open or used up. */
	const endings = (id: string) =>
		f.session.store.read((db) =>
			db.all("SELECT void_reason FROM main.approvals WHERE outbox_id=?", [id]),
		);

	beforeAll(async () => {
		f = await schedulingFixture();
	}, 120_000);
	afterAll(() => f?.close());

	it("beats a claim that comes later and says who withdrew the send", async () => {
		const { item, request } = await due();
		expect(cancel(item.id)).toMatchObject({
			cancelled: true,
			record: { id: item.id, state: "CANCELLED" },
		});
		expect(lastAudit()).toEqual({
			action: "outbox.cancelled",
			actor_kind: "cli",
			actor_id: null,
			refs: JSON.stringify({ outbox: item.id }),
		});
		expect(endings(item.id)).toEqual([{ void_reason: "policy" }]);
		const before = stored(f.expiry);
		await expect(claimPort(f.expiry).claim(request, signal())).resolves.toEqual({
			kind: "refused",
			reason: "state",
		});
		expect(cancel(item.id)).toMatchObject({ cancelled: false, record: { state: "CANCELLED" } });
		expect(stored(f.expiry)).toEqual(before);
		expect(attempts(f.expiry, item.id)).toEqual([]);
		expect(f.expiry.revisions.current(item.binding).lockId).toBeNull();
	});

	it("changes nothing once a claim came first", async () => {
		const { item, request } = await due();
		await expect(claimPort(f.expiry).claim(request, signal())).resolves.toMatchObject({
			kind: "claimed",
			attempt: { outboxId: item.id, state: "ISSUED" },
		});
		const before = stored(f.expiry);
		expect(cancel(item.id)).toMatchObject({
			cancelled: false,
			record: { id: item.id, state: "SENDING" },
		});
		expect(stored(f.expiry)).toEqual(before);
		expect(attempts(f.expiry, item.id)).toEqual(["ISSUED"]);
		expect(f.expiry.revisions.current(item.binding).lockId).not.toBeNull();
	});

	it("gives every item exactly one winner across interleavings", async () => {
		const items = [];
		for (let index = 0; index < 6; index++) items.push(await f.expiry.approve("at"));
		const requests = items.map(({ id }) => claimRequest(f.expiry, id));
		advanceTo(f.expiry, Math.max(...requests.map(({ window }) => window.notBefore)) + 1_000);
		const turns = async (count: number) => {
			for (let passed = 0; passed < count; passed++) await turn();
		};
		const outcomes = await Promise.all(
			requests.map(async (request, index) => {
				const asked = Promise.withResolvers<void>();
				const read = () => {
					asked.resolve();
					return turns(3);
				};
				const [claim, cancelled] = await Promise.all([
					claimPort(f.expiry, { read }).claim(request, signal()),
					asked.promise.then(() => turns(index)).then(() => cancel(request.outboxId)?.cancelled),
				]);
				return { id: request.outboxId, claimed: claim.kind === "claimed", cancelled };
			}),
		);
		for (const { id, claimed, cancelled } of outcomes) {
			expect(cancelled).toBe(!claimed);
			expect(attempts(f.expiry, id)).toHaveLength(claimed ? 1 : 0);
			expect(f.expiry.read(id)?.state).toBe(claimed ? "SENDING" : "CANCELLED");
			expect(endings(id)).toEqual([{ void_reason: claimed ? null : "policy" }]);
		}
		expect(new Set(outcomes.map(({ claimed }) => claimed)).size).toBe(2);
	});

	it("can't cut into a claim's own transaction", async () => {
		const { item, request } = await due();
		let inner: unknown;
		const reentrant = claimPort(f.expiry, {
			holding: () => {
				try {
					inner = cancel(item.id);
				} catch (error) {
					inner = error;
				}
			},
		});
		await expect(reentrant.claim(request, signal())).resolves.toMatchObject({ kind: "claimed" });
		expect(inner).toBeInstanceOf(Error);
		expect(attempts(f.expiry, item.id)).toEqual(["ISSUED"]);
	});

	it("changes nothing for an id the hub doesn't know", () => {
		const before = stored(f.expiry);
		for (const id of ["", "DYTEST", newId(Date.now()), "../outbox"])
			expect(cancel(id)).toBeUndefined();
		expect(stored(f.expiry)).toEqual(before);
	});
});
