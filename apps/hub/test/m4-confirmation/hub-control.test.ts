import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import { FakeClock } from "../kernel/fake-clock.ts";
import { askControl } from "../support/control-client.ts";
import type { DeviceHub } from "./fixture.ts";

/** An error that isn't one of the hub's own, thrown by the service that cancels a message. */
const service = vi.hoisted(() => ({ fault: undefined as Error | undefined }));
vi.mock("../../src/outbox/cancel-from-cli.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../src/outbox/cancel-from-cli.ts")>();
	return {
		cancelOutboxFromCli: (...input: Parameters<typeof original.cancelOutboxFromCli>) => {
			if (service.fault) throw service.fault;
			return original.cancelOutboxFromCli(...input);
		},
	};
});

requireLoopbackNetworkGuard();
const [
	{ deviceHub, PIN, WRONG_PIN },
	{ seedItem, storedItem },
	{ openHubControl },
	{ nativeHubControl },
	{ newId },
] = await Promise.all([
	import("./fixture.ts"),
	import("./outbox-rows.ts"),
	import("../../src/lifecycle/hub-control.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../../src/kernel/ids.ts"),
]);

const version = "0.4.0";
const refused = (code: string) => ({ v: 1, ok: false, code });

describe("the control channel of an open session", { concurrent: false }, () => {
	let hub: DeviceHub;
	let control: Awaited<ReturnType<typeof openHubControl>>;
	let runPath: string;
	const send = (request: unknown) => askControl(runPath, JSON.stringify(request));
	const ask = (command: string, input: object = {}) => send({ v: 1, command, input });

	beforeEach(async () => {
		hub = await deviceHub({ clock: new FakeClock(Date.now()) });
		runPath = nativeHubControl(hub.session).runPath;
		control = await openHubControl(hub.session, { version });
	});
	afterEach(async () => {
		service.fault = undefined;
		await control.close();
		await hub.close();
	});

	it("leaves every decision about a device to the hub's services", async () => {
		const { id: device, sas } = await hub.pair();
		expect(await ask("device.pending", { device })).toEqual({
			v: 1,
			ok: true,
			result: hub.authority.confirmation.pending(device),
		});
		const wrongDigits = sas === "000000" ? "000001" : "000000";
		const before = hub.audit();
		expect(await ask("device.confirm", { device, sas: wrongDigits, pin: PIN })).toEqual(
			refused("STATEMENT_MISMATCH"),
		);
		expect(hub.audit()).toEqual(before);
		expect(await ask("device.confirm", { device, sas, pin: WRONG_PIN })).toEqual(
			refused("PIN_INVALID"),
		);
		expect(await ask("device.confirm", { device, sas, pin: PIN })).toMatchObject({
			ok: true,
			result: { device, capabilities: ["read", "draft"] },
		});
		expect(await ask("device.revoke", { device: hub.owner.id })).toEqual(refused("LAST_APPROVER"));
		expect(await ask("device.revoke", { device })).toMatchObject({
			ok: true,
			result: { revoked: true, reapproval: 0 },
		});
		expect(await ask("device.pending", { device: newId(Date.now()) })).toEqual(
			refused("DEVICE_UNKNOWN"),
		);
		expect(await ask("device.list")).toEqual({
			v: 1,
			ok: true,
			result: hub.authority.confirmation.list(),
		});
	});

	it("cancels only a message of this hub's owner", async () => {
		const stranger = newId(Date.now());
		hub.session.store.write((tx) =>
			tx.run("INSERT INTO main.users(id,created_at) VALUES(?,?)", [stranger, 0]),
		);
		const mine = seedItem(hub, "SCHEDULED", hub.owner.id);
		const other = seedItem(hub, "SCHEDULED", hub.owner.id, undefined, stranger);
		for (const outbox of [other.outbox, newId(Date.now()), "DYTEST", ""])
			expect(await ask("outbox.cancel", { outbox })).toEqual(refused("OUTBOX_UNKNOWN"));
		expect(storedItem(hub, other)).toMatchObject({ state: "SCHEDULED", locked: true });
		expect(await ask("outbox.cancel", { outbox: mine.outbox })).toEqual({
			v: 1,
			ok: true,
			result: { cancelled: true, state: "CANCELLED" },
		});
		expect(storedItem(hub, mine)).toMatchObject({ state: "CANCELLED", locked: false });
	});

	it("names no reason when a service fails in a way of its own", async () => {
		const { outbox } = seedItem(hub, "SCHEDULED", hub.owner.id);
		service.fault = Object.assign(new Error("DYTEST open C:\\DYTEST\\hub.db"), { code: "ENOENT" });
		expect(await ask("outbox.cancel", { outbox })).toEqual(refused("UNAVAILABLE"));
	});

	it("refuses every request that isn't exactly one of its own", async () => {
		const candidate = await hub.pair();
		const before = hub.audit();
		const { id: device, sas } = candidate;
		const input = { device, sas, pin: PIN };
		for (const request of [
			{ v: 1, command: "device.confirm", input: { ...input, preset: "desktop" } },
			{ v: 1, command: "device.confirm", input: { ...input, preset: "cli" } },
			{ v: 1, command: "device.confirm", input: { ...input, sas: Number(sas) } },
			{ v: 1, command: "device.confirm", input: { device, sas } },
			{ v: 1, command: "device.confirm", input, peer: hub.owner.id },
			{ v: 2, command: "device.confirm", input },
			{ v: "1", command: "device.confirm", input },
			{ command: "device.confirm", input },
			{ v: 1, command: "device.approve", input },
			{ v: 1, command: "constructor", input: {} },
			{ v: 1, command: "", input: {} },
			{ v: 1, command: null, input: {} },
			{ v: 1, command: "status", input: { device } },
			{ v: 1, command: "device.list", input: { device } },
			{ v: 1, command: "recovery.start", input: { device } },
			{ v: 1, command: "recovery.start", input: { code: "", device: null } },
			{ v: 1, command: "recovery.start", input: { code: "", lost: device } },
			{ v: 1, command: "recovery.pair", input: { onHub: "yes" } },
			{ v: 1, command: "recovery.pair-here", input: { device } },
			{ v: 1, command: "status", input: [] },
			{ v: 1, command: "status" },
			[],
			"status",
			null,
		])
			expect(await send(request)).toEqual(refused("REQUEST_REFUSED"));
		expect(await askControl(runPath, "{")).toEqual(refused("REQUEST_REFUSED"));
		expect(hub.audit()).toEqual(before);
		expect(hub.held(candidate)).toEqual([]);
	});

	it("answers for a locked hub with its status and nothing else", async () => {
		const { id: device, sas } = await hub.pair();
		const { outbox } = seedItem(hub, "SCHEDULED", hub.owner.id);
		expect(await ask("status")).toEqual({
			v: 1,
			ok: true,
			result: { locked: false, version, recovery: null },
		});
		await hub.session.close();
		expect(await ask("status")).toEqual({
			v: 1,
			ok: true,
			result: { locked: true, version, recovery: null },
		});
		for (const [command, input] of [
			["outbox.cancel", { outbox }],
			["device.list", {}],
			["device.pending", { device }],
			["device.confirm", { device, sas, pin: PIN }],
			["device.revoke", { device }],
			["recovery.start", { code: "" }],
			["recovery.start", { code: "", device }],
			["recovery.pair", {}],
			["recovery.pair-here", {}],
			["recovery.cancel", {}],
			["recovery.complete", { device, sas, code: "" }],
		] as const)
			expect(await ask(command, input)).toEqual(refused("HUB_LOCKED"));
	});

	it("opens only for an open session and a version, and leaves the session usable", async () => {
		await control.close();
		for (const options of [
			undefined,
			{},
			{ version: "" },
			{ version: "v1" },
			{ version: "1\n" },
			{ version: `1${"0".repeat(64)}` },
			{ version, port: 1 },
		])
			await expect(openHubControl(hub.session, options as never)).rejects.toMatchObject({
				name: "ControlChannelError",
				code: "CONTROL_OPTIONS",
			});
		const closed = { name: "HubSessionError", code: "SESSION_UNAVAILABLE" };
		await expect(openHubControl({} as never, { version })).rejects.toMatchObject(closed);
		await expect(openHubControl({ ...hub.session }, { version })).rejects.toMatchObject(closed);

		control = await openHubControl(hub.session, { version: "1.2.3-rc.1+build" });
		expect(await ask("status")).toMatchObject({ result: { version: "1.2.3-rc.1+build" } });
		await control.close();
		expect(hub.held(hub.owner)).toContain("approve");
		await hub.session.close();
		await expect(openHubControl(hub.session, { version })).rejects.toMatchObject(closed);
	});
});
