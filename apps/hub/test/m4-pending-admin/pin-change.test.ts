import { copyFileSync } from "node:fs";
import path from "node:path";
import type { Challenge, OperationRequest, SignedEnvelope } from "@draftyak/protocol/device-api";
import type { ConfirmationPreset } from "@draftyak/protocol/entities/device";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PendingAdminService } from "../../src/identity/pending-admin/service.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ServiceFixture } from "./service-fixture.ts";

const kdf = vi.hoisted(() => ({
	runs: [] as {
		readonly pin: string;
		readonly input: Uint8Array;
		readonly salt: Uint8Array;
		readonly settings: object;
	}[],
	hold: undefined as
		| { readonly pin: string; readonly reach: () => void; readonly released: Promise<void> }
		| undefined,
}));
// The real Argon2id. A test can hold back its answer for one PIN: hashed, but not yet committed.
vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>();
	const argon2: typeof actual.argon2 = (algorithm, params, callback) => {
		const { message, nonce, ...settings } = params;
		const input = message as Uint8Array;
		const pin = Buffer.from(input).toString("latin1");
		kdf.runs.push({
			pin,
			input,
			salt: nonce as Uint8Array,
			settings: { algorithm, ...settings },
		});
		const { hold } = kdf;
		if (hold?.pin !== pin) return actual.argon2(algorithm, params, callback);
		kdf.hold = undefined;
		actual.argon2(algorithm, params, (error, output) => {
			hold.reach();
			void hold.released.then(() => callback(error, output));
		});
	};
	return { ...actual, argon2 };
});

requireLoopbackNetworkGuard();
const { count, envelope, misSigned, refusal, refusalOf, refused, row } = await import(
	"./fixture.ts"
);
const { native, serviceFixture } = await import("./service-fixture.ts");
const { nativeBinding } = await import("../store/helpers.ts");
const { AuditChain } = await import("../../src/audit/chain.ts");
const { CAPABILITY_BITS } = await import("../../src/authz/decide.ts");
const { advanceEpochForRestore } = await import("../../src/identity/devices.ts");
const { PinService } = await import("../../src/identity/pin.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { nativeApprovals, nativeDeviceAuthority } = await import("../../src/lifecycle/session.ts");
const { HubStore } = await import("../../src/store/store.ts");
const { checkChallenge, checkRouteResponse } = await import("@draftyak/protocol/device-api");

const OLD = native.PIN;
const NEW = "482915730284";
const OTHER = "555555000000";
const TTL_MS = 120_000;
const CHANGE: OperationRequest = { kind: "security.pin-change", ids: [] };
const modeFull = (account: string): OperationRequest => ({
	kind: "account.mode-full",
	ids: [account],
});
const stale = refused("STALE");
const unknown = refused("NOT_FOUND");
const denied = refused("DEVICE_REFUSED", "FORBIDDEN");
const wrongPin = refused("PIN_REFUSED", "PIN_INVALID");
const lockedPin = refused("PIN_REFUSED", "PIN_LOCKED");

const fixtures: ServiceFixture[] = [];
async function setup(): Promise<ServiceFixture> {
	const f = await serviceFixture();
	fixtures.push(f);
	return f;
}
afterEach(async () => {
	vi.useRealTimers();
	kdf.hold = undefined;
	kdf.runs.length = 0;
	for (const f of fixtures.splice(0)) await f.close();
});

type Service = PendingAdminService;
const open = (service: Service, device: TestDevice): string => service.open(device.peer, CHANGE).id;
const send = (service: Service, device: TestDevice, id: string, secret = NEW) =>
	service.secret(device.peer, id, { secret });
const ask = (service: Service, device: TestDevice, id: string): Challenge =>
	service.challenge(device.peer, { kind: "admin.v1", id });
const accept = (service: Service, device: TestDevice, signed: SignedEnvelope) =>
	service.accept(device.peer, "admin.v1", signed);
/** A change that only waits for the hub to check the old PIN. */
function ready(service: Service, device: TestDevice, pin = NEW) {
	const id = open(service, device);
	send(service, device, id, pin);
	return { id, signed: envelope(ask(service, device, id), device) };
}
/** Another device of the owner, confirmed by the first one. */
async function confirmed(f: ServiceFixture, preset: ConfirmationPreset): Promise<TestDevice> {
	const candidate = await f.candidate();
	const service = f.create();
	const { id } = service.open(f.device.peer, {
		kind: "pair-confirm",
		ids: [native.idOf(candidate)],
		preset,
	});
	const challenge = service.challenge(f.device.peer, { kind: "pair-confirm.v1", id });
	await service.accept(f.device.peer, "pair-confirm.v1", envelope(challenge, f.device));
	return candidate;
}
/** Holds the change to `pin` back once that PIN is hashed. */
function pause(pin: string) {
	let reach = () => {};
	let release = () => {};
	const reached = new Promise<void>((resolve) => {
		reach = resolve;
	});
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	kdf.hold = { pin, reach, released };
	return { reached, release };
}
/** The hub's own copy of the secret, not a copy of it. */
const kept = (f: ServiceFixture, id: string): Uint8Array =>
	nativeApprovals(f.session)
		.get()
		.records.withSecret(id, (secret) => secret);
const digits = (secret: Uint8Array): string => Buffer.from(secret).toString("latin1");
const ERASED = "\0".repeat(NEW.length);

interface StoredPin {
	readonly version: number;
	readonly failures: number;
	readonly locked_until: number;
	readonly material: string;
}
const PIN_ROW =
	"SELECT version,failures,locked_until,hex(salt)||hex(hash) AS material FROM main.approval_pins";
const storedPin = (f: ServiceFixture): StoredPin | undefined =>
	f.session.store.read((db) => db.get<StoredPin>(PIN_ROW));
const check = async (f: ServiceFixture, pin: string): Promise<void> => {
	const { pins } = f.session;
	pins.discard(await pins.verify(native.owner(f.native), pin, "dytest:check"));
};
/** One PIN opens the hub and the other one doesn't. */
async function inForce(f: ServiceFixture, pin: string, not: string): Promise<void> {
	await expect(check(f, not)).rejects.toThrow("PIN_INVALID");
	await check(f, pin);
}
/** Every value of every table, blobs as text. */
function everything(f: ServiceFixture): string {
	return f.session.store.read((db) =>
		db
			.all<{ name: string }>("SELECT name FROM main.sqlite_schema WHERE type='table'")
			.flatMap(({ name }) => db.all<Record<string, unknown>>(`SELECT * FROM main."${name}"`))
			.flatMap((record) => Object.values(record))
			.map((value) => (Buffer.isBuffer(value) ? value.toString("latin1") : String(value)))
			.join("\n"),
	);
}
const actions = (f: ServiceFixture): string[] =>
	f
		.auditLog()
		.trim()
		.split("\n")
		.map((line) => (JSON.parse(line) as { action: string }).action);

describe("changing the PIN", () => {
	it("goes from the request to its effect with one secret and one approval", async () => {
		const f = await setup();
		const service = f.create();
		const id = open(service, f.device);
		const review = service.review(f.device.peer, id);
		expect(checkRouteResponse("operation-review", review)).toBe(true);
		expect(review).toEqual({
			id,
			kind: "security.pin-change",
			digest: row(f, id)?.target_digest,
			subject: { scope: "pin", ownerUserId: native.owner(f.native), pinVersion: 1 },
			expiresAt: f.time.wall + TTL_MS,
			remainingMs: TTL_MS,
		});
		expect(refusal(() => ask(service, f.device, id))).toEqual(stale);
		expect(count(f, "pending_admin_challenges")).toBe(0);
		expect(row(f, id)?.challenge_id).toBeNull();

		expect(send(service, f.device, id)).toEqual({ id });
		const wanted = { kind: "admin.v1", id } as const;
		const challenge = ask(service, f.device, id);
		expect(
			checkChallenge(challenge, review, wanted, {
				hub: f.session.identity.hid,
				device: native.idOf(f.device),
			}),
		).toBe(true);
		const signed = envelope(challenge, f.device);
		const before = storedPin(f);
		expect(await accept(service, f.device, signed)).toEqual(wanted);

		const after = storedPin(f);
		expect(after).toMatchObject({ version: 2, failures: 0, locked_until: 0 });
		expect(after?.material).not.toBe(before?.material);
		expect(row(f, id)?.consumed_at).toBe(f.time.wall);
		expect(
			f.session.store.read((db) => db.all("SELECT * FROM main.pending_admin_challenges")),
		).toMatchObject([
			{
				target_id: id,
				data_class: "hub.state",
				target_version: 1,
				consumed_at: f.time.wall,
				burned_at: null,
				signature: signed.signature,
			},
		]);
		expect(actions(f).filter((action) => action.includes("change"))).toEqual([
			"admin.pin_change.opened",
			"pin.changed",
		]);
		await inForce(f, NEW, OLD);

		expect((await refusalOf(accept(service, f.device, signed))).wire).toBe("CHALLENGE_INVALID");
		for (const again of [
			() => service.review(f.device.peer, id),
			() => send(service, f.device, id),
			() => ask(service, f.device, id),
		])
			expect(refusal(again)).toEqual(stale);
		const log = f.auditLog();
		for (const secret of [NEW, signed.signature, signed.statement])
			expect(log).not.toContain(secret);
		expect(everything(f)).not.toContain(NEW);
		const hashed = kdf.runs.filter(({ pin }) => pin === NEW);
		expect(hashed.map(({ settings }) => settings)).toEqual(
			hashed.map(() => ({
				algorithm: "argon2id",
				parallelism: 4,
				tagLength: 32,
				memory: 65_536,
				passes: 3,
			})),
		);
		expect(hashed.map(({ input }) => digits(input))).toEqual([ERASED, ERASED]);
	});

	it("lets approvals that already waited for a PIN go on with the new one", async () => {
		const f = await setup();
		const service = f.create();
		const waiting = [f.createAccount(), f.createAccount()].map((account) => {
			const { id } = service.open(f.device.peer, modeFull(account));
			return { account, id, signed: envelope(ask(service, f.device, id), f.device) };
		});
		await accept(service, f.device, ready(service, f.device).signed);

		const [first, second] = waiting;
		if (!first || !second) throw new Error("DYTEST operation missing");
		await accept(service, f.device, { ...first.signed, pin: NEW });
		expect(f.account(first.account).mode).toBe("full");
		expect(await refusalOf(accept(service, f.device, second.signed))).toEqual(wrongPin);
		expect(f.account(second.account).mode).toBe("read_only");
		const again = ask(service, f.device, second.id);
		await accept(service, f.device, envelope(again, f.device, NEW));
		expect(f.account(second.account).mode).toBe("full");
	});

	it("takes the PIN in force again as a new one", async () => {
		const f = await setup();
		const service = f.create();
		const before = storedPin(f);
		await accept(service, f.device, ready(service, f.device, OLD).signed);
		expect(storedPin(f)?.version).toBe(2);
		expect(storedPin(f)?.material).not.toBe(before?.material);
		await check(f, OLD);
	});

	it("names the PIN from the hub's own records, for a device with the admin right", async () => {
		const f = await setup();
		const phone = await confirmed(f, "mobile");
		const service = f.create();
		const opened = count(f, "pending_admin_operations");
		for (const forged of [
			{ ids: [native.owner(f.native)] },
			{ ownerUserId: newId() },
			{ pinVersion: 1 },
			{ scope: "pin" },
			{ secret: NEW },
		])
			expect(refusal(() => service.open(f.device.peer, { ...CHANGE, ...forged }))).toEqual(
				refused("INVALID_REQUEST"),
			);
		expect(refusal(() => open(service, phone))).toEqual(denied);
		f.session.store.write((tx) => tx.run("DELETE FROM main.approval_pins"));
		expect(refusal(() => open(service, f.device))).toEqual(refused("UNAVAILABLE"));
		expect(count(f, "pending_admin_operations")).toBe(opened);
		expect(actions(f)).not.toContain("admin.pin_change.opened");
	});
});

describe("the new PIN on its way", () => {
	it("is taken only from the device that opened the change", async () => {
		const f = await setup();
		const [desktop, phone] = [await confirmed(f, "desktop"), await confirmed(f, "mobile")];
		const service = f.create();
		const id = open(service, f.device);
		const { id: account } = service.open(f.device.peer, modeFull(f.createAccount()));
		const { id: pairing } = service.open(f.device.peer, {
			kind: "pair-confirm",
			ids: [native.idOf(await f.candidate())],
			preset: "cli",
		});
		const foreign = () => {
			for (const [device, target] of [
				[desktop, id],
				[f.device, newId()],
				[f.device, account],
				[f.device, pairing],
			] as const)
				expect(refusal(() => send(service, device, target))).toEqual(unknown);
			for (const target of [id, newId()])
				expect(refusal(() => send(service, phone, target))).toEqual(denied);
		};
		foreign();
		expect(refusal(() => ask(service, f.device, id))).toEqual(stale);
		// What takes no secret never reads as merely too late.
		f.time.mono += TTL_MS + 1;
		foreign();
		expect(refusal(() => send(service, f.device, id))).toEqual(stale);
	});

	it("is taken once and only by the rules of a PIN", async () => {
		const f = await setup();
		const service = f.create();
		const id = open(service, f.device);
		const trap = vi.fn(() => NEW);
		const alloc = vi.spyOn(Buffer, "alloc");
		const copies = (): string[] =>
			alloc.mock.results
				.splice(0)
				.map(({ value }) => digits(value as Buffer))
				.filter((value) => value === NEW || value === ERASED);
		for (const [index, body] of [
			undefined,
			null,
			NEW,
			[NEW],
			{},
			{ secret: "" },
			{ secret: 482915 },
			{ secret: [NEW] },
			{ secret: "12345" },
			{ secret: "1".repeat(65) },
			{ secret: `${NEW.slice(1)}a` },
			{ secret: "482 915" },
			{ secret: `${NEW}\n` },
			{ secret: "４８２９１５" },
			{ secret: NEW, pin: NEW },
			Object.defineProperty({}, "secret", { enumerable: true, get: trap }),
			new Proxy({ secret: NEW }, { get: trap }),
		].entries())
			expect(
				refusal(() => service.secret(f.device.peer, id, body)),
				String(index),
			).toEqual(refused("INVALID_REQUEST"));
		expect(refusal(() => send(service, f.device, `${id}/`))).toEqual(refused("INVALID_REQUEST"));
		expect(trap).not.toHaveBeenCalled();
		// Only the one that came as far as the check was copied, and that copy is gone.
		expect(copies()).toEqual([ERASED]);
		expect(refusal(() => ask(service, f.device, id))).toEqual(stale);

		send(service, f.device, id);
		expect(copies()).toEqual([ERASED, NEW]);
		for (const pin of [NEW, OTHER])
			expect(refusal(() => send(service, f.device, id, pin))).toEqual(stale);
		alloc.mockRestore();
		await accept(service, f.device, envelope(ask(service, f.device, id), f.device));
		await inForce(f, NEW, OTHER);
	});

	it.each<
		[string, (f: ServiceFixture, service: Service, device: TestDevice, id: string) => unknown]
	>([
		[
			"is used",
			(_f, service, device, id) =>
				accept(service, device, envelope(ask(service, device, id), device)),
		],
		[
			"is asked for after its time",
			(f, service, device, id) => {
				f.time.mono += TTL_MS + 1;
				expect(refusal(() => service.review(device.peer, id))).toEqual(stale);
				// A clock that is set back revives neither of them.
				f.time.mono -= TTL_MS + 1;
				expect(refusal(() => service.review(device.peer, id))).toEqual(stale);
				expect(refusal(() => send(service, device, id))).toEqual(stale);
			},
		],
		[
			"loses its device",
			(f, _service, device) =>
				nativeDeviceAuthority(f.session).revocation.revokeFromCli(native.idOf(device)),
		],
		["ends with its service", (_f, service) => service.close()],
		["ends with the session", (f) => f.session.close()],
	])("is overwritten once the operation %s", async (name, end) => {
		const f = await setup();
		const device = await confirmed(f, "desktop");
		const service = f.create();
		const id = open(service, device);
		send(service, device, id);
		const other = open(service, f.device);
		send(service, f.device, other, OTHER);
		const secrets = [kept(f, id), kept(f, other)] as const;
		expect(secrets.map(digits)).toEqual([NEW, OTHER]);
		await end(f, service, device, id);
		expect(digits(secrets[0])).toBe(ERASED);
		// Another device's secret goes only with the service or the session that keeps it.
		expect(digits(secrets[1])).toBe(name.startsWith("ends") ? ERASED : OTHER);
	});

	it("is overwritten when its time is over, though nobody asks again", async () => {
		const f = await setup();
		const service = f.create();
		const id = open(service, f.device);
		f.time.mono += 1_000;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		send(service, f.device, id);
		const secret = kept(f, id);
		vi.advanceTimersByTime(TTL_MS - 1_000);
		expect(digits(secret)).toBe(NEW);
		vi.advanceTimersByTime(1);
		expect(digits(secret)).toBe(ERASED);
		vi.useRealTimers();
		expect(refusal(() => send(service, f.device, id))).toEqual(stale);
		expect(refusal(() => ask(service, f.device, id))).toEqual(stale);
	});
});

describe("what a change of the PIN refuses", () => {
	it("counts a wrong old PIN and keeps the new one for the next try", async () => {
		const f = await setup();
		const service = f.create();
		const { id, signed } = ready(service, f.device);
		expect(await refusalOf(accept(service, f.device, { ...signed, pin: NEW }))).toEqual(wrongPin);
		expect(storedPin(f)).toMatchObject({ version: 1, failures: 1, locked_until: 0 });
		expect((await refusalOf(accept(service, f.device, signed))).wire).toBe("CHALLENGE_INVALID");
		const forged = misSigned(envelope(ask(service, f.device, id), f.device));
		expect(await refusalOf(accept(service, f.device, forged))).toEqual(
			refused("SIGNATURE_INVALID"),
		);
		// Neither of them made the hub hash the new PIN; the first tried it as the old one.
		expect(kdf.runs.filter(({ pin }) => pin === NEW)).toHaveLength(1);
		await accept(service, f.device, envelope(ask(service, f.device, id), f.device));
		expect(storedPin(f)).toMatchObject({ version: 2, failures: 0 });
	});

	it("is no way around the lockout after five wrong PINs", async () => {
		const f = await setup();
		const service = f.create();
		const id = open(service, f.device);
		send(service, f.device, id);
		const before = storedPin(f);
		const tryWith = (pin: string) =>
			refusalOf(accept(service, f.device, envelope(ask(service, f.device, id), f.device, pin)));
		for (let wrong = 1; wrong < 5; wrong++) expect(await tryWith("999999")).toEqual(wrongPin);
		expect(await tryWith("999999")).toEqual(lockedPin);
		expect(await tryWith(OLD)).toEqual(lockedPin);
		expect(kdf.runs.some(({ pin }) => pin === NEW)).toBe(false);
		expect(storedPin(f)).toEqual({ ...before, failures: 5, locked_until: expect.any(Number) });
		expect(storedPin(f)?.locked_until).toBeGreaterThan(0);
		await expect(check(f, OLD)).rejects.toThrow("PIN_LOCKED");
	});

	it("lets one of two changes racing for the same PIN win", async () => {
		const f = await setup();
		const second = await confirmed(f, "desktop");
		const service = f.create();
		const [slow, quick] = [ready(service, f.device), ready(service, second, OTHER)];
		const { reached, release } = pause(NEW);
		const late = refusalOf(accept(service, f.device, slow.signed));
		await reached;
		await accept(service, second, quick.signed);
		release();
		expect(await late).toEqual(stale);
		expect(storedPin(f)).toMatchObject({ version: 2, failures: 0 });
		expect(row(f, slow.id)?.consumed_at).toBeNull();
		await inForce(f, OTHER, NEW);

		const both = await Promise.allSettled([
			accept(service, f.device, {
				...ready(service, f.device, "111111222222").signed,
				pin: OTHER,
			}),
			accept(service, second, { ...ready(service, second, "333333444444").signed, pin: OTHER }),
		]);
		expect(both.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(storedPin(f)?.version).toBe(3);
		const won = both[0]?.status === "fulfilled";
		await inForce(f, won ? "111111222222" : "333333444444", won ? "333333444444" : "111111222222");
	});

	it("ends a change that was opened for a PIN no longer in force", async () => {
		const f = await setup();
		const service = f.create();
		const early = ready(service, f.device, OTHER);
		await accept(service, f.device, ready(service, f.device).signed);
		expect(refusal(() => service.review(f.device.peer, early.id))).toEqual(stale);
		expect(refusal(() => ask(service, f.device, early.id))).toEqual(stale);
		expect(await refusalOf(accept(service, f.device, { ...early.signed, pin: NEW }))).toEqual(
			stale,
		);
		expect(storedPin(f)?.version).toBe(2);
		await inForce(f, NEW, OTHER);
	});

	it.each<[string, string, (f: ServiceFixture, device: TestDevice) => unknown]>([
		[
			"the PIN is locked",
			"PIN_INVALID",
			async (f) => {
				for (let wrong = 0; wrong < 5; wrong++)
					await expect(check(f, "999999")).rejects.toThrow(/^PIN_(?:INVALID|LOCKED)$/);
			},
		],
		[
			"its device is revoked",
			"FORBIDDEN",
			(f, device) => nativeDeviceAuthority(f.session).revocation.revokeFromCli(native.idOf(device)),
		],
		[
			"its device loses the admin right",
			"FORBIDDEN",
			(f, device) =>
				f.session.store.write((tx) =>
					tx.run("UPDATE main.devices SET capabilities=capabilities-? WHERE id=?", [
						CAPABILITY_BITS.admin,
						native.idOf(device),
					]),
				),
		],
		[
			"a restore begins a new epoch",
			"FORBIDDEN",
			(f) => f.session.store.write((tx) => advanceEpochForRestore(f.session.devices, tx)),
		],
		[
			"its time runs out",
			"STALE",
			(f) => {
				f.time.mono += TTL_MS + 1;
			},
		],
		["its service closes", "UNAVAILABLE", (f) => void f.create().close()],
	])("keeps the old PIN when %s while the new one is hashed", async (_name, wire, interrupt) => {
		const f = await setup();
		const device = await confirmed(f, "desktop");
		const service = f.create();
		const { id, signed } = ready(service, device);
		const before = storedPin(f)?.material;
		const { reached, release } = pause(NEW);
		const work = refusalOf(accept(service, device, signed));
		await reached;
		await interrupt(f, device);
		release();
		expect((await work).wire).toBe(wire);
		// The refused hash is cleared together with this salt.
		const salt = kdf.runs.findLast(({ pin }) => pin === NEW)?.salt ?? expect.unreachable();
		expect(digits(salt)).toBe("\0".repeat(16));
		expect(storedPin(f)).toMatchObject({ version: 1, material: before });
		expect(row(f, id)?.consumed_at).toBeNull();
		expect(actions(f)).not.toContain("pin.changed");
	});

	it("changes nothing that the audit log can't record, and can then be approved again", async () => {
		const f = await setup();
		const service = f.create();
		const { id, signed } = ready(service, f.device);
		const before = storedPin(f);
		const { reached, release } = pause(NEW);
		const work = refusalOf(accept(service, f.device, signed));
		await reached;
		const setTag = (tag: string) =>
			f.session.store.write((tx) => tx.run("UPDATE main.audit_meta SET audit_tag=?", [tag]));
		const tag = f.session.store.read((db) =>
			db.get<{ audit_tag: string }>("SELECT audit_tag FROM main.audit_meta"),
		)?.audit_tag;
		setTag("0".repeat(64));
		release();
		expect((await work).wire).toBe("UNAVAILABLE");
		setTag(tag ?? "");
		expect(storedPin(f)).toEqual(before);
		expect(row(f, id)?.consumed_at).toBeNull();
		expect(await accept(service, f.device, signed)).toEqual({ kind: "admin.v1", id });
		await inForce(f, NEW, OLD);
	});

	it("leaves one whole PIN in the files at any moment", async () => {
		const f = await setup();
		const service = f.create();
		const { signed } = ready(service, f.device);
		/** The database as a hub finds it that starts again after losing power now. */
		const afterCrash = async (name: string, pin: string, not: string): Promise<void> => {
			const filename = path.join(f.files.folder, `${name}.db`);
			for (const suffix of ["", "-wal"])
				copyFileSync(`${f.native.filename}${suffix}`, `${filename}${suffix}`);
			const store = new HubStore({ filename, masterKey: f.key, nativeBinding });
			const key = f.key.derive("audit");
			const audit = new AuditChain(key);
			key.fill(0);
			const pins = new PinService(store, audit);
			try {
				const owner = native.owner(f.native);
				await expect(pins.verify(owner, not, "dytest:check")).rejects.toThrow("PIN_INVALID");
				pins.discard(await pins.verify(owner, pin, "dytest:check"));
			} finally {
				pins.lock();
				audit.destroy();
				store.close();
			}
		};
		const { reached, release } = pause(NEW);
		const work = accept(service, f.device, signed);
		await reached;
		await afterCrash("hashed", OLD, NEW);
		release();
		await work;
		await afterCrash("changed", NEW, OLD);
	});

	it("keeps its challenges as fixed as others and drops them with their operation", async () => {
		const f = await setup();
		const service = f.create();
		const { id } = ready(service, f.device);
		const alter = (assignment: string) => () =>
			f.session.store.write((tx) =>
				tx.run(`UPDATE main.pending_admin_challenges SET ${assignment}`),
			);
		expect(alter("target_version=2")).toThrow();
		alter("burned_at=issued_at")();
		expect(alter("burned_at=NULL")).toThrow();
		f.time.wall += TTL_MS + 86_400_001;
		f.time.mono += TTL_MS + 86_400_001;
		open(service, f.device);
		expect(row(f, id)).toBeUndefined();
		expect(count(f, "pending_admin_challenges")).toBe(0);
	});
});
