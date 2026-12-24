import { DEVICE_API_ROUTES, type OperationReview } from "@draftyak/protocol/device-api";
import { jcsSha256 } from "@draftyak/protocol/hash";
import { canonicalize } from "@draftyak/protocol/jcs";
import { describe, expect, it, vi } from "vitest";
import {
	type AdminDeviceRequest,
	type AdminDeviceRoute,
	adminDeviceRequestBytes,
	adminDeviceRouteMethod,
	dispatchAdminDeviceRequest,
	encodeAdminDeviceResult,
	isAdminDeviceRoute,
	matchAdminDeviceRoute,
	readAdminDeviceRequest,
} from "../../src/api/device/admin-routes.ts";
import type { PendingAdminService } from "../../src/identity/pending-admin/service.ts";

const ID = "01DYTEST000000000000000001";
const OTHER = "01DYTEST000000000000000002";
const MOUNTED = [
	"new-operation",
	"operation-review",
	"challenge",
	"send-approval",
	"pair-confirmation",
	"admin",
];
const bytes = (value: unknown): Buffer => Buffer.from(canonicalize(value));
const subject = {
	account: ID,
	alias: "dytest",
	createdAt: 1,
	channel: "email" as const,
	address: "dytest-owner@example.invalid",
};
const review: OperationReview = {
	id: ID,
	kind: "account.mode-full",
	digest: jcsSha256(subject),
	subject,
	expiresAt: 120_001,
	remainingMs: 120_000,
};
const statement = bytes({
	v: 1,
	hub: "a".repeat(64),
	epoch: 0,
	device: ID,
	nonce: Buffer.alloc(16, 1).toString("base64url"),
	iat: 1,
	exp: 120_001,
	op: ID,
	kind: "account.mode-full",
	digest: "0".repeat(64),
}).toString("base64url");

describe("the operation routes", () => {
	it("are the catalogue's, with its methods and limits, and nothing else", () => {
		expect(DEVICE_API_ROUTES.map(({ id }) => id).filter(isAdminDeviceRoute)).toEqual(MOUNTED);
		for (const { id, path, method, requestBytes } of DEVICE_API_ROUTES) {
			const route = matchAdminDeviceRoute(path.replace("<id>", ID));
			expect(route, id).toBe(MOUNTED.includes(id) ? id : undefined);
			if (!route) continue;
			expect(adminDeviceRouteMethod(route)).toBe(method);
			expect(adminDeviceRequestBytes(route)).toBe(requestBytes);
		}
		for (const target of [
			"/device/v1/operations?kind=account.mode-full",
			"/device/v1/admin/",
			"/device/v1/ADMIN",
			"/api/v1/admin",
			"/api/v1/operations",
			"/device/v1/plugins/install",
			"constructor",
		])
			expect(matchAdminDeviceRoute(target), target).toBeUndefined();
		for (const route of ["login", "consent", "agent-session", "toString", ""])
			expect(isAdminDeviceRoute(route), route).toBe(false);
	});

	it("take one exact operation id from a review path, and no body", () => {
		const read = (rest: string, body: Uint8Array = Buffer.alloc(0)) =>
			readAdminDeviceRequest("operation-review", `/device/v1/operations/${rest}`, body);
		expect(read(ID)).toEqual({ route: "operation-review", id: ID });
		expect(read(ID, Buffer.from("{}"))).toBeUndefined();
		for (const rest of ["", ID.toLowerCase(), `${ID}/`, `${ID}?x=1`, `${ID}0`, "../admin", "%30"])
			expect(read(rest), rest).toBeUndefined();
	});

	it("read a body only as its own contract", () => {
		const operation = { kind: "account.mode-full", ids: [ID] };
		expect(readAdminDeviceRequest("new-operation", "", bytes(operation))).toEqual({
			route: "new-operation",
			body: operation,
		});
		expect(readAdminDeviceRequest("challenge", "", bytes({ kind: "admin.v1", id: ID }))).toEqual({
			route: "challenge",
			body: { kind: "admin.v1", id: ID },
		});
		for (const [route, body] of [
			["new-operation", Buffer.alloc(0)],
			["new-operation", Buffer.from("[]")],
			["new-operation", bytes({ ...operation, url: "/device/v1/admin" })],
			["new-operation", bytes({ ...operation, label: "DYTEST forged" })],
			["new-operation", Buffer.from(`{"kind":"data.export","kind":"data.backup","ids":[]}`)],
			["new-operation", Buffer.concat([bytes(operation), Buffer.alloc(4096, 0x20)])],
			["challenge", bytes({ kind: "admin.v1", id: ID, digest: "0".repeat(64) })],
			["challenge", bytes({ kind: "login.v1", id: ID })],
			["admin", bytes(operation)],
		] as const)
			expect(readAdminDeviceRequest(route, "", body), `${route} ${body}`).toBeUndefined();
	});

	it("take a signed statement only on the route of its kind", () => {
		const envelope = {
			statement,
			signature: Buffer.alloc(64, 1).toString("base64url"),
			pin: "738294",
		};
		const read = (route: AdminDeviceRoute, body: unknown) =>
			readAdminDeviceRequest(route, "", bytes(body));
		expect(read("admin", envelope)).toEqual({ route: "admin", body: envelope });
		expect(read("send-approval", envelope)).toBeUndefined();
		expect(read("pair-confirmation", envelope)).toBeUndefined();
		const { pin: _pin, ...unsealed } = envelope;
		expect(read("admin", unsealed)).toBeUndefined();
		expect(read("admin", { ...envelope, origin: "DYTEST forged" })).toBeUndefined();
	});

	it("answer only with the asked operation, in its contract's shape", () => {
		const ask: AdminDeviceRequest = { route: "operation-review", id: ID };
		expect(encodeAdminDeviceResult(ask, review)).toEqual(bytes(review));
		for (const wrong of [
			undefined,
			{ ...review, id: OTHER },
			{ ...review, digest: "0".repeat(64) },
			{ ...review, subject: { ...subject, address: "dytest-other@example.invalid" } },
			{ ...review, sas: "123456" },
		])
			expect(encodeAdminDeviceResult(ask, wrong)).toBeUndefined();

		const challenge = { kind: "admin.v1", id: ID, statement };
		const asked: AdminDeviceRequest = {
			route: "challenge",
			body: { kind: "admin.v1", id: ID },
		};
		expect(encodeAdminDeviceResult(asked, challenge)).toEqual(bytes(challenge));
		expect(encodeAdminDeviceResult(asked, { ...challenge, id: OTHER })).toBeUndefined();
		expect(
			encodeAdminDeviceResult(
				{ route: "challenge", body: { kind: "pair-confirm.v1", id: ID } },
				challenge,
			),
		).toBeUndefined();
	});

	it("name the statement kind themselves", async () => {
		const accept = vi.fn(async (_peer: unknown, kind: string) => ({ kind, id: ID }));
		const service = { accept } as unknown as PendingAdminService;
		const body = { statement: "", signature: "", pin: "" };
		for (const route of ["send-approval", "pair-confirmation", "admin"] as const) {
			const kind = DEVICE_API_ROUTES.find(({ id }) => id === route)?.statementType;
			expect(await dispatchAdminDeviceRequest(service, {} as never, { route, body })).toEqual({
				kind,
				id: ID,
			});
		}
	});
});
