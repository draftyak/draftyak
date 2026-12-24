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
import { AuthzError } from "../../src/authz/errors.ts";
import type { NativeDevicePeer } from "../../src/authz/native-peer.ts";
import type { NativeDeviceAuthority } from "../../src/identity/device-confirmation/session-authority.ts";
import { PinError } from "../../src/identity/pin.ts";

const ROUTES = ["device-revocation", "recovery-status", "recovery-cancel"] as const;
const DEVICE = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const PIN = "738294";
const RECOVERY = {
	id: DEVICE,
	state: "waiting",
	startedAt: 1_760_000_000_000,
	remainingMs: 86_400_000,
	lapsesAt: 1_762_592_000_000,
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
	});

	it("recheck the open connections after a revocation, and only then", async () => {
		const peer = {} as NativeDevicePeer;
		const request: AuthorityDeviceRequest = {
			route: "device-revocation",
			body: { device: DEVICE, pin: PIN },
		};
		const order: string[] = [];
		const revoke = vi.fn(async () => {
			order.push("revoked");
			return { revoked: true, reapproval: 0 };
		});
		const recheck = () => order.push("rechecked");
		const authority = { revocation: { revoke } } as unknown as NativeDeviceAuthority;
		const dispatch = () =>
			dispatchAuthorityDeviceRequest(authority, peer, request, () => void recheck());
		expect(await dispatch()).toEqual({ revoked: true, reapproval: 0 });
		expect(revoke).toHaveBeenCalledExactlyOnceWith(peer, request.body);
		expect(order).toEqual(["revoked", "rechecked"]);

		revoke.mockRejectedValueOnce(new AuthzError("DEVICE_UNKNOWN"));
		expect(await dispatch()).toBeUndefined();
		for (const refusal of [new AuthzError("LAST_APPROVER"), new PinError("PIN_LOCKED")]) {
			revoke.mockRejectedValueOnce(refusal);
			await expect(dispatch()).rejects.toBe(refusal);
		}
		expect(order).toEqual(["revoked", "rechecked"]);
	});
});
