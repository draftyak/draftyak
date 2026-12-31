import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { DeviceHub, PairedDevice } from "../m4-confirmation/fixture.ts";
import type { RunningHub } from "../m4-device-routes/running.ts";

requireLoopbackNetworkGuard();
const [
	{ deviceHub, PIN, refusal },
	{ seedColleague, seedItem, storedItem },
	{ closeRunning, dial, openStream },
	{ answered, ask, refused, REVOKE, startRequest },
	{ APPROVER, DESKTOP, MOBILE, narrow, recorded, sign, writeRights },
] = await Promise.all([
	import("../m4-confirmation/fixture.ts"),
	import("../m4-confirmation/outbox-rows.ts"),
	import("../m4-device-routes/running.ts"),
	import("../m4-device-authority/asking.ts"),
	import("./rights.ts"),
]);

const UNKNOWN = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const FORBIDDEN = refused("403", "FORBIDDEN");
const INVALID = refused("400", "INVALID_REQUEST");
const NOT_FOUND = refused("404", "NOT_FOUND");
const left = (capabilities: readonly string[], reapproval = 0) =>
	answered({ capabilities, reapproval });

describe("taking rights from a device", { concurrent: false }, () => {
	let hub: DeviceHub;
	const confirmed = async (preset: "desktop" | "mobile" = "desktop"): Promise<PairedDevice> => {
		const device = await hub.pair();
		await hub.confirm(hub.owner, device, preset);
		return device;
	};
	/** Beside the owner's, so that the right to approve or administer can be taken from another one. */
	const spare = () => confirmed();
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
		await spare();
		const device = await confirmed();
		await serve(async (running) => {
			const { port, session } = running;
			const idle = await dial(port, session.hid, device.client);
			const ended = once(idle.socket, "close");
			const stream = await openStream(port, device.client);
			const watching = await openStream(port, hub.owner.client);
			const revoking = { device: hub.owner.id, pin: PIN };
			const asking = await startRequest(port, session.hid, device.client, REVOKE, revoking);
			const seen = watching.frames.length;

			expect(await narrow(running, hub.owner, device.id, ["read", "draft"])).toEqual(
				left(["read", "draft"]),
			);
			asking.finish();
			await Promise.all([ended, stream.closed, asking.closed]);
			expect(asking.received()).toBe("");
			await vi.waitFor(
				() =>
					expect(watching.frames.slice(seen).filter(({ type }) => type === "event")).toEqual([
						expect.objectContaining({ kind: "devices.changed", ids: [device.id] }),
					]),
				10_000,
			);

			expect(await ask(port, device.client, "POST", REVOKE, revoking)).toEqual(FORBIDDEN);
			expect(await ask(port, device.client, "GET", "/device/v1/status")).toMatchObject({
				status: "200",
				body: { confirmed: true, capabilities: ["read", "draft"] },
			});
			// The same set again changes nothing and ends no connection.
			const kept = await openStream(port, device.client);
			expect(await narrow(running, hub.owner, device.id, ["draft", "read"])).toEqual(
				left(["read", "draft"]),
			);
			expect(kept.socket.readyState).toBe(kept.socket.OPEN);
		});
		// The hub has been closed and opened again in between.
		expect(hub.held(await hub.connect(device.client))).toEqual(["read", "draft"]);
		expect(hub.held(hub.owner)).toEqual(DESKTOP);
		expect(recorded(hub)).toEqual([
			{
				action: "device.capabilities_removed.organize_approve_admin",
				actor: hub.owner.id,
				refs: { device: device.id },
			},
		]);
		expect(hub.events("devices.changed").at(-1)).toEqual({
			ids: [device.id],
			dataClass: "hub.state",
		});
	});

	it("returns what the device approved, but only with the right to approve", async () => {
		await spare();
		const device = await confirmed();
		const colleague = seedColleague(hub);
		const sent = (["APPROVED", "SCHEDULED", "RETRY_WAIT"] as const).map((state) => ({
			state,
			item: seedItem(hub, state, device.id),
		}));
		const collecting = seedItem(hub, "PENDING_APPROVAL", device.id, colleague);
		const other = seedItem(hub, "SCHEDULED", hub.owner.id);
		const approving = ["read", "draft", "approve"];
		await serve(async (running) => {
			expect(await narrow(running, hub.owner, device.id, approving)).toEqual(left(approving));
		});
		for (const { state, item } of sent) expect(storedItem(hub, item).state).toBe(state);
		await serve(async (running) => {
			expect(await narrow(running, hub.owner, device.id, ["read"])).toEqual(left(["read"], 3));
		});
		for (const { state, item } of sent)
			expect(storedItem(hub, item), state).toEqual({
				state: "NEEDS_REAPPROVAL",
				reason: "approver_revoked",
				locked: false,
				approval: state === "RETRY_WAIT" ? "consumed" : "approver_revoked",
			});
		expect(storedItem(hub, collecting)).toMatchObject({
			state: "PENDING_APPROVAL",
			approval: "approver_revoked",
			second: "live",
		});
		expect(storedItem(hub, other)).toMatchObject({ state: "SCHEDULED", approval: "live" });
		expect(recorded(hub).map(({ action }) => action)).toEqual([
			"device.capabilities_removed.organize_admin",
			"device.capabilities_removed.draft_approve",
		]);
	});

	it("lets no device change itself, so the last approver and the last admin stay", async () => {
		await spare();
		const [device, phone] = [await confirmed(), await confirmed("mobile")];
		const waiting = await hub.pair();
		const revoked = await confirmed();
		await hub.authority.revocation.revoke(hub.owner.device.peer, { device: revoked.id, pin: PIN });
		await serve(async (running) => {
			for (const itself of [hub.owner, device])
				for (const rights of [APPROVER, ["read"], DESKTOP])
					expect(await narrow(running, itself, itself.id, rights)).toEqual(FORBIDDEN);
			expect(await narrow(running, hub.owner, device.id, APPROVER)).toEqual(left(APPROVER));
			expect(await narrow(running, hub.owner, hub.owner.id, APPROVER)).toEqual(FORBIDDEN);
			expect(await narrow(running, hub.owner, device.id, MOBILE)).toEqual(left(MOBILE));
			expect(await narrow(running, hub.owner, hub.owner.id, MOBILE)).toEqual(FORBIDDEN);
			for (const asking of [device, phone, waiting, revoked])
				for (const id of [hub.owner.id, asking.id, UNKNOWN])
					expect(await narrow(running, asking, id, ["read"])).toEqual(FORBIDDEN);
			for (const id of [waiting.id, revoked.id, UNKNOWN])
				expect(await narrow(running, hub.owner, id, ["read"])).toEqual(NOT_FOUND);
		});
		expect(hub.held(hub.owner)).toEqual(DESKTOP);
		expect(recorded(hub)).toHaveLength(2);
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

	it("lets no device end up as the only one that can approve or administer", async () => {
		const stolen = await confirmed();
		const { capabilities, revocation } = hub.authority;
		const narrows = (device: PairedDevice, rights: readonly string[]) =>
			capabilities.narrow(stolen.device.peer, { device: device.id, capabilities: rights });
		for (const rights of [APPROVER, MOBILE, ["read"]])
			expect(await refusal(() => narrows(hub.owner, rights))).toBe("LAST_APPROVER");
		const third = await confirmed();
		expect(narrows(hub.owner, ["read"])).toEqual({ capabilities: ["read"], reapproval: 0 });
		for (const rights of [APPROVER, MOBILE, ["read"]])
			expect(await refusal(() => narrows(third, rights))).toBe("LAST_APPROVER");
		expect(hub.held(third)).toEqual(DESKTOP);
		// So the command at the hub's own computer always gets rid of a stolen device.
		expect(revocation.revokeFromCli(stolen.id)).toEqual({ revoked: true, reapproval: 0 });
	});

	it("keeps the last approver's right to approve from an admin who has none", async () => {
		const [device, admin] = [await confirmed(), await confirmed()];
		writeRights(hub, hub.owner, 0b10111);
		writeRights(hub, admin, 0b10111);
		await serve(async (running) => {
			expect(await narrow(running, hub.owner, device.id, MOBILE)).toEqual(FORBIDDEN);
			expect(await narrow(running, hub.owner, device.id, APPROVER)).toEqual(left(APPROVER));
			expect(await narrow(running, hub.owner, device.id, ["read"])).toEqual(FORBIDDEN);
		});
		expect(hub.held(await hub.connect(device.client))).toEqual(APPROVER);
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

	it("ends an approval that the device had signed, also when the right comes back", async () => {
		await spare();
		const [device, phone] = [await confirmed(), await confirmed("mobile")];
		await serve(async (running) => {
			expect(await narrow(running, hub.owner, phone.id, ["read"])).toEqual(left(["read"]));
			const before = await sign(running, device, phone.id, MOBILE);
			expect(await narrow(running, hub.owner, device.id, APPROVER)).toEqual(left(APPROVER));
			expect(await before.send()).toEqual(FORBIDDEN);
			const back = await sign(running, hub.owner, device.id, DESKTOP);
			expect((await back.send()).status).toBe("200");
			expect(await before.send()).toEqual(refused("409", "STALE"));
			const again = await sign(running, device, phone.id, MOBILE);
			expect((await again.send()).status).toBe("200");
		});
		expect(hub.held(await hub.connect(phone.client))).toEqual(MOBILE);
	});

	it("leaves an approver when a revocation and a change of rights race", async () => {
		await spare();
		const device = await confirmed();
		const { capabilities, revocation } = hub.authority;
		const { peer: owner } = hub.owner.device;
		// The revocation starts first, but the change commits while it still checks the PIN.
		const revoking = refusal(() =>
			revocation.revoke(device.device.peer, { device: hub.owner.id, pin: PIN }),
		);
		capabilities.narrow(owner, { device: device.id, capabilities: ["read"] });
		expect(await revoking).toBe("PEER_REFUSED");
		expect(hub.held(hub.owner)).toEqual(DESKTOP);

		const other = await confirmed();
		await expect(revocation.revoke(owner, { device: other.id, pin: PIN })).resolves.toEqual({
			revoked: true,
			reapproval: 0,
		});
		const narrows = (by: PairedDevice, target: string) =>
			refusal(() =>
				capabilities.narrow(by.device.peer, { device: target, capabilities: ["read"] }),
			);
		expect(await narrows(other, hub.owner.id)).toBe("PEER_REFUSED");
		expect(await narrows(hub.owner, other.id)).toBe("DEVICE_UNKNOWN");
		expect(hub.held(hub.owner)).toEqual(DESKTOP);
	});

	it("takes the right to approve also when an approval of the device is damaged", async () => {
		await spare();
		const device = await confirmed();
		const { approval } = seedItem(hub, "SCHEDULED", device.id);
		const sound = seedItem(hub, "APPROVED", device.id);
		const before = hub.audit();
		hub.session.store.write((tx) => {
			tx.run("UPDATE main.approvals SET mac=? WHERE id=?", ["0".repeat(64), approval]);
		});
		const { capabilities } = hub.authority;
		const narrows = (rights: readonly string[]) =>
			capabilities.narrow(hub.owner.device.peer, { device: device.id, capabilities: rights });
		expect(narrows(APPROVER)).toEqual({ capabilities: APPROVER, reapproval: 0 });
		expect(narrows(["read"])).toEqual({ capabilities: ["read"], reapproval: 2 });
		expect(hub.held(await hub.connect(device.client))).toEqual(["read"]);
		expect(storedItem(hub, sound)).toMatchObject({ approval: "approver_revoked" });
		const written = hub.audit().slice(before.length);
		expect(
			["approval.damaged", "approval.lapsed", "outbox.revoked", "outbox.damaged"].map(
				(action) => written.filter((each) => each === action).length,
			),
		).toEqual([1, 2, 2, 0]);
	});
});
