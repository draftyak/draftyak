import { readFileSync } from "node:fs";
import { DEVICE_API_ROUTES } from "@draftyak/protocol/device-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, expect, it } from "vitest";
import { isNativeHttpPath } from "../../src/api/native-http.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ServiceFixture } from "./service-fixture.ts";

requireLoopbackNetworkGuard();
const { createNativeApiRouter, NATIVE_API_ROUTE_DESCRIPTORS } = await import(
	"../../src/api/router.ts"
);
const { count, envelope, row } = await import("./fixture.ts");
const { serviceFixture } = await import("./service-fixture.ts");

const ID = "01HZZZZZZZZZZZZZZZZZZZZZZZ";

let f: ServiceFixture | undefined;
afterEach(async () => {
	await f?.close();
	f = undefined;
});

it("reaches no pending operation, even for the desktop that opened it", async () => {
	f = await serviceFixture();
	const service = f.create();
	const account = f.createAccount();
	const operation = { kind: "account.mode-full", ids: [account] };
	const { id } = service.open(f.device.peer, operation);
	const wanted = { kind: "admin.v1", id };
	const signed = envelope(service.challenge(f.device.peer, wanted), f.device);
	const before = row(f, id);
	const router = createNativeApiRouter(f.session);
	for (const { path } of DEVICE_API_ROUTES)
		for (const target of [path, path.replace("/device/v1/", "/api/v1/")])
			for (const [method, body] of [
				["GET", undefined],
				["POST", operation],
				["POST", wanted],
				["POST", signed],
				["PUT", signed],
			] as const) {
				const reply = router.dispatch(
					f.device.peer,
					method,
					target.replace("<id>", id),
					body && Buffer.from(canonicalize(body)),
				);
				expect(
					{ status: reply.status, body: Buffer.from(reply.body).toString() },
					`${method} ${target}`,
				).toEqual(
					// The reads of the outbox refuse every other path below it themselves.
					target.startsWith("/api/v1/outbox/")
						? { status: 400, body: '{"code":"INVALID_REQUEST"}' }
						: { status: 404, body: '{"code":"NOT_FOUND"}' },
				);
			}
	expect(row(f, id)).toEqual(before);
	expect(count(f, "pending_admin_operations")).toBe(1);
	expect(f.account(account).mode).toBe("read_only");
});

it("describes no operation, statement or approval to the clients generated from it", () => {
	const document = JSON.parse(
		readFileSync(new URL("../../openapi.json", import.meta.url), "utf8"),
	) as { readonly paths: Readonly<Record<string, unknown>> };
	const paths = NATIVE_API_ROUTE_DESCRIPTORS.map(({ path }) => path);
	expect(Object.keys(document.paths).sort()).toEqual([...new Set(paths)].sort());
	const device = new Set(DEVICE_API_ROUTES.map(({ path }) => path.replace("/device/v1", "")));
	for (const path of paths) {
		expect(isNativeHttpPath(path.replace(/\{\w+\}/, ID)), path).toBe(true);
		expect(device.has(path.replace("/api/v1", "")), path).toBe(false);
	}
	for (const { path } of DEVICE_API_ROUTES) expect(isNativeHttpPath(path), path).toBe(false);
	for (const { operationId, security } of NATIVE_API_ROUTE_DESCRIPTORS)
		expect(["read", "draft", "admin"], operationId).toContain(security.capability);
	const names = JSON.stringify(document).match(/"[A-Za-z]+":/g) ?? [];
	for (const name of ["statement", "signature", "pin", "challenge", "preset", "sas"])
		expect(names, name).not.toContain(`"${name}":`);
});
