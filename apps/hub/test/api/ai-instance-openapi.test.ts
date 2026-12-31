import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NATIVE_AI_INSTANCE_API_ROUTE_DESCRIPTORS } from "../../src/api/ai-instance-routes.ts";
import {
	buildNativeApiOpenApi,
	type NativeApiOpenApiDescriptor,
	type NativeApiOpenApiDocument,
} from "../../src/api/openapi.ts";
import { SCHEDULING_SCHEMA_IDS } from "../../src/api/scheduling-openapi.ts";

type Schema = Record<string, unknown>;
type Route = Record<string, unknown>;

const OWNER_SETTINGS = "draftyak.entities.OwnerSettings";
const LIST = "draftyak.native.AiInstanceList";
const MAIL_READS = ["ConversationPage", "MessagePage", "MessageBody"].map(
	(name) => `draftyak.inbox-api.${name}`,
);
const RIGHTS = /^draftyak\.native\.(?:KeptCapabilities|NarrowedDevice)$/;
const document = JSON.parse(
	readFileSync(new URL("../../openapi.json", import.meta.url), "utf8"),
) as NativeApiOpenApiDocument;

/** The document's own schemas in the form the export passes in: references inside each schema. */
function schemas(): Record<string, Schema> {
	return Object.fromEntries(
		Object.entries(document.components.schemas)
			// Mail reads and device rights add theirs after this builder.
			.filter(([id]) => !MAIL_READS.includes(id) && !RIGHTS.test(id))
			.map(([id, schema]) => [
				id,
				JSON.parse(JSON.stringify(schema).replaceAll(`"#/components/schemas/${id}/`, '"#/')),
			]),
	);
}
function build(
	routes: readonly unknown[],
	change = (_schemas: Record<string, Schema>): void => {},
) {
	const { [OWNER_SETTINGS]: settings = {}, ...rest } = schemas();
	change(rest);
	return buildNativeApiOpenApi(routes as readonly NativeApiOpenApiDescriptor[], settings, rest);
}
const instances = () => structuredClone(NATIVE_AI_INSTANCE_API_ROUTE_DESCRIPTORS) as unknown[];

describe("the instance list in the API document", () => {
	it("has one read operation without a body or parameter", () => {
		const { paths } = build(instances());
		const { get } = document.paths["/api/v1/ai/instances"] ?? {};
		expect(paths).toEqual({ "/api/v1/ai/instances": { get } });
		expect(Object.keys(paths["/api/v1/ai/instances"] ?? {})).toEqual(["get"]);
		const operation = paths["/api/v1/ai/instances"]?.get;
		expect(operation?.operationId).toBe("listAiInstances");
		expect(operation?.["x-draftyak-capability"]).toBe("read");
		expect(operation).not.toHaveProperty("requestBody");
		expect(operation).not.toHaveProperty("parameters");
		expect(Object.keys(operation?.responses ?? {})).toEqual(["200", "400", "403", "503"]);
		expect(operation?.responses["200"]?.content["application/json"]).toEqual({
			schema: { $ref: `#/components/schemas/${LIST}` },
			"x-draftyak-max-bytes": 131_072,
		});
	});

	it("names every field of an instance, and none about its credential or settings", () => {
		const list = document.components.schemas[LIST] as {
			readonly properties: {
				readonly instances: {
					readonly maxItems: number;
					readonly items: { readonly properties: object } & Schema;
				};
			};
		} & Schema;
		expect(list.additionalProperties).toBe(false);
		expect(list.properties.instances.maxItems).toBe(32);
		const { properties, required, additionalProperties } = list.properties.instances.items;
		expect(additionalProperties).toBe(false);
		const names = [
			"configurationRevision",
			"destination",
			"endpoint",
			"id",
			"model",
			"name",
			"pluginId",
			"profile",
			"state",
			"training",
		];
		expect(Object.keys(properties).toSorted()).toEqual(names);
		expect((required as string[]).toSorted()).toEqual(names);
	});

	it.each<[string, (route: Route) => void]>([
		["another method", (route) => Object.assign(route, { method: "POST" })],
		["another path", (route) => Object.assign(route, { path: "/api/v1/ai/instances/{id}" })],
		["a path outside its own", (route) => Object.assign(route, { path: "/api/v1/ai/list" })],
		["another operation", (route) => Object.assign(route, { operationId: "pageScheduledSends" })],
		["another right", (route) => Object.assign(route.security as Route, { capability: "draft" })],
		["a body", (route) => Object.assign(route.request as Route, { maxBytes: 1 })],
		["a larger answer", (route) => Object.assign(route.response as Route, { maxBytes: 131_073 })],
		[
			"another schema",
			(route) => Object.assign(route.response as Route, { schemaRef: OWNER_SETTINGS }),
		],
		["a missing error", (route) => (route.errors as unknown[]).pop()],
		["an extra field", (route) => Object.assign(route, { parameters: [] })],
	])("refuses a route with %s", (_name, change) => {
		const routes = instances();
		change(routes[0] as Route);
		expect(() => build(routes)).toThrow(/^Invalid native API description$/);
	});

	it("refuses the route without its schema, with or without the scheduling ones", () => {
		for (const missing of [[LIST], [LIST, ...SCHEDULING_SCHEMA_IDS]])
			expect(() =>
				build(instances(), (all) => {
					for (const id of missing) delete all[id];
				}),
			).toThrow(/^Invalid native API description$/);
	});
});
