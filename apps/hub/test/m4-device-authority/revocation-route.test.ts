import { once } from "node:events";
import { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import { FakeClock } from "../kernel/fake-clock.ts";
import type { DeviceHub, PairedDevice } from "../m4-confirmation/fixture.ts";
import type { RunningHub } from "../m4-device-routes/running.ts";

requireLoopbackNetworkGuard();
const [
	{ deviceHub, PIN, WRONG_PIN },
	{ seedItem, storedItem },
	{ closeRunning, dial, openStream },
	{ ask, enrollRecovery, RECOVERY, refused, REVOKE, startRequest },
	{ nativeDeviceAuthority },
] = await Promise.all([
	import("../m4-confirmation/fixture.ts"),
	import("../m4-confirmation/outbox-rows.ts"),
	import("../m4-device-routes/running.ts"),
	import("./asking.ts"),
	import("../../src/lifecycle/session.ts"),
]);

const UNKNOWN = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const FORBIDDEN = refused("403", "FORBIDDEN");
const done = (reapproval = 0) => ({ status: "200", body: { revoked: true, reapproval } });
const unchanged = { status: "200", body: { revoked: false, reapproval: 0 } };
const revocations = (hub: DeviceHub): number =>
	hub.audit().filter((action) => action === "device.revoked").length;
const refusal = (answer: string, by: PairedDevice, device: string) => ({
	action: `device.revocation_refused.${answer}`,
	actor: `device ${by.id}`,
	refs: JSON.stringify({ device }),
});
/** Every refused PIN in the audit log. */
const refusals = ({ session }: DeviceHub): ReturnType<typeof refusal>[] =>
	session.store.read((db) =>
		db.all(
			"SELECT action,actor_kind || ' ' || actor_id AS actor,refs FROM main.audit_events WHERE action GLOB 'device.revocation_refused.*' ORDER BY seq",
		),
	);

describe("revoking a device from another device", { concurrent: false }, () => {
	let hub: DeviceHub;
	let clock: FakeClock;
	const approver = async (): Promise<PairedDevice> => {
		const device = await hub.pair();
		await hub.confirm(hub.owner, device);
		return device;
	};
	const readOnly = async (): Promise<PairedDevice> => {
		const device = await hub.pair();
		const { id, sas } = device;
		await hub.authority.confirmation.confirmFromCli({ device: id, sas, pin: PIN });
		return device;
	};
	const revoke = (port: number, by: PairedDevice, device: string, pin = PIN) =>
		ask(port, by.client, "POST", REVOKE, { device, pin });
	const serve = (work: (running: RunningHub) => Promise<void>) =>
		hub.serve(async (running) => {
			try {
				await work(running);
			} finally {
				await closeRunning();
			}
		});
	beforeEach(async () => {
		clock = new FakeClock(Date.now());
		hub = await deviceHub({ clock });
	});
	afterEach(async () => {
		await hub.close();
	});

	it("ends its connections, returns its approvals and tells the other devices", async () => {
		const lost = await approver();
		const item = seedItem(hub, "SCHEDULED", lost.id);
		await serve(async ({ port, session }) => {
			const idle = await dial(port, session.hid, lost.client);
			const ended = once(idle.socket, "close");
			const stream = await openStream(port, lost.client);
			const watching = await openStream(port, hub.owner.client);
			const asking = await startRequest(port, session.hid, lost.client, REVOKE, {
				device: hub.owner.id,
				pin: PIN,
			});
			const seen = watching.frames.length;

			expect(await revoke(port, hub.owner, lost.id)).toEqual(done(1));
			asking.finish();
			await Promise.all([ended, stream.closed, asking.closed]);
			expect(asking.received()).toBe("");
			await vi.waitFor(
				() =>
					expect(watching.frames.slice(seen).filter(({ type }) => type === "event")).toEqual([
						expect.objectContaining({ kind: "devices.changed", ids: [lost.id] }),
					]),
				10_000,
			);
			expect(JSON.stringify(watching.frames)).not.toContain(PIN);

			expect(await revoke(port, hub.owner, lost.id)).toEqual(unchanged);
			expect(await revoke(port, lost, hub.owner.id)).toEqual(FORBIDDEN);
		});
		expect(revocations(hub)).toBe(1);
		expect(storedItem(hub, item)).toMatchObject({
			state: "NEEDS_REAPPROVAL",
			approval: "approver_revoked",
		});
	});

	it("answers a device that revokes itself, and ends its other connections at once", async () => {
		const leaving = await approver();
		await serve(async ({ port, session }) => {
			const idle = await dial(port, session.hid, leaving.client);
			const ended = once(idle.socket, "close");
			const stream = await openStream(port, leaving.client);
			expect(await revoke(port, leaving, leaving.id)).toEqual(done());
			await Promise.all([ended, stream.closed]);
			expect(await revoke(port, leaving, leaving.id)).toEqual(FORBIDDEN);
		});
		expect(revocations(hub)).toBe(1);
	});

	it("needs the PIN and locks it after five wrong ones, for every device", async () => {
		const [lost, other] = [await approver(), await approver()];
		await serve(async ({ port }) => {
			for (let attempt = 1; attempt < 5; attempt++)
				expect(await revoke(port, hub.owner, lost.id, WRONG_PIN)).toEqual(
					refused("403", "PIN_INVALID"),
				);
			const locked = refused("429", "PIN_LOCKED");
			expect(await revoke(port, hub.owner, lost.id, WRONG_PIN)).toEqual(locked);
			expect(await revoke(port, hub.owner, lost.id)).toEqual(locked);
			expect(await revoke(port, other, lost.id)).toEqual(locked);
			// Changing the clock doesn't shorten the lock of a running hub.
			clock.advance(15 * 60_000);
			expect(await revoke(port, other, lost.id)).toEqual(locked);
		});
		await serve(async ({ port }) => {
			expect(await revoke(port, other, lost.id)).toEqual(done());
		});
		expect(revocations(hub)).toBe(1);
	});

	it("records each refused PIN with the device that sent it, also while the PIN is locked", async () => {
		const [lost, other] = [await approver(), await approver()];
		const wrong = refused("403", "PIN_INVALID");
		const locked = refused("429", "PIN_LOCKED");
		await serve(async ({ port }) => {
			for (const [by, device, pin, answer] of [
				[hub.owner, lost.id, WRONG_PIN, wrong],
				[other, UNKNOWN, WRONG_PIN, wrong],
				[other, hub.owner.id, WRONG_PIN, wrong],
				[lost, lost.id, WRONG_PIN, wrong],
				[other, lost.id, WRONG_PIN, locked],
				[hub.owner, other.id, PIN, locked],
			] as const)
				expect(await revoke(port, by, device, pin)).toEqual(answer);
		});
		expect(refusals(hub)).toEqual([
			refusal("pin_invalid", hub.owner, lost.id),
			refusal("pin_invalid", other, UNKNOWN),
			refusal("pin_invalid", other, hub.owner.id),
			refusal("pin_invalid", lost, lost.id),
			refusal("pin_locked", other, lost.id),
			refusal("pin_locked", hub.owner, other.id),
		]);
		expect(revocations(hub)).toBe(0);
	});

	it("refuses a malformed or oversized request without checking its PIN", async () => {
		const lost = await approver();
		await serve(async ({ port }) => {
			const send = (method: "GET" | "POST", body?: unknown) =>
				ask(port, hub.owner.client, method, REVOKE, body);
			const invalid = refused("400", "INVALID_REQUEST");
			for (const body of [
				undefined,
				{ device: lost.id },
				{ pin: WRONG_PIN },
				{ device: "phone", pin: WRONG_PIN },
				{ device: lost.id, pin: Number(WRONG_PIN) },
				{ device: lost.id, pin: WRONG_PIN, reason: "lost" },
			])
				expect(await send("POST", body)).toEqual(invalid);
			expect(await send("GET")).toEqual(invalid);
			const oversized = { device: lost.id, pin: WRONG_PIN, reason: "x".repeat(1024) };
			expect(await send("POST", oversized)).toEqual(refused("413", "TOO_LARGE"));
			expect(await revoke(port, hub.owner, lost.id)).toEqual(done());
		});
		expect(hub.audit()).not.toContain("pin.failed");
		expect(refusals(hub)).toEqual([]);
	});

	it("keeps the last approver, and refuses a device without the right", async () => {
		const reader = await readOnly();
		const pending = await hub.pair();
		const before = hub.audit();
		await serve(async ({ port }) => {
			expect(await revoke(port, hub.owner, hub.owner.id)).toEqual(FORBIDDEN);
			// Without the right no PIN is checked, so these six can't lock it.
			for (const asking of [reader, pending])
				for (const device of [hub.owner.id, asking.id, UNKNOWN])
					expect(await revoke(port, asking, device, WRONG_PIN)).toEqual(FORBIDDEN);
			expect(await revoke(port, hub.owner, UNKNOWN)).toEqual(refused("404", "NOT_FOUND"));
			for (const waiting of [reader, pending])
				expect(await revoke(port, hub.owner, waiting.id)).toEqual(done());
		});
		expect(hub.held(hub.owner)).toContain("approve");
		expect(revocations(hub)).toBe(2);
		expect(hub.audit().slice(before.length)).not.toContain("pin.failed");
		expect(refusals(hub)).toEqual([]);
	});

	it("lets the last approver leave once a recovery is running", async () => {
		const code = await enrollRecovery(hub.session);
		await serve(async ({ port, session }) => {
			const { recovery } = nativeDeviceAuthority(session);
			expect(await revoke(port, hub.owner, hub.owner.id)).toEqual(FORBIDDEN);
			await recovery.start(code);
			expect(await revoke(port, hub.owner, hub.owner.id)).toEqual(done());
			expect(await ask(port, hub.owner.client, "GET", RECOVERY)).toEqual(FORBIDDEN);
			expect(recovery.statusFromCli()?.state).toBe("waiting");
		});
		expect(revocations(hub)).toBe(1);
	});

	it("lets only one of two devices win when both revoke at once", async () => {
		const [lost, other] = [await approver(), await approver()];
		await serve(async ({ port }) => {
			const answers = await Promise.all([
				revoke(port, hub.owner, lost.id),
				revoke(port, other, lost.id),
			]);
			expect(answers).toEqual(expect.arrayContaining([done(), unchanged]));
			// The slower one may find its connection closed instead of an answer.
			const each = await Promise.allSettled([
				revoke(port, hub.owner, other.id),
				revoke(port, other, hub.owner.id),
			]);
			expect(
				each.filter((result) => result.status === "fulfilled" && result.value.status === "200"),
			).toHaveLength(1);
		});
		expect(revocations(hub)).toBe(2);
	});

	it("overwrites the received PIN, whether it accepts or refuses the request", async () => {
		const lost = await approver();
		const joined: Buffer[] = [];
		const parts: Uint8Array[] = [];
		const concat = Buffer.concat;
		await serve(async ({ port }) => {
			const spy = vi.spyOn(Buffer, "concat").mockImplementation((list, length) => {
				const whole = concat(list, length);
				if (whole.includes(`"pin":"`) && !whole.includes("HTTP/1.1")) {
					joined.push(whole);
					parts.push(...list);
				}
				return whole;
			});
			try {
				expect(await revoke(port, hub.owner, lost.id, WRONG_PIN)).toEqual(
					refused("403", "PIN_INVALID"),
				);
				expect(await revoke(port, hub.owner, "phone")).toEqual(refused("400", "INVALID_REQUEST"));
				expect(await revoke(port, hub.owner, lost.id)).toEqual(done());
			} finally {
				spy.mockRestore();
			}
		});
		expect(joined).toHaveLength(3);
		for (const bytes of [...joined, ...parts]) expect(bytes.every((byte) => byte === 0)).toBe(true);
	});

	it("overwrites a PIN also when it refuses the request unread or never gets the rest of it", async () => {
		const reader = await readOnly();
		const parts: Buffer[] = [];
		const { push } = Readable.prototype;
		const spy = vi.spyOn(Readable.prototype, "push").mockImplementation(function (
			this: Readable,
			part: unknown,
			encoding?: BufferEncoding,
		) {
			if (this instanceof IncomingMessage && Buffer.isBuffer(part) && part.includes(PIN))
				parts.push(part);
			return push.call(this, part, encoding);
		});
		const body = { device: hub.owner.id, pin: PIN };
		try {
			await serve(async ({ port, session }) => {
				expect(await ask(port, reader.client, "POST", REVOKE, body)).toEqual(FORBIDDEN);
				const oversized = { ...body, reason: "x".repeat(1024) };
				expect(await ask(port, hub.owner.client, "POST", REVOKE, oversized)).toEqual(
					refused("413", "TOO_LARGE"),
				);
				const { client } = hub.owner;
				const asking = await startRequest(port, session.hid, client, REVOKE, body);
				await vi.waitFor(() => expect(parts).toHaveLength(3), 10_000);
				expect(parts[2]?.includes(PIN)).toBe(true);
				asking.drop();
				await vi.waitFor(
					() =>
						expect(parts.map((part) => part.every((byte) => byte === 0))).toEqual([
							true,
							true,
							true,
						]),
					10_000,
				);
			});
		} finally {
			spy.mockRestore();
		}
		expect(revocations(hub)).toBe(0);
	});
});
