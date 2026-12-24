import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeDeviceApiContext } from "../../src/api/device/context.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";

requireLoopbackNetworkGuard();
const { openNativeDeviceApi } = await import("../../src/api/device/context.ts");
const { NativeDeviceTls } = await import("../../src/authz/native-peer.ts");
const { openNativeBackupRecovery } = await import("../../src/recovery/backup-recovery.ts");
const { generateRecoveryCode, openRecoveryFile, RECOVERY_FILE } = await import(
	"../../src/recovery/recovery-code.ts"
);
const { nativeBinding, sessionFixture } = await import("../lifecycle/session-helpers.ts");
const { serviceFixture } = await import("../m4-pending-admin/service-fixture.ts");

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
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
		writeFileSync(capsule(files), Buffer.alloc(95), { mode: 0o600 });
		await refused(open(files, generateRecoveryCode()));
		expect(readFileSync(capsule(files))).toHaveLength(95);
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

	it("is left out by a hub that has an owner and none, which opens without it", async () => {
		const f = await serviceFixture();
		cleanups.push(() => f.close());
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
		const f = await serviceFixture();
		cleanups.push(() => f.close());
		const code = generateRecoveryCode();
		await openNativeBackupRecovery(f.session).enroll(Buffer.from(code));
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
