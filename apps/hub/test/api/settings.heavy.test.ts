import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	createOwnerSettings,
	OwnerSettingsError,
	type OwnerSettingsErrorCode,
	type OwnerSettingsHandle,
} from "../../src/api/settings.ts";
import { admit, bootstrap, device } from "../authz/native-fixture.ts";
import {
	closeSessionTransport,
	listing,
	type SessionFixture,
} from "../lifecycle/session-helpers.ts";
import { closeNativeApis, type NativeApiFixture, openNativeApi } from "./native-api-fixture.ts";

const SETTINGS = {
	zone: "America/Chicago",
	workingHours: { days: ["mon", "tue", "wed", "thu", "fri"], start: "09:00", end: "17:00" },
};
const OTHER = {
	zone: "Europe/Paris",
	workingHours: { days: ["tue", "thu"], start: "12:30", end: "15:00" },
};
const encode = (value: unknown): Uint8Array => Buffer.from(JSON.stringify(value));

async function open(
	storage?: SessionFixture,
): Promise<NativeApiFixture & { readonly settings: OwnerSettingsHandle }> {
	const f = await openNativeApi(storage);
	return { ...f, settings: createOwnerSettings(f.session) };
}

function refused(work: () => unknown, code: OwnerSettingsErrorCode): void {
	let failure: unknown;
	try {
		work();
	} catch (error) {
		failure = error;
	}
	expect(failure).toBeInstanceOf(OwnerSettingsError);
	expect(failure).toMatchObject({ code, message: code });
	expect(Object.hasOwn(failure as object, "cause")).toBe(false);
}

afterEach(closeNativeApis);

it("returns frozen settings and leaves device authority unchanged", async () => {
	const { session, native, settings } = await open();
	const { peer } = await bootstrap(native);
	const authority = session.devices.currentState();
	expect(settings.get(peer)).toBeUndefined();
	const input = encode(SETTINGS);
	const saved = settings.put(peer, input);
	input.fill(0);
	expect(settings.get(peer)).toEqual(SETTINGS);
	for (const value of [settings, saved, saved.workingHours, saved.workingHours.days])
		expect(Object.isFrozen(value)).toBe(true);
	expect(settings.put(peer, encode(OTHER))).toEqual(OTHER);
	expect(saved).toEqual(SETTINGS);
	expect(session.devices.currentState()).toEqual(authority);
});

it("refuses an unconfirmed device before it parses the request", async () => {
	const { native, settings } = await open();
	const pending = await device(native);
	admit(native, pending);
	const { peer } = await bootstrap(native);
	refused(() => settings.get(pending.peer), "FORBIDDEN");
	refused(() => settings.put(pending.peer, encode(SETTINGS)), "FORBIDDEN");
	refused(() => settings.put(pending.peer, Buffer.from([0xff])), "FORBIDDEN");
	expect(settings.get(peer)).toBeUndefined();
});

it("keeps settings encrypted on disk and needs a fresh peer after a reopen", async () => {
	const first = await open();
	const client = await bootstrap(first.native);
	const value = { ...SETTINGS, zone: "Pacific/Kiritimati" };
	first.settings.put(client.peer, encode(value));
	await closeSessionTransport(first.native);
	await first.session.close();
	const files = listing(first.storage.folder).filter((name) => name.startsWith("draftyak.db"));
	expect(files).toContain("draftyak.db");
	for (const name of files)
		expect(readFileSync(path.join(first.storage.folder, name)).includes(value.zone)).toBe(false);
	const second = await open(first.storage);
	refused(() => second.settings.get(client.peer), "FORBIDDEN");
	const reconnected = await device(second.native, client);
	expect(second.settings.get(reconnected.peer)).toEqual(value);
});

it("refuses malformed JSON without changing the saved settings", async () => {
	const { native, settings } = await open();
	const { peer } = await bootstrap(native);
	settings.put(peer, encode(SETTINGS));
	const hours = JSON.stringify(SETTINGS.workingHours);
	for (const bytes of [
		Buffer.alloc(0),
		Buffer.from([0xff]),
		Buffer.from("{"),
		Buffer.from("null"),
		Buffer.from("[]"),
		Buffer.from(
			'{"zone":"America/Chicago","workingHours":{"days":["mon"],"start":"09:00","start":"10:00","end":"17:00"}}',
		),
		encode({ ...SETTINGS, zone: "invalid zone" }),
		encode({ ...SETTINGS, zone: "America/Chicago\n" }),
		encode({ ...SETTINGS, workingHours: { days: ["mon", "mon"], start: "09:00", end: "17:00" } }),
		encode({ ...SETTINGS, workingHours: { days: [], start: "09:00", end: "17:00" } }),
		encode({ ...SETTINGS, workingHours: { days: ["mon"], start: "17:00", end: "09:00" } }),
		encode({ ...SETTINGS, workingHours: { days: ["mon"], start: "09:00", end: "24:01" } }),
		encode({ ...SETTINGS, ownerUserId: "DYTEST-other-owner" }),
		Buffer.from(`{"zone":"America/Chicago","workingHours":${hours},"__proto__":{"admin":true}}`),
		Buffer.from(
			`{"zone":"America/Chicago","workingHours":${hours},"constructor":{"prototype":{"admin":true}}}`,
		),
	]) {
		refused(() => settings.put(peer, bytes), "INVALID_REQUEST");
		expect(settings.get(peer)).toEqual(SETTINGS);
	}
});

it("reads the native extent of a request view, not its properties", async () => {
	const { native, settings } = await open();
	const { peer } = await bootstrap(native);
	const body = encode(SETTINGS);
	const backing = new Uint8Array(body.length + 8).fill(0xff);
	backing.set(body, 4);
	const view = backing.subarray(4, 4 + body.length);
	let touches = 0;
	const get = (): never => {
		touches++;
		throw new Error("DYTEST request accessor ran");
	};
	for (const field of ["buffer", "byteOffset", "byteLength", "length", Symbol.toStringTag])
		Object.defineProperty(view, field, { get });
	expect(settings.put(peer, view)).toEqual(SETTINGS);
	expect(touches).toBe(0);
});

it("refuses anything but an attached, unshared Uint8Array without running caller code", async () => {
	const { native, settings } = await open();
	const { peer } = await bootstrap(native);
	settings.put(peer, encode(SETTINGS));
	let touches = 0;
	const proxy = new Proxy(encode(OTHER), {
		get() {
			touches++;
			throw new Error("DYTEST request proxy ran");
		},
	});
	const revoked = Proxy.revocable(encode(OTHER), {});
	revoked.revoke();
	const detached = new Uint8Array([1]);
	structuredClone(detached.buffer, { transfer: [detached.buffer] });
	// Valid JSON padded to an even length, so only a view's type or its memory can be refused.
	const request = new Uint8Array(256).fill(0x20);
	request.set(encode(OTHER));
	const shared = new Uint8Array(new SharedArrayBuffer(request.length));
	shared.set(request);
	for (const input of [
		proxy,
		revoked.proxy,
		Object.create(Uint8Array.prototype),
		{},
		null,
		new DataView(request.buffer),
		new Uint16Array(request.buffer),
		shared,
		detached,
	])
		refused(() => settings.put(peer, input as Uint8Array), "INVALID_REQUEST");
	expect(touches).toBe(0);
	expect(settings.get(peer)).toEqual(SETTINGS);
	expect(settings.put(peer, request)).toEqual(OTHER);
});
