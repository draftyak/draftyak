import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { NATIVE_INSTANCE_STATE_API_ROUTE_DESCRIPTOR } from "../../src/api/instance-state.ts";
import {
	buildNativeApiOpenApi,
	type NativeApiOpenApiDescriptor,
	type NativeApiOpenApiDocument,
} from "../../src/api/openapi.ts";

type Schema = Record<string, unknown>;

const PATH = "/api/v1/ai/instances/{instanceId}/state";
const STATE = "draftyak.native.AiInstanceState";
const OWNER_SETTINGS = "draftyak.entities.OwnerSettings";
const MAIL_READS = ["ConversationPage", "MessagePage", "MessageBody"].map(
	(name) => `draftyak.inbox-api.${name}`,
);
const RIGHTS = /^draftyak\.native\.(?:KeptCapabilities|NarrowedDevice)$/;
const document = JSON.parse(
	readFileSync(new URL("../../openapi.json", import.meta.url), "utf8"),
) as NativeApiOpenApiDocument;

/**
 * The document's own schemas in the form the export passes in: references inside each schema. Those
 * of mail reads and device rights go to the builders that wrap this one.
 */
function build(route: unknown, without?: string): NativeApiOpenApiDocument {
	const { [OWNER_SETTINGS]: settings = {}, ...schemas } = Object.fromEntries(
		Object.entries(document.components.schemas)
			.filter(([id]) => id !== without && !MAIL_READS.includes(id) && !RIGHTS.test(id))
			.map(([id, schema]) => [
				id,
				JSON.parse(
					JSON.stringify(schema).replaceAll(`"#/components/schemas/${id}/`, '"#/'),
				) as Schema,
			]),
	);
	return buildNativeApiOpenApi([route as NativeApiOpenApiDescriptor], settings, schemas);
}

it("documents the state of an AI instance as an object whose members its module defines", () => {
	const operation = document.paths[PATH]?.get;
	expect(operation).toMatchObject({
		operationId: "getAiInstanceState",
		"x-draftyak-native-only": true,
		"x-draftyak-capability": "read",
		parameters: [
			{ name: "instanceId", in: "path", required: true, schema: { minLength: 26, maxLength: 26 } },
		],
	});
	expect(operation).not.toHaveProperty("requestBody");
	expect(Object.keys(operation?.responses ?? {})).toEqual(["200", "400", "403", "404", "503"]);
	expect(operation?.responses["200"]?.content["application/json"]).toEqual({
		schema: { $ref: `#/components/schemas/${STATE}` },
		"x-draftyak-max-bytes": 4096,
	});
	expect(document.components.schemas[STATE]).toEqual({
		type: "object",
		description: expect.any(String),
		additionalProperties: true,
	});
	expect(build(NATIVE_INSTANCE_STATE_API_ROUTE_DESCRIPTOR).paths).toEqual({
		[PATH]: { get: operation },
	});
});

it.each<[string, Record<string, unknown>]>([
	["another method", { method: "PUT" }],
	["another path", { path: "/api/v1/ai/instances/{instanceId}" }],
	["an unknown operation", { operationId: "putAiInstanceState" }],
	["a body", { request: { schemaRef: null, maxBytes: 4096 } }],
	["a larger answer", { response: { schemaRef: STATE, maxBytes: 4097 } }],
	["another schema", { response: { schemaRef: OWNER_SETTINGS, maxBytes: 4096 } }],
	["a missing error", { errors: [{ status: 403, code: "FORBIDDEN" }] }],
	["another right", { security: { nativeOnly: true, capability: "admin" } }],
])("refuses to document the route with %s", (_name, change) => {
	expect(() => build({ ...NATIVE_INSTANCE_STATE_API_ROUTE_DESCRIPTOR, ...change })).toThrow(
		"Invalid native API description",
	);
});

it("refuses to document the route without its schema", () => {
	expect(() => build(NATIVE_INSTANCE_STATE_API_ROUTE_DESCRIPTOR, STATE)).toThrow(
		"Invalid native API description",
	);
});
