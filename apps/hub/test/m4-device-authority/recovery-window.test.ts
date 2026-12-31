import { PairingResult } from "@draftyak/protocol/pairing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeDeviceAuthority } from "../../src/identity/device-confirmation/session-authority.ts";
import type { NativeDeviceRecovery } from "../../src/identity/device-recovery/index.ts";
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
	{ openEncrypted },
	{ nativeBinding },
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
	import("../../src/store/open.ts"),
	import("../lifecycle/session-helpers.ts"),
]);

// While it's away, the loopback address counts as one of a network that this computer has left.
const network = vi.hoisted(() => ({ away: false }));
vi.mock("node:os", async (original) => {
	const os = await original<typeof import("node:os")>();
	return { ...os, networkInterfaces: () => (network.away ? {} : os.networkInterfaces()) };
});
vi.mock("../../src/plugins/broker/network/address-facts.ts", async (original) => {
	type Actual = typeof import("../../src/plugins/broker/network/address-facts.ts");
	const actual = await original<Actual>();
	const addressFacts: Actual["addressFacts"] = (address) => {
		const facts = actual.addressFacts(address);
		return network.away ? { ...facts, locality: "private" } : facts;
	};
	return { ...actual, addressFacts };
});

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
	const addresses = async (window: ReturnType<NativeDeviceRecovery["openWindow"]>) =>
		decodePairingPayload((await window).pairingCode, Date.now()).addr;
	/** A recovery that has waited its day on a hub whose last approver is gone. */
	const ready = async (): Promise<void> => {
		await recovery().start(code);
		hub.authority.revocation.revokeFromCli(hub.owner.id);
		await run(clock, DAY);
		expect(recovery().statusFromCli()?.state).toBe("ready");
	};
	/** Each recovery has one window, so another window takes another recovery. */
	const again = async (running: NativeDeviceRecovery): Promise<void> => {
		expect(await refusal(() => running.openWindow())).toBe("RECOVERY_WINDOW_USED");
		running.cancelFromCli();
		await running.start(code);
		await run(clock, DAY);
	};
	const listenAt = async (port: number): Promise<string> => {
		await changeListeners(hub.session, { kind: "bind", address: "127.0.0.1", port });
		return `127.0.0.1:${port}`;
	};
	const freePort = async (): Promise<number> => {
		const { port, release } = await heldPort();
		await release();
		return port;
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
		network.away = false;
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
			// Whoever has the lost phone may have the code too; its claim leaves the only window open.
			const old = await openFakeDevice({ port, hid: session.hid }, lost);
			const stale = pairingExchange(old, pairingCode).claim;
			const closed = await exchange(old, candidateRequest(port, "claim", stale));
			expect([closed.status, JSON.parse(closed.body.toString("utf8"))]).toEqual([
				403,
				{ code: "PAIR_WINDOW_CLOSED" },
			]);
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
			const announced = session.store.read((db) =>
				db.get<{ ids: string }>(
					"SELECT ids FROM events WHERE kind='devices.changed' ORDER BY seq DESC LIMIT 1",
				),
			);
			expect(announced).toEqual({ ids: JSON.stringify([deviceId]) });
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

	it("isn't opened by a clock that jumps, neither back before the start nor back from a lapse", async () => {
		const at = clock.wall;
		await ready();
		for (const wall of [at - 1, at + 30 * DAY + 1, at + DAY]) {
			clock.wall = wall;
			expect(await refusedWindow()).toBe("RECOVERY_NOT_STARTED");
		}
		expect(hub.audit()).not.toContain("recovery.window_opened");
	});

	it("stays used up when its audit entry is gone", async () => {
		await ready();
		await open();
		const { filename, key } = hub.transport;
		const store = openEncrypted({ filename, nativeBinding }, key);
		try {
			store.exec("DROP TRIGGER audit_no_delete");
			const entry = store.prepare("DELETE FROM audit_events WHERE action='recovery.window_opened'");
			expect(entry.run().changes).toBe(1);
		} finally {
			store.close();
		}
		expect(await refusedWindow()).toBe("UNAVAILABLE");
	});

	it("leads to the advertised addresses, and isn't used up while none can be reached", async () => {
		const port = await freePort();
		const name = `hub.home.arpa:${port}`;
		await listenAt(port);
		await changeListeners(hub.session, { kind: "advertise", addresses: [name] });
		await ready();
		expect(await refusedWindow()).toBe("WINDOW_UNAVAILABLE");
		await serve(async (_, { recovery: running }) => {
			expect(await addresses(running.openWindow())).toEqual([name]);
		});
	});

	it("leads to every added listener that is open while no advertised one is", async () => {
		const taken = await heldPort();
		const [port, unopened] = [await freePort(), await listenAt(taken.port)];
		const added = await listenAt(port);
		await ready();
		try {
			await serve(async ({ session }, { recovery: running }) => {
				const { pairingCode } = await running.openWindow();
				expect(decodePairingPayload(pairingCode, Date.now()).addr).toEqual([added]);
				const phone = await openFakeDevice({ port, hid: session.hid });
				const { claim } = pairingExchange(phone, pairingCode);
				const claimed = await exchange(phone, candidateRequest(port, "claim", claim), true);
				expect(claimed.status).toBe(200);

				await again(running);
				await changeListeners(session, { kind: "advertise", addresses: [unopened] });
				expect(await addresses(running.openWindow({ onHub: true }))).toEqual([added]);
			});
		} finally {
			await taken.release();
		}
	});

	it("isn't used up while the added address is gone, unless an app on the hub's computer will do", async () => {
		const added = await listenAt(await freePort());
		await changeListeners(hub.session, { kind: "advertise", addresses: [added] });
		await ready();
		await serve(async ({ port }, { recovery: running }) => {
			network.away = true;
			expect(await refusal(() => running.openWindow())).toBe("WINDOW_UNAVAILABLE");
			network.away = false;
			expect(await addresses(running.openWindow())).toEqual([added]);

			await again(running);
			network.away = true;
			expect(await addresses(running.openWindow({ onHub: true }))).toEqual([`127.0.0.1:${port}`]);
		});
	});
});
