import { describe, expect, it } from "vitest";
import {
	type DeviceCapabilitiesSchemas,
	withDeviceCapabilities,
} from "../../src/api/device-capabilities-openapi.ts";
import { NATIVE_DEVICE_CAPABILITIES_ROUTE_DESCRIPTOR } from "../../src/api/device-capabilities-routes.ts";
import type {
	NativeApiOpenApiDescriptor,
	NativeApiOpenApiDocument,
} from "../../src/api/openapi.ts";

const KEPT = "draftyak.native.KeptCapabilities";
const NARROWED = "draftyak.native.NarrowedDevice";
const RIGHT = "draftyak.entities.DeviceCapability";
const route: NativeApiOpenApiDescriptor = NATIVE_DEVICE_CAPABILITIES_ROUTE_DESCRIPTOR;
const settings = { ...route, operationId: "putOwnerSettings", path: "/api/v1/settings" };
const id = { type: "string", minLength: 26, maxLength: 26 };
const right = { type: "string", enum: ["read", "draft"] };
const body = (reference: string) => ({
	type: "object",
	properties: { capabilities: { type: "array", items: { $ref: reference } } },
	$defs: { [RIGHT]: right },
});
const schemas: DeviceCapabilitiesSchemas = {
	deviceId: id,
	bodies: { [KEPT]: body(`#/$defs/${RIGHT}`), [NARROWED]: { type: "object" } },
};
const other: NativeApiOpenApiDocument = {
	openapi: "3.1.0",
	jsonSchemaDialect: "https://json-schema.org/draft/2020-12/schema",
	info: { title: "DYTEST", version: "1" },
	paths: { "/api/v1/settings": {} },
	components: { schemas: { "DYTEST.Settings": { type: "object" } } },
};
function describeRoutes(routes: readonly NativeApiOpenApiDescriptor[], input = schemas) {
	const given: unknown[] = [];
	const build = withDeviceCapabilities((...values) => {
		given.push(values);
		return other;
	}, input);
	return { given, document: build(routes, { DYTEST: 1 }, { DYTEST: {} }) };
}

describe("taking rights from a device in the API document", () => {
	it("adds the one operation and passes everything else on", () => {
		const { given, document } = describeRoutes([route, settings]);
		expect(given).toEqual([[[settings], { DYTEST: 1 }, { DYTEST: {} }]]);
		expect(Object.keys(document.paths)).toEqual(["/api/v1/settings", route.path]);
		const media = (schemaRef: string) => ({
			"application/json": {
				schema: { $ref: `#/components/schemas/${schemaRef}` },
				"x-draftyak-max-bytes": 1024,
			},
		});
		expect(document.paths[route.path]).toEqual({
			put: {
				operationId: "narrowDeviceCapabilities",
				"x-draftyak-native-only": true,
				"x-draftyak-capability": "admin",
				parameters: [{ name: "deviceId", in: "path", required: true, schema: id }],
				requestBody: { required: true, content: media(KEPT) },
				responses: {
					"200": { description: expect.any(String), content: media(NARROWED) },
					"400": expect.any(Object),
					"403": expect.any(Object),
					"404": expect.any(Object),
					"503": expect.any(Object),
				},
			},
		});
		expect(document.components.schemas).toEqual({
			"DYTEST.Settings": { type: "object" },
			[KEPT]: body(`#/components/schemas/${KEPT}/$defs/${RIGHT}`),
			[NARROWED]: { type: "object" },
		});
	});

	it.each<[string, readonly NativeApiOpenApiDescriptor[]]>([
		["a missing route", []],
		["a repeated route", [route, route]],
		["another method", [{ ...route, method: "GET" }]],
		["a larger request", [{ ...route, request: { ...route.request, maxBytes: 4096 } }]],
		["a weaker right", [{ ...route, security: { nativeOnly: true, capability: "read" } }]],
		["fewer refusals", [{ ...route, errors: route.errors.slice(1) }]],
	])("refuses %s", (_, routes) => {
		expect(() => describeRoutes([settings, ...routes])).toThrow("Invalid native API description");
	});

	it("refuses missing, additional and open schemas", () => {
		const { [NARROWED]: answer, ...request } = schemas.bodies;
		for (const bodies of [
			request,
			{ ...schemas.bodies, DYTEST: { type: "object" } },
			{ ...request, [NARROWED]: { ...answer, not: { $ref: "#/$defs/none" } } },
		])
			expect(() => describeRoutes([route], { deviceId: id, bodies })).toThrow(
				"Invalid native API description",
			);
	});
});
