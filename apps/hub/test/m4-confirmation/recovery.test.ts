import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
		const { id } = await recovery().start(code);
		const remaining = () => recovery().statusFromCli()?.remainingMs;
		await run(10 * HOUR);
		expect(remaining()).toBe(14 * HOUR);
		clock.wall += 2 * DAY;
		await run(HOUR);
		expect(remaining()).toBe(13 * HOUR);
		clock.wall -= 2 * DAY;
		await run(HOUR);
		// The step back cost one timer; what is not saved yet shows up within five minutes.
		expect(remaining()).toBe(12 * HOUR + 5 * MINUTE);
		clock.advance(10 * HOUR);
		await settle();
		expect(remaining()).toBe(12 * HOUR - 45_000);

		await hub.restart();
		clock.advance(3 * DAY);
		await settle();
		expect(remaining()).toBe(12 * HOUR - 45_000);
		await hub.serve(() => run(HOUR));
		expect(remaining()).toBe(11 * HOUR - 45_000);
		const request = { code, device: hub.owner.id, sas: "000000" };
		expect(await refusal(() => recovery().complete(request))).toBe("RECOVERY_WAITING");

		recovery().resume();
		recovery().resume();
		await run(11 * HOUR - MINUTE);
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

	it("takes no wait from a changed, replayed, forgotten or restored request", async () => {
		const code = await enroll();
		const { store } = hub.session;
		const { revocation } = hub.authority;
		const columns = "singleton,id,epoch,started_at,waited_ms,audit_seq,mac";
		const expectNone = async (): Promise<void> => {
			expect(recovery().status(hub.owner.device.peer)).toBeUndefined();
			expect(await refusal(() => revocation.revokeFromCli(hub.owner.id))).toBe("LAST_APPROVER");
			const request = { code, device: hub.owner.id, sas: "000000" };
			expect(await refusal(() => recovery().complete(request))).toBe("RECOVERY_NOT_STARTED");
		};
		await recovery().start(code);
		store.write((tx) => {
			tx.run("UPDATE main.device_recovery SET waited_ms=?", [DAY]);
		});
		await expectNone();

		expect((await recovery().start(code)).remainingMs).toBe(DAY);
		await run(DAY);
		expect(recovery().statusFromCli()?.state).toBe("ready");
		const ready = store.read((db) =>
			db.get<Record<string, string | number>>(`SELECT ${columns} FROM main.device_recovery`),
		);
		expect(recovery().cancelFromCli()).toBe(true);
		store.write((tx) => {
			tx.run(
				`INSERT INTO main.device_recovery(${columns}) VALUES(?,?,?,?,?,?,?)`,
				Object.values(ready ?? {}),
			);
		});
		await expectNone();

		await recovery().start(code);
		clock.wall += 30 * DAY;
		expect(recovery().statusFromCli()?.state).toBe("waiting");
		clock.wall += 1;
		await expectNone();

		await recovery().start(code);
		store.write((tx) => advanceEpochForRestore(hub.session.devices, tx));
		expect(recovery().statusFromCli()).toBeUndefined();
		expect(await refusal(() => recovery().start(code))).toBe("NOT_BOOTSTRAPPED");
	});
});
