import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ACCOUNT_PROVIDER_SCHEMA_IDS } from "../../src/api/account-provider-openapi.ts";
import { NATIVE_ACCOUNT_PROVIDER_API_ROUTE_DESCRIPTORS } from "../../src/api/account-provider-routes.ts";
import {
	buildNativeApiOpenApi,
	type NativeApiOpenApiDescriptor,
	type NativeApiOpenApiDocument,
} from "../../src/api/openapi.ts";

type Schema = Record<string, unknown>;
type Route = Record<string, unknown>;

const OWNER_SETTINGS = "draftyak.entities.OwnerSettings";
const ROUTING_PATH = "/api/v1/ai/accounts/{accountId}/routing";
const PROVIDER_PATH = "/api/v1/ai/accounts/{accountId}/provider";
const MAIL_READS = ["ConversationPage", "MessagePage", "MessageBody"].map(
	(name) => `draftyak.inbox-api.${name}`,
);
const RIGHTS = /^draftyak\.native\.(?:KeptCapabilities|NarrowedDevice)$/;
const document = JSON.parse(
	readFileSync(new URL("../../openapi.json", import.meta.url), "utf8"),
) as NativeApiOpenApiDocument;

/** The document's own schemas in the form the export passes in: references inside each schema. */
function build(routes: readonly unknown[], without: readonly string[] = []) {
	const { [OWNER_SETTINGS]: settings = {}, ...rest } = Object.fromEntries(
		Object.entries(document.components.schemas)
			// Mail reads and device rights add theirs after this builder.
			.filter(([id]) => !MAIL_READS.includes(id) && !RIGHTS.test(id) && !without.includes(id))
			.map(([id, schema]): [string, Schema] => [
				id,
				JSON.parse(JSON.stringify(schema).replaceAll(`"#/components/schemas/${id}/`, '"#/')),
			]),
	);
	return buildNativeApiOpenApi(routes as readonly NativeApiOpenApiDescriptor[], settings, rest);
}
const described = () => structuredClone(NATIVE_ACCOUNT_PROVIDER_API_ROUTE_DESCRIPTORS) as unknown[];

describe("an account's provider in the API document", () => {
	it("is one read operation and one choice, each for the account in its path", () => {
		const { paths } = build(described());
		expect(paths).toEqual({
			[ROUTING_PATH]: document.paths[ROUTING_PATH],
			[PROVIDER_PATH]: document.paths[PROVIDER_PATH],
		});
		const read = paths[ROUTING_PATH]?.get;
		const choose = paths[PROVIDER_PATH]?.put;
		expect(read).toMatchObject({
			operationId: "getAccountRouting",
			"x-draftyak-capability": "read",
		});
		expect(read).not.toHaveProperty("requestBody");
		expect(choose).toMatchObject({
			operationId: "chooseAccountProvider",
			"x-draftyak-capability": "admin",
			requestBody: {
				required: true,
				content: {
					"application/json": {
						schema: { $ref: "#/components/schemas/draftyak.native.AccountProviderChoice" },
						"x-draftyak-max-bytes": 4096,
					},
				},
			},
		});
		for (const operation of [read, choose]) {
			expect(operation?.parameters).toMatchObject([
				{ name: "accountId", in: "path", required: true },
			]);
			expect(Object.keys(operation?.responses ?? {})).toEqual(["200", "400", "403", "404", "503"]);
		}
	});

	it("gives ids, states and reasons, and nothing about a key or an address", () => {
		const routing = document.components.schemas["draftyak.native.AccountRouting"] as Schema & {
			properties: { permissions: { items: { properties: object } } };
		};
		expect(routing.additionalProperties).toBe(false);
		expect(Object.keys(routing.properties)).toEqual([
			"accountId",
			"automatic",
			"permissions",
			"providerId",
			"refusal",
			"revision",
		]);
		expect(Object.keys(routing.properties.permissions.items.properties)).toEqual([
			"lapsed",
			"providerId",
			"since",
		]);
	});

	it.each<[string, (route: Route) => void]>([
		["another method", (route) => Object.assign(route, { method: "POST" })],
		["another path", (route) => Object.assign(route, { path: `${PROVIDER_PATH}/more` })],
		["another right", (route) => Object.assign(route.security as Route, { capability: "read" })],
		[
			"another body",
			(route) => Object.assign(route.request as Route, { schemaRef: OWNER_SETTINGS }),
		],
		["a larger answer", (route) => Object.assign(route.response as Route, { maxBytes: 65_536 })],
		["a missing error", (route) => (route.errors as unknown[]).pop()],
	])("refuses a choice with %s", (_name, change) => {
		const routes = described();
		change(routes[1] as Route);
		expect(() => build(routes)).toThrow(/^Invalid native API description$/);
	});

	it("refuses the routes without their schemas", () => {
		expect(() => build(described(), ACCOUNT_PROVIDER_SCHEMA_IDS)).toThrow(
			/^Invalid native API description$/,
		);
	});
});
