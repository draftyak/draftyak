import { afterEach, describe, expect, it } from "vitest";
import type { SendClaim, SendTargetScope } from "../../src/outbox/verifier-types.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const { envelope, fixture, closeFixture, issue, native, proposal } = await import(
	"../identity/challenges-fixture.ts"
);
const {
	approvalRows,
	approve,
	claim,
	everything,
	itemRow,
	refusal,
	resignApproval,
	resignItem,
	resignLock,
	restart,
	setWall,
	tamper,
	version,
} = await import("./claim-fixture.ts");
const { canonicalize } = await import("@draftyak/protocol/jcs");
const { newId } = await import("../../src/kernel/ids.ts");
const { revokePinScope } = await import("../../src/authz/scopes.ts");
const { advanceEpochForRestore } = await import("../../src/identity/devices.ts");
const {
	claimNativeOutboxTarget,
	expireNativeOutboxMissed,
	resetNativeOutboxProposalsForRestoreInTransaction,
} = await import("../../src/outbox/propose.ts");
const { NativeApprovalRestore, resetNativeApprovalStorageForRestoreInTransaction } = await import(
	"../../src/outbox/restore-approvals.ts"
);
const { claimApprovedSend, readSendClaim, SendApprovalVerifier } = await import(
	"../../src/outbox/verifier.ts"
);
const { ApprovalRows } = await import("../../src/outbox/verifier-rows.ts");

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Item = Awaited<ReturnType<typeof approve>>;
const fixtures: Fixture[] = [];
async function setup(): Promise<Fixture> {
	const f = await fixture();
	fixtures.push(f);
	return f;
}
afterEach(async () => {
	for (const f of fixtures.splice(0)) await closeFixture(f);
});
const run = (f: Fixture, sql: string, ...values: (string | number | null)[]): unknown =>
	f.native.store.write((tx) => tx.run(sql, values));
const events = (f: Fixture, after: number) =>
	f.native.store.read((db) =>
		db.all<{ action: string; at: number; actor_kind: string; refs: string }>(
			"SELECT action,at,actor_kind,refs FROM main.audit_events WHERE seq>? ORDER BY seq",
			[after],
		),
	);
const rowsOf = (f: Fixture) => new ApprovalRows(f.native.store, f.native.audit, f.native.key);
const sealedOf = (f: Fixture, item: Item) => {
	const [row] = approvalRows(f, item.id);
	if (!row) throw new Error("DYTEST approval missing");
	return {
		outboxId: item.id,
		accountId: String(row.account_id),
		dataClass: String(row.data_class),
		contentHash: String(row.content_hash),
		flagsHash: String(row.flags_hash),
		epoch: Number(row.epoch),
		targetVersion: Number(row.target_version),
		approvalIds: item.approvals,
	};
};
const stored = (f: Fixture, id: string) => f.target.write((tx) => f.target.get(tx, id));
/** Lets several tries of `approve` share one proposal, with a change right after it was made. */
function sameProposal(after: () => void): typeof proposal {
	let proposed: ReturnType<typeof proposal> | undefined;
	return (...args) => {
		if (!proposed) {
			proposed = proposal(...args);
			after();
		}
		return proposed;
	};
}
/** Proves that a claim would pass now, without keeping it. */
function claimThenUndo(f: Fixture, item: Item, verifier = f.verifier): string | undefined {
	let state: string | undefined;
	expect(() =>
		f.target.write((tx, scope) => {
			const handle = claimApprovedSend(verifier, tx, scope, item.input);
			({ state } = readSendClaim(verifier, tx, scope, handle).item);
			throw new Error("DYTEST undo");
		}),
	).toThrow();
	return state;
}
/** A second person's approval with a genuine signature, audit entry and challenge row. */
function addApproval(f: Fixture, item: Item): string {
	const other = newId(f.time.wall),
		id = newId(f.time.wall),
		pending = proposal(f);
	issue(f, pending.id);
	const [row] = approvalRows(f, item.id),
		{ approvalIds: _, accountId, dataClass, ...signed } = sealedOf(f, item);
	f.native.store.write((tx) => {
		tx.run("INSERT INTO main.users(id,created_at) VALUES(?,?)", [other, f.time.wall]);
		const challenge = tx.get<{ id: string }>(
			"SELECT id FROM main.approval_challenges WHERE target_id=?",
			[pending.id],
		);
		if (!row || !challenge) throw new Error("DYTEST approval source missing");
		rowsOf(f).insert(
			tx,
			{
				...signed,
				approvalId: id,
				challengeId: challenge.id,
				userId: other,
				deviceId: String(row.device_id),
				hub: f.native.identity.hid,
				flagsAcked: [],
				iat: Number(row.iat),
				notBefore: row.not_before === null ? null : Number(row.not_before),
				deliverBy: Number(row.deliver_by),
				approvedAt: Number(row.accepted_at),
			},
			accountId,
			dataClass,
		);
	});
	return id;
}

describe.each(["now", "at"] as const)("claiming an approved send (%s)", (kind) => {
	it("spends its approvals and its draft lock and moves it on, once", async () => {
		const f = await setup(),
			item = await approve(f, kind),
			before = f.target.write((tx) => f.target.get(tx, item.id));
		expect(before).toMatchObject({
			state: kind === "now" ? "APPROVED" : "SCHEDULED",
			sealedApprovals: { targetVersion: item.pendingVersion, approvalIds: item.approvals },
		});
		const facts = claim(f, item.input);
		expect(facts).toMatchObject({
			item: {
				id: item.id,
				state: "SENDING",
				contentHash: before?.contentHash,
				snapshot: before?.snapshot,
				targetVersion: version(f, item.id),
			},
			accountGeneration: 1,
			claimedAt: f.time.wall,
			notBefore: item.notBefore,
			deliverBy: item.deliverBy,
		});
		expect(Object.isFrozen(facts)).toBe(true);
		expect(approvalRows(f, item.id)).toMatchObject([
			{ id: item.approvals[0], consumed_at: f.time.wall, voided_at: null },
		]);
		const { lockId } = f.revisions.current(item.binding),
			at = f.time.wall,
			refs = { outbox: item.id };
		expect(events(f, item.input.version)).toEqual([
			{
				action: "approval.consumed",
				at,
				actor_kind: "hub",
				refs: canonicalize({ ...refs, approval: item.approvals[0] }),
			},
			{
				action: "draft.freeze_consumed",
				at,
				actor_kind: "hub",
				refs: canonicalize({ ...refs, draft: item.binding.draftId, freeze: lockId }),
			},
			{ action: "outbox.claimed", at, actor_kind: "hub", refs: canonicalize(refs) },
		]);
		expect(refusal(f, item.input)).toBe("STALE");
		expect(refusal(f, { ...item.input, version: version(f, item.id) })).toBe("STALE");
	});

	it("leaves a claimed item readable and its draft locked, also after a restore", async () => {
		const f = await setup(),
			item = await approve(f, kind);
		claim(f, item.input);
		const read = f.target.write((tx) => ({
			item: f.target.get(tx, item.id),
			locked: f.target.draftLocked(tx, item.binding.draftId),
			scheduled: f.target.scheduledCount(tx, item.binding.accountId, newId(f.time.wall)),
		}));
		expect(read).toMatchObject({
			item: { state: "SENDING", updatedAt: f.time.wall },
			locked: true,
			scheduled: kind === "at" ? 1 : 0,
		});
		const { lockId, revision } = f.revisions.current(item.binding);
		expect(() =>
			f.target.appendRevision(f.device.peer, {
				...item.binding,
				expectedRev: revision.rev,
				content: revision.content,
				flags: revision.flags,
				author: { kind: "owner", id: native.owner(f.native) },
			}),
		).toThrow(expect.objectContaining({ code: "DRAFT_LOCKED" }));
		setWall(f, item.deliverBy + 1);
		expect(expireNativeOutboxMissed(f.target, item.id)).toBe(false);
		const restore = new NativeApprovalRestore(
			f.native.store,
			f.native.audit,
			f.native.key,
			f.clock,
		);
		f.native.store.write((tx) => {
			expect(resetNativeOutboxProposalsForRestoreInTransaction(f.target, tx)).toBe(1);
			expect(resetNativeApprovalStorageForRestoreInTransaction(restore, tx)).toBe(0);
		});
		expect(f.target.write((tx) => f.target.get(tx, item.id))?.state).toBe("UNKNOWN");
		expect(f.revisions.current(item.binding).lockId).toBe(lockId);
	});

	it("claims from the first to the last millisecond of the window and undoes a later error", async () => {
		const f = await setup(),
			item = await approve(f, kind);
		setWall(f, item.notBefore - 1);
		expect(refusal(f, item.input)).toBe("STALE");
		setWall(f, item.deliverBy + 1);
		expect(refusal(f, item.input)).toBe("STALE");
		setWall(f, item.notBefore);
		const before = everything(f);
		let spent: unknown;
		expect(() =>
			f.target.write((tx, scope) => {
				claimApprovedSend(f.verifier, tx, scope, item.input);
				spent = tx.get("SELECT consumed_at FROM main.approvals WHERE outbox_id=?", [item.id]);
				throw new Error("DYTEST the ticket could not be stored");
			}),
		).toThrow();
		expect(spent).toEqual({ consumed_at: item.notBefore });
		expect(everything(f)).toEqual(before);
		setWall(f, item.deliverBy);
		expect(claim(f, item.input).claimedAt).toBe(item.deliverBy);
	});

	it("keeps to the window when the clock was set back after the approval", async () => {
		const f = await setup(),
			item = await approve(f, kind),
			approvedAt = stored(f, item.id)?.updatedAt ?? 0;
		setWall(f, item.deliverBy);
		for (const early of [approvedAt - 60_000, approvedAt, item.notBefore - 1]) {
			setWall(f, early);
			expect(refusal(f, item.input)).toBe("STALE");
		}
		setWall(f, item.notBefore);
		expect(claim(f, item.input).claimedAt).toBe(item.notBefore);
		expect(stored(f, item.id)).toMatchObject({ state: "SENDING", updatedAt: item.notBefore });
	});

	it("never moves the item's last change back, while the window follows the clock", async () => {
		const f = await setup();
		for (const inWindow of [true, false]) {
			const item = await approve(f, kind),
				updatedAt = inWindow ? item.notBefore + 60_000 : item.deliverBy + 1;
			resignItem(f, item.id, (payload) => Object.assign(payload, { updatedAt }));
			for (const outside of [item.notBefore - 1, item.deliverBy + 1]) {
				setWall(f, outside);
				expect(refusal(f, item.input)).toBe("STALE");
			}
			setWall(f, item.notBefore);
			expect(claim(f, item.input).claimedAt).toBe(updatedAt);
			expect(stored(f, item.id)).toMatchObject({ state: "SENDING", updatedAt });
			expect(approvalRows(f, item.id)).toMatchObject([{ consumed_at: updatedAt }]);
		}
	});

	it("keeps the watermark of the proposal through the approval and the claim", async () => {
		const f = await setup(),
			inboundWatermark = f.time.wall * 1_000 - 1,
			item = await approve(f, kind, { channel: "chat", inboundWatermark }),
			read = () => f.target.write((tx) => f.target.get(tx, item.id));
		expect(read()).toMatchObject({ inboundWatermark, sealedApprovals: {} });
		expect(claim(f, item.input).item).not.toHaveProperty("inboundWatermark");
		expect(read()).toMatchObject({ state: "SENDING", inboundWatermark });
	});

	it("reads an item from before the watermark as null and still moves it on", async () => {
		const f = await setup(),
			forget = (id: string) =>
				resignItem(f, id, (payload) => {
					delete payload.inboundWatermark;
				}),
			read = (id: string) => f.target.write((tx) => f.target.get(tx, id)),
			claimed = await approve(f, kind, { channel: "chat" }),
			missed = await approve(f, kind, { channel: "chat" }),
			restored = await approve(f, kind, { channel: "chat" }),
			pending = proposal(f, { channel: "chat" });
		for (const { id } of [claimed, missed, restored, pending]) {
			const before = read(id);
			expect(before?.inboundWatermark).toEqual(expect.any(Number));
			forget(id);
			expect(read(id)).toEqual({ ...before, inboundWatermark: null });
			expect(itemRow(f, id).payload).not.toContain("inboundWatermark");
		}
		expect(claim(f, claimed.input).item.state).toBe("SENDING");
		const challenge = issue(f, pending.id);
		await f.challenges.accept(f.device.peer, challenge.kind, envelope(f, challenge));
		setWall(f, missed.deliverBy + 1);
		expect(expireNativeOutboxMissed(f.target, missed.id)).toBe(true);
		expect(
			f.native.store.write((tx) => resetNativeOutboxProposalsForRestoreInTransaction(f.target, tx)),
		).toBe(3);
		expect([claimed, missed, restored, pending].map(({ id }) => read(id))).toMatchObject([
			{ state: "UNKNOWN", inboundWatermark: null },
			{ stateReason: "missed", inboundWatermark: null },
			{ stateReason: "restored", inboundWatermark: null },
			{ stateReason: "restored", inboundWatermark: null },
		]);
	});

	it("rolls back the spent approvals when the last change fails", async () => {
		const f = await setup(),
			item = await approve(f, kind);
		run(f, "UPDATE main.dytest_challenge_faults SET outbox_state=1");
		expect(refusal(f, item.input)).toBe("STALE");
		run(f, "UPDATE main.dytest_challenge_faults SET outbox_state=0");
		expect(claim(f, item.input).item.state).toBe("SENDING");
	});

	it("refuses input that is malformed or no longer true", async () => {
		const f = await setup(),
			item = await approve(f, kind),
			{ input } = item;
		for (const raw of [
			undefined,
			new Proxy({ ...input }, {}),
			{ ...input, extra: 1 },
			{ outboxId: input.outboxId, version: input.version },
			{ ...input, outboxId: "not-an-id" },
			{ ...input, version: 0 },
			{ ...input, version: String(input.version) },
			{ ...input, accountGeneration: 1.5 },
			Object.defineProperty({ ...input }, "version", { get: () => input.version }),
		])
			expect(refusal(f, raw as never)).toBe("INVALID_REQUEST");
		for (const raw of [
			{ ...input, outboxId: newId(f.time.wall) },
			{ ...input, version: item.pendingVersion },
			{ ...input, version: input.version + 1 },
			{ ...input, accountGeneration: input.accountGeneration + 1 },
		])
			expect(refusal(f, raw)).toBe("STALE");
		claim(f, input);
	});

	it("refuses while the account is not the one that was checked", async () => {
		const f = await setup(),
			item = await approve(f, kind),
			{ accountId } = item.binding,
			current = () => ({
				...item.input,
				accountGeneration: f.readAccount(accountId)?.generation ?? 0,
			});
		f.replaceAccount(accountId, (value) => ({ ...value, mode: "read_only" }));
		expect(refusal(f, current())).toBe("STALE");
		f.replaceAccount(accountId, (value) => ({ ...value, mode: "full", status: "paused" }));
		expect(refusal(f, current())).toBe("STALE");
		f.replaceAccount(accountId, (value) => ({ ...value, status: "active" }));
		expect(refusal(f, item.input)).toBe("STALE");
		expect(claim(f, current()).accountGeneration).toBe(4);
	});

	it("refuses while the approving device may not approve", async () => {
		const f = await setup(),
			item = await approve(f, kind),
			device = native.idOf(f.device);
		run(f, "UPDATE main.devices SET capabilities=3 WHERE id=?", device);
		expect(refusal(f, item.input)).toBe("STALE");
		run(f, "UPDATE main.devices SET capabilities=31 WHERE id=?", device);
		const { pins, registry, store } = f.native,
			proof = await pins.verify(native.owner(f.native), native.PIN, revokePinScope(device));
		expect(claimThenUndo(f, item)).toBe("SENDING");
		store.write((tx) => registry.revoke(tx, device, { kind: "device", id: device, proof }));
		expect(refusal(f, item.input)).toBe("STALE");
	});

	it("refuses after the epoch moved on", async () => {
		const f = await setup(),
			item = await approve(f, kind);
		f.native.store.write((tx) => {
			tx.run("DELETE FROM main.approval_pins WHERE user_id=?", [native.owner(f.native)]);
			advanceEpochForRestore(f.native.registry, tx);
		});
		expect(refusal(f, item.input)).toBe("STALE");
		await native.bootstrap(f.native);
		expect(refusal(f, item.input)).toBe("STALE");
		// Only the item is from the older epoch now: its approver is confirmed again.
		run(
			f,
			"UPDATE main.devices SET confirmed_epoch=confirmed_epoch+1 WHERE id=?",
			native.idOf(f.device),
		);
		expect(refusal(f, item.input)).toBe("STALE");
	});

	it("refuses an item that asks for less than today's rule for approvals", async () => {
		const f = await setup(),
			owner = native.owner(f.native),
			other = newId(f.time.wall),
			{ challenges } = restart(f, undefined, { requiredUsers: [owner] }),
			item = await approve(f, kind, {}, challenges);
		for (const stricter of [
			{ requiredApprovals: 2 },
			{ requiredUsers: [other] },
			{ requiredUsers: [owner, other] },
		]) {
			const { verifier } = restart(f, undefined, stricter);
			expect(refusal(f, item.input, verifier), JSON.stringify(stricter)).toBe("STALE");
		}
		const { verifier: weaker } = restart(f, undefined, { requiredApprovals: 1 });
		expect(claim(f, item.input, weaker).item.state).toBe("SENDING");
	});

	it("takes no approval while the clock is behind the proposal, nor below today's rule", async () => {
		const f = await setup(),
			propose = sameProposal(() => {
				f.time.wall--;
			});
		await expect(approve(f, kind, {}, undefined, propose)).rejects.toMatchObject({
			code: "STALE",
		});
		f.time.wall++;
		for (const stricter of [{ requiredApprovals: 2 }, { requiredUsers: [newId(f.time.wall)] }]) {
			const { challenges } = restart(f, undefined, stricter);
			await expect(
				approve(f, kind, {}, challenges, propose),
				JSON.stringify(stricter),
			).rejects.toMatchObject({ code: "STALE" });
		}
		const { id } = propose(f);
		expect(itemRow(f, id).state).toBe("PENDING_APPROVAL");
		expect(approvalRows(f, id)).toEqual([]);
		const { challenges, verifier } = restart(f),
			item = await approve(f, kind, {}, challenges, propose);
		expect(claim(f, item.input, verifier).item).toMatchObject({ id, state: "SENDING" });
	});

	it("refuses an approval that is missing, settled or was added later", async () => {
		const f = await setup(),
			gone = await approve(f, kind),
			voided = await approve(f, kind),
			spent = await approve(f, kind),
			joined = await approve(f, kind),
			restore = new NativeApprovalRestore(f.native.store, f.native.audit, f.native.key, f.clock);
		setWall(f, joined.notBefore);
		run(f, "DELETE FROM main.approvals WHERE outbox_id=?", gone.id);
		expect(refusal(f, gone.input)).toBe("STALE");
		const sealed = sealedOf(f, spent);
		f.native.store.write((tx) => rowsOf(f).consume(tx, sealed, f.time.wall));
		expect(refusal(f, spent.input)).toBe("STALE");
		const extra = addApproval(f, joined);
		expect(refusal(f, joined.input)).toBe("STALE");
		run(f, "DELETE FROM main.approvals WHERE id=?", extra);
		claim(f, joined.input);
		f.native.store.write((tx) => resetNativeApprovalStorageForRestoreInTransaction(restore, tx));
		expect(approvalRows(f, voided.id)).toMatchObject([{ void_reason: "restored" }]);
		expect(refusal(f, voided.input)).toBe("STALE");
	});

	it("refuses an approval that signed something else", async () => {
		const f = await setup(),
			item = await approve(f, kind),
			[approval] = approvalRows(f, item.id),
			id = item.approvals[0] as string,
			other = newId(f.time.wall);
		if (!approval) throw new Error("DYTEST approval missing");
		run(f, "INSERT INTO main.users(id,created_at) VALUES(?,?)", other, f.time.wall);
		for (const change of [
			{ content_hash: "0".repeat(64) },
			{ flags_hash: "0".repeat(64) },
			{ epoch: Number(approval.epoch) + 1 },
			{ target_version: Number(approval.target_version) + 1 },
			{ account_id: other },
			{ data_class: "gmail.metadata" },
			{ user_id: other },
			{ deliver_by: Number(approval.deliver_by) + 1 },
			{ not_before: Number(approval.iat) },
		] as Parameters<typeof resignApproval>[2][]) {
			resignApproval(f, id, change);
			expect(refusal(f, item.input), Object.keys(change)[0]).toBe("STALE");
			resignApproval(f, id, approval);
		}
		expect(approvalRows(f, item.id)).toEqual([approval]);
		claim(f, item.input);
	});

	it("refuses an item that differs from what was approved, even with a valid signature", async () => {
		const f = await setup(),
			item = await approve(f, kind),
			original = JSON.parse(String(itemRow(f, item.id).payload)),
			other = newId(f.time.wall);
		run(f, "INSERT INTO main.users(id,created_at) VALUES(?,?)", other, f.time.wall);
		const seal = original.sealedApprovals;
		for (const [name, change] of Object.entries({
			"another owner": { userId: other, requiredUsers: [other] },
			"a person who never approved": { requiredUsers: [...original.requiredUsers, other].sort() },
			"more approvals than it got": { requiredApprovals: 2 },
			"a later end": { deliverBy: item.deliverBy + 1 },
			"an earlier start": { notBefore: item.notBefore - 1 },
			"no sealed approvals": { sealedApprovals: undefined },
			"another sealed approval": { sealedApprovals: { ...seal, approvalIds: [other] } },
			"one more sealed approval": {
				sealedApprovals: { ...seal, approvalIds: [...seal.approvalIds, other].sort() },
			},
			"approvals for another version": {
				sealedApprovals: { ...seal, targetVersion: seal.targetVersion - 1 },
			},
			"approvals from the future": {
				sealedApprovals: { ...seal, targetVersion: item.input.version },
			},
		})) {
			resignItem(f, item.id, (payload) => {
				Object.assign(payload, change);
				if (!payload.sealedApprovals) delete payload.sealedApprovals;
			});
			expect(refusal(f, item.input), name).toBe("STALE");
			resignItem(f, item.id, (payload) => Object.assign(payload, original));
		}
		claim(f, item.input);
	});

	it("refuses altered rows and an audit log that says something else", async () => {
		const f = await setup(),
			item = await approve(f, kind),
			{ mac } = itemRow(f, item.id),
			[approval] = approvalRows(f, item.id);
		run(f, "UPDATE main.outbox SET mac=? WHERE id=?", "0".repeat(64), item.id);
		expect(refusal(f, item.input)).toBe("STALE");
		run(f, "UPDATE main.outbox SET mac=? WHERE id=?", String(mac), item.id);
		run(f, "UPDATE main.approvals SET mac=? WHERE outbox_id=?", "0".repeat(64), item.id);
		expect(refusal(f, item.input)).toBe("STALE");
		run(f, "UPDATE main.approvals SET mac=? WHERE outbox_id=?", String(approval?.mac), item.id);
		tamper(f, "approvals", "SET void_reason=hex(zeroblob(40))");
		expect(refusal(f, item.input)).toBe("STALE");
		tamper(f, "approvals", "SET void_reason=NULL");
		tamper(f, "audit_events", "SET at=at+1 WHERE action='approval.accepted'");
		expect(() => claim(f, item.input)).toThrow();
		tamper(f, "audit_events", "SET at=at-1 WHERE action='approval.accepted'");
		expect(claimThenUndo(f, item)).toBe("SENDING");
		// The log is genuine again but says that the approval was used, while its row still looks unused.
		f.native.store.write((tx) => {
			f.native.audit.append(tx, {
				id: newId(f.time.wall),
				at: f.time.wall,
				action: "approval.consumed",
				actor: { kind: "hub", id: null },
				refs: { approval: item.approvals[0] as string, outbox: item.id },
			});
		});
		expect(refusal(f, item.input)).toBe("STALE");
		const head = f.native.store.read((db) =>
			db.get<{ audit_seq: number; audit_mac: string }>(
				"SELECT audit_seq,audit_head AS audit_mac FROM main.audit_meta",
			),
		);
		resignApproval(f, item.approvals[0] as string, { ...head });
		expect(refusal(f, item.input)).toBe("STALE");
	});

	it("refuses an approval whose newest log entry has another time, device or item", async () => {
		const f = await setup(),
			item = await approve(f, kind),
			[approval] = approvalRows(f, item.id),
			other = newId(f.time.wall);
		if (!approval) throw new Error("DYTEST approval missing");
		const id = String(approval.id),
			entry = {
				at: Number(approval.accepted_at),
				action: "approval.accepted",
				actor: { kind: "device" as const, id: String(approval.device_id) },
				refs: { approval: id, outbox: item.id },
			},
			/** Adds a genuine entry to the log and makes it the approval's newest one. */
			relog = (change: Partial<typeof entry>) => {
				const head = f.native.store.write((tx) => {
					f.native.audit.append(tx, { id: newId(f.time.wall), ...entry, ...change });
					return tx.get<{ audit_seq: number; audit_mac: string }>(
						"SELECT audit_seq,audit_head AS audit_mac FROM main.audit_meta",
					);
				});
				resignApproval(f, id, { ...head });
			};
		for (const change of [
			{ at: entry.at + 1 },
			{ actor: { kind: "device" as const, id: other } },
			{ refs: { approval: id, outbox: other } },
		]) {
			relog(change);
			expect(refusal(f, item.input), Object.keys(change)[0]).toBe("STALE");
		}
		relog({});
		expect(claim(f, item.input).item.state).toBe("SENDING");
	});

	it("refuses when the draft, its lock or its facts changed", async () => {
		const f = await setup(),
			item = await approve(f, kind),
			providers = f.providers;
		if (!providers) throw new Error("DYTEST native DATA providers required");
		const flagged = restart(f, {
			...providers,
			flags: () => [{ code: "EXTERNAL_LINK", severity: "ack" }],
		});
		expect(refusal(f, item.input, flagged.verifier)).toBe("STALE");
		const moved = restart(f, {
			...providers,
			facts: (...args) => {
				const known = providers.facts(...args);
				return known && { ...known, footer: "DYTEST other" };
			},
		});
		expect(refusal(f, item.input, moved.verifier)).toBe("STALE");
		const { verifier } = restart(f);
		let footer: unknown;
		resignLock(f, item.id, (snapshot) => {
			const body = snapshot.body as Record<string, unknown>;
			footer = body.footer;
			body.footer = "DYTEST other";
		});
		expect(refusal(f, item.input, verifier)).toBe("STALE");
		resignLock(f, item.id, (snapshot) => {
			(snapshot.body as Record<string, unknown>).footer = footer;
		});
		expect(claimThenUndo(f, item, verifier)).toBe("SENDING");
		f.native.store.write((tx) => f.freeze.releaseInTransaction(tx, item.binding, item.id));
		expect(refusal(f, item.input, verifier)).toBe("STALE");
	});

	it("checks everything again after its last change", async () => {
		const f = await setup(),
			item = await approve(f, kind);
		for (const [name, sql] of Object.entries({
			"the approver": "UPDATE main.devices SET capabilities=3",
			"the account": "UPDATE main.accounts SET generation=generation+1",
			"the approval": "DELETE FROM main.approvals",
		})) {
			let fired = false;
			const { wall } = f.time;
			expect(
				() =>
					f.target.write((tx, scope) => {
						Object.defineProperty(f.time, "wall", {
							configurable: true,
							get() {
								const sending = tx.get("SELECT 1 FROM main.outbox WHERE state='SENDING'");
								if (sending && !fired) {
									fired = true;
									tx.run(sql);
								}
								return wall;
							},
						});
						claimApprovedSend(f.verifier, tx, scope, item.input);
					}),
				name,
			).toThrow();
			Object.defineProperty(f.time, "wall", { configurable: true, writable: true, value: wall });
			expect(fired, name).toBe(true);
		}
		claim(f, item.input);
	});
});

describe("a claim handle", () => {
	/** Claims, uses the handle wrongly and catches the refusal. Not even the claim may commit then. */
	function misuse(
		f: Fixture,
		item: Item,
		use: (tx: SqlTransaction, scope: SendTargetScope, handle: SendClaim) => unknown,
	): unknown {
		const before = everything(f);
		let failure: unknown;
		expect(() =>
			f.target.write((tx, scope) => {
				const handle = claimApprovedSend(f.verifier, tx, scope, item.input);
				expect(readSendClaim(f.verifier, tx, scope, handle).item.id).toBe(item.id);
				try {
					use(tx, scope, handle);
				} catch (error) {
					failure = error;
				}
			}),
		).toThrow();
		expect(everything(f)).toEqual(before);
		return (failure as { code?: unknown } | undefined)?.code;
	}

	it("is refused outside its verifier, its scope and its write", async () => {
		const f = await setup(),
			other = await setup(),
			item = await approve(f, "at"),
			{ store, audit, registry, authorizer, identity, key } = f.native,
			twin = new SendApprovalVerifier(store, audit, registry, authorizer, {
				identity,
				target: f.target,
				masterKey: key,
				clock: f.clock,
			}),
			fake = Object.create(SendApprovalVerifier.prototype) as typeof twin;
		for (const [name, verifier] of Object.entries({ twin, fake, "another hub": other.verifier }))
			expect(
				misuse(f, item, (tx, scope, handle) => readSendClaim(verifier, tx, scope, handle)),
				name,
			).toBe("UNAVAILABLE");
		expect(
			misuse(f, item, (tx, _, handle) => readSendClaim(f.verifier, tx, { sql: tx }, handle)),
		).toBe("UNAVAILABLE");
		expect(
			misuse(f, item, (tx, scope) =>
				readSendClaim(f.verifier, tx, scope, Object.freeze(Object.create(null)) as SendClaim),
			),
		).toBe("UNAVAILABLE");
		const foreign = everything(other);
		expect(
			misuse(f, item, (_, __, handle) =>
				other.target.write((tx, scope) => readSendClaim(f.verifier, tx, scope, handle)),
			),
		).toBe("PROPOSAL_STALE");
		expect(everything(other)).toEqual(foreign);
		const handle = f.target.write((tx, scope) =>
				claimApprovedSend(f.verifier, tx, scope, item.input),
			),
			claimed = everything(f);
		let failure: unknown;
		expect(() =>
			f.target.write((tx, scope) => {
				tx.run("UPDATE main.approval_pins SET failures=1");
				try {
					readSendClaim(f.verifier, tx, scope, handle);
				} catch (error) {
					failure = error;
				}
			}),
		).toThrow();
		expect(failure).toMatchObject({ code: "UNAVAILABLE" });
		expect(everything(f)).toEqual(claimed);
	});

	it("claims one item, not a second one under the first one's checks", async () => {
		const f = await setup(),
			item = await approve(f, "now"),
			second = await approve(f, "now");
		expect(
			misuse(f, item, (_, scope, handle) =>
				claimNativeOutboxTarget(f.target, scope, handle, second.input),
			),
		).toBe("PROPOSAL_STALE");
		claim(f, item.input);
		claim(f, second.input);
	});

	it("says nothing any more once its write changed what the claim relied on", async () => {
		const f = await setup(),
			item = await approve(f, "now");
		for (const change of [
			{ deliverBy: item.deliverBy - 1 },
			{ notBefore: item.notBefore + 1 },
			{ updatedAt: f.time.wall + 1 },
			{ state: "SENT" },
			{ expiresAt: item.deliverBy + 1 },
		])
			expect(
				misuse(f, item, (tx, scope, handle) => {
					resignItem(f, item.id, (payload) => Object.assign(payload, change), tx);
					readSendClaim(f.verifier, tx, scope, handle);
				}),
				Object.keys(change)[0],
			).toBe("STALE");
		for (const sql of [
			"UPDATE main.devices SET capabilities=3",
			"UPDATE main.accounts SET generation=generation+1",
			"DELETE FROM main.approvals",
			"UPDATE main.outbox SET mac=substr(mac,2)||'0'",
			"UPDATE main.native_drafts SET mac=substr(mac,2)||'0'",
		])
			expect(
				misuse(f, item, (tx, scope, handle) => {
					tx.run(sql);
					readSendClaim(f.verifier, tx, scope, handle);
				}),
				sql,
			).toMatch(/^(STALE|UNAVAILABLE)$/);
		expect(
			misuse(f, item, (tx, scope, handle) => {
				f.verifier.lock();
				readSendClaim(f.verifier, tx, scope, handle);
			}),
		).toBe("UNAVAILABLE");
		expect(refusal(f, item.input)).toBe("UNAVAILABLE");
	});

	it("is refused to a verifier that does not belong to the write", async () => {
		const f = await setup(),
			other = await setup(),
			item = await approve(f, "at"),
			fake = Object.create(SendApprovalVerifier.prototype) as Fixture["verifier"];
		for (const verifier of [other.verifier, fake, new Proxy(f.verifier, {})]) {
			let code: unknown;
			f.target.write((tx, scope) => {
				try {
					claimApprovedSend(verifier, tx, scope, item.input);
				} catch (error) {
					({ code } = error as { code: unknown });
				}
			});
			expect(code).toBe("UNAVAILABLE");
			expect(approvalRows(f, item.id)).toMatchObject([{ consumed_at: null }]);
		}
		claim(f, item.input);
	});
});

describe("claims of several items", () => {
	it("belong together in one write, and the same item twice undoes both", async () => {
		const f = await setup(),
			first = await approve(f, "now"),
			second = await approve(f, "at"),
			before = everything(f);
		expect(() =>
			f.target.write((tx, scope) => {
				claimApprovedSend(f.verifier, tx, scope, first.input);
				claimApprovedSend(f.verifier, tx, scope, second.input);
				try {
					claimApprovedSend(f.verifier, tx, scope, first.input);
				} catch {
					/* The caller goes on as if nothing had happened. */
				}
			}),
		).toThrow();
		expect(everything(f)).toEqual(before);
		const states = f.target.write((tx, scope) =>
			[first, second]
				.map(({ input }) => claimApprovedSend(f.verifier, tx, scope, input))
				.map((handle) => readSendClaim(f.verifier, tx, scope, handle).item.state),
		);
		expect(states).toEqual(["SENDING", "SENDING"]);
	});

	it("find the sealed approvals again after a restart", async () => {
		const f = await setup(),
			items = [await approve(f, "now"), await approve(f, "at")],
			{ verifier } = restart(f);
		expect(items.map((item) => claim(f, item.input, verifier).item.state)).toEqual([
			"SENDING",
			"SENDING",
		]);
		const again = restart(f);
		for (const item of items) expect(refusal(f, item.input, again.verifier)).toBe("STALE");
	});
});

it("reads no item whose sealed approvals cannot exist", async () => {
	const f = await setup(),
		item = await approve(f, "at"),
		pending = proposal(f),
		seal = { targetVersion: item.pendingVersion, approvalIds: item.approvals },
		seals = (id: string, sealedApprovals: unknown) => {
			resignItem(f, id, (payload) => Object.assign(payload, { sealedApprovals }));
			return () => f.target.write((tx) => f.target.get(tx, id)?.state);
		};
	expect(seals(pending.id, { ...seal, targetVersion: 1 })).toThrow();
	for (const wrong of [
		{ ...seal, targetVersion: version(f, item.id) },
		{ ...seal, targetVersion: 0 },
		{ ...seal, approvalIds: [] },
		{ ...seal, approvalIds: [...item.approvals, ...item.approvals] },
		{ ...seal, extra: 1 },
	])
		expect(seals(item.id, wrong), JSON.stringify(wrong)).toThrow();
	expect(seals(item.id, seal)()).toBe("SCHEDULED");
});

it("spends all approvals of several people together or none of them", async () => {
	const f = await setup(),
		item = await approve(f, "at"),
		rows = rowsOf(f),
		extra = addApproval(f, item),
		sealed = sealedOf(f, item),
		both = { ...sealed, approvalIds: [...item.approvals, extra].sort() },
		spend = (value: typeof sealed) =>
			f.native.store.write((tx) => {
				rows.consume(tx, value, f.time.wall);
				return rows.consumed(tx, value, f.time.wall);
			}),
		before = everything(f);
	for (const wrong of [
		sealed,
		{ ...both, approvalIds: [extra] },
		{ ...both, approvalIds: [...item.approvals, newId(f.time.wall)] },
		{ ...both, approvalIds: [...both.approvalIds, newId(f.time.wall)] },
	]) {
		expect(() => spend(wrong)).toThrow("STALE");
		expect(everything(f)).toEqual(before);
	}
	expect(spend(both).map(({ approvalId }) => approvalId)).toEqual(both.approvalIds);
	expect(approvalRows(f, item.id).map((row) => row.consumed_at)).toEqual([
		f.time.wall,
		f.time.wall,
	]);
	expect(() => spend(both)).toThrow("STALE");
	const spent = (value: typeof sealed, at = f.time.wall) =>
		f.native.store.write((tx) => rows.consumed(tx, value, at));
	expect(spent(both)).toHaveLength(2);
	expect(() => spent(both, f.time.wall + 1)).toThrow("STALE");
	for (const wrong of [
		{ ...both, approvalIds: [extra, newId(f.time.wall)] },
		{ ...both, contentHash: "0".repeat(64) },
		{ ...both, flagsHash: "0".repeat(64) },
		{ ...both, epoch: both.epoch + 1 },
		{ ...both, targetVersion: both.targetVersion + 1 },
		{ ...both, accountId: extra },
		{ ...both, dataClass: "gmail.metadata" },
		{ ...both, outboxId: extra },
	])
		expect(() => spent(wrong)).toThrow("STALE");
	addApproval(f, item);
	expect(() => spent(both)).toThrow("STALE");
});
