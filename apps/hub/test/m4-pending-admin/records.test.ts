import type { OperationRequest, SignedEnvelope } from "@draftyak/protocol/device-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { Fixture } from "./fixture.ts";

requireLoopbackNetworkGuard();
const {
	count,
	envelope,
	fixture,
	issueAdmin,
	misSigned,
	native,
	refusal,
	refusalOf,
	refused,
	row,
	tamper,
} = await import("./fixture.ts");
const { openNativeAdminOperation } = await import("../../src/identity/admin-operations.ts");
const { advanceEpochForRestore, revokeDuringRecovery } = await import(
	"../../src/identity/devices.ts"
);
const {
	assertPendingAdminRecords,
	createPendingAdminRecords,
	MAX_DEVICE_PENDING_ADMIN,
	MAX_PENDING_ADMIN,
	PENDING_ADMIN_TTL_MS,
} = await import("../../src/identity/pending-admin/records.ts");
const { revokePinScope } = await import("../../src/authz/scopes.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { canonicalize } = await import("@draftyak/protocol/jcs");
const { parseStatement } = await import("@draftyak/protocol/statements");

const DAY_MS = 86_400_000;
const fixtures: Fixture[] = [];
async function setup(): Promise<Fixture> {
	const f = await fixture();
	fixtures.push(f);
	return f;
}
afterEach(async () => {
	for (const f of fixtures.splice(0)) await f.close();
});

describe("a pending administrative operation", () => {
	it("records the requester, target digest and two-minute expiry before any challenge", async () => {
		const f = await setup();
		const id = f.open();
		const review = f.operations.review(f.device.peer, id);
		const operation = { kind: "account.mode-full", ids: [f.account.account.id] };
		expect(row(f, id)).toEqual({
			id,
			operation: canonicalize(operation),
			target_digest: review.digest,
			device_id: native.idOf(f.device),
			user_id: native.owner(f.native),
			epoch: f.native.registry.currentState().epoch,
			opened_at: f.time.wall,
			expires_at: f.time.wall + 120_000,
			challenge_id: null,
			statement_digest: null,
			consumed_at: null,
			mac: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		f.time.wall += 1_000;
		f.time.mono += 1_500.25;
		expect(f.records.find(f.device.peer, id)).toEqual({
			id,
			operation,
			targetDigest: review.digest,
			expiresAt: review.expiresAt,
			remainingMs: 118_499,
		});
		expect(f.current().account.mode).toBe("read_only");
	});

	it("belongs to the device that asked, not to another approver of the same owner", async () => {
		const f = await setup();
		const owner = await f.reconfirm("desktop");
		const id = f.open(owner);
		const unknown = refused("NOT_FOUND");
		expect(refusal(() => f.records.find(f.device.peer, id))).toEqual(unknown);
		expect(refusal(() => f.records.find(f.device.peer, newId()))).toEqual(unknown);
		expect(refusal(() => issueAdmin(f, id))).toEqual(unknown);
		expect(count(f, "native_admin_challenges")).toBe(0);
		// The account operation alone would have let any approver of this owner continue.
		expect(f.operations.review(f.device.peer, id).id).toBe(id);

		await f.accept(owner, id, envelope(issueAdmin(f, id, owner), owner));
		expect(f.current().account.mode).toBe("full");
	});

	it.each(["mobile", "cli"] as const)("is refused to a %s device", async (preset) => {
		const f = await setup();
		const owner = await f.reconfirm(preset);
		const id = f.open(owner);
		const execute = vi.fn();
		const request: OperationRequest = {
			kind: "account.mode-full",
			ids: [f.account.account.id],
		};
		const denied = refused("DEVICE_REFUSED", "FORBIDDEN");
		expect(refusal(() => f.records.open(f.device.peer, request, execute))).toEqual(denied);
		expect(refusal(() => f.records.find(f.device.peer, id))).toEqual(denied);
		expect(refusal(() => f.records.find(f.device.peer, newId()))).toEqual(denied);
		expect(refusal(() => issueAdmin(f, id))).toEqual(refused("UNAVAILABLE"));
		expect(row(f, id)?.challenge_id).toBeNull();
		expect(execute).not.toHaveBeenCalled();
	});

	it("is refused to a device waiting for confirmation and to an unknown one", async () => {
		const f = await setup();
		const id = f.open(await f.succeed());
		for (const device of [f.device, await native.device(f.native)]) {
			expect(refusal(() => f.open(device)).wire).toBe("FORBIDDEN");
			expect(refusal(() => f.records.find(device.peer, id)).wire).toBe("FORBIDDEN");
		}
		expect(count(f, "pending_admin_operations")).toBe(1);
	});

	it("dies with its device: a revoked requester can neither read, challenge nor approve it", async () => {
		const f = await setup();
		const owner = await f.reconfirm("desktop");
		const id = f.open(f.device);
		const signed = envelope(issueAdmin(f, id), f.device);
		const target = native.idOf(f.device);
		const proof = await f.native.pins.verify(
			native.owner(f.native),
			native.PIN,
			revokePinScope(target),
		);
		f.native.store.write((tx) =>
			f.native.registry.revoke(tx, target, { kind: "device", id: native.idOf(owner), proof }),
		);
		const denied = refused("DEVICE_REFUSED", "FORBIDDEN");
		expect(refusal(() => f.records.find(f.device.peer, id))).toEqual(denied);
		expect(refusal(() => f.open(f.device))).toEqual(denied);
		expect(refusal(() => issueAdmin(f, id))).toEqual(refused("UNAVAILABLE"));
		expect(await refusalOf(f.challenges.accept(f.device.peer, "admin.v1", signed))).toEqual(denied);
		expect(row(f, id)?.consumed_at).toBeNull();
		expect(f.current().account.mode).toBe("read_only");
	});

	it("does not follow its device into a new epoch", async () => {
		const f = await setup();
		const id = f.open();
		const owner = await f.reconfirm("desktop");
		expect(refusal(() => f.records.find(f.device.peer, id))).toEqual(refused("STALE"));
		expect(refusal(() => issueAdmin(f, id)).wire).toBe("STALE");
		expect(refusal(() => f.records.find(owner.peer, id))).toEqual(refused("NOT_FOUND"));
	});

	it.each([
		["the wall clock passes its expiry", { wall: 120_001, mono: 0 }],
		["two minutes pass although the wall clock was held", { wall: 0, mono: 120_001 }],
		["the wall clock is set back", { wall: -1, mono: 1 }],
	])("ends when %s", async (_name, passed) => {
		const f = await setup();
		f.time.mono = 50;
		const id = f.open();
		f.time.wall += 120_000;
		f.time.mono += 120_000;
		expect(f.records.find(f.device.peer, id).remainingMs).toBe(0);
		f.time.wall += passed.wall - 120_000;
		f.time.mono += passed.mono - 120_000;
		expect(refusal(() => f.records.find(f.device.peer, id))).toEqual(refused("STALE"));
		expect(refusal(() => issueAdmin(f, id)).wire).toBe("STALE");
		expect(row(f, id)?.challenge_id).toBeNull();
	});

	it("cannot be kept alive by a challenge taken in its last second", async () => {
		const f = await setup();
		const id = f.open();
		f.time.wall += PENDING_ADMIN_TTL_MS - 1_000;
		f.time.mono += PENDING_ADMIN_TTL_MS - 1_000;
		const signed = envelope(issueAdmin(f, id), f.device);
		f.time.wall += 1_001;
		f.time.mono += 1_001;
		expect((await refusalOf(f.challenges.accept(f.device.peer, "admin.v1", signed))).wire).toBe(
			"STALE",
		);
		expect(row(f, id)?.consumed_at).toBeNull();
		expect(f.current().account.mode).toBe("read_only");
	});
});

describe("approving a pending operation", () => {
	it("needs the signature and PIN over its own challenge, and works once", async () => {
		const f = await setup();
		const id = f.open();
		const challenge = issueAdmin(f, id);
		const bound = row(f, id);
		expect(bound?.challenge_id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
		expect(bound?.statement_digest).toMatch(/^[0-9a-f]{64}$/);
		expect(bound?.consumed_at).toBeNull();

		const signed = envelope(challenge, f.device);
		f.time.wall += 2_000;
		await f.accept(f.device, id, signed);
		expect(f.current().account.mode).toBe("full");
		expect(row(f, id)).toEqual({
			...bound,
			consumed_at: f.time.wall,
			mac: expect.not.stringMatching(bound?.mac ?? ""),
		});

		expect((await refusalOf(f.challenges.accept(f.device.peer, "admin.v1", signed))).wire).toBe(
			"CHALLENGE_INVALID",
		);
		expect(refusal(() => issueAdmin(f, id)).wire).toBe("STALE");
		expect(refusal(() => f.records.find(f.device.peer, id))).toEqual(refused("STALE"));
	});

	it("changes the account once when the same approval arrives twice at once", async () => {
		const f = await setup();
		const before = f.current().generation;
		const id = f.open();
		const signed = envelope(issueAdmin(f, id), f.device);
		const outcomes = await Promise.allSettled(
			[signed, signed].map((value) => f.challenges.accept(f.device.peer, "admin.v1", value)),
		);
		expect(outcomes.map(({ status }) => status).toSorted()).toEqual(["fulfilled", "rejected"]);
		expect(f.current().generation).toBe(before + 1);
	});

	it.each([
		["a wrong PIN", "PIN_INVALID", (signed: SignedEnvelope) => ({ ...signed, pin: "111222" })],
		["a changed signature", "SIGNATURE_INVALID", misSigned],
	])("stays pending after %s, which spends only the challenge", async (_name, code, change) => {
		const f = await setup();
		const id = f.open();
		const signed = envelope(issueAdmin(f, id), f.device);
		const accept = async (value: SignedEnvelope) =>
			(await refusalOf(f.challenges.accept(f.device.peer, "admin.v1", value))).wire;
		expect(await accept(change(signed))).toBe(code);
		expect(await accept(signed)).toBe("CHALLENGE_INVALID");
		expect(row(f, id)?.consumed_at).toBeNull();
		expect(f.current().account.mode).toBe("read_only");
		await f.accept(f.device, id, envelope(issueAdmin(f, id), f.device));
		expect(f.current().account.mode).toBe("full");
	});

	it("answers only to its newest challenge", async () => {
		const f = await setup();
		const id = f.open();
		const first = issueAdmin(f, id);
		const earlier = row(f, id)?.challenge_id;
		const second = issueAdmin(f, id);
		expect(row(f, id)?.challenge_id).not.toBe(earlier);
		expect(
			(await refusalOf(f.challenges.accept(f.device.peer, "admin.v1", envelope(first, f.device))))
				.wire,
		).toBe("CHALLENGE_INVALID");
		await f.accept(f.device, id, envelope(second, f.device));
	});

	it("refuses a signed statement naming another operation, digest or kind", async () => {
		const f = await setup();
		const other = f.createAccount().account.id;
		const id = f.open();
		const second = f.open(f.device, other);
		for (const change of [
			{ op: second },
			{ digest: "0".repeat(64) },
			{ kind: "account.disconnect" },
		]) {
			const forged = envelope(issueAdmin(f, id), f.device, native.PIN, change);
			expect((await refusalOf(f.challenges.accept(f.device.peer, "admin.v1", forged))).wire).toBe(
				"CHALLENGE_INVALID",
			);
			expect(row(f, id)?.consumed_at).toBeNull();
			expect(row(f, second)?.consumed_at).toBeNull();
		}
		expect(f.current().account.mode).toBe("read_only");
		expect(f.current(other).account.mode).toBe("read_only");
	});

	it("takes only its own challenge, and only with a statement about itself", async () => {
		const f = await setup();
		const id = f.open();
		const bytes = Buffer.from(issueAdmin(f, id).statement, "base64url");
		const bound = row(f, id);
		if (!bound?.challenge_id) throw new Error("DYTEST challenge missing");
		const own = {
			id: bound.challenge_id,
			kind: "admin.v1",
			target: id,
			device: bound.device_id,
			user: bound.user_id,
			epoch: bound.epoch,
			bytes,
		};
		const about = (change: object) => ({
			bytes: Buffer.from(canonicalize({ ...parseStatement("admin.v1", bytes), ...change })),
		});
		const refuses = (step: "bind" | "consume", change: object): string =>
			refusal(() => f.native.store.write((tx) => f.records[step](tx, { ...own, ...change }))).code;
		for (const change of [
			about({ op: newId() }),
			about({ digest: "0".repeat(64) }),
			about({ kind: "account.disconnect" }),
			{ kind: "pair-confirm.v1" },
			{ user: newId() },
			{ epoch: bound.epoch + 1 },
		])
			for (const step of ["bind", "consume"] as const)
				expect(refuses(step, change), `${step} ${JSON.stringify(change)}`).toBe("STALE");
		for (const step of ["bind", "consume"] as const)
			expect(refuses(step, { device: newId() })).toBe("NOT_FOUND");
		expect(refuses("consume", { id: newId() })).toBe("CHALLENGE_INVALID");
		expect(refuses("consume", about({ nonce: Buffer.alloc(16).toString("base64url") }))).toBe(
			"CHALLENGE_INVALID",
		);
		expect(row(f, id)).toEqual(bound);
		f.native.store.write((tx) => f.records.consume(tx, own));
		expect(row(f, id)?.consumed_at).toBe(f.time.wall);
		// Spent, but settle() hasn't made the records forget it yet.
		for (const step of ["bind", "consume"] as const) expect(refuses(step, {})).toBe("STALE");
		expect(refusal(() => f.records.find(f.device.peer, id))).toEqual(refused("STALE"));
	});

	it("rolls back with the change it approves and can then be approved again", async () => {
		const f = await setup();
		const id = f.open();
		const signed = envelope(issueAdmin(f, id), f.device);
		f.native.store.write((tx) =>
			tx.run("UPDATE main.dytest_admin_faults SET final_op=1 WHERE singleton=1"),
		);
		expect((await refusalOf(f.challenges.accept(f.device.peer, "admin.v1", signed))).wire).toBe(
			"UNAVAILABLE",
		);
		expect(row(f, id)?.consumed_at).toBeNull();
		expect(f.current().account.mode).toBe("read_only");
		f.native.store.write((tx) =>
			tx.run("UPDATE main.dytest_admin_faults SET final_op=0 WHERE singleton=1"),
		);
		await f.accept(f.device, id, envelope(issueAdmin(f, id), f.device));
		expect(f.current().account.mode).toBe("full");
	});
});

describe("the stored record", () => {
	it("cannot be changed in place, and a change behind the hub's back is noticed", async () => {
		const f = await setup();
		const owner = await f.reconfirm("desktop");
		const other = f.createAccount().account.id;
		const id = f.open(owner);
		const saved = row(f, id);
		const forged: Record<string, string> = {
			operation: `'${canonicalize({ kind: "account.mode-full", ids: [other] })}'`,
			target_digest: `'${"0".repeat(64)}'`,
			device_id: `'${native.idOf(f.device)}'`,
			expires_at: "expires_at-1",
		};
		for (const [column, value] of Object.entries(forged))
			expect(() =>
				f.native.store.write((tx) =>
					tx.run(`UPDATE main.pending_admin_operations SET ${column}=${value} WHERE id=?`, [id]),
				),
			).toThrow();
		expect(row(f, id)).toEqual(saved);

		tamper(f, "DROP TRIGGER pending_admin_operations_fixed");
		for (const [column, value] of Object.entries(forged)) {
			tamper(f, `UPDATE pending_admin_operations SET ${column}=${value} WHERE id='${id}'`);
			for (const device of [owner, f.device]) {
				expect(refusal(() => f.records.find(device.peer, id))).toEqual(refused("UNAVAILABLE"));
				expect(refusal(() => issueAdmin(f, id, device)).wire).toBe("UNAVAILABLE");
			}
			tamper(
				f,
				`UPDATE pending_admin_operations SET operation='${saved?.operation}',target_digest='${saved?.target_digest}',device_id='${saved?.device_id}',expires_at=${saved?.expires_at} WHERE id='${id}'`,
			);
			expect(f.records.find(owner.peer, id).id).toBe(id);
		}
		expect(count(f, "native_admin_challenges")).toBe(0);
	});

	it("does not come back when an older genuine copy replaces a spent one", async () => {
		const f = await setup();
		const id = f.open();
		const fresh = row(f, id);
		await f.accept(f.device, id, envelope(issueAdmin(f, id), f.device));
		expect(() =>
			f.native.store.write((tx) =>
				tx.run("UPDATE main.pending_admin_operations SET consumed_at=NULL WHERE id=?", [id]),
			),
		).toThrow();
		tamper(
			f,
			`DROP TRIGGER pending_admin_operations_final; UPDATE pending_admin_operations SET challenge_id=NULL,statement_digest=NULL,consumed_at=NULL,mac='${fresh?.mac}'`,
		);
		expect(row(f, id)).toEqual(fresh);
		expect(refusal(() => f.records.find(f.device.peer, id))).toEqual(refused("STALE"));
		expect(refusal(() => issueAdmin(f, id)).wire).toBe("STALE");
	});

	it("opens nothing when the hub stops between the operation and its record", async () => {
		const f = await setup();
		tamper(
			f,
			"CREATE TRIGGER dytest_unrecorded BEFORE INSERT ON pending_admin_operations BEGIN SELECT RAISE(ABORT,'DYTEST stop'); END",
		);
		expect(refusal(() => f.open())).toEqual(refused("UNAVAILABLE"));
		expect(count(f, "pending_admin_operations")).toBe(0);
		const orphan = f.native.store.read(
			(db) => db.get<{ id: string }>("SELECT id FROM main.native_admin_operations")?.id,
		);
		if (!orphan) throw new Error("DYTEST orphan missing");
		expect(refusal(() => f.records.find(f.device.peer, orphan))).toEqual(refused("NOT_FOUND"));
		expect(refusal(() => issueAdmin(f, orphan))).toEqual(refused("NOT_FOUND"));
		expect(count(f, "native_admin_challenges")).toBe(0);
	});

	it("gives a restarted hub nothing to approve and is cleared a day after it expired", async () => {
		const f = await setup();
		const spent = f.open(f.device, f.createAccount().account.id);
		await f.accept(f.device, spent, envelope(issueAdmin(f, spent), f.device));
		const id = f.open();
		const signed = envelope(issueAdmin(f, id), f.device);
		const next = f.restart();
		expect(refusal(() => next.records.find(f.device.peer, id))).toEqual(refused("STALE"));
		expect(refusal(() => next.challenges.issue(f.device.peer, { kind: "admin.v1", id })).wire).toBe(
			"STALE",
		);
		expect((await refusalOf(next.challenges.accept(f.device.peer, "admin.v1", signed))).wire).toBe(
			"CHALLENGE_INVALID",
		);
		expect(f.current().account.mode).toBe("read_only");

		const request: OperationRequest = {
			kind: "account.mode-full",
			ids: [f.account.account.id],
		};
		const again = (): string =>
			next.records.open(f.device.peer, request, () =>
				openNativeAdminOperation(f.operations, f.device.peer, request),
			);
		f.time.wall += DAY_MS + PENDING_ADMIN_TTL_MS;
		f.time.mono += DAY_MS + PENDING_ADMIN_TTL_MS;
		again();
		expect(row(f, id)).toBeDefined();
		f.time.wall += 1;
		again();
		expect(row(f, id)).toBeUndefined();
		expect(row(f, spent)?.consumed_at).toEqual(expect.any(Number));
	});
});

describe("the records service", () => {
	it("limits what one device can leave open", async () => {
		const f = await setup();
		for (let index = 0; index < MAX_DEVICE_PENDING_ADMIN; index++) f.open();
		const execute = vi.fn();
		const request: OperationRequest = {
			kind: "account.mode-full",
			ids: [f.account.account.id],
		};
		expect(refusal(() => f.records.open(f.device.peer, request, execute))).toEqual(
			refused("UNAVAILABLE"),
		);
		expect(execute).not.toHaveBeenCalled();
		expect(count(f, "pending_admin_operations")).toBe(MAX_DEVICE_PENDING_ADMIN);
		f.time.wall += PENDING_ADMIN_TTL_MS + 1;
		f.time.mono += PENDING_ADMIN_TTL_MS + 1;
		expect(f.records.find(f.device.peer, f.open()).remainingMs).toBe(PENDING_ADMIN_TTL_MS);
	});

	it("limits what all devices together can leave open", async () => {
		const f = await setup();
		const request: OperationRequest = {
			kind: "account.mode-full",
			ids: [f.account.account.id],
		};
		const review = openNativeAdminOperation(f.operations, f.device.peer, request);
		const open = (device: TestDevice): string =>
			f.records.open(device.peer, request, () => ({ ...review, id: newId() }));
		let device = f.device;
		for (let opened = 0; opened < MAX_PENDING_ADMIN; opened += MAX_DEVICE_PENDING_ADMIN) {
			for (let own = 0; own < MAX_DEVICE_PENDING_ADMIN; own++) open(device);
			device = await f.succeed();
		}
		expect(refusal(() => open(device))).toEqual(refused("UNAVAILABLE"));
		expect(count(f, "pending_admin_operations")).toBe(MAX_PENDING_ADMIN);
	}, 120_000);

	it.each([
		[
			"is revoked",
			(f: Fixture) => {
				f.native.store.write((tx) =>
					revokeDuringRecovery(f.native.registry, tx, native.idOf(f.device)),
				);
			},
			refused("DEVICE_REFUSED", "FORBIDDEN"),
		],
		[
			"is confirmed again after a restore",
			(f: Fixture) => {
				f.native.store.write((tx) => {
					advanceEpochForRestore(f.native.registry, tx);
					tx.run("UPDATE main.device_authority SET bootstrap_done=1");
					tx.run("UPDATE main.devices SET confirmed_epoch=confirmed_epoch+1");
				});
			},
			refused("STALE"),
		],
		[
			"runs out of time",
			(f: Fixture) => {
				f.time.mono += PENDING_ADMIN_TTL_MS + 1;
			},
			refused("STALE"),
		],
	])(
		"records nothing when the requester %s while the operation opens",
		async (_name, change, expected) => {
			const f = await setup();
			const request: OperationRequest = {
				kind: "account.mode-full",
				ids: [f.account.account.id],
			};
			const open = () =>
				f.records.open(f.device.peer, request, () => {
					const review = openNativeAdminOperation(f.operations, f.device.peer, request);
					change(f);
					return review;
				});
			expect(refusal(open)).toEqual(expected);
			expect(count(f, "native_admin_operations")).toBe(1);
			expect(count(f, "pending_admin_operations")).toBe(0);
		},
	);

	it("records nothing when the reviewed subject is not the requested one", async () => {
		const f = await setup();
		const other = f.createAccount().account.id;
		const request: OperationRequest = {
			kind: "account.mode-full",
			ids: [f.account.account.id],
		};
		expect(
			refusal(() =>
				f.records.open(f.device.peer, request, () =>
					openNativeAdminOperation(f.operations, f.device.peer, { ...request, ids: [other] }),
				),
			),
		).toEqual(refused("UNAVAILABLE"));
		expect(count(f, "pending_admin_operations")).toBe(0);
	});

	it("serves only the store and key it was made for", async () => {
		const f = await setup();
		const g = await setup();
		assertPendingAdminRecords(f.records, f.native.store);
		for (const [value, store] of [
			[f.records, g.native.store],
			[{ ...f.records }, f.native.store],
			[new Proxy(f.records, {}), f.native.store],
			[null, f.native.store],
		] as const)
			expect(refusal(() => assertPendingAdminRecords(value, store))).toEqual(
				refused("UNAVAILABLE"),
			);
		const parts = {
			store: f.native.store,
			masterKey: f.native.key,
			authorizer: f.native.authorizer,
			clock: f.clock,
		};
		for (const wrong of [
			{ masterKey: g.native.key },
			{ authorizer: g.native.authorizer },
			{ store: new Proxy(f.native.store, {}) },
		])
			expect(refusal(() => createPendingAdminRecords({ ...parts, ...wrong })).wire).toBe(
				"UNAVAILABLE",
			);
	});

	it("refuses everything once locked", async () => {
		const f = await setup();
		const id = f.open();
		f.records.lock();
		expect(refusal(() => f.records.find(f.device.peer, id)).wire).toBe("UNAVAILABLE");
		expect(refusal(() => f.open()).wire).toBe("UNAVAILABLE");
		expect(refusal(() => issueAdmin(f, id)).wire).toBe("UNAVAILABLE");
		expect(refusal(() => assertPendingAdminRecords(f.records, f.native.store)).wire).toBe(
			"UNAVAILABLE",
		);
		expect(count(f, "native_admin_challenges")).toBe(0);
	});
});
