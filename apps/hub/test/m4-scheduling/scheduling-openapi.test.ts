import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { withDeviceCapabilities } from "../../src/api/device-capabilities-openapi.ts";
import { DEVICE_CAPABILITIES_PATH } from "../../src/api/device-capabilities-paths.ts";
import { withMailOperations } from "../../src/api/mail-openapi.ts";
import { NATIVE_MAIL_API_ROUTE_DESCRIPTORS } from "../../src/api/mail-routes.ts";
import {
	buildNativeApiOpenApi,
	type NativeApiOpenApiDescriptor,
	type NativeApiOpenApiDocument,
} from "../../src/api/openapi.ts";
import { NATIVE_API_ROUTE_DESCRIPTORS } from "../../src/api/router.ts";
import { NATIVE_SCHEDULING_API_ROUTE_DESCRIPTORS } from "../../src/api/scheduling-routes.ts";

type Schema = Record<string, unknown>;
type Route = Record<string, unknown>;

const OWNER_SETTINGS = "draftyak.entities.OwnerSettings";
const RIGHTS = /^draftyak\.native\.(?:KeptCapabilities|NarrowedDevice)$/;
const INVALID = /^Invalid native API description$/;
const document = JSON.parse(
	readFileSync(new URL("../../openapi.json", import.meta.url), "utf8"),
) as NativeApiOpenApiDocument;

const mailSchemas = new Set<string | null>(
	NATIVE_MAIL_API_ROUTE_DESCRIPTORS.flatMap(({ request, response }) => [
		request.schemaRef,
		response.schemaRef,
	]),
);

/** The document's own schemas in the form the export passes in: references inside each schema. */
function schemas(): Record<string, Schema> {
	return Object.fromEntries(
		Object.entries(document.components.schemas).map(([id, schema]) => [
			id,
			JSON.parse(JSON.stringify(schema).replaceAll(`"#/components/schemas/${id}/`, '"#/')),
		]),
	);
}

/**
 * Mail reads and device rights have builders and schemas of their own; without `all` they are left
 * out.
 */
function build(
	routes: readonly unknown[],
	without: readonly string[] = [],
	all = false,
	changed: Record<string, Schema> = {},
) {
	const { [OWNER_SETTINGS]: settings = {}, ...rest } = { ...schemas(), ...changed };
	for (const id of without) delete rest[id];
	const own = (wanted: (id: string) => boolean) =>
		Object.fromEntries(Object.entries(rest).filter(([id]) => wanted(id)));
	const [parameter] = document.paths[DEVICE_CAPABILITIES_PATH]?.put?.parameters ?? [];
	const builder = all
		? withDeviceCapabilities(
				withMailOperations(
					buildNativeApiOpenApi,
					own((id) => mailSchemas.has(id)),
				),
				{ deviceId: parameter?.schema ?? {}, bodies: own((id) => RIGHTS.test(id)) },
			)
		: buildNativeApiOpenApi;
	return builder(
		routes as readonly NativeApiOpenApiDescriptor[],
		settings,
		own((id) => !mailSchemas.has(id) && !RIGHTS.test(id)),
	);
}

const scheduling = () => structuredClone(NATIVE_SCHEDULING_API_ROUTE_DESCRIPTORS) as unknown[];

describe("the scheduling part of the API document", () => {
	it("matches the routes the hub serves", () => {
		expect(build(NATIVE_API_ROUTE_DESCRIPTORS, [], true)).toEqual(document);
		expect(Object.keys(build(scheduling()).paths).toSorted()).toEqual([
			"/api/v1/scheduling/notice",
			"/api/v1/scheduling/outbox",
			"/api/v1/scheduling/outbox/{outboxId}/cancel",
		]);
		expect(
			NATIVE_SCHEDULING_API_ROUTE_DESCRIPTORS.map(({ operationId, method, path, security }) => [
				operationId,
				method,
				path,
				security.capability,
			]),
		).toEqual([
			["getSchedulingNotice", "GET", "/api/v1/scheduling/notice", "read"],
			["acknowledgeSchedulingNotice", "PUT", "/api/v1/scheduling/notice", "admin"],
			["pageScheduledSends", "GET", "/api/v1/scheduling/outbox", "read"],
			["cancelOutboxItem", "POST", "/api/v1/scheduling/outbox/{outboxId}/cancel", "draft"],
		]);
	});

	it("documents every operation without a request body and with its own errors", () => {
		for (const route of NATIVE_SCHEDULING_API_ROUTE_DESCRIPTORS) {
			const method = route.method.toLowerCase() as "get" | "put" | "post";
			const operation = document.paths[route.path]?.[method];
			expect(operation?.operationId).toBe(route.operationId);
			expect(operation).not.toHaveProperty("requestBody");
			expect(operation?.["x-draftyak-capability"]).toBe(route.security.capability);
			expect(Object.keys(operation?.responses ?? {})).toEqual(
				[200, ...route.errors.map(({ status }) => status)].map(String),
			);
			expect(operation?.responses["200"]?.content["application/json"]).toEqual({
				schema: { $ref: `#/components/schemas/${route.response.schemaRef}` },
				"x-draftyak-max-bytes": route.response.maxBytes,
			});
		}
		const parameters = (path: string, method: "get" | "post") =>
			document.paths[path]?.[method]?.parameters?.map(({ name, in: place, required }) => [
				name,
				place,
				required,
			]);
		expect(parameters("/api/v1/scheduling/outbox", "get")).toEqual([["afterId", "query", false]]);
		expect(parameters("/api/v1/scheduling/outbox/{outboxId}/cancel", "post")).toEqual([
			["outboxId", "path", true],
		]);
	});

	it.each<[string, number, (route: Route) => void]>([
		["another method", 3, (route) => Object.assign(route, { method: "PUT" })],
		["another path", 3, (route) => Object.assign(route, { path: "/api/v1/scheduling/outbox" })],
		["an unknown operation", 0, (route) => Object.assign(route, { operationId: "approveItem" })],
		[
			"a weaker right",
			1,
			(route) => Object.assign(route.security as Route, { capability: "read" }),
		],
		["a body", 3, (route) => Object.assign(route.request as Route, { maxBytes: 4096 })],
		[
			"a larger answer",
			2,
			(route) => Object.assign(route.response as Route, { maxBytes: 262_145 }),
		],
		[
			"another schema",
			0,
			(route) => Object.assign(route.response as Route, { schemaRef: OWNER_SETTINGS }),
		],
		["a missing error", 3, (route) => (route.errors as unknown[]).pop()],
		["an extra field", 0, (route) => Object.assign(route, { parameters: [] })],
	])("refuses a route with %s", (_name, index, change) => {
		const routes = scheduling();
		change(routes[index] as Route);
		expect(() => build(routes)).toThrow(INVALID);
	});

	it("refuses a union in place of any of their schemas", () => {
		for (const { response } of NATIVE_SCHEDULING_API_ROUTE_DESCRIPTORS) {
			const union = { [response.schemaRef]: { oneOf: [{ type: "object" }] } };
			expect(() => build(scheduling(), [], false, union), response.schemaRef).toThrow(INVALID);
		}
	});

	it("refuses the routes when any of their schemas is missing", () => {
		const own = NATIVE_SCHEDULING_API_ROUTE_DESCRIPTORS.map(({ response }) => response.schemaRef);
		for (const id of own) expect(() => build(scheduling(), [id])).toThrow(INVALID);
		expect(() => build(scheduling(), own)).toThrow(INVALID);
	});
});
