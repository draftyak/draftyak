import { PairingResult } from "@draftyak/protocol/pairing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NativeDeviceAuthority } from "../../src/identity/device-confirmation/session-authority.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import { FakeClock } from "../kernel/fake-clock.ts";
import type { DeviceHub, PairedDevice } from "../m4-confirmation/fixture.ts";
import type { RunningHub } from "../m4-device-routes/running.ts";

requireLoopbackNetworkGuard();
const [
	{ decodePairingPayload, pairingEkm, pairingSas },
	{ candidateRequest, exchange, pairingRequest },
	{ pairingExchange },
	{ deviceHub, PIN, refusal },
	{ closeRunning },
	{ changeListeners, heldPort },
	{ openFakeDevice },
	{ answered, ask, CANCEL, enrollRecovery, RECOVERY, run },
	{ nativeDeviceAuthority, nativePairingWindows },
] = await Promise.all([
	import("@draftyak/protocol/pairing"),
	import("../api/device/route-helpers.ts"),
	import("../identity/original-session-admin-fixture.ts"),
	import("../m4-confirmation/fixture.ts"),
	import("../m4-device-routes/running.ts"),
	import("../m4-pairing/admin-listeners.ts"),
	import("../support/fake-device/client.ts"),
	import("./asking.ts"),
	import("../../src/lifecycle/session.ts"),
]);

const DESKTOP = ["read", "draft", "organize", "approve", "admin"];
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

describe("the one pairing window of a recovery", { concurrent: false }, () => {
	let hub: DeviceHub;
	let clock: FakeClock;
	let code: string;
	const recovery = () => hub.authority.recovery;
	const open = async (): Promise<string> => (await recovery().openWindow()).pairingCode;
	const refusedWindow = (): Promise<string> => refusal(open);
	/** A recovery that has waited its day on a hub whose last approver is gone. */
	const ready = async (): Promise<void> => {
		await recovery().start(code);
		hub.authority.revocation.revokeFromCli(hub.owner.id);
		await run(clock, DAY);
		expect(recovery().statusFromCli()?.state).toBe("ready");
	};
	const serve = (
		work: (running: RunningHub, authority: NativeDeviceAuthority) => Promise<void>,
	): Promise<void> =>
		hub.serve(async (running) => {
			try {
				await work(running, nativeDeviceAuthority(running.session));
			} finally {
				await closeRunning();
			}
		});
	const readOnly = async (): Promise<PairedDevice> => {
		const device = await hub.pair();
		const { id, sas } = device;
		await hub.authority.confirmation.confirmFromCli({ device: id, sas, pin: PIN });
		return device;
	};
	beforeEach(async () => {
		clock = new FakeClock(Date.now());
		hub = await deviceHub({ clock });
		code = await enrollRecovery(hub.session);
	});
	afterEach(async () => {
		await hub.close();
	});

	it("replaces a lost phone, from the start on the hub's computer to the new approver", async () => {
		const lost = hub.owner.client;
		const { id } = await recovery().start(code);
		expect(hub.authority.revocation.revokeFromCli(hub.owner.id).revoked).toBe(true);
		await run(clock, DAY - MINUTE);
		await serve(async ({ port, session }, { confirmation, recovery: running }) => {
			await run(clock, 10 * MINUTE);
			const { pairingCode } = await running.openWindow();
			const payload = decodePairingPayload(pairingCode, Date.now());
			expect(payload).toMatchObject({
				hid: session.hid,
				addr: [`127.0.0.1:${port}`],
				role: "device",
			});
			const phone = await openFakeDevice({ port, hid: session.hid });
			const { claim, reveal } = pairingExchange(phone, pairingCode);
			const claimed = await exchange(phone, candidateRequest(port, "claim", claim), true);
			const { deviceId, nh } = PairingResult.parse(JSON.parse(claimed.body.toString("utf8")));
			const { nd } = JSON.parse(reveal.toString("utf8")) as { nd: string };
			const sas = pairingSas(
				pairingEkm(phone.socket, payload.pid),
				Buffer.from(nd, "base64url"),
				Buffer.from(nh, "base64url"),
			);
			expect((await exchange(phone, candidateRequest(port, "reveal", reveal))).status).toBe(204);
			expect(confirmation.pending(deviceId)).toMatchObject({ device: deviceId, sas });
			expect((await ask(port, phone, "GET", RECOVERY)).status).toBe("403");

			expect(await running.complete({ code, device: deviceId, sas })).toEqual({
				device: deviceId,
				capabilities: DESKTOP,
			});
			expect(await ask(port, phone, "GET", RECOVERY)).toEqual(answered({ recovery: null }));
			expect(await ask(port, phone, "POST", CANCEL, {})).toEqual(answered({ cancelled: false }));
			expect((await ask(port, lost, "GET", RECOVERY)).status).toBe("403");
			expect(await refusal(() => running.openWindow())).toBe("RECOVERY_NOT_STARTED");
		});
		expect(hub.audit().filter((action) => action.startsWith("recovery."))).toEqual([
			"recovery.started",
			"recovery.ready",
			"recovery.window_opened",
			"recovery.completed",
		]);
		expect(hub.events("recovery.changed")).toEqual(
			Array(3).fill({ ids: [id], dataClass: "hub.state" }),
		);
	});

	it("needs a finished wait and no approver, and opens once for each recovery", async () => {
		expect(await refusedWindow()).toBe("RECOVERY_NOT_STARTED");
		await recovery().start(code);
		expect(await refusedWindow()).toBe("RECOVERY_WAITING");
		await run(clock, DAY);
		expect(await refusedWindow()).toBe("APPROVER_EXISTS");
		expect(hub.audit()).not.toContain("recovery.window_opened");

		hub.authority.revocation.revokeFromCli(hub.owner.id);
		const both = await Promise.allSettled([recovery().openWindow(), recovery().openWindow()]);
		expect(both).toEqual([
			{ status: "fulfilled", value: { pairingCode: expect.any(String) } },
			{ status: "rejected", reason: expect.objectContaining({ code: "RECOVERY_WINDOW_USED" }) },
		]);
		await hub.restart();
		expect(await refusedWindow()).toBe("RECOVERY_WINDOW_USED");
		expect(hub.audit().filter((action) => action === "recovery.window_opened")).toHaveLength(1);

		expect(recovery().cancelFromCli()).toBe(true);
		expect(await refusedWindow()).toBe("RECOVERY_NOT_STARTED");
		await recovery().start(code);
		expect(await refusedWindow()).toBe("RECOVERY_WAITING");
	});

	it("is never opened by a device", async () => {
		const reader = await readOnly();
		await ready();
		await serve(async ({ port, session }, { recovery: running }) => {
			const body = Buffer.from(JSON.stringify({ role: "device", pin: PIN }));
			for (const identity of [reader.client, hub.owner.client]) {
				const device = await openFakeDevice({ port, hid: session.hid }, identity);
				const answer = await exchange(device, pairingRequest(port, body));
				expect([answer.status, JSON.parse(answer.body.toString("utf8"))]).toEqual([
					403,
					{ code: "FORBIDDEN" },
				]);
			}
			expect(Object.keys(await nativePairingWindows(session))).toEqual(["open", "claim", "reveal"]);
			expect(running.statusFromCli()?.state).toBe("ready");
			expect(await running.openWindow()).toEqual({ pairingCode: expect.any(String) });
		});
	});

	it("is gone as soon as the recovery is cancelled or lapses", async () => {
		const closed = "PAIR_WINDOW_CLOSED";
		const recorded = (): number =>
			hub.session.store.read(
				(db) =>
					db.get<{ n: number }>(
						"SELECT count(*) AS n FROM main.devices WHERE claim_window='pairing'",
					)?.n ?? -1,
			);
		const pairing = async (): Promise<{ claim(): unknown; reveal(): unknown }> => {
			const windows = await nativePairingWindows(hub.session);
			const { client, device } = await hub.connect();
			const { claim, reveal } = pairingExchange(client, await open());
			return {
				claim: () => windows.claim(device.peer, claim),
				reveal: () => windows.reveal(device.peer, reveal),
			};
		};
		await ready();
		const cancelled = await pairing();
		expect(recovery().cancelFromCli()).toBe(true);
		expect(await refusal(cancelled.claim)).toBe(closed);

		// The next recovery has its own window, and loses it between the claim and the reveal.
		const { lapsesAt } = await recovery().start(code);
		await run(clock, DAY);
		const lapsing = await pairing();
		lapsing.claim();
		clock.wall = lapsesAt + 1;
		expect(await refusal(lapsing.reveal)).toBe(closed);
		expect(await refusedWindow()).toBe("RECOVERY_NOT_STARTED");
		expect(recorded()).toBe(0);
	});

	it("leads to the advertised addresses, and isn't used up while none can be reached", async () => {
		const held = await heldPort();
		await held.release();
		const name = `hub.home.arpa:${held.port}`;
		await changeListeners(hub.session, { kind: "bind", address: "127.0.0.1", port: held.port });
		await changeListeners(hub.session, { kind: "advertise", addresses: [name] });
		await ready();
		expect(await refusedWindow()).toBe("WINDOW_UNAVAILABLE");
		await serve(async (_, { recovery: running }) => {
			const { pairingCode } = await running.openWindow();
			expect(decodePairingPayload(pairingCode, Date.now()).addr).toEqual([name]);
		});
	});
});
