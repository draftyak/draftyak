import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { DeviceHub, PairedDevice } from "../m4-confirmation/fixture.ts";
import type { RunningHub } from "../m4-device-routes/running.ts";

requireLoopbackNetworkGuard();
const [
	{ deviceHub, PIN, refusal },
	{ closeRunning, dial, openStream },
	{ answered, ask, refused, REVOKE, startRequest },
	{ APPROVER, DESKTOP, MOBILE, narrow, recorded, sign, writeRights },
] = await Promise.all([
	import("../m4-confirmation/fixture.ts"),
	import("../m4-device-routes/running.ts"),
	import("../m4-device-authority/asking.ts"),
	import("./rights.ts"),
]);

const PAUSE = "/device/v1/sync/pause";
const UNKNOWN = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const FORBIDDEN = refused("403", "FORBIDDEN");
const INVALID = refused("400", "INVALID_REQUEST");
const NOT_FOUND = refused("404", "NOT_FOUND");
const left = (capabilities: readonly string[]) => answered({ capabilities, reapproval: 0 });

describe("taking rights from a device", { concurrent: false }, () => {
	let hub: DeviceHub;
	const confirmed = async (preset: "desktop" | "mobile" = "desktop"): Promise<PairedDevice> => {
		const device = await hub.pair();
		await hub.confirm(hub.owner, device, preset);
		return device;
	};
	const serve = (work: (running: RunningHub) => Promise<void>) =>
		hub.serve(async (running) => {
			try {
				await work(running);
			} finally {
				await closeRunning();
			}
		});
	beforeEach(async () => {
		hub = await deviceHub();
	});
	afterEach(async () => {
		await hub.close();
	});

	it("holds at once on every connection and tells the other devices", async () => {
		const phone = await confirmed("mobile");
		await serve(async (running) => {
			const { port, session } = running;
			const idle = await dial(port, session.hid, phone.client);
			const ended = once(idle.socket, "close");
			const stream = await openStream(port, phone.client);
			const watching = await openStream(port, hub.owner.client);
			const resuming = { paused: false };
			expect(await ask(port, phone.client, "POST", PAUSE, resuming)).toEqual(answered(resuming));
			const asking = await startRequest(port, session.hid, phone.client, PAUSE, resuming);
			const seen = watching.frames.length;

			expect(await narrow(running, hub.owner, phone.id, ["read", "draft"])).toEqual(
				left(["read", "draft"]),
			);
			asking.finish();
			await Promise.all([ended, stream.closed, asking.closed]);
			expect(asking.received()).toBe("");
			await vi.waitFor(
				() =>
					expect(watching.frames.slice(seen).filter(({ type }) => type === "event")).toEqual([
						expect.objectContaining({ kind: "devices.changed", ids: [phone.id] }),
					]),
				10_000,
			);

			expect(await ask(port, phone.client, "POST", PAUSE, resuming)).toEqual(FORBIDDEN);
			expect(await ask(port, phone.client, "GET", "/device/v1/status")).toMatchObject({
				status: "200",
				body: { confirmed: true, capabilities: ["read", "draft"] },
			});
			// The same set again changes nothing and ends no connection.
			const kept = await openStream(port, phone.client);
			expect(await narrow(running, hub.owner, phone.id, ["draft", "read"])).toEqual(
				left(["read", "draft"]),
			);
			expect(kept.socket.readyState).toBe(kept.socket.OPEN);
		});
		// The hub has been closed and opened again in between.
		expect(hub.held(await hub.connect(phone.client))).toEqual(["read", "draft"]);
		expect(hub.held(hub.owner)).toEqual(DESKTOP);
		expect(recorded(hub)).toEqual([
			{
				action: "device.capabilities_removed.organize",
				actor: hub.owner.id,
				refs: { device: phone.id },
			},
		]);
		expect(hub.events("devices.changed").at(-1)).toEqual({
			ids: [phone.id],
			dataClass: "hub.state",
		});
	});

	it("lets no device change itself, and only an admin change another one", async () => {
		const [device, phone] = [await confirmed(), await confirmed("mobile")];
		const waiting = await hub.pair();
		const revoked = await confirmed();
		await hub.authority.revocation.revoke(hub.owner.device.peer, { device: revoked.id, pin: PIN });
		await serve(async (running) => {
			for (const itself of [hub.owner, device])
				for (const rights of [APPROVER, ["read"], DESKTOP])
					expect(await narrow(running, itself, itself.id, rights)).toEqual(FORBIDDEN);
			writeRights(running, device, 0b01111);
			for (const asking of [device, phone, waiting, revoked])
				for (const id of [hub.owner.id, phone.id, asking.id, UNKNOWN])
					expect(await narrow(running, asking, id, ["read"])).toEqual(FORBIDDEN);
			for (const id of [waiting.id, revoked.id, UNKNOWN])
				expect(await narrow(running, hub.owner, id, ["read"])).toEqual(NOT_FOUND);
		});
		expect(hub.held(hub.owner)).toEqual(DESKTOP);
		expect(recorded(hub)).toEqual([]);
	});

	it("gives no right and leaves no admin who can't approve", async () => {
		const [device, phone] = [await confirmed(), await confirmed("mobile")];
		await serve(async (running) => {
			for (const rights of [APPROVER, DESKTOP, ["read", "approve"]])
				expect(await narrow(running, hub.owner, phone.id, rights)).toEqual(FORBIDDEN);
			expect(await narrow(running, hub.owner, device.id, [...MOBILE, "admin"])).toEqual(FORBIDDEN);
		});
		expect(hub.held(await hub.connect(device.client))).toEqual(DESKTOP);
		expect(hub.held(await hub.connect(phone.client))).toEqual(MOBILE);
		expect(recorded(hub)).toEqual([]);
	});

	it("takes nothing from a device that can approve, however many there are", async () => {
		const device = await confirmed();
		const smaller = DESKTOP.flatMap((right) => [DESKTOP.filter((each) => each !== right), [right]]);
		const keepsAll = async () => {
			const told = hub.events("devices.changed");
			await serve(async (running) => {
				const stream = await openStream(running.port, device.client);
				for (const rights of smaller)
					expect(await narrow(running, hub.owner, device.id, rights), rights.join()).toEqual(
						FORBIDDEN,
					);
				expect(await narrow(running, hub.owner, device.id, DESKTOP)).toEqual(left(DESKTOP));
				expect(stream.socket.readyState).toBe(stream.socket.OPEN);
			});
			expect(hub.events("devices.changed")).toEqual(told);
		};
		await keepsAll();
		await confirmed();
		await keepsAll();
		expect(recorded(hub)).toEqual([]);
		expect(hub.authority.revocation.revokeFromCli(device.id)).toEqual({
			revoked: true,
			reapproval: 0,
		});
	});

	it("keeps every approver an admin, so the last one still administers the hub", async () => {
		const [device, other, phone] = [
			await confirmed(),
			await confirmed(),
			await confirmed("mobile"),
		];
		await serve(async (running) => {
			const revoke = async (by: PairedDevice, { id }: PairedDevice) =>
				(await ask(running.port, by.client, "POST", REVOKE, { device: id, pin: PIN })).status;
			expect(await narrow(running, hub.owner, phone.id, ["read"])).toEqual(left(["read"]));
			expect(await narrow(running, hub.owner, device.id, APPROVER)).toEqual(FORBIDDEN);
			expect(await revoke(hub.owner, other)).toBe("200");
			expect(await revoke(device, hub.owner)).toBe("200");
			const back = await sign(running, device, phone.id, MOBILE);
			expect((await back.send()).status).toBe("200");
		});
		expect(hub.held(await hub.connect(phone.client))).toEqual(MOBILE);
	});

	it("refuses a request that isn't a set of rights", async () => {
		const device = await confirmed();
		await serve(async (running) => {
			for (const rights of [undefined, null, [], "read", ["read", "read"], ["read", "root"], [1]])
				expect(await narrow(running, hub.owner, device.id, rights), String(rights)).toEqual(
					INVALID,
				);
			const path = `/api/v1/devices/${device.id}/capabilities`;
			const wanted = { capabilities: ["read"] };
			const send = (method: "GET" | "POST" | "PUT", body?: unknown, target = path) =>
				ask(running.port, hub.owner.client, method, target, body);
			expect(await send("PUT")).toEqual(INVALID);
			expect(await send("PUT", { ...wanted, note: "" })).toEqual(INVALID);
			expect(await send("PUT", { capabilities: ["read", "x".repeat(1024)] })).toEqual(INVALID);
			expect(await send("PUT", wanted, path.replace(device.id, "I".repeat(26)))).toEqual(INVALID);
			expect(await send("PUT", wanted, path.replace(device.id, "phone"))).toEqual(NOT_FOUND);
			expect(await send("PUT", wanted, `${path}?device=${UNKNOWN}`)).toEqual(NOT_FOUND);
			expect(await send("GET")).toEqual(INVALID);
			expect(await send("POST", wanted)).toEqual(INVALID);
		});
		expect(hub.held(await hub.connect(device.client))).toEqual(DESKTOP);
		expect(recorded(hub)).toEqual([]);
	});

	it("takes nothing from an approver while it revokes the asking device", async () => {
		const device = await confirmed();
		// One more desktop: how many there are makes no difference.
		await confirmed();
		const { capabilities, revocation } = hub.authority;
		const narrows = (by: PairedDevice, target: string) =>
			refusal(() =>
				capabilities.narrow(by.device.peer, { device: target, capabilities: ["read"] }),
			);
		// The revocation starts first and still checks the PIN when the other request is decided.
		const [revoked, meanwhile] = await Promise.all([
			revocation.revoke(hub.owner.device.peer, { device: device.id, pin: PIN }),
			narrows(device, hub.owner.id),
		]);
		expect(meanwhile).toBe("PRESET_REFUSED");
		expect(revoked).toEqual({ revoked: true, reapproval: 0 });
		expect(await narrows(device, hub.owner.id)).toBe("PEER_REFUSED");
		expect(await narrows(hub.owner, device.id)).toBe("DEVICE_UNKNOWN");
		expect(hub.held(hub.owner)).toEqual(DESKTOP);
	});
});
