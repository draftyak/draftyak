import { fromBase64Url } from "@draftyak/protocol/scalars";
import { signStatement } from "@draftyak/protocol/sign";
import { parseStatement } from "@draftyak/protocol/statements";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { revokePinScope } from "../../src/authz/scopes.ts";
import { newId } from "../../src/kernel/ids.ts";
import {
	ProposalError,
	resetNativeOutboxProposalsForRestoreInTransaction,
} from "../../src/outbox/propose.ts";
import { type Candidate, native } from "../outbox/propose-fixture.ts";
import {
	attempts,
	type SchedulingFixture,
	schedulingFixture,
	stored,
} from "./scheduling-fixture.ts";

let f: SchedulingFixture;

beforeAll(async () => {
	f = await schedulingFixture();
}, 120_000);

afterAll(() => f?.close());

function edit(item: Candidate, body: string) {
	const { revisions, base } = f.expiry;
	const { content } = item.current.revision;
	if (content.channel !== "email") throw new Error("Cancel test needs an email draft");
	return base.native.store.write((tx) =>
		revisions.appendInTransaction(tx, {
			...item.binding,
			expectedRev: item.current.revision.rev,
			author: { kind: "owner", id: native.owner(base.native) },
			content: { ...content, body },
			flags: [],
		}),
	);
}

function refused(work: () => unknown): void {
	let failure: unknown;
	try {
		work();
	} catch (error) {
		failure = error;
	}
	expect(failure).toBeInstanceOf(ProposalError);
	expect(failure).toMatchObject({ code: "PROPOSAL_STALE", message: "Native outbox unavailable" });
	expect(Object.hasOwn(failure as object, "cause")).toBe(false);
}

describe("cancelling a send", () => {
	it.each(["PENDING_APPROVAL", "APPROVED", "SCHEDULED"] as const)(
		"withdraws a %s item and unlocks its draft",
		async (state) => {
			const { base, target, revisions } = f.expiry;
			const item =
				state === "PENDING_APPROVAL"
					? base.proposal()
					: await f.expiry.approve(state === "SCHEDULED" ? "at" : "now");
			const before = f.expiry.read(item.id);
			expect(before?.state).toBe(state);
			expect(revisions.current(item.binding).lockId).not.toBeNull();
			expect(() => edit(item, "DYTEST too early")).toThrow();
			const earlier = stored(f.expiry);
			base.time.wall += 1_000;
			base.time.mono += 1_000;

			const result = target.cancel(base.device.peer, item.id);

			const after = f.expiry.read(item.id);
			expect(result).toEqual({ cancelled: true, record: after });
			expect(after).toEqual({
				...before,
				state: "CANCELLED",
				stateReason: null,
				updatedAt: base.time.wall,
			});
			const later = stored(f.expiry);
			const audits = later.audit.slice(earlier.audit.length) as { action: string }[];
			expect(
				audits.map(({ action }) => action).filter((action) => action.startsWith("outbox.")),
			).toEqual(["outbox.cancelled"]);
			expect(later.events.length).toBe(earlier.events.length + 1);
			expect(later.approvals).toEqual(earlier.approvals);
			expect(attempts(f.expiry, item.id)).toEqual([]);
			const freed = revisions.current(item.binding);
			expect(freed.lockId).toBeNull();
			expect(freed.draft.state).toBe("open");
			expect(edit(item, "DYTEST edited after cancelling").revision.rev).toBe(
				item.current.revision.rev + 1,
			);
		},
	);

	it("never revives an approval, so the same draft needs a new one", async () => {
		const { base, target } = f.expiry;
		const item = await f.expiry.approve("at");
		target.cancel(base.device.peer, item.id);
		const id = newId(base.time.wall);
		target.propose(base.device.peer, {
			...item.input,
			snapshot: { ...item.input.snapshot, outbox: id, schedule: { kind: "now" } },
		});
		expect(f.expiry.read(id)).toMatchObject({
			id,
			state: "PENDING_APPROVAL",
			notBefore: null,
			deliverBy: null,
		});
		expect(
			base.native.store.read((db) =>
				db.get("SELECT count(*) AS n FROM main.approvals WHERE outbox_id=?", [id]),
			),
		).toEqual({ n: 0 });
		expect(f.expiry.read(item.id)?.state).toBe("CANCELLED");
	});

	it("refuses an approval that was requested before the cancellation", async () => {
		const { base, target, challenges } = f.expiry;
		const item = base.proposal();
		const challenge = challenges.issue(base.device.peer, {
			kind: "approval.send.v1",
			id: item.id,
			flagsAcked: [],
		});
		const bytes = fromBase64Url(challenge.statement);
		const statement = bytes && parseStatement(challenge.kind, bytes);
		if (!statement) throw new Error("Cancel test statement missing");
		expect(target.cancel(base.device.peer, item.id)?.cancelled).toBe(true);
		const { approvals } = stored(f.expiry);
		await expect(
			challenges.accept(base.device.peer, challenge.kind, {
				statement: challenge.statement,
				signature: signStatement(challenge.kind, statement, base.device.privateKey),
				pin: native.PIN,
			}),
		).rejects.toThrow();
		expect(f.expiry.read(item.id)?.state).toBe("CANCELLED");
		expect(stored(f.expiry).approvals).toEqual(approvals);
	});

	it("changes nothing for a repeated, unknown or malformed id", async () => {
		const { base, target } = f.expiry;
		const item = await f.expiry.approve("at");
		const first = target.cancel(base.device.peer, item.id);
		const settled = stored(f.expiry);
		expect(target.cancel(base.device.peer, item.id)).toEqual({
			cancelled: false,
			record: first?.record,
		});
		expect(target.cancel(f.cli.peer, item.id)?.cancelled).toBe(false);
		expect(target.cancel(base.device.peer, newId(base.time.wall))).toBeUndefined();
		for (const id of ["", "not-an-id", `${item.id} `, item.id.toLowerCase()])
			refused(() => target.cancel(base.device.peer, id));
		expect(stored(f.expiry)).toEqual(settled);
	});

	it("refuses a phone and an unknown device, and lets the bundled CLI cancel", async () => {
		const { base, target } = f.expiry;
		const item = await f.expiry.approve("at");
		const phone = await f.pairPhone();
		const { capabilities } = base.native.store.read((db) =>
			base.native.authorizer.requirePeerDevice(db, phone.peer, "draft"),
		);
		expect(capabilities).toContain("draft");
		const unknown = await native.device(base.native);
		const before = stored(f.expiry);
		for (const peer of [phone.peer, unknown.peer, Object.freeze({}) as typeof f.cli.peer])
			refused(() => target.cancel(peer, item.id));
		expect(stored(f.expiry)).toEqual(before);
		expect(target.cancel(f.cli.peer, item.id)).toMatchObject({
			cancelled: true,
			record: { id: item.id, state: "CANCELLED" },
		});
	});

	it("keeps a cancelled item cancelled in a restored store", async () => {
		const { base, target } = f.expiry;
		const [item, other] = [await f.expiry.approve("at"), await f.expiry.approve("at")];
		target.cancel(base.device.peer, item.id);
		base.native.store.write((tx) => resetNativeOutboxProposalsForRestoreInTransaction(target, tx));
		expect(f.expiry.read(item.id)).toMatchObject({ state: "CANCELLED", stateReason: null });
		expect(f.expiry.read(other.id)).toMatchObject({
			state: "NEEDS_REAPPROVAL",
			stateReason: "restored",
		});
	});

	it("trusts no row that is older than its cancellation record", async () => {
		const { base, revisions } = f.expiry;
		const item = await f.expiry.approve("at");
		base.native.store.write((tx) =>
			revisions.auditOutboxInTransaction(tx, "outbox.cancelled", item.id),
		);
		refused(() => f.expiry.read(item.id));
		refused(() => f.expiry.target.cancel(base.device.peer, item.id));
	});

	it("refuses a device from the moment it is revoked", async () => {
		const { base, target } = f.expiry;
		const item = await f.expiry.approve("at");
		const cli = native.idOf(f.cli);
		const proof = await base.native.pins.verify(
			native.owner(base.native),
			native.PIN,
			revokePinScope(cli),
		);
		base.native.store.write((tx) =>
			base.native.registry.revoke(tx, cli, {
				kind: "device",
				id: native.idOf(base.device),
				proof,
			}),
		);
		const before = stored(f.expiry);
		refused(() => target.cancel(f.cli.peer, item.id));
		expect(stored(f.expiry)).toEqual(before);
		expect(f.expiry.read(item.id)?.state).toBe("SCHEDULED");
	});
});
