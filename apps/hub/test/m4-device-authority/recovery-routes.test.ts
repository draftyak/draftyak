import type { EventFrame } from "@draftyak/protocol/device-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeDeviceRecovery } from "../../src/identity/device-recovery/index.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import { FakeClock, settle } from "../kernel/fake-clock.ts";
import type { DeviceHub, PairedDevice } from "../m4-confirmation/fixture.ts";
import type { EventStream } from "../m4-device-routes/running.ts";
import type { FakeDeviceIdentity } from "../support/fake-device/client.ts";
import type { Answer } from "./asking.ts";

requireLoopbackNetworkGuard();
const [
	{ deviceHub, PIN },
	{ closeRunning, openStream },
	{ answered, ask, CANCEL, enrollRecovery, RECOVERY, refused, run },
	{ nativeDeviceAuthority },
] = await Promise.all([
	import("../m4-confirmation/fixture.ts"),
	import("../m4-device-routes/running.ts"),
	import("./asking.ts"),
	import("../../src/lifecycle/session.ts"),
]);

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const FORBIDDEN = refused("403", "FORBIDDEN");
const INVALID = refused("400", "INVALID_REQUEST");
const NONE = answered({ recovery: null });
type EventOnly = Extract<EventFrame, { type: "event" }>;
const eventsOf = (stream: EventStream): EventOnly[] =>
	stream.frames.filter((frame) => frame.type === "event");

describe("a recovery as other devices see it", { concurrent: false }, () => {
	let hub: DeviceHub;
	let clock: FakeClock;
	let code: string;
	let reader: PairedDevice;
	const serve = (
		work: (port: number, recovery: NativeDeviceRecovery) => Promise<void>,
	): Promise<void> =>
		hub.serve(async ({ port, session }) => {
			try {
				await work(port, nativeDeviceAuthority(session).recovery);
			} finally {
				await closeRunning();
			}
		});
	const status = (port: number, device: FakeDeviceIdentity): Promise<Answer> =>
		ask(port, device, "GET", RECOVERY);
	const cancel = (port: number, device: FakeDeviceIdentity): Promise<Answer> =>
		ask(port, device, "POST", CANCEL, {});
	beforeEach(async () => {
		clock = new FakeClock(Date.now());
		hub = await deviceHub({ clock });
		code = await enrollRecovery(hub.session);
		reader = await hub.pair();
		const { id, sas } = reader;
		await hub.authority.confirmation.confirmFromCli({ device: id, sas, pin: PIN });
	});
	afterEach(async () => {
		await hub.close();
	});

	it("is shown to every confirmed device, and any approver stops it", async () => {
		const pending = await hub.pair();
		const unknown = await hub.connect();
		const confirmed = [hub.owner.client, reader.client];
		await serve(async (port, recovery) => {
			const outsiders = (): Promise<Answer[]> =>
				Promise.all(
					[pending.client, unknown.client].flatMap((device) => [
						status(port, device),
						cancel(port, device),
					]),
				);
			for (const device of confirmed) expect(await status(port, device)).toEqual(NONE);
			expect(await cancel(port, hub.owner.client)).toEqual(answered({ cancelled: false }));
			const before = await outsiders();
			expect(before).toEqual(Array(4).fill(FORBIDDEN));

			const started = await recovery.start(code);
			for (const device of confirmed)
				expect(await status(port, device)).toEqual(answered({ recovery: started }));
			// A device without the right gets the same answers as before the recovery.
			expect(await outsiders()).toEqual(before);
			expect(await cancel(port, reader.client)).toEqual(FORBIDDEN);
			for (const [method, target, body] of [
				["GET", RECOVERY, {}],
				["POST", RECOVERY, {}],
				["GET", CANCEL, undefined],
				["POST", CANCEL, { recovery: started.id }],
				["POST", CANCEL, []],
			] as const)
				expect(await ask(port, hub.owner.client, method, target, body)).toEqual(INVALID);
			const oversized = { reason: "x".repeat(1024) };
			expect(await ask(port, hub.owner.client, "POST", CANCEL, oversized)).toEqual(
				refused("413", "TOO_LARGE"),
			);
			expect(recovery.statusFromCli()).toEqual(started);

			const both = await Promise.all([
				cancel(port, hub.owner.client),
				cancel(port, hub.owner.client),
			]);
			expect(both).toEqual(
				expect.arrayContaining([answered({ cancelled: true }), answered({ cancelled: false })]),
			);
			for (const device of confirmed) expect(await status(port, device)).toEqual(NONE);
		});
		expect(hub.audit().filter((action) => action.startsWith("recovery."))).toEqual([
			"recovery.started",
			"recovery.cancelled",
		]);
	});

	it("sends one event for each step, with IDs only, also after a reconnect", async () => {
		await serve(async (port, recovery) => {
			let cursor: string | null = null;
			/** Every event of this stream: at least so many, and none in the moment after them. */
			const collect = async (stream: EventStream, count: number): Promise<EventOnly[]> => {
				await vi.waitFor(
					() => expect(eventsOf(stream).length).toBeGreaterThanOrEqual(count),
					10_000,
				);
				await new Promise((resolve) => setTimeout(resolve, 200));
				cursor = eventsOf(stream).at(-1)?.cursor ?? cursor;
				return eventsOf(stream);
			};
			const changed = (...ids: string[]) =>
				ids.map((id) => ({
					type: "event",
					cursor: expect.any(String),
					kind: "recovery.changed",
					ids: [id],
				}));
			const before = await openStream(port, reader.client);
			const first = await recovery.start(code);
			expect(await cancel(port, hub.owner.client)).toEqual(answered({ cancelled: true }));
			const second = await recovery.start(code);
			// Asking again starts nothing, so it sends nothing.
			expect(await recovery.start(code)).toEqual(second);
			expect(await collect(before, 3)).toEqual(changed(first.id, first.id, second.id));
			await before.close();

			// The device is away when the wait ends, and hears of it once when it is back.
			await run(clock, DAY + 10 * MINUTE);
			expect(recovery.statusFromCli()).toMatchObject({ id: second.id, state: "ready" });
			const after = await openStream(port, reader.client, cursor);
			expect(await collect(after, 1)).toEqual(changed(second.id));
			await run(clock, 10 * MINUTE);
			expect(await collect(after, 1)).toHaveLength(1);
			expect(await cancel(port, hub.owner.client)).toEqual(answered({ cancelled: true }));

			// A lapse is noticed, and sent once, when the hub next looks at the recovery.
			const lapsing = await recovery.start(code);
			clock.wall = lapsing.lapsesAt + 1;
			expect(await status(port, reader.client)).toEqual(NONE);
			expect(await status(port, reader.client)).toEqual(NONE);
			expect(await collect(after, 4)).toEqual(
				changed(second.id, second.id, lapsing.id, lapsing.id),
			);
		});
	});

	it("counts running time only, across clock jumps and a restart, until it is ready", async () => {
		const { recovery } = hub.authority;
		const { id } = await recovery.start(code);
		await run(clock, DAY - 2 * MINUTE);
		clock.wall += 2 * DAY;
		await hub.restart();
		await serve(async (port) => {
			const remaining = async (): Promise<unknown> => {
				const { body } = await status(port, reader.client);
				return (body as { recovery: { remainingMs: number } }).recovery.remainingMs;
			};
			const before = await remaining();
			clock.wall += 2 * DAY;
			clock.advance(3 * DAY);
			await settle();
			expect(await remaining()).toBe(before);
			await run(clock, 6 * MINUTE);
			await run(clock, 6 * MINUTE);
			expect(await status(port, hub.owner.client)).toEqual(
				answered({ recovery: expect.objectContaining({ id, state: "ready", remainingMs: 0 }) }),
			);
		});
	});
});
