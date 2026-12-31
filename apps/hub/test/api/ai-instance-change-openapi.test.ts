import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NATIVE_AI_INSTANCE_CHANGE_API_ROUTE_DESCRIPTORS } from "../../src/api/ai-instance-change-routes.ts";
import {
	buildNativeApiOpenApi,
	type NativeApiOpenApiDescriptor,
	type NativeApiOpenApiDocument,
} from "../../src/api/openapi.ts";

type Schema = Record<string, unknown>;
type Route = Record<string, unknown>;

const OWNER_SETTINGS = "draftyak.entities.OwnerSettings";
const schemaId = (name: string): string => `draftyak.native.${name}`;
const IDS = ["NewAiInstance", "AiInstanceChange", "AiInstanceSaved", "AiInstanceRemoval"];
const PATHS = [
	"/api/v1/ai/instances",
	"/api/v1/ai/instances/{instanceId}",
	"/api/v1/ai/instances/{instanceId}/remove",
];
const MAIL_READS = ["ConversationPage", "MessagePage", "MessageBody"].map(
	(name) => `draftyak.inbox-api.${name}`,
);
const RIGHTS = /^draftyak\.native\.(?:KeptCapabilities|NarrowedDevice)$/;
const document = JSON.parse(
	readFileSync(new URL("../../openapi.json", import.meta.url), "utf8"),
) as NativeApiOpenApiDocument;
const schema = (name: string) =>
	document.components.schemas[schemaId(name)] as Schema & {
		readonly properties: Record<string, Schema>;
		readonly required: readonly string[];
	};

const routes = () => structuredClone(NATIVE_AI_INSTANCE_CHANGE_API_ROUTE_DESCRIPTORS) as unknown[];
/** The document of these routes alone, from the schemas that the whole document has. */
function build(given: readonly unknown[], change = (_schemas: Record<string, Schema>): void => {}) {
	const schemas: Record<string, Schema> = {};
	// Mail reads and device rights add theirs after this builder.
	for (const [id, value] of Object.entries(document.components.schemas))
		if (!MAIL_READS.includes(id) && !RIGHTS.test(id))
			schemas[id] = JSON.parse(
				JSON.stringify(value).replaceAll(`"#/components/schemas/${id}/`, '"#/'),
			);
	const { [OWNER_SETTINGS]: settings = {}, ...rest } = schemas;
	change(rest);
	return buildNativeApiOpenApi(given as readonly NativeApiOpenApiDescriptor[], settings, rest);
}

describe("the changes to AI instances in the API document", () => {
	it("are three admin operations with the bodies and answers of their routes", () => {
		const { paths } = build(routes());
		expect(Object.keys(paths)).toEqual(PATHS);
		const [create, change, remove] = [
			paths[PATHS[0] ?? ""]?.post,
			paths[PATHS[1] ?? ""]?.put,
			paths[PATHS[2] ?? ""]?.post,
		];
		expect(create).toEqual(document.paths[PATHS[0] ?? ""]?.post);
		const json = (name: string, bytes: number) => ({
			"application/json": {
				schema: { $ref: `#/components/schemas/${schemaId(name)}` },
				"x-draftyak-max-bytes": bytes,
			},
		});
		const body = (name: string) => ({ required: true, content: json(name, 4096) });
		expect([create, change, remove].map((operation) => operation?.requestBody)).toEqual([
			body("NewAiInstance"),
			body("AiInstanceChange"),
			undefined,
		]);
		expect(
			[create, change, remove].map((operation) => operation?.responses["200"]?.content),
		).toEqual([
			json("AiInstanceSaved", 4096),
			json("AiInstanceSaved", 4096),
			json("AiInstanceRemoval", 65_536),
		]);
		for (const operation of [create, change, remove]) {
			expect(operation?.["x-draftyak-capability"]).toBe("admin");
			expect(operation?.["x-draftyak-native-only"]).toBe(true);
			expect(Object.keys(operation?.responses ?? {})).toEqual(["200", "400", "403", "503"]);
		}
		expect(create).not.toHaveProperty("parameters");
		for (const operation of [change, remove])
			expect(operation?.parameters).toMatchObject([
				{ name: "instanceId", in: "path", required: true },
			]);
	});

	it("take and give nothing of a key, and only what they name", () => {
		const names = (name: string) => [
			Object.keys(schema(name).properties).toSorted(),
			[...schema(name).required].toSorted(),
		];
		const all = ["model", "name", "pluginId", "profile", "server", "training"];
		expect(names("NewAiInstance")).toEqual([all, all]);
		expect(names("AiInstanceChange")).toEqual([
			["configurationRevision", "model", "server", "training"],
			["configurationRevision"],
		]);
		expect(names("AiInstanceSaved")).toEqual([["instance", "outcome"], ["outcome"]]);
		expect(names("AiInstanceRemoval")).toEqual([["notices", "outcome"], ["outcome"]]);
		for (const id of IDS) expect(schema(id).additionalProperties, id).toBe(false);
		const listed = schema("AiInstanceList").properties.instances?.items;
		expect(schema("AiInstanceSaved").properties.instance).toEqual(listed);
	});

	it.each<[string, (route: Route) => void]>([
		["another method", (route) => Object.assign(route, { method: "PATCH" })],
		["another path", (route) => Object.assign(route, { path: "/api/v1/ai/instances/{id}" })],
		["a lower right", (route) => Object.assign(route.security as Route, { capability: "draft" })],
		["a larger body", (route) => Object.assign(route.request as Route, { maxBytes: 4097 })],
		[
			"another body",
			(route) => Object.assign(route.request as Route, { schemaRef: OWNER_SETTINGS }),
		],
		["a missing error", (route) => (route.errors as unknown[]).pop()],
	])("are refused with %s", (_name, change) => {
		for (const index of [0, 1]) {
			const given = routes();
			change(given[index] as Route);
			expect(() => build(given)).toThrow(/^Invalid native API description$/);
		}
	});

	it.each(IDS)("are refused without the schema %s", (name) => {
		expect(() =>
			build(routes(), (all) => {
				delete all[schemaId(name)];
			}),
		).toThrow(/^Invalid native API description$/);
	});
});
