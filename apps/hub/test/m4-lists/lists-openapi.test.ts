import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NATIVE_LIST_API_ROUTE_DESCRIPTORS } from "../../src/api/list-routes.ts";
import { NATIVE_MAIL_API_ROUTE_DESCRIPTORS } from "../../src/api/mail-routes.ts";
import {
	buildNativeApiOpenApi,
	type NativeApiOpenApiDescriptor,
	type NativeApiOpenApiDocument,
} from "../../src/api/openapi.ts";

type Schema = Record<string, unknown>;
type Route = Record<string, unknown>;

const SETTINGS = "draftyak.entities.OwnerSettings";
const DEVICES = "draftyak.native.DevicePage";
const PLUGINS = "draftyak.native.PluginList";
const AUDIT = "draftyak.native.AuditPage";
const RIGHTS = /^draftyak\.native\.(?:KeptCapabilities|NarrowedDevice)$/;
const MAILBOXES = "draftyak.native.MailboxPage";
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
const lists = () => structuredClone(NATIVE_LIST_API_ROUTE_DESCRIPTORS) as unknown[];
/**
 * Describes routes with the published schemas in the form the export passes in. Mail reads and
 * device rights have builders and schemas of their own.
 */
function build(
	routes: readonly unknown[],
	without: readonly string[] = [],
	changed: Record<string, Schema> = {},
) {
	const { [SETTINGS]: settings = {}, ...schemas } = Object.fromEntries(
		Object.entries(document.components.schemas)
			.filter(([id]) => !without.includes(id) && !mailSchemas.has(id) && !RIGHTS.test(id))
			.map(([id, schema]): [string, Schema] => [
				id,
				JSON.parse(JSON.stringify(schema).replaceAll(`"#/components/schemas/${id}/`, '"#/')),
			]),
	);
	return buildNativeApiOpenApi(routes as readonly NativeApiOpenApiDescriptor[], settings, {
		...schemas,
		...changed,
	});
}

describe("the lists in the API document", () => {
	it("are the ones the hub serves, each for the devices that may read it", () => {
		const { paths, components } = build(lists());
		expect(Object.keys(paths)).toEqual([
			"/api/v1/audit",
			"/api/v1/devices",
			"/api/v1/mailboxes",
			"/api/v1/plugins",
		]);
		for (const [path, id, cursor, schema, bytes, right] of [
			["/api/v1/devices", "pageDevices", "afterId", DEVICES, 65_536, "admin"],
			["/api/v1/plugins", "listPlugins", undefined, PLUGINS, 65_536, "admin"],
			["/api/v1/audit", "pageAudit", "beforeId", AUDIT, 262_144, "admin"],
			["/api/v1/mailboxes", "pageMailboxes", "afterId", MAILBOXES, 16_384, "read"],
		] as const) {
			expect(paths[path]).toEqual(document.paths[path]);
			expect(components.schemas[schema]).toEqual(document.components.schemas[schema]);
			const { get, ...rest } = paths[path] ?? {};
			expect(rest).toEqual({});
			expect(get?.operationId).toBe(id);
			expect(get?.["x-draftyak-capability"]).toBe(right);
			expect(get).not.toHaveProperty("requestBody");
			expect(
				get?.parameters?.map(({ name, in: place, required }) => [name, place, required]),
			).toEqual(cursor && [[cursor, "query", false]]);
			expect(Object.keys(get?.responses ?? {})).toEqual(["200", "400", "403", "503"]);
			expect(get?.responses["200"]?.content["application/json"]).toEqual({
				schema: { $ref: `#/components/schemas/${schema}` },
				"x-draftyak-max-bytes": bytes,
			});
		}
	});

	it.each<[string, number, (route: Route) => void]>([
		["another method", 0, (route) => Object.assign(route, { method: "POST" })],
		["the other list's path", 0, (route) => Object.assign(route, { path: "/api/v1/audit" })],
		["an unknown operation", 2, (route) => Object.assign(route, { operationId: "exportAudit" })],
		[
			"another list's operation",
			2,
			(route) => Object.assign(route, { operationId: "pageScheduledSends" }),
		],
		[
			"a weaker right",
			2,
			(route) => Object.assign(route.security as Route, { capability: "read" }),
		],
		["a body", 0, (route) => Object.assign(route.request as Route, { maxBytes: 1 })],
		["a larger answer", 0, (route) => Object.assign(route.response as Route, { maxBytes: 65_537 })],
		["another schema", 0, (route) => Object.assign(route.response as Route, { schemaRef: AUDIT })],
		["a missing error", 2, (route) => (route.errors as unknown[]).pop()],
		["an extra field", 2, (route) => Object.assign(route, { parameters: [] })],
	])("refuse a route with %s", (_name, index, change) => {
		const routes = lists();
		change(routes[index] as Route);
		expect(() => build(routes)).toThrow(INVALID);
	});

	it("refuse a union in place of a page", () => {
		for (const id of [DEVICES, PLUGINS, AUDIT])
			expect(() => build(lists(), [], { [id]: { oneOf: [{ type: "object" }] } })).toThrow(INVALID);
	});

	it("refuse to be described without every one of their schemas", () => {
		for (const missing of [
			[DEVICES],
			[PLUGINS],
			[AUDIT],
			[MAILBOXES],
			[DEVICES, PLUGINS, AUDIT, MAILBOXES],
		])
			expect(() => build(lists(), missing)).toThrow(INVALID);
	});
});
