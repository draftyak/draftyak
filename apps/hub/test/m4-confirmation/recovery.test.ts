import { once } from "node:events";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import { FakeClock, settle } from "../kernel/fake-clock.ts";
import type { DeviceHub, PairedDevice } from "./fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ deviceHub, PIN, refusal },
	{ seedItem, storedItem },
	{ createNativeEventPageReader },
	{ advanceEpochForRestore },
	{ nativeBackupRecovery },
	{ formatRecoveryCode, generateRecoveryCode },
] = await Promise.all([
	import("./fixture.ts"),
	import("./outbox-rows.ts"),
	import("../../src/api/events.ts"),
	import("../../src/identity/devices.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../../src/recovery/recovery-code.ts"),
]);

const DESKTOP = ["read", "draft", "organize", "approve", "admin"];
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const otherCode = (): string => formatRecoveryCode(generateRecoveryCode());

describe("recovering without an approver", { concurrent: false }, () => {
	let hub: DeviceHub;
	let clock: FakeClock;
	const recovery = () => hub.authority.recovery;
	const enroll = async (): Promise<string> => {
		const bytes = generateRecoveryCode();
		const code = formatRecoveryCode(bytes);
		await nativeBackupRecovery(hub.session).enroll(bytes);
		return code;
	};
	const readOnly = async (): Promise<PairedDevice> => {
		const device = await hub.pair();
		const { id, sas } = device;
		await hub.authority.confirmation.confirmFromCli({ device: id, sas, pin: PIN });
		return device;
	};
	/** Lets the hub run, one timer at a time. */
	const run = async (ms: number): Promise<void> => {
		for (let left = ms; left > 0; left -= 15_000) {
			clock.advance(Math.min(15_000, left));
			await settle(1);
		}
	};
	const revokeLastFromCli = () =>
		refusal(() => hub.authority.revocation.revokeFromCli(hub.owner.id));
	/** Names the owner's device, so a ready request would refuse it for being confirmed already. */
	const complete = (code: string) =>
		refusal(() => recovery().complete({ code, device: hub.owner.id, sas: "000000" }));
	const expectNone = async (code: string): Promise<void> => {
		expect(recovery().status(hub.owner.device.peer)).toBeUndefined();
		expect(await revokeLastFromCli()).toBe("LAST_APPROVER");
		expect(await complete(code)).toBe("RECOVERY_NOT_STARTED");
	};
	beforeEach(async () => {
		clock = new FakeClock(Date.now());
		hub = await deviceHub({ clock });
	});
	afterEach(async () => {
		await hub.close();
	});

	it("starts only with the recovery code and alerts every device", async () => {
		expect(await refusal(() => recovery().start(otherCode()))).toBe("RECOVERY_UNAVAILABLE");
		const code = await enroll();
		const reader = await readOnly();
		const pending = await hub.pair();
		const events = createNativeEventPageReader(hub.session);
		const page = (after: string | null) =>
			events.read(reader.device.peer, Buffer.from(canonicalize({ after })));
		const { nextCursor } = page(null);
		const before = hub.audit();
		for (const wrong of [otherCode(), "", `${code}A`, PIN, undefined, { toString: () => code }])
			expect(await refusal(() => recovery().start(wrong))).toBe("RECOVERY_CODE_INVALID");
		expect(recovery().statusFromCli()).toBeUndefined();
		expect(hub.audit()).toEqual(before);

		const [first, again] = await Promise.all([
			recovery().start(code),
			recovery().start(code.toLowerCase()),
		]);
		expect(first).toEqual({
			id: expect.stringMatching(/^[0-9A-Z]{26}$/),
			state: "waiting",
			startedAt: clock.wall,
			remainingMs: DAY,
			lapsesAt: clock.wall + 30 * DAY,
		});
		expect(again).toEqual(first);
		expect(hub.audit().slice(before.length)).toEqual(["recovery.started"]);
		expect(page(nextCursor).frames.slice(1)).toEqual([
			expect.objectContaining({ kind: "recovery.changed", ids: [first.id] }),
		]);
		events.close();
		for (const { device } of [hub.owner, reader])
			expect(recovery().status(device.peer)).toEqual(first);
		expect(await refusal(() => recovery().status(pending.device.peer))).toBe("DEVICE_PENDING");
	});

	it("stops when an approver says so, and then protects the last approver again", async () => {
		const code = await enroll();
		const reader = await readOnly();
		const { revocation } = hub.authority;
		await recovery().start(code);
		expect(await refusal(() => recovery().cancel(reader.device.peer))).toBe("CAPABILITY_MISSING");
		expect(recovery().cancel(hub.owner.device.peer)).toBe(true);
		expect(recovery().cancel(hub.owner.device.peer)).toBe(false);
		expect(recovery().status(reader.device.peer)).toBeUndefined();
		expect(await refusal(() => revocation.revokeFromCli(hub.owner.id))).toBe("LAST_APPROVER");

		await recovery().start(code);
		await run(HOUR);
		expect(recovery().cancelFromCli()).toBe(true);
		expect((await recovery().start(code)).remainingMs).toBe(DAY);
		expect(hub.audit().filter((action) => action.startsWith("recovery."))).toEqual([
			"recovery.started",
			"recovery.cancelled",
			"recovery.started",
			"recovery.cancelled",
			"recovery.started",
		]);
		expect(hub.events("recovery.changed")).toHaveLength(5);
	});

	it("waits a day of running time that sleep, clock changes and restarts can't shorten", async () => {
		const code = await enroll();
		const { id, startedAt } = await recovery().start(code);
		const remaining = () => recovery().statusFromCli()?.remainingMs;
		await run(10 * HOUR);
		expect(remaining()).toBe(14 * HOUR);
		clock.wall += 2 * DAY;
		await run(HOUR);
		expect(remaining()).toBe(13 * HOUR);
		clock.wall -= 3 * DAY;
		await run(HOUR);
		// The step back cost one timer; what is not saved yet shows up within five minutes.
		expect(remaining()).toBe(12 * HOUR + 5 * MINUTE);
		// The whole sleep counts as one timer.
		clock.advance(10 * HOUR);
		await settle();
		expect(remaining()).toBe(12 * HOUR);

		// The hub also goes on counting when it starts with a clock from before the request.
		await hub.serve(() => run(HOUR));
		expect(clock.wall).toBeLessThan(startedAt);
		expect(remaining()).toBe(11 * HOUR);
		clock.advance(3 * DAY);
		await settle();
		expect(remaining()).toBe(11 * HOUR);
		expect(await complete(code)).toBe("RECOVERY_WAITING");

		recovery().resume();
		recovery().resume();
		await run(11 * HOUR - 15_000);
		expect(recovery().statusFromCli()?.state).toBe("waiting");
		await run(15_000);
		expect(recovery().statusFromCli()).toMatchObject({ id, state: "ready", remainingMs: 0 });
		expect(hub.audit().at(-1)).toBe("recovery.ready");
		expect(hub.events("recovery.changed")).toHaveLength(2);
	});

	it("replaces a lost last approver after the day, with the code and a compared device", async () => {
		const code = await enroll();
		const candidate = await hub.pair();
		const item = seedItem(hub, "APPROVED", hub.owner.id);
		const { revocation } = hub.authority;
		expect(await refusal(() => revocation.revokeFromCli(hub.owner.id))).toBe("LAST_APPROVER");
		await recovery().start(code);
		expect(revocation.revokeFromCli(hub.owner.id)).toEqual({ revoked: true, reapproval: 1 });
		expect(hub.held(hub.owner)).toEqual([]);
		expect(storedItem(hub, item)).toMatchObject({
			state: "NEEDS_REAPPROVAL",
			approval: "approver_revoked",
		});

		const request = { code, device: candidate.id, sas: candidate.sas };
		expect(await refusal(() => recovery().complete(request))).toBe("RECOVERY_WAITING");
		await run(DAY);
		for (const [changed, refused] of [
			[{ code: otherCode() }, "RECOVERY_CODE_INVALID"],
			[{ sas: candidate.sas === "000000" ? "000001" : "000000" }, "STATEMENT_MISMATCH"],
			[{ device: "01DYTEST000000000000000000" }, "DEVICE_UNKNOWN"],
			[{ device: hub.owner.id }, "DEVICE_REVOKED"],
			[{ preset: "desktop" }, "CANDIDATE_INVALID"],
		] as const)
			expect(await refusal(() => recovery().complete({ ...request, ...changed }))).toBe(refused);
		expect(hub.held(candidate)).toEqual([]);

		const settled = hub.audit();
		const outcomes = await Promise.allSettled([
			recovery().complete(request),
			recovery().complete(request),
		]);
		expect(outcomes).toEqual([
			{ status: "fulfilled", value: { device: candidate.id, capabilities: DESKTOP } },
			{ status: "rejected", reason: expect.objectContaining({ code: "RECOVERY_NOT_STARTED" }) },
		]);
		expect(hub.held(candidate)).toEqual(DESKTOP);
		expect(hub.audit().slice(settled.length)).toEqual(["device.recovered", "recovery.completed"]);
		expect(hub.events("devices.changed").at(-1)?.ids).toEqual([candidate.id]);
		expect(recovery().status(candidate.device.peer)).toBeUndefined();
		expect(await refusal(() => revocation.revokeFromCli(candidate.id))).toBe("LAST_APPROVER");
		const next = await hub.pair(candidate);
		await hub.confirm(candidate, next);
		expect(hub.held(next)).toEqual(DESKTOP);
	});

	it("cuts off the device named with the code as it starts, the last approver too", async () => {
		const code = await enroll();
		const reader = await readOnly();
		const item = seedItem(hub, "APPROVED", hub.owner.id);
		const before = hub.audit();
		for (const [given, lost, refused] of [
			[otherCode(), hub.owner.id, "RECOVERY_CODE_INVALID"],
			[code, "01DYTEST000000000000000000", "DEVICE_UNKNOWN"],
			[code, "", "DEVICE_UNKNOWN"],
			[code, null, "CANDIDATE_INVALID"],
			[code, { toString: () => hub.owner.id }, "CANDIDATE_INVALID"],
		] as const)
			expect(await refusal(() => recovery().start(given, lost))).toBe(refused);
		// Nothing starts without the device either.
		expect(recovery().statusFromCli()).toBeUndefined();
		expect(hub.audit()).toEqual(before);
		expect(hub.held(hub.owner)).toEqual(DESKTOP);

		const ended = once(hub.owner.client.socket, "close");
		const started = await recovery().start(code, hub.owner.id);
		expect(started).toMatchObject({ state: "waiting", remainingMs: DAY });
		expect(hub.held(hub.owner)).toEqual([]);
		await ended;
		expect(storedItem(hub, item)).toMatchObject({
			state: "NEEDS_REAPPROVAL",
			approval: "approver_revoked",
		});
		expect(hub.audit().slice(before.length, before.length + 2)).toEqual([
			"recovery.started",
			"device.revoked",
		]);

		await run(HOUR);
		// A recovery that runs already goes on, and the device goes all the same.
		expect(await recovery().start(code, reader.id)).toEqual({ ...started, remainingMs: 23 * HOUR });
		expect(hub.held(reader)).toEqual([]);
	});

	it("cuts off that device also when a message or an approval of it is damaged", async () => {
		const code = await enroll();
		const [message, approval, sound] = [
			seedItem(hub, "APPROVED", hub.owner.id),
			seedItem(hub, "SCHEDULED", hub.owner.id),
			seedItem(hub, "RETRY_WAIT", hub.owner.id),
		];
		hub.session.store.write((tx) => {
			const tag = "0".repeat(64);
			tx.run("UPDATE main.outbox SET mac=? WHERE id=?", [tag, message.outbox]);
			tx.run("UPDATE main.approvals SET mac=? WHERE id=?", [tag, approval.approval]);
		});
		expect(await recovery().start(code, hub.owner.id)).toMatchObject({ state: "waiting" });
		expect(hub.held(hub.owner)).toEqual([]);
		expect(storedItem(hub, sound).state).toBe("NEEDS_REAPPROVAL");
		const states = hub.session.store.read((db) =>
			[message, approval].map(({ outbox }) =>
				db.get("SELECT state FROM main.outbox WHERE id=?", [outbox]),
			),
		);
		expect(states).toEqual([{ state: "CANCELLED" }, { state: "NEEDS_REAPPROVAL" }]);
	});

	it("never adds an approver while another one is still there", async () => {
		const code = await enroll();
		const candidate = await hub.pair();
		await recovery().start(code);
		await run(DAY);
		const settled = hub.audit();
		const request = { code, device: candidate.id, sas: candidate.sas };
		expect(await refusal(() => recovery().complete(request))).toBe("APPROVER_EXISTS");
		expect([hub.held(candidate), hub.held(hub.owner)]).toEqual([[], DESKTOP]);
		expect(hub.audit()).toEqual(settled);
		expect(recovery().statusFromCli()?.state).toBe("ready");
	});

	it("ends a lapsed request for good, so a clock set back can't bring it back", async () => {
		const code = await enroll();
		const { peer } = hub.owner.device;
		const ways = [
			async () => expect(recovery().status(peer)).toBeUndefined(),
			async () => expect(recovery().cancel(peer)).toBe(false),
			async () => expect(await revokeLastFromCli()).toBe("LAST_APPROVER"),
			async () => expect(await complete(code)).toBe("RECOVERY_NOT_STARTED"),
			async () => recovery().resume(),
			async () => run(5 * MINUTE),
		];
		for (const [index, notice] of ways.entries()) {
			await recovery().start(code);
			if (index === 0) await run(DAY);
			clock.wall += 30 * DAY + 1;
			await notice();
			clock.wall -= 30 * DAY + 1;
			expect(recovery().statusFromCli(), `way ${index}`).toBeUndefined();
		}
		await expectNone(code);
		const lapses = hub.session.store.read((db) =>
			db.all("SELECT actor_kind FROM main.audit_events WHERE action='recovery.lapsed'"),
		);
		expect(lapses).toEqual(ways.map(() => ({ actor_kind: "hub" })));
		expect(hub.events("recovery.changed")).toHaveLength(2 * ways.length + 1);

		// It can also lapse after the hub has looked, while the decision is being made.
		const { id, lapsesAt } = await recovery().start(code);
		clock.wall = lapsesAt + 1;
		vi.spyOn(clock, "wallMs").mockReturnValueOnce(lapsesAt);
		expect(await revokeLastFromCli()).toBe("LAST_APPROVER");
		clock.wall = lapsesAt;
		expect(recovery().statusFromCli()?.id).toBe(id);
	});

	it("decides nothing by a clock from before the start, but lets an approver stop it", async () => {
		const code = await enroll();
		const { peer } = hub.owner.device;
		const { id, startedAt } = await recovery().start(code);
		await run(DAY);
		clock.wall = startedAt - 1;
		expect(await revokeLastFromCli()).toBe("LAST_APPROVER");
		expect(await complete(code)).toBe("RECOVERY_NOT_STARTED");
		clock.wall = startedAt;
		expect(await complete(code)).toBe("CANDIDATE_NOT_PENDING");

		clock.wall = startedAt - 1;
		expect(recovery().status(peer)?.id).toBe(id);
		expect(recovery().cancel(peer)).toBe(true);
		clock.wall = startedAt;
		await expectNone(code);

		await recovery().start(code);
		await run(HOUR);
		clock.wall -= DAY;
		expect(await recovery().start(code)).toMatchObject({
			startedAt: clock.wall,
			remainingMs: DAY,
		});
	});

	it("lets the last approver revoke itself only while a recovery is in progress", async () => {
		const code = await enroll();
		const second = await hub.pair();
		await hub.confirm(hub.owner, second);
		const leave = ({ id, device }: PairedDevice) =>
			hub.authority.revocation.revoke(device.peer, { device: id, pin: PIN });
		// Both see another approver when they ask, and only one of them may go.
		const outcomes = await Promise.allSettled([leave(hub.owner), leave(second)]);
		expect(outcomes).toContainEqual({
			status: "fulfilled",
			value: { revoked: true, reapproval: 0 },
		});
		expect(outcomes).toContainEqual({
			status: "rejected",
			reason: expect.objectContaining({ code: "LAST_APPROVER" }),
		});
		const last = outcomes[0]?.status === "rejected" ? hub.owner : second;
		expect(hub.held(last)).toEqual(DESKTOP);

		await recovery().start(code);
		expect(await leave(last)).toEqual({ revoked: true, reapproval: 0 });
		expect(hub.held(last)).toEqual([]);
		expect(recovery().statusFromCli()?.state).toBe("waiting");
	});

	it("takes no wait from a changed, replayed, forgotten or restored request", async () => {
		const code = await enroll();
		const { store } = hub.session;
		const columns = "singleton,id,epoch,started_at,waited_ms,audit_seq,mac";
		const saved = () =>
			store.read((db) =>
				db.get<Record<string, string | number>>(`SELECT ${columns} FROM main.device_recovery`),
			);
		const replay = (row: ReturnType<typeof saved>): void =>
			store.write((tx) => {
				tx.run(
					`INSERT INTO main.device_recovery(${columns}) VALUES(?,?,?,?,?,?,?)`,
					Object.values(row ?? {}),
				);
			});
		await recovery().start(code);
		store.write((tx) => {
			tx.run("UPDATE main.device_recovery SET waited_ms=?", [DAY]);
		});
		await expectNone(code);

		expect((await recovery().start(code)).remainingMs).toBe(DAY);
		await run(DAY);
		expect(recovery().statusFromCli()?.state).toBe("ready");
		const ready = saved();
		expect(recovery().cancelFromCli()).toBe(true);
		replay(ready);
		await expectNone(code);

		await recovery().start(code);
		const forgotten = saved();
		clock.wall += 30 * DAY;
		expect(recovery().statusFromCli()?.state).toBe("waiting");
		clock.wall += 1;
		await expectNone(code);
		clock.wall -= 1;
		replay(forgotten);
		await expectNone(code);

		await recovery().start(code);
		store.write((tx) => advanceEpochForRestore(hub.session.devices, tx));
		expect(recovery().statusFromCli()).toBeUndefined();
		expect(await refusal(() => recovery().start(code))).toBe("NOT_BOOTSTRAPPED");
	});
});
