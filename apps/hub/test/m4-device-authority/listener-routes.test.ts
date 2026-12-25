import { once } from "node:events";
import { connect as dial, Server } from "node:net";
import type { Challenge, DeviceListener, OperationReview } from "@draftyak/protocol/device-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { DeviceHub, PairedDevice } from "../m4-confirmation/fixture.ts";
import type { RunningHub } from "../m4-device-routes/running.ts";
import type { FakeDevice, FakeDeviceIdentity } from "../support/fake-device/client.ts";
import type { Answer } from "./asking.ts";

requireLoopbackNetworkGuard();
const [
	{ PairingWindow },
	{ canonicalize },
	{ decodePairingPayload },
	{ candidateRequest, exchange, pairingRequest, PIN },
	{ pairingExchange },
	{ deviceHub },
	{ closeRunning, openStream },
	{ answer, http },
	{ changeListeners, heldPort },
	{ attemptTls, tlsCredentials },
	{ envelope },
	{ openFakeDevice },
	{ answered, ask, refused },
] = await Promise.all([
	import("@draftyak/protocol/device-api"),
	import("@draftyak/protocol/jcs"),
	import("@draftyak/protocol/pairing"),
	import("../api/device/route-helpers.ts"),
	import("../identity/original-session-admin-fixture.ts"),
	import("../m4-confirmation/fixture.ts"),
	import("../m4-device-routes/running.ts"),
	import("../m4-device-routes/standings.ts"),
	import("../m4-pairing/admin-listeners.ts"),
	import("../m4-pairing/tls-client.ts"),
	import("../m4-pending-admin/fixture.ts"),
	import("../support/fake-device/client.ts"),
	import("./asking.ts"),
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

const HOST = "127.0.0.1";
const OPERATIONS = "/device/v1/operations";
const LISTENERS = "/device/v1/listeners";
const REMOVE = "/device/v1/listeners/remove";
const STATUS = "/device/v1/status";
const INVALID = refused("400", "INVALID_REQUEST");
const FORBIDDEN = refused("403", "FORBIDDEN");
const STALE = refused("409", "STALE");
const at = (port: number): string => `${HOST}:${port}`;
const adding = (address: string) => ({ kind: "access.bind-address-add", ids: [], address });
const advertising = (...addresses: string[]) => ({
	kind: "access.advertised-addresses-set",
	ids: [],
	addresses,
});

describe("the addresses where a hub listens for devices", { concurrent: false }, () => {
	let hub: DeviceHub;
	let owner: FakeDeviceIdentity;
	const logged: string[] = [];
	const clients: FakeDevice[] = [];
	beforeEach(async () => {
		hub = await deviceHub({ log: (entry) => logged.push(JSON.stringify(entry)) });
		owner = hub.owner.client;
	});
	afterEach(async ({ task }) => {
		network.away = false;
		vi.restoreAllMocks();
		const lines = logged.splice(0);
		try {
			// A failed test can leave no open hub, and its own error is the one to read.
			if (task.result?.state === "fail") return;
			const { store, audit } = hub.session;
			const kept = store.read((db) => [
				JSON.stringify(db.all("SELECT * FROM main.events")),
				audit.exportVerifiedJsonl(db).jsonl,
			]);
			for (const text of [...kept, ...lines]) expect(text).not.toMatch(/127\.0\.0|10\.255/);
		} finally {
			await hub.close();
		}
	});

	const serve = (work: (running: RunningHub) => Promise<void>): Promise<void> =>
		hub.serve(async (running) => {
			try {
				await work(running);
			} finally {
				for (const client of clients.splice(0)) await client.close();
				await closeRunning();
			}
		});
	const connect = async (
		{ session }: RunningHub,
		port: number,
		device?: FakeDeviceIdentity,
	): Promise<FakeDevice> => {
		const client = await openFakeDevice({ port, hid: session.hid }, device);
		clients.push(client);
		return client;
	};
	const freePort = async (): Promise<number> => {
		const { port, release } = await heldPort();
		await release();
		return port;
	};
	/** What the approval window does for one operation, up to the signature. */
	const sign = async (port: number, request: unknown, kind = "admin.v1", device = owner) => {
		const made = await ask(port, device, "POST", OPERATIONS, request);
		if (made.status !== "200") throw new Error(`DYTEST refused ${JSON.stringify(made)}`);
		const { id } = made.body as { id: string };
		const review = await ask(port, device, "GET", `${OPERATIONS}/${id}`);
		const issued = await ask(port, device, "POST", "/device/v1/challenges", { kind, id });
		const signed = envelope(issued.body as Challenge, device);
		const target = kind === "admin.v1" ? "/device/v1/admin" : "/device/v1/pair-confirmations";
		return {
			id,
			review: review.body as OperationReview,
			send: (): Promise<Answer> => ask(port, device, "POST", target, signed),
		};
	};
	const approve = async (port: number, request: unknown, kind?: string): Promise<void> => {
		const { id, send } = await sign(port, request, kind);
		expect(await send()).toEqual(answered({ kind: kind ?? "admin.v1", id }));
	};
	const listeners = async (port: number): Promise<readonly DeviceListener[]> => {
		const { status, body } = await ask(port, owner, "GET", LISTENERS);
		expect(status).toBe("200");
		return (body as { listeners: DeviceListener[] }).listeners;
	};
	const states = async (port: number) =>
		(await listeners(port)).map((listener) => [listener.port, listener.state]);
	/** Whether anything takes a connection at this port. */
	const open = async (port: number): Promise<boolean> => {
		const socket = dial(port, HOST);
		try {
			await once(socket, "connect");
			return true;
		} catch {
			return false;
		} finally {
			socket.destroy();
		}
	};
	const confirmed = async (preset: "mobile" | "desktop"): Promise<PairedDevice> => {
		const device = await hub.pair();
		await hub.confirm(hub.owner, device, preset);
		return device;
	};

	it("listens after the approval, and a second computer pairs there", async () => {
		await serve(async (running) => {
			const { port } = running;
			const added = await freePort();
			const { id, review, send } = await sign(port, adding(at(added)));
			expect(review.subject).toEqual({ current: [], address: at(added) });
			expect([await listeners(port), await open(added)]).toEqual([[], false]);
			expect(await send()).toEqual(answered({ kind: "admin.v1", id }));
			expect(await send()).toEqual(refused("409", "CHALLENGE_INVALID"));
			const listener = { id: expect.any(String), address: HOST, port: added, state: "listening" };
			expect(await listeners(port)).toEqual([{ ...listener, reached: false }]);
			await approve(port, advertising(at(added)));

			// The window lasts as long as the connection that opened it.
			const opener = await connect(running, port, owner);
			const asked = Buffer.from(canonicalize({ role: "device", pin: PIN }));
			const opened = await exchange(opener, pairingRequest(port, asked), true);
			const { pairingCode } = PairingWindow.parse(JSON.parse(opened.body.toString()));
			expect(decodePairingPayload(pairingCode, Date.now()).addr).toEqual([at(added)]);
			const second = await connect(running, added);
			const { claim, reveal } = pairingExchange(second, pairingCode);
			const claimed = await exchange(second, candidateRequest(added, "claim", claim), true);
			const { deviceId } = JSON.parse(claimed.body.toString());
			const revealed = await exchange(second, candidateRequest(added, "reveal", reveal));
			expect(revealed.status).toBe(204);
			expect(await ask(added, second, "GET", LISTENERS)).toEqual(FORBIDDEN);
			await approve(
				port,
				{ kind: "pair-confirm", ids: [deviceId], preset: "desktop" },
				"pair-confirm.v1",
			);
			expect(await ask(added, second, "GET", LISTENERS)).toEqual(
				answered({ listeners: [{ ...listener, reached: true }] }),
			);
		});
	});

	it("asks the same of a device there as at the loopback address", async () => {
		const [phone, waiting] = [await confirmed("mobile"), await hub.pair()];
		await serve(async (running) => {
			const { port } = running;
			const added = await freePort();
			await approve(port, adding(at(added)));
			const known = await tlsCredentials("P-256");
			for (const options of [
				{},
				{ ...known, maxVersion: "TLSv1.2" as const },
				await tlsCredentials("P-384"),
			])
				expect(await attemptTls(added, options)).toMatchObject({ greeting: "", tickets: 0 });
			const stranger = await connect(running, port);
			for (const device of [owner, phone.client, waiting.client, stranger])
				for (const [method, target, body] of [
					["GET", STATUS, ""],
					["GET", "/device/v1/recovery", ""],
					["GET", "/mcp", ""],
					["POST", "/device/v1/sync/pause", '{"paused":false}'],
					["POST", OPERATIONS, "{}"],
					["POST", REMOVE, "{}"],
					["POST", "/pair/v1/claim", "{}"],
				] as const) {
					const [here, there] = await Promise.all(
						[port, added].map((to) => answer(to, device, http(to, method, target, [], body))),
					);
					expect(there, `${method} ${target}`).toBe(here);
				}
		});
	});

	it("closes a removed address at once with its connections, and no other", async () => {
		await serve(async (running) => {
			const { port, session } = running;
			const [stays, goes] = [await freePort(), await freePort()];
			for (const added of [stays, goes]) await approve(port, adding(at(added)));
			const pending = await sign(port, advertising(at(goes)));
			const [kept, removed] = await listeners(port);
			const remaining = await connect(running, stays, owner);
			const [idle, events] = [await connect(running, goes, owner), await openStream(goes, owner)];
			const closed = Promise.all([once(idle.socket, "close"), events.closed]);
			const remove = (id: unknown, to = port) => ask(to, owner, "POST", REMOVE, { id });
			const told = () => session.store.read((db) => db.all("SELECT * FROM main.events"));
			const before = told();
			expect(await remove(removed?.id)).toEqual(answered({ id: removed?.id }));
			await closed;
			expect(await open(goes)).toBe(false);
			// A device reads the addresses when it shows them.
			expect(told()).toEqual(before);
			expect(remaining.socket.destroyed).toBe(false);
			expect(await listeners(port)).toEqual([{ ...kept, reached: true }]);
			expect(await remove(removed?.id)).toEqual(refused("404", "NOT_FOUND"));
			expect(await pending.send()).toEqual(STALE);

			// A device that uses the very address can lose the answer, but not the change.
			await remove(kept?.id, stays).catch(() => undefined);
			expect([await listeners(port), await open(stays)]).toEqual([[], false]);
		});
		const removals = hub.audit().filter((action) => action === "access.bind_address_removed");
		expect(removals).toHaveLength(2);
	});

	it("says why an added address isn't open, and opens it when that has passed", async () => {
		await serve(async ({ port }) => {
			const added = await freePort();
			const { send } = await sign(port, adding(at(added)));
			const listen = vi.spyOn(Server.prototype, "listen");
			listen.mockImplementation(function (this: Server) {
				const error = Object.assign(new Error("DYTEST"), { code: "EACCES" });
				process.nextTick(() => this.emit("error", error));
				return this;
			});
			expect((await send()).status).toBe("200");
			expect([await states(port), await open(added)]).toEqual([[[added, "denied"]], false]);
			listen.mockRestore();
			expect([await states(port), await open(added)]).toEqual([[[added, "listening"]], true]);

			const other = adding(at(await freePort()));
			const signed = await sign(port, other);
			network.away = true;
			expect([await states(port), await open(added)]).toEqual([
				[[added, "address-missing"]],
				false,
			]);
			expect(await ask(port, owner, "POST", OPERATIONS, other)).toEqual(INVALID);
			expect(await signed.send()).toEqual(STALE);
			network.away = false;
			expect([await states(port), await open(added)]).toEqual([[[added, "listening"]], true]);
		});
	});

	it("closes an address where the system ends the listener, and opens it again", async () => {
		await serve(async ({ port }) => {
			const added = await freePort();
			const listen = vi.spyOn(Server.prototype, "listen");
			await approve(port, adding(at(added)));
			expect(await states(port)).toEqual([[added, "listening"]]);
			const server = listen.mock.contexts.at(-1) as Server;
			const events = await openStream(added, owner);

			const timers = vi.spyOn(globalThis, "setTimeout");
			server.emit("error", Object.assign(new Error("DYTEST"), { code: "EINVAL" }));
			expect(timers).toHaveBeenLastCalledWith(expect.any(Function), 30_000);
			const [again] = timers.mock.lastCall as [() => void];
			timers.mockRestore();
			await events.closed;
			expect(await open(added)).toBe(false);
			again();
			await vi.waitFor(async () => expect(await open(added)).toBe(true), 10_000);
			expect(await states(port)).toEqual([[added, "listening"]]);
		});
	});

	it("opens what was added at the next start, and starts without what it can't open", async () => {
		const [added, taken] = [await freePort(), await freePort()];
		await serve(async ({ port }) => {
			for (const to of [added, taken]) await approve(port, adding(at(to)));
		});
		// At every address of the port: some systems would still let the hub have this one.
		const other = new Server().listen(taken, "0.0.0.0");
		await once(other, "listening");
		await serve(async ({ port }) => {
			expect(await states(port)).toEqual([
				[added, "listening"],
				[taken, "in-use"],
			]);
			other.close();
			await once(other, "close");
			expect(await states(port)).toEqual([
				[added, "listening"],
				[taken, "listening"],
			]);
		});
		network.away = true;
		await serve(async ({ port }) => {
			expect(await states(port)).toEqual([
				[added, "address-missing"],
				[taken, "address-missing"],
			]);
		});
	});

	it("saves nothing that the hub can't do now, or that the owner didn't see", async () => {
		const other = await confirmed("desktop");
		await serve(async ({ port, session }) => {
			const added = await freePort();
			await approve(port, adding(at(added)));
			const open = (request: unknown) => ask(port, owner, "POST", OPERATIONS, request);
			for (const request of [
				...["0.0.0.0:8443", "[::]:8443", "[0:0:0:0:0:0:0:1]:8443", at(443)].map(adding),
				adding("10.255.255.1:8443"),
				advertising(at(port)),
			])
				expect(await open(request), JSON.stringify(request)).toEqual(INVALID);
			for (const request of [adding(at(added)), advertising()])
				expect(await open(request), JSON.stringify(request)).toEqual(STALE);

			const taken = await heldPort();
			const inUse = await sign(port, adding(at(taken.port)));
			expect(await inUse.send()).toEqual(STALE);
			const review = await ask(port, owner, "GET", `${OPERATIONS}/${inUse.id}`);
			expect(review).toMatchObject({ status: "200", body: { id: inUse.id } });
			await taken.release();

			// Two of the owner's devices approve at once: the second sees another list than it signed.
			const both = [
				await sign(port, adding(at(await freePort()))),
				await sign(port, adding(at(await freePort())), "admin.v1", other.client),
			];
			const answers = await Promise.all(both.map(({ send }) => send()));
			expect(answers.map(({ status }) => status).sort()).toEqual(["200", "409"]);
			expect(answers).toContainEqual(STALE);
			expect(await states(port)).toHaveLength(2);

			for (let count = 2; count < 8; count++)
				await changeListeners(session, { kind: "bind", address: HOST, port: await freePort() });
			expect(await open(adding(at(await freePort())))).toEqual(STALE);
			expect(await listeners(port)).toHaveLength(8);
		});
	});

	it("shows and removes addresses only for a device with the admin right", async () => {
		const [phone, waiting] = [await confirmed("mobile"), await hub.pair()];
		await serve(async (running) => {
			const { port } = running;
			const added = await freePort();
			await approve(port, adding(at(added)));
			const [listener] = await listeners(port);
			const body = { id: listener?.id };
			for (const device of [phone.client, waiting.client, await connect(running, port)]) {
				expect(await ask(port, device, "GET", LISTENERS)).toEqual(FORBIDDEN);
				expect(await ask(port, device, "POST", REMOVE, body)).toEqual(FORBIDDEN);
				for (const request of [adding(at(added)), advertising(at(added))])
					expect(await ask(port, device, "POST", OPERATIONS, request)).toEqual(FORBIDDEN);
			}
			for (const wrong of [{}, { id: "phone" }, { ...body, pin: PIN }, { address: at(added) }])
				expect(await ask(port, owner, "POST", REMOVE, wrong)).toEqual(INVALID);
			expect(await listeners(port)).toEqual([listener]);
			expect(await ask(port, owner, "POST", REMOVE, body)).toEqual(answered(body));
		});
		const { store, audit } = hub.session;
		const rows = store.read((db) => audit.exportVerifiedJsonl(db).jsonl).split("\n");
		const removals = rows.filter((row) => row.includes('"access.bind_address_removed"'));
		expect(removals.map((row) => JSON.parse(row).actor)).toEqual([
			{ kind: "device", id: hub.owner.id },
		]);
	});
});
