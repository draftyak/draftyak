import { Server } from "node:net";
import type { OperationRequest } from "@draftyak/protocol/device-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminExecutor } from "../../src/identity/pending-admin/approvals.ts";
import type { PendingAdminService } from "../../src/identity/pending-admin/service.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ServiceFixture } from "./service-fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ checkChallenge },
	{ AuthzError },
	{ deviceListeners },
	{ removeDeviceBind },
	{ nativeApprovals },
	{ changeListeners, heldPort },
	{ count, envelope, refusal, refusalOf, refused, row, SAS },
	{ native, serviceFixture },
] = await Promise.all([
	import("@draftyak/protocol/device-api"),
	import("../../src/authz/errors.ts"),
	import("../../src/identity/device-pairing/listener-record.ts"),
	import("../../src/identity/device-pairing/listener-changes.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../m4-pairing/admin-listeners.ts"),
	import("./fixture.ts"),
	import("./service-fixture.ts"),
]);

const HOST = "127.0.0.1";
const NAME = "dytest-kestrel.home.arpa";
/** Of a network that no computer here has. */
const ELSEWHERE = "10.255.255.1:8443";
const INVALID = refused("INVALID_REQUEST");
const STALE = refused("STALE");
const SPENT = refused("CHALLENGE_INVALID");

const fixtures: ServiceFixture[] = [];
async function setup(): Promise<ServiceFixture> {
	const f = await serviceFixture();
	fixtures.push(f);
	return f;
}
afterEach(async () => {
	vi.restoreAllMocks();
	try {
		for (const f of fixtures) {
			const events = f.session.store.read((db) => db.all("SELECT * FROM main.events"));
			for (const kept of [JSON.stringify(events), f.auditLog()])
				expect(kept).not.toMatch(/127\.0\.0|10\.255|kestrel/);
		}
	} finally {
		for (const f of fixtures.splice(0)) await f.close();
	}
});

async function freePort(): Promise<number> {
	const { port, release } = await heldPort();
	await release();
	return port;
}
const freeAddress = async (): Promise<string> => `${HOST}:${await freePort()}`;
const adding = (address: string): OperationRequest => ({
	kind: "access.bind-address-add",
	ids: [],
	address,
});
const advertising = (...addresses: string[]): OperationRequest => ({
	kind: "access.advertised-addresses-set",
	ids: [],
	addresses,
});
function recorded({ session }: ServiceFixture) {
	const { binds, advertised } = session.store.read((db) =>
		deviceListeners(db, session.devices.state(db)),
	);
	return { binds: binds.map(({ address, port }) => `${address}:${port}`), advertised };
}
/** What the approval window does: request, review, check the challenge against it, sign. */
function approval(
	f: ServiceFixture,
	service: PendingAdminService,
	request: OperationRequest,
	device: TestDevice = f.device,
) {
	const { peer } = device;
	const { id } = service.open(peer, request);
	const review = service.review(peer, id);
	const challenge = () => {
		const asked = { kind: "admin.v1", id } as const;
		const issued = service.challenge(peer, asked);
		const facts = { hub: f.session.identity.hid, device: native.idOf(device) };
		expect(checkChallenge(issued, review, asked, facts)).toBe(true);
		return issued;
	};
	const issued = challenge();
	const accept = (pin?: string, signed = issued) =>
		service.accept(peer, "admin.v1", envelope(signed, device, pin));
	return { id, review, challenge, accept };
}
const approve = (f: ServiceFixture, service: PendingAdminService, request: OperationRequest) =>
	approval(f, service, request).accept();
const opening = (f: ServiceFixture, service: PendingAdminService, request: OperationRequest) =>
	refusal(() => service.open(f.device.peer, request));
/** Another device of the owner, confirmed by the first one. */
async function confirmed(f: ServiceFixture, preset: "desktop" | "mobile"): Promise<TestDevice> {
	const device = await f.candidate();
	const service = f.create({ pairConfirmSas: () => SAS });
	const { id } = service.open(f.device.peer, {
		kind: "pair-confirm",
		ids: [native.idOf(device)],
		preset,
	});
	const challenge = service.challenge(f.device.peer, { kind: "pair-confirm.v1", id });
	await service.accept(f.device.peer, "pair-confirm.v1", envelope(challenge, f.device));
	return device;
}

describe("adding an address for devices", () => {
	it("saves exactly the reviewed address and port, once", async () => {
		const f = await setup();
		const service = f.create();
		const [first, second] = [await freeAddress(), await freeAddress()];
		await approve(f, service, adding(first));
		const { id, review, accept } = approval(f, service, adding(second));
		expect(review).toMatchObject({
			kind: "access.bind-address-add",
			digest: row(f, id)?.target_digest,
			subject: { current: [first], address: second },
			remainingMs: 120_000,
		});
		expect(recorded(f).binds).toEqual([first]);

		expect(await accept()).toEqual({ kind: "admin.v1", id });
		expect(recorded(f)).toEqual({ binds: [first, second], advertised: undefined });
		expect(row(f, id)?.consumed_at).toBe(f.time.wall);
		const audit = f.auditLog();
		expect(audit.match(/"access\.bind_address_added"/g)).toHaveLength(2);
		expect(audit.match(/"admin\.access_bind_address_add\.approved"/g)).toHaveLength(2);

		expect(await refusalOf(accept())).toEqual(SPENT);
		expect(refusal(() => service.review(f.device.peer, id))).toEqual(STALE);
		expect(opening(f, service, adding(second))).toEqual(STALE);
		expect(recorded(f).binds).toEqual([first, second]);
	});

	it.each([
		"0.0.0.0:8443",
		"[::]:8443",
		"[::ffff:127.0.0.1]:8443",
		"[0:0:0:0:0:0:0:1]:8443",
		"127.0.0.1",
		"127.0.0.1:1023",
		"127.0.0.1:65536",
		"127.0.0.1:08443",
		"127.0.0.01:8443",
		`${NAME}:8443`,
		// Written as the contract wants, but the hub never listens at such an address.
		"169.254.10.20:8443",
		"[fe80::1]:8443",
		"192.0.2.10:8443",
		"169.254.169.254:8443",
		ELSEWHERE,
	])("never takes %s", async (address) => {
		const f = await setup();
		expect(opening(f, f.create(), adding(address))).toEqual(INVALID);
		expect(count(f, "pending_admin_operations")).toBe(0);
	});

	it("refuses a ninth address", async () => {
		const f = await setup();
		const service = f.create();
		for (let added = 1; added < 8; added++)
			await changeListeners(f.session, { kind: "bind", address: HOST, port: 40_000 + added });
		const { review, accept } = approval(f, service, adding(await freeAddress()));
		expect((review.subject as { current: readonly string[] }).current).toHaveLength(7);
		await accept();
		expect(opening(f, service, adding(await freeAddress()))).toEqual(STALE);
		expect(recorded(f).binds).toHaveLength(8);
	});

	it("takes an IPv6 address out of its brackets", async () => {
		const f = await setup();
		const port = await freePort();
		const listen = vi.spyOn(Server.prototype, "listen");
		listen.mockImplementation(function (this: Server, ...args: unknown[]) {
			process.nextTick(args[2] as () => void);
			return this;
		});
		await approve(f, f.create(), adding(`[::1]:${port}`));
		expect(listen).toHaveBeenCalledExactlyOnceWith(port, "::1", expect.any(Function));
		expect(recorded(f).binds).toEqual([`::1:${port}`]);
	});

	it.each([HOST, "0.0.0.0"])(
		"refuses a port that another program holds at %s, until that ends",
		async (holding) => {
			const f = await setup();
			const service = f.create();
			const taken = await heldPort(holding);
			const address = `${HOST}:${taken.port}`;
			const { id, review, challenge, accept } = approval(f, service, adding(address));
			const listen = vi.spyOn(Server.prototype, "listen");
			try {
				expect(await refusalOf(accept())).toEqual(STALE);
				// Where a system allows it, even a moment there takes the other program's connections.
				expect(listen).not.toHaveBeenCalled();
				expect(recorded(f).binds).toEqual([]);
				expect(row(f, id)?.consumed_at).toBeNull();
				// This is how a device tells it from a change of the addresses, which ends the operation.
				expect(service.review(f.device.peer, id)).toEqual(review);
			} finally {
				await taken.release();
			}
			expect(await accept(undefined, challenge())).toEqual({ kind: "admin.v1", id });
			expect(recorded(f).binds).toEqual([address]);
		},
	);

	it("leaves every other reason not to listen to the listener itself", async () => {
		const f = await setup();
		const address = await freeAddress();
		const { accept } = approval(f, f.create(), adding(address));
		vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server) {
			const error = Object.assign(new Error("DYTEST"), { code: "EACCES" });
			process.nextTick(() => this.emit("error", error));
			return this;
		});
		await accept();
		expect(recorded(f).binds).toEqual([address]);
	});

	it("listens nowhere before the PIN", async () => {
		const f = await setup();
		const address = await freeAddress();
		const listen = vi.spyOn(Server.prototype, "listen");
		const { accept } = approval(f, f.create(), adding(address));
		expect(await refusalOf(accept("104857"))).toEqual(refused("PIN_REFUSED", "PIN_INVALID"));
		expect(listen).not.toHaveBeenCalled();
		expect(recorded(f).binds).toEqual([]);
	});

	it("looks at the addresses and the device again once it has tried the port", async () => {
		const f = await setup();
		const { session } = f;
		await confirmed(f, "desktop");
		const meanwhile = async (work: (tx: SqlTransaction) => unknown) => {
			const { accept } = approval(f, f.create(), adding(await freeAddress()));
			const { listen } = Server.prototype;
			const trying = vi.spyOn(Server.prototype, "listen");
			trying.mockImplementation(function (this: Server, ...args) {
				session.store.write(work);
				return Reflect.apply(listen, this, args);
			});
			const answer = await refusalOf(accept());
			trying.mockRestore();
			return answer;
		};
		const bind = await changeListeners(session, { kind: "bind", address: HOST, port: 40_000 });
		expect(await meanwhile((tx) => removeDeviceBind(session, tx, bind, { kind: "cli" }))).toEqual(
			STALE,
		);
		expect(
			await meanwhile((tx) => session.devices.revoke(tx, native.idOf(f.device), { kind: "cli" })),
		).toEqual(refused("DEVICE_REFUSED", "FORBIDDEN"));
		expect(recorded(f).binds).toEqual([]);
	});
});

describe("setting the addresses that pairing codes name", () => {
	it("replaces the whole setting, and an empty list clears it", async () => {
		const f = await setup();
		const service = f.create();
		const port = await freePort();
		const [address, name] = [`${HOST}:${port}`, `${NAME}:${port}`];
		await approve(f, service, adding(address));
		const { review, accept } = approval(f, service, advertising(name, address));
		expect(review).toMatchObject({
			kind: "access.advertised-addresses-set",
			subject: { current: [], addresses: [name, address] },
		});
		await accept();
		expect(recorded(f).advertised).toEqual([name, address]);
		expect(opening(f, service, advertising(name, address))).toEqual(STALE);

		const cleared = approval(f, service, advertising());
		expect(cleared.review.subject).toEqual({ current: [name, address], addresses: [] });
		await cleared.accept();
		expect(recorded(f)).toEqual({ binds: [address], advertised: undefined });
		const audit = f.auditLog();
		expect(audit.match(/"access\.advertised_addresses_set"/g)).toHaveLength(2);
		expect(audit.match(/"admin\.access_advertised_addresses_set\.approved"/g)).toHaveLength(2);
	});

	it("refuses a list that changes nothing, leads nowhere or doesn't fit a pairing code", async () => {
		const f = await setup();
		const service = f.create();
		const port = await freePort();
		await approve(f, service, adding(`${HOST}:${port}`));
		const long = Array.from({ length: 8 }, (_, i) => `${`${i}`.padEnd(60, "a")}.arpa:${port}`);
		expect(opening(f, service, advertising())).toEqual(STALE);
		for (const addresses of [
			[`${HOST}:${port}`, `${NAME}:${port + 1}`],
			[ELSEWHERE],
			long,
			[NAME],
			["0.0.0.0:8443"],
			["[::]:8443"],
		])
			expect(opening(f, service, advertising(...addresses))).toEqual(INVALID);
		expect(recorded(f).advertised).toBeUndefined();
	});
});

describe("either change", () => {
	it("ends with any other change of the addresses, also with one that was undone", async () => {
		const f = await setup();
		const service = f.create();
		const port = await freePort();
		const address = `${HOST}:${port}`;
		const bind = (at: number) =>
			changeListeners(f.session, { kind: "bind", address: HOST, port: at });
		const remove = (id: string): void =>
			f.session.store.write((tx) => removeDeviceBind(f.session, tx, id, { kind: "cli" }));
		const ended = async ({ id, challenge, accept }: ReturnType<typeof approval>) => {
			expect(refusal(() => service.review(f.device.peer, id))).toEqual(STALE);
			expect(refusal(challenge)).toEqual(STALE);
			expect(await refusalOf(accept())).toEqual(STALE);
		};
		const id = await bind(port);
		const windows = [
			approval(f, service, adding(await freeAddress())),
			approval(f, service, advertising(address)),
		];
		remove(await bind(40_000));
		expect(recorded(f).binds).toEqual([address]);
		for (const window of windows) await ended(window);

		const named = approval(f, service, advertising(address));
		remove(id);
		await ended(named);
		expect(recorded(f)).toEqual({ binds: [], advertised: undefined });
	});

	it("goes through for one of two devices that approve at once", async () => {
		const f = await setup();
		const other = await confirmed(f, "desktop");
		const service = f.create();
		const wanted = [await freeAddress(), await freeAddress()];
		const windows = [f.device, other].map((device, i) =>
			approval(f, service, adding(wanted[i] as string), device),
		);
		const answers = await Promise.all(
			windows.map(({ accept }) => accept().catch((reason: unknown) => reason)),
		);
		const lost = answers.findIndex((answer) => answer instanceof Error);
		expect(await refusalOf(Promise.reject(answers[lost]))).toEqual(STALE);
		expect(recorded(f).binds).toEqual([wanted[1 - lost]]);
	});

	it("is closed to a device without the admin right", async () => {
		const f = await setup();
		const phone = await confirmed(f, "mobile");
		const waiting = await f.candidate();
		const service = f.create();
		const executors = new Map<string, AdminExecutor>(
			nativeApprovals(f.session).get().addressChanges,
		);
		const [address, before] = [await freeAddress(), count(f, "pending_admin_operations")];
		for (const { peer } of [phone, waiting])
			for (const request of [adding(address), advertising(address)]) {
				expect(refusal(() => service.open(peer, request))).toEqual(
					refused("DEVICE_REFUSED", "FORBIDDEN"),
				);
				// The part that reads the addresses asks for the right itself.
				expect(() => executors.get(request.kind)?.open(peer, request)).toThrow(AuthzError);
			}
		expect(count(f, "pending_admin_operations")).toBe(before);
	});
});
