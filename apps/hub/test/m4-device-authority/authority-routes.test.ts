import { DEVICE_API_ROUTES } from "@draftyak/protocol/device-api";
import { describe, expect, it, vi } from "vitest";
import {
	type AuthorityDeviceRequest,
	authorityDeviceRequestBytes,
	authorityDeviceRouteMethod,
	dispatchAuthorityDeviceRequest,
	encodeAuthorityDeviceResult,
	isAuthorityDeviceRoute,
	matchAuthorityDeviceRoute,
	readAuthorityDeviceRequest,
} from "../../src/api/device/authority-routes.ts";
import type { PairingListeners } from "../../src/api/device/pairing-listeners.ts";
import { AuthzError } from "../../src/authz/errors.ts";
import type { NativeDevicePeer } from "../../src/authz/native-peer.ts";
import type { NativeDeviceAuthority } from "../../src/identity/device-confirmation/session-authority.ts";
import { PinError } from "../../src/identity/pin.ts";

const ROUTES = [
	"device-revocation",
	"recovery-status",
	"recovery-cancel",
	"listener-status",
	"listener-removal",
] as const;
const DEVICE = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const PIN = "738294";
const RECOVERY = {
	id: DEVICE,
	state: "waiting",
	startedAt: 1_760_000_000_000,
	remainingMs: 86_400_000,
	lapsesAt: 1_762_592_000_000,
} as const;
const LISTENER = {
	id: DEVICE,
	address: "192.168.20.10",
	port: 8443,
	state: "in-use",
	reached: false,
} as const;

describe("the routes about the hub's devices", () => {
	it("are the contract's routes and no others", () => {
		for (const { id, method, path, requestBytes } of DEVICE_API_ROUTES) {
			const mine = (ROUTES as readonly string[]).includes(id);
			expect(isAuthorityDeviceRoute(id), id).toBe(mine);
			expect(matchAuthorityDeviceRoute(path), id).toBe(mine ? id : undefined);
			if (!isAuthorityDeviceRoute(id)) continue;
			expect(authorityDeviceRouteMethod(id)).toBe(method);
			expect(authorityDeviceRequestBytes(id)).toBe(requestBytes);
		}
		for (const target of ["/device/v1/devices/revoke/", "/device/v1/devices/revoke?a=1"])
			expect(matchAuthorityDeviceRoute(target)).toBeUndefined();
	});

	it("read a recovery without a body, and stop it with an empty object", () => {
		const read = (route: "recovery-status" | "recovery-cancel", text: string) =>
			readAuthorityDeviceRequest(route, Buffer.from(text));
		expect(read("recovery-status", "")).toEqual({ route: "recovery-status" });
		expect(read("recovery-cancel", "{}")).toEqual({ route: "recovery-cancel" });
		expect(read("recovery-status", "{}")).toBeUndefined();
		for (const refused of ["", "null", "[]", `{"id":"${DEVICE}"}`, "{} {}"])
			expect(read("recovery-cancel", refused), refused).toBeUndefined();
	});

	it("read the addresses without a body, and take one away by its id", () => {
		const read = (route: "listener-status" | "listener-removal", text: string) =>
			readAuthorityDeviceRequest(route, Buffer.from(text));
		expect(read("listener-status", "")).toEqual({ route: "listener-status" });
		expect(read("listener-status", "{}")).toBeUndefined();
		expect(read("listener-removal", `{"id":"${DEVICE}"}`)).toEqual({
			route: "listener-removal",
			body: { id: DEVICE },
		});
		for (const refused of [
			"",
			"{}",
			"null",
			'{"id":"192.168.20.10:8443"}',
			`{"id":["${DEVICE}"]}`,
			`{"id":"${DEVICE}","pin":"${PIN}"}`,
			`{"id":"${DEVICE}","id":"${DEVICE}"}`,
		])
			expect(read("listener-removal", refused), refused).toBeUndefined();
	});

	it("overwrite the bytes of a request with a PIN, also when they refuse it", () => {
		const read = (text: string) => {
			const bytes = Buffer.from(text);
			const request = readAuthorityDeviceRequest("device-revocation", bytes);
			expect(bytes.every((byte) => byte === 0)).toBe(true);
			return request;
		};
		expect(read(`{"device":"${DEVICE}","pin":"${PIN}"}`)).toEqual({
			route: "device-revocation",
			body: { device: DEVICE, pin: PIN },
		});
		for (const refused of [
			"",
			"{}",
			"null",
			`{"device":"${DEVICE}","pin":"${PIN}"`,
			`{"device":"${DEVICE}"}`,
			`{"pin":"${PIN}"}`,
			`{"device":"${DEVICE}","pin":${PIN}}`,
			`{"device":"phone","pin":"${PIN}"}`,
			`{"device":"${DEVICE}","pin":"${PIN}","cli":true}`,
			`{"device":"${DEVICE}","pin":"${PIN}","pin":"${PIN}"}`,
		])
			expect(read(refused), refused).toBeUndefined();
	});

	it("answer only in the contract's shape", () => {
		const encode = (result: unknown) =>
			encodeAuthorityDeviceResult("device-revocation", result)?.toString("utf8");
		expect(encode({ revoked: true, reapproval: 2 })).toBe('{"reapproval":2,"revoked":true}');
		for (const wrong of [
			undefined,
			{ revoked: true },
			{ revoked: true, reapproval: -1 },
			{ revoked: true, reapproval: 0, device: DEVICE },
		])
			expect(encode(wrong)).toBeUndefined();
		const recovery = (result: unknown) =>
			encodeAuthorityDeviceResult("recovery-status", result)?.toString("utf8");
		expect(recovery({ recovery: null })).toBe('{"recovery":null}');
		expect(JSON.parse(recovery({ recovery: RECOVERY }) ?? "")).toEqual({ recovery: RECOVERY });
		for (const wrong of [{}, undefined, { recovery: { ...RECOVERY, by: DEVICE } }])
			expect(recovery(wrong)).toBeUndefined();
		const listeners = (...result: unknown[]) =>
			encodeAuthorityDeviceResult("listener-status", { listeners: result })?.toString("utf8");
		expect(listeners()).toBe('{"listeners":[]}');
		expect(JSON.parse(listeners(LISTENER) ?? "")).toEqual({ listeners: [LISTENER] });
		for (const wrong of [
			{ ...LISTENER, state: "EADDRINUSE" },
			{ ...LISTENER, code: "EACCES" },
		])
			expect(listeners(wrong)).toBeUndefined();
		expect(encodeAuthorityDeviceResult("listener-removal", { id: DEVICE })?.toString("utf8")).toBe(
			`{"id":"${DEVICE}"}`,
		);
	});

	it("hand a revocation on, and answer nothing for a device the hub doesn't know", async () => {
		const peer = {} as NativeDevicePeer;
		const request: AuthorityDeviceRequest = {
			route: "device-revocation",
			body: { device: DEVICE, pin: PIN },
		};
		const revoke = vi.fn(async () => ({ revoked: true, reapproval: 0 }));
		const authority = { revocation: { revoke } } as unknown as NativeDeviceAuthority;
		const dispatch = () =>
			dispatchAuthorityDeviceRequest(authority, peer, request, {} as PairingListeners);
		expect(await dispatch()).toEqual({ revoked: true, reapproval: 0 });
		expect(revoke).toHaveBeenCalledExactlyOnceWith(peer, request.body);

		revoke.mockRejectedValueOnce(new AuthzError("DEVICE_UNKNOWN"));
		expect(await dispatch()).toBeUndefined();
		for (const refusal of [new AuthzError("LAST_APPROVER"), new PinError("PIN_LOCKED")]) {
			revoke.mockRejectedValueOnce(refusal);
			await expect(dispatch()).rejects.toBe(refusal);
		}
	});

	it("take an address away, and answer nothing for one the hub doesn't have", async () => {
		const peer = {} as NativeDevicePeer;
		const remove = vi.fn(async () => true);
		const listeners = { status: () => [LISTENER], remove } as unknown as PairingListeners;
		const dispatch = (request: AuthorityDeviceRequest) =>
			dispatchAuthorityDeviceRequest({} as NativeDeviceAuthority, peer, request, listeners);
		expect(await dispatch({ route: "listener-status" })).toEqual({ listeners: [LISTENER] });
		const removal = { route: "listener-removal", body: { id: DEVICE } } as const;
		expect(await dispatch(removal)).toEqual({ id: DEVICE });
		expect(remove).toHaveBeenCalledExactlyOnceWith(peer, DEVICE);
		remove.mockResolvedValueOnce(false);
		expect(await dispatch(removal)).toBeUndefined();
	});
});
