import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuditChain } from "../../src/audit/chain.ts";
import {
	currentPinVersion,
	installPinForRestore,
	type PinInitialization,
	type PinProof,
	type PinReplacement,
	PinService,
} from "../../src/identity/pin.ts";
import { newId } from "../../src/kernel/ids.ts";
import { fixture, removeFixture } from "./helpers.ts";

const OLD = "738294";
// Long enough not to turn up by chance in the ids and hashes of a log.
const NEW = "482915730284";
const SCOPE = "admin.security-pin-change:n1";
const user = newId(1);
const change = { device: newId(2), operation: newId(3) };
const bytes = (pin: string): Buffer => Buffer.from(pin, "utf8");

let f: Awaited<ReturnType<typeof fixture>>;
let audit: AuditChain;
let pins: PinService;
let wall: number;
let mono: number;
const elapse = (ms: number) => {
	wall += ms;
	mono += ms;
};
const restart = () => {
	pins.lock();
	mono = 0;
	pins = new PinService(f.store, audit, { wallMs: () => wall });
};
beforeEach(async () => {
	f = await fixture();
	wall = 1_800_000_000_000;
	mono = 1_000;
	vi.spyOn(performance, "now").mockImplementation(() => mono);
	const key = f.key.derive("audit");
	audit = new AuditChain(key);
	key.fill(0);
	pins = new PinService(f.store, audit, { wallMs: () => wall });
	f.store.write((tx) => tx.run("INSERT INTO users VALUES(?,?)", [user, wall]));
	await pins.initialize(user, OLD);
});
afterEach(() => {
	vi.restoreAllMocks();
	pins.lock();
	f.store.close();
	audit.destroy();
	f.key.destroy();
	removeFixture(f.dir);
});

const stored = () =>
	f.store.read((db) =>
		db.get<{ version: number; failures: number; locked_until: number }>(
			"SELECT version,failures,locked_until FROM main.approval_pins WHERE user_id=?",
			[user],
		),
	);
const material = () =>
	f.store.read((db) =>
		db.get<{ salt: Buffer; hash: Buffer }>(
			"SELECT salt,hash FROM main.approval_pins WHERE user_id=?",
			[user],
		),
	);
const events = (): Record<string, unknown>[] =>
	f.store
		.read((db) => audit.exportVerifiedJsonl(db))
		.jsonl.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
const prepare = (pin: string, version = 1) => pins.prepareReplacement(user, bytes(pin), version);
/** What an accepting transaction does: it consumes the proof of the old PIN and swaps the record. */
const swap = (prepared: PinReplacement, proof: PinProof, scope = SCOPE) =>
	f.store.write((tx) => {
		pins.consume(tx, proof, user, SCOPE);
		pins.replace(tx, prepared, user, scope, change);
	});
const only = async (pin: string, refused: string) => {
	pins.discard(await pins.verify(user, pin, SCOPE));
	await expect(pins.verify(user, refused, SCOPE)).rejects.toThrow("PIN_INVALID");
};

it("puts a new PIN in the place of the old one and records only that it did", async () => {
	const before = material();
	const proof = await pins.verify(user, OLD, SCOPE);
	const secret = bytes(NEW);
	const pending = pins.prepareReplacement(user, secret, 1);
	// The caller's bytes were copied, and no write lock spans the hashing.
	secret.fill(0);
	f.store.write((tx) => tx.run("UPDATE users SET created_at=2 WHERE id=?", [user]));
	const prepared = await pending;
	expect(JSON.stringify(prepared)).toBe("{}");
	expect(stored()).toEqual({ version: 1, failures: 0, locked_until: 0 });
	swap(prepared, proof);

	expect(stored()).toEqual({ version: 2, failures: 0, locked_until: 0 });
	expect(f.store.read((db) => currentPinVersion(db, user))).toBe(2);
	const after = material();
	expect(after?.salt.equals(before?.salt ?? Buffer.alloc(0))).toBe(false);
	expect(after?.hash.equals(before?.hash ?? Buffer.alloc(0))).toBe(false);
	expect(events().filter(({ action }) => action === "pin.changed")).toMatchObject([
		{
			at: wall,
			actor: { kind: "device", id: change.device },
			refs: { user, operation: change.operation },
		},
	]);
	await only(NEW, OLD);
	const log = JSON.stringify(events());
	expect(log).not.toContain(NEW);
	restart();
	await only(NEW, OLD);
});

it("voids every proof of the old PIN and every check of it still in flight", async () => {
	const held = await pins.verify(user, OLD, "approval:n1");
	const proof = await pins.verify(user, OLD, SCOPE);
	const prepared = await prepare(NEW);
	const checking = pins.verify(user, OLD, "approval:n2");
	swap(prepared, proof);
	await expect(checking).rejects.toThrow("PIN_CHANGED");
	expect(() => f.store.write((tx) => pins.consume(tx, held, user, "approval:n1"))).toThrow(
		"PIN_CHANGED",
	);
	expect(stored()).toEqual({ version: 2, failures: 0, locked_until: 0 });
});

it("needs a proof of the old PIN from the same transaction, operation and user", async () => {
	const other = newId(4);
	f.store.write((tx) => tx.run("INSERT INTO users VALUES(?,?)", [other, wall]));
	await pins.initialize(other, OLD);

	const bare = await prepare(NEW);
	expect(() => f.store.write((tx) => pins.replace(tx, bare, user, SCOPE, change))).toThrow(
		"PIN_REQUIRED",
	);

	const earlier = await prepare(NEW);
	const consumed = await pins.verify(user, OLD, SCOPE);
	f.store.write((tx) => pins.consume(tx, consumed, user, SCOPE));
	expect(() => f.store.write((tx) => pins.replace(tx, earlier, user, SCOPE, change))).toThrow(
		"PIN_REQUIRED",
	);

	const elsewhere = await pins.verify(user, OLD, SCOPE);
	const scoped = await prepare(NEW);
	expect(() => swap(scoped, elsewhere, "admin.security-pin-change:n2")).toThrow("PIN_REQUIRED");

	const foreign = await pins.verify(other, OLD, SCOPE);
	const crossed = await prepare(NEW);
	expect(() =>
		f.store.write((tx) => {
			pins.consume(tx, foreign, other, SCOPE);
			pins.replace(tx, crossed, user, SCOPE, change);
		}),
	).toThrow("PIN_REQUIRED");
	const misnamed = await pins.verify(other, OLD, SCOPE);
	const owned = await prepare(NEW);
	expect(() =>
		f.store.write((tx) => {
			pins.consume(tx, misnamed, other, SCOPE);
			pins.replace(tx, owned, other, SCOPE, change);
		}),
	).toThrow("PIN_REQUIRED");

	// One proof changes one PIN once.
	const [first, second] = [await prepare(NEW), await prepare("555555")];
	const proof = await pins.verify(user, OLD, SCOPE);
	f.store.write((tx) => {
		pins.consume(tx, proof, user, SCOPE);
		pins.replace(tx, first, user, SCOPE, change);
		expect(() => pins.replace(tx, second, user, SCOPE, change)).toThrow("PIN_REQUIRED");
		expect(() => pins.replace(tx, first, user, SCOPE, change)).toThrow("PIN_REQUIRED");
	});
	expect(stored()?.version).toBe(2);
	await only(NEW, OLD);
	expect(events().filter(({ action }) => action === "pin.changed")).toHaveLength(1);
});

it("refuses a replacement prepared for any other version than the one in force", async () => {
	const late = await prepare("555555");
	swap(await prepare(NEW), await pins.verify(user, OLD, SCOPE));
	for (const prepared of [late, await prepare("666666", 3)]) {
		const proof = await pins.verify(user, NEW, SCOPE);
		expect(() => swap(prepared, proof)).toThrow("PIN_CHANGED");
	}
	expect(stored()?.version).toBe(2);
	await only(NEW, "555555");
});

it("takes 6 to 64 ASCII digits as bytes, for a version that has a next one", async () => {
	for (const pin of [
		bytes("12345"),
		bytes("1".repeat(65)),
		bytes("48291a"),
		bytes("482 915"),
		bytes("482915\n"),
		bytes("７３８２９４"),
		new Uint8Array(0),
		new Uint16Array(3).fill(0x3131),
		new Proxy(bytes(NEW), {}),
		NEW,
		[0x31, 0x31, 0x31, 0x31, 0x31, 0x31],
		undefined,
	])
		await expect(pins.prepareReplacement(user, pin as Uint8Array, 1)).rejects.toThrow(
			"PIN_INVALID",
		);
	await expect(pins.prepareReplacement("owner", bytes(NEW), 1)).rejects.toThrow("PIN_INVALID");
	for (const version of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER, "1"])
		await expect(pins.prepareReplacement(user, bytes(NEW), version as number)).rejects.toThrow(
			"PIN_CHANGED",
		);
	for (const pin of ["000000", "9".repeat(64)]) pins.discard(await prepare(pin));
});

it("keeps first PINs, replacements and restored PINs apart", async () => {
	const proof = await pins.verify(user, OLD, SCOPE);
	const first = await pins.prepareInitialization(user, NEW);
	expect(() => swap(first as unknown as PinReplacement, proof)).toThrow("PIN_REQUIRED");
	const candidate = newId(5);
	f.store.write((tx) => tx.run("INSERT INTO users VALUES(?,?)", [candidate, wall]));
	const [installed, restored] = [
		(await pins.prepareReplacement(candidate, bytes(NEW), 1)) as unknown as PinInitialization,
		(await prepare(NEW)) as unknown as PinInitialization,
	];
	expect(() => f.store.write((tx) => pins.install(tx, installed, candidate))).toThrow(
		"PIN_REQUIRED",
	);
	expect(() => f.store.write((tx) => installPinForRestore(pins, tx, restored, user))).toThrow(
		"PIN_REQUIRED",
	);
	expect(stored()?.version).toBe(1);
	await only(OLD, NEW);
});

it("leaves the count of wrong PINs as it is", async () => {
	const proof = await pins.verify(user, OLD, SCOPE);
	const prepared = await prepare(NEW);
	for (let wrong = 0; wrong < 2; wrong++)
		await expect(pins.verify(user, "999999", SCOPE)).rejects.toThrow("PIN_INVALID");
	swap(prepared, proof);
	expect(stored()).toEqual({ version: 2, failures: 2, locked_until: 0 });
	for (let wrong = 0; wrong < 2; wrong++)
		await expect(pins.verify(user, OLD, SCOPE)).rejects.toThrow("PIN_INVALID");
	await expect(pins.verify(user, OLD, SCOPE)).rejects.toThrow("PIN_LOCKED");
	await expect(pins.verify(user, NEW, SCOPE)).rejects.toThrow("PIN_LOCKED");
});

it("is no way around a lockout that began after the old PIN was checked", async () => {
	const proof = await pins.verify(user, OLD, SCOPE);
	const prepared = await prepare(NEW);
	for (let wrong = 0; wrong < 4; wrong++)
		await expect(pins.verify(user, "999999", SCOPE)).rejects.toThrow("PIN_INVALID");
	await expect(pins.verify(user, "999999", SCOPE)).rejects.toThrow("PIN_LOCKED");
	const locked = stored();
	expect(locked).toEqual({ version: 1, failures: 5, locked_until: wall + 900_000 });
	expect(() => swap(prepared, proof)).toThrow("PIN_CHANGED");
	expect(stored()).toEqual(locked);
	await expect(pins.verify(user, OLD, SCOPE)).rejects.toThrow("PIN_LOCKED");
	elapse(900_001);
	await only(OLD, NEW);
});

it("leaves the old PIN whole when its transaction fails after the swap", async () => {
	const proof = await pins.verify(user, OLD, SCOPE);
	const prepared = await prepare(NEW);
	expect(() =>
		f.store.write((tx) => {
			pins.consume(tx, proof, user, SCOPE);
			pins.replace(tx, prepared, user, SCOPE, change);
			throw new Error("DYTEST stopped before the commit");
		}),
	).toThrow("DYTEST stopped before the commit");
	expect(stored()).toEqual({ version: 1, failures: 0, locked_until: 0 });
	expect(events().some(({ action }) => action === "pin.changed")).toBe(false);
	const again = await pins.verify(user, OLD, SCOPE);
	expect(() => swap(prepared, again)).toThrow("PIN_REQUIRED");
	restart();
	await only(OLD, NEW);
});

it("forgets a prepared PIN after thirty seconds, on discard and when the hub locks", async () => {
	const [exact, late, discarded] = [
		await prepare(NEW),
		await prepare("555555"),
		await prepare("666666"),
	];
	pins.discard(discarded);
	const unused = await pins.verify(user, OLD, SCOPE);
	expect(() => swap(discarded, unused)).toThrow("PIN_REQUIRED");
	elapse(30_000);
	swap(exact, await pins.verify(user, OLD, SCOPE));
	const proof = await pins.verify(user, NEW, SCOPE);
	elapse(1);
	expect(() => swap(late, proof)).toThrow("PIN_REQUIRED");

	const pending = prepare("777777", 2);
	pins.lock();
	await expect(pending).rejects.toThrow("PIN_REQUIRED");
	await expect(prepare("777777", 2)).rejects.toThrow("PIN_REQUIRED");
	expect(stored()?.version).toBe(2);
});

it("hashes no more than four PINs at once", async () => {
	const four = Array.from({ length: 4 }, () => prepare(NEW));
	await expect(prepare(NEW)).rejects.toThrow("PIN_BUSY");
	await expect(pins.verify(user, OLD, SCOPE)).rejects.toThrow("PIN_BUSY");
	for (const prepared of await Promise.all(four)) pins.discard(prepared);
	await only(OLD, NEW);
});

it("takes the PIN in force again as a change of its own", async () => {
	const held = await pins.verify(user, OLD, "approval:n1");
	swap(await prepare(OLD), await pins.verify(user, OLD, SCOPE));
	expect(stored()?.version).toBe(2);
	expect(() => f.store.write((tx) => pins.consume(tx, held, user, "approval:n1"))).toThrow(
		"PIN_CHANGED",
	);
	await only(OLD, NEW);
});
