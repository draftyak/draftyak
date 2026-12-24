import { describe, expect, it } from "vitest";
import { jsonSchemaOf } from "../scripts/export-spec.ts";
import { SNAPSHOT_IAT, SNAPSHOT_IDS } from "../scripts/vectors/snapshot.ts";
import * as api from "../src/device-api.ts";
import { jcsSha256 } from "../src/hash.ts";

const operations = api.DEVICE_API_ROUTES.slice(15);
const received = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));

describe("device operation routes", () => {
	it("follow the first fifteen routes, which stay as they were", () => {
		expect(api.DEVICE_API_ROUTES[14]?.id).toBe("events");
		expect(jcsSha256(api.DEVICE_API_ROUTES.slice(0, 15))).toBe(
			"95129043c8e8df83b686a1e601e7bfd4aab65898f77c2b246913998e2cc5462a",
		);
	});
	it("each have their own list of known error codes", () => {
		expect(operations.map(({ id }) => id)).toEqual(Object.keys(api.DEVICE_API_ROUTE_ERRORS));
		expect(Object.isFrozen(api.DEVICE_API_ROUTE_ERRORS)).toBe(true);
		for (const [route, codes] of Object.entries(api.DEVICE_API_ROUTE_ERRORS)) {
			expect(new Set(codes).size, route).toBe(codes.length);
			expect(Object.isFrozen(codes), route).toBe(true);
			for (const code of codes) expect(api.DEVICE_API_ERRORS, route).toHaveProperty(code);
			for (const code of ["INVALID_REQUEST", "FORBIDDEN", "NOT_FOUND", "UNAVAILABLE"])
				expect(codes, route).toContain(code);
		}
	});
	it("take a PIN only to revoke a device", () => {
		for (const { id, request, statementType } of operations) {
			const schema = api.DEVICE_API_SCHEMAS[request];
			const takesPin = schema ? JSON.stringify(jsonSchemaOf(schema)).includes('"pin"') : false;
			expect(takesPin, id).toBe(id === "device-revocation");
			expect(api.DEVICE_API_ROUTE_ERRORS[id]?.includes("PIN_INVALID"), id).toBe(takesPin);
			expect(statementType, id).toBeNull();
		}
	});
});

describe("recovery over the device API", () => {
	const status = {
		id: SNAPSHOT_IDS.op,
		state: "waiting",
		startedAt: SNAPSHOT_IAT,
		remainingMs: 1,
		lapsesAt: SNAPSHOT_IAT + 1,
	};
	it("offers only its status and its cancellation", () => {
		expect(
			api.DEVICE_API_ROUTES.filter((route) => /recover/i.test(JSON.stringify(route))).map(
				({ method, path }) => `${method} ${path}`,
			),
		).toEqual(["GET /device/v1/recovery", "POST /device/v1/recovery/cancel"]);
	});
	it("says when none is in progress and never mixes waiting with ready", () => {
		for (const [recovery, valid] of [
			[null, true],
			[status, true],
			[{ ...status, state: "ready", remainingMs: 0 }, true],
			[{ ...status, state: "ready" }, false],
			[{ ...status, remainingMs: 0 }, false],
			[{ ...status, remainingMs: 86_400_001 }, false],
			[{ ...status, lapsesAt: status.startedAt }, false],
			[undefined, false],
		] as const) {
			expect(api.checkRouteResponse("recovery-status", { recovery })).toBe(valid);
			expect(api.checkRouteResponseBytes("recovery-status", received({ recovery }))).toBe(valid);
		}
	});
	it("cancels whatever is in progress, without naming it or a PIN", () => {
		for (const [value, valid] of [
			[{}, true],
			[{ id: status.id }, false],
			[{ pin: "123456" }, false],
		] as const) {
			expect(api.checkRouteRequest("recovery-cancel", value)).toBe(valid);
			expect(api.checkRouteRequestBytes("recovery-cancel", received(value))).toBe(valid);
		}
		expect(api.checkRouteRequest("recovery-cancel", undefined)).toBe(false);
	});
});

describe("listeners over the device API", () => {
	const listener = {
		id: SNAPSHOT_IDS.op,
		address: "192.168.1.20",
		port: 8443,
		state: "listening",
		reached: false,
	};
	it("accepts one canonical text for each address", () => {
		for (const [address, valid] of [
			["192.168.1.20", true],
			["fd00::20", true],
			["::1", true],
			["fd00:0::20", false],
			["FD00::20", false],
			["::ffff:192.168.1.20", false],
			["::ffff:c0a8:114", false],
			["::", false],
			["0.0.0.0", false],
			["ff02::1", false],
			["fd00::20%1", false],
			["hub.example.test", false],
		] as const)
			expect(
				api.checkRouteResponse("listener-status", { listeners: [{ ...listener, address }] }),
				address,
			).toBe(valid);
	});
	it("fits eight listeners of the longest form into the answer", () => {
		const listeners = Array.from({ length: 8 }, (_, index) => ({
			...listener,
			id: `${listener.id.slice(0, -1)}${index}`,
			address: `fdff:ffff:ffff:ffff:ffff:ffff:ffff:fff${index}`,
			port: 65_535,
			state: "address-missing",
		}));
		expect(api.checkRouteResponseBytes("listener-status", received({ listeners }))).toBe(true);
		expect(
			api.checkRouteResponse("listener-status", {
				listeners: [...listeners, { ...listener, port: 1024 }],
			}),
		).toBe(false);
	});
	it("removes one listener by its id alone", () => {
		for (const [value, valid] of [
			[{ id: listener.id }, true],
			[{ address: listener.address, port: listener.port }, false],
			[{ id: listener.id, pin: "123456" }, false],
		] as const)
			expect(api.checkRouteRequest("listener-removal", value)).toBe(valid);
	});
});

describe("device revocation", () => {
	const request = { device: SNAPSHOT_IDS.candidate, pin: "123456" };
	it("refuses a request without its PIN in value and received form", () => {
		const { pin: _, ...unproven } = request;
		for (const [value, valid] of [
			[request, true],
			[unproven, false],
			[{ ...request, force: true }, false],
		] as const) {
			expect(api.checkRouteRequest("device-revocation", value)).toBe(valid);
			expect(api.checkRouteRequestBytes("device-revocation", received(value))).toBe(valid);
		}
	});
	it("keeps the answers of a new and an earlier revocation apart", () => {
		for (const [value, valid] of [
			[{ revoked: true, reapproval: 2 }, true],
			[{ revoked: false, reapproval: 0 }, true],
			[{ revoked: false, reapproval: 2 }, false],
			[{ revoked: true, reapproval: 2, device: request.device }, false],
		] as const) {
			expect(api.checkRouteResponse("device-revocation", value)).toBe(valid);
			expect(api.checkRouteResponseBytes("device-revocation", received(value))).toBe(valid);
		}
	});
});
