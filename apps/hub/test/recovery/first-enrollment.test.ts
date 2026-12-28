import fs, { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeDeviceApiContext } from "../../src/api/device/context.ts";
import type { SqlTransaction, HubStore as Store } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";

requireLoopbackNetworkGuard();
// The hub's modules keep these two methods as they are when they load, so the hooks go in first.
const setBytes = Uint8Array.prototype.set;
const copies: { readonly bytes: Uint8Array; readonly held: Buffer }[] = [];
Uint8Array.prototype.set = function (this: Uint8Array, source: ArrayLike<number>, at?: number) {
	setBytes.call(this, source, at);
	if (this.length === 20) copies.push({ bytes: this, held: Buffer.from(this) });
};
const { HubStore } = await import("../../src/store/store.ts");
const write = HubStore.prototype.write;
let diskFull = false;
HubStore.prototype.write = function <T>(this: Store, work: (tx: SqlTransaction) => T): T {
	return write.call(this, (tx) => {
		const result = work(tx);
		if (diskFull && tx.get("SELECT 1 FROM main.native_backup_recovery"))
			throw new Error("DYTEST disk full");
		return result;
	}) as T;
};
const { openNativeDeviceApi } = await import("../../src/api/device/context.ts");
const { NativeDeviceTls } = await import("../../src/authz/native-peer.ts");
const { advanceEpochForRestore } = await import("../../src/identity/devices.ts");
const { openNativeBackupRecovery } = await import("../../src/recovery/backup-recovery.ts");
const { generateRecoveryCode, openRecoveryFile, RECOVERY_FILE } = await import(
	"../../src/recovery/recovery-code.ts"
);
const { nativeBinding, sessionFixture } = await import("../lifecycle/session-helpers.ts");
const { refusal } = await import("../m4-pending-admin/fixture.ts");
const { serviceFixture } = await import("../m4-pending-admin/service-fixture.ts");

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	copies.length = 0;
	diskFull = false;
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function setup(): SessionFixture {
	const files = sessionFixture("draftyak-first-enrollment-");
	cleanups.push(() => files.remove());
	return files;
}
const capsule = (files: SessionFixture): string => path.join(files.folder, RECOVERY_FILE);
/** One start of the hub's device API, as the desktop app makes it. */
const open = (
	files: SessionFixture,
	code?: Uint8Array,
	secret?: Uint8Array,
): Promise<NativeDeviceApiContext> =>
	openNativeDeviceApi(
		{ folder: files.folder, nativeBinding, masterKey: files.key() },
		Object.freeze({ testUpstreams: false }),
		secret,
		code,
	);
async function start(files: SessionFixture, code?: Uint8Array): Promise<void> {
	await (await open(files, code)).close();
}
/** A hub that has an owner and this recovery code, still open. */
async function ownersHub(code: Buffer) {
	const f = await serviceFixture();
	cleanups.push(() => f.close());
	await openNativeBackupRecovery(f.session).enroll(Buffer.from(code));
	return f;
}
const refused = (work: Promise<unknown>, code = "RECOVERY_CODE_REFUSED") =>
	expect(work).rejects.toMatchObject({ code });
/** The code opens the file, and the hub holds the file and its own row for true. */
async function expectEnrolled(files: SessionFixture, code: Buffer): Promise<void> {
	const recovered = openRecoveryFile(files.folder, code);
	const session = await files.open();
	try {
		session.store.assertMasterKey(recovered);
		expect(openNativeBackupRecovery(session).enrolled()).toBe(true);
	} finally {
		recovered.destroy();
		await session.close();
	}
}

describe("the recovery code of the first start", () => {
	it("is bound before the hub answers, and erased from the caller's memory", async () => {
		const files = setup();
		const code = generateRecoveryCode();
		const given = Buffer.from(code);
		const secret = Buffer.alloc(16, 7);
		const hub = await open(files, given, secret);
		expect(existsSync(capsule(files))).toBe(true);
		expect([given, secret]).toEqual([Buffer.alloc(20), Buffer.alloc(16)]);
		await hub.close();
		await expectEnrolled(files, code);
	});

	it("is the only one a later start takes", async () => {
		const files = setup();
		const code = generateRecoveryCode();
		await start(files, Buffer.from(code));
		const kept = readFileSync(capsule(files));
		await start(files, Buffer.from(code));
		await start(files);
		const other = generateRecoveryCode();
		await refused(open(files, other));
		expect(other).toEqual(Buffer.alloc(20));
		expect(readFileSync(capsule(files))).toEqual(kept);
		await expectEnrolled(files, code);
	});

	it.each([0, 40, 94])("is bound after a crash that left %i bytes of its file", async (length) => {
		const files = setup();
		await start(files);
		writeFileSync(capsule(files), Buffer.alloc(length), { mode: 0o600 });
		const code = generateRecoveryCode();
		await start(files, Buffer.from(code));
		await expectEnrolled(files, code);
	});

	it("is bound after a crash between its file and its row, and no other code is", async () => {
		const files = setup();
		await start(files);
		const code = generateRecoveryCode();
		const left = files.key().wrapRecovery(code);
		writeFileSync(capsule(files), left, { mode: 0o600 });
		await refused(open(files, generateRecoveryCode()));
		expect(readFileSync(capsule(files))).toEqual(left);
		await start(files, Buffer.from(code));
		expect(readFileSync(capsule(files))).toEqual(left);
		await expectEnrolled(files, code);
	});

	it("never replaces a longer file or one that isn't the hub's own", async () => {
		const files = setup();
		await start(files);
		const code = generateRecoveryCode();
		for (const [left, reason] of [
			[Buffer.alloc(95), "OPEN_REFUSED"],
			[files.otherKey().wrapRecovery(code), "RECOVERY_CODE_REFUSED"],
		] as const) {
			writeFileSync(capsule(files), left, { mode: 0o600 });
			await refused(open(files, Buffer.from(code)), reason);
			expect(readFileSync(capsule(files))).toEqual(left);
		}
	});

	it("isn't called wrong when the disk is full", async () => {
		const files = setup();
		await start(files);
		const code = generateRecoveryCode();
		diskFull = true;
		// The second start finds the file that the first one left without its row.
		for (const left of [false, true]) {
			expect(existsSync(capsule(files))).toBe(left);
			await refused(open(files, Buffer.from(code)), "OPEN_REFUSED");
		}
		await refused(open(files, generateRecoveryCode()));
		diskFull = false;
		await start(files, Buffer.from(code));
		await expectEnrolled(files, code);
	});

	it("isn't called wrong while another program on Windows has its file open", {
		tags: ["requires:windows"],
	}, async () => {
		const files = setup();
		const code = generateRecoveryCode();
		await start(files, Buffer.from(code));
		const reader = fs.openSync(capsule(files), "r");
		try {
			await refused(open(files, Buffer.from(code)), "OPEN_REFUSED");
		} finally {
			fs.closeSync(reader);
		}
		await start(files, Buffer.from(code));
	});

	it("is kept by a start that fails later, for a reason of its own", async () => {
		const files = setup();
		const code = generateRecoveryCode();
		const listen = vi.spyOn(NativeDeviceTls.prototype, "listen");
		listen.mockRejectedValueOnce(new Error("DYTEST no listener"));
		await refused(open(files, Buffer.from(code)), "OPEN_REFUSED");
		await refused(open(files, generateRecoveryCode()));
		await start(files, Buffer.from(code));
		await expectEnrolled(files, code);
	});

	it("is left out by a hub that has an owner and none, which opens but backs nothing up", async () => {
		const f = await serviceFixture();
		cleanups.push(() => f.close());
		const backup = () => f.create().open(f.device.peer, { kind: "data.backup", ids: [] });
		expect(refusal(backup)).toEqual({ code: "RECOVERY_CODE_MISSING", wire: "UNAVAILABLE" });
		await f.retire();
		for (const code of [undefined, generateRecoveryCode()]) {
			const hub = await open(f.files, code);
			expect(hub.recoveryCodeIgnored).toBe(code !== undefined);
			if (code) expect(code).toEqual(Buffer.alloc(20));
			await hub.close();
			expect(existsSync(capsule(f.files))).toBe(false);
		}
		const session = await f.files.open();
		expect(openNativeBackupRecovery(session).enrolled()).toBe(false);
		await session.close();
	});

	it("doesn't keep a hub from its owner, whether it is the hub's own or not", async () => {
		const code = generateRecoveryCode();
		const f = await ownersHub(code);
		await f.retire();
		const kept = readFileSync(capsule(f.files));
		const starts = async (given: Buffer, ignored: boolean): Promise<void> => {
			const hub = await open(f.files, given);
			expect(hub.recoveryCodeIgnored).toBe(ignored);
			expect(given).toEqual(Buffer.alloc(20));
			await hub.close();
		};
		await starts(Buffer.from(code), false);
		await starts(generateRecoveryCode(), true);
		expect(readFileSync(capsule(f.files))).toEqual(kept);
		await expectEnrolled(f.files, code);
		// Without its whole file the hub can't tell whether the code is its own.
		writeFileSync(capsule(f.files), kept.subarray(1));
		await starts(Buffer.from(code), true);
		expect(readFileSync(capsule(f.files))).toEqual(kept.subarray(1));
	});

	it("is taken once another program on Windows has closed its file", {
		tags: ["requires:windows"],
	}, async () => {
		const code = generateRecoveryCode();
		const f = await ownersHub(code);
		await f.retire();
		const { closeSync, openSync } = fs;
		const reader = openSync(capsule(f.files), "r");
		let failures = 0;
		vi.spyOn(fs, "openSync").mockImplementation((name, flags, mode) => {
			try {
				return openSync(name, flags, mode);
			} catch (error) {
				if (name === capsule(f.files) && ++failures === 2) closeSync(reader);
				throw error;
			}
		});
		syncBuiltinESMExports();
		const hub = await open(f.files, Buffer.from(code));
		expect([hub.recoveryCodeIgnored, failures]).toEqual([false, 2]);
		await hub.close();
	});

	it("is the only one that a restored hub takes until its new setup is done", async () => {
		const code = generateRecoveryCode();
		const f = await ownersHub(code);
		f.session.store.write((tx) => advanceEpochForRestore(f.session.devices, tx));
		const { bootstrapDone, ownerUserId } = f.session.devices.currentState();
		expect([bootstrapDone, ownerUserId === null]).toEqual([false, false]);
		await f.retire();
		for (const given of [Buffer.from(code), undefined]) {
			const hub = await open(f.files, given);
			expect(hub.recoveryCodeIgnored).toBe(false);
			await hub.close();
		}
		await refused(open(f.files, generateRecoveryCode()));
		await expectEnrolled(f.files, code);
		// Without its file nobody can tell whether the code is the right one.
		rmSync(capsule(f.files));
		await refused(open(f.files, Buffer.from(code)), "OPEN_REFUSED");
		await start(f.files);
	});

	it("is gone from the hub's own copies before it listens, and after a refusal", async () => {
		const files = setup();
		const code = generateRecoveryCode();
		const erased: boolean[] = [];
		const check = (given: Buffer): void => {
			for (const { bytes, held } of copies.splice(0))
				if (held.equals(given)) erased.push(bytes.every((byte) => byte === 0));
		};
		const { listen } = NativeDeviceTls.prototype;
		vi.spyOn(NativeDeviceTls.prototype, "listen").mockImplementation(function (
			this: InstanceType<typeof NativeDeviceTls>,
		) {
			check(code);
			return listen.call(this);
		});
		// The first start binds it, the second one opens the file with it.
		for (const _ of [1, 2]) {
			await start(files, Buffer.from(code));
			expect(new Set(erased.splice(0))).toEqual(new Set([true]));
		}
		const other = generateRecoveryCode();
		await refused(open(files, Buffer.from(other)));
		check(other);
		expect(new Set(erased)).toEqual(new Set([true]));
	});

	it("is erased with the bootstrap secret, also when either is malformed", async () => {
		const files = setup();
		const code = generateRecoveryCode();
		const short = Buffer.alloc(15, 7);
		await refused(open(files, code, short), "CONTEXT_OPTIONS");
		expect([code, short]).toEqual([Buffer.alloc(20), Buffer.alloc(15)]);
		// A code's text form, one byte too few, one too many and none at all.
		for (const length of [32, 19, 21, 0]) {
			const wrong = Buffer.alloc(length, 7);
			const secret = Buffer.alloc(16, 7);
			await refused(open(files, wrong, secret), "CONTEXT_OPTIONS");
			expect([wrong, secret]).toEqual([Buffer.alloc(length), Buffer.alloc(16)]);
		}
		const secret = Buffer.alloc(16, 7);
		await refused(open(files, new Proxy(generateRecoveryCode(), {}), secret), "CONTEXT_OPTIONS");
		expect(secret).toEqual(Buffer.alloc(16));
		expect(existsSync(files.database)).toBe(false);
	});
});
