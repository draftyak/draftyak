import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { DeviceHub, PairedDevice } from "../m4-confirmation/fixture.ts";
import type { RunningHub } from "../m4-device-routes/running.ts";

requireLoopbackNetworkGuard();
const [
	{ deviceHub, PIN, WRONG_PIN },
	{ closeRunning, openStream },
	{ answered, ask, refused, REVOKE },
	{ APPROVER, DESKTOP, MOBILE, narrow, recorded, request, sign, writeRights },
] = await Promise.all([
	import("../m4-confirmation/fixture.ts"),
	import("../m4-device-routes/running.ts"),
	import("../m4-device-authority/asking.ts"),
	import("./rights.ts"),
]);

const UNKNOWN = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const FORBIDDEN = refused("403", "FORBIDDEN");
const STALE = refused("409", "STALE");
const accepted = ({ id }: { readonly id: string }) => answered({ kind: "admin.v1", id });

describe("giving a device rights with the PIN", { concurrent: false }, () => {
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
	const rights = async (device: PairedDevice) => hub.held(await hub.connect(device.client));
	beforeEach(async () => {
		hub = await deviceHub();
	});
	afterEach(async () => {
		await hub.close();
	});

	it("shows the old and the new rights and applies them to a connected device", async () => {
		const phone = await confirmed("mobile");
		const before = hub.events("devices.changed").length;
		let operation = "";
		await serve(async (running) => {
			const { port, session } = running;
			const resume = () =>
				ask(port, phone.client, "POST", "/device/v1/sync/pause", { paused: false });
			await narrow(running, hub.owner, phone.id, ["read", "draft"]);
			const stream = await openStream(port, phone.client);
			const wrong = await sign(running, hub.owner, phone.id, MOBILE, WRONG_PIN);
			const facts =
				session.store.read((db) => session.devices.facts(db, phone.id)) ?? expect.unreachable();
			expect(wrong.review).toMatchObject({
				kind: "security.device-capabilities",
				subject: {
					device: phone.id,
					name: facts.name,
					transportSpkiSha256: facts.spkiSha256,
					signingKey: facts.approvalKey,
					pairedAt: facts.pairedAt,
					current: ["read", "draft"],
					capabilities: MOBILE,
				},
			});
			expect(await wrong.send()).toEqual(refused("403", "PIN_INVALID"));
			expect(await resume()).toEqual(FORBIDDEN);
			const right = await sign(running, hub.owner, phone.id, MOBILE);
			operation = right.id;
			expect(await right.send()).toEqual(accepted(right));
			expect(await resume()).toEqual(answered({ paused: false }));
			expect(stream.socket.readyState).toBe(stream.socket.OPEN);
			expect((await right.send()).status).toBe("409");
		});
		expect(await rights(phone)).toEqual(MOBILE);
		const actor = hub.owner.id;
		expect(recorded(hub)).toEqual([
			{ action: "device.capabilities_removed.organize", actor, refs: { device: phone.id } },
			{
				action: "device.capabilities_added.organize",
				actor,
				refs: { device: phone.id, operation },
			},
		]);
		expect(hub.audit().filter((action) => action.startsWith("admin."))).toEqual([]);
		const changed = { ids: [phone.id], dataClass: "hub.state" };
		expect(hub.events("devices.changed").slice(before)).toEqual([changed, changed]);
	});

	it("gives nothing beyond the confirmation, and never the right to approve", async () => {
		const [device, phone] = [await confirmed(), await confirmed("mobile")];
		writeRights(hub, device, 0b00001);
		const cli = await hub.pair();
		await hub.authority.confirmation.confirmFromCli({ device: cli.id, sas: cli.sas, pin: PIN });
		const waiting = await hub.pair();
		const revoked = await confirmed();
		await hub.authority.revocation.revoke(hub.owner.device.peer, { device: revoked.id, pin: PIN });
		await serve(async (running) => {
			await narrow(running, hub.owner, phone.id, ["read"]);
			for (const [{ id }, wanted] of [
				[device, APPROVER],
				[device, DESKTOP],
				[device, [...MOBILE, "admin"]],
				[device, ["read"]],
				[device, ["draft"]],
				[phone, APPROVER],
				[phone, [...MOBILE, "admin"]],
				[cli, MOBILE],
				[waiting, ["read"]],
				[revoked, DESKTOP],
			] as const)
				expect(await request(running, hub.owner, id, wanted), wanted.join()).toEqual(STALE);
			expect(await request(running, hub.owner, UNKNOWN, ["read"])).toEqual(
				refused("404", "NOT_FOUND"),
			);
			for (const wanted of [[], ["draft", "read"], ["read", "read"], ["root"], undefined])
				expect(await request(running, hub.owner, phone.id, wanted)).toEqual(
					refused("400", "INVALID_REQUEST"),
				);
			const allowed = await sign(running, hub.owner, phone.id, MOBILE);
			expect(await allowed.send()).toEqual(accepted(allowed));
		});
		expect(await rights(phone)).toEqual(MOBILE);
		expect(recorded(hub)).toHaveLength(2);
	});

	it("needs another device that is an admin and holds every right it gives", async () => {
		const [device, phone] = [await confirmed(), await confirmed("mobile")];
		writeRights(hub, device, 0b11011);
		await serve(async (running) => {
			await narrow(running, hub.owner, phone.id, ["read"]);
			for (const itself of [device, hub.owner])
				expect(await request(running, itself, itself.id, DESKTOP)).toEqual(FORBIDDEN);
			expect(await request(running, device, phone.id, MOBILE)).toEqual(FORBIDDEN);
			const allowed = await sign(running, device, phone.id, ["read", "draft"]);
			expect(await allowed.send()).toEqual(accepted(allowed));
			writeRights(running, device, 0b01011);
			for (const asking of [device, phone])
				expect(await request(running, asking, phone.id, MOBILE)).toEqual(FORBIDDEN);
		});
		expect(await rights(phone)).toEqual(["read", "draft"]);
	});

	it("is out of date once the rights changed, also when they were put back", async () => {
		const [device, phone] = [await confirmed(), await confirmed("mobile")];
		await serve(async (running) => {
			await narrow(running, hub.owner, phone.id, ["read", "draft"]);
			const changed = await sign(running, hub.owner, phone.id, MOBILE);
			await narrow(running, device, phone.id, ["read"]);
			expect(await changed.send()).toEqual(STALE);

			const putBack = await sign(running, hub.owner, phone.id, MOBILE);
			const between = await sign(running, device, phone.id, ["read", "draft"]);
			expect(await between.send()).toEqual(accepted(between));
			await narrow(running, device, phone.id, ["read"]);
			expect(await putBack.send()).toEqual(STALE);
			const reviewed = `/device/v1/operations/${putBack.id}`;
			expect(await ask(running.port, hub.owner.client, "GET", reviewed)).toEqual(STALE);
		});
		expect(await rights(phone)).toEqual(["read"]);
	});

	it("accepts one of two approvals for the same device", async () => {
		const [device, phone] = [await confirmed(), await confirmed("mobile")];
		await serve(async (running) => {
			await narrow(running, hub.owner, phone.id, ["read"]);
			const both = [
				await sign(running, hub.owner, phone.id, MOBILE),
				await sign(running, device, phone.id, ["read", "draft"]),
			];
			const answers = await Promise.all(both.map((signed) => signed.send()));
			expect(answers.map(({ status }) => status).sort()).toEqual(["200", "409"]);
			expect(answers).toContainEqual(STALE);
		});
		expect(recorded(hub)).toHaveLength(2);
	});

	it("gives nothing to a device that was revoked before the signature, or from one", async () => {
		const [device, phone, lost] = [
			await confirmed(),
			await confirmed("mobile"),
			await confirmed("mobile"),
		];
		await serve(async (running) => {
			for (const { id } of [phone, lost]) await narrow(running, hub.owner, id, ["read"]);
			const toLost = await sign(running, hub.owner, lost.id, MOBILE);
			const fromLost = await sign(running, device, phone.id, MOBILE);
			for (const { id } of [lost, device]) {
				const by = { device: id, pin: PIN };
				expect((await ask(running.port, hub.owner.client, "POST", REVOKE, by)).status).toBe("200");
			}
			expect(await toLost.send()).toEqual(STALE);
			expect(await fromLost.send()).toEqual(FORBIDDEN);
		});
		expect(await rights(phone)).toEqual(["read"]);
	});

	it("keeps the rights over a restart, but no approval that was still open", async () => {
		const phone = await confirmed("mobile");
		let open = "";
		await serve(async (running) => {
			await narrow(running, hub.owner, phone.id, ["read"]);
			open = (await sign(running, hub.owner, phone.id, MOBILE)).id;
		});
		await serve(async (running) => {
			const { port } = running;
			expect(await ask(port, phone.client, "GET", "/device/v1/status")).toMatchObject({
				body: { capabilities: ["read"] },
			});
			const reviewed = await ask(port, hub.owner.client, "GET", `/device/v1/operations/${open}`);
			expect(reviewed).toEqual(STALE);
			const signed = await sign(running, hub.owner, phone.id, MOBILE);
			expect(await signed.send()).toEqual(accepted(signed));
		});
		expect(await rights(phone)).toEqual(MOBILE);
		expect(recorded(hub)).toHaveLength(2);
	});
});
